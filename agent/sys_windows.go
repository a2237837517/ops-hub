//go:build windows

package main

import (
	"fmt"
	"strings"
	"time"

	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func serviceStateName(state svc.State) string {
	switch state {
	case svc.Stopped:
		return "stopped"
	case svc.StartPending:
		return "start_pending"
	case svc.StopPending:
		return "stop_pending"
	case svc.Running:
		return "running"
	case svc.ContinuePending:
		return "continue_pending"
	case svc.PausePending:
		return "pause_pending"
	case svc.Paused:
		return "paused"
	default:
		return fmt.Sprintf("unknown(%d)", state)
	}
}

func serviceStartTypeName(t uint32) string {
	switch t {
	case mgr.StartAutomatic:
		return "auto"
	case mgr.StartManual:
		return "manual"
	case mgr.StartDisabled:
		return "disabled"
	default:
		return fmt.Sprintf("%d", t)
	}
}

func listPlatformServices(filter string, limit int) ([]map[string]any, error) {
	m, err := mgr.Connect()
	if err != nil {
		return nil, fmt.Errorf("连接服务管理器失败: %w", err)
	}
	defer m.Disconnect()
	names, err := m.ListServices()
	if err != nil {
		return nil, err
	}
	needle := strings.ToLower(strings.TrimSpace(filter))
	out := make([]map[string]any, 0, minInt(len(names), limit))
	for _, name := range names {
		s, err := m.OpenService(name)
		if err != nil {
			continue
		}
		q, qerr := s.Query()
		cfg, cerr := s.Config()
		s.Close()
		if qerr != nil {
			continue
		}
		display := name
		startType := ""
		if cerr == nil {
			if cfg.DisplayName != "" {
				display = cfg.DisplayName
			}
			startType = serviceStartTypeName(cfg.StartType)
		}
		if needle != "" && !strings.Contains(strings.ToLower(name+" "+display), needle) {
			continue
		}
		out = append(out, map[string]any{
			"name":        name,
			"displayName": display,
			"state":       serviceStateName(q.State),
			"startType":   startType,
			"pid":         q.ProcessId,
		})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func controlPlatformService(name, action string) error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("连接服务管理器失败: %w", err)
	}
	defer m.Disconnect()
	s, err := m.OpenService(name)
	if err != nil {
		return fmt.Errorf("打开服务失败: %w", err)
	}
	defer s.Close()
	waitState := func(want svc.State, timeout time.Duration) error {
		deadline := time.Now().Add(timeout)
		for {
			q, qerr := s.Query()
			if qerr == nil && q.State == want {
				return nil
			}
			if time.Now().After(deadline) {
				return fmt.Errorf("等待服务状态超时")
			}
			time.Sleep(300 * time.Millisecond)
		}
	}
	switch action {
	case "start":
		if err := s.Start(); err != nil {
			return err
		}
		return nil
	case "stop":
		if _, err := s.Control(svc.Stop); err != nil {
			return err
		}
		return waitState(svc.Stopped, 20*time.Second)
	case "restart":
		if _, err := s.Control(svc.Stop); err != nil {
			return err
		}
		if err := waitState(svc.Stopped, 20*time.Second); err != nil {
			return err
		}
		return s.Start()
	default:
		return fmt.Errorf("不支持的 service 动作: %s", action)
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
