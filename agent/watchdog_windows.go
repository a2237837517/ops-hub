//go:build windows

package main

import (
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	watchdogServiceName    = "OpsHubAgentWatchdog"
	watchdogServiceDisplay = "Ops Hub Agent Upgrade Watchdog"
	watchdogTimeout        = 5 * time.Minute
)

// runWatchdog 以独立 Windows 服务运行。它用的二进制是升级前的旧版本，
// 所以新版本起不来也能执行回滚。
func runWatchdog(opts watchdogOptions) error {
	if opts.TargetExe == "" || opts.Backup == "" || opts.TargetService == "" {
		return fmt.Errorf("watchdog 参数不完整")
	}
	if opts.ServiceName == "" {
		opts.ServiceName = watchdogServiceName
	}
	if opts.Timeout <= 0 {
		opts.Timeout = watchdogTimeout
	}
	return svc.Run(opts.ServiceName, &watchdogHandler{opts: opts})
}

type watchdogHandler struct {
	opts watchdogOptions
}

func (h *watchdogHandler) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending}

	startedAt := time.Now()
	expectedVersion := ""
	if state, err := readUpgradeState(h.opts.StatePath); err == nil {
		if t, err := time.Parse(time.RFC3339Nano, state.StartedAt); err == nil {
			startedAt = t
		}
		expectedVersion = state.Version
	} else if info, statErr := os.Stat(h.opts.Backup); statErr == nil {
		// 状态文件丢了但备份还在：用备份的修改时间当升级开始时间。
		startedAt = info.ModTime()
	} else {
		// 既没有状态文件也没有备份，没有可回滚的东西，直接退出。
		deleteService(h.opts.ServiceName)
		return false, 0
	}
	changes <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}

	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	deadline := time.Now().Add(h.opts.Timeout)
	lastStartAttempt := time.Time{}

	for {
		select {
		case <-ticker.C:
			if h.healthy(startedAt, expectedVersion) {
				h.cleanupSuccess()
				return false, 0
			}
			// SCM 没把新服务拉起来时，看门狗主动拉一次，避免误判成升级失败。
			if time.Since(lastStartAttempt) > 10*time.Second {
				if state, err := queryServiceState(h.opts.TargetService); err == nil && state == svc.Stopped {
					_ = startService(h.opts.TargetService)
					lastStartAttempt = time.Now()
				}
			}
			if time.Now().After(deadline) {
				h.rollback()
				return false, 0
			}
		case req := <-requests:
			switch req.Cmd {
			case svc.Interrogate:
				changes <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
			case svc.Stop, svc.Shutdown:
				// 人工停止看门狗不触发回滚，避免误还原。
				return false, 0
			}
		}
	}
}

// healthy 只认「升级开始之后、目标版本自己写入」的 marker，且目标服务确实在跑。
// 带版本号是为了避免旧进程在升级窗口内重连写 marker，被误判成新版本已健康。
func (h *watchdogHandler) healthy(startedAt time.Time, expectedVersion string) bool {
	info, err := os.Stat(h.opts.Marker)
	if err != nil || !info.ModTime().After(startedAt) {
		return false
	}
	if expectedVersion != "" {
		raw, err := os.ReadFile(h.opts.Marker)
		if err != nil || !strings.Contains(string(raw), expectedVersion) {
			return false
		}
	}
	state, err := queryServiceState(h.opts.TargetService)
	return err == nil && state == svc.Running
}

func (h *watchdogHandler) cleanupSuccess() {
	// 保留 .bak 作为人工兜底（下次升级会先删掉它再生成新的），
	// 只清理状态文件和看门狗服务。
	writeUpgradeLog(h.opts.TargetExe, "upgrade healthy, commit: keep backup "+h.opts.Backup)
	_ = os.Remove(h.opts.StatePath)
	deleteService(h.opts.ServiceName)
	scheduleSelfDelete()
}

func (h *watchdogHandler) rollback() {
	writeUpgradeLog(h.opts.TargetExe, "upgrade not healthy before timeout, rolling back")
	if _, err := os.Stat(h.opts.Backup); err != nil {
		// 升级还没走到改名就中断了：没有备份可还原，至少保证目标服务是起来的。
		writeUpgradeLog(h.opts.TargetExe, "backup missing, keep current binary and ensure service started")
		_ = startService(h.opts.TargetService)
	} else if err := restoreBackupAndStart(h.opts.TargetService, h.opts.TargetExe, h.opts.Backup); err != nil {
		writeUpgradeLog(h.opts.TargetExe, "rollback failed: "+err.Error())
	} else {
		writeUpgradeLog(h.opts.TargetExe, "rollback ok: restored backup and started old service")
	}
	_ = os.Remove(h.opts.StatePath)
	deleteService(h.opts.ServiceName)
	scheduleSelfDelete()
}

// installUpgradeWatchdog 在替换二进制之前安装并启动看门狗服务。
// 任何一步失败都返回错误，调用方会取消升级、保持旧版本继续运行。
func installUpgradeWatchdog(targetExe, backup, marker, targetService, version string) error {
	self, err := os.Executable()
	if err != nil {
		return fmt.Errorf("获取当前程序路径失败: %w", err)
	}
	watchdogExe := targetExe + ".watchdog.exe"
	if err := copyFile(self, watchdogExe); err != nil {
		return fmt.Errorf("复制看门狗程序失败: %w", err)
	}

	statePath := targetExe + ".upgrade.json"
	state := &upgradeState{
		StartedAt:     time.Now().UTC().Format(time.RFC3339Nano),
		TargetExe:     targetExe,
		Backup:        backup,
		TargetService: targetService,
		Version:       version,
	}
	if err := writeUpgradeState(statePath, state); err != nil {
		_ = os.Remove(watchdogExe)
		return fmt.Errorf("写入升级状态失败: %w", err)
	}

	manager, err := mgr.Connect()
	if err != nil {
		_ = os.Remove(watchdogExe)
		_ = os.Remove(statePath)
		return fmt.Errorf("连接服务管理器失败: %w", err)
	}
	defer manager.Disconnect()

	// 清理上一次升级残留的看门狗服务。
	if old, err := manager.OpenService(watchdogServiceName); err == nil {
		_, _ = old.Control(svc.Stop)
		_ = old.Delete()
		old.Close()
		for i := 0; i < 20; i++ {
			if probe, err := manager.OpenService(watchdogServiceName); err != nil {
				break
			} else {
				probe.Close()
				time.Sleep(500 * time.Millisecond)
			}
		}
	}

	args := []string{
		"watchdog",
		"--target-exe", targetExe,
		"--backup", backup,
		"--target-service", targetService,
		"--marker", marker,
		"--state", statePath,
		"--timeout", "300",
		"--watchdog-service", watchdogServiceName,
	}
	watchdog, err := manager.CreateService(
		watchdogServiceName,
		watchdogExe,
		mgr.Config{
			DisplayName: watchdogServiceDisplay,
			Description: "Rolls back a failed Ops Hub Agent upgrade automatically",
			StartType:   mgr.StartAutomatic,
		},
		args...,
	)
	if err != nil {
		_ = os.Remove(watchdogExe)
		_ = os.Remove(statePath)
		return fmt.Errorf("创建看门狗服务失败: %w", err)
	}
	defer watchdog.Close()

	if err := watchdog.Start(); err != nil {
		_ = watchdog.Delete()
		_ = os.Remove(watchdogExe)
		_ = os.Remove(statePath)
		return fmt.Errorf("启动看门狗服务失败: %w", err)
	}
	writeUpgradeLog(targetExe, "watchdog started, waiting for new agent health marker")
	return nil
}

func removeUpgradeWatchdog(targetExe string) {
	manager, err := mgr.Connect()
	if err == nil {
		if service, err := manager.OpenService(watchdogServiceName); err == nil {
			_, _ = service.Control(svc.Stop)
			_ = service.Delete()
			service.Close()
		}
		manager.Disconnect()
	}
	_ = os.Remove(targetExe + ".watchdog.exe")
	_ = os.Remove(targetExe + ".upgrade.json")
}

func restoreBackupAndStart(serviceName, targetExe, backup string) error {
	if _, err := os.Stat(backup); err != nil {
		return fmt.Errorf("备份不存在: %w", err)
	}
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("连接服务管理器失败: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(serviceName)
	if err != nil {
		return fmt.Errorf("打开目标服务失败: %w", err)
	}
	defer service.Close()

	if status, err := service.Query(); err == nil && status.State != svc.Stopped {
		_, _ = service.Control(svc.Stop)
		if !waitServiceState(service, svc.Stopped, 20*time.Second) {
			if status, err := service.Query(); err == nil && status.ProcessId != 0 {
				killProcess(status.ProcessId)
				waitServiceState(service, svc.Stopped, 10*time.Second)
			}
		}
	}

	// 把起不来的新版本挪走，避免还原时覆盖失败。
	if _, err := os.Stat(targetExe); err == nil {
		_ = os.Remove(targetExe + ".failed")
		if err := os.Rename(targetExe, targetExe+".failed"); err != nil {
			return fmt.Errorf("移走新版本失败: %w", err)
		}
	}
	if err := os.Rename(backup, targetExe); err != nil {
		return fmt.Errorf("还原备份失败: %w", err)
	}
	if err := updateServiceBinaryPathFor(serviceName, targetExe); err != nil {
		return fmt.Errorf("更新服务路径失败: %w", err)
	}
	if err := service.Start(); err != nil {
		return fmt.Errorf("启动旧服务失败: %w", err)
	}
	setNormalRecovery(service)
	return nil
}

func queryServiceState(name string) (svc.State, error) {
	manager, err := mgr.Connect()
	if err != nil {
		return svc.Stopped, err
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		return svc.Stopped, err
	}
	defer service.Close()
	status, err := service.Query()
	if err != nil {
		return svc.Stopped, err
	}
	return status.State, nil
}

func startService(name string) error {
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		return err
	}
	defer service.Close()
	return service.Start()
}

func waitServiceState(service *mgr.Service, want svc.State, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if status, err := service.Query(); err == nil && status.State == want {
			return true
		}
		time.Sleep(500 * time.Millisecond)
	}
	return false
}

func killProcess(pid uint32) {
	handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return
	}
	defer windows.CloseHandle(handle)
	_ = windows.TerminateProcess(handle, 1)
}

func setNormalRecovery(service *mgr.Service) {
	actions := []mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 10 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 30 * time.Second},
	}
	_ = service.SetRecoveryActions(actions, 86400)
	_ = service.SetRecoveryActionsOnNonCrashFailures(true)
}

// deleteService 只标记删除，不向自己发送 Stop（在服务处理函数里 Stop 自己会死锁）。
func deleteService(name string) {
	manager, err := mgr.Connect()
	if err != nil {
		return
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		return
	}
	defer service.Close()
	_ = service.Delete()
}

func scheduleSelfDelete() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	path, err := windows.UTF16PtrFromString(exe)
	if err != nil {
		return
	}
	_ = windows.MoveFileEx(path, nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT)
}

func writeUpgradeLog(targetExe, message string) {
	file, err := os.OpenFile(targetExe+".upgrade.log", os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	defer file.Close()
	_, _ = fmt.Fprintf(file, "%s %s\n", time.Now().Format(time.RFC3339), message)
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		return err
	}
	return out.Sync()
}
