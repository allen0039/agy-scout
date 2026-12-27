package guard

import (
	"context"
	"errors"
	"math"
	"testing"
	"time"

	"github.com/allen0039/agy-scout/internal/pricing"
	"github.com/allen0039/agy-scout/internal/scanner"
	"github.com/allen0039/agy-scout/internal/storage"
)

type captureDispatcher struct {
	alerts []PendingAlert
}

func (c *captureDispatcher) SendAlert(a PendingAlert) (bool, bool, error) {
	c.alerts = append(c.alerts, a)
	return true, false, nil
}

func TestCalibrationAndRuleZeroDivisionSafety(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("测试车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "alice@gmail.com", "Alice", "", "999", storage.RoleAdmin, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}

	// Set member quota override to 0% to verify zero-division safety in rule evaluation
	if err := store.SetMemberQuotaOverrides(cp.ID, m.ID, []storage.MemberQuotaOverride{
		{Pool: pricing.PoolClaudeGPT, WindowKey: "7d", QuotaPct: 0},
	}); err != nil {
		t.Fatalf("SetMemberQuotaOverrides: %v", err)
	}

	now := time.Now().UTC()
	// Insert 1M output tokens of claude-opus-5-5 ($20)
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{
			SessionHash:  "abcd1234abcd1234",
			StepIndex:    1,
			CreatedAt:    now.Add(-5 * time.Minute).Format(time.RFC3339),
			Model:        "claude-opus-5-5",
			OutputTokens: 1_000_000,
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}

	// Official snapshot: 20% used => effective cap should calibrate to $20 / 0.2 = $100
	if err := store.UpsertQuotaSnapshot(cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "3p-weekly",
		RemainingFraction: 0.80,
		ResetTime:         now.Add(5 * 24 * time.Hour).Format(time.RFC3339),
		ObservedAt:        now.Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshot: %v", err)
	}

	disp := &captureDispatcher{}
	eng := New(store, DefaultLocation(), disp)
	eng.SetNowFunc(func() time.Time { return now })

	rep, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}

	var claudeSummary PoolSummary
	for _, ps := range rep.Pools {
		if ps.Pool == pricing.PoolClaudeGPT {
			claudeSummary = ps
		}
	}
	if claudeSummary.CapSource != "calibrated" || math.Abs(claudeSummary.EffectiveCapUSD-100.0) > 0.01 {
		t.Fatalf("expected calibrated cap $100, got %+v", claudeSummary)
	}

	if len(rep.Members) != 1 {
		t.Fatalf("expected 1 member eval")
	}
	for _, rs := range rep.Members[0].RuleStatuses {
		if math.IsNaN(rs.UsedPct) || math.IsInf(rs.UsedPct, 0) {
			t.Fatalf("rule %s produced NaN/Inf used_pct", rs.Name)
		}
	}
}

func TestSubCentRankingNilDispatcherAndRetire(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("排序测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m1, _, err := store.CreateMember(cp.ID, "low@gmail.com", "Low", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m1: %v", err)
	}
	m2, _, err := store.CreateMember(cp.ID, "high@gmail.com", "High", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m2: %v", err)
	}

	now := time.Now().UTC()
	// m1: $0.001, m2: $0.002 (both round to $0.00 at cent precision, raw sort must put m2 first)
	if _, err := store.InsertUsageEvents(cp.ID, m1.ID, []scanner.UsageRecord{
		{
			SessionHash:  "sub1000000000001",
			StepIndex:    1,
			CreatedAt:    now.Add(-2 * time.Minute).Format(time.RFC3339),
			Model:        "claude-opus-5-5",
			OutputTokens: 50,
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents m1: %v", err)
	}
	if _, err := store.InsertUsageEvents(cp.ID, m2.ID, []scanner.UsageRecord{
		{
			SessionHash:  "sub2000000000001",
			StepIndex:    1,
			CreatedAt:    now.Add(-2 * time.Minute).Format(time.RFC3339),
			Model:        "claude-opus-5-5",
			OutputTokens: 100,
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents m2: %v", err)
	}

	// Seed a low-watermark snapshot so CheckAndAlert has an eligible alert to send
	if err := store.UpsertQuotaSnapshot(cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "3p-weekly",
		RemainingFraction: 0.05,
		ResetTime:         now.Add(4 * 24 * time.Hour).Format(time.RFC3339),
		ObservedAt:        now.Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m2.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshot: %v", err)
	}

	// nil dispatcher must NOT claim alert cooldown rows
	engNil := New(store, DefaultLocation(), nil)
	engNil.SetNowFunc(func() time.Time { return now })
	rep, err := engNil.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}
	if len(rep.Members) != 2 || rep.Members[0].Member.ID != m2.ID || rep.Members[1].Member.ID != m1.ID {
		t.Fatalf("expected unrounded ranking m2 before m1, got %+v", rep.Members)
	}
	if _, err := engNil.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("CheckAndAlert with nil dispatcher: %v", err)
	}
	events, err := store.ListAlertEvents(cp.ID, 10)
	if err != nil {
		t.Fatalf("ListAlertEvents: %v", err)
	}
	if len(events) != 0 {
		t.Fatalf("expected 0 alert claims when dispatcher is nil, got %d", len(events))
	}

	// RetireCarpool prevents subsequent async/sync evaluation and drains without deadlock while activeCount > 0
	engNil.RetireCarpool(cp.ID)
	engNil.TriggerAsyncCheck(cp.ID)
	if !engNil.isRetired(cp.ID) {
		t.Fatalf("expected carpool %d to remain marked retired", cp.ID)
	}

	// Regression (deterministic): real async goroutine hitting retired branch while sync holder keeps activeCount > 0 must NOT prematurely close drainedCh or delete state
	cp2, _, err := store.CreateCarpool("排空测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp2: %v", err)
	}
	eng2 := New(store, DefaultLocation(), nil)
	startedCh := make(chan struct{})
	releaseStartCh := make(chan struct{})
	exitedCh := make(chan struct{})
	eng2.asyncOnStart = func(id int64) {
		if id == cp2.ID {
			close(startedCh)
			<-releaseStartCh
		}
	}
	eng2.asyncOnExit = func(id int64) {
		if id == cp2.ID {
			close(exitedCh)
		}
	}

	if _, ok := eng2.acquireActiveCarpool(cp2.ID); !ok {
		t.Fatalf("acquireActiveCarpool cp2 failed")
	}
	eng2.TriggerAsyncCheck(cp2.ID)
	<-startedCh

	retiredDone := make(chan struct{})
	go func() {
		eng2.RetireCarpool(cp2.ID)
		close(retiredDone)
	}()

	// Wait until RetireCarpool marks st2.retired and allocates drainedCh
	deadline := time.Now().Add(2 * time.Second)
	var st2 *carpoolDispatchState
	for {
		eng2.locksMu.Lock()
		st2 = eng2.asyncState[cp2.ID]
		ready := st2 != nil && st2.retired && st2.drainedCh != nil
		eng2.locksMu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("RetireCarpool did not mark carpool %d retired in time", cp2.ID)
		}
		time.Sleep(time.Millisecond)
	}

	// Unblock real async goroutine so IT executes the retired cleanup branch while sync activeCount == 1
	close(releaseStartCh)
	select {
	case <-exitedCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("real async goroutine did not exit retired branch in time")
	}

	eng2.locksMu.Lock()
	stillPresent := eng2.asyncState[cp2.ID] == st2 && st2.drainedCh != nil && st2.activeCount == 1
	eng2.locksMu.Unlock()
	if !stillPresent {
		t.Fatalf("state or drainedCh removed prematurely while activeCount == 1")
	}

	// Releasing final sync reference must complete RetireCarpool and clean up state
	eng2.releaseActiveCarpool(cp2.ID)
	select {
	case <-retiredDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("RetireCarpool deadlocked waiting for activeCount drain")
	}
	eng2.locksMu.Lock()
	_, leftover := eng2.asyncState[cp2.ID]
	eng2.locksMu.Unlock()
	if leftover {
		t.Fatalf("expected asyncState for retired carpool %d to be deleted after drain", cp2.ID)
	}

	// Verify EvaluateCarpoolContext exits promptly on canceled context
	cctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := eng2.EvaluateCarpoolContext(cctx, cp.ID, "7d"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from EvaluateCarpoolContext, got %v", err)
	}
}

func TestMemberTelemetryHeartbeatAndPoolBreakdown(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("遥测车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	mOnline, _, err := store.CreateMember(cp.ID, "online@gmail.com", "Online", "", "", storage.RoleAdmin, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember mOnline: %v", err)
	}
	mRecent, _, err := store.CreateMember(cp.ID, "recent@gmail.com", "Recent", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember mRecent: %v", err)
	}
	mWarn, _, err := store.CreateMember(cp.ID, "warn@gmail.com", "Warn", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember mWarn: %v", err)
	}
	mNever, _, err := store.CreateMember(cp.ID, "never@gmail.com", "Never", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember mNever: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	if err := store.UpdateMemberHeartbeat(cp.ID, mOnline.ID, 0, "0.6.2", "darwin/arm64", "on***@gmail.com", "matched", 2, true, now.Add(-2*time.Minute)); err != nil {
		t.Fatalf("UpdateMemberHeartbeat mOnline: %v", err)
	}
	if err := store.UpdateMemberHeartbeat(cp.ID, mRecent.ID, 0, "0.6.2", "linux/amd64", "re***@gmail.com", "matched", 0, false, now.Add(-30*time.Minute)); err != nil {
		t.Fatalf("UpdateMemberHeartbeat mRecent: %v", err)
	}
	if err := store.UpdateMemberHeartbeat(cp.ID, mWarn.ID, 0, "0.6.2", "windows/amd64", "wa***@gmail.com", "matched", 0, false, now.Add(-2*time.Hour)); err != nil {
		t.Fatalf("UpdateMemberHeartbeat mWarn: %v", err)
	}

	if _, err := store.InsertUsageEvents(cp.ID, mOnline.ID, []scanner.UsageRecord{
		{
			SessionHash:     "tele000000000001",
			StepIndex:       1,
			CreatedAt:       now.Add(-10 * time.Minute).Format(time.RFC3339),
			Model:           "gemini-4-neon-high",
			InputTokens:     1000,
			CacheReadTokens: 3000,
			OutputTokens:    500,
		},
		{
			SessionHash:     "tele000000000002",
			StepIndex:       1,
			CreatedAt:       now.Add(-8 * time.Minute).Format(time.RFC3339),
			Model:           "claude-opus-5-5",
			InputTokens:     2000,
			CacheReadTokens: 2000,
			OutputTokens:    1000,
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents mOnline: %v", err)
	}

	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })
	rep, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}

	byID := make(map[int64]MemberEvaluation, len(rep.Members))
	for _, me := range rep.Members {
		byID[me.Member.ID] = me
	}

	onlineEval := byID[mOnline.ID]
	if onlineEval.HeartbeatStatus != "online" || !onlineEval.Online {
		t.Fatalf("expected mOnline online, got status=%q online=%v", onlineEval.HeartbeatStatus, onlineEval.Online)
	}
	if byID[mRecent.ID].HeartbeatStatus != "recent" || byID[mRecent.ID].Online {
		t.Fatalf("expected mRecent recent/offline, got status=%q online=%v", byID[mRecent.ID].HeartbeatStatus, byID[mRecent.ID].Online)
	}
	if byID[mWarn.ID].HeartbeatStatus != "offline_warn" {
		t.Fatalf("expected mWarn offline_warn, got %q", byID[mWarn.ID].HeartbeatStatus)
	}
	if byID[mNever.ID].HeartbeatStatus != "never" {
		t.Fatalf("expected mNever never, got %q", byID[mNever.ID].HeartbeatStatus)
	}

	if onlineEval.InputTokens != 3000 || onlineEval.CacheReadTokens != 5000 || onlineEval.OutputTokens != 1500 || onlineEval.EventCount != 2 {
		t.Fatalf("unexpected telemetry totals: %+v", onlineEval)
	}
	if math.Abs(onlineEval.CacheHitRate-62.5) > 0.01 {
		t.Fatalf("expected cache hit rate 62.5, got %v", onlineEval.CacheHitRate)
	}
	if math.Abs(onlineEval.ShareBenchmarkPct-25.0) > 0.01 {
		t.Fatalf("expected share_benchmark_pct 25, got %v", onlineEval.ShareBenchmarkPct)
	}
	if math.Abs(onlineEval.TeamSharePct-100.0) > 0.01 {
		t.Fatalf("expected team_share_pct 100, got %v", onlineEval.TeamSharePct)
	}
	gemTele := onlineEval.PoolTelemetry[pricing.PoolGemini]
	if gemTele.EventCount != 1 || gemTele.InputTokens != 1000 || gemTele.CacheReadTokens != 3000 || math.Abs(gemTele.CacheHitRate-75.0) > 0.01 {
		t.Fatalf("unexpected gemini pool telemetry: %+v", gemTele)
	}
	claTele := onlineEval.PoolTelemetry[pricing.PoolClaudeGPT]
	if claTele.EventCount != 1 || claTele.InputTokens != 2000 || claTele.CacheReadTokens != 2000 || math.Abs(claTele.CacheHitRate-50.0) > 0.01 {
		t.Fatalf("unexpected claude_gpt pool telemetry: %+v", claTele)
	}
	if len(onlineEval.TopModels) != 2 {
		t.Fatalf("expected 2 top models, got %d", len(onlineEval.TopModels))
	}
	for _, md := range onlineEval.TopModels {
		if md.Pool != pricing.PoolGemini && md.Pool != pricing.PoolClaudeGPT {
			t.Fatalf("unexpected model pool: %+v", md)
		}
		if md.EventCount != 1 {
			t.Fatalf("expected event_count=1 for %+v", md)
		}
	}
}

func TestFormatResetCountdown(t *testing.T) {
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name string
		iso  string
		want string
	}{
		{"empty", "   ", "未知"},
		{"invalid", "not-a-date", "not-a-date"},
		{"past", now.Add(-time.Second).Format(time.RFC3339), "即将重置"},
		{"zero", now.Format(time.RFC3339), "即将重置"},
		{"30s", now.Add(30 * time.Second).Format(time.RFC3339), "不足1分钟后"},
		{"41m", now.Add(41 * time.Minute).Format(time.RFC3339), "41分钟后"},
		{"exact 2h", now.Add(2 * time.Hour).Format(time.RFC3339), "2小时后"},
		{"1h 41m", now.Add(time.Hour + 41*time.Minute).Format(time.RFC3339), "1小时 41分钟后"},
		{"exact 3d", now.Add(72 * time.Hour).Format(time.RFC3339), "3天后"},
		{"3d 15h", now.Add((72 + 15) * time.Hour).Format(time.RFC3339), "3天 15小时后"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := formatResetCountdown(tc.iso, now); got != tc.want {
				t.Fatalf("formatResetCountdown(%q) = %q, want %q", tc.iso, got, tc.want)
			}
		})
	}
}
