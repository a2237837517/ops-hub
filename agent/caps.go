package main

import (
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
)

// 环境预检结果用于让调用方在写命令前就知道「这台机器能不能用某个 cmdlet / 有没有 PowerShell」。
// 探测失败一律降级为 false，绝不因此让 client.info 报错。
type shellInfo struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Version string `json:"version,omitempty"`
}

type shellCaps struct {
	PowerShell        bool        `json:"powershell"`
	PowerShellVersion string      `json:"powershellVersion,omitempty"`
	Pwsh              bool        `json:"pwsh"`
	Cmd               bool        `json:"cmd"`
	Elevated          bool        `json:"elevated"`
	Cmdlets           []string    `json:"cmdlets,omitempty"`
	MissingCmdlets    []string    `json:"missingCmdlets,omitempty"`
	Shells            []shellInfo `json:"shells,omitempty"`
	Preferred         string      `json:"preferred,omitempty"`
	DefaultShell      string      `json:"default,omitempty"`
	Features          []string    `json:"features,omitempty"`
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

var (
	capsOnce        sync.Once
	cachedShellCaps shellCaps
)

// probeShellCaps 只在进程生命周期内真正探测一次。
// 连接时反复起 PowerShell 既慢又产生噪音，能力结果缓存下来即可。
func probeShellCaps() shellCaps {
	capsOnce.Do(func() {
		cachedShellCaps = probeShellCapsFresh()
	})
	caps := cachedShellCaps
	// 返回切片副本，避免调用方修改缓存
	caps.Cmdlets = append([]string(nil), caps.Cmdlets...)
	caps.MissingCmdlets = append([]string(nil), caps.MissingCmdlets...)
	caps.Shells = append([]shellInfo(nil), caps.Shells...)
	caps.Features = append([]string(nil), caps.Features...)
	return caps
}

func probeShellCapsFresh() shellCaps {
	caps := shellCaps{
		MissingCmdlets: []string{},
		Cmdlets:        []string{},
		Features:       agentFeatures(),
	}
	if runtime.GOOS != "windows" {
		caps.Elevated = isElevatedPlatform()
		caps.DefaultShell = "bash"
		for _, name := range []string{"bash", "zsh", "sh"} {
			if p, err := exec.LookPath(name); err == nil {
				caps.Shells = append(caps.Shells, shellInfo{Name: name, Path: p})
			}
		}
		if caps.Preferred == "" && len(caps.Shells) > 0 {
			caps.Preferred = caps.Shells[0].Name
		}
		if caps.Preferred == "" {
			caps.Preferred = "sh"
		}
		return caps
	}

	caps.DefaultShell = "cmd"
	pwshPath, _ := exec.LookPath("pwsh.exe")
	psPath, _ := exec.LookPath("powershell.exe")
	cmdPath, _ := exec.LookPath("cmd.exe")
	caps.Cmd = cmdPath != ""
	caps.PowerShell = psPath != ""
	caps.Pwsh = pwshPath != ""

	if caps.Pwsh {
		version := probeCommandVersion("pwsh.exe", "-NoLogo", "-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()")
		caps.Shells = append(caps.Shells, shellInfo{Name: "pwsh", Path: pwshPath, Version: version})
	}
	if caps.PowerShell {
		caps.Shells = append(caps.Shells, shellInfo{Name: "powershell", Path: psPath})
	}
	if caps.Cmd {
		caps.Shells = append(caps.Shells, shellInfo{Name: "cmd", Path: cmdPath})
	}

	// 一次调用同时拿到版本和 cmdlet 可用性，避免多次冷启动 PowerShell（每次 1~2 秒）
	if caps.PowerShell {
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
					for i := range caps.Shells {
						if caps.Shells[i].Name == "powershell" {
							caps.Shells[i].Version = caps.PowerShellVersion
						}
					}
				case strings.HasPrefix(line, "HAVE="):
					caps.Cmdlets = append(caps.Cmdlets, strings.TrimPrefix(line, "HAVE="))
				case strings.HasPrefix(line, "MISS="):
					caps.MissingCmdlets = append(caps.MissingCmdlets, strings.TrimPrefix(line, "MISS="))
				}
			}
		}
	}
	caps.Elevated = isElevatedPlatform()
	if caps.Pwsh {
		caps.Preferred = "pwsh"
	} else if caps.PowerShell {
		caps.Preferred = "powershell"
	} else if caps.Cmd {
		caps.Preferred = "cmd"
	}
	return caps
}

func probeCommandVersion(name string, args ...string) string {
	out, err := runWithTimeout(10*time.Second, name, args...)
	if err != nil {
		return ""
	}
	line := strings.TrimSpace(strings.Split(strings.TrimSpace(out), "\n")[0])
	if len(line) > 64 {
		line = line[:64]
	}
	return line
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

// isElevatedUnix 的 Windows 版本在 platform_windows.go 中实现（原生 token 判断，不启动子进程）。
func isElevatedUnix() bool {
	return osGeteuid() == 0
}
