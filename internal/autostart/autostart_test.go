package autostart

import (
	"slices"
	"testing"
)

func TestBuildAgentArgsNoListenPort(t *testing.T) {
	args := BuildAgentArgs(Options{
		ExecutablePath: "/usr/local/bin/agy-scout",
		ConfigPath:     "/etc/agy-scout.json",
		DBPath:         "/var/lib/agy-scout/local.db",
	})
	want := []string{"agent", "--config", "/etc/agy-scout.json", "--db", "/var/lib/agy-scout/local.db"}
	if !slices.Equal(args, want) {
		t.Fatalf("BuildAgentArgs got %v, want %v", args, want)
	}
	for _, a := range args {
		if a == "--listen" {
			t.Fatalf("BuildAgentArgs must not contain --listen flag")
		}
	}
}
