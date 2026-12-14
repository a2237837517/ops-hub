package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"time"
)

func (a *Agent) handleUpgrade(msg Incoming) {
	if a.cfg.DisableRemoteUpgrade {
		a.log.Warnf("远程升级已禁用，忽略升级请求")
		return
	}
	if msg.URL == "" || msg.SHA256 == "" {
		a.log.Warnf("升级请求参数不完整")
		return
	}
	serverURL, err := url.Parse(a.cfg.Server)
	if err != nil {
		a.log.Warnf("服务端地址无效: %v", err)
		return
	}
	targetURL, err := url.Parse(msg.URL)
	if err != nil || (targetURL.Scheme != "https" && targetURL.Scheme != "http") {
		a.log.Warnf("升级地址无效: %s", msg.URL)
		return
	}
	if !strings.EqualFold(targetURL.Host, serverURL.Host) {
		a.log.Warnf("拒绝非 Hub 域名的升级地址: %s", msg.URL)
		return
	}

	a.log.Infof("开始下载升级包: %s", msg.URL)
	client := &http.Client{
		Timeout: 10 * time.Minute,
		Transport: &http.Transport{
			Proxy:           a.proxyFunc(),
			TLSClientConfig: a.tlsConfig(),
		},
	}
	resp, err := client.Get(msg.URL)
	if err != nil {
		a.log.Errorf("下载升级包失败: %v", err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		a.log.Errorf("下载升级包失败: HTTP %d", resp.StatusCode)
		return
	}

	exePath, err := os.Executable()
	if err != nil {
		a.log.Errorf("获取当前程序路径失败: %v", err)
		return
	}
	newPath := exePath + ".new"
	tmpPath := newPath + ".part"
	file, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		a.log.Errorf("创建升级文件失败: %v", err)
		return
	}

	hasher := sha256.New()
	reader := io.Reader(resp.Body)
	if msg.Size > 0 {
		reader = io.LimitReader(resp.Body, msg.Size+1)
	}
	written, copyErr := io.Copy(io.MultiWriter(file, hasher), reader)
	closeErr := file.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		a.log.Errorf("写入升级文件失败: %v", copyErr)
		return
	}
	if msg.Size > 0 && written > msg.Size {
		_ = os.Remove(tmpPath)
		a.log.Errorf("升级文件超过声明大小")
		return
	}
	sum := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(sum, msg.SHA256) {
		_ = os.Remove(tmpPath)
		a.log.Errorf("升级文件校验失败: got %s want %s", sum, msg.SHA256)
		return
	}
	if err := os.Rename(tmpPath, newPath); err != nil {
		_ = os.Remove(tmpPath)
		a.log.Errorf("保存升级文件失败: %v", err)
		return
	}

	// 关键：先让新二进制自己启动一次。看不懂的系统版本、缺 DLL、架构不对，
	// 都会在这里失败，此时旧进程还在跑，直接取消升级，不会把客户端弄丢。
	a.log.Infof("升级前自检新版本: %s", newPath)
	if err := preflightUpgradeBinary(newPath, msg.Version); err != nil {
		_ = os.Remove(newPath)
		a.log.Errorf("升级包自检失败，保持当前版本运行: %v", err)
		_ = a.send(map[string]any{
			"type":    "agent.upgrade.error",
			"message": fmt.Sprintf("升级包自检失败，已取消升级: %v", err),
		})
		return
	}

	_ = a.send(map[string]any{"type": "agent.upgrade.ready", "version": msg.Version})
	a.log.Infof("升级包校验通过，准备替换并重启: %s", newPath)
	if err := applyUpgrade(exePath, newPath, msg.Version); err != nil {
		a.log.Errorf("启动升级程序失败: %v", err)
		_ = a.send(map[string]any{
			"type":    "agent.upgrade.error",
			"message": fmt.Sprintf("启动升级程序失败: %v", err),
		})
		return
	}
	_ = a.send(map[string]any{"type": "agent.upgrade.started", "version": msg.Version})
	// 让出进程：文件已被替换，退出后由 updater/服务管理器重新拉起。
	time.Sleep(500 * time.Millisecond)
	a.closeConn()
	os.Exit(0)
}

// preflightUpgradeBinary 在替换前跑一次 `new --version`：
// 如果新二进制因为系统版本 / 缺少 DLL / 架构不对根本起不来，直接取消升级。
// 这一步比任何回滚都值钱，因为它保证旧进程从头到尾都没被替换。
func preflightUpgradeBinary(newPath, expectedVersion string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, newPath, "version").CombinedOutput()
	text := strings.TrimSpace(string(output))
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return fmt.Errorf("新版本启动超时")
		}
		return fmt.Errorf("新版本无法启动: %v (%s)", err, text)
	}
	if !strings.Contains(text, "ops-hub-agent") {
		return fmt.Errorf("新版本自检输出异常: %s", text)
	}
	if expectedVersion != "" && !strings.Contains(text, expectedVersion) {
		return fmt.Errorf("新版本自检版本不符: got %q want %s", text, expectedVersion)
	}
	return nil
}
