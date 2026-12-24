package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const frameHeaderSize = 13

type Job struct {
	ID        string
	SpoolPath string
	Spool     *os.File
	Command   string
	Shell     string
	Cwd       string
	Detached  bool
	SessionID string

	mu         sync.Mutex
	offset     int64
	frameStart int64
	seq        int64
	lastStream string
	done       bool
	exitCode   int
	signal     string
	error      string
	cancelled  bool
	truncated  bool
	bytes      int64
	maxOutput  int64
	startedAt  time.Time
	endedAt    string

	ctx    context.Context
	cancel context.CancelFunc
	cmd    *exec.Cmd
	doneCh chan struct{}
	once   sync.Once
}

func (a *Agent) activeJobCount() int {
	a.jobsMu.Lock()
	defer a.jobsMu.Unlock()
	count := 0
	for _, job := range a.jobs {
		job.mu.Lock()
		if !job.done {
			count++
		}
		job.mu.Unlock()
	}
	return count
}

func (a *Agent) startExec(msg Incoming) {
	// MaxConcurrentJobs = -1 表示不限制
	if a.cfg.MaxConcurrentJobs > 0 && a.activeJobCount() >= a.cfg.MaxConcurrentJobs {
		_ = a.send(map[string]any{
			"type":    "exec.error",
			"jobId":   msg.JobID,
			"message": fmt.Sprintf("agent 并发任务已达上限 %d", a.cfg.MaxConcurrentJobs),
		})
		return
	}

	// 持久会话执行：在已有 shell 进程里运行，保留 cwd / 环境变量 / shell 状态。
	if strings.TrimSpace(msg.SessionID) != "" {
		a.startSessionExec(msg)
		return
	}

	spoolPath := filepath.Join(a.cfg.SpoolDir, "jobs", sanitizeID(msg.JobID)+".spool")
	spool, err := os.OpenFile(spoolPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		_ = a.send(map[string]any{"type": "exec.error", "jobId": msg.JobID, "message": err.Error()})
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	job := newJob(msg, spoolPath, spool, ctx, cancel)
	a.putJob(job)

	cmd, err := buildCommand(msg)
	if err != nil {
		a.failJob(job, err)
		return
	}
	cmd.Dir = resolveWorkingDir(msg.Cwd)
	configureProcess(cmd)
	cmd.Env = buildEnv(msg.Env)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		a.failJob(job, err)
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		a.failJob(job, err)
		return
	}
	if err := cmd.Start(); err != nil {
		a.failJob(job, err)
		return
	}
	job.mu.Lock()
	job.cmd = cmd
	job.mu.Unlock()

	_ = a.send(map[string]any{
		"type":      "exec.started",
		"jobId":     job.ID,
		"pid":       cmd.Process.Pid,
		"startedAt": job.startedAt.UTC().Format(time.RFC3339Nano),
	})

	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); a.pump(job, "stdout", stdout) }()
	go func() { defer wg.Done(); a.pump(job, "stderr", stderr) }()

	timeout := time.Duration(msg.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 24 * time.Hour
	}
	go func() {
		select {
		case <-time.After(timeout):
			job.mu.Lock()
			if !job.done {
				job.error = "timeout"
				job.cancelled = true
			}
			job.mu.Unlock()
			job.cancel()
			killTree(cmd.Process.Pid)
		case <-ctx.Done():
			killTree(cmd.Process.Pid)
		case <-job.doneCh:
			return
		}
	}()

	go func() {
		err := cmd.Wait()
		if job.Detached {
			// 后台任务：主进程退出后不再等后代进程关闭继承的管道句柄；
			// 留很短的排空窗口，然后把读端关掉，避免启动脚本永远卡在 running。
			drained := make(chan struct{})
			go func() {
				wg.Wait()
				close(drained)
			}()
			select {
			case <-drained:
			case <-time.After(200 * time.Millisecond):
				if closer, ok := stdout.(io.Closer); ok {
					_ = closer.Close()
				}
				if closer, ok := stderr.(io.Closer); ok {
					_ = closer.Close()
				}
				<-drained
			}
		} else {
			wg.Wait()
		}
		exitCode, signal := 0, ""
		if cmd.ProcessState != nil {
			exitCode, signal = exitStatusOf(cmd.ProcessState)
		}
		errMsg := ""
		if err != nil && exitCode == 0 && signal == "" {
			exitCode = -1
			errMsg = err.Error()
		}
		job.mu.Lock()
		cancelled := job.cancelled
		if job.error != "" && errMsg == "" {
			errMsg = job.error
		}
		job.mu.Unlock()
		a.finishJob(job, exitCode, signal, cancelled, errMsg)
	}()
}

func newJob(msg Incoming, spoolPath string, spool *os.File, ctx context.Context, cancel context.CancelFunc) *Job {
	job := &Job{
		ID:        msg.JobID,
		SpoolPath: spoolPath,
		Spool:     spool,
		Command:   msg.Command,
		Shell:     msg.Shell,
		Cwd:       msg.Cwd,
		Detached:  msg.Detached,
		SessionID: msg.SessionID,
		maxOutput: msg.MaxOutputBytes,
		ctx:       ctx,
		cancel:    cancel,
		startedAt: time.Now(),
		doneCh:    make(chan struct{}),
	}
	// maxOutput <= 0 表示不限制输出大小（hub 设 maxOutputBytesPerJob=-1 时传 0）
	if job.maxOutput < 0 {
		job.maxOutput = 0
	}
	return job
}

// finishJob 负责收尾并只发一次 exec.exit，普通任务和持久会话任务共用。
func (a *Agent) finishJob(job *Job, exitCode int, signal string, cancelled bool, jobErr string) {
	job.mu.Lock()
	if job.done {
		job.mu.Unlock()
		return
	}
	job.done = true
	job.exitCode = exitCode
	job.signal = signal
	job.cancelled = cancelled
	if jobErr != "" && job.error == "" {
		job.error = jobErr
	}
	job.endedAt = time.Now().UTC().Format(time.RFC3339Nano)
	jobErr = job.error
	endedAt := job.endedAt
	job.mu.Unlock()
	job.once.Do(func() { close(job.doneCh) })

	_ = a.send(map[string]any{
		"type":      "exec.exit",
		"jobId":     job.ID,
		"exitCode":  exitCode,
		"signal":    signal,
		"cancelled": cancelled,
		"error":     jobErr,
		"endedAt":   endedAt,
	})
	_ = job.Spool.Close()

	// 保留一段时间供断线重连补发，后续清理
	go func() {
		time.Sleep(10 * time.Minute)
		a.deleteJob(job.ID)
		_ = os.Remove(job.SpoolPath)
	}()
}

func buildCommand(msg Incoming) (*exec.Cmd, error) {
	shell := strings.ToLower(strings.TrimSpace(msg.Shell))
	if runtime.GOOS == "windows" {
		return buildWindowsCommand(msg, shell)
	}
	return buildUnixCommand(msg, shell)
}

func buildWindowsCommand(msg Incoming, shell string) (*exec.Cmd, error) {
	if shell == "" {
		shell = "cmd"
	}
	if shell == "auto" {
		caps := probeShellCaps()
		shell = caps.Preferred
		if shell == "" {
			shell = "cmd"
		}
	}
	switch shell {
	case "pwsh":
		exe, err := lookPathWindows("pwsh.exe")
		if err != nil {
			return nil, fmt.Errorf("客户端未找到 pwsh.exe: %w", err)
		}
		args := []string{"-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"}
		if strings.TrimSpace(msg.ScriptFile) != "" {
			args = append(args, "-File", msg.ScriptFile)
		} else {
			args = append(args, "-Command", msg.Command)
		}
		return exec.Command(exe, args...), nil
	case "powershell":
		exe, err := lookPathWindows("powershell.exe")
		if err != nil {
			return nil, fmt.Errorf("客户端未找到 powershell.exe: %w", err)
		}
		args := []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"}
		if strings.TrimSpace(msg.ScriptFile) != "" {
			args = append(args, "-File", msg.ScriptFile)
		} else {
			args = append(args, "-Command", msg.Command)
		}
		return exec.Command(exe, args...), nil
	case "cmd":
		exe, err := lookPathWindows("cmd.exe")
		if err != nil {
			return nil, fmt.Errorf("客户端未找到 cmd.exe: %w", err)
		}
		command := msg.Command
		if strings.TrimSpace(msg.ScriptFile) != "" {
			command = `"` + msg.ScriptFile + `"`
		}
		return exec.Command(exe, "/d", "/s", "/c", command), nil
	default:
		return nil, fmt.Errorf("不支持的 shell: %s", msg.Shell)
	}
}

func lookPathWindows(name string) (string, error) {
	if p, err := exec.LookPath(name); err == nil {
		return p, nil
	}
	if !strings.HasSuffix(strings.ToLower(name), ".exe") {
		if p, err := exec.LookPath(name + ".exe"); err == nil {
			return p, nil
		}
	}
	return "", exec.ErrNotFound
}

func buildUnixCommand(msg Incoming, shell string) (*exec.Cmd, error) {
	if shell == "" {
		shell = "bash"
	}
	if shell == "auto" {
		caps := probeShellCaps()
		shell = caps.Preferred
		if shell == "" {
			shell = "bash"
		}
	}
	exe := ""
	switch shell {
	case "bash":
		if p, err := exec.LookPath("bash"); err == nil {
			exe = p
		} else {
			exe = "/bin/bash"
		}
	case "sh":
		if p, err := exec.LookPath("sh"); err == nil {
			exe = p
		} else {
			exe = "/bin/sh"
		}
	case "zsh":
		p, err := exec.LookPath("zsh")
		if err != nil {
			return nil, fmt.Errorf("客户端未找到 zsh: %w", err)
		}
		exe = p
	case "pwsh", "powershell":
		p, err := exec.LookPath("pwsh")
		if err != nil {
			return nil, fmt.Errorf("客户端未找到 pwsh: %w", err)
		}
		args := []string{"-NoLogo", "-NoProfile", "-NonInteractive"}
		if strings.TrimSpace(msg.ScriptFile) != "" {
			args = append(args, "-File", msg.ScriptFile)
		} else {
			args = append(args, "-Command", msg.Command)
		}
		return exec.Command(p, args...), nil
	default:
		return nil, fmt.Errorf("不支持的 shell: %s", msg.Shell)
	}
	if strings.TrimSpace(msg.ScriptFile) != "" {
		return exec.Command(exe, msg.ScriptFile), nil
	}
	// 不用 -l：服务用户可能没有可读的 ~/.bash_profile，login shell 会产生
	// “/root/.bash_profile: 权限不够”之类的噪音。需要登录环境时显式传 shell/cwd。
	return exec.Command(exe, "-c", msg.Command), nil
}

func buildEnv(extra map[string]string) []string {
	env := os.Environ()
	if runtime.GOOS != "windows" {
		if u, err := user.Current(); err == nil {
			env = setEnv(env, "HOME", u.HomeDir)
			env = setEnv(env, "USER", u.Username)
			env = setEnv(env, "LOGNAME", u.Username)
		}
	}
	for key, value := range extra {
		env = setEnv(env, key, value)
	}
	return env
}

func setEnv(env []string, key, value string) []string {
	prefix := key + "="
	out := env[:0]
	for _, item := range env {
		if !strings.HasPrefix(item, prefix) {
			out = append(out, item)
		}
	}
	return append(out, prefix+value)
}

func resolveWorkingDir(cwd string) string {
	if strings.TrimSpace(cwd) != "" {
		return cwd
	}
	if u, err := user.Current(); err == nil && u.HomeDir != "" {
		if stat, err := os.Stat(u.HomeDir); err == nil && stat.IsDir() {
			return u.HomeDir
		}
	}
	if runtime.GOOS == "windows" {
		return `C:\`
	}
	return "/"
}

func (a *Agent) pump(job *Job, stream string, r io.Reader) {
	reader := newDecodedReader(r, "auto")
	buf := make([]byte, 256*1024)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			job.append(a, stream, buf[:n])
		}
		if err != nil {
			if err != io.EOF {
				a.log.Debugf("job %s %s read: %v", job.ID, stream, err)
			}
			return
		}
	}
}

func (j *Job) append(a *Agent, stream string, data []byte) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.done {
		return
	}
	if j.maxOutput > 0 && j.bytes+int64(len(data)) > j.maxOutput {
		if !j.truncated {
			j.truncated = true
			marker := []byte("\n[output truncated by agent]\n")
			j.writeFrameLocked(stream, marker)
			a.sendChunk(j.ID, j.frameStart, j.offset, j.seq-1, stream, marker, true)
		}
		return
	}
	start := j.offset
	seq := j.seq
	j.writeFrameLocked(stream, data)
	j.bytes += int64(len(data))
	end := j.offset
	a.sendChunk(j.ID, start, end, seq, stream, data, j.truncated)
}

// writeFrameLocked 需要持有 j.mu。
func (j *Job) writeFrameLocked(stream string, data []byte) {
	streamByte := byte(1)
	if stream == "stderr" {
		streamByte = 2
	}
	header := make([]byte, frameHeaderSize)
	header[0] = streamByte
	binary.BigEndian.PutUint64(header[1:9], uint64(j.seq))
	binary.BigEndian.PutUint32(header[9:13], uint32(len(data)))
	j.frameStart = j.offset
	if _, err := j.Spool.Write(header); err != nil {
		return
	}
	if _, err := j.Spool.Write(data); err != nil {
		return
	}
	j.offset += int64(frameHeaderSize + len(data))
	j.seq++
}

func (a *Agent) failJob(job *Job, err error) {
	job.mu.Lock()
	if job.done {
		job.mu.Unlock()
		return
	}
	job.done = true
	job.error = err.Error()
	job.exitCode = -1
	job.endedAt = time.Now().UTC().Format(time.RFC3339Nano)
	job.mu.Unlock()
	job.once.Do(func() { close(job.doneCh) })
	_ = job.Spool.Close()
	_ = a.send(map[string]any{
		"type":    "exec.error",
		"jobId":   job.ID,
		"message": err.Error(),
	})
}

func (a *Agent) cancelJob(jobID string) {
	job := a.getJob(jobID)
	if job == nil {
		return
	}
	job.mu.Lock()
	if job.done {
		job.mu.Unlock()
		return
	}
	job.cancelled = true
	sessionID := job.SessionID
	job.mu.Unlock()
	job.cancel()
	if sessionID != "" {
		a.cancelSession(sessionID, "cancelled")
		a.log.Infof("job %s cancelled (session %s)", jobID, sessionID)
		return
	}
	job.mu.Lock()
	pid := 0
	if job.cmd != nil && job.cmd.Process != nil {
		pid = job.cmd.Process.Pid
	}
	job.mu.Unlock()
	if pid > 0 {
		killTree(pid)
	}
	a.log.Infof("job %s cancelled", jobID)
}

func (a *Agent) resumeJob(jobID string, offset int64) {
	job := a.getJob(jobID)
	if job == nil {
		_ = a.send(map[string]any{"type": "exec.lost", "jobId": jobID})
		return
	}
	f, err := os.Open(job.SpoolPath)
	if err != nil {
		_ = a.send(map[string]any{"type": "exec.lost", "jobId": jobID})
		return
	}
	defer f.Close()
	if offset < 0 {
		offset = 0
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return
	}
	header := make([]byte, frameHeaderSize)
	for {
		if _, err := io.ReadFull(f, header); err != nil {
			break
		}
		stream := "stdout"
		if header[0] == 2 {
			stream = "stderr"
		}
		seq := int64(binary.BigEndian.Uint64(header[1:9]))
		length := int(binary.BigEndian.Uint32(header[9:13]))
		if length < 0 || length > 64*1024*1024 {
			break
		}
		data := make([]byte, length)
		if _, err := io.ReadFull(f, data); err != nil {
			break
		}
		start := offset
		offset += int64(frameHeaderSize + length)
		a.sendChunk(jobID, start, offset, seq, stream, data, false)
	}
	job.mu.Lock()
	done := job.done
	exitCode := job.exitCode
	signal := job.signal
	endedAt := job.endedAt
	jobErr := job.error
	cancelled := job.cancelled
	job.mu.Unlock()
	if done {
		_ = a.send(map[string]any{
			"type":      "exec.exit",
			"jobId":     jobID,
			"exitCode":  exitCode,
			"signal":    signal,
			"cancelled": cancelled,
			"error":     jobErr,
			"endedAt":   endedAt,
		})
	}
}
