//go:build linux

package main

import (
	"fmt"
	"os/exec"
	"strings"
)

func listPlatformServices(filter string, limit int) ([]map[string]any, error) {
	cmd := exec.Command("systemctl", "list-units", "--type=service", "--all", "--no-pager", "--no-legend", "--plain")
	cmd.Env = append(cmd.Environ(), "LANG=C", "LC_ALL=C")
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("systemctl 不可用或执行失败: %w", err)
	}
	needle := strings.ToLower(strings.TrimSpace(filter))
	list := make([]map[string]any, 0, 64)
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		name := fields[0]
		load, active, sub := fields[1], fields[2], fields[3]
		desc := ""
		if len(fields) > 4 {
			desc = strings.Join(fields[4:], " ")
		}
		if needle != "" && !strings.Contains(strings.ToLower(name+" "+desc), needle) {
			continue
		}
		list = append(list, map[string]any{
			"name":        name,
			"displayName": desc,
			"state":       active + "/" + sub,
			"load":        load,
			"description": desc,
		})
		if len(list) >= limit {
			break
		}
	}
	return list, nil
}

func controlPlatformService(name, action string) error {
	allowed := map[string]bool{"start": true, "stop": true, "restart": true}
	if !allowed[action] {
		return fmt.Errorf("不支持的 service 动作: %s", action)
	}
	cmd := exec.Command("systemctl", action, name)
	cmd.Env = append(cmd.Environ(), "LANG=C", "LC_ALL=C")
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl %s %s 失败: %v: %s", action, name, err, strings.TrimSpace(string(out)))
	}
	return nil
}
