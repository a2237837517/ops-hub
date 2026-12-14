//go:build !windows

package main

import "fmt"

func runWatchdog(watchdogOptions) error {
	return fmt.Errorf("升级看门狗仅支持 Windows")
}
