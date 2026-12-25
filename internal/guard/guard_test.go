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
