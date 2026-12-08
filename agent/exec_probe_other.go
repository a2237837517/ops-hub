//go:build !windows

package main

import (
	"os/exec"
)

// runProbe 起一个极轻的进程验证能否创建子进程（非 Windows）。
func runProbe(name string, args []string) (error, uint32) {
	cmd := exec.Command(name, args...)
	if err := cmd.Run(); err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			return nil, uint32(exitErr.ExitCode())
		}
		return err, 0
	}
	return nil, 0
}

// 非 Windows 平台没有 Session 0 desktop heap 问题，直接返回不支持。
func raiseSharedSection(targetKB int) error {
	return errNotWindows
}

var errNotWindows = probeError("仅 Windows 支持 SharedSection 调整")
