package storage

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func seedLegacyV12SQL(nowStr string, includeOrphan bool) string {
	orphan := ""
	if includeOrphan {
		orphan = `INSERT INTO member_enroll_grants(carpool_id, member_id, token_hash, expires_at, used_at, created_at) VALUES(999, 999, 'orphan_hash', '` + nowStr + `', '', '` + nowStr + `');`
	}
	return `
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
CREATE TABLE member_enroll_grants (
	id INTEGER PRIMARY KEY AUTOINCREMENT, carpool_id INTEGER NOT NULL, member_id INTEGER NOT NULL,
	token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, used_at TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
INSERT INTO carpools(id, name, code_hash, code_hint, created_at, updated_at)
  VALUES(1, 'v12车队', 'hash_cp1', 'CODE', '` + nowStr + `', '` + nowStr + `');
INSERT INTO members(id, carpool_id, email, name, created_at)
  VALUES(1, 1, 'alice@example.com', 'Alice', '` + nowStr + `');
INSERT INTO member_tokens(id, member_id, carpool_id, token_hash, token_prefix, client_type, label, created_at, last_used_at)
  VALUES(1, 1, 1, 'tok_hash_legacy_1', 'agys_leg', 'go', '默认设备', '` + nowStr + `', '` + nowStr + `');
INSERT INTO member_enroll_grants(id, carpool_id, member_id, token_hash, expires_at, used_at, created_at)
  VALUES(1, 1, 1, 'grant_hash_1', '` + nowStr + `', '', '` + nowStr + `');
` + orphan + `
PRAGMA user_version = 12;
`
}

func TestMigrateV12ToV13CleanAndDirtyRollback(t *testing.T) {
	nowStr := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC).Format(time.RFC3339)

	// 1. Clean migration v12 -> v13 + idempotent reopen.
	cleanPath := filepath.Join(t.TempDir(), "clean_v12.db")
	rawClean, err := sql.Open("sqlite", cleanPath)
	if err != nil {
		t.Fatalf("open clean v12: %v", err)
	}
	if _, err := rawClean.Exec(seedLegacyV12SQL(nowStr, false)); err != nil {
		_ = rawClean.Close()
		t.Fatalf("seed clean v12: %v", err)
	}
	_ = rawClean.Close()

	st, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("OpenServerStore clean v12->v13: %v", err)
	}
	var ver int
	if err := st.db.QueryRow(`PRAGMA user_version`).Scan(&ver); err != nil || ver != 13 {
		t.Fatalf("expected user_version=13, got %d err=%v", ver, err)
	}
	cp, err := st.GetCarpoolByID(1)
	if err != nil || cp == nil {
		t.Fatalf("GetCarpoolByID(1): cp=%+v err=%v", cp, err)
	}
	if !cp.AllowMemberSelfEnroll || cp.MaxMemberDevices != 0 {
		t.Fatalf("expected defaults allow=true maxDevices=0, got %+v", cp)
	}
	var issuedBy string
	if err := st.db.QueryRow(`SELECT issued_by FROM member_enroll_grants WHERE id=1`).Scan(&issuedBy); err != nil || issuedBy != EnrollIssuerAdmin {
		t.Fatalf("expected legacy grant issued_by=%q, got %q err=%v", EnrollIssuerAdmin, issuedBy, err)
	}
	var tgBindSource string
	if err := st.db.QueryRow(`SELECT tg_bind_source FROM members WHERE id=1`).Scan(&tgBindSource); err != nil || tgBindSource != "" {
		t.Fatalf("expected legacy member tg_bind_source='', got %q err=%v", tgBindSource, err)
	}
	var isPlaceholder int
	if err := st.db.QueryRow(`SELECT is_placeholder FROM member_tokens WHERE id=1`).Scan(&isPlaceholder); err != nil || isPlaceholder != 0 {
		t.Fatalf("expected legacy member_tokens is_placeholder=0, got %d err=%v", isPlaceholder, err)
	}
	if err := st.migrateV12ToV13(); err != nil {
		t.Fatalf("idempotent migrateV12ToV13 failed: %v", err)
	}
	_ = st.Close()

	st2, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("reopen v13 db: %v", err)
	}
	defer st2.Close()
	var ver2 int
	if err := st2.db.QueryRow(`PRAGMA user_version`).Scan(&ver2); err != nil || ver2 != 13 {
		t.Fatalf("expected user_version=13 after reopen, got %d err=%v", ver2, err)
	}

	// 2. Dirty migration rollback: orphan FK row keeps user_version=12 and none of the 3 columns added.
	dirtyPath := filepath.Join(t.TempDir(), "dirty_v12.db")
	rawDirty, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("open dirty v12: %v", err)
	}
	if _, err := rawDirty.Exec(seedLegacyV12SQL(nowStr, true)); err != nil {
		_ = rawDirty.Close()
		t.Fatalf("seed dirty v12: %v", err)
	}
	_ = rawDirty.Close()

	if _, err := OpenServerStore(dirtyPath); err == nil {
		t.Fatalf("expected dirty v12->v13 migration to fail foreign_key_check")
	}

	checkDB, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("reopen dirty v12 for inspection: %v", err)
	}
	defer checkDB.Close()

	var dirtyVer int
	if err := checkDB.QueryRow(`PRAGMA user_version`).Scan(&dirtyVer); err != nil || dirtyVer != 12 {
		t.Fatalf("expected dirty v12 to stay at user_version=12, got %d err=%v", dirtyVer, err)
	}
	hasCol := func(table, col string) bool {
		t.Helper()
		rows, qErr := checkDB.Query(`PRAGMA table_info(` + table + `)`)
		if qErr != nil {
			t.Fatalf("table_info %s: %v", table, qErr)
		}
		defer rows.Close()
		for rows.Next() {
			var cid, notNull, pk int
			var name, colType string
			var dflt sql.NullString
			if sErr := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); sErr != nil {
				t.Fatalf("scan table_info: %v", sErr)
			}
			if name == col {
				return true
			}
		}
		return false
	}
	if hasCol("carpools", "allow_member_self_enroll") || hasCol("carpools", "max_member_devices") || hasCol("member_enroll_grants", "issued_by") || hasCol("members", "tg_bind_source") || hasCol("member_tokens", "is_placeholder") {
		t.Fatalf("dirty v12 rollback must not leave any v13 columns behind")
	}
}

func TestSelfEnrollGrantPolicyAndDeviceCap(t *testing.T) {
	dir := t.TempDir()
	st, err := OpenServerStore(filepath.Join(dir, "self_enroll.db"))
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer st.Close()

	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	st.SetNowFunc(func() time.Time { return now })

	cp, code, err := st.CreateCarpool("自助授权测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	jr1, err := st.JoinCarpoolByCode(code, "alice@gmail.com", "Alice", ClientTypeOrca, "device-alpha-001", "mac", "darwin/arm64", "0.1.36")
	if err != nil {
		t.Fatalf("JoinCarpoolByCode: %v", err)
	}
	memberAuth1 := SelfEnrollAuth{Issuer: EnrollIssuerMember, DeviceTokenID: jr1.TokenID, DeviceTokenHash: HashSecret(jr1.DeviceToken)}
	tgAuth9001 := SelfEnrollAuth{Issuer: EnrollIssuerTelegram, TelegramUserID: "9001"}

	// Telegram enroll provenance: unbound, code-bound, and UpdateMember(name-only) must all fail closed.
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, tgAuth9001, SelfEnrollTTL); !errors.Is(err, ErrTelegramAuthMismatch) {
		t.Fatalf("expected unbound TG enroll to fail ErrTelegramAuthMismatch, got %v", err)
	}
	if _, _, _, err := st.BindMemberTGByCarpoolCodeContext(context.Background(), code, "alice@gmail.com", []int64{cp.ID}, "9001"); err != nil {
		t.Fatalf("BindMemberTGByCarpoolCodeContext: %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, tgAuth9001, SelfEnrollTTL); !errors.Is(err, ErrTelegramEnrollUnverified) {
		t.Fatalf("expected code-bound TG enroll to fail ErrTelegramEnrollUnverified, got %v", err)
	}
	if _, err := st.UpdateMember(cp.ID, jr1.Member.ID, MemberUpdateInput{
		Name: "Alice Renamed", TGUserID: "9001", Role: RoleMember, ShareWeight: 1, ShareGeminiPct: -1, Share3PPct: -1, Enabled: true,
	}); err != nil {
		t.Fatalf("UpdateMember name-only: %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, tgAuth9001, SelfEnrollTTL); !errors.Is(err, ErrTelegramEnrollUnverified) {
		t.Fatalf("UpdateMember keeping same TGUserID must not upgrade code binding to admin, got %v", err)
	}
	tgBindTok, _, err := st.CreateTGBindTokenContext(context.Background(), cp.ID, jr1.Member.ID, DefaultTGBindTTL)
	if err != nil {
		t.Fatalf("CreateTGBindTokenContext: %v", err)
	}
	if _, _, err := st.ConsumeTGBindTokenContext(context.Background(), tgBindTok, []int64{cp.ID}, "9001"); err != nil {
		t.Fatalf("ConsumeTGBindTokenContext upgrade same tg_user_id: %v", err)
	}

	// Admin grant stays valid even after self-issued grants supersede each other.
	adminGrant, _, err := st.CreateEnrollGrant(cp.ID, jr1.Member.ID, DefaultEnrollTTL)
	if err != nil {
		t.Fatalf("CreateEnrollGrant: %v", err)
	}

	g1, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, memberAuth1, SelfEnrollTTL)
	if err != nil {
		t.Fatalf("self grant 1: %v", err)
	}
	g2, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, tgAuth9001, SelfEnrollTTL)
	if err != nil {
		t.Fatalf("self grant 2 (after token upgrade): %v", err)
	}
	if _, err := st.JoinCarpoolByCodeWithProof(code, "alice@gmail.com", "Alice", ClientTypeMagpie, "device-alpha-002", "win", "windows/amd64", "0.1.36", "", g1.EnrollToken); !errors.Is(err, ErrInvalidEnrollGrant) {
		t.Fatalf("expected superseded g1 to fail ErrInvalidEnrollGrant, got %v", err)
	}

	// Enforce 5/hour sliding limit across member + telegram issuers.
	for i := 3; i <= 5; i++ {
		if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, memberAuth1, SelfEnrollTTL); err != nil {
			t.Fatalf("self grant %d: %v", i, err)
		}
	}
	rlRes, rlErr := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, tgAuth9001, SelfEnrollTTL)
	if !errors.Is(rlErr, ErrSelfEnrollRateLimited) || rlRes == nil || rlRes.RetryAfterSec <= 0 {
		t.Fatalf("expected ErrSelfEnrollRateLimited with positive RetryAfterSec, got res=%+v err=%v", rlRes, rlErr)
	}

	// Admin grant is still unaffected by self-grant superseding and binds device-alpha-002.
	jr2, err := st.JoinCarpoolByCodeWithProof(code, "alice@gmail.com", "Alice", ClientTypeMagpie, "device-alpha-002", "win", "windows/amd64", "0.1.36", "", adminGrant)
	if err != nil {
		t.Fatalf("admin grant bind device-alpha-002: %v", err)
	}

	// Advance clock by > 1h so rate limit resets, disable toggle check, re-enable and test max_member_devices=2.
	now = now.Add(61 * time.Minute)
	allowFalse := false
	maxTwo := 2
	if _, err := st.UpdateCarpoolSettingsPatch(cp.ID, CarpoolSettingsPatch{
		AllowMemberSelfEnroll: &allowFalse,
		MaxMemberDevices:      &maxTwo,
	}); err != nil {
		t.Fatalf("UpdateCarpoolSettingsPatch disable: %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, memberAuth1, SelfEnrollTTL); !errors.Is(err, ErrSelfEnrollDisabled) {
		t.Fatalf("expected ErrSelfEnrollDisabled, got %v", err)
	}

	// Disabled member check.
	allowTrue := true
	if _, err := st.UpdateCarpoolSettingsPatch(cp.ID, CarpoolSettingsPatch{
		AllowMemberSelfEnroll: &allowTrue,
	}); err != nil {
		t.Fatalf("UpdateCarpoolSettingsPatch enable: %v", err)
	}
	if _, err := st.db.Exec(`UPDATE members SET enabled=0 WHERE id=?`, jr1.Member.ID); err != nil {
		t.Fatalf("disable member: %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, memberAuth1, SelfEnrollTTL); !errors.Is(err, ErrMemberDisabled) {
		t.Fatalf("expected ErrMemberDisabled, got %v", err)
	}
	if _, err := st.db.Exec(`UPDATE members SET enabled=1 WHERE id=?`, jr1.Member.ID); err != nil {
		t.Fatalf("re-enable member: %v", err)
	}

	// Issue fresh grant while already at limit (2/2): AtDeviceLimit=true, new device-alpha-003 rejected WITHOUT consuming grant.
	gFresh, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, memberAuth1, SelfEnrollTTL)
	if err != nil {
		t.Fatalf("fresh self grant: %v", err)
	}
	if !gFresh.AtDeviceLimit || gFresh.DeviceCount != 2 || gFresh.MaxMemberDevices != 2 {
		t.Fatalf("expected AtDeviceLimit=true 2/2, got %+v", gFresh)
	}
	// g2 was superseded by grant 3..5/gFresh.
	if _, err := st.JoinCarpoolByCodeWithProof(code, "alice@gmail.com", "Alice", ClientTypeGo, "device-alpha-003", "linux", "linux/amd64", "0.1.36", "", g2.EnrollToken); !errors.Is(err, ErrInvalidEnrollGrant) {
		t.Fatalf("expected old g2 invalid, got %v", err)
	}
	// New device device-alpha-003 fails with ErrMemberDeviceLimitReached.
	if _, err := st.JoinCarpoolByCodeWithProof(code, "alice@gmail.com", "Alice", ClientTypeGo, "device-alpha-003", "linux", "linux/amd64", "0.1.36", "", gFresh.EnrollToken); !errors.Is(err, ErrMemberDeviceLimitReached) {
		t.Fatalf("expected ErrMemberDeviceLimitReached, got %v", err)
	}
	// Same-device re-bind (device-alpha-002, tokID > 0) still succeeds even at 2/2 cap via Bearer proof.
	jr2Rebind, err := st.JoinCarpoolByCodeWithProof(code, "alice@gmail.com", "Alice", ClientTypeMagpie, "device-alpha-002", "win-rebind", "windows/amd64", "0.1.36", jr2.DeviceToken, "")
	if err != nil {
		t.Fatalf("same-device rebind at cap should succeed: %v", err)
	}
	if jr2Rebind.TokenID != jr2.TokenID {
		t.Fatalf("expected same-device rebind to reuse TokenID=%d, got %d", jr2.TokenID, jr2Rebind.TokenID)
	}
	devs, err := st.ListMemberDevices(cp.ID, jr1.Member.ID)
	if err != nil || len(devs) != 2 {
		t.Fatalf("expected 2 devices after same-device rebind, got %d err=%v", len(devs), err)
	}
	// Deleting device-alpha-002 frees a slot, and the unconsumed gFresh now binds device-alpha-003 cleanly.
	if err := st.DeleteMemberDevice(cp.ID, jr1.Member.ID, jr2.TokenID); err != nil {
		t.Fatalf("DeleteMemberDevice: %v", err)
	}
	if _, err := st.JoinCarpoolByCodeWithProof(code, "alice@gmail.com", "Alice", ClientTypeGo, "device-alpha-003", "linux", "linux/amd64", "0.1.36", "", gFresh.EnrollToken); err != nil {
		t.Fatalf("expected gFresh to remain unconsumed after rollback and succeed now: %v", err)
	}
}

func TestSelfEnrollGrantTransactionalRevalidation(t *testing.T) {
	dir := t.TempDir()
	st, err := OpenServerStore(filepath.Join(dir, "reval.db"))
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer st.Close()

	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	st.SetNowFunc(func() time.Time { return now })

	cp, code, err := st.CreateCarpool("事务复核测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	jr1, err := st.JoinCarpoolByCode(code, "alice@gmail.com", "Alice", ClientTypeOrca, "device-reval-001", "mac", "darwin/arm64", "0.1.36")
	if err != nil {
		t.Fatalf("join dev1: %v", err)
	}
	adminGrant, _, err := st.CreateEnrollGrant(cp.ID, jr1.Member.ID, DefaultEnrollTTL)
	if err != nil {
		t.Fatalf("CreateEnrollGrant: %v", err)
	}
	jr2, err := st.JoinCarpoolByCodeWithProof(code, "alice@gmail.com", "Alice", ClientTypeMagpie, "device-reval-002", "win", "windows/amd64", "0.1.36", "", adminGrant)
	if err != nil {
		t.Fatalf("join dev2: %v", err)
	}

	// 1. Telegram rebind race: stale TelegramUserID is rejected transactionally.
	tok1, _, err := st.CreateTGBindTokenContext(context.Background(), cp.ID, jr1.Member.ID, DefaultTGBindTTL)
	if err != nil {
		t.Fatalf("CreateTGBindTokenContext 1: %v", err)
	}
	if _, _, err := st.ConsumeTGBindTokenContext(context.Background(), tok1, []int64{cp.ID}, "9001"); err != nil {
		t.Fatalf("bind 9001: %v", err)
	}
	tok2, _, err := st.CreateTGBindTokenContext(context.Background(), cp.ID, jr1.Member.ID, DefaultTGBindTTL)
	if err != nil {
		t.Fatalf("CreateTGBindTokenContext 2: %v", err)
	}
	if _, _, err := st.ConsumeTGBindTokenContext(context.Background(), tok2, []int64{cp.ID}, "9002"); err != nil {
		t.Fatalf("rebind 9002: %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, SelfEnrollAuth{
		Issuer:         EnrollIssuerTelegram,
		TelegramUserID: "9001",
	}, SelfEnrollTTL); !errors.Is(err, ErrTelegramAuthMismatch) {
		t.Fatalf("stale TG user 9001 must fail ErrTelegramAuthMismatch, got %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, SelfEnrollAuth{
		Issuer:         EnrollIssuerTelegram,
		TelegramUserID: "9002",
	}, SelfEnrollTTL); err != nil {
		t.Fatalf("current TG user 9002 should succeed, got %v", err)
	}

	// 2. Same-device in-place rotation replaces token_hash while keeping TokenID: old bearer hash must fail closed.
	jr1Rotated, err := st.JoinCarpoolByCodeWithProof(code, "alice@gmail.com", "Alice", ClientTypeOrca, "device-reval-001", "mac-rot", "darwin/arm64", "0.1.36", jr1.DeviceToken, "")
	if err != nil {
		t.Fatalf("rotate dev1 in place: %v", err)
	}
	if jr1Rotated.TokenID != jr1.TokenID || jr1Rotated.DeviceToken == jr1.DeviceToken {
		t.Fatalf("expected same-device rotation on TokenID=%d with new token, got %+v", jr1.TokenID, jr1Rotated)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, SelfEnrollAuth{
		Issuer:          EnrollIssuerMember,
		DeviceTokenID:   jr1.TokenID,
		DeviceTokenHash: HashSecret(jr1.DeviceToken),
	}, SelfEnrollTTL); !errors.Is(err, ErrDeviceTokenRevoked) {
		t.Fatalf("old bearer hash after same-device rotation must fail ErrDeviceTokenRevoked, got %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, SelfEnrollAuth{
		Issuer:          EnrollIssuerMember,
		DeviceTokenID:   jr1Rotated.TokenID,
		DeviceTokenHash: HashSecret(jr1Rotated.DeviceToken),
	}, SelfEnrollTTL); err != nil {
		t.Fatalf("new bearer hash after same-device rotation should succeed, got %v", err)
	}

	// 3. Bearer revoke/reset race: deleted or reset DeviceTokenID+hash is rejected transactionally.
	if err := st.DeleteMemberDevice(cp.ID, jr1.Member.ID, jr2.TokenID); err != nil {
		t.Fatalf("DeleteMemberDevice dev2: %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, SelfEnrollAuth{
		Issuer:          EnrollIssuerMember,
		DeviceTokenID:   jr2.TokenID,
		DeviceTokenHash: HashSecret(jr2.DeviceToken),
	}, SelfEnrollTTL); !errors.Is(err, ErrDeviceTokenRevoked) {
		t.Fatalf("revoked dev2 token must fail ErrDeviceTokenRevoked, got %v", err)
	}
	if _, _, _, err := st.ResetMemberTokenAndGrant(cp.ID, jr1.Member.ID, DefaultEnrollTTL); err != nil {
		t.Fatalf("ResetMemberTokenAndGrant: %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, jr1.Member.ID, SelfEnrollAuth{
		Issuer:          EnrollIssuerMember,
		DeviceTokenID:   jr1Rotated.TokenID,
		DeviceTokenHash: HashSecret(jr1Rotated.DeviceToken),
	}, SelfEnrollTTL); !errors.Is(err, ErrDeviceTokenRevoked) {
		t.Fatalf("reset dev1 token must fail ErrDeviceTokenRevoked, got %v", err)
	}
}

func TestCapOnePlaceholderReclaimAndResetPreservesRateLimit(t *testing.T) {
	dir := t.TempDir()
	st, err := OpenServerStore(filepath.Join(dir, "cap1.db"))
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer st.Close()

	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	st.SetNowFunc(func() time.Time { return now })

	cp, code, err := st.CreateCarpool("单设备占位回收测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}

	// 0. With no cap (max_member_devices=0), adding a real device must NOT rotate/disconnect default token.
	mNoCap, defaultTokNoCap, err := st.CreateMember(cp.ID, "nolimit@gmail.com", "NoLimit", "", "", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember nolimit: %v", err)
	}
	noCapGrant, _, err := st.CreateEnrollGrant(cp.ID, mNoCap.ID, DefaultEnrollTTL)
	if err != nil {
		t.Fatalf("CreateEnrollGrant nolimit: %v", err)
	}
	jrNoCap, err := st.JoinCarpoolByCodeWithProof(code, "nolimit@gmail.com", "NoLimit", ClientTypeOrca, "device-nolimit-01", "mac", "darwin/arm64", "0.1.36", "", noCapGrant)
	if err != nil {
		t.Fatalf("join nolimit real device: %v", err)
	}
	if mDefault, _, gErr := st.GetMemberByDeviceTokenAt(defaultTokNoCap, now); gErr != nil || mDefault == nil || mDefault.ID != mNoCap.ID {
		t.Fatalf("default token must remain valid when max_member_devices=0, got m=%+v err=%v", mDefault, gErr)
	}
	if mReal, _, gErr := st.GetMemberByDeviceTokenAt(jrNoCap.DeviceToken, now); gErr != nil || mReal == nil || mReal.ID != mNoCap.ID {
		t.Fatalf("new device token must be valid when max_member_devices=0, got m=%+v err=%v", mReal, gErr)
	}

	maxOne := 1
	if _, err := st.UpdateCarpoolSettingsPatch(cp.ID, CarpoolSettingsPatch{
		MaxMemberDevices: &maxOne,
	}); err != nil {
		t.Fatalf("set max_member_devices=1: %v", err)
	}

	// 0b. At cap=1, once a default/legacy credential authenticates API traffic, it is NO LONGER reclaimable.
	mLegacy, legacyTok, err := st.CreateMember(cp.ID, "legacy@gmail.com", "Legacy", "", "", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember legacy: %v", err)
	}
	if mAuth, _, gErr := st.GetMemberByDeviceTokenAt(legacyTok, now); gErr != nil || mAuth == nil || mAuth.ID != mLegacy.ID {
		t.Fatalf("legacy token auth failed: m=%+v err=%v", mAuth, gErr)
	}
	legacyGrant, _, err := st.CreateEnrollGrant(cp.ID, mLegacy.ID, DefaultEnrollTTL)
	if err != nil {
		t.Fatalf("CreateEnrollGrant legacy: %v", err)
	}
	if _, err := st.JoinCarpoolByCodeWithProof(code, "legacy@gmail.com", "Legacy", ClientTypeGo, "device-legacy-001", "linux", "linux/amd64", "0.1.36", "", legacyGrant); !errors.Is(err, ErrMemberDeviceLimitReached) {
		t.Fatalf("authenticated legacy default token must NOT be reclaimed at cap=1, got %v", err)
	}
	if mStill, _, gErr := st.GetMemberByDeviceTokenAt(legacyTok, now); gErr != nil || mStill == nil || mStill.ID != mLegacy.ID {
		t.Fatalf("legacy token must remain valid after blocked add-device join, got m=%+v err=%v", mStill, gErr)
	}

	// 1. Admin-created member has unused '默认设备' placeholder (is_placeholder=1); first real device reclaims it at cap=1.
	m, _, err := st.CreateMember(cp.ID, "bob@gmail.com", "Bob", "", "", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	adminGrant, _, err := st.CreateEnrollGrant(cp.ID, m.ID, DefaultEnrollTTL)
	if err != nil {
		t.Fatalf("CreateEnrollGrant: %v", err)
	}
	jr1, err := st.JoinCarpoolByCodeWithProof(code, "bob@gmail.com", "Bob", ClientTypeOrca, "device-first-0001", "mac", "darwin/arm64", "0.1.36", "", adminGrant)
	if err != nil {
		t.Fatalf("first real device should reclaim unused default placeholder at cap=1: %v", err)
	}
	devs, err := st.ListMemberDevices(cp.ID, m.ID)
	if err != nil || len(devs) != 1 || devs[0].DeviceID != "device-first-0001" {
		t.Fatalf("expected 1 device with reclaimed device_id='device-first-0001', got %+v err=%v", devs, err)
	}
	adminGrant2, _, err := st.CreateEnrollGrant(cp.ID, m.ID, DefaultEnrollTTL)
	if err != nil {
		t.Fatalf("CreateEnrollGrant 2: %v", err)
	}
	if _, err := st.JoinCarpoolByCodeWithProof(code, "bob@gmail.com", "Bob", ClientTypeGo, "device-second-002", "linux", "linux/amd64", "0.1.36", "", adminGrant2); !errors.Is(err, ErrMemberDeviceLimitReached) {
		t.Fatalf("second real device must fail ErrMemberDeviceLimitReached at cap=1, got %v", err)
	}

	// 2. Issue 4 self-enroll grants, then reset member: unused self-grant becomes invalid,
	//    unused placeholder '重置后默认设备' is reclaimable at cap=1, AND the 4 prior grants still count toward 5/h!
	var fourthGrant string
	for i := 1; i <= 4; i++ {
		g, gErr := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, m.ID, SelfEnrollAuth{
			Issuer:          EnrollIssuerMember,
			DeviceTokenID:   jr1.TokenID,
			DeviceTokenHash: HashSecret(jr1.DeviceToken),
		}, SelfEnrollTTL)
		if gErr != nil {
			t.Fatalf("self grant %d: %v", i, gErr)
		}
		fourthGrant = g.EnrollToken
	}
	_, resetGrant, _, err := st.ResetMemberTokenAndGrant(cp.ID, m.ID, DefaultEnrollTTL)
	if err != nil {
		t.Fatalf("ResetMemberTokenAndGrant: %v", err)
	}
	if _, err := st.JoinCarpoolByCodeWithProof(code, "bob@gmail.com", "Bob", ClientTypeMagpie, "device-reborn-001", "win", "windows/amd64", "0.1.36", "", fourthGrant); !errors.Is(err, ErrInvalidEnrollGrant) {
		t.Fatalf("unused self-grant must be invalidated after reset, got %v", err)
	}
	jrReborn, err := st.JoinCarpoolByCodeWithProof(code, "bob@gmail.com", "Bob", ClientTypeMagpie, "device-reborn-001", "win", "windows/amd64", "0.1.36", "", resetGrant)
	if err != nil {
		t.Fatalf("first real device should reclaim unused reset placeholder at cap=1: %v", err)
	}
	adminGrant3, _, err := st.CreateEnrollGrant(cp.ID, m.ID, DefaultEnrollTTL)
	if err != nil {
		t.Fatalf("CreateEnrollGrant 3: %v", err)
	}
	if _, err := st.JoinCarpoolByCodeWithProof(code, "bob@gmail.com", "Bob", ClientTypeGo, "device-second-002", "linux", "linux/amd64", "0.1.36", "", adminGrant3); !errors.Is(err, ErrMemberDeviceLimitReached) {
		t.Fatalf("second real device after reset reclaim must fail ErrMemberDeviceLimitReached, got %v", err)
	}
	// 5th self-grant succeeds, 6th hits 5/hour rate limit because reset did not delete prior rows.
	rebornAuth := SelfEnrollAuth{Issuer: EnrollIssuerMember, DeviceTokenID: jrReborn.TokenID, DeviceTokenHash: HashSecret(jrReborn.DeviceToken)}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, m.ID, rebornAuth, SelfEnrollTTL); err != nil {
		t.Fatalf("5th self grant after reset should succeed: %v", err)
	}
	if _, err := st.CreateSelfEnrollGrantContext(context.Background(), cp.ID, m.ID, rebornAuth, SelfEnrollTTL); !errors.Is(err, ErrSelfEnrollRateLimited) {
		t.Fatalf("6th self grant after reset must hit ErrSelfEnrollRateLimited, got %v", err)
	}
}
