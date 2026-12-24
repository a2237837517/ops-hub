//go:build windows

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	defaultServiceName = "OpsHubAgent"
	serviceDisplayName = "Ops Hub Agent"
	serviceDescription = "Ops Hub remote operations agent (outbound WebSocket, no inbound port)"
)

// serviceName 可由 --service-name 覆盖，用于同一台机器并行安装测试实例，
// 避免测试实例顶掉正在排障的旧服务。
var serviceName = defaultServiceName

func defaultSpoolDir() string {
	if programData := os.Getenv("ProgramData"); programData != "" {
		return filepath.Join(programData, "OpsHubAgent")
	}
	return `C:\ProgramData\OpsHubAgent`
}

func machineID() string {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Cryptography`, registry.QUERY_VALUE)
	if err == nil {
		defer key.Close()
		if value, _, err := key.GetStringValue("MachineGuid"); err == nil && value != "" {
			return value
		}
	}
	hostname, _ := os.Hostname()
	return hostname + "-" + firstMAC()
}

var (
	firmwareUUIDOnce sync.Once
	firmwareUUID     string
)

// firmwareUUIDValue 读取主板/虚拟机的 SMBIOS UUID。整机克隆后 MachineGuid 会重复，
// 但虚拟化平台通常会重新生成 SMBIOS UUID，用它可以把两台机器区分开。
func firmwareUUIDValue() string {
	firmwareUUIDOnce.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, "wmic", "csproduct", "get", "uuid", "/value").Output()
		if err != nil {
			return
		}
		for _, line := range strings.Split(string(out), "\n") {
			line = strings.TrimSpace(line)
			if len(line) > 5 && strings.EqualFold(line[:5], "UUID=") {
				value := strings.TrimSpace(line[5:])
				if value != "" && !strings.EqualFold(value, "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF") {
					firmwareUUID = strings.ToUpper(value)
				}
				return
			}
		}
	})
	return firmwareUUID
}

// machineKey 是稳定的机器标识哈希，用于判断 agent-state.json 是否来自本机。
func machineKey() string {
	sum := sha256.Sum256([]byte(machineID()))
	return hex.EncodeToString(sum[:])
}

// machineFingerprint 额外混入 SMBIOS UUID，用来识别整机克隆。
// 拿不到固件 UUID 时返回空串，宁可少一次检测，也不要误判导致重新注册。
func machineFingerprint() string {
	uuid := firmwareUUIDValue()
	if uuid == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(machineID() + "|" + uuid))
	return hex.EncodeToString(sum[:])
}

func firstMAC() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return "no-mac"
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback == 0 && iface.HardwareAddr.String() != "" {
			return iface.HardwareAddr.String()
		}
	}
	return "no-mac"
}

func fileIDOf(path string, info os.FileInfo) string {
	f, err := os.Open(path)
	if err != nil {
		return strconv.FormatInt(info.ModTime().UnixNano(), 10)
	}
	defer f.Close()
	var data windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &data); err != nil {
		return strconv.FormatInt(info.ModTime().UnixNano(), 10)
	}
	return fmt.Sprintf("%d:%d:%d", data.VolumeSerialNumber, data.FileIndexHigh, data.FileIndexLow)
}

func killTree(pid int) {
	if pid <= 0 {
		return
	}
	_ = exec.Command("taskkill", "/PID", strconv.Itoa(pid), "/T", "/F").Run()
	if process, err := os.FindProcess(pid); err == nil {
		_ = process.Kill()
	}
}

func configureProcess(_ *exec.Cmd) {
	// Windows 下用 taskkill /T 杀进程树；不需要额外 SysProcAttr。
}

func currentUserName() string {
	if user := os.Getenv("USERNAME"); user != "" {
		return user
	}
	return ""
}

func isServiceMode() bool {
	ok, err := svc.IsWindowsService()
	return err == nil && ok
}

func runService(configPath string) error {
	return svc.Run(serviceName, &serviceHandler{configPath: configPath})
}

type serviceHandler struct {
	configPath string
}

// 升级后用 SCM 重新拉起时，服务需要以 Stopped 正常返回，让 SCM 决定是否重启；
// 这里显式区分，避免升级路径和普通停止混在一起。

func (h *serviceHandler) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending}
	cfg, err := LoadConfig(h.configPath)
	if err != nil {
		changes <- svc.Status{State: svc.Stopped}
		return false, 1
	}
	logger := NewLogger(cfg)
	if cfg.StateReset {
		logger.Warnf("agent-state.json 来自另一台机器，已丢弃旧身份并重新生成 clientId=%s", cfg.ClientID)
	}
	agent := NewAgent(cfg, logger)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		agent.Run(ctx)
		close(done)
	}()
	changes <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	go ensureServiceRecovery()
	for request := range requests {
		switch request.Cmd {
		case svc.Interrogate:
			changes <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
		case svc.Stop, svc.Shutdown:
			changes <- svc.Status{State: svc.StopPending}
			cancel()
			select {
			case <-done:
			case <-time.After(15 * time.Second):
				logger.Warnf("等待 agent 退出超时")
			}
			logger.Close()
			return false, 0
		}
	}
	cancel()
	<-done
	logger.Close()
	return false, 0
}

func installService(configPath string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	absConfig, err := filepath.Abs(configPath)
	if err != nil {
		return err
	}
	if _, err := os.Stat(absConfig); err != nil {
		return fmt.Errorf("配置文件不存在: %s", absConfig)
	}
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("连接服务管理器失败（请用管理员运行）: %w", err)
	}
	defer manager.Disconnect()
	if existing, err := manager.OpenService(serviceName); err == nil {
		existing.Close()
		return fmt.Errorf("服务 %s 已存在，请先 uninstall", serviceName)
	}
	displayName := serviceDisplayName
	if serviceName != defaultServiceName {
		displayName = fmt.Sprintf("%s (%s)", serviceDisplayName, serviceName)
	}
	service, err := manager.CreateService(
		serviceName,
		exe,
		mgr.Config{
			DisplayName: displayName,
			Description: serviceDescription,
			StartType:   mgr.StartAutomatic,
		},
		"run", "--config", absConfig, "--service-name", serviceName,
	)
	if err != nil {
		return fmt.Errorf("创建服务失败: %w", err)
	}
	defer service.Close()
	if err := service.Start(); err != nil {
		return fmt.Errorf("启动服务失败: %w", err)
	}
	// 崩溃/异常退出时由 SCM 自动拉起
	if err := exec.Command("sc.exe", "failure", serviceName, "reset=", "86400", "actions=", "restart/5000/restart/10000/restart/30000").Run(); err != nil {
		fmt.Printf("警告: 设置服务自动恢复失败: %v\n", err)
	}
	fmt.Printf("服务 %s 已安装并启动\n", serviceName)
	return nil
}

// ensureServiceRecovery 让老版本安装的服务也具备崩溃自动恢复能力。
// 安装时已经设置过；这里每次启动再设一次，保证“替换 exe 升级”的机器也能修好。
// ensureServiceRecovery 让服务具备“异常退出/升级后自动重启”的能力。
// 全程走 SCM API，不调用 sc.exe：客户端 Session 0 起不了子进程时，sc.exe 也跑不动。
func ensureServiceRecovery() {
	manager, err := mgr.Connect()
	if err != nil {
		return
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(serviceName)
	if err != nil {
		return
	}
	defer service.Close()

	actions := []mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 10 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 30 * time.Second},
	}
	if err := service.SetRecoveryActions(actions, 86400); err != nil {
		return
	}
	// 关键：升级后进程是正常退出（exit 0），默认不会被当成失败。
	// 打开这个开关，非崩溃退出也会触发上面的重启动作，升级才能真正完成热重启。
	_ = service.SetRecoveryActionsOnNonCrashFailures(true)
}

func uninstallService() error {
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("连接服务管理器失败（请用管理员运行）: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(serviceName)
	if err != nil {
		return fmt.Errorf("打开服务失败: %w", err)
	}
	defer service.Close()
	_, _ = service.Control(svc.Stop)
	time.Sleep(time.Second)
	if err := service.Delete(); err != nil {
		return fmt.Errorf("删除服务失败: %w", err)
	}
	fmt.Printf("服务 %s 已卸载\n", serviceName)
	return nil
}

// applyUpgrade 在进程内完成「替换二进制 + 重启服务」，不再依赖外部 cmd.exe。
//
// 原来的实现写一个 ops-agent-update.cmd 再 cmd.exe /c 执行，缺点很致命：
//   - 客户端 Session 0 起不了子进程时（0xC0000142），cmd.exe 直接失败，升级静默失败；
//   - 依赖 `sc stop` 之后的固定等待，慢且容易卡在中间态。
//
// 新实现只做文件操作，重启交给 SCM：
//  1. 把当前 exe 改名成 .bak，再把 .new 改名成正式名（Windows 允许重命名运行中的映像）；
//  2. 更新服务配置指向新 exe；
//  3. 本进程返回后由 SCM 拉起（服务模式下 Execute 正常返回 → SCM 启动服务）。
func applyUpgrade(exePath, newPath, newVersion string) error {
	backup := exePath + ".bak"
	marker := exePath + ".health"

	// 清掉上一次升级留下的 marker / 备份，避免看门狗把旧标记当成新版本健康。
	_ = os.Remove(marker)
	_ = os.Remove(backup)

	if isServiceMode() {
		// 看门狗必须在动二进制之前起来。它运行的是当前这份可用版本，
		// 新版本起不来时由它还原 .bak 并拉起旧服务。
		if err := installUpgradeWatchdog(exePath, backup, marker, serviceName, newVersion); err != nil {
			return fmt.Errorf("安装升级看门狗失败，已取消升级: %w", err)
		}
	}

	// 当前进程正在执行的映像不能删除或覆盖，但可以改名。
	if err := os.Rename(exePath, backup); err != nil {
		if isServiceMode() {
			removeUpgradeWatchdog(exePath)
		}
		return fmt.Errorf("重命名当前程序失败: %w", err)
	}
	if err := os.Rename(newPath, exePath); err != nil {
		// 顶不上去必须把自己挪回来，否则机器上就没有可执行文件了。
		_ = os.Rename(backup, exePath)
		if isServiceMode() {
			removeUpgradeWatchdog(exePath)
		}
		return fmt.Errorf("替换新程序失败: %w", err)
	}

	if isServiceMode() {
		// 只更新配置，不在这里 Start：当前进程还没退出，SCM 会把它当成已在运行。
		// 服务路径本来指向同一个 exe；这里失败也不阻断升级，由看门狗按健康状态决定是否回滚。
		if err := updateServiceBinaryPath(exePath); err != nil {
			writeUpgradeLog(exePath, "update service binary path failed: "+err.Error())
		}
		return nil
	}

	// 前台模式：按原命令行重新拉起一个新进程，然后让当前进程退出。
	// 新进程拉不起来就立刻把自己换回去。
	args := append([]string{"run"}, os.Args[2:]...)
	cmd := exec.Command(exePath, args...)
	cmd.Dir = filepath.Dir(exePath)
	if err := cmd.Start(); err != nil {
		_ = os.Rename(exePath, exePath+".failed")
		_ = os.Rename(backup, exePath)
		return fmt.Errorf("重新启动 agent 失败，已回滚: %w", err)
	}
	return nil
}

// updateServiceBinaryPath 只改服务指向的可执行文件路径，不启动服务。
// 服务重启由 SCM 在进程退出后完成。
func updateServiceBinaryPath(exePath string) error {
	return updateServiceBinaryPathFor(serviceName, exePath)
}

func updateServiceBinaryPathFor(name, exePath string) error {
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("连接服务管理器失败: %w", err)
	}
	defer manager.Disconnect()

	service, err := manager.OpenService(name)
	if err != nil {
		return fmt.Errorf("打开服务失败: %w", err)
	}
	defer service.Close()

	cfg, err := service.Config()
	if err != nil {
		return fmt.Errorf("读取服务配置失败: %w", err)
	}
	// 保留原有启动参数，只替换程序路径。
	args := ""
	if idx := strings.Index(strings.ToLower(cfg.BinaryPathName), `" run`); idx >= 0 {
		args = cfg.BinaryPathName[idx+1:]
	} else {
		// 兜底：原配置没有引号时按空格切出 exe 之后的部分
		fields := strings.Fields(cfg.BinaryPathName)
		if len(fields) > 1 {
			args = " " + strings.Join(fields[1:], " ")
		}
	}
	cfg.BinaryPathName = fmt.Sprintf(`"%s"%s`, exePath, args)
	return service.UpdateConfig(cfg)
}

// Windows 没有 euid 概念，权限探测走原生 token（不启动 PowerShell）。
func osGeteuid() int { return -1 }

func isElevatedPlatform() bool {
	return windows.GetCurrentProcessToken().IsElevated()
}

func exitStatusOf(state *os.ProcessState) (int, string) {
	if state == nil {
		return -1, ""
	}
	return state.ExitCode(), ""
}
