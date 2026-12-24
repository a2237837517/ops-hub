package main

import (
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	gnet "github.com/shirou/gopsutil/v3/net"
	"github.com/shirou/gopsutil/v3/process"
)

type SysWaitParams struct {
	Type       string `json:"type"`
	Target     string `json:"target"`
	TimeoutMs  int64  `json:"timeoutMs"`
	IntervalMs int64  `json:"intervalMs"`
}

type SysProcessesParams struct {
	Filter string `json:"filter"`
	Limit  int    `json:"limit"`
}

type SysPortsParams struct {
	Port          int  `json:"port"`
	ListeningOnly bool `json:"listeningOnly"`
	Limit         int  `json:"limit"`
}

type SysServicesParams struct {
	Filter string `json:"filter"`
	Limit  int    `json:"limit"`
}

type SysServiceParams struct {
	Name   string `json:"name"`
	Action string `json:"action"`
}

func sysWait(p SysWaitParams) (any, error) {
	kind := strings.ToLower(strings.TrimSpace(p.Type))
	target := strings.TrimSpace(p.Target)
	if kind == "" || target == "" {
		return nil, fmt.Errorf("wait 需要 type 和 target")
	}
	if kind == "job" {
		return nil, fmt.Errorf("job 类型由 hub 本地等待，不走 agent")
	}
	timeoutMs := p.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 120_000
	}
	if timeoutMs > 600_000 {
		timeoutMs = 600_000
	}
	intervalMs := p.IntervalMs
	if intervalMs <= 0 {
		intervalMs = 200
	}
	if intervalMs < 50 {
		intervalMs = 50
	}
	start := time.Now()
	deadline := start.Add(time.Duration(timeoutMs) * time.Millisecond)
	polls := 0
	var lastDetail string
	for {
		polls++
		ready, detail, err := sysWaitCheck(kind, target)
		lastDetail = detail
		if err != nil {
			return nil, err
		}
		if ready {
			return map[string]any{
				"ready":     true,
				"type":      kind,
				"target":    target,
				"polls":     polls,
				"elapsedMs": time.Since(start).Milliseconds(),
				"detail":    detail,
			}, nil
		}
		now := time.Now()
		if !now.Before(deadline) {
			return map[string]any{
				"ready":     false,
				"timeout":   true,
				"type":      kind,
				"target":    target,
				"polls":     polls,
				"elapsedMs": time.Since(start).Milliseconds(),
				"detail":    lastDetail,
			}, nil
		}
		sleep := time.Duration(intervalMs) * time.Millisecond
		if remain := time.Until(deadline); remain < sleep {
			sleep = remain
		}
		time.Sleep(sleep)
	}
}

func sysWaitCheck(kind, target string) (bool, string, error) {
	switch kind {
	case "port":
		port, err := strconv.Atoi(target)
		if err != nil || port <= 0 || port > 65535 {
			return false, "", fmt.Errorf("无效端口: %s", target)
		}
		conns, err := gnet.Connections("tcp")
		if err != nil {
			return false, "", err
		}
		for _, c := range conns {
			if int(c.Laddr.Port) == port && strings.EqualFold(c.Status, "LISTEN") {
				return true, fmt.Sprintf("%s:%d LISTEN pid=%d", c.Laddr.IP, c.Laddr.Port, c.Pid), nil
			}
		}
		return false, "not listening", nil
	case "process":
		name, cmdNeedle := target, strings.ToLower(target)
		if strings.HasSuffix(strings.ToLower(name), ".exe") {
			name = name[:len(name)-4]
		}
		procs, err := process.Processes()
		if err != nil {
			return false, "", err
		}
		for _, p := range procs {
			n, _ := p.Name()
			base := n
			if strings.HasSuffix(strings.ToLower(base), ".exe") {
				base = base[:len(base)-4]
			}
			if strings.EqualFold(base, name) {
				return true, fmt.Sprintf("pid=%d name=%s", p.Pid, n), nil
			}
			if cmd, err := p.Cmdline(); err == nil && strings.Contains(strings.ToLower(cmd), cmdNeedle) {
				return true, fmt.Sprintf("pid=%d cmdline match", p.Pid), nil
			}
		}
		return false, "not found", nil
	case "file":
		if _, err := os.Stat(target); err != nil {
			if os.IsNotExist(err) {
				return false, "not exists", nil
			}
			return false, err.Error(), nil
		}
		return true, "exists", nil
	default:
		return false, "", fmt.Errorf("不支持的 wait 类型: %s", kind)
	}
}

func sysProcesses(p SysProcessesParams) (any, error) {
	limit := p.Limit
	if limit <= 0 {
		limit = 200
	}
	if limit > 2000 {
		limit = 2000
	}
	filter := strings.ToLower(strings.TrimSpace(p.Filter))
	procs, err := process.Processes()
	if err != nil {
		return nil, err
	}
	names := make(map[int32]string, len(procs))
	list := make([]map[string]any, 0, len(procs))
	for _, p := range procs {
		name, _ := p.Name()
		names[p.Pid] = name
		cmdline, _ := p.Cmdline()
		if filter != "" {
			pidText := strconv.Itoa(int(p.Pid))
			haystack := strings.ToLower(name + " " + cmdline + " " + pidText)
			if !strings.Contains(haystack, filter) {
				continue
			}
		}
		ppid, _ := p.Ppid()
		item := map[string]any{
			"pid":     p.Pid,
			"ppid":    ppid,
			"name":    name,
			"cmdline": cmdline,
		}
		if user, err := p.Username(); err == nil && user != "" {
			item["user"] = user
		}
		if ts, err := p.CreateTime(); err == nil && ts > 0 {
			item["createdAt"] = time.UnixMilli(ts).UTC().Format(time.RFC3339)
		}
		if mem, err := p.MemoryInfo(); err == nil && mem != nil {
			item["rssBytes"] = mem.RSS
		}
		list = append(list, item)
		if len(list) >= limit {
			break
		}
	}
	sort.Slice(list, func(i, j int) bool {
		pi, _ := list[i]["pid"].(int32)
		pj, _ := list[j]["pid"].(int32)
		return pi < pj
	})
	return map[string]any{
		"count":       len(list),
		"truncated":   len(list) >= limit,
		"processes":   list,
		"totalSeen":   len(procs),
		"collectedAt": time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func sysPorts(p SysPortsParams) (any, error) {
	limit := p.Limit
	if limit <= 0 {
		limit = 300
	}
	if limit > 2000 {
		limit = 2000
	}
	conns, err := gnet.Connections("all")
	if err != nil {
		return nil, err
	}
	procNames := map[int32]string{}
	needNames := true
	list := make([]map[string]any, 0, 128)
	for _, c := range conns {
		if p.Port > 0 && int(c.Laddr.Port) != p.Port && int(c.Raddr.Port) != p.Port {
			continue
		}
		status := c.Status
		if p.ListeningOnly && !strings.EqualFold(status, "LISTEN") {
			continue
		}
		if status == "" {
			status = "NONE"
		}
		item := map[string]any{
			"proto":         protoName(c.Type),
			"localAddress":  c.Laddr.IP,
			"localPort":     c.Laddr.Port,
			"remoteAddress": c.Raddr.IP,
			"remotePort":    c.Raddr.Port,
			"state":         status,
			"pid":           c.Pid,
		}
		if c.Pid > 0 && needNames {
			if name, ok := procNames[c.Pid]; ok {
				if name != "" {
					item["processName"] = name
				}
			} else if proc, err := process.NewProcess(c.Pid); err == nil && proc != nil {
				name, _ := proc.Name()
				procNames[c.Pid] = name
				if name != "" {
					item["processName"] = name
				}
			} else {
				procNames[c.Pid] = ""
			}
		}
		list = append(list, item)
		if len(list) >= limit {
			break
		}
	}
	return map[string]any{
		"count":       len(list),
		"truncated":   len(list) >= limit,
		"connections": list,
		"collectedAt": time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func protoName(t uint32) string {
	switch t {
	case 1:
		return "tcp"
	case 2:
		return "udp"
	default:
		return "tcp"
	}
}

func sysServices(p SysServicesParams) (any, error) {
	limit := p.Limit
	if limit <= 0 {
		limit = 300
	}
	if limit > 2000 {
		limit = 2000
	}
	list, err := listPlatformServices(p.Filter, limit)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"count":       len(list),
		"truncated":   len(list) >= limit,
		"services":    list,
		"collectedAt": time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func sysService(p SysServiceParams) (any, error) {
	name := strings.TrimSpace(p.Name)
	action := strings.ToLower(strings.TrimSpace(p.Action))
	if name == "" || action == "" {
		return nil, fmt.Errorf("service 需要 name 和 action")
	}
	switch action {
	case "start", "stop", "restart":
	default:
		return nil, fmt.Errorf("不支持的 service 动作: %s", p.Action)
	}
	if err := controlPlatformService(name, action); err != nil {
		return nil, err
	}
	return map[string]any{"name": name, "action": action, "ok": true}, nil
}
