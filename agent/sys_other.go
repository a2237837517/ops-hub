//go:build !linux && !windows

package main

import "fmt"

func listPlatformServices(_ string, _ int) ([]map[string]any, error) {
	return nil, fmt.Errorf("当前平台暂不支持服务列表")
}

func controlPlatformService(name, action string) error {
	return fmt.Errorf("当前平台暂不支持服务操作: %s %s", action, name)
}
