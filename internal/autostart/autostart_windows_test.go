//go:build windows

package autostart

import (
	"strings"
	"testing"
)

func TestRenderStartupVBS(t *testing.T) {
	vbs := RenderStartupVBS(Options{
		ExecutablePath: `C:\Program Files\AGY Scout\agy-scout.exe`,
		ConfigPath:     `C:\Users\Alice\agy-scout.json`,
	})
	if !strings.Contains(vbs, `CreateObject("WScript.Shell")`) {
		t.Fatalf("expected WScript.Shell in vbs:\n%s", vbs)
	}
	if !strings.Contains(vbs, `, 0, False`) {
		t.Fatalf("expected hidden window (0, False) in vbs:\n%s", vbs)
	}
	if !strings.Contains(vbs, `""C:\Program Files\AGY Scout\agy-scout.exe"" agent --config C:\Users\Alice\agy-scout.json`) {
		t.Fatalf("unexpected vbs command line:\n%s", vbs)
	}
	if strings.Contains(vbs, "--listen") {
		t.Fatalf("vbs must not reference --listen:\n%s", vbs)
	}
}
