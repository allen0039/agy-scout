package server

import (
	"net/http"
	"testing"
	"time"

	"github.com/allen0039/agy-scout/internal/storage"
)

func TestDeviceIsolationMultiClientAndAntiPollution(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	store.SetNowFunc(func() time.Time { return now })

	boot, err := store.EnsureBootstrap("agys_own_dev_iso_secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)
	srv.nowFunc = func() time.Time { return now }
	srv.engine.SetNowFunc(func() time.Time { return now })

	mustMember := func(memberID int64) *storage.Member {
		t.Helper()
		m, gErr := store.GetMemberByIDInCarpool(boot.DefaultCarpool.ID, memberID)
		if gErr != nil || m == nil {
			t.Fatalf("GetMemberByIDInCarpool(%d): m=%+v err=%v", memberID, m, gErr)
		}
		return m
	}

	// 1. Same machine multi-client (go + orca + magpie, same device_id) join:
	//    all 3 tokens stay valid, device_count == 1, win32/x64 normalized to windows/amd64.
	jGo, err := store.JoinCarpoolByCodeWithProof(boot.DefaultCarpoolCode, "dev@example.com", "Dev", "go", "device-main-0001", "go-win", "win32/x64", "1.0.0", "", "")
	if err != nil {
		t.Fatalf("join go: %v", err)
	}
	if jGo.Member.DeviceCount != 1 || jGo.Member.AgentOS != "windows/amd64" {
		t.Fatalf("after go join expected device_count=1 os=windows/amd64, got %+v", jGo.Member)
	}
	jOrca, err := store.JoinCarpoolByCodeWithProof(boot.DefaultCarpoolCode, "dev@example.com", "Dev", "orca", "device-main-0001", "orca-win", "win32/x64", "1.0.0", jGo.DeviceToken, "")
	if err != nil {
		t.Fatalf("join orca: %v", err)
	}
	jMagpie, err := store.JoinCarpoolByCodeWithProof(boot.DefaultCarpoolCode, "dev@example.com", "Dev", "magpie", "device-main-0001", "magpie-win", "win32/x64", "1.0.0", jGo.DeviceToken, "")
	if err != nil {
		t.Fatalf("join magpie: %v", err)
	}
	for name, tok := range map[string]string{"go": jGo.DeviceToken, "orca": jOrca.DeviceToken, "magpie": jMagpie.DeviceToken} {
		if m, _, tErr := store.GetMemberByDeviceTokenAt(tok, now); tErr != nil || m == nil {
			t.Fatalf("token %s must remain valid after multi-client join: m=%+v err=%v", name, m, tErr)
		}
	}
	m := mustMember(jGo.Member.ID)
	if m.DeviceCount != 1 || m.AgentOS != "windows/amd64" {
		t.Fatalf("after 3 same-machine clients expected device_count=1 os=windows/amd64, got %+v", m)
	}

	// 2. Same machine same client re-join: rotates only that client's token; other 2 stay valid.
	jOrca2, err := store.JoinCarpoolByCodeWithProof(boot.DefaultCarpoolCode, "dev@example.com", "Dev", "orca", "device-main-0001", "orca-win-2", "WIN32/X64", "1.0.1", jGo.DeviceToken, "")
	if err != nil {
		t.Fatalf("re-join orca: %v", err)
	}
	if mOld, _, tErr := store.GetMemberByDeviceTokenAt(jOrca.DeviceToken, now); tErr != nil || mOld != nil {
		t.Fatalf("old orca token must be rotated/invalidated: m=%+v err=%v", mOld, tErr)
	}
	for name, tok := range map[string]string{"go": jGo.DeviceToken, "orca2": jOrca2.DeviceToken, "magpie": jMagpie.DeviceToken} {
		if mk, _, tErr := store.GetMemberByDeviceTokenAt(tok, now); tErr != nil || mk == nil {
			t.Fatalf("token %s must remain valid after orca rotation: m=%+v err=%v", name, mk, tErr)
		}
	}
	if m = mustMember(jGo.Member.ID); m.DeviceCount != 1 {
		t.Fatalf("expected device_count=1 after orca rotation, got %d", m.DeviceCount)
	}

	// Primary matched heartbeat.
	rMain := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"agent_version":          "1.0.0",
		"agent_os":               "win32/x64",
		"device_id":              "device-main-0001",
		"detected_account_match": true,
		"matched_account_mask":   "de***@example.com",
		"filtered_count":         1,
	}, nil, jGo.DeviceToken)
	if rMain.Code != http.StatusOK {
		t.Fatalf("primary heartbeat expected 200, got %d body=%s", rMain.Code, rMain.Body.String())
	}
	m = mustMember(jGo.Member.ID)
	if m.AccountMatchStatus != "matched" || m.AgentOS != "windows/amd64" || m.DetectedAccountMask != "de***@example.com" {
		t.Fatalf("unexpected primary member summary: %+v", m)
	}

	// 3. Two unmatched secondary devices (mismatched, no usage) send heartbeats while primary matched active < 10m:
	//    device_count stays 1, members.account_match_status stays "matched", members.agent_os stays "windows/amd64".
	now = now.Add(2 * time.Minute)
	jSec1, err := store.JoinCarpoolByCodeWithProof(boot.DefaultCarpoolCode, "dev@example.com", "Dev", "orca", "device-sec-0002", "sec-mac-1", "darwin/arm64", "1.0.0", jGo.DeviceToken, "")
	if err != nil {
		t.Fatalf("join sec1: %v", err)
	}
	jSec2, err := store.JoinCarpoolByCodeWithProof(boot.DefaultCarpoolCode, "dev@example.com", "Dev", "magpie", "device-sec-0003", "sec-lin-2", "linux/ia32", "1.0.0", jGo.DeviceToken, "")
	if err != nil {
		t.Fatalf("join sec2: %v", err)
	}
	if m = mustMember(jGo.Member.ID); m.AgentOS != "windows/amd64" {
		t.Fatalf("secondary join must not clobber active matched member agent_os, got %q", m.AgentOS)
	}
	for label, tok := range map[string]string{"sec1": jSec1.DeviceToken, "sec2": jSec2.DeviceToken} {
		rec := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
			"agent_version":          "1.0.0",
			"agent_os":               "darwin/arm64",
			"detected_account_match": false,
			"matched_account_mask":   "wr***@example.com",
			"filtered_count":         9,
		}, nil, tok)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s heartbeat expected 200, got %d body=%s", label, rec.Code, rec.Body.String())
		}
	}
	m = mustMember(jGo.Member.ID)
	if m.DeviceCount != 1 {
		t.Fatalf("unmatched secondary devices must not inflate device_count: want 1, got %d", m.DeviceCount)
	}
	if m.AccountMatchStatus != "matched" || m.AgentOS != "windows/amd64" || m.DetectedAccountMask != "de***@example.com" || m.FilteredCount != 1 {
		t.Fatalf("unmatched secondary heartbeats polluted member summary: %+v", m)
	}

	// 4. Legacy token with empty device_id counts as 2, then upgrades and sends main device_id -> backfills and merges back to 1.
	jLegacy, err := store.JoinCarpoolByCodeWithProof(boot.DefaultCarpoolCode, "dev@example.com", "Dev", "go", "", "legacy-go", "win32/x64", "0.9.0", jGo.DeviceToken, "")
	if err != nil {
		t.Fatalf("join legacy empty device_id: %v", err)
	}
	if m = mustMember(jGo.Member.ID); m.DeviceCount != 2 {
		t.Fatalf("legacy empty device_id should count separately: want 2, got %d", m.DeviceCount)
	}
	rUpgrade := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"agent_version":          "1.0.2",
		"agent_os":               "win32/x64",
		"device_id":              "device-main-0001",
		"detected_account_match": true,
		"matched_account_mask":   "de***@example.com",
	}, nil, jLegacy.DeviceToken)
	if rUpgrade.Code != http.StatusOK {
		t.Fatalf("legacy upgrade ingest expected 200, got %d body=%s", rUpgrade.Code, rUpgrade.Body.String())
	}
	if m = mustMember(jGo.Member.ID); m.DeviceCount != 1 {
		t.Fatalf("legacy device_id backfill should merge back to 1, got %d", m.DeviceCount)
	}
	devs, err := store.ListMemberDevices(boot.DefaultCarpool.ID, jGo.Member.ID)
	if err != nil {
		t.Fatalf("ListMemberDevices: %v", err)
	}
	backfilled := false
	for _, d := range devs {
		if d.ID == jLegacy.TokenID && d.DeviceID == "device-main-0001" && d.AgentOS == "windows/amd64" {
			backfilled = true
		}
	}
	if !backfilled {
		t.Fatalf("expected legacy token %d backfilled with device-main-0001 and windows/amd64, got %+v", jLegacy.TokenID, devs)
	}

	// 5. Second matched device -> device_count == 2.
	jLap, err := store.JoinCarpoolByCodeWithProof(boot.DefaultCarpoolCode, "dev@example.com", "Dev", "go", "device-laptop-0004", "mac-laptop", "darwin/arm64", "1.0.0", jGo.DeviceToken, "")
	if err != nil {
		t.Fatalf("join laptop: %v", err)
	}
	rLap := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"agent_version":          "1.0.0",
		"agent_os":               "darwin/arm64",
		"device_id":              "device-laptop-0004",
		"detected_account_match": true,
		"matched_account_mask":   "de***@example.com",
	}, nil, jLap.DeviceToken)
	if rLap.Code != http.StatusOK {
		t.Fatalf("laptop heartbeat expected 200, got %d", rLap.Code)
	}
	if m = mustMember(jGo.Member.ID); m.DeviceCount != 2 {
		t.Fatalf("second matched device should yield device_count=2, got %d", m.DeviceCount)
	}

	// 6. Advance clock 8 days (> 7d) -> old tokens expire -> device_count == 0; single reconnect -> 1.
	now = now.Add(8 * 24 * time.Hour)
	if m = mustMember(jGo.Member.ID); m.DeviceCount != 0 {
		t.Fatalf("after 8d idle expected device_count=0, got %d", m.DeviceCount)
	}
	rReconnect := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"agent_version":          "1.0.3",
		"agent_os":               "win32/x64",
		"device_id":              "device-main-0001",
		"detected_account_match": true,
		"matched_account_mask":   "de***@example.com",
	}, nil, jGo.DeviceToken)
	if rReconnect.Code != http.StatusOK {
		t.Fatalf("reconnect heartbeat expected 200, got %d", rReconnect.Code)
	}
	if m = mustMember(jGo.Member.ID); m.DeviceCount != 1 {
		t.Fatalf("after single reconnect expected device_count=1, got %d", m.DeviceCount)
	}

	// 7. Advance clock 15m (> 10m) with no matched active device -> unmatched secondary heartbeat updates
	//    members.account_match_status to "mismatched", still doesn't inflate device_count.
	now = now.Add(15 * time.Minute)
	rSecLate := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"agent_version":          "1.0.0",
		"agent_os":               "darwin/arm64",
		"device_id":              "device-sec-0002",
		"detected_account_match": false,
		"matched_account_mask":   "should-clear@example.com",
	}, nil, jSec1.DeviceToken)
	if rSecLate.Code != http.StatusOK {
		t.Fatalf("late secondary heartbeat expected 200, got %d", rSecLate.Code)
	}
	m = mustMember(jGo.Member.ID)
	if m.AccountMatchStatus != "mismatched" || m.DetectedAccountMask != "" || m.AgentOS != "darwin/arm64" {
		t.Fatalf("after >10m without active matched device expected mismatched summary with cleared mask, got %+v", m)
	}
	if m.DeviceCount != 1 {
		t.Fatalf("unmatched secondary without usage must not inflate device_count: want 1, got %d", m.DeviceCount)
	}

	// 8. paused secondary device does not count as active consuming device and preserves "paused".
	rPaused := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"agent_version": "1.0.0",
		"agent_os":      "linux/ia32",
		"device_id":     "device-sec-0003",
		"paused":        true,
	}, nil, jSec2.DeviceToken)
	if rPaused.Code != http.StatusOK {
		t.Fatalf("paused heartbeat expected 200, got %d", rPaused.Code)
	}
	m = mustMember(jGo.Member.ID)
	if m.AccountMatchStatus != "paused" || m.AgentOS != "linux/386" {
		t.Fatalf("expected paused status preserved and linux/ia32 normalized to linux/386, got %+v", m)
	}
	if m.DeviceCount != 1 {
		t.Fatalf("paused secondary device must not count as active consuming device: want 1, got %d", m.DeviceCount)
	}
}
