package storage

import (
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
