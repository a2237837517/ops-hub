package main

import (
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// 环境预检结果用于让调用方在写命令前就知道「这台机器能不能用某个 cmdlet / 有没有 PowerShell」。
// 探测失败一律降级为 false，绝不因此让 client.info 报错。
type shellCaps struct {
	PowerShell        bool     `json:"powershell"`
	PowerShellVersion string   `json:"powershellVersion,omitempty"`
	Pwsh              bool     `json:"pwsh"`
	Cmd               bool     `json:"cmd"`
	Elevated          bool     `json:"elevated"`
	Cmdlets           []string `json:"cmdlets,omitempty"`
	MissingCmdlets    []string `json:"missingCmdlets,omitempty"`
}

// 这些 cmdlet 缺失会导致某些常见写法直接失败：
// - Get-CimInstance(-Depth 等新参数只在 PS3+ / CIM 上可用)
// - Get-NetTCPConnection 是 Win8/2012+ 才有
// - ConvertFrom-Json 的 -AsHashtable 只有 PS6+ 才有
var probeCmdlets = []string{
	"Get-CimInstance",
	"Get-NetTCPConnection",
	"Get-FileHash",
	"ConvertFrom-Json",
	"Get-ChildItem",
	"Get-WmiObject",
}

func probeShellCaps() shellCaps {
	caps := shellCaps{MissingCmdlets: []string{}, Cmdlets: []string{}}
	if runtime.GOOS != "windows" {
		caps.Elevated = isElevatedUnix()
		return caps
	}

	caps.Cmd = commandExists("cmd.exe")
	if commandExists("pwsh.exe") {
		caps.Pwsh = true
	}
	if !commandExists("powershell.exe") {
		return caps
	}
	caps.PowerShell = true

	// 一次调用同时拿到版本和 cmdlet 可用性，避免多次冷启动 PowerShell（每次 1~2 秒）
	script := `$v=$PSVersionTable.PSVersion.ToString(); "VERSION=$v"; ` +
		`foreach($c in @('` + strings.Join(probeCmdlets, "','") + `')){ ` +
		`if(Get-Command $c -ErrorAction SilentlyContinue){ "HAVE=$c" } else { "MISS=$c" } }`
	out, err := runWithTimeout(15*time.Second, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	if err == nil {
		for _, line := range strings.Split(out, "\n") {
			line = strings.TrimSpace(line)
			switch {
			case strings.HasPrefix(line, "VERSION="):
				caps.PowerShellVersion = strings.TrimPrefix(line, "VERSION=")
			case strings.HasPrefix(line, "HAVE="):
				caps.Cmdlets = append(caps.Cmdlets, strings.TrimPrefix(line, "HAVE="))
			case strings.HasPrefix(line, "MISS="):
				caps.MissingCmdlets = append(caps.MissingCmdlets, strings.TrimPrefix(line, "MISS="))
			}
		}
	}
	caps.Elevated = isElevatedWindows()
	return caps
}

func commandExists(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

func runWithTimeout(timeout time.Duration, name string, args ...string) (string, error) {
	cmd := exec.Command(name, args...)
	done := make(chan struct{})
	var out []byte
	var err error
	go func() {
		out, err = cmd.CombinedOutput()
		close(done)
	}()
	select {
	case <-done:
		return string(out), err
	case <-time.After(timeout):
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		return "", errProbeTimeout
	}
}

type probeError string

func (e probeError) Error() string { return string(e) }

const errProbeTimeout = probeError("probe timeout")

// 权限探测：只用来告诉调用方「这条命令可能需要管理员」，不参与权限决策。
func isElevatedWindows() bool {
	out, err := runWithTimeout(10*time.Second, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		`([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`)
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(out), "true")
}

func isElevatedUnix() bool {
	return osGeteuid() == 0
}
