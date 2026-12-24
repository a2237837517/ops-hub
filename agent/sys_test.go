package main

import (
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func TestSysWaitFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ready.flag")
	result, err := sysWait(SysWaitParams{Type: "file", Target: path, TimeoutMs: 150, IntervalMs: 50})
	if err != nil {
		t.Fatal(err)
	}
	m := result.(map[string]any)
	if m["ready"] != false || m["timeout"] != true {
		t.Fatalf("expected timeout, got %#v", m)
	}
	if err := os.WriteFile(path, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	result, err = sysWait(SysWaitParams{Type: "file", Target: path, TimeoutMs: 500, IntervalMs: 50})
	if err != nil {
		t.Fatal(err)
	}
	m = result.(map[string]any)
	if m["ready"] != true {
		t.Fatalf("expected ready, got %#v", m)
	}
}

func TestSysWaitPort(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	result, err := sysWait(SysWaitParams{Type: "port", Target: strconv.Itoa(port), TimeoutMs: 2000, IntervalMs: 100})
	if err != nil {
		t.Fatal(err)
	}
	m := result.(map[string]any)
	if m["ready"] != true {
		t.Fatalf("expected port %d ready, got %#v", port, m)
	}
}

func TestSysProcessesAndPorts(t *testing.T) {
	procs, err := sysProcesses(SysProcessesParams{Filter: "go", Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	pm := procs.(map[string]any)
	if _, ok := pm["processes"]; !ok {
		t.Fatalf("missing processes: %#v", pm)
	}
	ports, err := sysPorts(SysPortsParams{Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	ptm := ports.(map[string]any)
	if _, ok := ptm["connections"]; !ok {
		t.Fatalf("missing connections: %#v", ptm)
	}
}
