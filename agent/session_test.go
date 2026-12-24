package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func readSpoolText(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	offset := 0
	for offset+frameHeaderSize <= len(data) {
		length := int(binary.BigEndian.Uint32(data[offset+9 : offset+13]))
		if offset+frameHeaderSize+length > len(data) {
			break
		}
		out.Write(data[offset+frameHeaderSize : offset+frameHeaderSize+length])
		offset += frameHeaderSize + length
	}
	return out.String()
}

func waitJob(t *testing.T, a *Agent, jobID string, timeout time.Duration) *Job {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		job := a.getJob(jobID)
		if job != nil {
			job.mu.Lock()
			done := job.done
			job.mu.Unlock()
			if done {
				return job
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("job %s did not finish in %s", jobID, timeout)
	return nil
}

func TestShellSessionKeepsState(t *testing.T) {
	if _, err := os.Stat("/bin/bash"); err != nil {
		t.Skip("bash not available")
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "jobs"), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &Config{SpoolDir: dir, HeartbeatIntervalSec: 15}
	logger := NewLogger(cfg)
	defer logger.Close()
	a := NewAgent(cfg, logger)
	defer a.closeAllSessions()

	opened, err := a.openSession(ShellSessionOpenParams{Shell: "bash"})
	if err != nil {
		t.Fatal(err)
	}
	sessionID := opened.(map[string]any)["sessionId"].(string)

	msg1 := Incoming{Type: "exec.start", JobID: "job_test_session_1", Command: "cd /tmp; export OPSHUB_TEST_VAR=abc123", SessionID: sessionID, TimeoutMs: 10000}
	a.startSessionExec(msg1)
	waitJob(t, a, msg1.JobID, 5*time.Second)

	msg2 := Incoming{Type: "exec.start", JobID: "job_test_session_2", Command: "printf '%s-%s' \"$OPSHUB_TEST_VAR\" \"$(pwd)\"", SessionID: sessionID, TimeoutMs: 10000}
	a.startSessionExec(msg2)
	job := waitJob(t, a, msg2.JobID, 5*time.Second)
	text := readSpoolText(t, job.SpoolPath)
	if !strings.Contains(text, "abc123-/tmp") {
		t.Fatalf("session did not preserve state, output=%q", text)
	}
	if job.exitCode != 0 {
		t.Fatalf("unexpected exit code %d", job.exitCode)
	}
}
