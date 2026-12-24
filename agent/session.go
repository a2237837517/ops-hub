package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ShellSessionOpenParams struct {
	Shell string            `json:"shell"`
	Cwd   string            `json:"cwd"`
	Env   map[string]string `json:"env"`
}

type ShellSessionCloseParams struct {
	SessionID string `json:"sessionId"`
}

type ShellSession struct {
	ID    string
	Shell string
	a     *Agent
	cmd   *exec.Cmd
	stdin io.WriteCloser
	out   io.ReadCloser

	writeMu sync.Mutex
	execMu  sync.Mutex // 同一会话一次只跑一条命令
	mu      sync.Mutex
	closed  bool
	reason  string
	active  *sessionActive
	lastUse time.Time
	cwd     string
}

type sessionActive struct {
	job   *Job
	token string
	begin []byte
	end   []byte
	begun bool
	done  chan struct{}
}

func (s *ShellSession) writeAll(data string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := io.WriteString(s.stdin, data)
	return err
}

func (a *Agent) openSession(params ShellSessionOpenParams) (any, error) {
	a.cleanupIdleSessions()
	session, err := newShellSession(a, params)
	if err != nil {
		return nil, err
	}
	a.sessionsMu.Lock()
	a.sessions[session.ID] = session
	a.sessionsMu.Unlock()
	go session.readLoop()
	go func() { _ = session.cmd.Wait() }()
	return map[string]any{
		"sessionId": session.ID,
		"shell":     session.Shell,
		"pid":       session.cmd.Process.Pid,
		"cwd":       resolveWorkingDir(params.Cwd),
	}, nil
}

func newShellSession(a *Agent, params ShellSessionOpenParams) (*ShellSession, error) {
	shell := strings.ToLower(strings.TrimSpace(params.Shell))
	if runtime.GOOS == "windows" {
		shell = resolveWindowsSessionShell(shell)
	} else {
		shell = resolveUnixSessionShell(shell)
	}
	if shell == "" {
		return nil, fmt.Errorf("无法确定 shell")
	}
	session := &ShellSession{
		ID:      "sh_" + randomHex(6),
		Shell:   shell,
		a:       a,
		lastUse: time.Now(),
		cwd:     resolveWorkingDir(params.Cwd),
	}

	var cmd *exec.Cmd
	initCmd := ""
	if runtime.GOOS == "windows" {
		switch shell {
		case "cmd":
			exe, err := lookPathWindows("cmd.exe")
			if err != nil {
				return nil, err
			}
			cmd = exec.Command(exe, "/d", "/q", "/k")
			initCmd = "@echo off\r\nprompt $S\r\n"
		case "powershell", "pwsh":
			exeName := "powershell.exe"
			if shell == "pwsh" {
				exeName = "pwsh.exe"
			}
			exe, err := lookPathWindows(exeName)
			if err != nil {
				return nil, err
			}
			args := []string{"-NoLogo", "-NoProfile", "-NonInteractive"}
			if shell == "powershell" {
				args = append(args, "-ExecutionPolicy", "Bypass")
			}
			args = append(args, "-Command", powershellSessionHarness)
			cmd = exec.Command(exe, args...)
		default:
			return nil, fmt.Errorf("不支持的 shell: %s", shell)
		}
	} else {
		switch shell {
		case "bash", "sh", "zsh":
			exe, err := exec.LookPath(shell)
			if err != nil {
				if shell == "bash" || shell == "sh" {
					exe = "/bin/" + shell
				} else {
					return nil, fmt.Errorf("客户端未找到 %s: %w", shell, err)
				}
			}
			args := []string{}
			if shell == "bash" {
				args = []string{"--noprofile", "--norc"}
			} else if shell == "zsh" {
				args = []string{"-f"}
			}
			cmd = exec.Command(exe, args...)
		case "pwsh", "powershell":
			exe, err := exec.LookPath("pwsh")
			if err != nil {
				return nil, fmt.Errorf("客户端未找到 pwsh: %w", err)
			}
			cmd = exec.Command(exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powershellSessionHarness)
		default:
			return nil, fmt.Errorf("不支持的 shell: %s", shell)
		}
	}

	pr, pw, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.Dir = session.cwd
	cmd.Env = buildEnv(params.Env)
	configureProcess(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		pr.Close()
		pw.Close()
		return nil, err
	}
	cmd.Stdout = pw
	cmd.Stderr = pw
	if err := cmd.Start(); err != nil {
		pr.Close()
		pw.Close()
		_ = stdin.Close()
		return nil, err
	}
	_ = pw.Close()
	session.cmd = cmd
	session.stdin = stdin
	session.out = pr
	if initCmd != "" {
		if err := session.writeAll(initCmd); err != nil {
			_ = stdin.Close()
			pr.Close()
			_ = cmd.Process.Kill()
			return nil, err
		}
	}
	return session, nil
}

func resolveWindowsSessionShell(shell string) string {
	if shell == "" || shell == "auto" {
		if shell == "auto" {
			return probeShellCaps().Preferred
		}
		return "cmd"
	}
	return shell
}

func resolveUnixSessionShell(shell string) string {
	if shell == "" {
		return "bash"
	}
	if shell == "auto" {
		return probeShellCaps().Preferred
	}
	return shell
}

// PowerShell 持久会话：逐行从 stdin 读 base64 载荷（token\n命令），在同一个 runspace 内
// Invoke-Expression，这样 cwd / 变量 / 函数等状态能跨命令保留。
const powershellSessionHarness = `$ErrorActionPreference='Continue'; while($true){ $line=[Console]::In.ReadLine(); if($null -eq $line){break}; if($line -eq '__OPSHUB_EXIT__'){break}; try { $raw=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)); $parts=$raw -split [char]10,2; $token=$parts[0]; $script=$parts[1]; Write-Output ('__OPSHUB_BEGIN_'+$token+'__'); $global:LASTEXITCODE=$null; try { Invoke-Expression $script; $ok=$? } catch { Write-Output ($_ | Out-String); $ok=$false }; $code=0; if($LASTEXITCODE -ne $null){ if($LASTEXITCODE -ne 0){$code=$LASTEXITCODE} } elseif(-not $ok){$code=1}; Write-Output ('__OPSHUB_END_'+$token+'__'+$code+'__') } catch { Write-Output ('__OPSHUB_END___1__') } }`

func (a *Agent) startSessionExec(msg Incoming) {
	spoolPath := joinSpoolPath(a.cfg.SpoolDir, msg.JobID)
	spool, err := os.OpenFile(spoolPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		_ = a.send(map[string]any{"type": "exec.error", "jobId": msg.JobID, "message": err.Error()})
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	job := newJob(msg, spoolPath, spool, ctx, cancel)
	a.putJob(job)

	a.sessionsMu.Lock()
	session := a.sessions[strings.TrimSpace(msg.SessionID)]
	a.sessionsMu.Unlock()
	if session == nil {
		a.failJob(job, fmt.Errorf("shell session 不存在: %s", msg.SessionID))
		return
	}
	go session.runJob(job, msg)
}

func joinSpoolPath(spoolDir, jobID string) string {
	return spoolDir + string(os.PathSeparator) + "jobs" + string(os.PathSeparator) + sanitizeID(jobID) + ".spool"
}

func (s *ShellSession) runJob(job *Job, msg Incoming) {
	s.execMu.Lock()
	defer s.execMu.Unlock()

	s.mu.Lock()
	if s.closed {
		reason := s.reason
		s.mu.Unlock()
		s.a.failJob(job, fmt.Errorf("shell session 已关闭: %s", reason))
		return
	}
	act := &sessionActive{
		job:   job,
		token: randomHex(6),
		done:  make(chan struct{}),
	}
	if runtime.GOOS == "windows" {
		act.begin = []byte("__OPSHUB_BEGIN_" + act.token + "__")
		act.end = []byte("__OPSHUB_END_" + act.token + "__")
	} else {
		act.begin = []byte("\x1e__OPSHUB_BEGIN_" + act.token + "__\x1f")
		act.end = []byte("\x1e__OPSHUB_END_" + act.token + "__")
	}
	s.active = act
	s.lastUse = time.Now()
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.active == act {
			s.active = nil
		}
		s.lastUse = time.Now()
		s.mu.Unlock()
	}()

	pid := 0
	if s.cmd != nil && s.cmd.Process != nil {
		pid = s.cmd.Process.Pid
	}
	_ = s.a.send(map[string]any{
		"type":      "exec.started",
		"jobId":     job.ID,
		"pid":       pid,
		"startedAt": job.startedAt.UTC().Format(time.RFC3339Nano),
	})

	payload, err := s.buildCommandPayload(act.token, msg)
	if err != nil {
		s.a.finishJob(job, -1, "", false, err.Error())
		return
	}
	if err := s.writeAll(payload); err != nil {
		s.a.finishJob(job, -1, "", false, "写入 shell session 失败: "+err.Error())
		s.close("write failed")
		return
	}

	timeout := time.Duration(msg.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 24 * time.Hour
	}
	select {
	case <-act.done:
		// readLoop 已 finishJob
	case <-time.After(timeout):
		job.mu.Lock()
		if !job.done {
			job.error = "timeout"
			job.cancelled = true
		}
		job.mu.Unlock()
		s.a.finishJob(job, -1, "", true, "timeout")
		s.a.cancelSession(s.ID, "timeout")
	case <-job.ctx.Done():
		job.mu.Lock()
		cancelled := job.cancelled
		job.mu.Unlock()
		s.a.cancelSession(s.ID, "cancelled")
		s.a.finishJob(job, -1, "", cancelled, "cancelled")
	}
}

func (s *ShellSession) buildCommandPayload(token string, msg Incoming) (string, error) {
	command := msg.Command
	if strings.TrimSpace(command) == "" && strings.TrimSpace(msg.ScriptFile) != "" {
		// 会话里脚本文件直接按 shell 语法调用
		switch s.Shell {
		case "powershell", "pwsh":
			command = "& '" + strings.ReplaceAll(msg.ScriptFile, "'", "''") + "'"
		default:
			command = msg.ScriptFile
		}
	}
	if strings.TrimSpace(command) == "" {
		return "", fmt.Errorf("command 不能为空")
	}
	if runtime.GOOS == "windows" {
		switch s.Shell {
		case "cmd":
			return fmt.Sprintf("echo __OPSHUB_BEGIN_%s__\r\n%s\r\necho __OPSHUB_END_%s__%%ERRORLEVEL%%__\r\n", token, command, token), nil
		case "powershell", "pwsh":
			raw := token + "\n" + command
			line := base64.StdEncoding.EncodeToString([]byte(raw))
			return line + "\r\n", nil
		default:
			return "", fmt.Errorf("不支持的会话 shell: %s", s.Shell)
		}
	}
	begin := fmt.Sprintf("printf '\\036__OPSHUB_BEGIN_%s__\\037\\n'\n", token)
	end := fmt.Sprintf("printf '\\036__OPSHUB_END_%s__%%d__\\037\\n' \"$?\"\n", token)
	return begin + command + "\n" + end, nil
}

func (s *ShellSession) readLoop() {
	buf := make([]byte, 32*1024)
	var pending []byte
	for {
		n, err := s.out.Read(buf)
		if n > 0 {
			s.mu.Lock()
			act := s.active
			s.mu.Unlock()
			if act == nil {
				pending = pending[:0]
			} else {
				pending = append(pending, buf[:n]...)
				pending = s.consumeOutput(act, pending)
			}
		}
		if err != nil {
			break
		}
	}
	s.handleEOF()
}

func (s *ShellSession) consumeOutput(act *sessionActive, pending []byte) []byte {
	if !act.begun {
		idx := bytes.Index(pending, act.begin)
		if idx < 0 {
			if len(pending) > len(act.begin)+8 {
				pending = append(pending[:0], pending[len(pending)-len(act.begin)-8:]...)
			}
			return pending
		}
		pending = pending[idx+len(act.begin):]
		act.begun = true
		// 去掉 marker 后面的换行
		for len(pending) > 0 && (pending[0] == '\r' || pending[0] == '\n') {
			pending = pending[1:]
		}
	}
	idx := bytes.Index(pending, act.end)
	if idx < 0 {
		hold := len(act.end) + 24
		if len(pending) > hold {
			emit := pending[:len(pending)-hold]
			act.job.append(s.a, "stdout", append([]byte(nil), emit...))
			pending = append(pending[:0], pending[len(pending)-hold:]...)
		}
		return pending
	}
	// 找到 end 前缀，确认后面的退出码和结束符完整
	rest := pending[idx+len(act.end):]
	j := 0
	if j < len(rest) && rest[j] == '-' {
		j++
	}
	digitsStart := j
	for j < len(rest) && rest[j] >= '0' && rest[j] <= '9' {
		j++
	}
	if j == digitsStart {
		// 可能是退出码还没到齐
		if len(pending) > idx+len(act.end)+16 {
			// 异常 marker，按无退出码处理
			s.finishActive(act, -1)
			return rest
		}
		return pending
	}
	// 需要 "__" 结束
	if len(rest) < j+2 || rest[j] != '_' || rest[j+1] != '_' {
		if len(pending) > idx+len(act.end)+32 {
			code, _ := strconv.Atoi(string(rest[digitsStart:j]))
			s.finishActive(act, code)
			return rest[j:]
		}
		return pending
	}
	code, _ := strconv.Atoi(string(rest[digitsStart:j]))
	endPos := j + 2
	if runtime.GOOS != "windows" {
		// 去掉 Unix marker 结尾的 \x1f
		if endPos < len(rest) && rest[endPos] == 0x1f {
			endPos++
		}
	}
	if idx > 0 {
		act.job.append(s.a, "stdout", append([]byte(nil), pending[:idx]...))
	}
	s.finishActive(act, code)
	return append([]byte(nil), rest[endPos:]...)
}

func (s *ShellSession) finishActive(act *sessionActive, exitCode int) {
	s.mu.Lock()
	if s.active == act {
		s.active = nil
	}
	s.mu.Unlock()
	act.job.mu.Lock()
	cancelled := act.job.cancelled
	act.job.mu.Unlock()
	s.a.finishJob(act.job, exitCode, "", cancelled, "")
	close(act.done)
}

func (s *ShellSession) handleEOF() {
	s.mu.Lock()
	reason := s.reason
	alreadyClosed := s.closed
	s.closed = true
	if reason == "" {
		if alreadyClosed {
			reason = "session closed"
		} else {
			reason = "shell process exited"
		}
	}
	act := s.active
	s.active = nil
	s.mu.Unlock()
	s.a.sessionsMu.Lock()
	if s.a.sessions[s.ID] == s {
		delete(s.a.sessions, s.ID)
	}
	s.a.sessionsMu.Unlock()
	if act != nil {
		act.job.mu.Lock()
		cancelled := act.job.cancelled
		act.job.mu.Unlock()
		s.a.finishJob(act.job, -1, "", cancelled || alreadyClosed, reason)
		close(act.done)
	}
}

func (s *ShellSession) close(reason string) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	if reason != "" {
		s.reason = reason
	}
	// 标记关闭，后续排队任务会直接失败；真正的 finish 由 readLoop EOF 负责
	closing := s.stdin
	s.closed = true
	s.mu.Unlock()
	if runtime.GOOS == "windows" {
		_, _ = io.WriteString(closing, "__OPSHUB_EXIT__\r\n")
	}
	_ = closing.Close()
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
		killTree(s.cmd.Process.Pid)
	}
}

func (a *Agent) cancelSession(sessionID, reason string) {
	a.sessionsMu.Lock()
	s := a.sessions[sessionID]
	a.sessionsMu.Unlock()
	if s != nil {
		s.close(reason)
	}
}

func (a *Agent) closeSession(sessionID string) map[string]any {
	sessionID = strings.TrimSpace(sessionID)
	a.sessionsMu.Lock()
	s := a.sessions[sessionID]
	if s != nil {
		delete(a.sessions, sessionID)
	}
	a.sessionsMu.Unlock()
	if s == nil {
		return map[string]any{"sessionId": sessionID, "closed": false}
	}
	s.close("closed by client")
	return map[string]any{"sessionId": sessionID, "closed": true}
}

func (a *Agent) closeAllSessions() {
	a.sessionsMu.Lock()
	list := make([]*ShellSession, 0, len(a.sessions))
	for _, s := range a.sessions {
		list = append(list, s)
	}
	a.sessions = make(map[string]*ShellSession)
	a.sessionsMu.Unlock()
	for _, s := range list {
		s.close("agent shutting down")
	}
}

func (a *Agent) listSessions() any {
	a.sessionsMu.Lock()
	defer a.sessionsMu.Unlock()
	out := make([]map[string]any, 0, len(a.sessions))
	for _, s := range a.sessions {
		s.mu.Lock()
		var activeJob string
		if s.active != nil && s.active.job != nil {
			activeJob = s.active.job.ID
		}
		item := map[string]any{
			"sessionId": s.ID,
			"shell":     s.Shell,
			"cwd":       s.cwd,
			"closed":    s.closed,
			"idleSec":   int(time.Since(s.lastUse).Seconds()),
		}
		if activeJob != "" {
			item["activeJobId"] = activeJob
		}
		if s.cmd != nil && s.cmd.Process != nil {
			item["pid"] = s.cmd.Process.Pid
		}
		s.mu.Unlock()
		out = append(out, item)
	}
	return map[string]any{"sessions": out, "count": len(out)}
}

func (a *Agent) cleanupIdleSessions() {
	cutoff := time.Now().Add(-30 * time.Minute)
	var stale []*ShellSession
	a.sessionsMu.Lock()
	for id, s := range a.sessions {
		s.mu.Lock()
		idle := s.active == nil && s.lastUse.Before(cutoff)
		s.mu.Unlock()
		if idle {
			stale = append(stale, s)
			delete(a.sessions, id)
		}
	}
	a.sessionsMu.Unlock()
	for _, s := range stale {
		s.close("idle timeout")
	}
}
