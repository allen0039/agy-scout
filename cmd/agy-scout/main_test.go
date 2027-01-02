package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/allen0039/agy-scout/internal/config"
)

func writeJSONFile(t *testing.T, path string, v any) {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal %s: %v", path, err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestResolveMemberServerAndTokenFailClosed(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "state.json")
	cfgPath := filepath.Join(dir, "config.json")

	const (
		validURL   = "https://team-a.example.com"
		validCode  = "AGYS-AAAA-BBBB-CCCC"
		validEmail = "alice@gmail.com"
		validToken = "agys_dev_alice_valid_token"
	)

	writeJSONFile(t, statePath, config.AgentState{
		ServerURL:       validURL,
		CarpoolCodeHash: config.HashCarpoolCode(validCode),
		Email:           validEmail,
		DeviceToken:     validToken,
	})

	// 1. Matching 3-param config + state returns normalized state URL and device token.
	writeJSONFile(t, cfgPath, config.AgentConfig{
		ServerURL:   validURL + "/",
		CarpoolCode: validCode,
		Email:       "Alice@Gmail.com",
	})
	gotURL, gotTok, err := resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: cfgPath, Exists: true, Source: "flag"},
		statePath,
	)
	if err != nil || gotURL != validURL || gotTok != validToken {
		t.Fatalf("expected matching binding (%q, %q, nil), got (%q, %q, %v)", validURL, validToken, gotURL, gotTok, err)
	}

	// 2. Mismatched server_url fails closed.
	writeJSONFile(t, cfgPath, config.AgentConfig{
		ServerURL:   "https://team-b.example.com",
		CarpoolCode: validCode,
		Email:       validEmail,
	})
	if _, _, err := resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: cfgPath, Exists: true, Source: "flag"},
		statePath,
	); err == nil {
		t.Fatalf("expected mismatched server_url to fail closed")
	}

	// 3. Mismatched carpool_code fails closed.
	writeJSONFile(t, cfgPath, config.AgentConfig{
		ServerURL:   validURL,
		CarpoolCode: "AGYS-ZZZZ-YYYY-XXXX",
		Email:       validEmail,
	})
	if _, _, err := resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: cfgPath, Exists: true, Source: "flag"},
		statePath,
	); err == nil {
		t.Fatalf("expected mismatched carpool_code to fail closed")
	}

	// 4. Mismatched email fails closed.
	writeJSONFile(t, cfgPath, config.AgentConfig{
		ServerURL:   validURL,
		CarpoolCode: validCode,
		Email:       "bob@gmail.com",
	})
	if _, _, err := resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: cfgPath, Exists: true, Source: "flag"},
		statePath,
	); err == nil {
		t.Fatalf("expected mismatched email to fail closed")
	}

	// 5. Empty state device_token with 3-param config fails closed.
	emptyStatePath := filepath.Join(dir, "empty_state.json")
	writeJSONFile(t, emptyStatePath, config.AgentState{
		ServerURL:       validURL,
		CarpoolCodeHash: config.HashCarpoolCode(validCode),
		Email:           validEmail,
		DeviceToken:     "",
	})
	writeJSONFile(t, cfgPath, config.AgentConfig{
		ServerURL:   validURL,
		CarpoolCode: validCode,
		Email:       validEmail,
	})
	if _, _, err := resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: cfgPath, Exists: true, Source: "flag"},
		emptyStatePath,
	); err == nil {
		t.Fatalf("expected empty device_token to fail closed")
	}

	// 6. Legacy token mode uses cfg.ServerURL + cfg.Token (not mismatched state token).
	legacyCfgPath := filepath.Join(dir, "legacy.json")
	writeJSONFile(t, legacyCfgPath, config.AgentConfig{
		ServerURL: "https://legacy.example.com/",
		Token:     "agys_dev_legacy_token",
	})
	gotURL, gotTok, err = resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: legacyCfgPath, Exists: true, Source: "flag"},
		statePath,
	)
	if err != nil || gotURL != "https://legacy.example.com" || gotTok != "agys_dev_legacy_token" {
		t.Fatalf("expected legacy config credentials, got (%q, %q, %v)", gotURL, gotTok, err)
	}

	// 7. Placeholder template config fails closed.
	tplCfgPath := filepath.Join(dir, "template.json")
	writeJSONFile(t, tplCfgPath, config.AgentConfig{
		ServerURL:   config.TemplateServerURL,
		CarpoolCode: config.TemplateCarpoolCode,
		Email:       config.TemplateEmail,
	})
	if _, _, err := resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: tplCfgPath, Exists: true, Source: "flag"},
		statePath,
	); err == nil {
		t.Fatalf("expected placeholder template config to fail closed")
	}

	// 8. Explicit nonexistent --config flag fails closed even when state is valid.
	if _, _, err := resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: filepath.Join(dir, "missing.json"), Exists: false, Source: "flag"},
		statePath,
	); err == nil {
		t.Fatalf("expected explicit missing --config to fail closed")
	}

	// 9. Explicit nonexistent AGY_SCOUT_CONFIG env path fails closed even when state is valid.
	if _, _, err := resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: filepath.Join(dir, "missing_env.json"), Exists: false, Source: "env"},
		statePath,
	); err == nil {
		t.Fatalf("expected explicit missing Source=env config to fail closed")
	}
	t.Setenv("AGY_SCOUT_CONFIG", filepath.Join(dir, "missing_env_real.json"))
	if _, _, err := resolveMemberServerAndToken("", statePath); err == nil {
		t.Fatalf("expected missing AGY_SCOUT_CONFIG env config via resolveMemberServerAndToken to fail closed")
	}

	// 10. Non-explicit missing config (Source=none) allows state-only credentials when both serverURL & token exist.
	gotURL, gotTok, err = resolveMemberServerAndTokenFromResolved(
		config.ResolveConfigResult{Path: filepath.Join(dir, "missing.json"), Exists: false, Source: "none"},
		statePath,
	)
	if err != nil || gotURL != validURL || gotTok != validToken {
		t.Fatalf("expected state-only credentials when config absent, got (%q, %q, %v)", gotURL, gotTok, err)
	}
}
