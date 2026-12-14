package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPreflightUpgradeBinaryRejectsNonExecutable(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "not-an-exe")
	if err := os.WriteFile(path, []byte("this is not a windows executable\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := preflightUpgradeBinary(path, "0.1.28"); err == nil {
		t.Fatal("preflight 应该拒绝无法启动的文件")
	}
}
