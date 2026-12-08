//go:build windows

package main

import (
	"fmt"
	"strings"

	"golang.org/x/sys/windows/registry"
)

const sharedSectionKey = `SYSTEM\CurrentControlSet\Control\Session Manager\SubSystems`

// raiseSharedSection 把 SharedSection 的第三段（服务会话 desktop heap，单位 KB）调到 target。
//
// 格式形如：SharedSection=1024,20480,768
//   - 第一段：交互式会话 desktop heap
//   - 第二段：交互式会话共享堆
//   - 第三段：服务会话（Session 0）desktop heap ← 满了会导致 0xC0000142
//
// 该值只在系统启动时读取，所以必须在重启后才会真正生效。
func raiseSharedSection(targetKB int) error {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, sharedSectionKey, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()

	value, _, err := key.GetStringValue("Windows")
	if err != nil {
		return err
	}

	updated, changed, err := patchSharedSection(value, targetKB)
	if err != nil {
		return err
	}
	if !changed {
		return nil
	}
	return key.SetStringValue("Windows", updated)
}

// patchSharedSection 只改第三段，保留其余内容和格式。
func patchSharedSection(value string, targetKB int) (string, bool, error) {
	idx := strings.Index(strings.ToLower(value), "sharedsection=")
	if idx < 0 {
		return value, false, fmt.Errorf("SharedSection 字段不存在")
	}
	start := idx + len("sharedsection=")
	end := start
	for end < len(value) && value[end] != ' ' && value[end] != '\t' {
		end++
	}
	parts := strings.Split(value[start:end], ",")
	if len(parts) < 3 {
		return value, false, fmt.Errorf("SharedSection 格式不支持: %q", value[start:end])
	}

	var current int
	if _, err := fmt.Sscanf(parts[2], "%d", &current); err != nil {
		return value, false, fmt.Errorf("解析第三段失败: %w", err)
	}
	if current >= targetKB {
		return value, false, nil
	}
	parts[2] = fmt.Sprintf("%d", targetKB)
	return value[:start] + strings.Join(parts, ",") + value[end:], true, nil
}
