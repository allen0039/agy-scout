package storage

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/allen0039/agy-scout/internal/pricing"
	"github.com/allen0039/agy-scout/internal/scanner"
)

func TestServerStoreBootstrapAndCarpoolIsolation(t *testing.T) {
	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	if boot.GeneratedOwnerKey == "" || boot.DefaultCarpoolCode == "" || boot.DefaultCarpool == nil {
		t.Fatalf("expected generated owner key & default carpool")
	}
	ok, err := store.VerifyOwnerKey(boot.GeneratedOwnerKey)
	if err != nil || !ok {
		t.Fatalf("VerifyOwnerKey failed")
	}

	cp1 := boot.DefaultCarpool
	cp2, _, err := store.CreateCarpool("第二车队", 5)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}

	// Default rules seeded (2 per carpool)
	rules1, err := store.ListLimitRules(cp1.ID)
	if err != nil || len(rules1) != 2 {
		t.Fatalf("expected 2 default limit rules, got %d (err=%v)", len(rules1), err)
	}

	// Sessions strictly reject non-owner/viewer types
	if _, _, err := store.CreateSession("member", cp1.ID, 1, time.Now()); err == nil {
		t.Fatalf("expected member session type to be rejected")
	}

	// Create member in cp1; verify cp2 cannot read/update/delete it
	m1, _, err := store.CreateMember(cp1.ID, "alice@gmail.com", "Alice", "", "12345", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	if cross, err := store.GetMemberByIDInCarpool(cp2.ID, m1.ID); err != nil || cross != nil {
		t.Fatalf("expected nil on cross-carpool member lookup, got %+v err=%v", cross, err)
	}
	if err := store.DeleteMember(cp2.ID, m1.ID); err != ErrMemberNotFound {
		t.Fatalf("expected ErrMemberNotFound on cross-carpool delete, got %v", err)
	}

	// Quota overrides isolation
	err = store.SetMemberQuotaOverrides(cp1.ID, m1.ID, []MemberQuotaOverride{
		{Pool: pricing.PoolClaudeGPT, WindowKey: "7d", QuotaPct: 40},
	})
	if err != nil {
		t.Fatalf("SetMemberQuotaOverrides: %v", err)
	}
	ovs1, _ := store.ListMemberQuotaOverrides(cp1.ID, m1.ID)
	ovs2, _ := store.ListMemberQuotaOverrides(cp2.ID, m1.ID)
	if len(ovs1) != 1 || ovs1[0].QuotaPct != 40 || len(ovs2) != 0 {
		t.Fatalf("unexpected quota overrides: cp1=%+v cp2=%+v", ovs1, ovs2)
	}

	// Pricing match_type & enabled
	up, err := store.UpsertPricing(cp1.ID, pricing.ModelPrice{
		ModelPattern:   "gpt-5-exact",
		MatchType:      pricing.MatchTypeExact,
		Pool:           pricing.PoolClaudeGPT,
		InputPrice:     5,
		CacheReadPrice: 0.5,
		OutputPrice:    15,
		Enabled:        false,
	})
	if err != nil {
		t.Fatalf("UpsertPricing: %v", err)
	}
	if up.MatchType != pricing.MatchTypeExact || up.Enabled {
		t.Fatalf("unexpected pricing row: %+v", up)
	}

	// Quota snapshot prev_remaining_fraction tracking
	now := time.Now().UTC()
	reset := now.Add(4 * time.Hour).Format(time.RFC3339)
	if err := store.UpsertQuotaSnapshot(cp1.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-5h", RemainingFraction: 0.80, ResetTime: reset, ObservedAt: now.Add(-10 * time.Minute).Format(time.RFC3339),
	}, QuotaSourceCLI, m1.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshot 1: %v", err)
	}
	if err := store.UpsertQuotaSnapshot(cp1.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-5h", RemainingFraction: 0.60, ResetTime: reset, ObservedAt: now.Format(time.RFC3339),
	}, QuotaSourceManual, m1.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshot 2: %v", err)
	}
	snaps, _ := store.ListQuotaSnapshots(cp1.ID)
	if len(snaps) != 1 || snaps[0].PrevRemainingFraction != 0.80 || snaps[0].RemainingFraction != 0.60 {
		t.Fatalf("expected prev=0.80 cur=0.60, got %+v", snaps)
	}

	// Telegram token masking & preservation
	masked, err := store.UpdateTelegramConfig(cp1.ID, TelegramConfig{
		Enabled:  true,
		BotToken: "123456:ABCDEF1234567890",
	})
	if err != nil {
		t.Fatalf("UpdateTelegramConfig: %v", err)
	}
	if !strings.Contains(masked.BotToken, "***") || masked.BotToken == "123456:ABCDEF1234567890" {
		t.Fatalf("expected masked bot token, got %q", masked.BotToken)
	}
	_, err = store.UpdateTelegramConfig(cp1.ID, TelegramConfig{
		Enabled:  true,
		BotToken: masked.BotToken, // placeholder must preserve raw
	})
	if err != nil {
		t.Fatalf("UpdateTelegramConfig preserve: %v", err)
	}
	raw, _ := store.GetTelegramConfigRaw(cp1.ID)
	if raw.BotToken != "123456:ABCDEF1234567890" {
		t.Fatalf("expected raw bot token preserved, got %q", raw.BotToken)
	}

	// Alert cooldown check
	if _, err := store.RecordAlertEvent(AlertEvent{
		CarpoolID: cp1.ID,
		MemberID:  m1.ID,
		RuleKey:   "test_rule",
		Severity:  "warn",
		Title:     "Warn",
		Message:   "Msg",
		SentAt:    now.Format(time.RFC3339),
	}); err != nil {
		t.Fatalf("RecordAlertEvent: %v", err)
	}
	has, err := store.HasRecentAlert(cp1.ID, "test_rule", now.Add(-5*time.Minute))
	if err != nil || !has {
		t.Fatalf("expected HasRecentAlert=true")
	}
	hasOther, _ := store.HasRecentAlert(cp2.ID, "test_rule", now.Add(-5*time.Minute))
	if hasOther {
		t.Fatalf("expected HasRecentAlert=false for other carpool")
	}

	// Regression P1-5: rejected ResetMemberToken must rollback cleanly without deadlocking single SQLite conn
	if _, err := store.ResetMemberToken(cp1.ID, 999999); err != ErrMemberNotFound {
		t.Fatalf("expected ErrMemberNotFound, got %v", err)
	}
	if _, err := store.ListCarpools(); err != nil {
		t.Fatalf("DB unusable after rejected ResetMemberToken: %v", err)
	}

	// Regression P1-6: DeleteMemberDevice must immediately revoke token (no legacy member fallback)
	mDel, tokDel, err := store.CreateMember(cp1.ID, "del@gmail.com", "Del", "", "", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember del: %v", err)
	}
	devs, err := store.ListMemberDevices(cp1.ID, mDel.ID)
	if err != nil || len(devs) != 1 {
		t.Fatalf("expected 1 device, got %d err=%v", len(devs), err)
	}
	if err := store.DeleteMemberDevice(cp1.ID, mDel.ID, devs[0].ID); err != nil {
		t.Fatalf("DeleteMemberDevice: %v", err)
	}
	if got, _, err := store.GetMemberByDeviceTokenAt(tokDel, now); err != nil || got != nil {
		t.Fatalf("revoked device token must not authenticate via legacy fallback: got=%+v err=%v", got, err)
	}

	// Regression P1-7: locked carpool rejects existing member reclaim via carpool code
	_, cpCode2, err := store.CreateCarpool("锁车测试", 2)
	if err != nil {
		t.Fatalf("CreateCarpool locked: %v", err)
	}
	jr, err := store.JoinCarpoolByCode(cpCode2, "u1@gmail.com", "U1", "orca", "dev-1", "orca", "darwin", "0.1.1")
	if err != nil {
		t.Fatalf("initial join failed: %v", err)
	}
	if _, err := store.SetCarpoolLocked(jr.Carpool.ID, true); err != nil {
		t.Fatalf("SetCarpoolLocked: %v", err)
	}
	if _, err := store.JoinCarpoolByCode(cpCode2, "u1@gmail.com", "U1", "orca", "dev-2", "orca", "darwin", "0.1.1"); err != ErrCarpoolLocked {
		t.Fatalf("expected ErrCarpoolLocked for existing member on locked carpool, got %v", err)
	}

	// Regression P1-9: stale snapshot rejected
	if err := store.UpsertQuotaSnapshot(cp1.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-5h", RemainingFraction: 0.90, ResetTime: reset, ObservedAt: now.Add(-20 * time.Minute).Format(time.RFC3339),
	}, QuotaSourceCLI, m1.ID); err != ErrStaleQuotaSnapshot {
		t.Fatalf("expected ErrStaleQuotaSnapshot, got %v", err)
	}

	// Regression P1-14: UpdateTelegramMutedUntil only updates muted_until
	if err := store.UpdateTelegramMutedUntil(cp1.ID, now.Add(2*time.Hour).Format(time.RFC3339)); err != nil {
		t.Fatalf("UpdateTelegramMutedUntil: %v", err)
	}
	rawAfterMute, _ := store.GetTelegramConfigRaw(cp1.ID)
	if rawAfterMute.BotToken != "123456:ABCDEF1234567890" || rawAfterMute.MutedUntil == "" {
		t.Fatalf("UpdateTelegramMutedUntil corrupted config: %+v", rawAfterMute)
	}

	// Regression P2-3: UpdatePricingByID renames pattern cleanly without orphan
	renamed, err := store.UpdatePricingByID(cp1.ID, up.ID, pricing.ModelPrice{
		ModelPattern: "gpt-5-renamed", MatchType: pricing.MatchTypeExact, Pool: pricing.PoolClaudeGPT,
		InputPrice: 6, CacheReadPrice: 0.6, OutputPrice: 18, Enabled: true,
	})
	if err != nil || renamed.ID != up.ID || renamed.ModelPattern != "gpt-5-renamed" {
		t.Fatalf("UpdatePricingByID failed: %+v err=%v", renamed, err)
	}

	// Regression Round-2 P1-3: existing member unproven reclaim rejected; Bearer proof & single-use enroll_token succeed
	_, unlockedCode, err := store.CreateCarpool("验证车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool verify: %v", err)
	}
	jr1, err := store.JoinCarpoolByCode(unlockedCode, "carol@gmail.com", "Carol", "orca", "dev-a", "orca", "darwin", "0.1.1")
	if err != nil {
		t.Fatalf("initial carol join failed: %v", err)
	}
	if _, err := store.JoinCarpoolByCode(unlockedCode, "carol@gmail.com", "Carol", "orca", "dev-b", "orca", "darwin", "0.1.1"); err != ErrEnrollmentProofRequired {
		t.Fatalf("expected ErrEnrollmentProofRequired for unproven reclaim, got %v", err)
	}
	if _, err := store.JoinCarpoolByCodeWithProof(unlockedCode, "carol@gmail.com", "Carol", "orca", "dev-b", "orca", "darwin", "0.1.1", jr1.DeviceToken, ""); err != nil {
		t.Fatalf("expected Bearer-proven join to succeed, got %v", err)
	}
	grant, _, err := store.CreateEnrollGrant(jr1.Carpool.ID, jr1.Member.ID, time.Hour)
	if err != nil {
		t.Fatalf("CreateEnrollGrant: %v", err)
	}
	if _, err := store.JoinCarpoolByCodeWithProof(unlockedCode, "carol@gmail.com", "Carol", "orca", "dev-c", "orca", "darwin", "0.1.1", "", grant); err != nil {
		t.Fatalf("expected enroll_token join to succeed once, got %v", err)
	}
	if _, err := store.JoinCarpoolByCodeWithProof(unlockedCode, "carol@gmail.com", "Carol", "orca", "dev-d", "orca", "darwin", "0.1.1", "", grant); err != ErrInvalidEnrollGrant {
		t.Fatalf("expected ErrInvalidEnrollGrant on replay, got %v", err)
	}

	// Regression Round-2 P1-7: future clock skew rejected & recovery clears prev_*
	if err := store.UpsertQuotaSnapshot(cp1.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-5h", RemainingFraction: 0.50, ResetTime: now.Add(2 * time.Hour).Format(time.RFC3339Nano),
		ObservedAt: now.Add(15 * time.Minute).Format(time.RFC3339Nano),
	}, QuotaSourceCLI, m1.ID); err == nil {
		t.Fatalf("expected future observed_at snapshot to be rejected")
	}
	if err := store.UpsertQuotaSnapshot(cp1.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-5h", RemainingFraction: 0.85, ResetTime: reset,
		ObservedAt: now.Add(10 * time.Second).Format(time.RFC3339Nano),
	}, QuotaSourceCLI, m1.ID); err != nil {
		t.Fatalf("recovery snapshot upsert failed: %v", err)
	}
	snapsRec, _ := store.ListQuotaSnapshots(cp1.ID)
	if len(snapsRec) != 1 || snapsRec[0].PrevRemainingFraction != -1 {
		t.Fatalf("expected prev_* cleared on recovery, got %+v", snapsRec)
	}

	// Regression Round-3 P1-3: ResetMemberTokenAndGrant retires previously issued unused grants
	oldGrant, _, err := store.CreateEnrollGrant(jr1.Carpool.ID, jr1.Member.ID, time.Hour)
	if err != nil {
		t.Fatalf("CreateEnrollGrant oldGrant: %v", err)
	}
	_, newGrant, _, err := store.ResetMemberTokenAndGrant(jr1.Carpool.ID, jr1.Member.ID, time.Hour)
	if err != nil {
		t.Fatalf("ResetMemberTokenAndGrant: %v", err)
	}
	if _, err := store.JoinCarpoolByCodeWithProof(unlockedCode, "carol@gmail.com", "Carol", "orca", "dev-old", "orca", "darwin", "0.1.1", "", oldGrant); err != ErrInvalidEnrollGrant {
		t.Fatalf("expected old grant invalidated by reset, got %v", err)
	}
	if _, err := store.JoinCarpoolByCodeWithProof(unlockedCode, "carol@gmail.com", "Carol", "orca", "dev-new", "orca", "darwin", "0.1.1", "", newGrant); err != nil {
		t.Fatalf("expected new grant from reset to succeed once, got %v", err)
	}
}

func TestCarpoolCodeHintAndCrypto(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"AGYS-2TLT-4QQ4-42U5", "AGYS-2TLT-****-****"},
		{"agys2tlt4qq442u5", "AGYS-2TLT-****-****"},
		{"2tlt-4qq4-42u5", "AGYS-2TLT-****-****"},
		{"bad", "AGYS-****-****-****"},
	}
	for _, tc := range cases {
		if got := CarpoolCodeHint(tc.in); got != tc.want {
			t.Fatalf("CarpoolCodeHint(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	plain := "AGYS-2TLT-4QQ4-42U5"
	codeHash := HashSecret(plain)
	key := DeriveCodeEncKey("test-secret-key")
	wrongKey := DeriveCodeEncKey("other-secret-key")

	enc, err := EncryptCarpoolCode(key, codeHash, plain)
	if err != nil {
		t.Fatalf("EncryptCarpoolCode: %v", err)
	}
	if !strings.HasPrefix(enc, "v1:") || strings.Contains(enc, plain) {
		t.Fatalf("unexpected ciphertext: %q", enc)
	}

	got, err := DecryptCarpoolCode(key, codeHash, enc)
	if err != nil || got != plain {
		t.Fatalf("DecryptCarpoolCode got=%q err=%v, want %q", got, err, plain)
	}
	if _, err := DecryptCarpoolCode(wrongKey, codeHash, enc); err == nil {
		t.Fatalf("expected error decrypting with wrong key")
	}
	if _, err := DecryptCarpoolCode(key, HashSecret("AGYS-AAAA-BBBB-CCCC"), enc); err == nil {
		t.Fatalf("expected error decrypting with wrong AAD codeHash")
	}
}

func TestCarpoolCodeRevealRotateAndEnvOverride(t *testing.T) {
	t.Setenv("AGY_SCOUT_CODE_SECRET", "unit-test-code-secret-1")

	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, plain, err := store.CreateCarpool("回显测试车队", 0)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	if !cp.CanRevealCode {
		t.Fatalf("expected CanRevealCode=true on newly created carpool")
	}
	if cp.CodeHint != CarpoolCodeHint(plain) {
		t.Fatalf("unexpected CodeHint: got %q want %q", cp.CodeHint, CarpoolCodeHint(plain))
	}

	got, gotCP, err := store.RevealCarpoolCode(cp.ID)
	if err != nil || got != plain || !gotCP.CanRevealCode {
		t.Fatalf("RevealCarpoolCode got=%q cp=%+v err=%v", got, gotCP, err)
	}

	newPlain, rotatedCP, err := store.RotateCarpoolCode(cp.ID)
	if err != nil {
		t.Fatalf("RotateCarpoolCode: %v", err)
	}
	if !rotatedCP.CanRevealCode || rotatedCP.CodeHint != CarpoolCodeHint(newPlain) {
		t.Fatalf("unexpected rotated carpool: %+v", rotatedCP)
	}
	got2, _, err := store.RevealCarpoolCode(cp.ID)
	if err != nil || got2 != newPlain {
		t.Fatalf("RevealCarpoolCode after rotate got=%q err=%v want %q", got2, err, newPlain)
	}

	t.Setenv("AGY_SCOUT_CODE_SECRET", "different-secret-2")
	if _, _, err := store.RevealCarpoolCode(cp.ID); err != ErrCarpoolCodeUnavailable {
		t.Fatalf("expected ErrCarpoolCodeUnavailable on secret mismatch, got %v", err)
	}
}

func TestMigrateV2ToV3CarpoolCodeEnc(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "v2.db")
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	setupSQL := `
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
INSERT INTO carpools(name, code_hash, code_hint, max_seats, locked, bound_accounts, strict_account_match, created_at, updated_at)
VALUES('旧车队', '` + HashSecret("AGYS-2TLT-4QQ4-42U5") + `', 'AGYS-****-42U5', 0, 0, '', 1, '` + now + `', '` + now + `');
PRAGMA user_version = 2;
`
	if _, err := rawDB.Exec(setupSQL); err != nil {
		_ = rawDB.Close()
		t.Fatalf("seed v2 db: %v", err)
	}
	_ = rawDB.Close()

	store, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore migrate v2->v3: %v", err)
	}
	defer store.Close()

	var userVer int
	if err := store.db.QueryRow(`PRAGMA user_version`).Scan(&userVer); err != nil || userVer != 13 {
		t.Fatalf("expected user_version=13, got %d (err=%v)", userVer, err)
	}

	cps, err := store.ListCarpools()
	if err != nil || len(cps) != 1 {
		t.Fatalf("expected 1 migrated carpool, got %+v err=%v", cps, err)
	}
	if cps[0].CanRevealCode {
		t.Fatalf("expected legacy carpool CanRevealCode=false")
	}
	if _, _, err := store.RevealCarpoolCode(cps[0].ID); err != ErrCarpoolCodeUnavailable {
		t.Fatalf("expected ErrCarpoolCodeUnavailable for legacy carpool, got %v", err)
	}

	newPlain, rotated, err := store.RotateCarpoolCode(cps[0].ID)
	if err != nil {
		t.Fatalf("RotateCarpoolCode after migration: %v", err)
	}
	if !rotated.CanRevealCode || rotated.CodeHint != CarpoolCodeHint(newPlain) {
		t.Fatalf("unexpected rotated carpool after migration: %+v", rotated)
	}
	got, _, err := store.RevealCarpoolCode(cps[0].ID)
	if err != nil || got != newPlain {
		t.Fatalf("RevealCarpoolCode after migration rotate got=%q err=%v want %q", got, err, newPlain)
	}
}

func TestCarpoolCodeBackfillManualAndAuto(t *testing.T) {
	t.Setenv("AGY_SCOUT_CODE_SECRET", "unit-test-backfill-secret-1")

	dbPath := filepath.Join(t.TempDir(), "backfill.db")
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	const legacyCode = "AGYS-2TLT-4QQ4-42U5"
	legacyHash := HashSecret(legacyCode)
	setupSQL := `
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
INSERT INTO carpools(name, code_hash, code_hint, max_seats, locked, bound_accounts, strict_account_match, created_at, updated_at)
VALUES('旧车队', '` + legacyHash + `', 'AGYS-****-42U5', 0, 0, '', 1, '` + now + `', '` + now + `');
PRAGMA user_version = 2;
`
	if _, err := rawDB.Exec(setupSQL); err != nil {
		_ = rawDB.Close()
		t.Fatalf("seed v2 db: %v", err)
	}
	_ = rawDB.Close()

	store, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cps, err := store.ListCarpools()
	if err != nil || len(cps) != 1 {
		t.Fatalf("ListCarpools got %+v err=%v", cps, err)
	}
	cpID := cps[0].ID
	if cps[0].CanRevealCode {
		t.Fatalf("expected legacy carpool CanRevealCode=false")
	}

	// 1. Invalid format -> error, stays unavailable
	if _, err := store.BackfillCarpoolCode(cpID, "not-a-valid-code"); err == nil {
		t.Fatalf("expected error for invalid format")
	}
	// 2. Valid format but wrong code -> ErrCarpoolCodeMismatch, stays unavailable
	if _, err := store.BackfillCarpoolCode(cpID, "AGYS-AAAA-BBBB-CCCC"); !errors.Is(err, ErrCarpoolCodeMismatch) {
		t.Fatalf("expected ErrCarpoolCodeMismatch, got %v", err)
	}
	if cpCheck, _ := store.GetCarpoolByID(cpID); cpCheck == nil || cpCheck.CanRevealCode {
		t.Fatalf("expected CanRevealCode still false after failed backfill")
	}

	// 3. Matching unnormalized code -> succeeds, keeps code_hash unchanged, unlocks reveal
	backfilled, err := store.BackfillCarpoolCode(cpID, " 2tlt4qq442u5 ")
	if err != nil {
		t.Fatalf("BackfillCarpoolCode failed: %v", err)
	}
	if !backfilled.CanRevealCode || backfilled.CodeHint != "AGYS-2TLT-****-****" {
		t.Fatalf("unexpected backfilled carpool: %+v", backfilled)
	}
	revealed, _, err := store.RevealCarpoolCode(cpID)
	if err != nil || revealed != legacyCode {
		t.Fatalf("RevealCarpoolCode got=%q err=%v want %q", revealed, err, legacyCode)
	}
	var dbHash string
	if err := store.db.QueryRow(`SELECT code_hash FROM carpools WHERE id=?`, cpID).Scan(&dbHash); err != nil {
		t.Fatalf("query code_hash: %v", err)
	}
	if dbHash != legacyHash {
		t.Fatalf("code_hash must not change on backfill: got %q want %q", dbHash, legacyHash)
	}

	// 4. Secret change breaks reveal; manual backfill restores it without rotating
	t.Setenv("AGY_SCOUT_CODE_SECRET", "unit-test-backfill-secret-2")
	if _, _, err := store.RevealCarpoolCode(cpID); !errors.Is(err, ErrCarpoolCodeUnavailable) {
		t.Fatalf("expected ErrCarpoolCodeUnavailable after secret change, got %v", err)
	}
	restored, err := store.BackfillCarpoolCode(cpID, legacyCode)
	if err != nil || !restored.CanRevealCode {
		t.Fatalf("BackfillCarpoolCode restore failed: cp=%+v err=%v", restored, err)
	}
	revealed2, _, err := store.RevealCarpoolCode(cpID)
	if err != nil || revealed2 != legacyCode {
		t.Fatalf("RevealCarpoolCode after restore got=%q err=%v want %q", revealed2, err, legacyCode)
	}

	clearCodeEnc := func(id int64) {
		t.Helper()
		if _, err := store.db.Exec(`UPDATE carpools SET code_enc='', code_hint='AGYS-****-42U5' WHERE id=?`, id); err != nil {
			t.Fatalf("clear code_enc: %v", err)
		}
	}

	// 5. Auto-backfill via GetCarpoolByCode
	clearCodeEnc(cpID)
	gotCP, err := store.GetCarpoolByCode(strings.ToLower(legacyCode))
	if err != nil || gotCP == nil || !gotCP.CanRevealCode || gotCP.CodeHint != "AGYS-2TLT-****-****" {
		t.Fatalf("GetCarpoolByCode auto-backfill failed: cp=%+v err=%v", gotCP, err)
	}
	if got, _, err := store.RevealCarpoolCode(cpID); err != nil || got != legacyCode {
		t.Fatalf("RevealCarpoolCode after GetCarpoolByCode got=%q err=%v", got, err)
	}

	// 6. Auto-backfill via JoinCarpoolByCodeWithProof
	clearCodeEnc(cpID)
	joinRes, err := store.JoinCarpoolByCodeWithProof(legacyCode, "join-backfill@example.com", "Joiner", "cli", "dev-1", "mac", "darwin", "1.0.0", "", "")
	if err != nil || joinRes == nil || !joinRes.Carpool.CanRevealCode {
		t.Fatalf("JoinCarpoolByCodeWithProof auto-backfill failed: res=%+v err=%v", joinRes, err)
	}
	if got, _, err := store.RevealCarpoolCode(cpID); err != nil || got != legacyCode {
		t.Fatalf("RevealCarpoolCode after Join got=%q err=%v", got, err)
	}

	// 7. Auto-backfill via BindMemberTGByCarpoolCodeContext
	cpTG, plainTG, err := store.CreateCarpool("TG回填车队", 0)
	if err != nil {
		t.Fatalf("CreateCarpool cpTG: %v", err)
	}
	if _, _, err := store.CreateMember(cpTG.ID, "tg-backfill@example.com", "TGR", "", "", "member", 1, 0, 0); err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	clearCodeEnc(cpTG.ID)
	boundCP, _, _, err := store.BindMemberTGByCarpoolCodeContext(context.Background(), plainTG, "tg-backfill@example.com", []int64{cpTG.ID}, "tg_user_backfill_1")
	if err != nil || boundCP == nil || !boundCP.CanRevealCode {
		t.Fatalf("BindMemberTGByCarpoolCodeContext auto-backfill failed: cp=%+v err=%v", boundCP, err)
	}
	if got, _, err := store.RevealCarpoolCode(cpTG.ID); err != nil || got != plainTG {
		t.Fatalf("RevealCarpoolCode after TG bind got=%q err=%v want %q", got, err, plainTG)
	}

	// 8. Graceful no-op for legacy non-standard synthetic code (contains 0/1)
	const synthCode = "AGYS-V10V-10V1-0V10"
	synthHash := HashSecret(synthCode)
	if _, err := store.db.Exec(`
		INSERT INTO carpools(name, code_hash, code_hint, code_enc, max_seats, locked, bound_accounts, strict_account_match, created_at, updated_at)
		VALUES('非标旧码车队', ?, 'AGYS-****-0V10', '', 0, 0, '', 1, ?, ?)
	`, synthHash, now, now); err != nil {
		t.Fatalf("insert synthetic carpool: %v", err)
	}
	synthCP, err := store.GetCarpoolByCode(synthCode)
	if err != nil || synthCP == nil || synthCP.CanRevealCode {
		t.Fatalf("expected graceful no-op for non-standard code: cp=%+v err=%v", synthCP, err)
	}
}

func TestMigrateV3ToV4BackfillsOrchestratorPricing(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "v3-to-v4-pricing.db")
	store1, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	boot, err := store1.EnsureBootstrap("agy_own_v3_v4_test")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp1 := boot.DefaultCarpool
	cp2, _, err := store1.CreateCarpool("自定义费率车队", 0)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}

	// 模拟 v3 存量库状态
	for _, pat := range []string{"gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-flash-worker-agy"} {
		if _, err := store1.db.Exec(`DELETE FROM model_pricing WHERE carpool_id=? AND model_pattern=?`, cp1.ID, pat); err != nil {
			t.Fatalf("delete cp1 %s: %v", pat, err)
		}
	}
	if _, err := store1.UpsertPricing(cp1.ID, pricing.ModelPrice{
		ModelPattern:   "gemini-4-neon",
		MatchType:      pricing.MatchTypePrefix,
		Pool:           pricing.PoolGemini,
		InputPrice:     3.33,
		CacheReadPrice: 0.33,
		OutputPrice:    16.66,
		Note:           "自定义 Neon",
		Enabled:        true,
	}); err != nil {
		t.Fatalf("upsert cp1 gemini-4-neon: %v", err)
	}

	if _, err := store1.UpsertPricing(cp2.ID, pricing.ModelPrice{
		ModelPattern:   "gemini-pro-orchestrator-neon",
		MatchType:      pricing.MatchTypeExact,
		Pool:           pricing.PoolGemini,
		InputPrice:     3.50,
		CacheReadPrice: 0.20,
		OutputPrice:    18.00,
		Note:           "站长自定义 Neon Orchestrator",
		Enabled:        false,
	}); err != nil {
		t.Fatalf("upsert cp2 gemini-pro-orchestrator-neon: %v", err)
	}
	for _, pat := range []string{"gemini-flash-worker-agy", "gemini-pro-orchestrator"} {
		if _, err := store1.db.Exec(`DELETE FROM model_pricing WHERE carpool_id=? AND model_pattern=?`, cp2.ID, pat); err != nil {
			t.Fatalf("delete cp2 %s: %v", pat, err)
		}
	}
	if _, err := store1.db.Exec(`PRAGMA user_version = 3`); err != nil {
		t.Fatalf("set user_version=3: %v", err)
	}
	_ = store1.Close()

	// 重开触发 v3->v4->v5->v6->v7 迁移
	store2, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore migrate v3->v7: %v", err)
	}
	var userVer int
	if err := store2.db.QueryRow(`PRAGMA user_version`).Scan(&userVer); err != nil || userVer != 13 {
		t.Fatalf("expected user_version=13, got %d (err=%v)", userVer, err)
	}

	toMap := func(list []pricing.ModelPrice) map[string]pricing.ModelPrice {
		m := make(map[string]pricing.ModelPrice, len(list))
		for _, p := range list {
			m[p.ModelPattern] = p
		}
		return m
	}

	prices1, err := store2.ListPricing(cp1.ID)
	if err != nil {
		t.Fatalf("ListPricing cp1: %v", err)
	}
	map1 := toMap(prices1)
	wantDefaults := map[string]struct {
		in, cache, out float64
	}{
		"gemini-pro-orchestrator-neon": {3.00, 0.15, 15.00},
		"gemini-pro-orchestrator":      {12.00, 0.60, 60.00},
		"gemini-flash-worker-agy":      {1.50, 0.075, 7.50},
	}
	for pat, w := range wantDefaults {
		got, ok := map1[pat]
		if !ok {
			t.Fatalf("cp1 missing backfilled %s", pat)
		}
		if got.MatchType != pricing.MatchTypePrefix || got.Pool != pricing.PoolGemini || !got.Enabled ||
			got.InputPrice != w.in || got.CacheReadPrice != w.cache || got.OutputPrice != w.out {
			t.Fatalf("cp1 backfilled %s mismatch: %+v", pat, got)
		}
	}
	neon1, ok := map1["gemini-4-neon"]
	if !ok || neon1.InputPrice != 3.33 || neon1.CacheReadPrice != 0.33 || neon1.OutputPrice != 16.66 || neon1.Note != "自定义 Neon" {
		t.Fatalf("cp1 custom gemini-4-neon overwritten: %+v", neon1)
	}

	prices2, err := store2.ListPricing(cp2.ID)
	if err != nil {
		t.Fatalf("ListPricing cp2: %v", err)
	}
	map2 := toMap(prices2)
	customOrch, ok := map2["gemini-pro-orchestrator-neon"]
	if !ok || customOrch.MatchType != pricing.MatchTypeExact || customOrch.Pool != pricing.PoolGemini ||
		customOrch.InputPrice != 3.50 || customOrch.CacheReadPrice != 0.20 || customOrch.OutputPrice != 18.00 ||
		customOrch.Note != "站长自定义 Neon Orchestrator" || customOrch.Enabled {
		t.Fatalf("cp2 custom gemini-pro-orchestrator-neon overwritten: %+v", customOrch)
	}
	for _, pat := range []string{"gemini-flash-worker-agy", "gemini-pro-orchestrator"} {
		w := wantDefaults[pat]
		got, ok := map2[pat]
		if !ok || got.MatchType != pricing.MatchTypePrefix || got.Pool != pricing.PoolGemini || !got.Enabled ||
			got.InputPrice != w.in || got.CacheReadPrice != w.cache || got.OutputPrice != w.out {
			t.Fatalf("cp2 backfilled %s mismatch: %+v", pat, got)
		}
	}

	// 验证管理员在 v4 后主动删除条目不会被下次重启复活
	if _, err := store2.db.Exec(`DELETE FROM model_pricing WHERE carpool_id=? AND model_pattern='gemini-pro-orchestrator'`, cp1.ID); err != nil {
		t.Fatalf("delete cp1 gemini-pro-orchestrator: %v", err)
	}
	_ = store2.Close()

	store3, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore reopen v4: %v", err)
	}
	defer store3.Close()
	prices3, err := store3.ListPricing(cp1.ID)
	if err != nil {
		t.Fatalf("ListPricing cp1 after reopen: %v", err)
	}
	if _, exists := toMap(prices3)["gemini-pro-orchestrator"]; exists {
		t.Fatalf("deleted gemini-pro-orchestrator must not be resurrected at v4")
	}
}

func TestCarpoolPlanNameMigrationAndUpdate(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "plan_test.db")
	store, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	var ver int
	if err := store.db.QueryRow(`PRAGMA user_version`).Scan(&ver); err != nil {
		t.Fatalf("PRAGMA user_version: %v", err)
	}
	if ver != 13 {
		t.Fatalf("expected user_version=13, got %d", ver)
	}

	cp, _, err := store.CreateCarpool("套餐测试车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	if cp.PlanName != "" {
		t.Fatalf("expected empty default plan_name, got %q", cp.PlanName)
	}

	// Set plan name and verify 64-rune truncation
	longName := strings.Repeat("超", 70)
	updated, err := store.UpdateCarpoolSettingsWithPlan(cp.ID, cp.Name, longName, 4, "", true)
	if err != nil {
		t.Fatalf("UpdateCarpoolSettingsWithPlan: %v", err)
	}
	if len([]rune(updated.PlanName)) != 64 {
		t.Fatalf("expected 64 runes after truncation, got %d", len([]rune(updated.PlanName)))
	}

	// 5-arg UpdateCarpoolSettings preserves existing plan_name
	preserved, err := store.UpdateCarpoolSettings(cp.ID, "新名字", 5, "", true)
	if err != nil {
		t.Fatalf("UpdateCarpoolSettings: %v", err)
	}
	if preserved.PlanName != updated.PlanName {
		t.Fatalf("expected plan_name preserved via 5-arg UpdateCarpoolSettings, got %q", preserved.PlanName)
	}

	// Clear plan_name to empty string
	cleared, err := store.UpdateCarpoolSettingsWithPlan(cp.ID, "新名字", "   ", 5, "", true)
	if err != nil {
		t.Fatalf("UpdateCarpoolSettingsWithPlan clear: %v", err)
	}
	if cleared.PlanName != "" {
		t.Fatalf("expected cleared plan_name, got %q", cleared.PlanName)
	}
}

func TestMemberTGBindingPrefsAndV6Migration(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "tg_bind_v6.db")
	store, err := OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	ctx := context.Background()
	cp, code, err := store.CreateCarpool("TG测试车队", 5)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m1, _, err := store.CreateMember(cp.ID, "alice@example.com", "Alice", "", "", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m1: %v", err)
	}
	m2, _, err := store.CreateMember(cp.ID, "bob@example.com", "Bob", "", "", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m2: %v", err)
	}
	if !m1.TGNotifyAlerts || !m1.TGNotifyDigest || !m1.TGNotifyPoolLow || m1.TGMutedUntil != "" {
		t.Fatalf("expected default TG prefs enabled, got %+v", m1)
	}

	// Token bind & single-use enforcement
	tok, exp, err := store.CreateTGBindTokenContext(ctx, cp.ID, m1.ID, DefaultTGBindTTL)
	if err != nil {
		t.Fatalf("CreateTGBindTokenContext: %v", err)
	}
	if !strings.HasPrefix(tok, "TGB_") || !exp.After(time.Now().UTC()) {
		t.Fatalf("unexpected bind token=%q exp=%v", tok, exp)
	}
	// Cross-carpool / empty allowed list must reject
	if _, _, err := store.ConsumeTGBindTokenContext(ctx, tok, []int64{9999}, "10001"); !errors.Is(err, ErrInvalidTGBindToken) {
		t.Fatalf("expected ErrInvalidTGBindToken for wrong carpool, got %v", err)
	}
	boundCP, boundM, err := store.ConsumeTGBindTokenContext(ctx, tok, []int64{cp.ID}, "10001")
	if err != nil || boundCP.ID != cp.ID || boundM.TGUserID != "10001" {
		t.Fatalf("ConsumeTGBindTokenContext failed: cp=%+v m=%+v err=%v", boundCP, boundM, err)
	}
	// Reuse must fail
	if _, _, err := store.ConsumeTGBindTokenContext(ctx, tok, []int64{cp.ID}, "10002"); !errors.Is(err, ErrInvalidTGBindToken) {
		t.Fatalf("expected ErrInvalidTGBindToken on reuse, got %v", err)
	}

	// Update prefs and verify UpdateMember preserves them
	muteUntil := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
	prefsM, err := store.UpdateMemberTGPrefsContext(ctx, cp.ID, m1.ID, false, true, false, &muteUntil)
	if err != nil {
		t.Fatalf("UpdateMemberTGPrefsContext: %v", err)
	}
	if prefsM.TGNotifyAlerts || !prefsM.TGNotifyDigest || prefsM.TGNotifyPoolLow || prefsM.TGMutedUntil != muteUntil {
		t.Fatalf("unexpected prefs after update: %+v", prefsM)
	}
	preserved, err := store.UpdateMember(cp.ID, m1.ID, MemberUpdateInput{
		Name:           "Alice2",
		TGUserID:       "10001",
		Role:           RoleMember,
		ShareWeight:    1,
		ShareGeminiPct: -1,
		Share3PPct:     -1,
		Enabled:        true,
	})
	if err != nil {
		t.Fatalf("UpdateMember preserve: %v", err)
	}
	if preserved.TGNotifyAlerts || !preserved.TGNotifyDigest || preserved.TGNotifyPoolLow || preserved.TGMutedUntil != muteUntil {
		t.Fatalf("UpdateMember did not preserve TG prefs: %+v", preserved)
	}

	// Clearing TGUserID via UpdateMember clears TGMutedUntil
	clearedTG, err := store.UpdateMember(cp.ID, m1.ID, MemberUpdateInput{
		Name:           "Alice2",
		TGUserID:       "",
		Role:           RoleMember,
		ShareWeight:    1,
		ShareGeminiPct: -1,
		Share3PPct:     -1,
		Enabled:        true,
	})
	if err != nil || clearedTG.TGUserID != "" || clearedTG.TGMutedUntil != "" {
		t.Fatalf("expected cleared TGUserID and TGMutedUntil, got %+v err=%v", clearedTG, err)
	}

	// Code bind first-claim, already-bound idempotency, anti-hijacking, duplicate TG rejection
	_, b1, already, err := store.BindMemberTGByCarpoolCodeContext(ctx, code, "bob@example.com", []int64{cp.ID}, "20001")
	if err != nil || already || b1.TGUserID != "20001" {
		t.Fatalf("first code bind failed: already=%v m=%+v err=%v", already, b1, err)
	}
	_, _, already2, err := store.BindMemberTGByCarpoolCodeContext(ctx, code, "bob@example.com", []int64{cp.ID}, "20001")
	if err != nil || !already2 {
		t.Fatalf("same TG code bind should return alreadyBound=true, got %v err=%v", already2, err)
	}
	if _, _, _, err := store.BindMemberTGByCarpoolCodeContext(ctx, code, "bob@example.com", []int64{cp.ID}, "20002"); !errors.Is(err, ErrTGAlreadyBound) {
		t.Fatalf("expected ErrTGAlreadyBound, got %v", err)
	}
	if _, _, _, err := store.BindMemberTGByCarpoolCodeContext(ctx, code, "alice@example.com", []int64{cp.ID}, "20001"); !errors.Is(err, ErrTGUserInUse) {
		t.Fatalf("expected ErrTGUserInUse, got %v", err)
	}

	// Disable allow_member_code_bind and verify omission preserves it
	f := false
	tgCfg, err := store.UpdateTelegramConfig(cp.ID, TelegramConfig{
		Enabled:             true,
		AllowMemberCodeBind: &f,
		NotifyWarnTarget:    "admin",
		NotifyCriticalTarget: "both",
		NotifyDigestTarget:  "group",
	})
	if err != nil || tgCfg.MemberCodeBindAllowed() {
		t.Fatalf("expected AllowMemberCodeBind=false, got %+v err=%v", tgCfg, err)
	}
	tgCfg2, err := store.UpdateTelegramConfig(cp.ID, TelegramConfig{
		Enabled:              true,
		AllowMemberCodeBind:  nil,
		NotifyWarnTarget:     "admin",
		NotifyCriticalTarget: "both",
		NotifyDigestTarget:   "group",
	})
	if err != nil || tgCfg2.MemberCodeBindAllowed() {
		t.Fatalf("expected nil AllowMemberCodeBind to preserve false, got %+v err=%v", tgCfg2, err)
	}
	if _, _, _, err := store.BindMemberTGByCarpoolCodeContext(ctx, code, "alice@example.com", []int64{cp.ID}, "30001"); !errors.Is(err, ErrMemberCodeBindDisabled) {
		t.Fatalf("expected ErrMemberCodeBindDisabled, got %v", err)
	}

	// Unbind clears tg_user_id and tg_muted_until
	if err := store.UnbindMemberTGContext(ctx, cp.ID, m2.ID); err != nil {
		t.Fatalf("UnbindMemberTGContext: %v", err)
	}
	afterUnbind, _ := store.GetMemberByIDInCarpoolContext(ctx, cp.ID, m2.ID)
	if afterUnbind.TGUserID != "" || afterUnbind.TGMutedUntil != "" {
		t.Fatalf("expected unbound member, got %+v", afterUnbind)
	}
}

func TestLegacyV5ToV6MigrationAndDirtyRollback(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Format(time.RFC3339)

	// 1. Clean legacy v5 upgrade test
	cleanPath := filepath.Join(dir, "legacy_v5_clean.db")
	rawClean, err := sql.Open("sqlite", cleanPath)
	if err != nil {
		t.Fatalf("open raw clean v5: %v", err)
	}
	legacyV5SQL := `
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	plan_name TEXT NOT NULL DEFAULT '',
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	code_enc TEXT NOT NULL DEFAULT '',
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE members (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	email TEXT NOT NULL,
	name TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '',
	tg_user_id TEXT NOT NULL DEFAULT '',
	role TEXT NOT NULL DEFAULT 'member',
	share_weight REAL NOT NULL DEFAULT 1.0,
	share_gemini_pct REAL NOT NULL DEFAULT -1.0,
	share_3p_pct REAL NOT NULL DEFAULT -1.0,
	device_token_hash TEXT NOT NULL DEFAULT '',
	device_token_prefix TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	last_heartbeat_at TEXT NOT NULL DEFAULT '',
	agent_version TEXT NOT NULL DEFAULT '',
	agent_os TEXT NOT NULL DEFAULT '',
	detected_account_mask TEXT NOT NULL DEFAULT '',
	account_match_status TEXT NOT NULL DEFAULT 'unknown',
	filtered_count INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	UNIQUE(carpool_id, email),
	UNIQUE(carpool_id, id),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE TABLE telegram_configs (
	carpool_id INTEGER PRIMARY KEY,
	enabled INTEGER NOT NULL DEFAULT 0,
	bot_token TEXT NOT NULL DEFAULT '',
	group_chat_id TEXT NOT NULL DEFAULT '',
	admin_chat_id TEXT NOT NULL DEFAULT '',
	notify_warn_target TEXT NOT NULL DEFAULT 'admin',
	notify_critical_target TEXT NOT NULL DEFAULT 'both',
	notify_digest_target TEXT NOT NULL DEFAULT 'group',
	digest_enabled INTEGER NOT NULL DEFAULT 0,
	digest_hour INTEGER NOT NULL DEFAULT 22,
	gap_alert_pct REAL NOT NULL DEFAULT 15,
	pool_low_thresholds TEXT NOT NULL DEFAULT '50,20,10',
	silent_start_hour INTEGER NOT NULL DEFAULT 23,
	silent_end_hour INTEGER NOT NULL DEFAULT 8,
	muted_until TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
INSERT INTO carpools(name, code_hash, code_hint, created_at, updated_at) VALUES('旧V5车队', '` + HashSecret("AGYS-AAAA-BBBB-CCCC") + `', 'AGYS-****-CCCC', '` + now + `', '` + now + `');
INSERT INTO members(carpool_id, email, name, created_at) VALUES(1, 'legacy@example.com', 'Legacy', '` + now + `');
INSERT INTO telegram_configs(carpool_id, enabled, updated_at) VALUES(1, 1, '` + now + `');
PRAGMA user_version = 5;
`
	if _, err := rawClean.Exec(legacyV5SQL); err != nil {
		_ = rawClean.Close()
		t.Fatalf("seed clean v5: %v", err)
	}
	_ = rawClean.Close()

	stClean, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("OpenServerStore clean v5->v6: %v", err)
	}
	var verClean int
	if err := stClean.db.QueryRow(`PRAGMA user_version`).Scan(&verClean); err != nil || verClean != 13 {
		t.Fatalf("expected user_version=13 after clean upgrade, got %d err=%v", verClean, err)
	}
	legM, err := stClean.GetMemberByEmail(1, "legacy@example.com")
	if err != nil || legM == nil || !legM.TGNotifyAlerts || !legM.TGNotifyDigest || !legM.TGNotifyPoolLow || legM.TGMutedUntil != "" {
		t.Fatalf("expected legacy member defaults 1,1,1,'', got %+v err=%v", legM, err)
	}
	legCfg, err := stClean.GetTelegramConfigRaw(1)
	if err != nil || !legCfg.MemberCodeBindAllowed() {
		t.Fatalf("expected legacy telegram_config allow_member_code_bind=1, got %+v err=%v", legCfg, err)
	}
	_ = stClean.Close()

	// 2. Dirty v5 rollback test (orphan FK row keeps user_version=5, no new columns, no token table/index)
	dirtyPath := filepath.Join(dir, "legacy_v5_dirty.db")
	rawDirty, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("open raw dirty v5: %v", err)
	}
	if _, err := rawDirty.Exec(`PRAGMA foreign_keys = OFF; ` + legacyV5SQL + ` INSERT INTO members(carpool_id, email, name, created_at) VALUES(999, 'orphan@example.com', 'Orphan', '` + now + `');`); err != nil {
		_ = rawDirty.Close()
		t.Fatalf("seed dirty v5: %v", err)
	}
	_ = rawDirty.Close()

	if stDirty, err := OpenServerStore(dirtyPath); err == nil {
		_ = stDirty.Close()
		t.Fatalf("expected OpenServerStore to fail on dirty v5 FK violation")
	}

	checkDB, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("reopen dirty v5 for inspection: %v", err)
	}
	defer checkDB.Close()
	var verDirty int
	if err := checkDB.QueryRow(`PRAGMA user_version`).Scan(&verDirty); err != nil || verDirty != 5 {
		t.Fatalf("expected dirty v5 to stay at user_version=5, got %d err=%v", verDirty, err)
	}
	var tblCnt int
	if err := checkDB.QueryRow(`SELECT COUNT(1) FROM sqlite_master WHERE type='table' AND name='member_tg_bind_tokens'`).Scan(&tblCnt); err != nil || tblCnt != 0 {
		t.Fatalf("expected member_tg_bind_tokens NOT created after rollback, got %d err=%v", tblCnt, err)
	}
	var idxCnt int
	if err := checkDB.QueryRow(`SELECT COUNT(1) FROM sqlite_master WHERE type='index' AND name='idx_member_tg_bind_tokens_lookup'`).Scan(&idxCnt); err != nil || idxCnt != 0 {
		t.Fatalf("expected idx_member_tg_bind_tokens_lookup NOT created after rollback, got %d err=%v", idxCnt, err)
	}
	rows, err := checkDB.Query(`PRAGMA table_info(members)`)
	if err != nil {
		t.Fatalf("table_info(members): %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var cid, notNull, pk int
		var name, colType string
		var dflt sql.NullString
		_ = rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk)
		if name == "tg_notify_alerts" || name == "tg_notify_digest" || name == "tg_notify_pool_low" || name == "tg_muted_until" {
			t.Fatalf("column %s must NOT exist after rollback", name)
		}
	}
}

func TestUsageAdjustmentsCRUDAndV7Migration(t *testing.T) {
	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp1, _, err := store.CreateCarpool("车队一", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp1: %v", err)
	}
	cp2, _, err := store.CreateCarpool("车队二", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp2: %v", err)
	}
	m1, _, err := store.CreateMember(cp1.ID, "alice@example.com", "Alice", "", "", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m1: %v", err)
	}
	m2, _, err := store.CreateMember(cp2.ID, "bob@example.com", "Bob", "", "", RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m2: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	// Validation failures
	if _, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, "all", 10, now, "bad pool", now); !errors.Is(err, ErrInvalidPool) {
		t.Fatalf("expected ErrInvalidPool, got %v", err)
	}
	if _, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, pricing.PoolGemini, 0.001, now, "too small", now); err == nil {
		t.Fatalf("expected error for tiny amount")
	}
	if _, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, pricing.PoolGemini, math.NaN(), now, "nan", now); err == nil {
		t.Fatalf("expected error for NaN amount")
	}
	if _, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, pricing.PoolGemini, math.Inf(1), now, "inf", now); err == nil {
		t.Fatalf("expected error for Inf amount")
	}
	if _, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, pricing.PoolGemini, 1_000_001, now, "too large", now); err == nil {
		t.Fatalf("expected error for huge amount")
	}
	if _, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, pricing.PoolGemini, 10, now, strings.Repeat("备", 201), now); err == nil {
		t.Fatalf("expected error for note > 200 runes")
	}
	if _, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, pricing.PoolGemini, 10, time.Time{}, "zero eff", now); !errors.Is(err, ErrInvalidTimestamp) {
		t.Fatalf("expected ErrInvalidTimestamp, got %v", err)
	}
	if _, err := store.CreateUsageAdjustment(cp1.ID, m2.ID, pricing.PoolGemini, 10, now, "cross cp", now); !errors.Is(err, ErrMemberNotFound) {
		t.Fatalf("expected ErrMemberNotFound for cross-carpool member, got %v", err)
	}

	// Create positive & negative adjustments
	a1, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, pricing.PoolGemini, 211.06496, now.Add(-24*time.Hour), "补录历史用量", now)
	if err != nil {
		t.Fatalf("CreateUsageAdjustment a1: %v", err)
	}
	if a1.AmountUSD != 211.065 || a1.MemberName != "Alice" || a1.MemberEmail != "alice@example.com" {
		t.Fatalf("unexpected a1: %+v", a1)
	}
	a2, err := store.CreateUsageAdjustment(cp1.ID, m1.ID, pricing.PoolClaudeGPT, -5.25, now.Add(-2*time.Hour), "调减误差", now)
	if err != nil {
		t.Fatalf("CreateUsageAdjustment a2: %v", err)
	}

	// List all & filtered
	allCP1, err := store.ListUsageAdjustments(cp1.ID, 0, 50)
	if err != nil || len(allCP1) != 2 {
		t.Fatalf("expected 2 adjustments in cp1, got %d err=%v", len(allCP1), err)
	}
	if allCP1[0].ID != a2.ID || allCP1[1].ID != a1.ID {
		t.Fatalf("expected DESC effective_at ordering, got %+v", allCP1)
	}
	allCP2, err := store.ListUsageAdjustments(cp2.ID, 0, 50)
	if err != nil || len(allCP2) != 0 {
		t.Fatalf("expected 0 adjustments in cp2, got %d err=%v", len(allCP2), err)
	}
	onlyM1, err := store.ListUsageAdjustments(cp1.ID, m1.ID, 50)
	if err != nil || len(onlyM1) != 2 {
		t.Fatalf("expected 2 adjustments for m1, got %d err=%v", len(onlyM1), err)
	}

	// Query by time range
	qRows, err := store.QueryUsageAdjustments(cp1.ID, now.Add(-12*time.Hour), now)
	if err != nil || len(qRows) != 1 || qRows[0].ID != a2.ID {
		t.Fatalf("expected only a2 in range, got %+v err=%v", qRows, err)
	}

	// Cross-carpool delete fails
	if err := store.DeleteUsageAdjustment(cp2.ID, a1.ID); !errors.Is(err, ErrAdjustmentNotFound) {
		t.Fatalf("expected ErrAdjustmentNotFound cross-carpool delete, got %v", err)
	}

	// Delete a2 succeeds
	if err := store.DeleteUsageAdjustment(cp1.ID, a2.ID); err != nil {
		t.Fatalf("DeleteUsageAdjustment a2: %v", err)
	}
	if err := store.DeleteUsageAdjustment(cp1.ID, a2.ID); !errors.Is(err, ErrAdjustmentNotFound) {
		t.Fatalf("expected ErrAdjustmentNotFound on repeat delete, got %v", err)
	}

	// Cascade delete when member is deleted
	if err := store.DeleteMember(cp1.ID, m1.ID); err != nil {
		t.Fatalf("DeleteMember m1: %v", err)
	}
	afterDel, err := store.ListUsageAdjustments(cp1.ID, 0, 50)
	if err != nil || len(afterDel) != 0 {
		t.Fatalf("expected cascade delete of adjustments, got %+v err=%v", afterDel, err)
	}
}

func TestLegacyV6ToV7MigrationAndDirtyRollback(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Format(time.RFC3339)

	legacyV6SQL := `
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	plan_name TEXT NOT NULL DEFAULT '',
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	code_enc TEXT NOT NULL DEFAULT '',
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE members (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	email TEXT NOT NULL,
	name TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '',
	tg_user_id TEXT NOT NULL DEFAULT '',
	tg_notify_alerts INTEGER NOT NULL DEFAULT 1,
	tg_notify_digest INTEGER NOT NULL DEFAULT 1,
	tg_notify_pool_low INTEGER NOT NULL DEFAULT 1,
	tg_muted_until TEXT NOT NULL DEFAULT '',
	role TEXT NOT NULL DEFAULT 'member',
	share_weight REAL NOT NULL DEFAULT 1.0,
	share_gemini_pct REAL NOT NULL DEFAULT -1.0,
	share_3p_pct REAL NOT NULL DEFAULT -1.0,
	device_token_hash TEXT NOT NULL DEFAULT '',
	device_token_prefix TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	last_heartbeat_at TEXT NOT NULL DEFAULT '',
	agent_version TEXT NOT NULL DEFAULT '',
	agent_os TEXT NOT NULL DEFAULT '',
	detected_account_mask TEXT NOT NULL DEFAULT '',
	account_match_status TEXT NOT NULL DEFAULT 'unknown',
	filtered_count INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	UNIQUE(carpool_id, email),
	UNIQUE(carpool_id, id),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE TABLE telegram_configs (
	carpool_id INTEGER PRIMARY KEY,
	enabled INTEGER NOT NULL DEFAULT 0,
	bot_token TEXT NOT NULL DEFAULT '',
	allow_member_code_bind INTEGER NOT NULL DEFAULT 1,
	group_chat_id TEXT NOT NULL DEFAULT '',
	admin_chat_id TEXT NOT NULL DEFAULT '',
	notify_warn_target TEXT NOT NULL DEFAULT 'admin',
	notify_critical_target TEXT NOT NULL DEFAULT 'both',
	notify_digest_target TEXT NOT NULL DEFAULT 'group',
	digest_enabled INTEGER NOT NULL DEFAULT 0,
	digest_hour INTEGER NOT NULL DEFAULT 22,
	gap_alert_pct REAL NOT NULL DEFAULT 15,
	pool_low_thresholds TEXT NOT NULL DEFAULT '50,20,10',
	silent_start_hour INTEGER NOT NULL DEFAULT 23,
	silent_end_hour INTEGER NOT NULL DEFAULT 8,
	muted_until TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE TABLE member_tg_bind_tokens (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	member_id INTEGER NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	expires_at TEXT NOT NULL,
	used_at TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
INSERT INTO carpools(name, code_hash, code_hint, created_at, updated_at) VALUES('旧V6车队', '` + HashSecret("AGYS-DDDD-EEEE-FFFF") + `', 'AGYS-****-FFFF', '` + now + `', '` + now + `');
INSERT INTO members(carpool_id, email, name, created_at) VALUES(1, 'legacyv6@example.com', 'LegacyV6', '` + now + `');
PRAGMA user_version = 6;
`

	// 1. Clean legacy v6 upgrade test
	cleanPath := filepath.Join(dir, "legacy_v6_clean.db")
	rawClean, err := sql.Open("sqlite", cleanPath)
	if err != nil {
		t.Fatalf("open raw clean v6: %v", err)
	}
	if _, err := rawClean.Exec(legacyV6SQL); err != nil {
		_ = rawClean.Close()
		t.Fatalf("seed clean v6: %v", err)
	}
	_ = rawClean.Close()

	stClean, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("OpenServerStore clean v6->v7: %v", err)
	}
	var verClean int
	if err := stClean.db.QueryRow(`PRAGMA user_version`).Scan(&verClean); err != nil || verClean != 13 {
		t.Fatalf("expected user_version=13 after clean v6 upgrade, got %d err=%v", verClean, err)
	}
	adj, err := stClean.CreateUsageAdjustment(1, 1, pricing.PoolGemini, 123.45, time.Now().UTC(), "迁移后补录", time.Now().UTC())
	if err != nil || adj.ID == 0 {
		t.Fatalf("expected usage_adjustments usable after v6->v7 upgrade, adj=%+v err=%v", adj, err)
	}
	_ = stClean.Close()

	// 2. Dirty v6 rollback test (orphan FK row keeps user_version=6, no usage_adjustments table or indexes)
	dirtyPath := filepath.Join(dir, "legacy_v6_dirty.db")
	rawDirty, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("open raw dirty v6: %v", err)
	}
	if _, err := rawDirty.Exec(`PRAGMA foreign_keys = OFF; ` + legacyV6SQL + ` INSERT INTO members(carpool_id, email, name, created_at) VALUES(999, 'orphanv6@example.com', 'OrphanV6', '` + now + `');`); err != nil {
		_ = rawDirty.Close()
		t.Fatalf("seed dirty v6: %v", err)
	}
	_ = rawDirty.Close()

	if stDirty, err := OpenServerStore(dirtyPath); err == nil {
		_ = stDirty.Close()
		t.Fatalf("expected OpenServerStore to fail on dirty v6 FK violation")
	}

	checkDB, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("reopen dirty v6 for inspection: %v", err)
	}
	defer checkDB.Close()
	var verDirty int
	if err := checkDB.QueryRow(`PRAGMA user_version`).Scan(&verDirty); err != nil || verDirty != 6 {
		t.Fatalf("expected dirty v6 to stay at user_version=6, got %d err=%v", verDirty, err)
	}
	var tblCnt int
	if err := checkDB.QueryRow(`SELECT COUNT(1) FROM sqlite_master WHERE type='table' AND name='usage_adjustments'`).Scan(&tblCnt); err != nil || tblCnt != 0 {
		t.Fatalf("expected usage_adjustments NOT created after rollback, got %d err=%v", tblCnt, err)
	}
	var idxCnt int
	if err := checkDB.QueryRow(`SELECT COUNT(1) FROM sqlite_master WHERE type='index' AND name IN ('idx_usage_adjustments_carpool_effective', 'idx_usage_adjustments_carpool_member_effective')`).Scan(&idxCnt); err != nil || idxCnt != 0 {
		t.Fatalf("expected usage_adjustments indexes NOT created after rollback, got %d err=%v", idxCnt, err)
	}
}

func TestMigrateV7ToV8AddsResetAnchorColumns(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Format(time.RFC3339)
	legacyV7SQL := `
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE carpool_quota_snapshots (
	carpool_id INTEGER NOT NULL,
	bucket_id TEXT NOT NULL,
	remaining_fraction REAL NOT NULL DEFAULT 1.0,
	prev_remaining_fraction REAL NOT NULL DEFAULT -1.0,
	prev_observed_at TEXT NOT NULL DEFAULT '',
	reset_time TEXT NOT NULL DEFAULT '',
	observed_at TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT 'cli',
	reported_by_member_id INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	PRIMARY KEY(carpool_id, bucket_id),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
INSERT INTO carpools(name, code_hash, code_hint, created_at, updated_at) VALUES('旧V7车队', '` + HashSecret("AGYS-V7V7-V7V7-V7V7") + `', 'AGYS-****-V7V7', '` + now + `', '` + now + `');
INSERT INTO carpool_quota_snapshots(carpool_id, bucket_id, remaining_fraction, observed_at, updated_at) VALUES(1, 'gemini-weekly', 0.5, '` + now + `', '` + now + `');
PRAGMA user_version = 7;
`

	cleanPath := filepath.Join(dir, "legacy_v7_clean.db")
	rawClean, err := sql.Open("sqlite", cleanPath)
	if err != nil {
		t.Fatalf("open raw clean v7: %v", err)
	}
	if _, err := rawClean.Exec(legacyV7SQL); err != nil {
		_ = rawClean.Close()
		t.Fatalf("seed clean v7: %v", err)
	}
	_ = rawClean.Close()

	stClean, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("OpenServerStore clean v7->v8: %v", err)
	}
	var verClean int
	if err := stClean.db.QueryRow(`PRAGMA user_version`).Scan(&verClean); err != nil || verClean != 13 {
		t.Fatalf("expected user_version=13 after clean v7 upgrade, got %d err=%v", verClean, err)
	}
	cols := map[string]bool{}
	rows, err := stClean.db.Query(`PRAGMA table_info(carpool_quota_snapshots)`)
	if err != nil {
		t.Fatalf("table_info: %v", err)
	}
	for rows.Next() {
		var cid, notNull, pk int
		var name, colType string
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = rows.Close()
			t.Fatalf("scan table_info: %v", err)
		}
		cols[name] = true
	}
	_ = rows.Close()
	if !cols["detected_reset_at"] || !cols["reset_reason"] {
		t.Fatalf("expected detected_reset_at/reset_reason columns, got %+v", cols)
	}
	snaps, err := stClean.ListQuotaSnapshots(1)
	if err != nil || len(snaps) != 1 {
		t.Fatalf("expected 1 snapshot after migration, got %+v err=%v", snaps, err)
	}
	if snaps[0].DetectedResetAt != "" || snaps[0].ResetReason != "" {
		t.Fatalf("expected empty reset anchor for legacy row, got %+v", snaps[0])
	}
	_ = stClean.Close()

	// Dirty v7 rollback test: orphan snapshot FK keeps user_version=7 and no new columns.
	dirtyPath := filepath.Join(dir, "legacy_v7_dirty.db")
	rawDirty, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("open raw dirty v7: %v", err)
	}
	if _, err := rawDirty.Exec(`PRAGMA foreign_keys = OFF; ` + legacyV7SQL + ` INSERT INTO carpool_quota_snapshots(carpool_id, bucket_id, remaining_fraction, observed_at, updated_at) VALUES(999, 'gemini-5h', 0.5, '` + now + `', '` + now + `');`); err != nil {
		_ = rawDirty.Close()
		t.Fatalf("seed dirty v7: %v", err)
	}
	_ = rawDirty.Close()

	if stDirty, err := OpenServerStore(dirtyPath); err == nil {
		_ = stDirty.Close()
		t.Fatalf("expected OpenServerStore to fail on dirty v7 FK violation")
	}

	checkDB, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("reopen dirty v7 for inspection: %v", err)
	}
	defer checkDB.Close()
	var verDirty int
	if err := checkDB.QueryRow(`PRAGMA user_version`).Scan(&verDirty); err != nil || verDirty != 7 {
		t.Fatalf("expected dirty v7 to stay at user_version=7, got %d err=%v", verDirty, err)
	}
	dirtyCols := map[string]bool{}
	drows, err := checkDB.Query(`PRAGMA table_info(carpool_quota_snapshots)`)
	if err != nil {
		t.Fatalf("table_info dirty: %v", err)
	}
	for drows.Next() {
		var cid, notNull, pk int
		var name, colType string
		var dflt sql.NullString
		_ = drows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk)
		dirtyCols[name] = true
	}
	_ = drows.Close()
	if dirtyCols["detected_reset_at"] || dirtyCols["reset_reason"] {
		t.Fatalf("new reset anchor columns must NOT exist after dirty rollback, got %+v", dirtyCols)
	}
}

func TestQuotaSnapshotAutoResetDetectionAndManualCycleReset(t *testing.T) {
	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("重置锚点车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(3 * 24 * time.Hour)

	// 1. Same reset_time mid-cycle refill: 0.26 -> 0.99 triggers auto reset.
	obs1 := now.Add(-10 * time.Minute)
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.26, ResetTime: reset.Format(time.RFC3339), ObservedAt: obs1.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{}); err != nil {
		t.Fatalf("upsert prev: %v", err)
	}
	obs2 := now.Add(-5 * time.Minute)
	res, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.99, ResetTime: reset.Format(time.RFC3339), ObservedAt: obs2.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("upsert refill: %v", err)
	}
	if !res.AutoResetTriggered || res.ResetReason != QuotaResetReasonOfficialRefill {
		t.Fatalf("expected auto reset official_refill, got %+v", res)
	}
	if det, err := time.Parse(time.RFC3339Nano, res.DetectedResetAt); err != nil || !det.Equal(obs2) {
		t.Fatalf("expected detected_reset_at=%v, got %q err=%v", obs2, res.DetectedResetAt, err)
	}
	if res.PrevRemainingFraction != 0.26 || res.NewRemainingFraction != 0.99 {
		t.Fatalf("unexpected reset fractions: %+v", res)
	}
	snaps, _ := store.ListQuotaSnapshots(cp.ID)
	if len(snaps) != 1 || snaps[0].PrevRemainingFraction != -1 || snaps[0].ResetReason != QuotaResetReasonOfficialRefill {
		t.Fatalf("unexpected persisted snapshot: %+v", snaps)
	}

	// 2. Subsequent CLI usage preserves the anchor and records normal prev fraction.
	obs3 := now.Add(-1 * time.Minute)
	res3, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.85, ResetTime: reset.Format(time.RFC3339), ObservedAt: obs3.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("upsert subsequent: %v", err)
	}
	if res3.AutoResetTriggered || res3.DetectedResetAt != res.DetectedResetAt || res3.ResetReason != QuotaResetReasonOfficialRefill {
		t.Fatalf("expected anchor preserved without auto reset, got %+v", res3)
	}
	snaps, _ = store.ListQuotaSnapshots(cp.ID)
	if snaps[0].PrevRemainingFraction != 0.99 {
		t.Fatalf("expected prev_remaining_fraction=0.99, got %v", snaps[0].PrevRemainingFraction)
	}

	// 3. Empty reset_time refill 0.10 -> 1.00 triggers auto reset.
	obs4 := now.Add(-30 * time.Second)
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.10, ResetTime: reset.Format(time.RFC3339), ObservedAt: obs1.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{}); err != nil {
		t.Fatalf("upsert 3p prev: %v", err)
	}
	res4, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 1.00, ObservedAt: obs4.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("upsert empty reset refill: %v", err)
	}
	if !res4.AutoResetTriggered || res4.ResetReason != QuotaResetReasonOfficialRefill {
		t.Fatalf("expected auto reset on empty reset_time refill, got %+v", res4)
	}

	// 4. Small jump and low target must NOT trigger.
	obs5 := now.Add(-20 * time.Second)
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-5h", RemainingFraction: 0.85, ResetTime: now.Add(4 * time.Hour).Format(time.RFC3339), ObservedAt: obs1.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{}); err != nil {
		t.Fatalf("upsert 5h prev: %v", err)
	}
	resSmall, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-5h", RemainingFraction: 0.98, ResetTime: now.Add(4 * time.Hour).Format(time.RFC3339), ObservedAt: obs5.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("upsert small jump: %v", err)
	}
	if resSmall.AutoResetTriggered {
		t.Fatalf("small jump 0.85->0.98 must not auto reset: %+v", resSmall)
	}

	// 5. Normal rollover clears old anchor and does not trigger.
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "gemini-weekly", now.Add(-1*time.Minute), QuotaResetReasonManual); err != nil {
		t.Fatalf("set anchor before rollover: %v", err)
	}
	rollReset := reset.Add(2 * time.Hour)
	rollObs := now.Add(-10 * time.Second)
	resRoll, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.99, ResetTime: rollReset.Format(time.RFC3339), ObservedAt: rollObs.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("upsert rollover: %v", err)
	}
	if resRoll.AutoResetTriggered || resRoll.NaturalRollover || resRoll.DetectedResetAt != "" || resRoll.ResetReason != "" {
		t.Fatalf("mid-cycle shift without refill must clear anchor without auto reset or natural rollover, got %+v", resRoll)
	}

	// 6. Non-CLI source does not auto reset, but ForceResetAnchor sets manual_reset.
	obs6 := now.Add(-5 * time.Second)
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-5h", RemainingFraction: 0.20, ResetTime: now.Add(4 * time.Hour).Format(time.RFC3339), ObservedAt: obs1.Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{}); err != nil {
		t.Fatalf("upsert manual prev: %v", err)
	}
	resManual, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-5h", RemainingFraction: 0.99, ResetTime: now.Add(4 * time.Hour).Format(time.RFC3339), ObservedAt: obs6.Format(time.RFC3339),
	}, QuotaSourceManual, 0, QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("upsert manual: %v", err)
	}
	if resManual.AutoResetTriggered {
		t.Fatalf("manual source must not auto reset: %+v", resManual)
	}
	resForce, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-5h", RemainingFraction: 0.99, ResetTime: now.Add(4 * time.Hour).Format(time.RFC3339), ObservedAt: now.Add(-1 * time.Second).Format(time.RFC3339),
	}, QuotaSourceManual, 0, QuotaSnapshotUpsertOptions{ForceResetAnchor: true})
	if err != nil {
		t.Fatalf("upsert force reset: %v", err)
	}
	if resForce.ResetReason != QuotaResetReasonManual || resForce.DetectedResetAt == "" {
		t.Fatalf("expected manual_reset anchor, got %+v", resForce)
	}

	// 7. Set/Clear manual cycle reset + missing snapshot sentinel.
	setSnap, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "gemini-weekly", now.Add(-time.Minute), "")
	if err != nil {
		t.Fatalf("SetQuotaSnapshotCycleReset: %v", err)
	}
	if setSnap.DetectedResetAt == "" || setSnap.ResetReason != QuotaResetReasonManual || setSnap.PrevRemainingFraction != -1 {
		t.Fatalf("unexpected set snapshot: %+v", setSnap)
	}
	cleared, err := store.ClearQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "gemini-weekly")
	if err != nil {
		t.Fatalf("ClearQuotaSnapshotCycleReset: %v", err)
	}
	if cleared.DetectedResetAt != "" || cleared.ResetReason != "" {
		t.Fatalf("expected cleared anchor, got %+v", cleared)
	}
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "gemini-5h", now.Add(-time.Minute), ""); err != nil {
		t.Fatalf("SetQuotaSnapshotCycleReset gemini-5h: %v", err)
	}
	if _, err := store.ClearQuotaSnapshotCycleResetContext(context.Background(), cp.ID+999, "gemini-weekly"); !errors.Is(err, ErrQuotaSnapshotNotFound) {
		t.Fatalf("expected ErrQuotaSnapshotNotFound for missing snapshot, got %v", err)
	}
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "not-a-bucket", now, ""); err == nil {
		t.Fatalf("expected error for invalid bucket")
	}
}

func TestQuotaSnapshotLowTargetNoAutoReset(t *testing.T) {
	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()
	cp, _, err := store.CreateCarpool("低目标测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(3 * 24 * time.Hour)
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.20, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-10 * time.Minute).Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{}); err != nil {
		t.Fatalf("upsert prev: %v", err)
	}
	res, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.90, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-5 * time.Minute).Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("upsert low target: %v", err)
	}
	if res.AutoResetTriggered {
		t.Fatalf("low target 0.20->0.90 (<0.95) must not auto reset: %+v", res)
	}
}

func upsertQuotaForEdgeCase(t *testing.T, store *ServerStore, cpID int64, bucket string, rf float64, reset, obs time.Time, source string) QuotaSnapshotUpsertResult {
	t.Helper()
	rec := scanner.OfficialQuotaRecord{BucketID: bucket, RemainingFraction: rf, ObservedAt: obs.Format(time.RFC3339)}
	if !reset.IsZero() {
		rec.ResetTime = reset.Format(time.RFC3339)
	}
	res, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cpID, rec, source, 0, QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("upsert %s rf=%.4f: %v", bucket, rf, err)
	}
	return res
}

func TestQuotaSnapshotAutoResetFloatBoundary(t *testing.T) {
	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(3 * 24 * time.Hour)
	prevObs := now.Add(-10 * time.Minute)
	nextObs := now.Add(-5 * time.Minute)

	newCP := func(name string) int64 {
		cp, _, cErr := store.CreateCarpool(name, 4)
		if cErr != nil {
			t.Fatalf("CreateCarpool: %v", cErr)
		}
		return cp.ID
	}

	// 恰好 0.80 -> 0.95 必须触发（吸收浮点误差）。
	cpExact := newCP("边界-恰好")
	upsertQuotaForEdgeCase(t, store, cpExact, "gemini-weekly", 0.80, reset, prevObs, QuotaSourceCLI)
	resExact := upsertQuotaForEdgeCase(t, store, cpExact, "gemini-weekly", 0.95, reset, nextObs, QuotaSourceCLI)
	if !resExact.AutoResetTriggered || resExact.ResetReason != QuotaResetReasonOfficialRefill {
		t.Fatalf("0.80->0.95 must auto reset, got %+v", resExact)
	}

	// 0.801 -> 0.95 跃升不足 15 个百分点，不得触发。
	cpJump := newCP("边界-跃升不足")
	upsertQuotaForEdgeCase(t, store, cpJump, "gemini-weekly", 0.801, reset, prevObs, QuotaSourceCLI)
	resJump := upsertQuotaForEdgeCase(t, store, cpJump, "gemini-weekly", 0.95, reset, nextObs, QuotaSourceCLI)
	if resJump.AutoResetTriggered {
		t.Fatalf("0.801->0.95 must not auto reset, got %+v", resJump)
	}

	// 0.79 -> 0.949 目标低于 95%，不得触发。
	cpTarget := newCP("边界-目标不足")
	upsertQuotaForEdgeCase(t, store, cpTarget, "gemini-weekly", 0.79, reset, prevObs, QuotaSourceCLI)
	resTarget := upsertQuotaForEdgeCase(t, store, cpTarget, "gemini-weekly", 0.949, reset, nextObs, QuotaSourceCLI)
	if resTarget.AutoResetTriggered {
		t.Fatalf("0.79->0.949 must not auto reset, got %+v", resTarget)
	}
}

func TestQuotaSnapshotRolloverClearsAnchorWithoutAutoReset(t *testing.T) {
	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Now().UTC().Truncate(time.Second)
	newCP := func(name string) int64 {
		cp, _, cErr := store.CreateCarpool(name, 4)
		if cErr != nil {
			t.Fatalf("CreateCarpool: %v", cErr)
		}
		return cp.ID
	}

	// 1. reset_time 真实前进 +7d（旧周期截止已过）：清锚点且不自动重置。
	cpAdvance := newCP("轮转-前进7d")
	oldReset := now.Add(-1 * time.Hour)
	oldObs := now.Add(-3 * time.Hour)
	upsertQuotaForEdgeCase(t, store, cpAdvance, "gemini-weekly", 0.20, oldReset, oldObs, QuotaSourceCLI)
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cpAdvance, "gemini-weekly", now.Add(-30*time.Minute), QuotaResetReasonManual); err != nil {
		t.Fatalf("set anchor before advance: %v", err)
	}
	resAdvance := upsertQuotaForEdgeCase(t, store, cpAdvance, "gemini-weekly", 0.99, oldReset.Add(7*24*time.Hour), now, QuotaSourceCLI)
	if resAdvance.AutoResetTriggered || !resAdvance.NaturalRollover || resAdvance.DetectedResetAt != "" || resAdvance.ResetReason != "" {
		t.Fatalf("+7d rollover must set NaturalRollover and clear anchor without auto reset, got %+v", resAdvance)
	}
	snaps, _ := store.ListQuotaSnapshots(cpAdvance)
	if len(snaps) != 1 || snaps[0].DetectedResetAt != "" || snaps[0].ResetReason != "" {
		t.Fatalf("expected persisted anchor cleared after rollover, got %+v", snaps)
	}

	// 2. 截止已过且新快照清空 reset_time：视为自然轮转并用旧截止锚定，防止回溯旧消费。
	cpBlank := newCP("轮转-截止后清空")
	blankOldReset := now.Add(-1 * time.Hour)
	upsertQuotaForEdgeCase(t, store, cpBlank, "gemini-weekly", 0.20, blankOldReset, now.Add(-3*time.Hour), QuotaSourceCLI)
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cpBlank, "gemini-weekly", now.Add(-2*time.Hour), QuotaResetReasonManual); err != nil {
		t.Fatalf("set anchor before blank rollover: %v", err)
	}
	wantBlankAnchor := blankOldReset.Format(time.RFC3339Nano)
	resBlank := upsertQuotaForEdgeCase(t, store, cpBlank, "gemini-weekly", 0.99, time.Time{}, now, QuotaSourceCLI)
	if resBlank.AutoResetTriggered || !resBlank.NaturalRollover || resBlank.DetectedResetAt != wantBlankAnchor || resBlank.ResetReason != QuotaResetReasonOfficialRollover {
		t.Fatalf("post-deadline blank reset must anchor to old reset_time with NaturalRollover, got %+v", resBlank)
	}
	// 后续继续收到空 reset_time 快照不得重复触发 NaturalRollover，且锚点保持有效。
	resBlank2 := upsertQuotaForEdgeCase(t, store, cpBlank, "gemini-weekly", 0.99, time.Time{}, now.Add(1*time.Minute), QuotaSourceCLI)
	if resBlank2.AutoResetTriggered || resBlank2.NaturalRollover || resBlank2.DetectedResetAt != wantBlankAnchor || resBlank2.ResetReason != QuotaResetReasonOfficialRollover {
		t.Fatalf("repeated blank reset must keep anchor without re-triggering NaturalRollover, got %+v", resBlank2)
	}
	// 一旦官方返回新 reset_time（baseStart >= blankOldReset），临时锚点自动清理。
	resRecover := upsertQuotaForEdgeCase(t, store, cpBlank, "gemini-weekly", 0.98, now.Add(7*24*time.Hour+2*time.Minute), now.Add(2*time.Minute), QuotaSourceCLI)
	if resRecover.DetectedResetAt != "" || resRecover.ResetReason != "" {
		t.Fatalf("new reset_time after blank rollover must clear temporary anchor, got %+v", resRecover)
	}

	// 3. 周期中段 reset_time 为空但仍早于当前截止：正常回升仍触发。
	cpMid := newCP("轮转-周期中段")
	midReset := now.Add(3 * 24 * time.Hour)
	upsertQuotaForEdgeCase(t, store, cpMid, "gemini-weekly", 0.20, midReset, now.Add(-10*time.Minute), QuotaSourceCLI)
	resMid := upsertQuotaForEdgeCase(t, store, cpMid, "gemini-weekly", 0.99, time.Time{}, now.Add(-1*time.Minute), QuotaSourceCLI)
	if !resMid.AutoResetTriggered || resMid.ResetReason != QuotaResetReasonOfficialRefill {
		t.Fatalf("mid-cycle blank-reset refill must auto reset, got %+v", resMid)
	}

	// 4. 显式 TG 来源的回升不得自动重置。
	cpTG := newCP("来源-TG")
	tgReset := now.Add(3 * 24 * time.Hour)
	upsertQuotaForEdgeCase(t, store, cpTG, "gemini-weekly", 0.20, tgReset, now.Add(-10*time.Minute), QuotaSourceCLI)
	resTG := upsertQuotaForEdgeCase(t, store, cpTG, "gemini-weekly", 0.99, tgReset, now.Add(-1*time.Minute), QuotaSourceTG)
	if resTG.AutoResetTriggered || resTG.DetectedResetAt != "" {
		t.Fatalf("TG-source refill must not auto reset, got %+v", resTG)
	}
}

func TestQuotaSnapshotCycleResetMissingBucketSentinels(t *testing.T) {
	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("缺失快照车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "gemini-weekly", now, ""); !errors.Is(err, ErrQuotaSnapshotNotFound) {
		t.Fatalf("Set expected ErrQuotaSnapshotNotFound, got %v", err)
	}
	if _, err := store.ClearQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "gemini-weekly"); !errors.Is(err, ErrQuotaSnapshotNotFound) {
		t.Fatalf("Clear expected ErrQuotaSnapshotNotFound, got %v", err)
	}
}

func TestMigrateV8ToV9AddsResetBaselineFraction(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Format(time.RFC3339)
	legacyV8SQL := `
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE carpool_quota_snapshots (
	carpool_id INTEGER NOT NULL,
	bucket_id TEXT NOT NULL,
	remaining_fraction REAL NOT NULL DEFAULT 1.0,
	prev_remaining_fraction REAL NOT NULL DEFAULT -1.0,
	prev_observed_at TEXT NOT NULL DEFAULT '',
	reset_time TEXT NOT NULL DEFAULT '',
	observed_at TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT 'cli',
	reported_by_member_id INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	detected_reset_at TEXT NOT NULL DEFAULT '',
	reset_reason TEXT NOT NULL DEFAULT '',
	PRIMARY KEY(carpool_id, bucket_id),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
INSERT INTO carpools(name, code_hash, code_hint, created_at, updated_at) VALUES('旧V8车队', '` + HashSecret("AGYS-V8V8-V8V8-V8V8") + `', 'AGYS-****-V8V8', '` + now + `', '` + now + `');
INSERT INTO carpool_quota_snapshots(carpool_id, bucket_id, remaining_fraction, observed_at, updated_at, detected_reset_at, reset_reason) VALUES(1, 'gemini-weekly', 0.90, '` + now + `', '` + now + `', '` + now + `', 'manual_reset');
PRAGMA user_version = 8;
`

	cleanPath := filepath.Join(dir, "legacy_v8_clean.db")
	rawClean, err := sql.Open("sqlite", cleanPath)
	if err != nil {
		t.Fatalf("open raw clean v8: %v", err)
	}
	if _, err := rawClean.Exec(legacyV8SQL); err != nil {
		_ = rawClean.Close()
		t.Fatalf("seed clean v8: %v", err)
	}
	_ = rawClean.Close()

	stClean, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("OpenServerStore clean v8->v9: %v", err)
	}
	var verClean int
	if err := stClean.db.QueryRow(`PRAGMA user_version`).Scan(&verClean); err != nil || verClean != 13 {
		t.Fatalf("expected user_version=13 after clean v8 upgrade, got %d err=%v", verClean, err)
	}
	cols := map[string]bool{}
	rows, err := stClean.db.Query(`PRAGMA table_info(carpool_quota_snapshots)`)
	if err != nil {
		t.Fatalf("table_info: %v", err)
	}
	for rows.Next() {
		var cid, notNull, pk int
		var name, colType string
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = rows.Close()
			t.Fatalf("scan table_info: %v", err)
		}
		cols[name] = true
	}
	_ = rows.Close()
	if !cols["detected_reset_remaining_fraction"] {
		t.Fatalf("expected detected_reset_remaining_fraction column, got %+v", cols)
	}
	snaps, err := stClean.ListQuotaSnapshots(1)
	if err != nil || len(snaps) != 1 {
		t.Fatalf("expected 1 snapshot after v8->v9 migration, got %+v err=%v", snaps, err)
	}
	if snaps[0].DetectedResetAt != now || snaps[0].ResetReason != QuotaResetReasonManual || snaps[0].DetectedResetRemainingFraction != -1 {
		t.Fatalf("expected legacy v8 anchor preserved with baseline=-1, got %+v", snaps[0])
	}
	// Idempotency: re-running migrateV8ToV9 directly and reopening succeeds without altering row.
	if err := stClean.migrateV8ToV9(); err != nil {
		t.Fatalf("idempotent migrateV8ToV9 failed: %v", err)
	}
	_ = stClean.Close()

	stReopen, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("reopen v9 db: %v", err)
	}
	snaps2, err := stReopen.ListQuotaSnapshots(1)
	if err != nil || len(snaps2) != 1 || snaps2[0].DetectedResetRemainingFraction != -1 {
		t.Fatalf("expected legacy baseline=-1 after reopen, got %+v err=%v", snaps2, err)
	}
	_ = stReopen.Close()

	// Dirty v8 rollback test: orphan snapshot FK keeps user_version=8 and no new column.
	dirtyPath := filepath.Join(dir, "legacy_v8_dirty.db")
	rawDirty, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("open raw dirty v8: %v", err)
	}
	if _, err := rawDirty.Exec(`PRAGMA foreign_keys = OFF; ` + legacyV8SQL + ` INSERT INTO carpool_quota_snapshots(carpool_id, bucket_id, remaining_fraction, observed_at, updated_at) VALUES(999, 'gemini-5h', 0.5, '` + now + `', '` + now + `');`); err != nil {
		_ = rawDirty.Close()
		t.Fatalf("seed dirty v8: %v", err)
	}
	_ = rawDirty.Close()

	if stDirty, err := OpenServerStore(dirtyPath); err == nil {
		_ = stDirty.Close()
		t.Fatalf("expected OpenServerStore to fail on dirty v8 FK violation")
	}

	checkDB, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("reopen dirty v8 for inspection: %v", err)
	}
	defer checkDB.Close()
	var verDirty int
	if err := checkDB.QueryRow(`PRAGMA user_version`).Scan(&verDirty); err != nil || verDirty != 8 {
		t.Fatalf("expected dirty v8 to stay at user_version=8, got %d err=%v", verDirty, err)
	}
	dirtyCols := map[string]bool{}
	drows, err := checkDB.Query(`PRAGMA table_info(carpool_quota_snapshots)`)
	if err != nil {
		t.Fatalf("table_info dirty: %v", err)
	}
	for drows.Next() {
		var cid, notNull, pk int
		var name, colType string
		var dflt sql.NullString
		_ = drows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk)
		dirtyCols[name] = true
	}
	_ = drows.Close()
	if dirtyCols["detected_reset_remaining_fraction"] {
		t.Fatalf("detected_reset_remaining_fraction must NOT exist after dirty rollback, got %+v", dirtyCols)
	}
}

func TestQuotaSnapshotResetBaselineLifecycleAndMidCycleRollover(t *testing.T) {
	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Now().UTC().Truncate(time.Second)
	newCP := func(name string) int64 {
		cp, _, cErr := store.CreateCarpool(name, 4)
		if cErr != nil {
			t.Fatalf("CreateCarpool: %v", cErr)
		}
		return cp.ID
	}

	// 1. manual_reset captures current remaining_fraction, preserves across snapshots, clears on undo.
	cpManual := newCP("基线-手动归零")
	reset := now.Add(5 * 24 * time.Hour)
	upsertQuotaForEdgeCase(t, store, cpManual, "3p-weekly", 0.9672, reset, now.Add(-15*time.Minute), QuotaSourceCLI)
	setSnap, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cpManual, "3p-weekly", now.Add(-10*time.Minute), QuotaResetReasonManual)
	if err != nil {
		t.Fatalf("SetQuotaSnapshotCycleResetContext: %v", err)
	}
	if math.Abs(setSnap.DetectedResetRemainingFraction-0.9672) > 1e-9 || setSnap.ResetReason != QuotaResetReasonManual {
		t.Fatalf("expected manual_reset baseline=0.9672, got %+v", setSnap)
	}
	upsertQuotaForEdgeCase(t, store, cpManual, "3p-weekly", 0.93, reset, now.Add(-5*time.Minute), QuotaSourceCLI)
	snaps, err := store.ListQuotaSnapshots(cpManual)
	if err != nil || len(snaps) != 1 || math.Abs(snaps[0].DetectedResetRemainingFraction-0.9672) > 1e-9 {
		t.Fatalf("expected baseline preserved across same-cycle snapshot, got %+v err=%v", snaps, err)
	}
	cleared, err := store.ClearQuotaSnapshotCycleResetContext(context.Background(), cpManual, "3p-weekly")
	if err != nil {
		t.Fatalf("ClearQuotaSnapshotCycleResetContext: %v", err)
	}
	if cleared.DetectedResetAt != "" || cleared.ResetReason != "" || cleared.DetectedResetRemainingFraction != -1 {
		t.Fatalf("expected undo to clear baseline to -1, got %+v", cleared)
	}

	// 2. manual official quota with reset_cycle=true (ForceResetAnchor) captures baseline.
	cpForce := newCP("基线-手动录入重置")
	upsertQuotaForEdgeCase(t, store, cpForce, "gemini-weekly", 0.40, reset, now.Add(-15*time.Minute), QuotaSourceCLI)
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cpForce, scanner.OfficialQuotaRecord{
		BucketID:          "gemini-weekly",
		RemainingFraction: 0.965,
		ResetTime:         reset.Format(time.RFC3339),
		ObservedAt:        now.Add(-5 * time.Minute).Format(time.RFC3339),
	}, QuotaSourceManual, 0, QuotaSnapshotUpsertOptions{ForceResetAnchor: true}); err != nil {
		t.Fatalf("Upsert ForceResetAnchor: %v", err)
	}
	forceSnaps, err := store.ListQuotaSnapshots(cpForce)
	if err != nil || len(forceSnaps) != 1 || forceSnaps[0].ResetReason != QuotaResetReasonManual || math.Abs(forceSnaps[0].DetectedResetRemainingFraction-0.965) > 1e-9 {
		t.Fatalf("expected ForceResetAnchor baseline=0.965, got %+v err=%v", forceSnaps, err)
	}

	// 3. official_refill captures baseline at both 1.0 and 0.97.
	cpRefillFull := newCP("基线-回满1.0")
	upsertQuotaForEdgeCase(t, store, cpRefillFull, "gemini-weekly", 0.25, reset, now.Add(-15*time.Minute), QuotaSourceCLI)
	resFull := upsertQuotaForEdgeCase(t, store, cpRefillFull, "gemini-weekly", 1.0, reset, now.Add(-5*time.Minute), QuotaSourceCLI)
	if !resFull.AutoResetTriggered || resFull.ResetReason != QuotaResetReasonOfficialRefill {
		t.Fatalf("expected refill at 1.0, got %+v", resFull)
	}
	fullSnaps, _ := store.ListQuotaSnapshots(cpRefillFull)
	if len(fullSnaps) != 1 || math.Abs(fullSnaps[0].DetectedResetRemainingFraction-1.0) > 1e-9 {
		t.Fatalf("expected refill baseline=1.0, got %+v", fullSnaps)
	}

	cpRefill97 := newCP("基线-回满0.97")
	upsertQuotaForEdgeCase(t, store, cpRefill97, "3p-weekly", 0.30, reset, now.Add(-15*time.Minute), QuotaSourceCLI)
	res97 := upsertQuotaForEdgeCase(t, store, cpRefill97, "3p-weekly", 0.97, reset, now.Add(-5*time.Minute), QuotaSourceCLI)
	if !res97.AutoResetTriggered || res97.ResetReason != QuotaResetReasonOfficialRefill {
		t.Fatalf("expected refill at 0.97, got %+v", res97)
	}
	snaps97, _ := store.ListQuotaSnapshots(cpRefill97)
	if len(snaps97) != 1 || math.Abs(snaps97[0].DetectedResetRemainingFraction-0.97) > 1e-9 {
		t.Fatalf("expected refill baseline=0.97, got %+v", snaps97)
	}

	// 4. Mid-cycle refill where reset_time advances +1 day (obsTime < curResetTime, baseStart <= curObsTime)
	// MUST fire official_refill and anchor baseline instead of being suppressed by rollover.
	cpMidShift := newCP("中段漂移-回满")
	curReset := now.Add(3 * 24 * time.Hour)
	shiftedReset := now.Add(4 * 24 * time.Hour) // +1d advance; baseStart = now - 3d <= curObs = now - 10m
	upsertQuotaForEdgeCase(t, store, cpMidShift, "3p-weekly", 0.25, curReset, now.Add(-10*time.Minute), QuotaSourceCLI)
	resShift := upsertQuotaForEdgeCase(t, store, cpMidShift, "3p-weekly", 0.98, shiftedReset, now.Add(-1*time.Minute), QuotaSourceCLI)
	if !resShift.AutoResetTriggered || resShift.ResetReason != QuotaResetReasonOfficialRefill || resShift.DetectedResetAt == "" {
		t.Fatalf("mid-cycle +1d shift with refill jump must trigger official_refill, got %+v", resShift)
	}
	shiftSnaps, _ := store.ListQuotaSnapshots(cpMidShift)
	if len(shiftSnaps) != 1 || shiftSnaps[0].PrevRemainingFraction != -1 || shiftSnaps[0].PrevObservedAt != "" ||
		math.Abs(shiftSnaps[0].DetectedResetRemainingFraction-0.98) > 1e-9 {
		t.Fatalf("unexpected mid-cycle shift refill snapshot: %+v", shiftSnaps)
	}

	// 5. Mid-cycle reset_time shift WITHOUT refill jump still clears anchor safely.
	cpShiftNoRefill := newCP("中段漂移-无回满")
	upsertQuotaForEdgeCase(t, store, cpShiftNoRefill, "gemini-weekly", 0.85, curReset, now.Add(-10*time.Minute), QuotaSourceCLI)
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cpShiftNoRefill, "gemini-weekly", now.Add(-5*time.Minute), QuotaResetReasonManual); err != nil {
		t.Fatalf("set anchor before non-refill shift: %v", err)
	}
	resShiftNoRefill := upsertQuotaForEdgeCase(t, store, cpShiftNoRefill, "gemini-weekly", 0.98, curReset.Add(2*time.Hour), now.Add(-1*time.Minute), QuotaSourceCLI)
	if resShiftNoRefill.AutoResetTriggered || resShiftNoRefill.DetectedResetAt != "" || resShiftNoRefill.ResetReason != "" {
		t.Fatalf("mid-cycle shift without refill jump must clear anchor without auto reset, got %+v", resShiftNoRefill)
	}
	noRefillSnaps, _ := store.ListQuotaSnapshots(cpShiftNoRefill)
	if len(noRefillSnaps) != 1 || noRefillSnaps[0].DetectedResetRemainingFraction != -1 {
		t.Fatalf("expected baseline reset to -1 on non-refill shift, got %+v", noRefillSnaps)
	}

	// 6. reset_time shift where baseStart > curObsTime (old spend naturally excluded) is treated as true rollover.
	cpBasePast := newCP("自然排除-不触发回满")
	upsertQuotaForEdgeCase(t, store, cpBasePast, "3p-weekly", 0.20, now.Add(2*time.Hour), now.Add(-3*24*time.Hour), QuotaSourceCLI)
	resBasePast := upsertQuotaForEdgeCase(t, store, cpBasePast, "3p-weekly", 0.99, now.Add(7*24*time.Hour), now.Add(-1*time.Minute), QuotaSourceCLI)
	if resBasePast.AutoResetTriggered || resBasePast.DetectedResetAt != "" || resBasePast.ResetReason != "" {
		t.Fatalf("rollover with baseStart > curObsTime must not trigger auto reset, got %+v", resBasePast)
	}

	// 7. True natural rollover after curResetTime clears detected_reset_at, reset_reason, and baseline = -1.
	cpTrueRoll := newCP("真实轮转-清理基线")
	oldReset := now.Add(-1 * time.Hour)
	upsertQuotaForEdgeCase(t, store, cpTrueRoll, "gemini-weekly", 0.96, oldReset, now.Add(-3*time.Hour), QuotaSourceCLI)
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cpTrueRoll, "gemini-weekly", now.Add(-2*time.Hour), QuotaResetReasonManual); err != nil {
		t.Fatalf("set anchor before true rollover: %v", err)
	}
	resTrueRoll := upsertQuotaForEdgeCase(t, store, cpTrueRoll, "gemini-weekly", 0.99, oldReset.Add(7*24*time.Hour), now, QuotaSourceCLI)
	if resTrueRoll.AutoResetTriggered || resTrueRoll.DetectedResetAt != "" || resTrueRoll.ResetReason != "" {
		t.Fatalf("true natural rollover must clear anchor without auto reset, got %+v", resTrueRoll)
	}
	rollSnaps, _ := store.ListQuotaSnapshots(cpTrueRoll)
	if len(rollSnaps) != 1 || rollSnaps[0].DetectedResetRemainingFraction != -1 {
		t.Fatalf("expected baseline=-1 after true natural rollover, got %+v", rollSnaps)
	}
}

func TestMigrateV9ToV10AndCalibratedPoolCapPersistence(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Format(time.RFC3339)
	legacyV9SQL := `
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	plan_name TEXT NOT NULL DEFAULT '',
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	code_enc TEXT NOT NULL DEFAULT '',
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE pool_settings (
	carpool_id INTEGER NOT NULL,
	pool TEXT NOT NULL,
	cap_5h_usd REAL NOT NULL DEFAULT 0,
	cap_7d_usd REAL NOT NULL DEFAULT 0,
	cap_30d_usd REAL NOT NULL DEFAULT 0,
	cap_5h_calibrated REAL NOT NULL DEFAULT 0,
	cap_7d_calibrated REAL NOT NULL DEFAULT 0,
	cycle_start_override TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	PRIMARY KEY(carpool_id, pool),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
INSERT INTO carpools(name, code_hash, code_hint, created_at, updated_at) VALUES('旧V9车队', '` + HashSecret("AGYS-V9V9-V9V9-V9V9") + `', 'AGYS-****-V9V9', '` + now + `', '` + now + `');
INSERT INTO pool_settings(carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd, cap_5h_calibrated, cap_7d_calibrated, cycle_start_override, updated_at)
VALUES(1, 'gemini', 600, 2400, 9600, 550, 2100, '', '` + now + `');
PRAGMA user_version = 9;
`

	// 1. Clean v9 -> v10 upgrade & idempotency.
	cleanPath := filepath.Join(dir, "legacy_v9_clean.db")
	rawClean, err := sql.Open("sqlite", cleanPath)
	if err != nil {
		t.Fatalf("open raw clean v9: %v", err)
	}
	if _, err := rawClean.Exec(legacyV9SQL); err != nil {
		_ = rawClean.Close()
		t.Fatalf("seed clean v9: %v", err)
	}
	_ = rawClean.Close()

	stClean, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("OpenServerStore clean v9->v10: %v", err)
	}
	var verClean int
	if err := stClean.db.QueryRow(`PRAGMA user_version`).Scan(&verClean); err != nil || verClean != 13 {
		t.Fatalf("expected user_version=13 after clean v9 upgrade, got %d err=%v", verClean, err)
	}
	cols := map[string]bool{}
	rows, err := stClean.db.Query(`PRAGMA table_info(pool_settings)`)
	if err != nil {
		t.Fatalf("table_info pool_settings: %v", err)
	}
	for rows.Next() {
		var cid, notNull, pk int
		var name, colType string
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = rows.Close()
			t.Fatalf("scan table_info: %v", err)
		}
		cols[name] = true
	}
	_ = rows.Close()
	for _, wantCol := range []string{"cap_5h_prev_calibrated", "cap_7d_prev_calibrated", "cap_5h_calibrated_cycle", "cap_7d_calibrated_cycle"} {
		if !cols[wantCol] {
			t.Fatalf("expected column %s after v9->v10 upgrade, got %+v", wantCol, cols)
		}
	}
	if err := stClean.migrateV9ToV10(); err != nil {
		t.Fatalf("idempotent migrateV9ToV10 failed: %v", err)
	}
	_ = stClean.Close()

	stReopen, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("reopen v10 db: %v", err)
	}
	list, err := stReopen.ListPoolSettings(1)
	if err != nil || len(list) != 1 || math.Abs(list[0].Cap7dCalibrated-2100) > 1e-6 || math.Abs(list[0].Cap5hCalibrated-550) > 1e-6 {
		t.Fatalf("expected legacy calibrated caps preserved after v9->v10 reopen, got %+v err=%v", list, err)
	}
	_ = stReopen.Close()

	// 2. Dirty v9 FK rollback keeps user_version=9 and zero v10 columns.
	dirtyPath := filepath.Join(dir, "legacy_v9_dirty.db")
	rawDirty, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("open raw dirty v9: %v", err)
	}
	if _, err := rawDirty.Exec(`PRAGMA foreign_keys = OFF; ` + legacyV9SQL + ` INSERT INTO pool_settings(carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd, cap_5h_calibrated, cap_7d_calibrated, cycle_start_override, updated_at) VALUES(999, 'claude_gpt', 25, 50, 200, 0, 0, '', '` + now + `');`); err != nil {
		_ = rawDirty.Close()
		t.Fatalf("seed dirty v9: %v", err)
	}
	_ = rawDirty.Close()

	if stDirty, err := OpenServerStore(dirtyPath); err == nil {
		_ = stDirty.Close()
		t.Fatalf("expected OpenServerStore to fail on dirty v9 FK violation")
	}
	checkDB, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("reopen dirty v9: %v", err)
	}
	defer checkDB.Close()
	var verDirty int
	if err := checkDB.QueryRow(`PRAGMA user_version`).Scan(&verDirty); err != nil || verDirty != 9 {
		t.Fatalf("expected dirty v9 to stay at user_version=9, got %d err=%v", verDirty, err)
	}
	dCols := map[string]bool{}
	drows, err := checkDB.Query(`PRAGMA table_info(pool_settings)`)
	if err != nil {
		t.Fatalf("table_info dirty pool_settings: %v", err)
	}
	for drows.Next() {
		var cid, notNull, pk int
		var name, colType string
		var dflt sql.NullString
		_ = drows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk)
		dCols[name] = true
	}
	_ = drows.Close()
	for _, forbiddenCol := range []string{"cap_5h_prev_calibrated", "cap_7d_prev_calibrated", "cap_5h_calibrated_cycle", "cap_7d_calibrated_cycle"} {
		if dCols[forbiddenCol] {
			t.Fatalf("column %s must NOT exist after dirty v9 rollback, got %+v", forbiddenCol, dCols)
		}
	}

	// 3. RecordCalibratedPoolCap lifecycle, UpsertPoolSetting preservation, ClearPoolCalibratedCap.
	st, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore memory: %v", err)
	}
	defer st.Close()
	cp, _, err := st.CreateCarpool("动态校准记忆车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}

	// Validation errors (including non-finite values and calOffUsed > 1.0).
	if err := st.RecordCalibratedPoolCap(cp.ID, "invalid", "7d", "c1", 1000, 0.10); !errors.Is(err, ErrInvalidPool) {
		t.Fatalf("expected ErrInvalidPool, got %v", err)
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "30d", "c1", 1000, 0.10); !errors.Is(err, ErrInvalidWindowKey) {
		t.Fatalf("expected ErrInvalidWindowKey, got %v", err)
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "   ", 1000, 0.10); err == nil {
		t.Fatalf("expected error for empty cycleKey")
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "c1", 0.5, 0.10); err == nil {
		t.Fatalf("expected error for liveCap < 1")
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "c1", 2_000_000, 0.10); err == nil {
		t.Fatalf("expected error for liveCap > 1M")
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "c1", math.NaN(), 0.10); err == nil {
		t.Fatalf("expected error for NaN liveCap")
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "c1", math.Inf(1), 0.10); err == nil {
		t.Fatalf("expected error for Inf liveCap")
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "c1", 1000, 0.049); err == nil {
		t.Fatalf("expected error for calOffUsed < 5%%")
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "c1", 1000, math.NaN()); err == nil {
		t.Fatalf("expected error for NaN calOffUsed")
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "c1", 1000, math.Inf(1)); err == nil {
		t.Fatalf("expected error for Inf calOffUsed")
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "c1", 1000, 1.01); err == nil {
		t.Fatalf("expected error for calOffUsed > 1.0")
	}

	findPoolSetting := func(rows []PoolSetting, pool string) PoolSetting {
		t.Helper()
		for _, r := range rows {
			if r.Pool == pool {
				return r
			}
		}
		t.Fatalf("pool %q not found in %+v", pool, rows)
		return PoolSetting{}
	}
	assertCalibratedZero := func(ps PoolSetting) {
		t.Helper()
		if ps.Cap5hCalibrated != 0 || ps.Cap7dCalibrated != 0 ||
			ps.Cap5hPrevCalibrated != 0 || ps.Cap7dPrevCalibrated != 0 ||
			ps.Cap5hCalibratedCycle != "" || ps.Cap7dCalibratedCycle != "" {
			t.Fatalf("expected pool %s calibrated fields untouched (all zero/empty), got %+v", ps.Pool, ps)
		}
	}

	// Cold start.
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "cycle-1", 2000, 0.10); err != nil {
		t.Fatalf("cold start RecordCalibratedPoolCap: %v", err)
	}
	psList, err := st.ListPoolSettings(cp.ID)
	if err != nil || len(psList) != 2 {
		t.Fatalf("expected 2 pool settings rows, got len=%d err=%v rows=%+v", len(psList), err, psList)
	}
	gemPS := findPoolSetting(psList, pricing.PoolGemini)
	if math.Abs(gemPS.Cap7dCalibrated-2000) > 1e-6 || gemPS.Cap7dPrevCalibrated != 0 || gemPS.Cap7dCalibratedCycle != "cycle-1" {
		t.Fatalf("unexpected cold start gemini pool setting: %+v", gemPS)
	}
	assertCalibratedZero(findPoolSetting(psList, pricing.PoolClaudeGPT))

	// Same-cycle update (different liveCap keeps prev unchanged).
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "cycle-1", 2200, 0.12); err != nil {
		t.Fatalf("same-cycle RecordCalibratedPoolCap: %v", err)
	}
	psList, err = st.ListPoolSettings(cp.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings: %v", err)
	}
	gemPS = findPoolSetting(psList, pricing.PoolGemini)
	if math.Abs(gemPS.Cap7dCalibrated-2200) > 1e-6 || gemPS.Cap7dPrevCalibrated != 0 || gemPS.Cap7dCalibratedCycle != "cycle-1" {
		t.Fatalf("expected same-cycle update without double counting, got %+v", gemPS)
	}
	assertCalibratedZero(findPoolSetting(psList, pricing.PoolClaudeGPT))

	// Exact identical same-cycle replay preserves updated_at (no redundant UPDATE).
	const oldTS = "2020-01-02T03:04:05Z"
	if _, err := st.db.Exec(`UPDATE pool_settings SET updated_at=? WHERE carpool_id=? AND pool=?`, oldTS, cp.ID, pricing.PoolGemini); err != nil {
		t.Fatalf("seed old updated_at: %v", err)
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "cycle-1", 2200, 0.12); err != nil {
		t.Fatalf("identical replay RecordCalibratedPoolCap: %v", err)
	}
	psList, err = st.ListPoolSettings(cp.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings after replay: %v", err)
	}
	gemPS = findPoolSetting(psList, pricing.PoolGemini)
	if gemPS.UpdatedAt != oldTS {
		t.Fatalf("expected identical same-cycle replay to preserve updated_at=%q, got %q", oldTS, gemPS.UpdatedAt)
	}

	// Cross-cycle EMA: 0.35*2200 + 0.65*2600 = 2460.
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "cycle-2", 2600, 0.10); err != nil {
		t.Fatalf("cross-cycle RecordCalibratedPoolCap: %v", err)
	}
	psList, err = st.ListPoolSettings(cp.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings: %v", err)
	}
	gemPS = findPoolSetting(psList, pricing.PoolGemini)
	if math.Abs(gemPS.Cap7dPrevCalibrated-2200) > 1e-6 || math.Abs(gemPS.Cap7dCalibrated-2460) > 1e-6 || gemPS.Cap7dCalibratedCycle != "cycle-2" {
		t.Fatalf("expected EMA 2460 with prev 2200, got %+v", gemPS)
	}

	// Same cycle repeated update keeps prev=2200 and recalculates 0.35*2200 + 0.65*2500 = 2395.
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "cycle-2", 2500, 0.11); err != nil {
		t.Fatalf("repeat cycle-2 RecordCalibratedPoolCap: %v", err)
	}
	psList, err = st.ListPoolSettings(cp.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings: %v", err)
	}
	gemPS = findPoolSetting(psList, pricing.PoolGemini)
	if math.Abs(gemPS.Cap7dPrevCalibrated-2200) > 1e-6 || math.Abs(gemPS.Cap7dCalibrated-2395) > 1e-6 {
		t.Fatalf("expected idempotent cycle-2 EMA 2395 with prev 2200, got %+v", gemPS)
	}

	// UpsertPoolSetting from admin with zeros preserves BOTH 5h and 7d calibrated, prev_calibrated, and cycle keys.
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "5h", "cycle-5h-1", 400, 0.10); err != nil {
		t.Fatalf("seed 5h cycle-1 cap: %v", err)
	}
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "5h", "cycle-5h-2", 500, 0.10); err != nil {
		t.Fatalf("seed 5h cycle-2 cap: %v", err)
	}
	want5hCal := 0.35*400 + 0.65*500
	saved, err := st.UpsertPoolSetting(cp.ID, PoolSetting{
		Pool:               pricing.PoolGemini,
		Cap5hUSD:           700,
		Cap7dUSD:           2800,
		Cap30dUSD:          11200,
		CycleStartOverride: "",
	})
	if err != nil {
		t.Fatalf("UpsertPoolSetting: %v", err)
	}
	if math.Abs(saved.Cap7dCalibrated-2395) > 1e-6 || math.Abs(saved.Cap7dPrevCalibrated-2200) > 1e-6 || saved.Cap7dCalibratedCycle != "cycle-2" ||
		math.Abs(saved.Cap5hCalibrated-want5hCal) > 1e-6 || math.Abs(saved.Cap5hPrevCalibrated-400) > 1e-6 || saved.Cap5hCalibratedCycle != "cycle-5h-2" ||
		math.Abs(saved.Cap7dUSD-2800) > 1e-6 {
		t.Fatalf("UpsertPoolSetting wiped calibrated fields: %+v", saved)
	}

	// Plan jump (>= 2.5x) at >= 15% resets prev=0 and sets cal=liveCap.
	if err := st.RecordCalibratedPoolCap(cp.ID, pricing.PoolGemini, "7d", "cycle-3", 7000, 0.15); err != nil {
		t.Fatalf("plan jump RecordCalibratedPoolCap: %v", err)
	}
	psList, err = st.ListPoolSettings(cp.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings: %v", err)
	}
	gemPS = findPoolSetting(psList, pricing.PoolGemini)
	if math.Abs(gemPS.Cap7dCalibrated-7000) > 1e-6 || gemPS.Cap7dPrevCalibrated != 0 || gemPS.Cap7dCalibratedCycle != "cycle-3" {
		t.Fatalf("expected plan jump reset to 7000 prev=0, got %+v", gemPS)
	}
	assertCalibratedZero(findPoolSetting(psList, pricing.PoolClaudeGPT))

	// ClearPoolCalibratedCap zeroes all 6 calibrated columns.
	cleared, err := st.ClearPoolCalibratedCap(cp.ID, pricing.PoolGemini)
	if err != nil {
		t.Fatalf("ClearPoolCalibratedCap: %v", err)
	}
	assertCalibratedZero(*cleared)
}

func TestMigrateV10ToV11And30dCycleReset(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	nowStr := now.Format(time.RFC3339)
	gemAnchor := now.Add(-2 * time.Hour).Format(time.RFC3339)
	fiveHAnchor := now.Add(-30 * time.Minute).Format(time.RFC3339)

	legacyV10SQL := `
CREATE TABLE carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	plan_name TEXT NOT NULL DEFAULT '',
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	code_enc TEXT NOT NULL DEFAULT '',
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE pool_settings (
	carpool_id INTEGER NOT NULL,
	pool TEXT NOT NULL,
	cap_5h_usd REAL NOT NULL DEFAULT 0,
	cap_7d_usd REAL NOT NULL DEFAULT 0,
	cap_30d_usd REAL NOT NULL DEFAULT 0,
	cap_5h_calibrated REAL NOT NULL DEFAULT 0,
	cap_7d_calibrated REAL NOT NULL DEFAULT 0,
	cap_5h_prev_calibrated REAL NOT NULL DEFAULT 0,
	cap_7d_prev_calibrated REAL NOT NULL DEFAULT 0,
	cap_5h_calibrated_cycle TEXT NOT NULL DEFAULT '',
	cap_7d_calibrated_cycle TEXT NOT NULL DEFAULT '',
	cycle_start_override TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	PRIMARY KEY(carpool_id, pool),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE TABLE carpool_quota_snapshots (
	carpool_id INTEGER NOT NULL,
	bucket_id TEXT NOT NULL,
	remaining_fraction REAL NOT NULL DEFAULT 1.0,
	prev_remaining_fraction REAL NOT NULL DEFAULT -1.0,
	prev_observed_at TEXT NOT NULL DEFAULT '',
	reset_time TEXT NOT NULL DEFAULT '',
	observed_at TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT 'cli',
	reported_by_member_id INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	detected_reset_at TEXT NOT NULL DEFAULT '',
	reset_reason TEXT NOT NULL DEFAULT '',
	detected_reset_remaining_fraction REAL NOT NULL DEFAULT -1,
	PRIMARY KEY(carpool_id, bucket_id),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
INSERT INTO carpools(name, code_hash, code_hint, created_at, updated_at) VALUES('旧V10车队', '` + HashSecret("AGYS-V10V-10V1-0V10") + `', 'AGYS-****-0V10', '` + nowStr + `', '` + nowStr + `');
INSERT INTO pool_settings(carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd, updated_at) VALUES(1, 'gemini', 600, 2400, 9600, '` + nowStr + `');
INSERT INTO pool_settings(carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd, updated_at) VALUES(1, 'claude_gpt', 25, 50, 200, '` + nowStr + `');
INSERT INTO carpool_quota_snapshots(carpool_id, bucket_id, remaining_fraction, observed_at, updated_at, detected_reset_at, reset_reason, detected_reset_remaining_fraction)
VALUES(1, 'gemini-weekly', 0.98, '` + nowStr + `', '` + nowStr + `', '` + gemAnchor + `', 'official_refill', 0.99);
INSERT INTO carpool_quota_snapshots(carpool_id, bucket_id, remaining_fraction, observed_at, updated_at, detected_reset_at, reset_reason, detected_reset_remaining_fraction)
VALUES(1, 'gemini-5h', 0.95, '` + nowStr + `', '` + nowStr + `', '` + fiveHAnchor + `', 'manual_reset', 0.95);
INSERT INTO carpool_quota_snapshots(carpool_id, bucket_id, remaining_fraction, observed_at, updated_at, detected_reset_at, reset_reason, detected_reset_remaining_fraction)
VALUES(1, '3p-5h', 0.95, '` + nowStr + `', '` + nowStr + `', '` + fiveHAnchor + `', 'official_refill', 0.99);
PRAGMA user_version = 10;
`

	// 1. Clean v10 -> v11 upgrade adds empty reset_30d_* columns and does NOT auto-backfill from gemini-weekly.
	cleanPath := filepath.Join(dir, "legacy_v10_clean.db")
	rawClean, err := sql.Open("sqlite", cleanPath)
	if err != nil {
		t.Fatalf("open raw clean v10: %v", err)
	}
	if _, err := rawClean.Exec(legacyV10SQL); err != nil {
		_ = rawClean.Close()
		t.Fatalf("seed clean v10: %v", err)
	}
	_ = rawClean.Close()

	stClean, err := OpenServerStore(cleanPath)
	if err != nil {
		t.Fatalf("OpenServerStore clean v10->v11: %v", err)
	}
	var verClean int
	if err := stClean.db.QueryRow(`PRAGMA user_version`).Scan(&verClean); err != nil || verClean != 13 {
		t.Fatalf("expected user_version=13 after clean v10 upgrade, got %d err=%v", verClean, err)
	}
	psList, err := stClean.ListPoolSettings(1)
	if err != nil || len(psList) != 2 {
		t.Fatalf("expected 2 pool_settings after v10->v11, got %+v err=%v", psList, err)
	}
	for _, ps := range psList {
		if ps.Reset30dAt != "" || ps.Reset30dReason != "" {
			t.Fatalf("v10->v11 must not auto-backfill reset_30d_* from weekly snapshots, got %+v", ps)
		}
	}
	if err := stClean.migrateV10ToV11(); err != nil {
		t.Fatalf("idempotent migrateV10ToV11 failed: %v", err)
	}
	_ = stClean.Close()

	// 2. Dirty v10 rollback keeps user_version=10 and no reset_30d_* columns.
	dirtyPath := filepath.Join(dir, "legacy_v10_dirty.db")
	rawDirty, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("open raw dirty v10: %v", err)
	}
	if _, err := rawDirty.Exec(`PRAGMA foreign_keys = OFF; ` + legacyV10SQL + ` INSERT INTO pool_settings(carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd, updated_at) VALUES(999, 'gemini', 600, 2400, 9600, '` + nowStr + `');`); err != nil {
		_ = rawDirty.Close()
		t.Fatalf("seed dirty v10: %v", err)
	}
	_ = rawDirty.Close()

	if stDirty, err := OpenServerStore(dirtyPath); err == nil {
		_ = stDirty.Close()
		t.Fatalf("expected OpenServerStore to fail on dirty v10 FK violation")
	}
	checkDB, err := sql.Open("sqlite", dirtyPath)
	if err != nil {
		t.Fatalf("reopen dirty v10: %v", err)
	}
	defer checkDB.Close()
	var verDirty int
	if err := checkDB.QueryRow(`PRAGMA user_version`).Scan(&verDirty); err != nil || verDirty != 10 {
		t.Fatalf("expected dirty v10 to stay at user_version=10, got %d err=%v", verDirty, err)
	}
	dCols := map[string]bool{}
	drows, err := checkDB.Query(`PRAGMA table_info(pool_settings)`)
	if err != nil {
		t.Fatalf("table_info dirty v10: %v", err)
	}
	for drows.Next() {
		var cid, notNull, pk int
		var name, colType string
		var dflt sql.NullString
		_ = drows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk)
		dCols[name] = true
	}
	_ = drows.Close()
	if dCols["reset_30d_at"] || dCols["reset_30d_reason"] {
		t.Fatalf("reset_30d_* columns must NOT exist after dirty v10 rollback, got %+v", dCols)
	}

	// 3. Weekly -> 5h cascade lifecycle & independent manual 30d reset.
	st, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore memory: %v", err)
	}
	defer st.Close()
	cp, _, err := st.CreateCarpool("7d级联5h与独立30d", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	getPS := func(pool string) PoolSetting {
		t.Helper()
		rows, lErr := st.ListPoolSettings(cp.ID)
		if lErr != nil {
			t.Fatalf("ListPoolSettings: %v", lErr)
		}
		for _, r := range rows {
			if r.Pool == pool {
				return r
			}
		}
		t.Fatalf("pool %s not found", pool)
		return PoolSetting{}
	}
	getSnap := func(bucket string) *QuotaSnapshot {
		t.Helper()
		rows, lErr := st.ListQuotaSnapshots(cp.ID)
		if lErr != nil {
			t.Fatalf("ListQuotaSnapshots: %v", lErr)
		}
		for i := range rows {
			if rows[i].BucketID == bucket {
				return &rows[i]
			}
		}
		return nil
	}

	reset := now.Add(5 * 24 * time.Hour)
	// Seed both gemini-weekly and gemini-5h snapshots.
	upsertQuotaForEdgeCase(t, st, cp.ID, "gemini-weekly", 0.30, reset, now.Add(-30*time.Minute), QuotaSourceCLI)
	upsertQuotaForEdgeCase(t, st, cp.ID, "gemini-5h", 0.90, now.Add(3*time.Hour), now.Add(-30*time.Minute), QuotaSourceCLI)

	// Weekly official_refill cascades to gemini-5h and leaves gemini 30d untouched.
	resGem := upsertQuotaForEdgeCase(t, st, cp.ID, "gemini-weekly", 0.99, reset, now.Add(-20*time.Minute), QuotaSourceCLI)
	if !resGem.AutoResetTriggered || resGem.DetectedResetAt == "" {
		t.Fatalf("expected gemini-weekly refill, got %+v", resGem)
	}
	if gemPS := getPS(pricing.PoolGemini); gemPS.Reset30dAt != "" || gemPS.Reset30dReason != "" {
		t.Fatalf("weekly refill must not touch 30d reset, got %+v", gemPS)
	}
	g5h := getSnap("gemini-5h")
	if g5h == nil || g5h.DetectedResetAt != resGem.DetectedResetAt || g5h.ResetReason != QuotaResetReasonOfficialRefill ||
		math.Abs(g5h.DetectedResetRemainingFraction-0.90) > 1e-9 || g5h.PrevRemainingFraction != -1.0 || g5h.PrevObservedAt != "" {
		t.Fatalf("expected gemini-5h cascaded from gemini-weekly refill, got %+v", g5h)
	}

	// Same-batch ingest order 1: weekly arrives before 5h (5h jump 0.90->0.98 < 15pt, within 2m) -> baseline lifts to 0.98.
	upsertQuotaForEdgeCase(t, st, cp.ID, "gemini-5h", 0.98, now.Add(3*time.Hour), now.Add(-19*time.Minute), QuotaSourceCLI)
	g5h = getSnap("gemini-5h")
	if g5h == nil || math.Abs(g5h.DetectedResetRemainingFraction-0.98) > 1e-9 || g5h.DetectedResetAt != resGem.DetectedResetAt {
		t.Fatalf("expected same-batch 5h snapshot after weekly cascade to lift baseline to 0.98, got %+v", g5h)
	}

	// Same-batch ingest order 2: 5h arrives before weekly -> cascade picks up 0.98 immediately.
	upsertQuotaForEdgeCase(t, st, cp.ID, "3p-5h", 0.90, now.Add(3*time.Hour), now.Add(-30*time.Minute), QuotaSourceCLI)
	upsertQuotaForEdgeCase(t, st, cp.ID, "3p-weekly", 0.30, reset, now.Add(-30*time.Minute), QuotaSourceCLI)
	upsertQuotaForEdgeCase(t, st, cp.ID, "3p-5h", 0.98, now.Add(3*time.Hour), now.Add(-20*time.Minute), QuotaSourceCLI)
	res3p := upsertQuotaForEdgeCase(t, st, cp.ID, "3p-weekly", 0.99, reset, now.Add(-20*time.Minute), QuotaSourceCLI)
	c5h := getSnap("3p-5h")
	if c5h == nil || c5h.DetectedResetAt != res3p.DetectedResetAt || math.Abs(c5h.DetectedResetRemainingFraction-0.98) > 1e-9 {
		t.Fatalf("expected 5h-before-weekly order to capture baseline 0.98, got %+v", c5h)
	}

	// ForceResetAnchor on weekly cascades to 5h and leaves 30d untouched.
	forceObs := now.Add(-15 * time.Minute).Format(time.RFC3339)
	resForce, err := st.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.97, ResetTime: reset.Format(time.RFC3339), ObservedAt: forceObs,
	}, QuotaSourceManual, 0, QuotaSnapshotUpsertOptions{ForceResetAnchor: true})
	if err != nil {
		t.Fatalf("ForceResetAnchor: %v", err)
	}
	if gemPS := getPS(pricing.PoolGemini); gemPS.Reset30dAt != "" {
		t.Fatalf("ForceResetAnchor on weekly must not touch 30d, got %+v", gemPS)
	}
	g5h = getSnap("gemini-5h")
	if g5h == nil || g5h.DetectedResetAt != resForce.DetectedResetAt || g5h.ResetReason != QuotaResetReasonManual {
		t.Fatalf("expected gemini-5h cascaded from ForceResetAnchor, got %+v", g5h)
	}

	// Weekly reset does NOT fabricate a 5h snapshot row if none exists.
	cpNo5h, _, err := st.CreateCarpool("无5h快照级联", 4)
	if err != nil {
		t.Fatalf("CreateCarpool no5h: %v", err)
	}
	upsertQuotaForEdgeCase(t, st, cpNo5h.ID, "gemini-weekly", 0.40, reset, now.Add(-20*time.Minute), QuotaSourceCLI)
	if _, err := st.SetQuotaSnapshotCycleResetContext(context.Background(), cpNo5h.ID, "gemini-weekly", now.Add(-10*time.Minute), QuotaResetReasonManual); err != nil {
		t.Fatalf("SetQuotaSnapshotCycleResetContext no5h: %v", err)
	}
	no5hSnaps, _ := st.ListQuotaSnapshots(cpNo5h.ID)
	if len(no5hSnaps) != 1 || no5hSnaps[0].BucketID != "gemini-weekly" {
		t.Fatalf("weekly reset must not fabricate 5h snapshot row, got %+v", no5hSnaps)
	}

	// SetQuotaSnapshotCycleResetContext("3p-weekly") and ClearQuotaSnapshotCycleResetContext("3p-weekly") sync & undo 3p-5h.
	t7d := now.Add(-10 * time.Minute)
	if _, err := st.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly", t7d, QuotaResetReasonManual); err != nil {
		t.Fatalf("SetQuotaSnapshotCycleResetContext 3p-weekly: %v", err)
	}
	if c5h = getSnap("3p-5h"); c5h == nil || c5h.DetectedResetAt != t7d.Format(time.RFC3339Nano) {
		t.Fatalf("expected 3p-5h synced to 3p-weekly reset, got %+v", c5h)
	}
	if _, err := st.ClearQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly"); err != nil {
		t.Fatalf("ClearQuotaSnapshotCycleResetContext 3p-weekly: %v", err)
	}
	if c5h = getSnap("3p-5h"); c5h == nil || c5h.DetectedResetAt != "" || c5h.ResetReason != "" {
		t.Fatalf("expected clearing 3p-weekly to clear matching 3p-5h anchor, got %+v", c5h)
	}

	// Newer independent 3p-5h reset is NOT clobbered when undoing older 3p-weekly anchor.
	if _, err := st.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly", t7d, QuotaResetReasonManual); err != nil {
		t.Fatalf("SetQuotaSnapshotCycleResetContext 3p-weekly again: %v", err)
	}
	t5h := now.Add(-5 * time.Minute)
	if _, err := st.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-5h", t5h, QuotaResetReasonManual); err != nil {
		t.Fatalf("SetQuotaSnapshotCycleResetContext 3p-5h: %v", err)
	}
	if _, err := st.ClearQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly"); err != nil {
		t.Fatalf("ClearQuotaSnapshotCycleResetContext after independent 5h: %v", err)
	}
	if c5h = getSnap("3p-5h"); c5h == nil || c5h.DetectedResetAt != t5h.Format(time.RFC3339Nano) {
		t.Fatalf("undoing older 7d anchor must not clobber newer independent 5h reset, got %+v", c5h)
	}

	// 5h reset does NOT touch 7d or 30d.
	if claPS := getPS(pricing.PoolClaudeGPT); claPS.Reset30dAt != "" {
		t.Fatalf("5h reset must not modify 30d reset, got %+v", claPS)
	}
	if w3p := getSnap("3p-weekly"); w3p == nil || w3p.DetectedResetAt != "" {
		t.Fatalf("5h reset must not modify 3p-weekly anchor, got %+v", w3p)
	}

	// Manual SetPool30dCycleResetContext survives UpsertPoolSetting and ClearPoolCalibratedCap, clears via ClearPool30dCycleResetContext.
	t30d := now.Add(-5 * time.Minute)
	if _, err := st.SetPool30dCycleResetContext(context.Background(), cp.ID, pricing.PoolClaudeGPT, t30d, QuotaResetReasonManual); err != nil {
		t.Fatalf("SetPool30dCycleResetContext: %v", err)
	}
	if _, err := st.UpsertPoolSetting(cp.ID, PoolSetting{Pool: pricing.PoolClaudeGPT, Cap5hUSD: 30, Cap7dUSD: 60, Cap30dUSD: 240}); err != nil {
		t.Fatalf("UpsertPoolSetting: %v", err)
	}
	if got := getPS(pricing.PoolClaudeGPT); got.Reset30dAt != t30d.Format(time.RFC3339Nano) {
		t.Fatalf("UpsertPoolSetting must preserve manual Reset30dAt, got %+v", got)
	}
	if _, err := st.ClearPoolCalibratedCap(cp.ID, pricing.PoolClaudeGPT); err != nil {
		t.Fatalf("ClearPoolCalibratedCap: %v", err)
	}
	if got := getPS(pricing.PoolClaudeGPT); got.Reset30dAt != t30d.Format(time.RFC3339Nano) {
		t.Fatalf("ClearPoolCalibratedCap must preserve manual Reset30dAt, got %+v", got)
	}
	cleared30d, err := st.ClearPool30dCycleResetContext(context.Background(), cp.ID, pricing.PoolClaudeGPT)
	if err != nil {
		t.Fatalf("ClearPool30dCycleResetContext: %v", err)
	}
	if cleared30d.Reset30dAt != "" || cleared30d.Reset30dReason != "" {
		t.Fatalf("expected ClearPool30dCycleResetContext to clear fields, got %+v", cleared30d)
	}
}

func TestWeeklyAutoResetConditional5hCascade(t *testing.T) {
	st, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer st.Close()

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(5 * 24 * time.Hour)
	reset5h := now.Add(3 * time.Hour)

	getSnap := func(cpID int64, bucket string) *QuotaSnapshot {
		t.Helper()
		rows, lErr := st.ListQuotaSnapshots(cpID)
		if lErr != nil {
			t.Fatalf("ListQuotaSnapshots: %v", lErr)
		}
		for i := range rows {
			if rows[i].BucketID == bucket {
				return &rows[i]
			}
		}
		return nil
	}

	// 1. Co-temporal low 5h (0.40) before weekly refill (0.30 -> 0.99) -> Cascade5hSkipped == true, 5h.DetectedResetAt == "".
	cp1, _, err := st.CreateCarpool("条件级联1", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp1: %v", err)
	}
	upsertQuotaForEdgeCase(t, st, cp1.ID, "gemini-weekly", 0.30, reset, now.Add(-30*time.Minute), QuotaSourceCLI)
	upsertQuotaForEdgeCase(t, st, cp1.ID, "gemini-5h", 0.40, reset5h, now.Add(-10*time.Minute), QuotaSourceCLI)
	resSkip := upsertQuotaForEdgeCase(t, st, cp1.ID, "gemini-weekly", 0.99, reset, now.Add(-10*time.Minute), QuotaSourceCLI)
	if !resSkip.AutoResetTriggered || !resSkip.Cascade5hSkipped {
		t.Fatalf("expected weekly auto-reset with Cascade5hSkipped=true, got %+v", resSkip)
	}
	if s5h := getSnap(cp1.ID, "gemini-5h"); s5h == nil || s5h.DetectedResetAt != "" || s5h.ResetReason != "" {
		t.Fatalf("co-temporal low 5h must not be cascaded, got %+v", s5h)
	}

	// 2. Reverse order: stale 5h (0.40 at T-30m), weekly refill at T (tentative cascade), then 5h at 0.38 at T+1m -> revert.
	cp2, _, err := st.CreateCarpool("条件级联2", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp2: %v", err)
	}
	tRefill := now.Add(-10 * time.Minute)
	upsertQuotaForEdgeCase(t, st, cp2.ID, "gemini-weekly", 0.30, reset, now.Add(-40*time.Minute), QuotaSourceCLI)
	upsertQuotaForEdgeCase(t, st, cp2.ID, "gemini-5h", 0.40, reset5h, now.Add(-40*time.Minute), QuotaSourceCLI)
	resTentative := upsertQuotaForEdgeCase(t, st, cp2.ID, "gemini-weekly", 0.99, reset, tRefill, QuotaSourceCLI)
	if !resTentative.AutoResetTriggered || resTentative.Cascade5hSkipped {
		t.Fatalf("expected tentative cascade on stale 5h, got %+v", resTentative)
	}
	if s5h := getSnap(cp2.ID, "gemini-5h"); s5h == nil || s5h.DetectedResetAt == "" {
		t.Fatalf("expected tentative anchor before reverse 5h arrives, got %+v", s5h)
	}
	upsertQuotaForEdgeCase(t, st, cp2.ID, "gemini-5h", 0.38, reset5h, tRefill.Add(time.Minute), QuotaSourceCLI)
	if s5h := getSnap(cp2.ID, "gemini-5h"); s5h == nil || s5h.DetectedResetAt != "" || s5h.ResetReason != "" || s5h.DetectedResetRemainingFraction != -1.0 {
		t.Fatalf("expected reverse co-temporal low 5h to revert tentative cascade, got %+v", s5h)
	}

	// 3. Force5hCascade: true with 5h at 0.91 -> cascades cleanly with baseline 0.91.
	cp3, _, err := st.CreateCarpool("条件级联3", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp3: %v", err)
	}
	upsertQuotaForEdgeCase(t, st, cp3.ID, "3p-weekly", 0.30, reset, now.Add(-30*time.Minute), QuotaSourceCLI)
	upsertQuotaForEdgeCase(t, st, cp3.ID, "3p-5h", 0.91, reset5h, now.Add(-10*time.Minute), QuotaSourceCLI)
	resForceCascade, err := st.UpsertQuotaSnapshotDetailedContext(context.Background(), cp3.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.99, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-10 * time.Minute).Format(time.RFC3339),
	}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{Force5hCascade: true})
	if err != nil {
		t.Fatalf("Force5hCascade upsert: %v", err)
	}
	if !resForceCascade.AutoResetTriggered || resForceCascade.Cascade5hSkipped {
		t.Fatalf("expected Force5hCascade to cascade, got %+v", resForceCascade)
	}
	if s5h := getSnap(cp3.ID, "3p-5h"); s5h == nil || s5h.DetectedResetAt != resForceCascade.DetectedResetAt || math.Abs(s5h.DetectedResetRemainingFraction-0.91) > 1e-9 {
		t.Fatalf("expected Force5hCascade to anchor 3p-5h at baseline 0.91, got %+v", s5h)
	}

	// 4. Manual ForceResetAnchor: true with co-temporal low 5h (0.40) -> still cascades unconditionally.
	cp4, _, err := st.CreateCarpool("条件级联4", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp4: %v", err)
	}
	upsertQuotaForEdgeCase(t, st, cp4.ID, "3p-weekly", 0.30, reset, now.Add(-30*time.Minute), QuotaSourceCLI)
	upsertQuotaForEdgeCase(t, st, cp4.ID, "3p-5h", 0.40, reset5h, now.Add(-10*time.Minute), QuotaSourceCLI)
	resManual, err := st.UpsertQuotaSnapshotDetailedContext(context.Background(), cp4.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.98, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-10 * time.Minute).Format(time.RFC3339),
	}, QuotaSourceManual, 0, QuotaSnapshotUpsertOptions{ForceResetAnchor: true})
	if err != nil {
		t.Fatalf("ForceResetAnchor upsert: %v", err)
	}
	if resManual.Cascade5hSkipped {
		t.Fatalf("manual ForceResetAnchor must not skip 5h cascade, got %+v", resManual)
	}
	if s5h := getSnap(cp4.ID, "3p-5h"); s5h == nil || s5h.DetectedResetAt != resManual.DetectedResetAt || s5h.ResetReason != QuotaResetReasonManual {
		t.Fatalf("manual ForceResetAnchor must cascade low co-temporal 5h, got %+v", s5h)
	}
}

func TestMemberShareAndOverrideNaNInfGuards(t *testing.T) {
	st, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer st.Close()

	cp, _, err := st.CreateCarpool("NaN护栏", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}

	m, _, err := st.CreateMember(cp.ID, "nan@example.com", "NaNUser", "", "", RoleMember, 1, math.NaN(), math.Inf(1))
	if err != nil {
		t.Fatalf("CreateMember NaN/Inf: %v", err)
	}
	if m.ShareGeminiPct != -1 || m.Share3PPct != -1 {
		t.Fatalf("expected CreateMember NaN/Inf to normalize to -1, got G=%v C=%v", m.ShareGeminiPct, m.Share3PPct)
	}

	mUpd, err := st.UpdateMember(cp.ID, m.ID, MemberUpdateInput{
		Name:           m.Name,
		Role:           m.Role,
		ShareWeight:    1,
		ShareGeminiPct: math.Inf(-1),
		Share3PPct:     math.NaN(),
		Enabled:        true,
	})
	if err != nil {
		t.Fatalf("UpdateMember NaN/Inf: %v", err)
	}
	if mUpd.ShareGeminiPct != -1 || mUpd.Share3PPct != -1 {
		t.Fatalf("expected UpdateMember NaN/Inf to normalize to -1, got G=%v C=%v", mUpd.ShareGeminiPct, mUpd.Share3PPct)
	}

	if err := st.SetMemberQuotaOverrides(cp.ID, m.ID, []MemberQuotaOverride{
		{Pool: pricing.PoolGemini, WindowKey: "5h", QuotaPct: 40},
		{Pool: pricing.PoolGemini, WindowKey: "7d", QuotaPct: 25},
		{Pool: pricing.PoolClaudeGPT, WindowKey: "30d", QuotaPct: 10},
	}); err != nil {
		t.Fatalf("SetMemberQuotaOverrides seed: %v", err)
	}
	if err := st.SetMemberQuotaOverrides(cp.ID, m.ID, []MemberQuotaOverride{
		{Pool: pricing.PoolGemini, WindowKey: "5h", QuotaPct: math.NaN()},
		{Pool: pricing.PoolGemini, WindowKey: "7d", QuotaPct: math.Inf(1)},
		{Pool: pricing.PoolClaudeGPT, WindowKey: "30d", QuotaPct: math.Inf(-1)},
	}); err != nil {
		t.Fatalf("SetMemberQuotaOverrides NaN/Inf delete: %v", err)
	}
	ovs, err := st.ListMemberQuotaOverrides(cp.ID, m.ID)
	if err != nil {
		t.Fatalf("ListMemberQuotaOverrides: %v", err)
	}
	if len(ovs) != 0 {
		t.Fatalf("expected NaN/Inf overrides to be deleted, got %+v", ovs)
	}
}

func TestNormalizeClientTypeCindy(t *testing.T) {
	if got := NormalizeClientType("cindy"); got != ClientTypeCindy {
		t.Fatalf("NormalizeClientType(cindy) = %q, want %q", got, ClientTypeCindy)
	}
	if got := NormalizeClientType("cindy-plugin/0.1.30"); got != ClientTypeCindy {
		t.Fatalf("NormalizeClientType(cindy-plugin/0.1.30) = %q, want %q", got, ClientTypeCindy)
	}

	store, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp := boot.DefaultCarpool
	code := boot.DefaultCarpoolCode

	goJoin, err := store.JoinCarpoolByCodeWithProof(code, "member@gmail.com", "Member", ClientTypeGo, "dev-shared-01", "go", "darwin/arm64", "0.1.30", "", "")
	if err != nil {
		t.Fatalf("join go: %v", err)
	}
	cindyJoin, err := store.JoinCarpoolByCodeWithProof(code, "member@gmail.com", "Member", ClientTypeCindy, "dev-shared-01", "cindy", "darwin/arm64", "0.1.30", goJoin.DeviceToken, "")
	if err != nil {
		t.Fatalf("join cindy: %v", err)
	}
	if cindyJoin.TokenID == goJoin.TokenID {
		t.Fatalf("expected cindy join to allocate a distinct token slot from go")
	}

	devices, err := store.ListMemberDevices(cp.ID, goJoin.Member.ID)
	if err != nil {
		t.Fatalf("ListMemberDevices: %v", err)
	}
	seen := map[string]bool{}
	for _, d := range devices {
		seen[d.ClientType] = true
	}
	if !seen[ClientTypeGo] || !seen[ClientTypeCindy] {
		t.Fatalf("expected both go and cindy client_type devices, got %+v", devices)
	}
}

func TestRecordCalibratedPoolCapFloorAndDirtyBaselineSelfHeal(t *testing.T) {
	st, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer st.Close()

	cp, _, err := st.CreateCarpool("下限护栏与脏基线自愈", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}

	// Default reference caps:
	//   gemini:     5h=$600 (floor $10),   7d=$2400 (floor $30)
	//   claude_gpt: 5h=$25  (floor $6.25), 7d=$50   (floor $12.50)
	rejectCases := []struct {
		pool string
		wk   string
		cap  float64
	}{
		{pricing.PoolGemini, "7d", 29.99},
		{pricing.PoolGemini, "5h", 9.99},
		{pricing.PoolClaudeGPT, "7d", 12.49},
		{pricing.PoolClaudeGPT, "5h", 6.24},
	}
	for _, tc := range rejectCases {
		if err := st.RecordCalibratedPoolCap(cp.ID, tc.pool, tc.wk, "rej-cycle", tc.cap, 0.20); err == nil {
			t.Fatalf("expected %s %s liveCap=%.2f below floor to be rejected", tc.pool, tc.wk, tc.cap)
		}
	}

	acceptCases := []struct {
		pool string
		wk   string
		ck   string
		cap  float64
	}{
		{pricing.PoolGemini, "7d", "acc-g7-floor", 30.0},
		{pricing.PoolGemini, "7d", "acc-g7-pro", 40.0},
		{pricing.PoolGemini, "5h", "acc-g5-floor", 10.0},
		{pricing.PoolClaudeGPT, "7d", "acc-c7-floor", 12.50},
		{pricing.PoolClaudeGPT, "5h", "acc-c5-floor", 6.25},
	}
	for _, tc := range acceptCases {
		if err := st.RecordCalibratedPoolCap(cp.ID, tc.pool, tc.wk, tc.ck, tc.cap, 0.20); err != nil {
			t.Fatalf("expected %s %s liveCap=%.2f to be accepted, got %v", tc.pool, tc.wk, tc.cap, err)
		}
	}

	// Custom smaller refCap ($20 -> 25% = $5 floor).
	cpSmall, _, err := st.CreateCarpool("自定义小参考池", 4)
	if err != nil {
		t.Fatalf("CreateCarpool small: %v", err)
	}
	if _, err := st.UpsertPoolSetting(cpSmall.ID, PoolSetting{
		Pool: pricing.PoolClaudeGPT, Cap5hUSD: 10, Cap7dUSD: 20, Cap30dUSD: 80,
	}); err != nil {
		t.Fatalf("UpsertPoolSetting small: %v", err)
	}
	if err := st.RecordCalibratedPoolCap(cpSmall.ID, pricing.PoolClaudeGPT, "7d", "small-rej", 4.99, 0.20); err == nil {
		t.Fatalf("expected custom refCap $20 floor ($5) to reject $4.99")
	}
	if err := st.RecordCalibratedPoolCap(cpSmall.ID, pricing.PoolClaudeGPT, "7d", "small-acc", 5.0, 0.20); err != nil {
		t.Fatalf("expected custom refCap $20 floor ($5) to accept $5.00, got %v", err)
	}

	// Legacy dirty baseline self-heal: inject 5.97 directly via SQL, then new cycle records 40.30 at 10% sample.
	cpHeal, _, err := st.CreateCarpool("脏基线自愈", 4)
	if err != nil {
		t.Fatalf("CreateCarpool heal: %v", err)
	}
	if _, err := st.db.Exec(`
		UPDATE pool_settings
		SET cap_7d_calibrated = 5.97, cap_7d_prev_calibrated = 0, cap_7d_calibrated_cycle = 'dirty-old-cycle'
		WHERE carpool_id = ? AND pool = ?
	`, cpHeal.ID, pricing.PoolClaudeGPT); err != nil {
		t.Fatalf("inject dirty baseline: %v", err)
	}
	if err := st.RecordCalibratedPoolCap(cpHeal.ID, pricing.PoolClaudeGPT, "7d", "clean-new-cycle", 40.30, 0.10); err != nil {
		t.Fatalf("RecordCalibratedPoolCap clean: %v", err)
	}
	rows, err := st.ListPoolSettings(cpHeal.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings heal: %v", err)
	}
	var got PoolSetting
	for _, r := range rows {
		if r.Pool == pricing.PoolClaudeGPT {
			got = r
			break
		}
	}
	if math.Abs(got.Cap7dCalibrated-40.30) > 1e-6 || got.Cap7dPrevCalibrated != 0 || got.Cap7dCalibratedCycle != "clean-new-cycle" {
		t.Fatalf("expected dirty baseline 5.97 discarded and clean 40.30 stored with prev=0, got %+v", got)
	}
}

func TestBlankResetAfterDeadlineOfficialRolloverAnchorAllSources(t *testing.T) {
	st, err := OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer st.Close()

	now := time.Now().UTC().Truncate(time.Second)
	oldReset := now.Add(-20 * time.Minute)
	oldObs := now.Add(-2 * time.Hour)
	newObs := now.Add(-5 * time.Minute)

	sources := []struct {
		src             string
		wantNaturalRoll bool
	}{
		{QuotaSourceCLI, true},
		{QuotaSourceManual, false},
		{QuotaSourceTG, false},
	}

	for _, tc := range sources {
		t.Run(tc.src, func(t *testing.T) {
			cp, _, err := st.CreateCarpool("自然轮转-"+tc.src, 4)
			if err != nil {
				t.Fatalf("CreateCarpool: %v", err)
			}
			// Seed 7d & 5h snapshots from old cycle.
			if _, err := st.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
				BucketID: "gemini-weekly", RemainingFraction: 0.30, ResetTime: oldReset.Format(time.RFC3339), ObservedAt: oldObs.Format(time.RFC3339),
			}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{NowUTC: now}); err != nil {
				t.Fatalf("seed weekly: %v", err)
			}
			if _, err := st.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
				BucketID: "gemini-5h", RemainingFraction: 0.45, ResetTime: now.Add(2 * time.Hour).Format(time.RFC3339), ObservedAt: oldObs.Format(time.RFC3339),
			}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{NowUTC: now}); err != nil {
				t.Fatalf("seed 5h: %v", err)
			}

			// Submit blank reset_time 100% snapshot after oldReset passed.
			res, err := st.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
				BucketID: "gemini-weekly", RemainingFraction: 1.0, ObservedAt: newObs.Format(time.RFC3339),
			}, tc.src, 0, QuotaSnapshotUpsertOptions{NowUTC: now})
			if err != nil {
				t.Fatalf("blank rollover upsert: %v", err)
			}
			if res.AutoResetTriggered {
				t.Fatalf("blank rollover must not set AutoResetTriggered, got %+v", res)
			}
			if res.NaturalRollover != tc.wantNaturalRoll {
				t.Fatalf("source %s: NaturalRollover=%v, want %v", tc.src, res.NaturalRollover, tc.wantNaturalRoll)
			}
			if res.DetectedResetAt != oldReset.Format(time.RFC3339Nano) || res.ResetReason != QuotaResetReasonOfficialRollover {
				t.Fatalf("expected official_rollover anchor at oldReset=%s, got %+v", oldReset.Format(time.RFC3339Nano), res)
			}

			snaps, err := st.ListQuotaSnapshots(cp.ID)
			if err != nil {
				t.Fatalf("ListQuotaSnapshots: %v", err)
			}
			for _, sn := range snaps {
				if sn.BucketID == "gemini-weekly" {
					if sn.ResetReason != QuotaResetReasonOfficialRollover || math.Abs(sn.DetectedResetRemainingFraction-1.0) > 1e-9 {
						t.Fatalf("unexpected weekly snapshot: %+v", sn)
					}
				}
				if sn.BucketID == "gemini-5h" && (sn.DetectedResetAt != "" || sn.ResetReason != "") {
					t.Fatalf("official_rollover must not cascade to 5h: %+v", sn)
				}
			}

			psRows, err := st.ListPoolSettings(cp.ID)
			if err != nil {
				t.Fatalf("ListPoolSettings: %v", err)
			}
			for _, ps := range psRows {
				if ps.Pool == pricing.PoolGemini && (ps.Reset30dAt != "" || ps.Reset30dReason != "") {
					t.Fatalf("official_rollover must not touch 30d: %+v", ps)
				}
			}

			// Next snapshot carrying a real new cycle reset_time clears official_rollover anchor.
			nextObs := now.Add(-1 * time.Minute)
			nextReset := oldReset.Add(7 * 24 * time.Hour)
			resNext, err := st.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
				BucketID: "gemini-weekly", RemainingFraction: 0.98, ResetTime: nextReset.Format(time.RFC3339), ObservedAt: nextObs.Format(time.RFC3339),
			}, QuotaSourceCLI, 0, QuotaSnapshotUpsertOptions{NowUTC: now})
			if err != nil {
				t.Fatalf("next cycle snapshot: %v", err)
			}
			if resNext.DetectedResetAt != "" || resNext.ResetReason != "" {
				t.Fatalf("expected new cycle reset_time to clear official_rollover anchor, got %+v", resNext)
			}
		})
	}
}
