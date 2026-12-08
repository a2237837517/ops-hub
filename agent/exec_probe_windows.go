//go:build windows

package main

import (
	"os/exec"
	"strings"
	"syscall"
)

// runProbe 起一个极轻的进程验证能否创建子进程。
//
// 关键：把 CreateProcess 失败时的 Win32 错误码映射成退出码。
// 0xC0000142 (STATUS_DLL_INIT_FAILED) 表示进程能被创建但 DLL 初始化失败，
// Go 的 exec 会把它包成 *exec.ExitError 或直接返回 syscall.Errno，
// 两种情况都要能拿到 3221225794。
func runProbe(name string, args []string) (error, uint32) {
	cmd := exec.Command(name, args...)
	err := cmd.Run()
	if err == nil {
		return nil, 0
	}
	if exitErr, ok := err.(*exec.ExitError); ok {
		return nil, uint32(exitErr.ExitCode())
	}
	// 创建阶段就失败：从 syscall.Errno 里取原始 NTSTATUS
	if errno, ok := err.(syscall.Errno); ok {
		code := uint32(errno)
		if code == statusDllInitFailed {
			return nil, statusDllInitFailed
		}
		return err, code
	}
	// 有些包装会丢掉 Errno 类型，用错误文本兜底
	if strings.Contains(strings.ToUpper(err.Error()), "0XC0000142") ||
		strings.Contains(err.Error(), "3221225794") {
		return nil, statusDllInitFailed
	}
	return err, 0
}
