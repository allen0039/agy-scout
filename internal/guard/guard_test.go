package guard

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"sync"
	"testing"
	"time"

	_ "modernc.org/sqlite"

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

func TestTodayDailyQuotaOneSeventhOfWeekly(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("日均配额测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "bob@gmail.com", "Bob", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	if err := store.SetMemberQuotaOverrides(cp.ID, m.ID, []storage.MemberQuotaOverride{
		{Pool: pricing.PoolClaudeGPT, WindowKey: "7d", QuotaPct: 50},
	}); err != nil {
		t.Fatalf("SetMemberQuotaOverrides: %v", err)
	}

	loc := DefaultLocation()
	now := time.Now().UTC()
	localNow := now.In(loc)
	todayStart := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc).UTC()
	eventAt := todayStart
	if now.Sub(todayStart) >= time.Minute {
		eventAt = now.Add(-time.Minute)
	}
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{
			SessionHash:  "todaytest00000001",
			StepIndex:    1,
			CreatedAt:    eventAt.Format(time.RFC3339),
			Model:        "claude-opus-5-5",
			OutputTokens: 1_000_000,
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}
	if err := store.UpsertQuotaSnapshot(cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "3p-weekly",
		RemainingFraction: 0.80,
		ResetTime:         now.Add(5 * 24 * time.Hour).Format(time.RFC3339),
		ObservedAt:        now.Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshot: %v", err)
	}

	disp := &captureDispatcher{}
	eng := New(store, loc, disp)
	eng.SetNowFunc(func() time.Time { return now })

	rep, err := eng.EvaluateCarpool(cp.ID, "today")
	if err != nil {
		t.Fatalf("EvaluateCarpool today: %v", err)
	}

	gemToday := rep.AllPoolSummaries[pricing.PoolGemini]["today"]
	gem7d := rep.AllPoolSummaries[pricing.PoolGemini]["7d"]
	if gemToday.HasOfficialSnapshot {
		t.Fatalf("expected gemini today HasOfficialSnapshot=false, got true")
	}
	if gemToday.CapSource != "reference" || math.Abs(gemToday.rawEffectiveCapUSD-gem7d.rawEffectiveCapUSD/7.0) > 0.01 {
		t.Fatalf("expected uncalibrated gemini today cap = 7d/7, got today=%+v 7d=%+v", gemToday, gem7d)
	}

	claToday := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["today"]
	cla7d := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	if claToday.HasOfficialSnapshot {
		t.Fatalf("expected claude today HasOfficialSnapshot=false, got true")
	}
	if claToday.CapSource != "calibrated" || math.Abs(claToday.rawEffectiveCapUSD-cla7d.rawEffectiveCapUSD/7.0) > 0.01 {
		t.Fatalf("expected calibrated claude today cap = 7d/7, got today=%+v 7d=%+v", claToday, cla7d)
	}

	var foundToday bool
	var cap7d, capToday float64
	for _, q := range rep.Members[0].Quotas {
		if q.Pool == pricing.PoolClaudeGPT && q.WindowKey == "7d" {
			cap7d = q.CapUSD
		}
		if q.Pool == pricing.PoolClaudeGPT && q.WindowKey == "today" {
			foundToday = true
			capToday = q.CapUSD
			if q.QuotaSource != "override" || math.Abs(q.QuotaPct-50.0) > 0.01 {
				t.Fatalf("expected today to inherit 7d override 50%%, got %+v", q)
			}
			if q.SpentUSD <= 0 || q.CapUSD <= 0 || q.UsedPct <= 0 || q.Status != "ok" {
				t.Fatalf("expected non-zero neutral ok today quota, got %+v", q)
			}
		}
	}
	if !foundToday || math.Abs(capToday-cap7d/7.0) > 0.05 {
		t.Fatalf("expected member today cap = 7d cap / 7 (found=%v capToday=%.2f cap7d=%.2f)", foundToday, capToday, cap7d)
	}

	rules, err := store.ListLimitRules(cp.ID)
	if err != nil {
		t.Fatalf("ListLimitRules: %v", err)
	}
	var calDayRuleID int64
	for _, r := range rules {
		if r.Enabled && r.Pool == pricing.PoolClaudeGPT && r.WindowType == "calendar_day" {
			calDayRuleID = r.ID
			break
		}
	}
	if calDayRuleID == 0 {
		t.Fatalf("expected seeded enabled claude_gpt calendar_day rule")
	}
	wantCalDayKey := fmt.Sprintf("custom_limit_rule:%d:%d:critical", calDayRuleID, m.ID)

	if _, err := eng.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("CheckAndAlert: %v", err)
	}
	sawCustomRuleAlert := false
	for _, a := range disp.alerts {
		if containsSubstr(a.RuleKey, "member_window_quota:") && containsSubstr(a.RuleKey, ":today:") {
			t.Fatalf("unexpected default today quota alert emitted: %s", a.RuleKey)
		}
		if a.RuleKey == wantCalDayKey {
			sawCustomRuleAlert = true
		}
	}
	if !sawCustomRuleAlert {
		t.Fatalf("expected exact custom calendar_day rule alert %q, got alerts=%+v", wantCalDayKey, disp.alerts)
	}
}

func TestInferredPlanNameThresholds(t *testing.T) {
	now := time.Now().UTC()
	cases := []struct {
		name        string
		outputToks  int64
		wantCapUSD  float64
		wantPlan    string
		wantSrc     string
	}{
		{"ultra exact 250", 62_500_000, 250.0, "Google AI Ultra（推算）", "inferred"},
		{"pro just below 250", 62_250_000, 249.0, "Google AI Pro（推算）", "inferred"},
		{"pro exact 40", 10_000_000, 40.0, "Google AI Pro（推算）", "inferred"},
		{"empty just below 40", 9_750_000, 39.0, "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store, err := storage.OpenServerStore(":memory:")
			if err != nil {
				t.Fatalf("OpenServerStore: %v", err)
			}
			defer store.Close()
			cp, _, err := store.CreateCarpool(tc.name, 4)
			if err != nil {
				t.Fatalf("CreateCarpool: %v", err)
			}
			// Seed exact $1.00 / 1M output token price for deterministic boundary math (25% used => cap = 4 * spend)
			if _, err := store.UpsertPricing(cp.ID, pricing.ModelPrice{
				ModelPattern: "gemini-boundary-test",
				MatchType:    pricing.MatchTypeExact,
				Pool:         pricing.PoolGemini,
				OutputPrice:  1.0,
				Enabled:      true,
			}); err != nil {
				t.Fatalf("UpsertPricing: %v", err)
			}
			m, _, err := store.CreateMember(cp.ID, "u@gmail.com", "U", "", "", storage.RoleMember, 1, -1, -1)
			if err != nil {
				t.Fatalf("CreateMember: %v", err)
			}
			if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
				{
					SessionHash:  "planinfer00000001",
					StepIndex:    1,
					CreatedAt:    now.Add(-5 * time.Minute).Format(time.RFC3339),
					Model:        "gemini-boundary-test",
					OutputTokens: tc.outputToks,
				},
			}, now); err != nil {
				t.Fatalf("InsertUsageEvents: %v", err)
			}
			if err := store.UpsertQuotaSnapshot(cp.ID, scanner.OfficialQuotaRecord{
				BucketID:          "gemini-weekly",
				RemainingFraction: 0.75,
				ResetTime:         now.Add(5 * 24 * time.Hour).Format(time.RFC3339),
				ObservedAt:        now.Format(time.RFC3339),
			}, storage.QuotaSourceCLI, m.ID); err != nil {
				t.Fatalf("UpsertQuotaSnapshot: %v", err)
			}
			eng := New(store, DefaultLocation(), nil)
			eng.SetNowFunc(func() time.Time { return now })
			rep, err := eng.EvaluateCarpool(cp.ID, "7d")
			if err != nil {
				t.Fatalf("EvaluateCarpool: %v", err)
			}
			gotCap := rep.AllPoolSummaries[pricing.PoolGemini]["7d"].EffectiveCapUSD
			if math.Abs(gotCap-tc.wantCapUSD) > 0.001 {
				t.Fatalf("%s: got cap=%.4f, want cap=%.4f", tc.name, gotCap, tc.wantCapUSD)
			}
			if rep.ResolvedPlanName != tc.wantPlan || rep.PlanSource != tc.wantSrc {
				t.Fatalf("%s: got plan=%q src=%q, want plan=%q src=%q", tc.name, rep.ResolvedPlanName, rep.PlanSource, tc.wantPlan, tc.wantSrc)
			}
		})
	}
}

func containsSubstr(s, sub string) bool {
	if len(sub) == 0 {
		return true
	}
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

type personalCaptureDispatcher struct {
	teamAlerts     []PendingAlert
	personalAlerts []struct {
		member storage.Member
		alert  PendingAlert
	}
}

func (p *personalCaptureDispatcher) SendAlert(a PendingAlert) (bool, bool, error) {
	p.teamAlerts = append(p.teamAlerts, a)
	return true, false, nil
}

func (p *personalCaptureDispatcher) SendPersonalAlert(m storage.Member, a PendingAlert) (bool, bool, error) {
	p.personalAlerts = append(p.personalAlerts, struct {
		member storage.Member
		alert  PendingAlert
	}{member: m, alert: a})
	return true, false, nil
}

func TestPersonalAlertLaneIsolationMuteAndAdminDedup(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("DM测试车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	mA, _, err := store.CreateMember(cp.ID, "a@example.com", "Alice", "", "1001", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember mA: %v", err)
	}
	mB, _, err := store.CreateMember(cp.ID, "b@example.com", "Bob", "", "1002", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember mB: %v", err)
	}
	mAdmin, _, err := store.CreateMember(cp.ID, "admin@example.com", "Admin", "", "9999", storage.RoleAdmin, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember mAdmin: %v", err)
	}
	// Pure personal DM mode: enabled=true, no group chat, warn target none, team muted
	now := time.Date(2026, 5, 1, 6, 0, 0, 0, time.UTC) // 14:00 CST (outside quiet hours)
	teamMute := now.Add(2 * time.Hour).Format(time.RFC3339)
	if _, err := store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:              true,
		NotifyWarnTarget:     "none",
		NotifyCriticalTarget: "admin",
		AdminChatID:          "9999",
		SilentStartHour:      23,
		SilentEndHour:        8,
	}); err != nil {
		t.Fatalf("UpdateTelegramConfig: %v", err)
	}
	if err := store.UpdateTelegramMutedUntil(cp.ID, teamMute); err != nil {
		t.Fatalf("UpdateTelegramMutedUntil: %v", err)
	}

	disp := &personalCaptureDispatcher{}
	eng := New(store, DefaultLocation(), disp)
	eng.SetNowFunc(func() time.Time { return now })

	tgCfg, _ := store.GetTelegramConfigRaw(cp.ID)
	members := []storage.Member{*mA, *mB, *mAdmin}

	// 1. Team muted does NOT block personal DM for mA quota alert; mB must NOT receive it
	eng.dispatchWithPolicy(cp.ID, tgCfg, PendingAlert{
		CarpoolID: cp.ID,
		MemberID:  mA.ID,
		RuleKey:   fmt.Sprintf("member_window_quota:%d:gemini:7d:warn", mA.ID),
		Severity:  "warn",
		Title:     "Alice warn",
		Message:   "quota",
		Cooldown:  time.Hour,
	}, members, now)
	if len(disp.teamAlerts) != 0 {
		t.Fatalf("expected team muted to suppress team alert, got %d", len(disp.teamAlerts))
	}
	if len(disp.personalAlerts) != 1 || disp.personalAlerts[0].member.ID != mA.ID {
		t.Fatalf("expected only mA to receive quota DM, got %+v", disp.personalAlerts)
	}

	// 2. unreported_gap & unknown_model NEVER DM members
	disp.personalAlerts = nil
	eng.dispatchWithPolicy(cp.ID, tgCfg, PendingAlert{
		CarpoolID: cp.ID,
		RuleKey:   "unreported_gap:gemini:7d",
		Severity:  "warn",
		Title:     "gap",
		Cooldown:  time.Hour,
	}, members, now)
	eng.dispatchWithPolicy(cp.ID, tgCfg, PendingAlert{
		CarpoolID: cp.ID,
		RuleKey:   "unknown_model:foo",
		Severity:  "info",
		Title:     "unknown",
		Cooldown:  time.Hour,
	}, members, now)
	if len(disp.personalAlerts) != 0 {
		t.Fatalf("expected zero personal DMs for gap/unknown_model, got %+v", disp.personalAlerts)
	}

	// 3. Unmute team and verify admin dedup for pool_low_watermark critical
	_ = store.UpdateTelegramMutedUntil(cp.ID, "")
	tgCfg, _ = store.GetTelegramConfigRaw(cp.ID)
	disp.teamAlerts = nil
	disp.personalAlerts = nil
	// Mute mB personally
	mBMute := now.Add(2 * time.Hour).Format(time.RFC3339)
	mBUpdated, err := store.UpdateMemberTGPrefsContext(context.Background(), cp.ID, mB.ID, true, true, true, &mBMute)
	if err != nil {
		t.Fatalf("mute mB: %v", err)
	}
	members = []storage.Member{*mA, *mBUpdated, *mAdmin}
	eng.dispatchWithPolicy(cp.ID, tgCfg, PendingAlert{
		CarpoolID: cp.ID,
		RuleKey:   "pool_low_watermark:gemini:7d:10",
		Severity:  "critical",
		Title:     "pool low",
		Cooldown:  time.Hour,
	}, members, now)
	if len(disp.teamAlerts) != 1 {
		t.Fatalf("expected 1 team alert to admin, got %d", len(disp.teamAlerts))
	}
	// mAdmin deduped, mB personally muted (even critical!), ONLY mA receives DM
	if len(disp.personalAlerts) != 1 || disp.personalAlerts[0].member.ID != mA.ID {
		t.Fatalf("expected only mA to receive pool_low DM, got %+v", disp.personalAlerts)
	}
}

type receiptCaptureDispatcher struct {
	sentChatsFunc  func(a PendingAlert) ([]string, bool, error)
	teamCalls      int
	personalAlerts []struct {
		member storage.Member
		alert  PendingAlert
	}
}

func (r *receiptCaptureDispatcher) SendAlert(a PendingAlert) (bool, bool, error) {
	sc, sk, err := r.SendAlertWithReceipts(a)
	return len(sc) > 0, sk, err
}

func (r *receiptCaptureDispatcher) SendAlertWithReceipts(a PendingAlert) ([]string, bool, error) {
	r.teamCalls++
	if r.sentChatsFunc != nil {
		return r.sentChatsFunc(a)
	}
	return nil, true, nil
}

func (r *receiptCaptureDispatcher) SendPersonalAlert(m storage.Member, a PendingAlert) (bool, bool, error) {
	r.personalAlerts = append(r.personalAlerts, struct {
		member storage.Member
		alert  PendingAlert
	}{member: m, alert: a})
	return true, false, nil
}

func TestReceiptAlertDispatcherAdminDedupScenarios(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, _ := store.CreateCarpool("回执去重车队", 4)
	mAdmin, _, _ := store.CreateMember(cp.ID, "admin@example.com", "Admin", "", "9999", storage.RoleAdmin, 1, -1, -1)
	now := time.Date(2026, 5, 1, 6, 0, 0, 0, time.UTC)

	_, _ = store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:              true,
		NotifyWarnTarget:     "both",
		NotifyCriticalTarget: "both",
		AdminChatID:          "9999",
		GroupChatID:          "-1001",
		SilentStartHour:      23,
		SilentEndHour:        8,
	})
	tgCfg, _ := store.GetTelegramConfigRaw(cp.ID)
	members := []storage.Member{*mAdmin}

	// Scenario 1: target == "both", ONLY group succeeded -> admin DM must still be delivered
	disp1 := &receiptCaptureDispatcher{
		sentChatsFunc: func(a PendingAlert) ([]string, bool, error) {
			return []string{"-1001"}, false, nil
		},
	}
	eng1 := New(store, DefaultLocation(), disp1)
	eng1.SetNowFunc(func() time.Time { return now })
	eng1.dispatchWithPolicy(cp.ID, tgCfg, PendingAlert{
		CarpoolID: cp.ID,
		MemberID:  mAdmin.ID,
		RuleKey:   "member_window_quota:1:gemini:7d:warn",
		Severity:  "warn",
		Title:     "group only",
		Cooldown:  time.Hour,
	}, members, now)
	if len(disp1.personalAlerts) != 1 || disp1.personalAlerts[0].member.ID != mAdmin.ID {
		t.Fatalf("scenario 1: expected admin DM when only group succeeded, got %+v", disp1.personalAlerts)
	}

	// Scenario 2: actual admin delivery via production CheckAndAlert + repeat CheckAndAlert within cooldown -> zero duplicate DM
	if _, err := store.InsertUsageEvents(cp.ID, mAdmin.ID, []scanner.UsageRecord{
		{
			SessionHash:  "dedup1234567890",
			StepIndex:    1,
			CreatedAt:    now.Add(-5 * time.Minute).Format(time.RFC3339),
			Model:        "claude-opus-5-5",
			OutputTokens: 2_000_000,
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents scenario 2: %v", err)
	}
	disp2 := &receiptCaptureDispatcher{
		sentChatsFunc: func(a PendingAlert) ([]string, bool, error) {
			return []string{"-1001", "9999"}, false, nil
		},
	}
	eng2 := New(store, DefaultLocation(), disp2)
	eng2.SetNowFunc(func() time.Time { return now })
	if _, err := eng2.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("scenario 2 first CheckAndAlert: %v", err)
	}
	if len(disp2.personalAlerts) != 0 {
		t.Fatalf("scenario 2 first CheckAndAlert: expected zero duplicate DMs for admin, got %+v", disp2.personalAlerts)
	}
	eng2.SetNowFunc(func() time.Time { return now.Add(5 * time.Minute) })
	if _, err := eng2.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("scenario 2 repeat CheckAndAlert: %v", err)
	}
	if len(disp2.personalAlerts) != 0 {
		t.Fatalf("scenario 2 repeat CheckAndAlert: suppression receipt must block duplicate DM, got %+v", disp2.personalAlerts)
	}

	// Scenario 3: overlapping cooldown window
	// 06:00 personal DM while team muted -> 06:10 team unmuted & admin delivered (advances dedup sent_at to 06:10)
	// -> 07:05 (between 07:00 DM expiry and 07:10 team expiry): ZERO DM and ZERO team send
	t0 := time.Date(2026, 5, 2, 6, 0, 0, 0, time.UTC)
	_ = store.UpdateTelegramMutedUntil(cp.ID, t0.Add(5*time.Minute).Format(time.RFC3339))
	tgMuted, _ := store.GetTelegramConfigRaw(cp.ID)
	disp3 := &receiptCaptureDispatcher{
		sentChatsFunc: func(a PendingAlert) ([]string, bool, error) {
			return []string{"9999"}, false, nil
		},
	}
	eng3 := New(store, DefaultLocation(), disp3)
	alert3 := PendingAlert{
		CarpoolID: cp.ID,
		RuleKey:   "pool_low_watermark:gemini:7d:20",
		Severity:  "warn",
		Title:     "pool low",
		Cooldown:  time.Hour,
	}
	// 06:00 muted: 0 team calls, 1 personal DM
	eng3.dispatchWithPolicy(cp.ID, tgMuted, alert3, members, t0)
	if disp3.teamCalls != 0 || len(disp3.personalAlerts) != 1 {
		t.Fatalf("scenario 3 @06:00: expected 0 team calls & 1 DM, got team=%d dm=%d", disp3.teamCalls, len(disp3.personalAlerts))
	}
	// 06:10 unmuted: admin delivered, advances dmKey sent_at to 06:10
	_ = store.UpdateTelegramMutedUntil(cp.ID, "")
	tgUnmuted, _ := store.GetTelegramConfigRaw(cp.ID)
	eng3.dispatchWithPolicy(cp.ID, tgUnmuted, alert3, members, t0.Add(10*time.Minute))
	if disp3.teamCalls != 1 || len(disp3.personalAlerts) != 1 {
		t.Fatalf("scenario 3 @06:10: expected team call=1 & dm=1, got team=%d dm=%d", disp3.teamCalls, len(disp3.personalAlerts))
	}
	// 07:05 (65m after 06:00 DM, 55m after 06:10 admin delivery): ZERO team calls & ZERO new DMs
	eng3.dispatchWithPolicy(cp.ID, tgUnmuted, alert3, members, t0.Add(65*time.Minute))
	if disp3.teamCalls != 1 || len(disp3.personalAlerts) != 1 {
		t.Fatalf("scenario 3 @07:05: expected 0 new team calls & 0 new DMs, got team=%d dm=%d", disp3.teamCalls, len(disp3.personalAlerts))
	}
}

func TestUsageAdjustmentsCalibrationWindowIsolationAndExpiry(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("校准测试车队", 2)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	alice, _, err := store.CreateMember(cp.ID, "alice@gmail.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember alice: %v", err)
	}
	bob, _, err := store.CreateMember(cp.ID, "bob@gmail.com", "Bob", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember bob: %v", err)
	}

	loc := DefaultLocation()
	// Use 4 days ago so initial snapshots and nextNow (resetAt + 1h) stay strictly in the past relative to wall clock
	now := time.Now().UTC().Add(-4 * 24 * time.Hour).Truncate(time.Second)
	resetAt := now.Add(3 * 24 * time.Hour)
	cycleStart := resetAt.Add(-7 * 24 * time.Hour)
	obsAt := now.Add(-5 * time.Minute)
	prevObsAt := now.Add(-2 * time.Hour)

	// Official gemini-weekly snapshot: remaining 60% (used 40%)
	if err := store.UpsertQuotaSnapshot(cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "gemini-weekly",
		RemainingFraction: 0.70,
		ResetTime:         resetAt.Format(time.RFC3339),
		ObservedAt:        prevObsAt.Format(time.RFC3339),
	}, storage.QuotaSourceCLI, bob.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshot prev: %v", err)
	}
	if err := store.UpsertQuotaSnapshot(cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "gemini-weekly",
		RemainingFraction: 0.60,
		ResetTime:         resetAt.Format(time.RFC3339),
		ObservedAt:        obsAt.Format(time.RFC3339),
	}, storage.QuotaSourceCLI, bob.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshot cur: %v", err)
	}

	// gemini-4-carbon output price = $60 / 1M tokens -> 1M output tokens = $60
	// Alice real usage: $200 (200/60 M output at now - 2d)
	// Bob real usage: $400 (400/60 M output at now - 2d)
	// Wait use exact integer tokens with gemini-4-carbon input=$12/1M, output=$60/1M:
	// 10_000_000 input ($120) + 1_333_333? Simpler: use custom model price $100/1M output!
	if _, err := store.UpsertPricing(cp.ID, pricing.ModelPrice{
		ModelPattern:   "gemini-test-100",
		MatchType:      pricing.MatchTypeExact,
		Pool:           pricing.PoolGemini,
		InputPrice:     0,
		CacheReadPrice: 0,
		OutputPrice:    100,
		Enabled:        true,
	}); err != nil {
		t.Fatalf("UpsertPricing: %v", err)
	}
	if _, err := store.InsertUsageEvents(cp.ID, alice.ID, []scanner.UsageRecord{
		{
			SessionHash:  "adj_alice_000001",
			StepIndex:    1,
			CreatedAt:    now.Add(-2 * 24 * time.Hour).Format(time.RFC3339),
			Model:        "gemini-test-100",
			OutputTokens: 2_000_000, // $200
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents alice: %v", err)
	}
	if _, err := store.InsertUsageEvents(cp.ID, bob.ID, []scanner.UsageRecord{
		{
			SessionHash:  "adj_bob_00000001",
			StepIndex:    1,
			CreatedAt:    now.Add(-2 * 24 * time.Hour).Format(time.RFC3339),
			Model:        "gemini-test-100",
			OutputTokens: 4_000_000, // $400
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents bob: %v", err)
	}

	eng := New(store, loc, nil)
	eng.SetNowFunc(func() time.Time { return now })

	// 1. Before adjustment: team=$600, offUsed=0.40 => calibrated cap = $1500, bob seat cap = $750
	rep0, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool before: %v", err)
	}
	gem7d0 := rep0.AllPoolSummaries[pricing.PoolGemini]["7d"]
	if math.Abs(gem7d0.EffectiveCapUSD-1500) > 0.01 || gem7d0.CapSource != "calibrated" {
		t.Fatalf("expected initial calibrated cap $1500, got %+v", gem7d0)
	}
	gapBefore := gem7d0.UnreportedGapPct

	// 2. Resolve 7d adjustment anchor (fixed cycle) -> cycleStart + 10m
	anchor7d, err := eng.ResolveAdjustmentAnchorContext(context.Background(), cp.ID, alice.ID, pricing.PoolGemini, "7d")
	if err != nil {
		t.Fatalf("ResolveAdjustmentAnchorContext 7d: %v", err)
	}
	wantEff := cycleStart.Add(10 * time.Minute)
	if !anchor7d.DefaultEffectiveAt.Equal(wantEff) {
		t.Fatalf("expected fixed-cycle anchor %v, got %v", wantEff, anchor7d.DefaultEffectiveAt)
	}
	if math.Abs(anchor7d.CurrentSpentUSD-200) > 0.01 {
		t.Fatalf("expected alice current 7d spent $200, got %v", anchor7d.CurrentSpentUSD)
	}

	// 3. Add +$200 adjustment for Alice at anchor7d.DefaultEffectiveAt
	adj, err := store.CreateUsageAdjustment(cp.ID, alice.ID, pricing.PoolGemini, 200, anchor7d.DefaultEffectiveAt, "补录旧版记录", now)
	if err != nil {
		t.Fatalf("CreateUsageAdjustment +200: %v", err)
	}
	rep1, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool after +200: %v", err)
	}
	gem7d1 := rep1.AllPoolSummaries[pricing.PoolGemini]["7d"]
	if math.Abs(gem7d1.SpentUSD-800) > 0.01 || math.Abs(gem7d1.ManualAdjustmentUSD-200) > 0.01 {
		t.Fatalf("expected pool spent=$800 adj=$200, got %+v", gem7d1)
	}
	if math.Abs(gem7d1.EffectiveCapUSD-2000) > 0.01 {
		t.Fatalf("expected recalibrated cap $2000, got %+v", gem7d1)
	}
	if math.Abs(gem7d1.UnreportedGapPct-gapBefore) > 0.01 {
		t.Fatalf("adjustment must NOT pollute unreported gap: before=%.2f after=%.2f", gapBefore, gem7d1.UnreportedGapPct)
	}
	if len(rep1.UnconfiguredModels) != 0 {
		t.Fatalf("adjustment must NOT pollute unconfigured models: %+v", rep1.UnconfiguredModels)
	}
	var aliceEval, bobEval *MemberEvaluation
	for i := range rep1.Members {
		if rep1.Members[i].Member.ID == alice.ID {
			aliceEval = &rep1.Members[i]
		}
		if rep1.Members[i].Member.ID == bob.ID {
			bobEval = &rep1.Members[i]
		}
	}
	if aliceEval == nil || bobEval == nil {
		t.Fatalf("missing member evaluations")
	}
	if math.Abs(aliceEval.GeminiSpent-400) > 0.01 || math.Abs(aliceEval.ManualAdjustmentUSD-200) > 0.01 || aliceEval.EventCount != 1 || aliceEval.OutputTokens != 2_000_000 {
		t.Fatalf("unexpected alice eval after +200: %+v", aliceEval)
	}
	if len(aliceEval.TopModels) != 1 || math.Abs(aliceEval.TopModels[0].SpentUSD-200) > 0.01 {
		t.Fatalf("adjustment must NOT pollute TopModels: %+v", aliceEval.TopModels)
	}
	var bobGem7dCap float64
	for _, q := range bobEval.Quotas {
		if q.Pool == pricing.PoolGemini && q.WindowKey == "7d" {
			bobGem7dCap = q.CapUSD
		}
	}
	if math.Abs(bobGem7dCap-1000) > 0.01 {
		t.Fatalf("expected bob 7d cap raised to $1000, got %.2f", bobGem7dCap)
	}

	// Verify 5h and today are NOT polluted
	rep5h, _ := eng.EvaluateCarpool(cp.ID, "5h")
	if rep5h.AllPoolSummaries[pricing.PoolGemini]["5h"].SpentUSD != 0 {
		t.Fatalf("expected 5h spent=0, got %+v", rep5h.AllPoolSummaries[pricing.PoolGemini]["5h"])
	}
	repToday, _ := eng.EvaluateCarpool(cp.ID, "today")
	if repToday.AllPoolSummaries[pricing.PoolGemini]["today"].SpentUSD != 0 {
		t.Fatalf("expected today spent=0, got %+v", repToday.AllPoolSummaries[pricing.PoolGemini]["today"])
	}

	// 4. Subsequent real usage ($12) continues billing on top of $400 -> $412
	if _, err := store.InsertUsageEvents(cp.ID, alice.ID, []scanner.UsageRecord{
		{
			SessionHash:  "adj_alice_000002",
			StepIndex:    1,
			CreatedAt:    now.Add(-1 * time.Minute).Format(time.RFC3339),
			Model:        "gemini-test-100",
			OutputTokens: 120_000, // $12
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents alice +12: %v", err)
	}
	repCont, _ := eng.EvaluateCarpool(cp.ID, "7d")
	for _, me := range repCont.Members {
		if me.Member.ID == alice.ID && math.Abs(me.GeminiSpent-412) > 0.01 {
			t.Fatalf("expected alice continuous spend $412, got %.2f", me.GeminiSpent)
		}
	}

	// 5. Negative adjustment clamping: -$999 clamps Alice to $0 without lowering Bob ($400)
	negAdj, err := store.CreateUsageAdjustment(cp.ID, alice.ID, pricing.PoolGemini, -999, anchor7d.DefaultEffectiveAt, "极端扣减", now)
	if err != nil {
		t.Fatalf("CreateUsageAdjustment -999: %v", err)
	}
	repNeg, _ := eng.EvaluateCarpool(cp.ID, "7d")
	gemNeg := repNeg.AllPoolSummaries[pricing.PoolGemini]["7d"]
	if math.Abs(gemNeg.SpentUSD-400) > 0.01 {
		t.Fatalf("expected negative clamp to keep pool spent at Bob's $400, got %.2f", gemNeg.SpentUSD)
	}
	for _, me := range repNeg.Members {
		if me.Member.ID == alice.ID && me.GeminiSpent != 0 {
			t.Fatalf("expected alice clamped to $0, got %.2f", me.GeminiSpent)
		}
		if me.Member.ID == bob.ID && math.Abs(me.GeminiSpent-400) > 0.01 {
			t.Fatalf("expected bob unaffected at $400, got %.2f", me.GeminiSpent)
		}
	}
	_ = store.DeleteUsageAdjustment(cp.ID, negAdj.ID)
	_ = store.DeleteUsageAdjustment(cp.ID, adj.ID)

	// 6. Advance clock past reset_time -> old cycle adjustment automatically expires
	if _, err := store.CreateUsageAdjustment(cp.ID, alice.ID, pricing.PoolGemini, 200, anchor7d.DefaultEffectiveAt, "旧周期校准", now); err != nil {
		t.Fatalf("CreateUsageAdjustment old cycle: %v", err)
	}
	nextNow := resetAt.Add(time.Hour)
	eng.SetNowFunc(func() time.Time { return nextNow })
	repNext, _ := eng.EvaluateCarpool(cp.ID, "7d")
	gemNext := repNext.AllPoolSummaries[pricing.PoolGemini]["7d"]
	if gemNext.ManualAdjustmentUSD != 0 || math.Abs(gemNext.SpentUSD-612) > 0.01 {
		t.Fatalf("expected adjustment to expire after reset_time (leaving only $612 in rolling 7d), got %+v", gemNext)
	}
	// With the new cycle's official snapshot active, both old events and adjustments drop to $0
	if err := store.UpsertQuotaSnapshot(cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "gemini-weekly",
		RemainingFraction: 1.0,
		ResetTime:         resetAt.Add(7 * 24 * time.Hour).Format(time.RFC3339),
		ObservedAt:        nextNow.Format(time.RFC3339),
	}, storage.QuotaSourceCLI, bob.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshot next cycle: %v", err)
	}
	repNewCycle, _ := eng.EvaluateCarpool(cp.ID, "7d")
	gemNewCycle := repNewCycle.AllPoolSummaries[pricing.PoolGemini]["7d"]
	if gemNewCycle.SpentUSD != 0 || gemNewCycle.ManualAdjustmentUSD != 0 {
		t.Fatalf("expected new cycle spent=0 adj=0, got %+v", gemNewCycle)
	}

	// 7. Rolling 7d anchor (no official snapshot) at midday & 02:00 CST
	cpRoll, _, err := store.CreateCarpool("滚动测试车队", 2)
	if err != nil {
		t.Fatalf("CreateCarpool rolling: %v", err)
	}
	mRoll, _, err := store.CreateMember(cpRoll.ID, "roll@gmail.com", "Roll", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember roll: %v", err)
	}
	checkRollingAnchor := func(label string, localTime time.Time) {
		t.Helper()
		utcNow := localTime.UTC()
		eng.SetNowFunc(func() time.Time { return utcNow })
		a, err := eng.ResolveAdjustmentAnchorContext(context.Background(), cpRoll.ID, mRoll.ID, pricing.PoolGemini, "7d")
		if err != nil {
			t.Fatalf("%s ResolveAdjustmentAnchorContext: %v", label, err)
		}
		todayStart := time.Date(localTime.Year(), localTime.Month(), localTime.Day(), 0, 0, 0, 0, loc).UTC()
		fiveHStart := utcNow.Add(-5 * time.Hour)
		sevenDStart := utcNow.Add(-7 * 24 * time.Hour)
		if !a.DefaultEffectiveAt.Before(todayStart) {
			t.Fatalf("%s expected anchor %v before todayStart %v", label, a.DefaultEffectiveAt, todayStart)
		}
		if !a.DefaultEffectiveAt.Before(fiveHStart) {
			t.Fatalf("%s expected anchor %v before 5hStart %v", label, a.DefaultEffectiveAt, fiveHStart)
		}
		if a.DefaultEffectiveAt.Before(sevenDStart) {
			t.Fatalf("%s expected anchor %v inside 7dStart %v", label, a.DefaultEffectiveAt, sevenDStart)
		}
	}
	checkRollingAnchor("midday", time.Date(2026, 12, 28, 14, 0, 0, 0, loc))
	checkRollingAnchor("02:00", time.Date(2026, 12, 28, 2, 0, 0, 0, loc))
}

func TestOfficialResetAnchorZeroesCycleAndCalibratesOnlyPostReset(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("官方重置车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "reset-anchor@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(5 * 24 * time.Hour)
	// Pre-reset spend $20 (1M output tokens) and post-reset spend $10 (500k).
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "resetpre00000001", StepIndex: 1, CreatedAt: now.Add(-30 * time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 1_000_000},
		{SessionHash: "resetpost0000001", StepIndex: 1, CreatedAt: now.Add(-1 * time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 500_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}

	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.25, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-25 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert prev snapshot: %v", err)
	}
	res, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.99, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-10 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID, storage.QuotaSnapshotUpsertOptions{})
	if err != nil || !res.AutoResetTriggered {
		t.Fatalf("expected auto reset, res=%+v err=%v", res, err)
	}

	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })
	rep, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}
	claude7d, ok7d := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	claude30d, ok30 := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["30d"]
	claudeToday, okToday := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["today"]
	if !ok7d || !ok30 || !okToday {
		t.Fatalf("expected claude 7d/30d/today summaries, flags=%v/%v/%v", ok7d, ok30, okToday)
	}
	if math.Abs(claude7d.SpentUSD-10) > 0.01 || !claude7d.HasOfficialSnapshot || math.Abs(claude7d.OfficialRemainingPct-99) > 0.01 {
		t.Fatalf("expected post-reset 7d spend $10 with 99%% remaining, got %+v", claude7d)
	}
	if claude7d.CycleResetAt == "" || claude7d.CycleResetReason != storage.QuotaResetReasonOfficialRefill {
		t.Fatalf("expected cycle reset fields on summary, got %+v", claude7d)
	}
	if claude7d.CapSource != "reference" {
		t.Fatalf("expected reference cap while <5%% used post-reset, got %s", claude7d.CapSource)
	}
	if math.Abs(claude30d.SpentUSD-30) > 0.01 {
		t.Fatalf("expected 30d spend preserved at $30 after weekly reset, got %.2f", claude30d.SpentUSD)
	}
	if claude30d.CycleResetAt != "" {
		t.Fatalf("expected 30d CycleResetAt empty on weekly refill, got %+v", claude30d)
	}
	if claude30d.HasOfficialSnapshot {
		t.Fatalf("30d must not falsely claim HasOfficialSnapshot, got %+v", claude30d)
	}
	claude5h := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["5h"]
	if math.Abs(claude5h.SpentUSD-10) > 0.01 || claude5h.CycleResetAt == "" || claude5h.CycleResetReason != storage.QuotaResetReasonOfficialRefill {
		t.Fatalf("expected 5h fallback to follow 3p-weekly refill at $10, got %+v", claude5h)
	}
	// today 窗口不受周期锚点影响：按本地日界统计两笔事件的实际基线。
	loc := DefaultLocation()
	localNow := now.In(loc)
	dayStart := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)
	wantTodaySpend := 0.0
	if !now.Add(-30 * time.Minute).Before(dayStart) {
		wantTodaySpend += 20
	}
	if !now.Add(-1 * time.Minute).Before(dayStart) {
		wantTodaySpend += 10
	}
	if math.Abs(claudeToday.SpentUSD-wantTodaySpend) > 0.01 {
		t.Fatalf("expected today spend baseline $%.2f preserved, got %.2f", wantTodaySpend, claudeToday.SpentUSD)
	}
	for _, me := range rep.Members {
		if me.Member.ID != m.ID {
			continue
		}
		for _, q := range me.Quotas {
			if q.Pool == pricing.PoolClaudeGPT && q.WindowKey == "7d" && math.Abs(q.SpentUSD-10) > 0.01 {
				t.Fatalf("expected member 7d spend $10 after reset, got %.2f", q.SpentUSD)
			}
		}
	}

	// Post-reset observation of 0.90 against refill baseline 0.99 gives 0.09 post-reset burn:
	// calibrated cap = $10 / (0.99 - 0.90) = $111.11.
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.90, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-30 * time.Second).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert calibrated snapshot: %v", err)
	}
	rep2, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool after calibration: %v", err)
	}
	for _, ps := range rep2.Pools {
		if ps.Pool == pricing.PoolClaudeGPT && ps.WindowKey == "7d" {
			wantCap := 10.0 / (0.99 - 0.90)
			if ps.CapSource != "calibrated" || math.Abs(ps.EffectiveCapUSD-wantCap) > 0.05 {
				t.Fatalf("expected calibrated cap $%.2f from post-reset baseline delta, got %+v", wantCap, ps)
			}
		}
	}
}

func TestManualResetBaselineCalibrationThresholdsAndLegacyFallback(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("基线校准车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "baseline@example.com", "Bob", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(5 * 24 * time.Hour)

	// Pre-reset spend $20 (1M output tokens) + post-reset spend $120 (6M output tokens).
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "basepre000000001", StepIndex: 1, CreatedAt: now.Add(-30 * time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 1_000_000},
		{SessionHash: "basepost00000001", StepIndex: 1, CreatedAt: now.Add(-5 * time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 6_000_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}

	// Capture manual_reset baseline = 0.9672.
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.9672, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-15 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert baseline snapshot: %v", err)
	}
	setSnap, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly", now.Add(-10*time.Minute), storage.QuotaResetReasonManual)
	if err != nil {
		t.Fatalf("SetQuotaSnapshotCycleResetContext: %v", err)
	}
	if math.Abs(setSnap.DetectedResetRemainingFraction-0.9672) > 1e-9 {
		t.Fatalf("expected baseline 0.9672, got %+v", setSnap)
	}

	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })

	evalClaude7d := func(e *Engine, cpID int64) PoolSummary {
		t.Helper()
		rep, evalErr := e.EvaluateCarpool(cpID, "7d")
		if evalErr != nil {
			t.Fatalf("EvaluateCarpool: %v", evalErr)
		}
		ps, ok := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
		if !ok {
			t.Fatalf("missing claude 7d summary")
		}
		return ps
	}

	// 1. remaining=0.93 -> total offUsed=7%, but post-reset calOffUsed=3.72% in [1%,5%) => early estimated with no history.
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.93, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-4 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert 0.93: %v", err)
	}
	psLowBurn := evalClaude7d(eng, cp.ID)
	if psLowBurn.CapSource != "estimated" || psLowBurn.CapConfidence != "early" || math.Abs(psLowBurn.OfficialRemainingPct-93) > 0.01 {
		t.Fatalf("expected early estimated cap with 93%% displayed remaining, got %+v", psLowBurn)
	}

	// 1b. < 1% post-reset burn (remaining=0.962 -> calOffUsed=0.52% < 1%) => stays reference with no history.
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.962, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-3*time.Minute - 30*time.Second).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert 0.962: %v", err)
	}
	psTinyBurn := evalClaude7d(eng, cp.ID)
	if psTinyBurn.CapSource != "reference" || psTinyBurn.CapConfidence != "reference" {
		t.Fatalf("expected reference cap when post-reset burn < 1%%, got %+v", psTinyBurn)
	}

	// 2. Slight upward bounce remaining=0.97 > 0.9672 => stays reference, no negative/NaN cap.
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.97, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-3 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert 0.97: %v", err)
	}
	psBounce := evalClaude7d(eng, cp.ID)
	if psBounce.CapSource != "reference" || math.IsNaN(psBounce.EffectiveCapUSD) || math.IsInf(psBounce.EffectiveCapUSD, 0) || psBounce.EffectiveCapUSD <= 0 {
		t.Fatalf("expected safe reference cap on upward bounce, got %+v", psBounce)
	}

	// 3. >= 5pt post-reset burn: remaining=0.9072, calOffUsed=0.06, spent=$120 => cap=$2000 (not $1293).
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.9072, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-2 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert 0.9072: %v", err)
	}
	psCal := evalClaude7d(eng, cp.ID)
	if psCal.CapSource != "calibrated" || math.Abs(psCal.EffectiveCapUSD-2000.0) > 0.5 || math.Abs(psCal.OfficialRemainingPct-90.72) > 0.01 {
		t.Fatalf("expected calibrated cap $2000 with 90.72%% remaining, got %+v", psCal)
	}

	// 4. Legacy row with detected_reset_at != "" and detected_reset_remaining_fraction = -1
	// falls back gracefully to offUsed = 1.0 - remaining_fraction.
	dbPath := filepath.Join(t.TempDir(), "legacy_fallback.db")
	stLeg, err := storage.OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore legacy: %v", err)
	}
	cpLeg, _, err := stLeg.CreateCarpool("旧基线回退车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool legacy: %v", err)
	}
	mLeg, _, err := stLeg.CreateMember(cpLeg.ID, "legacy@example.com", "Leg", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember legacy: %v", err)
	}
	if _, err := stLeg.InsertUsageEvents(cpLeg.ID, mLeg.ID, []scanner.UsageRecord{
		{SessionHash: "legpost000000001", StepIndex: 1, CreatedAt: now.Add(-5 * time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 500_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents legacy: %v", err)
	}
	if err := stLeg.UpsertQuotaSnapshotContext(context.Background(), cpLeg.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.90, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-2 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, mLeg.ID); err != nil {
		t.Fatalf("upsert legacy snapshot: %v", err)
	}
	if _, err := stLeg.SetQuotaSnapshotCycleResetContext(context.Background(), cpLeg.ID, "3p-weekly", now.Add(-10*time.Minute), storage.QuotaResetReasonManual); err != nil {
		t.Fatalf("set legacy reset anchor: %v", err)
	}
	_ = stLeg.Close()

	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw legacy db: %v", err)
	}
	if _, err := rawDB.Exec(`UPDATE carpool_quota_snapshots SET detected_reset_remaining_fraction = -1 WHERE carpool_id = ? AND bucket_id = '3p-weekly'`, cpLeg.ID); err != nil {
		_ = rawDB.Close()
		t.Fatalf("force baseline=-1: %v", err)
	}
	_ = rawDB.Close()

	stLeg2, err := storage.OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("reopen legacy db: %v", err)
	}
	defer stLeg2.Close()
	engLeg := New(stLeg2, DefaultLocation(), nil)
	engLeg.SetNowFunc(func() time.Time { return now })
	psLeg := evalClaude7d(engLeg, cpLeg.ID)
	// Legacy fallback: $10 / (1.0 - 0.90) = $100.
	if psLeg.CapSource != "calibrated" || math.Abs(psLeg.EffectiveCapUSD-100.0) > 0.05 {
		t.Fatalf("expected legacy fallback calibrated cap $100, got %+v", psLeg)
	}
}

func TestManualCycleResetKeepsRecentSnapshotVisibleAndUndoRestoresSpend(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("手动归零车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "manual-reset@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(5 * 24 * time.Hour)
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "manualpre0000001", StepIndex: 1, CreatedAt: now.Add(-30 * time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 1_000_000},
		{SessionHash: "manualpost000001", StepIndex: 1, CreatedAt: now.Add(-1 * time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 500_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.50, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-15 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert snapshot: %v", err)
	}
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly", now.Add(-3*time.Minute), storage.QuotaResetReasonManual); err != nil {
		t.Fatalf("SetQuotaSnapshotCycleReset: %v", err)
	}

	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })
	rep, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}
	for _, ps := range rep.Pools {
		if ps.Pool == pricing.PoolClaudeGPT && ps.WindowKey == "7d" {
			if !ps.HasOfficialSnapshot || math.Abs(ps.OfficialRemainingPct-50) > 0.01 {
				t.Fatalf("manual reset must keep recent 08:15 snapshot visible, got %+v", ps)
			}
			if math.Abs(ps.SpentUSD-10) > 0.01 || ps.CycleResetReason != storage.QuotaResetReasonManual {
				t.Fatalf("expected $10 post-anchor spend with manual reset, got %+v", ps)
			}
		}
	}

	if _, err := store.ClearQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly"); err != nil {
		t.Fatalf("ClearQuotaSnapshotCycleReset: %v", err)
	}
	rep2, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool after undo: %v", err)
	}
	for _, ps := range rep2.Pools {
		if ps.Pool == pricing.PoolClaudeGPT && ps.WindowKey == "7d" {
			if math.Abs(ps.SpentUSD-30) > 0.01 || ps.CycleResetAt != "" {
				t.Fatalf("expected undo to restore full $30 spend, got %+v", ps)
			}
		}
	}
}

func TestExpiredCycleStartOverrideFallsBackToSnapshot(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("过期起算车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := store.UpsertPoolSetting(cp.ID, storage.PoolSetting{
		Pool: pricing.PoolGemini, Cap5hUSD: 600, Cap7dUSD: 2400, Cap30dUSD: 9600,
		CycleStartOverride: now.Add(-8 * 24 * time.Hour).Format(time.RFC3339),
	}); err != nil {
		t.Fatalf("UpsertPoolSetting: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.60, ResetTime: now.Add(5 * 24 * time.Hour).Format(time.RFC3339), ObservedAt: now.Add(-5 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, 0); err != nil {
		t.Fatalf("upsert snapshot: %v", err)
	}
	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })
	rep, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}
	for _, ps := range rep.Pools {
		if ps.Pool == pricing.PoolGemini && ps.WindowKey == "7d" {
			if !ps.HasOfficialSnapshot || ps.CycleStartIsOverride {
				t.Fatalf("expired override must fall back to official snapshot, got %+v", ps)
			}
		}
	}
}

func TestNotifyPoolOfficialResetLaneAOnlyAndCooldown(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("重置通知车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	alice, _, err := store.CreateMember(cp.ID, "resetdm@example.com", "Alice", "", "1001", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember alice: %v", err)
	}
	bob, _, err := store.CreateMember(cp.ID, "resetoff@example.com", "Bob", "", "1002", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember bob: %v", err)
	}
	adminM, _, err := store.CreateMember(cp.ID, "admin@example.com", "Admin", "", "77", storage.RoleAdmin, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember admin: %v", err)
	}
	if _, err := store.UpdateMemberTGPrefsContext(context.Background(), cp.ID, alice.ID, true, true, true, nil); err != nil {
		t.Fatalf("UpdateMemberTGPrefs alice: %v", err)
	}
	if _, err := store.UpdateMemberTGPrefsContext(context.Background(), cp.ID, bob.ID, true, true, false, nil); err != nil {
		t.Fatalf("UpdateMemberTGPrefs bob: %v", err)
	}
	if _, err := store.UpdateMemberTGPrefsContext(context.Background(), cp.ID, adminM.ID, true, true, true, nil); err != nil {
		t.Fatalf("UpdateMemberTGPrefs admin: %v", err)
	}
	if _, err := store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:          true,
		BotToken:         "123:TOK",
		AdminChatID:      "77",
		NotifyWarnTarget: "admin",
	}); err != nil {
		t.Fatalf("UpdateTelegramConfig: %v", err)
	}

	now := time.Date(2026, 12, 29, 4, 0, 0, 0, time.UTC)
	disp := &personalCaptureDispatcher{}
	eng := New(store, DefaultLocation(), disp)
	eng.SetNowFunc(func() time.Time { return now })

	eng.NotifyPoolOfficialReset(cp.ID, "gemini-weekly", 26.0, 99.0, now.Add(-time.Minute).Format(time.RFC3339Nano))
	if len(disp.teamAlerts) != 1 {
		t.Fatalf("expected 1 team alert, got %d", len(disp.teamAlerts))
	}
	if disp.teamAlerts[0].RuleKey != "pool_official_reset:gemini-weekly" || disp.teamAlerts[0].Severity != "info" {
		t.Fatalf("unexpected alert: %+v", disp.teamAlerts[0])
	}
	// Only Alice receives personal DM; Bob opted out (TGNotifyPoolLow=false), Admin deduplicated with AdminChatID.
	if len(disp.personalAlerts) != 1 || disp.personalAlerts[0].member.ID != alice.ID {
		t.Fatalf("expected exactly 1 personal DM to Alice, got %+v", disp.personalAlerts)
	}

	// Second call within 30m cooldown must be suppressed on both lanes.
	eng.NotifyPoolOfficialReset(cp.ID, "gemini-weekly", 26.0, 99.0, now.Add(-time.Minute).Format(time.RFC3339Nano))
	if len(disp.teamAlerts) != 1 || len(disp.personalAlerts) != 1 {
		t.Fatalf("expected cooldown suppression, got team=%d dm=%d", len(disp.teamAlerts), len(disp.personalAlerts))
	}

	// Natural rollover and manual reset emit distinct rule keys and reuse TGNotifyPoolLow.
	eng.NotifyPoolReset(cp.ID, "gemini-weekly", PoolResetNoticeNaturalRollover, 15.0, 100.0, now.Format(time.RFC3339), false)
	eng.NotifyPoolManualReset(cp.ID, "gemini-30d", now.Format(time.RFC3339))
	if len(disp.teamAlerts) != 3 {
		t.Fatalf("expected 3 team alerts (official+natural+manual), got %+v", disp.teamAlerts)
	}
	if disp.teamAlerts[1].RuleKey != "pool_natural_reset:gemini-weekly" || disp.teamAlerts[2].RuleKey != "pool_manual_reset:gemini-30d" {
		t.Fatalf("unexpected reset rule keys: %+v", disp.teamAlerts)
	}
	if len(disp.personalAlerts) != 3 {
		t.Fatalf("expected 3 personal DMs to Alice across reset kinds, got %d", len(disp.personalAlerts))
	}
}

func TestCooldownIsolationAcrossCycleResets(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("冷却隔离车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m1, _, err := store.CreateMember(cp.ID, "c1@example.com", "M1", "", "2001", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m1: %v", err)
	}
	m2, _, err := store.CreateMember(cp.ID, "c2@example.com", "M2", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m2: %v", err)
	}
	if _, err := store.UpsertPricing(cp.ID, pricing.ModelPrice{
		ModelPattern: "gemini-cd-100",
		MatchType:    "exact",
		Pool:         pricing.PoolGemini,
		OutputPrice:  100,
		Enabled:      true,
	}); err != nil {
		t.Fatalf("UpsertPricing: %v", err)
	}
	if _, err := store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:           true,
		BotToken:          "123:TOK",
		AdminChatID:       "88",
		NotifyWarnTarget:  "admin",
		PoolLowThresholds: "50,20,10",
		SilentStartHour:   0,
		SilentEndHour:     0,
	}); err != nil {
		t.Fatalf("UpdateTelegramConfig: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-30 * time.Minute)
	disp := &personalCaptureDispatcher{}
	eng := New(store, DefaultLocation(), disp)
	eng.SetNowFunc(func() time.Time { return t0 })

	// Cycle 1: spend $400 (m1) + $100 (m2) = $500, remaining 20% -> effCap $625, m1 cap $312.50 (128% critical).
	if _, err := store.InsertUsageEvents(cp.ID, m1.ID, []scanner.UsageRecord{
		{SessionHash: "cool000000000001", StepIndex: 1, CreatedAt: t0.Add(-5 * time.Minute).Format(time.RFC3339), Model: "gemini-cd-100", OutputTokens: 4_000_000},
	}, t0); err != nil {
		t.Fatalf("insert m1 cycle1: %v", err)
	}
	if _, err := store.InsertUsageEvents(cp.ID, m2.ID, []scanner.UsageRecord{
		{SessionHash: "cool000000000002", StepIndex: 1, CreatedAt: t0.Add(-5 * time.Minute).Format(time.RFC3339), Model: "gemini-cd-100", OutputTokens: 1_000_000},
	}, t0); err != nil {
		t.Fatalf("insert m2 cycle1: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "gemini-5h",
		RemainingFraction: 0.20,
		ResetTime:         t0.Add(2 * time.Hour).Format(time.RFC3339),
		ObservedAt:        t0.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m1.ID); err != nil {
		t.Fatalf("seed cycle1 snapshot: %v", err)
	}

	if _, err := eng.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("CheckAndAlert cycle1: %v", err)
	}
	wantLowKey := "pool_low_watermark:gemini:5h:20"
	wantQuotaKey := fmt.Sprintf("member_window_quota:%d:gemini:5h:critical", m1.ID)
	countKey := func(k string) int {
		n := 0
		for _, a := range disp.teamAlerts {
			if a.RuleKey == k {
				n++
			}
		}
		return n
	}
	if countKey(wantLowKey) != 1 || countKey(wantQuotaKey) != 1 {
		t.Fatalf("expected both alerts once in cycle1, got %+v", disp.teamAlerts)
	}

	// Same cycle 10m later: cooldown must suppress both alerts.
	t1 := t0.Add(10 * time.Minute)
	eng.SetNowFunc(func() time.Time { return t1 })
	if _, err := eng.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("CheckAndAlert cycle1 repeat: %v", err)
	}
	if countKey(wantLowKey) != 1 || countKey(wantQuotaKey) != 1 {
		t.Fatalf("expected cooldown suppression in same cycle, got %+v", disp.teamAlerts)
	}

	// Cycle 2 (only 20m after cycle 1, well inside 6h/60m cooldowns): reset anchor + new low snapshot + spend must re-alert!
	t2 := t0.Add(20 * time.Minute)
	cycle2Reset := t2.Add(4*time.Hour + 50*time.Minute)
	eng.SetNowFunc(func() time.Time { return t2 })
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "gemini-5h",
		RemainingFraction: 1.0,
		ResetTime:         cycle2Reset.Format(time.RFC3339),
		ObservedAt:        t2.Add(-2 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceManual, 0, storage.QuotaSnapshotUpsertOptions{ForceResetAnchor: true}); err != nil {
		t.Fatalf("reset cycle2 anchor: %v", err)
	}
	if _, err := store.InsertUsageEvents(cp.ID, m1.ID, []scanner.UsageRecord{
		{SessionHash: "cool000000000003", StepIndex: 1, CreatedAt: t2.Add(-90 * time.Second).Format(time.RFC3339), Model: "gemini-cd-100", OutputTokens: 4_000_000},
	}, t2); err != nil {
		t.Fatalf("insert m1 cycle2: %v", err)
	}
	if _, err := store.InsertUsageEvents(cp.ID, m2.ID, []scanner.UsageRecord{
		{SessionHash: "cool000000000004", StepIndex: 1, CreatedAt: t2.Add(-90 * time.Second).Format(time.RFC3339), Model: "gemini-cd-100", OutputTokens: 1_000_000},
	}, t2); err != nil {
		t.Fatalf("insert m2 cycle2: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "gemini-5h",
		RemainingFraction: 0.20,
		ResetTime:         cycle2Reset.Format(time.RFC3339),
		ObservedAt:        t2.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m1.ID); err != nil {
		t.Fatalf("seed cycle2 snapshot: %v", err)
	}
	if _, err := eng.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("CheckAndAlert cycle2: %v", err)
	}
	if countKey(wantLowKey) != 2 || countKey(wantQuotaKey) != 2 {
		t.Fatalf("expected cycle2 alerts to bypass cycle1 cooldown, got low=%d quota=%d alerts=%+v",
			countKey(wantLowKey), countKey(wantQuotaKey), disp.teamAlerts)
	}
}

// blockingDispatcher 在首次投递时阻塞，用于验证官方重置通知参与车队退役排空。
type blockingDispatcher struct {
	entered chan struct{}
	release chan struct{}
	mu      sync.Mutex
	sent    int
}

func (b *blockingDispatcher) SendAlert(_ PendingAlert) (bool, bool, error) {
	b.mu.Lock()
	b.sent++
	b.mu.Unlock()
	if b.entered != nil {
		select {
		case b.entered <- struct{}{}:
		default:
		}
	}
	<-b.release
	return true, false, nil
}

func TestNotifyPoolOfficialResetJoinsRetirementDrain(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("退役排空通知车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	if _, err := store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    "123:TOK",
		AdminChatID: "77",
	}); err != nil {
		t.Fatalf("UpdateTelegramConfig: %v", err)
	}

	now := time.Date(2026, 12, 29, 4, 0, 0, 0, time.UTC)
	disp := &blockingDispatcher{entered: make(chan struct{}, 1), release: make(chan struct{})}
	eng := New(store, DefaultLocation(), disp)
	eng.SetNowFunc(func() time.Time { return now })

	notifyDone := make(chan struct{})
	go func() {
		defer close(notifyDone)
		eng.NotifyPoolOfficialReset(cp.ID, "gemini-weekly", 26.0, 99.0, now.Add(-time.Minute).Format(time.RFC3339Nano))
	}()

	select {
	case <-disp.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("NotifyPoolOfficialReset did not reach dispatcher")
	}

	retired := make(chan struct{})
	go func() {
		eng.RetireCarpool(cp.ID)
		close(retired)
	}()

	select {
	case <-retired:
		t.Fatal("RetireCarpool returned while official-reset dispatch was blocked")
	case <-time.After(200 * time.Millisecond):
	}

	close(disp.release)

	select {
	case <-retired:
	case <-time.After(5 * time.Second):
		t.Fatal("RetireCarpool did not drain after dispatch released")
	}
	select {
	case <-notifyDone:
	case <-time.After(5 * time.Second):
		t.Fatal("NotifyPoolOfficialReset did not finish after release")
	}

	// 退役后再次通知必须被 acquireActiveCarpool 拒绝，不得新增投递。
	eng.NotifyPoolOfficialReset(cp.ID, "gemini-weekly", 26.0, 99.0, now.Add(-time.Minute).Format(time.RFC3339Nano))
	disp.mu.Lock()
	got := disp.sent
	disp.mu.Unlock()
	if got != 1 {
		t.Fatalf("expected exactly 1 dispatch after retirement, got %d", got)
	}
}

func TestDynamicCapacityEstimatorBlendingCouplingAndSnapshotBeforeReset(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("动态容量估计车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "dyn@example.com", "Dyn", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(5 * 24 * time.Hour)
	// Custom price: 1M output tokens = $100.
	if _, err := store.UpsertPricing(cp.ID, pricing.ModelPrice{
		ModelPattern: "claude-dyn-100", MatchType: "exact", Pool: pricing.PoolClaudeGPT, OutputPrice: 100, Enabled: true,
	}); err != nil {
		t.Fatalf("UpsertPricing: %v", err)
	}
	// Spent = $32 (0.32M output tokens).
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "dyncap0000000001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "claude-dyn-100", OutputTokens: 320_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}
	// 3.2% used => liveCap = $32 / 0.032 = $1000.
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.968, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert 3.2%%: %v", err)
	}

	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })

	// 1. Cold start at 3.2% => estimated / early, today (/7) and 30d (*30/7) coupled, EvaluateCarpool strictly read-only.
	preRows, err := store.ListPoolSettings(cp.ID)
	if err != nil || len(preRows) != 2 {
		t.Fatalf("expected 2 seeded pool_settings rows before EvaluateCarpool, got len=%d err=%v rows=%+v", len(preRows), err, preRows)
	}
	rep1, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}
	p7 := rep1.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	pToday := rep1.AllPoolSummaries[pricing.PoolClaudeGPT]["today"]
	p30 := rep1.AllPoolSummaries[pricing.PoolClaudeGPT]["30d"]
	if p7.CapSource != "estimated" || p7.CapConfidence != "early" || math.Abs(p7.EffectiveCapUSD-1000) > 0.1 || math.Abs(p7.CalibratedSamplePct-3.2) > 0.01 {
		t.Fatalf("expected cold start early estimate $1000 (3.2%%), got %+v", p7)
	}
	if pToday.CapSource != "estimated" || math.Abs(pToday.EffectiveCapUSD-(1000.0/7.0)) > 0.1 {
		t.Fatalf("expected today coupled /7, got %+v", pToday)
	}
	if p30.CapSource != "estimated" || math.Abs(p30.EffectiveCapUSD-(1000.0*30.0/7.0)) > 0.2 {
		t.Fatalf("expected 30d coupled *30/7, got %+v", p30)
	}
	// Verify EvaluateCarpool wrote nothing to pool_settings.
	postRows, err := store.ListPoolSettings(cp.ID)
	if err != nil || len(postRows) != 2 {
		t.Fatalf("expected 2 pool_settings rows after EvaluateCarpool, got len=%d err=%v rows=%+v", len(postRows), err, postRows)
	}
	preByPool := make(map[string]storage.PoolSetting, len(preRows))
	for _, r := range preRows {
		preByPool[r.Pool] = r
	}
	for _, post := range postRows {
		pre, ok := preByPool[post.Pool]
		if !ok {
			t.Fatalf("unexpected pool %s after EvaluateCarpool", post.Pool)
		}
		if post.Cap5hCalibrated != 0 || post.Cap7dCalibrated != 0 ||
			post.Cap5hPrevCalibrated != 0 || post.Cap7dPrevCalibrated != 0 ||
			post.Cap5hCalibratedCycle != "" || post.Cap7dCalibratedCycle != "" ||
			post.UpdatedAt != pre.UpdatedAt {
			t.Fatalf("EvaluateCarpool must be strictly read-only: pre=%+v post=%+v", pre, post)
		}
	}

	// 2. With historical baseline $2000 from prior cycle, 3.2% blends with w = 0.032/(0.032+0.05) = 0.39024...
	if err := store.RecordCalibratedPoolCap(cp.ID, pricing.PoolClaudeGPT, "7d", "prior-cycle", 2000, 0.20); err != nil {
		t.Fatalf("seed prior baseline: %v", err)
	}
	rep2, _ := eng.EvaluateCarpool(cp.ID, "7d")
	p7Blend := rep2.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	w32 := 0.032 / (0.032 + 0.05)
	wantBlend := (1-w32)*2000 + w32*1000
	if p7Blend.CapSource != "estimated" || p7Blend.CapConfidence != "blended" || math.Abs(p7Blend.EffectiveCapUSD-wantBlend) > 0.5 || math.Abs(p7Blend.LearnedCapUSD-2000) > 0.01 {
		t.Fatalf("expected blended %.2f with learned 2000, got %+v", wantBlend, p7Blend)
	}

	// 3. Extreme spike at 3.2% is clamped to [0.2x, 5.0x] of historical baseline ($2000 -> max $10000).
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "dyncap0000000002", StepIndex: 1, CreatedAt: now.Add(-5 * time.Minute).Format(time.RFC3339), Model: "claude-dyn-100", OutputTokens: 10_000_000},
	}, now); err != nil {
		t.Fatalf("insert spike event: %v", err)
	}
	repSpike, _ := eng.EvaluateCarpool(cp.ID, "7d")
	p7Spike := repSpike.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	wantSpike := (1-w32)*2000 + w32*10000
	if math.Abs(p7Spike.EffectiveCapUSD-wantSpike) > 1.0 {
		t.Fatalf("expected extreme spike clamped to 5x ($%.2f), got %+v", wantSpike, p7Spike)
	}

	// 4. < 1% post-reset retains historical baseline (estimated/historical).
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.995, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-30 * time.Second).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("upsert 0.5%%: %v", err)
	}
	repHist, _ := eng.EvaluateCarpool(cp.ID, "7d")
	p7Hist := repHist.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	if p7Hist.CapSource != "estimated" || p7Hist.CapConfidence != "historical" || math.Abs(p7Hist.EffectiveCapUSD-2000) > 0.01 {
		t.Fatalf("expected historical fallback $2000, got %+v", p7Hist)
	}

	// 5. 5%-15% blend vs >= 15% pure live & >= 2.5x plan jump at >= 15%.
	cp2, _, _ := store.CreateCarpool("融合与跳变车队", 4)
	m2, _, _ := store.CreateMember(cp2.ID, "jump@example.com", "Jump", "", "", storage.RoleMember, 1, -1, -1)
	_, _ = store.UpsertPricing(cp2.ID, pricing.ModelPrice{
		ModelPattern: "gem-dyn-100", MatchType: "exact", Pool: pricing.PoolGemini, OutputPrice: 100, Enabled: true,
	})
	_ = store.RecordCalibratedPoolCap(cp2.ID, pricing.PoolGemini, "7d", "old-cycle", 2000, 0.20)
	// $240 spent at 10% used => liveCap = $2400. w(0.10) = 0.75 => 0.25*2000 + 0.75*2400 = $2300.
	_, _ = store.InsertUsageEvents(cp2.ID, m2.ID, []scanner.UsageRecord{
		{SessionHash: "dynjump000000001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "gem-dyn-100", OutputTokens: 2_400_000},
	}, now)
	_ = store.UpsertQuotaSnapshotContext(context.Background(), cp2.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.90, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m2.ID)
	repMid, _ := eng.EvaluateCarpool(cp2.ID, "7d")
	g7Mid := repMid.AllPoolSummaries[pricing.PoolGemini]["7d"]
	if g7Mid.CapSource != "calibrated" || g7Mid.CapConfidence != "blended" || math.Abs(g7Mid.EffectiveCapUSD-2300) > 0.5 {
		t.Fatalf("expected 10%% blended $2300, got %+v", g7Mid)
	}
	// Snapshot before manual reset persists $2400 liveCap blended into EMA (0.35*2000 + 0.65*2400 = 2260).
	eng.SnapshotCalibratedCapsBeforeReset(cp2.ID)
	psAfterSnap, err := store.ListPoolSettings(cp2.ID)
	if err != nil || len(psAfterSnap) != 2 {
		t.Fatalf("expected 2 pool_settings rows after snapshot, got len=%d err=%v rows=%+v", len(psAfterSnap), err, psAfterSnap)
	}
	var gemSnap, claSnap storage.PoolSetting
	var hasGem, hasCla bool
	for _, r := range psAfterSnap {
		if r.Pool == pricing.PoolGemini {
			gemSnap = r
			hasGem = true
		} else if r.Pool == pricing.PoolClaudeGPT {
			claSnap = r
			hasCla = true
		}
	}
	if !hasGem || !hasCla {
		t.Fatalf("expected both gemini and claude_gpt rows, got %+v", psAfterSnap)
	}
	if math.Abs(gemSnap.Cap7dCalibrated-2260) > 0.5 || math.Abs(gemSnap.Cap7dPrevCalibrated-2000) > 0.5 {
		t.Fatalf("expected SnapshotCalibratedCapsBeforeReset to persist gemini EMA 2260, got %+v", gemSnap)
	}
	if claSnap.Cap5hCalibrated != 0 || claSnap.Cap7dCalibrated != 0 || claSnap.Cap5hPrevCalibrated != 0 || claSnap.Cap7dPrevCalibrated != 0 || claSnap.Cap5hCalibratedCycle != "" || claSnap.Cap7dCalibratedCycle != "" {
		t.Fatalf("expected claude_gpt row untouched after gemini snapshot, got %+v", claSnap)
	}
	// Now jump liveCap to $6000 (>= 2.5x * 2000) at 20% used => pure live $6000.
	_, _ = store.InsertUsageEvents(cp2.ID, m2.ID, []scanner.UsageRecord{
		{SessionHash: "dynjump000000002", StepIndex: 1, CreatedAt: now.Add(-5 * time.Minute).Format(time.RFC3339), Model: "gem-dyn-100", OutputTokens: 9_600_000},
	}, now)
	_ = store.UpsertQuotaSnapshotContext(context.Background(), cp2.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.80, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-30 * time.Second).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m2.ID)
	repJump, _ := eng.EvaluateCarpool(cp2.ID, "7d")
	g7Jump := repJump.AllPoolSummaries[pricing.PoolGemini]["7d"]
	if g7Jump.CapSource != "calibrated" || g7Jump.CapConfidence != "live" || math.Abs(g7Jump.EffectiveCapUSD-6000) > 0.5 {
		t.Fatalf("expected >=15%% plan jump to pure live $6000, got %+v", g7Jump)
	}
}

func Test30dLedgerWeeklyTo5hCascadeAndEarlyAlertSuppression(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("30d纯账单与7d级联5h", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "ledger30d@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	if _, err := store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    "123:TOK",
		AdminChatID: "77",
	}); err != nil {
		t.Fatalf("UpdateTelegramConfig: %v", err)
	}
	if _, err := store.UpsertPricing(cp.ID, pricing.ModelPrice{
		ModelPattern: "claude-test-100", MatchType: "exact", Pool: pricing.PoolClaudeGPT, OutputPrice: 100, Enabled: true,
	}); err != nil {
		t.Fatalf("UpsertPricing: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(5 * 24 * time.Hour)

	// 1. Pre-reset spend $250 exceeds default 30d ref cap ($200) and 7d cap ($50).
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "f30pre0000000001", StepIndex: 1, CreatedAt: now.Add(-2 * time.Hour).Format(time.RFC3339), Model: "claude-test-100", OutputTokens: 2_500_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents pre: %v", err)
	}
	// Weekly official_refill (without any 5h snapshot row) cascades to 5h via guard fallback while keeping 30d intact.
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.25, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-90 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("seed 3p-weekly: %v", err)
	}
	refillRes, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.99, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-60 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID, storage.QuotaSnapshotUpsertOptions{})
	if err != nil || !refillRes.AutoResetTriggered {
		t.Fatalf("expected 3p-weekly refill, res=%+v err=%v", refillRes, err)
	}

	disp := &personalCaptureDispatcher{}
	eng := New(store, DefaultLocation(), disp)
	eng.SetNowFunc(func() time.Time { return now })

	rep, err := eng.EvaluateCarpool(cp.ID, "30d")
	if err != nil {
		t.Fatalf("EvaluateCarpool 30d: %v", err)
	}
	p30 := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["30d"]
	p5h := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["5h"]
	if math.Abs(p30.SpentUSD-250) > 0.01 || p30.CycleResetAt != "" || p30.HasOfficialSnapshot {
		t.Fatalf("expected 30d full spend $250 preserved without reset, got %+v", p30)
	}
	if math.Abs(p5h.SpentUSD) > 0.01 || p5h.CycleResetAt == "" || p5h.HasOfficialSnapshot {
		t.Fatalf("expected 5h fallback zeroed on weekly refill without fake snapshot, got %+v", p5h)
	}
	for _, q := range rep.Members[0].Quotas {
		if q.WindowKey == "30d" && q.Status != "ok" {
			t.Fatalf("30d member quota status must always be ok, got %+v", q)
		}
	}
	if _, err := eng.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("CheckAndAlert after reset: %v", err)
	}
	for _, a := range disp.teamAlerts {
		if containsSubstr(a.RuleKey, "member_window_quota:") && containsSubstr(a.RuleKey, ":30d:") {
			t.Fatalf("must never emit 30d quota alert, got %+v", a)
		}
	}

	// 2. When a 5h snapshot row exists, weekly refill cascades at storage level and zeroes 5h.
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "f30gem0000000001", StepIndex: 1, CreatedAt: now.Add(-2 * time.Hour).Format(time.RFC3339), Model: "gemini-4-carbon", OutputTokens: 1_000_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents gemini: %v", err)
	}
	_ = store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-5h", RemainingFraction: 0.85, ResetTime: now.Add(3 * time.Hour).Format(time.RFC3339), ObservedAt: now.Add(-90 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID)
	_ = store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.25, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-90 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID)
	_, err = store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.99, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-60 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID, storage.QuotaSnapshotUpsertOptions{})
	if err != nil {
		t.Fatalf("gemini-weekly refill: %v", err)
	}
	repGem, _ := eng.EvaluateCarpool(cp.ID, "30d")
	gem30 := repGem.AllPoolSummaries[pricing.PoolGemini]["30d"]
	gem5h := repGem.AllPoolSummaries[pricing.PoolGemini]["5h"]
	if math.Abs(gem30.SpentUSD-60) > 0.01 || gem30.CycleResetAt != "" {
		t.Fatalf("weekly refill must not reset gemini 30d spend ($60), got %+v", gem30)
	}
	if math.Abs(gem5h.SpentUSD) > 0.01 || gem5h.CycleResetAt == "" {
		t.Fatalf("weekly refill must cascade to existing gemini-5h row, got %+v", gem5h)
	}

	// 3. Manual SetPool30dCycleResetContext truncates 30d spend and expires after 30 days.
	if _, err := store.SetPool30dCycleResetContext(context.Background(), cp.ID, pricing.PoolGemini, now.Add(-10*time.Minute), storage.QuotaResetReasonManual); err != nil {
		t.Fatalf("SetPool30dCycleResetContext: %v", err)
	}
	repMan, _ := eng.EvaluateCarpool(cp.ID, "30d")
	if m30 := repMan.AllPoolSummaries[pricing.PoolGemini]["30d"]; m30.CycleResetAt == "" || math.Abs(m30.SpentUSD) > 0.01 {
		t.Fatalf("expected manual 30d reset to zero gemini 30d spend, got %+v", m30)
	}
	eng.SetNowFunc(func() time.Time { return now.Add(31 * 24 * time.Hour) })
	repExp, _ := eng.EvaluateCarpool(cp.ID, "30d")
	if repExp.AllPoolSummaries[pricing.PoolGemini]["30d"].CycleResetAt != "" {
		t.Fatalf("expected manual 30d anchor expired after 31d, got %+v", repExp.AllPoolSummaries[pricing.PoolGemini]["30d"])
	}

	// 4. Cold-start early confidence (1%-5%) suppresses 7d alerts; >=5% calibrated fires 7d critical alert while NEVER emitting 30d alert.
	cpEarly, _, _ := store.CreateCarpool("Early告警抑制车队", 4)
	mEarly, _, _ := store.CreateMember(cpEarly.ID, "early@example.com", "Eve", "", "", storage.RoleMember, 1, -1, -1)
	if _, err := store.UpdateTelegramConfig(cpEarly.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    "123:TOK",
		AdminChatID: "77",
	}); err != nil {
		t.Fatalf("UpdateTelegramConfig early: %v", err)
	}
	if err := store.SetMemberQuotaOverrides(cpEarly.ID, mEarly.ID, []storage.MemberQuotaOverride{
		{Pool: pricing.PoolClaudeGPT, WindowKey: "7d", QuotaPct: 3.0},
		{Pool: pricing.PoolClaudeGPT, WindowKey: "30d", QuotaPct: 0.5},
	}); err != nil {
		t.Fatalf("SetMemberQuotaOverrides: %v", err)
	}
	_, _ = store.UpsertPricing(cpEarly.ID, pricing.ModelPrice{
		ModelPattern: "claude-early-100", MatchType: "exact", Pool: pricing.PoolClaudeGPT, OutputPrice: 100, Enabled: true,
	})
	_, _ = store.InsertUsageEvents(cpEarly.ID, mEarly.ID, []scanner.UsageRecord{
		{SessionHash: "early00000000001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "claude-early-100", OutputTokens: 320_000}, // $32
	}, now)
	_ = store.UpsertQuotaSnapshotContext(context.Background(), cpEarly.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.968, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-2 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, mEarly.ID)

	dispEarly := &personalCaptureDispatcher{}
	engEarly := New(store, DefaultLocation(), dispEarly)
	engEarly.SetNowFunc(func() time.Time { return now })
	repEarly, _ := engEarly.EvaluateCarpool(cpEarly.ID, "7d")
	if repEarly.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"].CapConfidence != "early" {
		t.Fatalf("expected early confidence on 7d, got %+v", repEarly.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"])
	}
	if _, err := engEarly.CheckAndAlert(cpEarly.ID); err != nil {
		t.Fatalf("CheckAndAlert early: %v", err)
	}
	for _, a := range dispEarly.teamAlerts {
		if containsSubstr(a.RuleKey, "member_window_quota:") &&
			(containsSubstr(a.RuleKey, ":7d:") || containsSubstr(a.RuleKey, ":30d:")) {
			t.Fatalf("must suppress 7d/30d member_window_quota while CapConfidence==early, got %+v", a)
		}
	}

	// Cross 5% threshold -> live calibrated cap ($60 / 0.06 = $1000) -> 7d alert fires, 30d alert NEVER fires.
	_, _ = store.InsertUsageEvents(cpEarly.ID, mEarly.ID, []scanner.UsageRecord{
		{SessionHash: "early00000000002", StepIndex: 1, CreatedAt: now.Add(-5 * time.Minute).Format(time.RFC3339), Model: "claude-early-100", OutputTokens: 280_000}, // +$28 = $60
	}, now)
	_ = store.UpsertQuotaSnapshotContext(context.Background(), cpEarly.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.94, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, mEarly.ID)
	if _, err := engEarly.CheckAndAlert(cpEarly.ID); err != nil {
		t.Fatalf("CheckAndAlert calibrated: %v", err)
	}
	want7dKey := fmt.Sprintf("member_window_quota:%d:claude_gpt:7d:critical", mEarly.ID)
	saw7d := false
	for _, a := range dispEarly.teamAlerts {
		if a.RuleKey == want7dKey {
			saw7d = true
		}
		if containsSubstr(a.RuleKey, "member_window_quota:") && containsSubstr(a.RuleKey, ":30d:") {
			t.Fatalf("must never emit 30d quota alert even after calibration, got %+v", a)
		}
	}
	if !saw7d {
		t.Fatalf("expected calibrated 7d alert %s, got %+v", want7dKey, dispEarly.teamAlerts)
	}
}

func TestShareWeightNonUnitNormalization(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	// Case 1: weights 2 and 6 -> 25% / 75%
	cp1, _, err := store.CreateCarpool("非1权重2比6", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp1: %v", err)
	}
	m1, _, err := store.CreateMember(cp1.ID, "w1@example.com", "W1", "", "", storage.RoleMember, 2, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m1: %v", err)
	}
	m2, _, err := store.CreateMember(cp1.ID, "w2@example.com", "W2", "", "", storage.RoleMember, 6, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m2: %v", err)
	}

	eng := New(store, DefaultLocation(), nil)
	rep1, err := eng.EvaluateCarpool(cp1.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool cp1: %v", err)
	}
	effGem := rep1.AllPoolSummaries[pricing.PoolGemini]["7d"].EffectiveCapUSD
	checkQuota := func(rep *EvaluationReport, memberID int64, wantPct float64, wantPoolCap float64) {
		t.Helper()
		for _, me := range rep.Members {
			if me.Member.ID != memberID {
				continue
			}
			for _, q := range me.Quotas {
				if q.Pool == pricing.PoolGemini && q.WindowKey == "7d" {
					if q.QuotaSource != "weight" {
						t.Fatalf("member %d expected quota_source=weight, got %q", memberID, q.QuotaSource)
					}
					if math.Abs(q.QuotaPct-wantPct) > 0.01 {
						t.Fatalf("member %d expected quota_pct=%.2f, got %.2f", memberID, wantPct, q.QuotaPct)
					}
					wantCap := wantPoolCap * (wantPct / 100.0)
					if math.Abs(q.CapUSD-wantCap) > 0.05 {
						t.Fatalf("member %d expected cap_usd=%.2f, got %.2f", memberID, wantCap, q.CapUSD)
					}
					return
				}
			}
		}
		t.Fatalf("member %d gemini 7d quota not found", memberID)
	}
	checkQuota(rep1, m1.ID, 25.0, effGem)
	checkQuota(rep1, m2.ID, 75.0, effGem)

	// Case 2: both weights 2 -> 50% / 50% (previously amplified to 100% / 100%)
	cp2, _, err := store.CreateCarpool("非1等权2比2", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp2: %v", err)
	}
	a1, _, err := store.CreateMember(cp2.ID, "eq1@example.com", "EQ1", "", "", storage.RoleMember, 2, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember a1: %v", err)
	}
	a2, _, err := store.CreateMember(cp2.ID, "eq2@example.com", "EQ2", "", "", storage.RoleMember, 2, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember a2: %v", err)
	}
	rep2, err := eng.EvaluateCarpool(cp2.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool cp2: %v", err)
	}
	effGem2 := rep2.AllPoolSummaries[pricing.PoolGemini]["7d"].EffectiveCapUSD
	checkQuota(rep2, a1.ID, 50.0, effGem2)
	checkQuota(rep2, a2.ID, 50.0, effGem2)
}

func TestNotifyPoolOfficialResetDetailedSkipped5hMessage(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("跳过5h级联通知车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	if _, err := store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    "123:TOK",
		AdminChatID: "77",
	}); err != nil {
		t.Fatalf("UpdateTelegramConfig: %v", err)
	}

	now := time.Date(2026, 12, 29, 4, 0, 0, 0, time.UTC)
	disp := &personalCaptureDispatcher{}
	eng := New(store, DefaultLocation(), disp)
	eng.SetNowFunc(func() time.Time { return now })

	eng.NotifyPoolOfficialResetDetailed(cp.ID, "3p-weekly", 30.0, 99.0, now.Add(-time.Minute).Format(time.RFC3339Nano), true)
	if len(disp.teamAlerts) != 1 {
		t.Fatalf("expected 1 team alert, got %d", len(disp.teamAlerts))
	}
	if !containsSubstr(disp.teamAlerts[0].Message, "5h 未回满保持原统计") {
		t.Fatalf("expected skipped 5h notice text, got %q", disp.teamAlerts[0].Message)
	}
}

func TestDisabledMemberQuotaSemantics(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	store.SetNowFunc(func() time.Time { return now })

	cp, _, err := store.CreateCarpool("禁用语义测试车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	mActive, _, err := store.CreateMember(cp.ID, "active@example.com", "Active", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember active: %v", err)
	}
	mDisabled, _, err := store.CreateMember(cp.ID, "disabled@example.com", "Disabled", "", "", storage.RoleMember, 2, 40, 50)
	if err != nil {
		t.Fatalf("CreateMember disabled: %v", err)
	}

	// Explicit override on disabled member must still be overridden by !Enabled -> 0% / "disabled".
	if err := store.SetMemberQuotaOverrides(cp.ID, mDisabled.ID, []storage.MemberQuotaOverride{
		{Pool: pricing.PoolGemini, WindowKey: "7d", QuotaPct: 60},
		{Pool: pricing.PoolClaudeGPT, WindowKey: "7d", QuotaPct: 60},
		{Pool: pricing.PoolClaudeGPT, WindowKey: "5h", QuotaPct: 60},
	}); err != nil {
		t.Fatalf("SetMemberQuotaOverrides: %v", err)
	}

	// Historical spend on disabled member (claude-opus-5-5: 1M output = $20, exceeds 5h/7d thresholds on any normal share).
	if _, err := store.InsertUsageEvents(cp.ID, mDisabled.ID, []scanner.UsageRecord{
		{
			SessionHash:  "dis1000000000001",
			StepIndex:    1,
			CreatedAt:    now.Add(-10 * time.Minute).Format(time.RFC3339),
			Model:        "claude-opus-5-5",
			OutputTokens: 1_000_000,
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents disabled: %v", err)
	}
	// Active member spend ($10).
	if _, err := store.InsertUsageEvents(cp.ID, mActive.ID, []scanner.UsageRecord{
		{
			SessionHash:  "act1000000000001",
			StepIndex:    1,
			CreatedAt:    now.Add(-10 * time.Minute).Format(time.RFC3339),
			Model:        "claude-opus-5-5",
			OutputTokens: 500_000,
		},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents active: %v", err)
	}

	// Pool-level rule that would trigger warn/critical on disabled member ($20 / $50 = 40% >= 10% limit).
	if _, err := store.CreateLimitRule(cp.ID, storage.LimitRule{
		Name:            "禁用成员测试规则",
		Pool:            pricing.PoolClaudeGPT,
		WindowType:      "rolling",
		WindowSeconds:   86400,
		Basis:           "pool",
		ReferenceWindow: "7d",
		WarnPct:         5,
		LimitPct:        10,
		CooldownMinutes: 30,
		Enabled:         true,
	}); err != nil {
		t.Fatalf("CreateLimitRule: %v", err)
	}

	// Disable the member while preserving overrides, share_pct, and historical usage.
	if _, err := store.UpdateMember(cp.ID, mDisabled.ID, storage.MemberUpdateInput{
		Name:           mDisabled.Name,
		Role:           mDisabled.Role,
		ShareWeight:    mDisabled.ShareWeight,
		ShareGeminiPct: 40,
		Share3PPct:     50,
		Enabled:        false,
	}); err != nil {
		t.Fatalf("UpdateMember disable: %v", err)
	}

	disp := &captureDispatcher{}
	eng := New(store, DefaultLocation(), disp)
	eng.SetNowFunc(func() time.Time { return now })

	rep, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}

	var evalActive, evalDisabled *MemberEvaluation
	for i := range rep.Members {
		switch rep.Members[i].Member.ID {
		case mActive.ID:
			evalActive = &rep.Members[i]
		case mDisabled.ID:
			evalDisabled = &rep.Members[i]
		}
	}
	if evalActive == nil || evalDisabled == nil {
		t.Fatalf("expected both active and disabled members in evaluation report")
	}
	if evalDisabled.ShareBenchmarkPct != 0 {
		t.Fatalf("expected disabled ShareBenchmarkPct=0, got %v", evalDisabled.ShareBenchmarkPct)
	}
	if evalActive.ShareBenchmarkPct != 100 {
		t.Fatalf("expected active ShareBenchmarkPct=100, got %v", evalActive.ShareBenchmarkPct)
	}
	for _, q := range evalDisabled.Quotas {
		if q.QuotaPct != 0 || q.QuotaSource != "disabled" || q.CapUSD != 0 || q.Status != "ok" {
			t.Fatalf("disabled member quota must be 0/disabled/0/ok, got %+v", q)
		}
	}
	for _, rs := range evalDisabled.RuleStatuses {
		if rs.Status != "ok" {
			t.Fatalf("disabled member rule status must be ok, got %+v", rs)
		}
	}

	// Historical spend must remain included in pool summary and team share reconciliation.
	claudeSummary := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	if math.Abs(claudeSummary.SpentUSD-30.0) > 0.01 {
		t.Fatalf("expected claude pool spent=$30 including disabled historical spend, got %.2f", claudeSummary.SpentUSD)
	}
	if math.Abs((evalActive.TeamSharePct+evalDisabled.TeamSharePct)-100.0) > 0.05 {
		t.Fatalf("expected team share sum ~100%%, got %.2f + %.2f", evalActive.TeamSharePct, evalDisabled.TeamSharePct)
	}
}

func TestTwoPassQuotaAllocation(t *testing.T) {
	mk := func(id int64, enabled bool, w, gem, cla float64) storage.Member {
		return storage.Member{
			ID:             id,
			Enabled:        enabled,
			ShareWeight:    w,
			ShareGeminiPct: gem,
			Share3PPct:     cla,
		}
	}

	cases := []struct {
		name          string
		members       []storage.Member
		overrides     map[string]float64
		pool          string
		wk            string
		wantPct       map[int64]float64
		wantSrc       map[int64]string
		wantFixedSum  float64
		wantAutoRem   float64
		wantStatus    string
	}{
		{
			name:         "无人固定",
			members:      []storage.Member{mk(1, true, 1, -1, -1), mk(2, true, 1, -1, -1), mk(3, true, 1, -1, -1), mk(4, true, 1, -1, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 25, 2: 25, 3: 25, 4: 25},
			wantSrc:      map[int64]string{1: "weight", 2: "weight", 3: "weight", 4: "weight"},
			wantFixedSum: 0,
			wantAutoRem:  100,
			wantStatus:   "ok",
		},
		{
			name:         "部分固定小于100",
			members:      []storage.Member{mk(1, true, 1, 40, -1), mk(2, true, 1, -1, -1), mk(3, true, 1, -1, -1), mk(4, true, 1, -1, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 40, 2: 20, 3: 20, 4: 20},
			wantSrc:      map[int64]string{1: "share_pct", 2: "weight", 3: "weight", 4: "weight"},
			wantFixedSum: 40,
			wantAutoRem:  60,
			wantStatus:   "ok",
		},
		{
			name:         "部分固定带权重",
			members:      []storage.Member{mk(1, true, 1, 40, -1), mk(2, true, 2, -1, -1), mk(3, true, 1, -1, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 40, 2: 40, 3: 20},
			wantSrc:      map[int64]string{1: "share_pct", 2: "weight", 3: "weight"},
			wantFixedSum: 40,
			wantAutoRem:  60,
			wantStatus:   "ok",
		},
		{
			name:         "部分固定等于100",
			members:      []storage.Member{mk(1, true, 1, 60, -1), mk(2, true, 1, 40, -1), mk(3, true, 1, -1, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 60, 2: 40, 3: 0},
			wantSrc:      map[int64]string{1: "share_pct", 2: "share_pct", 3: "weight"},
			wantFixedSum: 100,
			wantAutoRem:  0,
			wantStatus:   "auto_exhausted",
		},
		{
			name:         "部分固定大于100",
			members:      []storage.Member{mk(1, true, 1, 70, -1), mk(2, true, 1, 50, -1), mk(3, true, 1, -1, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 70, 2: 50, 3: 0},
			wantSrc:      map[int64]string{1: "share_pct", 2: "share_pct", 3: "weight"},
			wantFixedSum: 120,
			wantAutoRem:  0,
			wantStatus:   "over_allocated",
		},
		{
			name:         "全员固定小于100",
			members:      []storage.Member{mk(1, true, 1, 30, -1), mk(2, true, 1, 30, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 30, 2: 30},
			wantSrc:      map[int64]string{1: "share_pct", 2: "share_pct"},
			wantFixedSum: 60,
			wantAutoRem:  40,
			wantStatus:   "under_allocated",
		},
		{
			name:         "全员固定等于100",
			members:      []storage.Member{mk(1, true, 1, 60, -1), mk(2, true, 1, 40, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 60, 2: 40},
			wantSrc:      map[int64]string{1: "share_pct", 2: "share_pct"},
			wantFixedSum: 100,
			wantAutoRem:  0,
			wantStatus:   "ok",
		},
		{
			name:         "全员固定大于100",
			members:      []storage.Member{mk(1, true, 1, 70, -1), mk(2, true, 1, 50, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 70, 2: 50},
			wantSrc:      map[int64]string{1: "share_pct", 2: "share_pct"},
			wantFixedSum: 120,
			wantAutoRem:  0,
			wantStatus:   "over_allocated",
		},
		{
			name:         "显式0%固定",
			members:      []storage.Member{mk(1, true, 1, 0, -1), mk(2, true, 1, 40, -1), mk(3, true, 1, -1, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 0, 2: 40, 3: 60},
			wantSrc:      map[int64]string{1: "share_pct", 2: "share_pct", 3: "weight"},
			wantFixedSum: 40,
			wantAutoRem:  60,
			wantStatus:   "ok",
		},
		{
			name:         "NaN权重混合正常权重",
			members:      []storage.Member{mk(1, true, math.NaN(), -1, -1), mk(2, true, 1, -1, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 0, 2: 100},
			wantSrc:      map[int64]string{1: "weight", 2: "weight"},
			wantFixedSum: 0,
			wantAutoRem:  100,
			wantStatus:   "ok",
		},
		{
			name:         "全员NaN和Inf权重兜底等权",
			members:      []storage.Member{mk(1, true, math.NaN(), -1, -1), mk(2, true, math.Inf(1), -1, -1)},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 50, 2: 50},
			wantSrc:      map[int64]string{1: "weight", 2: "weight"},
			wantFixedSum: 0,
			wantAutoRem:  100,
			wantStatus:   "ok",
		},
		{
			name:         "无启用成员",
			members:      []storage.Member{mk(1, false, 1, 50, 50), mk(2, false, 1, -1, -1)},
			overrides:    map[string]float64{"1|gemini|7d": 40},
			pool:         pricing.PoolGemini,
			wk:           "7d",
			wantPct:      map[int64]float64{1: 0, 2: 0},
			wantSrc:      map[int64]string{1: "disabled", 2: "disabled"},
			wantFixedSum: 0,
			wantAutoRem:  0,
			wantStatus:   "no_enabled_members",
		},
		{
			name:         "today复用7d覆写且排除禁用成员",
			members:      []storage.Member{mk(1, true, 1, -1, -1), mk(2, true, 1, -1, -1), mk(3, false, 1, 50, 50)},
			overrides:    map[string]float64{"1|claude_gpt|7d": 60, "3|claude_gpt|7d": 30},
			pool:         pricing.PoolClaudeGPT,
			wk:           "today",
			wantPct:      map[int64]float64{1: 60, 2: 40, 3: 0},
			wantSrc:      map[int64]string{1: "override", 2: "weight", 3: "disabled"},
			wantFixedSum: 60,
			wantAutoRem:  40,
			wantStatus:   "ok",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			allocs, sum := ComputePoolWindowAllocations(tc.members, tc.overrides, tc.pool, tc.wk)
			if sum.Status != tc.wantStatus {
				t.Fatalf("status=%q want %q (summary=%+v)", sum.Status, tc.wantStatus, sum)
			}
			if math.Abs(sum.FixedSumPct-tc.wantFixedSum) > 0.01 {
				t.Fatalf("fixed_sum_pct=%.2f want %.2f", sum.FixedSumPct, tc.wantFixedSum)
			}
			if math.Abs(sum.AutoRemainingPct-tc.wantAutoRem) > 0.01 {
				t.Fatalf("auto_remaining_pct=%.2f want %.2f", sum.AutoRemainingPct, tc.wantAutoRem)
			}
			for id, wp := range tc.wantPct {
				got := allocs[id]
				if math.Abs(got.Pct-wp) > 0.01 {
					t.Fatalf("member %d pct=%.4f want %.4f", id, got.Pct, wp)
				}
				if got.Source != tc.wantSrc[id] {
					t.Fatalf("member %d source=%q want %q", id, got.Source, tc.wantSrc[id])
				}
			}
			if sum.Status != "ok" && sum.Warning == "" {
				t.Fatalf("expected non-empty warning for status %q", sum.Status)
			}
		})
	}

	// End-to-end Engine verification: disabling fixed member re-allocates 100% across remaining enabled members.
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("两阶段测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	mA, _, err := store.CreateMember(cp.ID, "a@example.com", "A", "", "", storage.RoleMember, 1, 40, -1)
	if err != nil {
		t.Fatalf("CreateMember A: %v", err)
	}
	mB, _, err := store.CreateMember(cp.ID, "b@example.com", "B", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember B: %v", err)
	}
	mC, _, err := store.CreateMember(cp.ID, "c@example.com", "C", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember C: %v", err)
	}
	if err := store.SetMemberQuotaOverrides(cp.ID, mA.ID, []storage.MemberQuotaOverride{
		{Pool: pricing.PoolClaudeGPT, WindowKey: "7d", QuotaPct: 20},
	}); err != nil {
		t.Fatalf("SetMemberQuotaOverrides: %v", err)
	}

	eng := New(store, DefaultLocation(), &captureDispatcher{})
	rep1, err := eng.EvaluateCarpool(cp.ID, "today")
	if err != nil {
		t.Fatalf("EvaluateCarpool today: %v", err)
	}
	if len(rep1.AllocationSummaries) != 6 {
		t.Fatalf("expected 6 allocation summaries, got %d", len(rep1.AllocationSummaries))
	}
	findQuota := func(rep *EvaluationReport, mid int64, pool, wk string) MemberQuotaSummary {
		for _, me := range rep.Members {
			if me.Member.ID == mid {
				for _, q := range me.Quotas {
					if q.Pool == pool && q.WindowKey == wk {
						return q
					}
				}
			}
		}
		t.Fatalf("quota not found for member=%d pool=%s wk=%s", mid, pool, wk)
		return MemberQuotaSummary{}
	}
	if q := findQuota(rep1, mA.ID, pricing.PoolGemini, "7d"); math.Abs(q.QuotaPct-40) > 0.01 {
		t.Fatalf("expected A gemini 7d=40, got %+v", q)
	}
	if q := findQuota(rep1, mB.ID, pricing.PoolGemini, "7d"); math.Abs(q.QuotaPct-30) > 0.01 {
		t.Fatalf("expected B gemini 7d=30, got %+v", q)
	}
	if q := findQuota(rep1, mC.ID, pricing.PoolClaudeGPT, "today"); math.Abs(q.QuotaPct-40) > 0.01 {
		t.Fatalf("expected C claude today=40 (reusing 7d override A=20), got %+v", q)
	}

	if _, err := store.UpdateMember(cp.ID, mA.ID, storage.MemberUpdateInput{
		Name: mA.Name, Role: mA.Role, ShareWeight: 1, ShareGeminiPct: 40, Share3PPct: -1, Enabled: false,
	}); err != nil {
		t.Fatalf("UpdateMember disable A: %v", err)
	}
	rep2, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool after disable: %v", err)
	}
	if q := findQuota(rep2, mA.ID, pricing.PoolGemini, "7d"); q.QuotaPct != 0 || q.QuotaSource != "disabled" {
		t.Fatalf("expected disabled A=0/disabled, got %+v", q)
	}
	if q := findQuota(rep2, mB.ID, pricing.PoolGemini, "7d"); math.Abs(q.QuotaPct-50) > 0.01 {
		t.Fatalf("expected B re-allocated to 50%%, got %+v", q)
	}
	if q := findQuota(rep2, mC.ID, pricing.PoolGemini, "7d"); math.Abs(q.QuotaPct-50) > 0.01 {
		t.Fatalf("expected C re-allocated to 50%%, got %+v", q)
	}
}

func TestMinSensiblePoolCapUSDAndDirtyBaselineSelfHeal(t *testing.T) {
	cases := []struct {
		name   string
		wk     string
		refCap float64
		want   float64
	}{
		{"gemini 7d default", "7d", 2400, 30.0},
		{"gemini 5h default", "5h", 600, 10.0},
		{"3p 7d default", "7d", 50, 12.5},
		{"3p 5h default", "5h", 25, 6.25},
		{"small custom 7d", "7d", 20, 5.0},
		{"tiny custom floors at $1", "7d", 2, 1.0},
		{"zero refCap", "7d", 0, 1.0},
		{"negative refCap", "5h", -100, 1.0},
		{"NaN refCap", "7d", math.NaN(), 1.0},
		{"Inf refCap", "7d", math.Inf(1), 1.0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := MinSensiblePoolCapUSD(tc.wk, tc.refCap); math.Abs(got-tc.want) > 1e-9 {
				t.Fatalf("MinSensiblePoolCapUSD(%q, %v) = %v, want %v", tc.wk, tc.refCap, got, tc.want)
			}
		})
	}

	// 1. Live distorted estimate ($2.33 / 0.39 = $5.97 < $12.50 floor) falls back to reference and does not persist.
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("防压崩护栏", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "floor@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	if _, err := store.UpsertPricing(cp.ID, pricing.ModelPrice{
		ModelPattern: "claude-floor-100", MatchType: pricing.MatchTypeExact, Pool: pricing.PoolClaudeGPT, OutputPrice: 100, Enabled: true,
	}); err != nil {
		t.Fatalf("UpsertPricing: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(5 * 24 * time.Hour)
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "floor00000000001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "claude-floor-100", OutputTokens: 23_300}, // $2.33
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.61, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshotContext: %v", err)
	}

	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })
	rep, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool: %v", err)
	}
	c7 := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	c30 := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["30d"]
	cToday := rep.AllPoolSummaries[pricing.PoolClaudeGPT]["today"]
	if c7.CapSource != "reference" || math.Abs(c7.EffectiveCapUSD-50.0) > 0.01 {
		t.Fatalf("distorted live estimate must fall back to $50 reference, got %+v", c7)
	}
	if c30.CapSource != "reference" || math.Abs(c30.EffectiveCapUSD-200.0) > 0.01 {
		t.Fatalf("expected 30d kept at $200 reference, got %+v", c30)
	}
	if cToday.CapSource != "reference" || math.Abs(cToday.EffectiveCapUSD-(50.0/7.0)) > 0.01 {
		t.Fatalf("expected today kept at $50/7 reference, got %+v", cToday)
	}
	if _, err := eng.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("CheckAndAlert: %v", err)
	}
	psList, err := store.ListPoolSettings(cp.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings: %v", err)
	}
	for _, ps := range psList {
		if ps.Pool == pricing.PoolClaudeGPT && (ps.Cap7dCalibrated != 0 || ps.Cap7dCalibratedCycle != "") {
			t.Fatalf("distorted live estimate must not persist, got %+v", ps)
		}
	}

	// 2. Dirty baseline read-time self-heal from SQLite file.
	dbPath := filepath.Join(t.TempDir(), "dirty_baseline.db")
	stDirty, err := storage.OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore dirty: %v", err)
	}
	cpDirty, _, err := stDirty.CreateCarpool("脏库自愈", 4)
	if err != nil {
		t.Fatalf("CreateCarpool dirty: %v", err)
	}
	_ = stDirty.Close()

	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open dirty: %v", err)
	}
	if _, err := rawDB.Exec(`UPDATE pool_settings SET cap_7d_calibrated = 5.97, cap_7d_calibrated_cycle = 'bad-3p' WHERE carpool_id = ? AND pool = ?`, cpDirty.ID, pricing.PoolClaudeGPT); err != nil {
		_ = rawDB.Close()
		t.Fatalf("inject dirty 3p: %v", err)
	}
	if _, err := rawDB.Exec(`UPDATE pool_settings SET cap_7d_calibrated = 10.0, cap_7d_calibrated_cycle = 'bad-gem' WHERE carpool_id = ? AND pool = ?`, cpDirty.ID, pricing.PoolGemini); err != nil {
		_ = rawDB.Close()
		t.Fatalf("inject dirty gem: %v", err)
	}
	_ = rawDB.Close()

	stClean, err := storage.OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("reopen dirty db: %v", err)
	}
	defer stClean.Close()
	engClean := New(stClean, DefaultLocation(), nil)
	engClean.SetNowFunc(func() time.Time { return now })
	repClean, err := engClean.EvaluateCarpool(cpDirty.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool clean: %v", err)
	}
	if g7 := repClean.AllPoolSummaries[pricing.PoolGemini]["7d"]; g7.CapSource != "reference" || g7.LearnedCapUSD != 0 || math.Abs(g7.EffectiveCapUSD-2400.0) > 0.01 {
		t.Fatalf("expected dirty gemini learned cap ignored, got %+v", g7)
	}
	if p7 := repClean.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]; p7.CapSource != "reference" || p7.LearnedCapUSD != 0 || math.Abs(p7.EffectiveCapUSD-50.0) > 0.01 {
		t.Fatalf("expected dirty 3p learned cap ignored, got %+v", p7)
	}

	// 3. Google AI Pro ($40) under default Ultra $2400 reference cap remains valid and infers Pro plan name.
	cpPro, _, err := store.CreateCarpool("Pro兼容测试", 4)
	if err != nil {
		t.Fatalf("CreateCarpool pro: %v", err)
	}
	mPro, _, err := store.CreateMember(cpPro.ID, "pro@example.com", "Pro", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember pro: %v", err)
	}
	if _, err := store.UpsertPricing(cpPro.ID, pricing.ModelPrice{
		ModelPattern: "gemini-pro-100", MatchType: pricing.MatchTypeExact, Pool: pricing.PoolGemini, OutputPrice: 100, Enabled: true,
	}); err != nil {
		t.Fatalf("UpsertPricing pro: %v", err)
	}
	if _, err := store.InsertUsageEvents(cpPro.ID, mPro.ID, []scanner.UsageRecord{
		{SessionHash: "procomp000000001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "gemini-pro-100", OutputTokens: 100_000}, // $10
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents pro: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cpPro.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.75, ResetTime: reset.Format(time.RFC3339), ObservedAt: now.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, mPro.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshotContext pro: %v", err)
	}
	repPro, err := eng.EvaluateCarpool(cpPro.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool pro: %v", err)
	}
	if gPro := repPro.AllPoolSummaries[pricing.PoolGemini]["7d"]; gPro.CapSource != "calibrated" || math.Abs(gPro.EffectiveCapUSD-40.0) > 0.01 {
		t.Fatalf("expected Pro $40 accepted under Ultra $2400 ref cap, got %+v", gPro)
	}
	if repPro.ResolvedPlanName != "Google AI Pro（推算）" {
		t.Fatalf("expected inferred plan Google AI Pro（推算）, got %q", repPro.ResolvedPlanName)
	}
}

func TestCycleStartOverridePriorityAutoExpireAndCalibrationBlock(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("起算覆盖护栏", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	m, _, err := store.CreateMember(cp.ID, "ov@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	if _, err := store.UpsertPricing(cp.ID, pricing.ModelPrice{
		ModelPattern: "claude-ov-100", MatchType: pricing.MatchTypeExact, Pool: pricing.PoolClaudeGPT, OutputPrice: 100, Enabled: true,
	}); err != nil {
		t.Fatalf("UpsertPricing: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	cycle1Reset := now.Add(4 * 24 * time.Hour)  // NaturalStart = now - 3d
	overrideAt := now.Add(-1 * 24 * time.Hour)  // Inside cycle1: NaturalStart < override < now < cycle1Reset
	if _, err := store.UpsertPoolSetting(cp.ID, storage.PoolSetting{
		Pool: pricing.PoolClaudeGPT, Cap5hUSD: 25, Cap7dUSD: 50, Cap30dUSD: 200,
		CycleStartOverride: overrideAt.Format(time.RFC3339),
	}); err != nil {
		t.Fatalf("UpsertPoolSetting: %v", err)
	}
	// Pre-override spend $20, post-override spend $15.
	if _, err := store.InsertUsageEvents(cp.ID, m.ID, []scanner.UsageRecord{
		{SessionHash: "ovpre00000000001", StepIndex: 1, CreatedAt: now.Add(-2 * 24 * time.Hour).Format(time.RFC3339), Model: "claude-ov-100", OutputTokens: 200_000},
		{SessionHash: "ovpost0000000001", StepIndex: 1, CreatedAt: now.Add(-2 * time.Hour).Format(time.RFC3339), Model: "claude-ov-100", OutputTokens: 150_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.70, ResetTime: cycle1Reset.Format(time.RFC3339), ObservedAt: now.Add(-5 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshotContext cycle1: %v", err)
	}

	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })

	// 1. Mid-cycle valid override truncates spend ($15), keeps snapshot visible, and blocks calibration & persistence.
	rep1, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool cycle1: %v", err)
	}
	c1 := rep1.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	if !c1.CycleStartIsOverride || !c1.HasOfficialSnapshot || math.Abs(c1.SpentUSD-15.0) > 0.01 {
		t.Fatalf("expected active override with $15 spend and visible snapshot, got %+v", c1)
	}
	if c1.CapSource != "reference" || math.Abs(c1.EffectiveCapUSD-50.0) > 0.01 {
		t.Fatalf("truncated override cycle must block calibration, got %+v", c1)
	}
	if _, err := eng.CheckAndAlert(cp.ID); err != nil {
		t.Fatalf("CheckAndAlert cycle1: %v", err)
	}
	psRows, _ := store.ListPoolSettings(cp.ID)
	for _, ps := range psRows {
		if ps.Pool == pricing.PoolClaudeGPT && ps.Cap7dCalibrated != 0 {
			t.Fatalf("truncated override cycle must not persist calibrated cap, got %+v", ps)
		}
	}

	// 2. Manual reset anchor after override supersedes override and clears CycleStartIsOverride.
	if _, err := store.SetQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly", now.Add(-10*time.Minute), storage.QuotaResetReasonManual); err != nil {
		t.Fatalf("SetQuotaSnapshotCycleResetContext: %v", err)
	}
	repMan, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool manual reset: %v", err)
	}
	cMan := repMan.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	if cMan.CycleStartIsOverride || cMan.CycleResetReason != storage.QuotaResetReasonManual || math.Abs(cMan.SpentUSD) > 0.01 {
		t.Fatalf("manual reset after override must supersede override, got %+v", cMan)
	}
	if _, err := store.ClearQuotaSnapshotCycleResetContext(context.Background(), cp.ID, "3p-weekly"); err != nil {
		t.Fatalf("ClearQuotaSnapshotCycleResetContext: %v", err)
	}

	// 3. Official rollover into a newer cycle (NaturalStart >= override, even while override is <7d old) auto-expires override and restores calibration.
	// Use a relative past offset so all timestamps remain valid against real wall clock in UpsertQuotaSnapshotDetailedContext.
	cp2, _, err := store.CreateCarpool("新周期覆盖自动失效", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp2: %v", err)
	}
	m2, _, err := store.CreateMember(cp2.ID, "ov2@example.com", "Bob", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m2: %v", err)
	}
	if _, err := store.UpsertPricing(cp2.ID, pricing.ModelPrice{
		ModelPattern: "claude-ov2-100", MatchType: pricing.MatchTypeExact, Pool: pricing.PoolClaudeGPT, OutputPrice: 100, Enabled: true,
	}); err != nil {
		t.Fatalf("UpsertPricing cp2: %v", err)
	}
	// override = now - 2d (<7d old), new official reset = now + 6d => NaturalStart = now - 1d > override!
	staleOverride := now.Add(-2 * 24 * time.Hour)
	newCycleReset := now.Add(6 * 24 * time.Hour)
	if _, err := store.UpsertPoolSetting(cp2.ID, storage.PoolSetting{
		Pool: pricing.PoolClaudeGPT, Cap5hUSD: 25, Cap7dUSD: 50, Cap30dUSD: 200,
		CycleStartOverride: staleOverride.Format(time.RFC3339),
	}); err != nil {
		t.Fatalf("UpsertPoolSetting cp2: %v", err)
	}
	if _, err := store.InsertUsageEvents(cp2.ID, m2.ID, []scanner.UsageRecord{
		{SessionHash: "ov2old0000000001", StepIndex: 1, CreatedAt: now.Add(-36 * time.Hour).Format(time.RFC3339), Model: "claude-ov2-100", OutputTokens: 500_000}, // $50 before new NaturalStart
		{SessionHash: "ov2new0000000001", StepIndex: 1, CreatedAt: now.Add(-2 * time.Hour).Format(time.RFC3339), Model: "claude-ov2-100", OutputTokens: 120_000},  // $12 in new cycle
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents cp2: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp2.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.80, ResetTime: newCycleReset.Format(time.RFC3339), ObservedAt: now.Add(-5 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, m2.ID); err != nil {
		t.Fatalf("UpsertQuotaSnapshotContext cp2: %v", err)
	}
	repNew, err := eng.EvaluateCarpool(cp2.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool cp2: %v", err)
	}
	cNew := repNew.AllPoolSummaries[pricing.PoolClaudeGPT]["7d"]
	if cNew.CycleStartIsOverride || math.Abs(cNew.SpentUSD-12.0) > 0.01 {
		t.Fatalf("expected stale override (<7d) superseded by new NaturalStart with $12 spend, got %+v", cNew)
	}
	if cNew.CapSource != "calibrated" || math.Abs(cNew.EffectiveCapUSD-60.0) > 0.05 {
		t.Fatalf("expected calibration restored ($12 / 0.20 = $60), got %+v", cNew)
	}
}

func TestRolloverGapAndOfficialRolloverAnchorPreventsBackflow(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, err := store.CreateCarpool("空窗期防倒灌", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	mA, _, err := store.CreateMember(cp.ID, "gap-a@example.com", "A", "", "", storage.RoleMember, 1, 40, -1)
	if err != nil {
		t.Fatalf("CreateMember A: %v", err)
	}
	mB, _, err := store.CreateMember(cp.ID, "gap-b@example.com", "B", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember B: %v", err)
	}
	if _, err := store.UpsertPricing(cp.ID, pricing.ModelPrice{
		ModelPattern: "gemini-gap-100", MatchType: pricing.MatchTypeExact, Pool: pricing.PoolGemini, OutputPrice: 100, Enabled: true,
	}); err != nil {
		t.Fatalf("UpsertPricing: %v", err)
	}

	now := time.Now().UTC().Truncate(time.Second)
	oldReset := now.Add(-30 * time.Minute)
	fiveHourReset := now.Add(-time.Hour)
	oldObs := now.Add(-2 * time.Hour)
	staleOverride := now.Add(-3 * 24 * time.Hour)
	if _, err := store.UpsertPoolSetting(cp.ID, storage.PoolSetting{
		Pool: pricing.PoolGemini, Cap5hUSD: 600, Cap7dUSD: 2400, Cap30dUSD: 9600,
		CycleStartOverride: staleOverride.Format(time.RFC3339),
	}); err != nil {
		t.Fatalf("UpsertPoolSetting: %v", err)
	}
	// Pre-reset spend $100, post-reset spend $15.
	if _, err := store.InsertUsageEvents(cp.ID, mA.ID, []scanner.UsageRecord{
		{SessionHash: "gappre0000000001", StepIndex: 1, CreatedAt: now.Add(-90 * time.Minute).Format(time.RFC3339), Model: "gemini-gap-100", OutputTokens: 1_000_000},
		{SessionHash: "gappost000000001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "gemini-gap-100", OutputTokens: 150_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.25, ResetTime: oldReset.Format(time.RFC3339), ObservedAt: oldObs.Format(time.RFC3339),
	}, storage.QuotaSourceCLI, mA.ID); err != nil {
		t.Fatalf("seed expired weekly snapshot: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-5h", RemainingFraction: 0.40, ResetTime: fiveHourReset.Format(time.RFC3339), ObservedAt: oldObs.Format(time.RFC3339),
	}, storage.QuotaSourceCLI, mA.ID); err != nil {
		t.Fatalf("seed expired 5h snapshot: %v", err)
	}

	// 1. Poll gap: each window anchors at its own deadline, override stays inactive, spend is $15.
	eng := New(store, DefaultLocation(), nil)
	eng.SetNowFunc(func() time.Time { return now })
	repGap, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool gap: %v", err)
	}
	g7Gap := repGap.AllPoolSummaries[pricing.PoolGemini]["7d"]
	g5Gap := repGap.AllPoolSummaries[pricing.PoolGemini]["5h"]
	if g7Gap.CycleStartIsOverride || !g7Gap.hasCycleAnchor || math.Abs(g7Gap.SpentUSD-15.0) > 0.01 {
		t.Fatalf("expected 7d poll gap anchored at oldReset with $15 spend, got %+v", g7Gap)
	}
	if !g5Gap.hasCycleAnchor || !g5Gap.windowStartUTC.Equal(fiveHourReset) || math.Abs(g5Gap.SpentUSD-15.0) > 0.01 {
		t.Fatalf("expected 5h poll gap anchored at its own deadline with $15 spend, got %+v", g5Gap)
	}

	// 2. Manual blank reset_time 100% snapshot creates official_rollover anchor: keeps 30d ($115) & blocks stale override.
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 1.0, ObservedAt: now.Add(-2 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceManual, mA.ID, storage.QuotaSnapshotUpsertOptions{NowUTC: now}); err != nil {
		t.Fatalf("upsert manual blank 100%% snapshot: %v", err)
	}
	// Separate active 5h snapshot must NOT be overridden by weekly official_rollover.
	if _, err := store.UpsertQuotaSnapshotDetailedContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-5h", RemainingFraction: 0.85, ResetTime: now.Add(4 * time.Hour).Format(time.RFC3339), ObservedAt: now.Add(-2 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, mA.ID, storage.QuotaSnapshotUpsertOptions{NowUTC: now}); err != nil {
		t.Fatalf("upsert fresh 5h snapshot: %v", err)
	}
	repRoll, err := eng.EvaluateCarpool(cp.ID, "7d")
	if err != nil {
		t.Fatalf("EvaluateCarpool rollover: %v", err)
	}
	g7Roll := repRoll.AllPoolSummaries[pricing.PoolGemini]["7d"]
	g30Roll := repRoll.AllPoolSummaries[pricing.PoolGemini]["30d"]
	g5Roll := repRoll.AllPoolSummaries[pricing.PoolGemini]["5h"]
	if !g7Roll.HasOfficialSnapshot || g7Roll.CycleStartIsOverride || g7Roll.CycleResetReason != storage.QuotaResetReasonOfficialRollover || math.Abs(g7Roll.SpentUSD-15.0) > 0.01 {
		t.Fatalf("expected official_rollover anchor with visible snapshot and $15 spend, got %+v", g7Roll)
	}
	if math.Abs(g30Roll.SpentUSD-115.0) > 0.01 {
		t.Fatalf("expected 30d ledger preserved at $115, got %+v", g30Roll)
	}
	if g5Roll.CycleResetAt != "" || !g5Roll.windowStartUTC.Equal(fiveHourReset) || !g5Roll.HasOfficialSnapshot || math.Abs(g5Roll.OfficialRemainingPct-85.0) > 0.01 {
		t.Fatalf("expected independent 5h snapshot unaffected by weekly official_rollover, got %+v", g5Roll)
	}

	// Two-pass allocation remains strictly 100% (A=40% fixed, B=60% auto).
	var sumPct float64
	for _, me := range repRoll.Members {
		for _, q := range me.Quotas {
			if q.Pool == pricing.PoolGemini && q.WindowKey == "7d" {
				if me.Member.ID == mA.ID && math.Abs(q.QuotaPct-40.0) > 0.01 {
					t.Fatalf("expected A fixed 40%%, got %+v", q)
				}
				if me.Member.ID == mB.ID && math.Abs(q.QuotaPct-60.0) > 0.01 {
					t.Fatalf("expected B auto 60%%, got %+v", q)
				}
				sumPct += q.QuotaPct
			}
		}
	}
	if math.Abs(sumPct-100.0) > 0.01 {
		t.Fatalf("expected two-pass allocation sum=100%%, got %.2f%%", sumPct)
	}

	// 3. After >1 full 5h window elapses past oldReset, 5h poll gap expires back to rolling 5h window.
	engLater := New(store, DefaultLocation(), nil)
	engLater.SetNowFunc(func() time.Time { return oldReset.Add(6 * time.Hour) })
	bounds5h := ComputeWindowBounds("5h", storage.PoolSetting{Pool: pricing.PoolGemini}, &storage.QuotaSnapshot{
		BucketID:          "gemini-5h",
		RemainingFraction: 0.40,
		ResetTime:         oldReset.Format(time.RFC3339),
		ObservedAt:        oldObs.Format(time.RFC3339),
	}, oldReset.Add(6*time.Hour), DefaultLocation())
	if bounds5h.HasRolloverGapAnchor || !bounds5h.Start.Equal(oldReset.Add(1*time.Hour)) {
		t.Fatalf("expected expired 5h poll gap to revert to rolling window, got %+v", bounds5h)
	}
	_ = engLater
}
