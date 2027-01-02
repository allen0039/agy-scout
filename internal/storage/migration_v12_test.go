package storage

import (
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func TestMigrateV11ToV12IndexAndOSNormalization(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "legacy_v11.db")
	nowStr := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).Format(time.RFC3339)

	legacyV11SQL := `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, plan_name TEXT NOT NULL DEFAULT '',
	code_hash TEXT NOT NULL UNIQUE, code_hint TEXT NOT NULL, code_enc TEXT NOT NULL DEFAULT '',
	max_seats INTEGER NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '', strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE members (
	id INTEGER PRIMARY KEY AUTOINCREMENT, carpool_id INTEGER NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '', tg_user_id TEXT NOT NULL DEFAULT '',
	tg_notify_alerts INTEGER NOT NULL DEFAULT 1, tg_notify_digest INTEGER NOT NULL DEFAULT 1,
	tg_notify_pool_low INTEGER NOT NULL DEFAULT 1, tg_muted_until TEXT NOT NULL DEFAULT '',
	role TEXT NOT NULL DEFAULT 'member', share_weight REAL NOT NULL DEFAULT 1.0,
	share_gemini_pct REAL NOT NULL DEFAULT -1.0, share_3p_pct REAL NOT NULL DEFAULT -1.0,
	device_token_hash TEXT NOT NULL DEFAULT '', device_token_prefix TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1, last_heartbeat_at TEXT NOT NULL DEFAULT '',
	agent_version TEXT NOT NULL DEFAULT '', agent_os TEXT NOT NULL DEFAULT '',
	detected_account_mask TEXT NOT NULL DEFAULT '', account_match_status TEXT NOT NULL DEFAULT 'unknown',
	filtered_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
	UNIQUE(carpool_id, email), UNIQUE(carpool_id, id),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE TABLE member_tokens (
	id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL, carpool_id INTEGER NOT NULL,
	token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL, client_type TEXT NOT NULL DEFAULT 'go',
	label TEXT NOT NULL DEFAULT '', device_id TEXT NOT NULL DEFAULT '',
	account_match TEXT NOT NULL DEFAULT 'unknown', last_usage_at TEXT NOT NULL DEFAULT '',
	agent_os TEXT NOT NULL DEFAULT '', agent_version TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL, last_used_at TEXT NOT NULL DEFAULT '',
	FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE INDEX idx_member_tokens_carpool_member ON member_tokens(carpool_id, member_id);
INSERT INTO carpools(id, name, code_hash, code_hint, created_at, updated_at)
  VALUES(1, 'v11车队', 'hash_cp1', 'CODE', '` + nowStr + `', '` + nowStr + `');
INSERT INTO members(id, carpool_id, email, name, agent_os, created_at)
  VALUES(1, 1, 'win@example.com', 'WinUser', 'win32/x64', '` + nowStr + `');
INSERT INTO members(id, carpool_id, email, name, agent_os, created_at)
  VALUES(2, 1, 'linux@example.com', 'LinuxUser', 'Linux/IA32', '` + nowStr + `');
INSERT INTO members(id, carpool_id, email, name, agent_os, created_at)
  VALUES(3, 1, 'mac@example.com', 'MacUser', 'darwin/arm64', '` + nowStr + `');
INSERT INTO member_tokens(member_id, carpool_id, token_hash, token_prefix, client_type, label, device_id, account_match, agent_os, created_at, last_used_at)
  VALUES(1, 1, 'tok_hash_1', 'agys_1', 'magpie', 'win-magpie', 'device-win-0001', 'matched', 'win32/x64', '` + nowStr + `', '` + nowStr + `');
INSERT INTO member_tokens(member_id, carpool_id, token_hash, token_prefix, client_type, label, device_id, account_match, agent_os, created_at, last_used_at)
  VALUES(2, 1, 'tok_hash_2', 'agys_2', 'orca', 'linux-orca', 'device-lin-0002', 'matched', 'Linux/IA32', '` + nowStr + `', '` + nowStr + `');
INSERT INTO member_tokens(member_id, carpool_id, token_hash, token_prefix, client_type, label, device_id, account_match, agent_os, created_at, last_used_at)
  VALUES(3, 1, 'tok_hash_3', 'agys_3', 'go', 'mac-go', 'device-mac-0003', 'unknown', 'darwin/arm64', '` + nowStr + `', '` + nowStr + `');
PRAGMA user_version = 11;
`

	raw, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw v11 db: %v", err)
	}
	if _, err := raw.Exec(legacyV11SQL); err != nil {
		_ = raw.Close()
		t.Fatalf("seed legacy v11 db: %v", err)
	}
	_ = raw.Close()

	st, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore v11->v12: %v", err)
	}

	var ver int
	if err := st.db.QueryRow(`PRAGMA user_version`).Scan(&ver); err != nil || ver != 13 {
		t.Fatalf("expected user_version=13 after v11->v13 migration, got %d err=%v", ver, err)
	}

	var idxCount int
	if err := st.db.QueryRow(`SELECT COUNT(1) FROM sqlite_master WHERE type='index' AND name='idx_member_tokens_active_lookup'`).Scan(&idxCount); err != nil || idxCount != 1 {
		t.Fatalf("expected idx_member_tokens_active_lookup index to exist, got %d err=%v", idxCount, err)
	}

	checkOS := func(table string, id int64, want string) {
		t.Helper()
		var got string
		if err := st.db.QueryRow(`SELECT agent_os FROM `+table+` WHERE id=?`, id).Scan(&got); err != nil {
			t.Fatalf("query %s id=%d agent_os: %v", table, id, err)
		}
		if got != want {
			t.Fatalf("%s id=%d agent_os: want %q, got %q", table, id, want, got)
		}
	}
	checkOS("members", 1, "windows/amd64")
	checkOS("members", 2, "linux/386")
	checkOS("members", 3, "darwin/arm64")
	checkOS("member_tokens", 1, "windows/amd64")
	checkOS("member_tokens", 2, "linux/386")
	checkOS("member_tokens", 3, "darwin/arm64")

	fkRows, err := st.db.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		t.Fatalf("foreign_key_check: %v", err)
	}
	if fkRows.Next() {
		_ = fkRows.Close()
		t.Fatalf("expected clean foreign_key_check after v11->v12 migration")
	}
	_ = fkRows.Close()

	// Idempotent direct re-run and full reopen.
	if err := st.migrateV11ToV12(); err != nil {
		t.Fatalf("idempotent migrateV11ToV12 failed: %v", err)
	}
	_ = st.Close()

	st2, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("reopen migrated v12 db: %v", err)
	}
	defer st2.Close()

	var ver2 int
	if err := st2.db.QueryRow(`PRAGMA user_version`).Scan(&ver2); err != nil || ver2 != 13 {
		t.Fatalf("expected user_version=13 after reopen, got %d err=%v", ver2, err)
	}
}

func TestNormalizeAgentOSAndDeviceID(t *testing.T) {
	osCases := []struct {
		raw  string
		want string
	}{
		{"win32/x64", "windows/amd64"},
		{"WIN32/X64", "windows/amd64"},
		{" win32/ia32 ", "windows/386"},
		{"Linux/ia32", "linux/386"},
		{"Darwin/ARM64", "darwin/arm64"},
		{"windows/amd64", "windows/amd64"},
		{"", ""},
	}
	for _, tc := range osCases {
		if got := NormalizeAgentOS(tc.raw); got != tc.want {
			t.Errorf("NormalizeAgentOS(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	idCases := []struct {
		raw  string
		want string
	}{
		{"device-beta-0002", "device-beta-0002"},
		{"  Device_Main-01  ", "device_main-01"},
		{"abc12345", "abc12345"},
		{"short", ""},
		{"bad space id", ""},
		{"bad!char@id", ""},
		{"", ""},
	}
	for _, tc := range idCases {
		if got := NormalizeDeviceID(tc.raw); got != tc.want {
			t.Errorf("NormalizeDeviceID(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}
