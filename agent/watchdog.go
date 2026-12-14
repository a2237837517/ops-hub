package main

import (
	"encoding/json"
	"os"
	"runtime"
	"time"
)

// watchdogOptions 是独立升级看门狗服务的运行参数。
// 看门狗用「升级前还在正常运行的 agent」二进制启动，所以即使新版本
// 完全起不来，它也能把 .bak 还原并重新拉起旧服务。
type watchdogOptions struct {
	TargetExe     string
	Backup        string
	TargetService string
	Marker        string
	StatePath     string
	Timeout       time.Duration
	ServiceName   string
}

type upgradeState struct {
	StartedAt     string `json:"startedAt"`
	TargetExe     string `json:"targetExe"`
	Backup        string `json:"backup"`
	TargetService string `json:"targetService"`
	Version       string `json:"version"`
}

func readUpgradeState(path string) (*upgradeState, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var state upgradeState
	if err := json.Unmarshal(raw, &state); err != nil {
		return nil, err
	}
	return &state, nil
}

func writeUpgradeState(path string, state *upgradeState) error {
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, raw, 0o644)
}

// writeHealthMarker 在新版本成功注册到 hub 后写时间戳。
// 看门狗只认「升级开始之后写入」的 marker，旧版本不会写。
func writeHealthMarker() {
	if runtime.GOOS != "windows" {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	_ = os.WriteFile(exe+".health", []byte(Version+" "+time.Now().UTC().Format(time.RFC3339Nano)), 0o644)
}
