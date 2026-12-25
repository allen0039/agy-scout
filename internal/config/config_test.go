package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNormalizeCarpoolCode(t *testing.T) {
	cases := map[string]string{
		"agys-abcd-efgh-2345": "AGYS-ABCD-EFGH-2345",
		"AGYSABCDEFGH2345":    "AGYS-ABCD-EFGH-2345",
		"abcd-efgh-2345":      "AGYS-ABCD-EFGH-2345",
		"  abcd efgh 2345  ":  "AGYS-ABCD-EFGH-2345",
		"":                    "",
	}
	for in, want := range cases {
		if got := NormalizeCarpoolCode(in); got != want {
			t.Errorf("NormalizeCarpoolCode(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestMaskCarpoolCode(t *testing.T) {
	if got := MaskCarpoolCode("agys-abcd-efgh-2345"); got != "AGYS-****-2345" {
		t.Fatalf("got %q, want AGYS-****-2345", got)
	}
}

func TestNormalizeServerURL(t *testing.T) {
	cases := map[string]string{
		"scout.example.com/":       "https://scout.example.com",
		"HTTP://LOCALHOST:8096/":   "http://LOCALHOST:8096",
		"127.0.0.1:8096":           "http://127.0.0.1:8096",
		"https://scout.example.io": "https://scout.example.io",
	}
	for in, want := range cases {
		if got := NormalizeServerURL(in); got != want {
			t.Errorf("NormalizeServerURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestWriteAndLoadConfigAndState(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, ConfigFileName)
	if err := SaveMinimalAgentConfig(cfgPath, "scout.example.com", "agys-abcd-efgh-2345", "Alice@Gmail.com"); err != nil {
		t.Fatalf("SaveMinimalAgentConfig: %v", err)
	}
	cfg, err := LoadAgentConfig(cfgPath)
	if err != nil {
		t.Fatalf("LoadAgentConfig: %v", err)
	}
	if !cfg.IsThreeParamMode() || cfg.IsPlaceholderTemplate() {
		t.Fatalf("expected valid 3-param mode, got %+v", cfg)
	}
	if cfg.ServerURL != "https://scout.example.com" || cfg.CarpoolCode != "AGYS-ABCD-EFGH-2345" || cfg.Email != "alice@gmail.com" {
		t.Fatalf("unexpected normalized config: %+v", cfg)
	}

	statePath := filepath.Join(dir, "state.json")
	st := &AgentState{
		ServerURL:       cfg.ServerURL,
		CarpoolCodeHash: HashCarpoolCode(cfg.CarpoolCode),
		Email:           cfg.Email,
		DeviceToken:     "agys_dev_123456",
	}
	if err := SaveAgentState(statePath, st); err != nil {
		t.Fatalf("SaveAgentState: %v", err)
	}
	loaded, err := LoadAgentState(statePath)
	if err != nil {
		t.Fatalf("LoadAgentState: %v", err)
	}
	if !loaded.MatchesBinding(cfg.ServerURL, cfg.CarpoolCode, cfg.Email) {
		t.Fatalf("expected MatchesBinding=true")
	}
	if loaded.MatchesBinding(cfg.ServerURL, cfg.CarpoolCode, "other@gmail.com") {
		t.Fatalf("expected MatchesBinding=false for different email")
	}
	_ = os.RemoveAll(dir)
}
