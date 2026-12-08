package main

import (
	"fmt"
	"runtime"
	"time"
)

// 0xC0000142 = STATUS_DLL_INIT_FAILED
const statusDllInitFailed uint32 = 3221225794

// execHealth 记录本机「能否创建子进程」的探测结果。
//
// 为什么需要它：Windows 服务跑在 Session 0，该会话的 desktop heap 用尽后，
// 所有 CreateProcess 都会失败（0xC0000142），而文件读写、WebSocket 全部正常。
// 表现就是「agent 在线、能传文件，但任何命令都执行不了」。
type execHealth struct {
	OK        bool   `json:"ok"`
	CheckedAt string `json:"checkedAt"`
	ExitCode  uint32 `json:"exitCode,omitempty"`
	Error     string `json:"error,omitempty"`
	SelfHeal  string `json:"selfHeal,omitempty"`
}

// probeExec 探测本机能否创建子进程，返回结构化结果。
//
// 这里必须用最简单的方式起一个进程，不能走 exec.start 的完整链路
// （那会写 spool、注册 job），否则探测本身可能被坏掉的状态影响。
func (a *Agent) probeExec() execHealth {
	health := execHealth{CheckedAt: time.Now().UTC().Format(time.RFC3339)}

	name, args := probeCommand()
	err, exitCode := runProbe(name, args)
	if err != nil {
		health.OK = false
		health.Error = err.Error()
		health.ExitCode = exitCode
		if exitCode == statusDllInitFailed {
			health.SelfHeal = a.trySelfHealSession()
		}
		return health
	}
	health.OK = exitCode == 0
	health.ExitCode = exitCode
	if !health.OK {
		health.Error = fmt.Sprintf("子进程退出码 %d", exitCode)
	}
	return health
}

func probeCommand() (string, []string) {
	if runtime.GOOS == "windows" {
		return "cmd.exe", []string{"/d", "/s", "/c", "ver"}
	}
	return "/bin/sh", []string{"-c", "true"}
}

// trySelfHealSession 在检测到 0xC0000142 时尝试就地修复，不依赖任何子进程。
//
// 唯一能做的是把服务会话的 desktop heap 调大。该值只在系统启动时读取，
// 所以只能标记「需要重启」，不能指望立刻恢复。
func (a *Agent) trySelfHealSession() string {
	if runtime.GOOS != "windows" {
		return "非 Windows，跳过自愈"
	}
	a.log.Warnf("检测到 0xC0000142，尝试调大服务会话 SharedSection")
	if err := raiseSharedSection(4096); err != nil {
		return fmt.Sprintf("调大 SharedSection 失败: %v（需管理员权限或人工处理）", err)
	}
	return "已将 SharedSection 服务段调到 4096，重启电脑后生效；当前会话仍需重启机器才能恢复执行能力"
}
