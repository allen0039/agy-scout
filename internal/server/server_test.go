package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/notify"
	"github.com/allen0039/agy-scout/internal/scanner"
	"github.com/allen0039/agy-scout/internal/storage"
)

func doJSONReq(srv http.Handler, method, path string, body any, cookie *http.Cookie, bearer string) *httptest.ResponseRecorder {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, "http://scout.local"+path, &buf)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://scout.local")
	req.Header.Set("X-Requested-With", "agy-scout")
	if cookie != nil {
		req.AddCookie(cookie)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

func TestSecurityAndAuthBoundaries(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("agys_own_test_secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)

	// 1. Removed bind-self / select-identity must return 404/405
	rBind := doJSONReq(srv, http.MethodPost, "/api/carpool/bind-self", map[string]any{"email": "a@b.com"}, nil, "")
	if rBind.Code != http.StatusNotFound && rBind.Code != http.StatusMethodNotAllowed {
		t.Fatalf("bind-self should be removed, got %d", rBind.Code)
	}

	// 1b. GET /api/auth/me exposes non-empty version before login
	rMeAnon := doJSONReq(srv, http.MethodGet, "/api/auth/me", nil, nil, "")
	if rMeAnon.Code != http.StatusOK {
		t.Fatalf("me (unauthenticated) expected 200, got %d", rMeAnon.Code)
	}
	var meAnon struct {
		Authenticated bool   `json:"authenticated"`
		Version       string `json:"version"`
	}
	if err := json.Unmarshal(rMeAnon.Body.Bytes(), &meAnon); err != nil {
		t.Fatalf("decode me anon: %v", err)
	}
	if meAnon.Authenticated || strings.TrimSpace(meAnon.Version) == "" {
		t.Fatalf("expected unauthenticated with non-empty version, got %+v", meAnon)
	}

	// 2. Viewer session via carpool code is read-only & cannot call /api/admin/*
	rEnter := doJSONReq(srv, http.MethodPost, "/api/carpool/enter", map[string]any{"code": boot.DefaultCarpoolCode}, nil, "")
	if rEnter.Code != http.StatusOK {
		t.Fatalf("enter expected 200, got %d body=%s", rEnter.Code, rEnter.Body.String())
	}
	var viewerCookie *http.Cookie
	for _, c := range rEnter.Result().Cookies() {
		if c.Name == sessionCookieName {
			viewerCookie = c
		}
	}
	if viewerCookie == nil {
		t.Fatalf("expected session cookie %s", sessionCookieName)
	}
	rMeAuth := doJSONReq(srv, http.MethodGet, "/api/auth/me", nil, viewerCookie, "")
	if rMeAuth.Code != http.StatusOK {
		t.Fatalf("me (authenticated) expected 200, got %d", rMeAuth.Code)
	}
	var meAuth struct {
		Authenticated bool   `json:"authenticated"`
		Version       string `json:"version"`
	}
	if err := json.Unmarshal(rMeAuth.Body.Bytes(), &meAuth); err != nil {
		t.Fatalf("decode me auth: %v", err)
	}
	if !meAuth.Authenticated || strings.TrimSpace(meAuth.Version) == "" {
		t.Fatalf("expected authenticated with non-empty version, got %+v", meAuth)
	}
	rDash := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=30d&pool=all", nil, viewerCookie, "")
	if rDash.Code != http.StatusOK {
		t.Fatalf("viewer dashboard expected 200, got %d", rDash.Code)
	}
	if !strings.Contains(rDash.Header().Get("Content-Security-Policy"), "script-src 'self'") {
		t.Fatalf("missing strict CSP header")
	}
	rAdminBlocked := doJSONReq(srv, http.MethodGet, "/api/admin/members", nil, viewerCookie, "")
	if rAdminBlocked.Code != http.StatusForbidden {
		t.Fatalf("viewer accessing admin members expected 403, got %d", rAdminBlocked.Code)
	}

	// 3. Owner login & create second carpool + verify cross-carpool IDOR prevention
	rOwner := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_test_secret"}, nil, "")
	if rOwner.Code != http.StatusOK {
		t.Fatalf("owner login expected 200, got %d", rOwner.Code)
	}
	var ownerCookie *http.Cookie
	for _, c := range rOwner.Result().Cookies() {
		if c.Name == sessionCookieName {
			ownerCookie = c
		}
	}

	rJoin := doJSONReq(srv, http.MethodPost, "/api/carpool/join", map[string]any{
		"code":        boot.DefaultCarpoolCode,
		"email":       "bob@gmail.com",
		"client_type": "orca",
		"device_id":   "1122334455667788",
	}, nil, "")
	if rJoin.Code != http.StatusCreated {
		t.Fatalf("join expected 201, got %d body=%s", rJoin.Code, rJoin.Body.String())
	}
	var joinResp struct {
		DeviceToken string         `json:"device_token"`
		Member      storage.Member `json:"member"`
	}
	_ = json.Unmarshal(rJoin.Body.Bytes(), &joinResp)
	if !strings.HasPrefix(joinResp.DeviceToken, "agys_dev_") {
		t.Fatalf("expected agys_dev_ token prefix, got %q", joinResp.DeviceToken)
	}

	// Ingest via Bearer
	rIngest := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"agent_version": "0.1.1",
		"agent_os":      "darwin/arm64",
		"usage": []map[string]any{
			{
				"session_hash": "aabbccddeeff0011",
				"step_index":   1,
				"created_at":   "2026-12-25T10:00:00Z",
				"model":        "claude-sonnet-5-5-high",
				"input_tokens": 100000,
			},
		},
	}, nil, joinResp.DeviceToken)
	if rIngest.Code != http.StatusOK {
		t.Fatalf("ingest expected 200, got %d body=%s", rIngest.Code, rIngest.Body.String())
	}

	// Create carpool 2, switch to it, try deleting member from carpool 1 -> 404
	rCp2 := doJSONReq(srv, http.MethodPost, "/api/owner/carpools", map[string]any{"name": "第二车队"}, ownerCookie, "")
	if rCp2.Code != http.StatusCreated {
		t.Fatalf("create carpool 2 expected 201, got %d", rCp2.Code)
	}
	var cp2Resp struct {
		Carpool storage.Carpool `json:"carpool"`
	}
	_ = json.Unmarshal(rCp2.Body.Bytes(), &cp2Resp)
	_ = doJSONReq(srv, http.MethodPost, "/api/owner/switch-carpool", map[string]any{"carpool_id": cp2Resp.Carpool.ID}, ownerCookie, "")
	rCrossDel := doJSONReq(srv, http.MethodDelete, "/api/admin/members/1", nil, ownerCookie, "")
	if rCrossDel.Code != http.StatusNotFound {
		t.Fatalf("cross-carpool member delete expected 404, got %d", rCrossDel.Code)
	}

	// 4. P1-15: scheme mismatch on Origin rejected on login; middleware sets no-store on 404
	badSchemeReq := httptest.NewRequest(http.MethodPost, "http://scout.local/api/owner/login", strings.NewReader(`{"owner_key":"agys_own_test_secret"}`))
	badSchemeReq.Header.Set("Content-Type", "application/json")
	badSchemeReq.Header.Set("Origin", "https://scout.local")
	badSchemeRec := httptest.NewRecorder()
	srv.ServeHTTP(badSchemeRec, badSchemeReq)
	if badSchemeRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for scheme mismatch on login, got %d", badSchemeRec.Code)
	}

	notFoundReq := httptest.NewRequest(http.MethodGet, "http://scout.local/no-such-route", nil)
	notFoundRec := httptest.NewRecorder()
	srv.ServeHTTP(notFoundRec, notFoundReq)
	if !strings.Contains(notFoundRec.Header().Get("Cache-Control"), "no-store") {
		t.Fatalf("expected no-store header on 404 response, got %q", notFoundRec.Header().Get("Cache-Control"))
	}

	// 5. P1-15: successful carpool_enter must NOT clear owner_login failure counts
	for i := 0; i < 4; i++ {
		_ = doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "wrong"}, nil, "")
	}
	_ = doJSONReq(srv, http.MethodPost, "/api/carpool/enter", map[string]any{"code": boot.DefaultCarpoolCode}, nil, "")
	r5 := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "wrong"}, nil, "")
	if r5.Code != http.StatusUnauthorized {
		t.Fatalf("5th failure expected 401 before block, got %d", r5.Code)
	}
	r6 := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_test_secret"}, nil, "")
	if r6.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after 5 owner_login failures even with valid carpool_enter, got %d", r6.Code)
	}
}

func TestAdminTelegramMutePreservation(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	if _, err := store.EnsureBootstrap("agys_own_mute_test"); err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)

	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_mute_test"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login expected 200, got %d", rLogin.Code)
	}
	var ownerCookie *http.Cookie
	for _, c := range rLogin.Result().Cookies() {
		if c.Name == sessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("expected owner session cookie")
	}

	// 1. Set mute preset to 2h via dedicated endpoint (requires explicit carpool_id)
	rMissingID := doJSONReq(srv, http.MethodPost, "/api/admin/telegram/mute", map[string]any{"duration": "2h"}, ownerCookie, "")
	if rMissingID.Code != http.StatusBadRequest {
		t.Fatalf("mute without carpool_id expected 400, got %d body=%s", rMissingID.Code, rMissingID.Body.String())
	}
	rMute := doJSONReq(srv, http.MethodPost, "/api/admin/telegram/mute", map[string]any{"carpool_id": 1, "duration": "2h"}, ownerCookie, "")
	if rMute.Code != http.StatusOK {
		t.Fatalf("mute 2h expected 200, got %d body=%s", rMute.Code, rMute.Body.String())
	}
	var muteResp struct {
		OK         bool   `json:"ok"`
		MutedUntil string `json:"muted_until"`
	}
	if err := json.Unmarshal(rMute.Body.Bytes(), &muteResp); err != nil {
		t.Fatalf("decode mute resp: %v", err)
	}
	if !muteResp.OK || muteResp.MutedUntil == "" {
		t.Fatalf("expected non-empty muted_until, got %+v", muteResp)
	}

	// 2. Save unrelated Telegram config -> muted_until must remain preserved
	rPut := doJSONReq(srv, http.MethodPut, "/api/admin/telegram", map[string]any{
		"enabled":              false,
		"group_chat_id":        "-100123456",
		"admin_chat_id":        "123456",
		"notify_digest_target": "admin",
	}, ownerCookie, "")
	if rPut.Code != http.StatusOK {
		t.Fatalf("put telegram expected 200, got %d body=%s", rPut.Code, rPut.Body.String())
	}
	rGet := doJSONReq(srv, http.MethodGet, "/api/admin/telegram", nil, ownerCookie, "")
	if rGet.Code != http.StatusOK {
		t.Fatalf("get telegram expected 200, got %d", rGet.Code)
	}
	var tgResp struct {
		Config struct {
			MutedUntil  string `json:"muted_until"`
			GroupChatID string `json:"group_chat_id"`
		} `json:"telegram"`
	}
	if err := json.Unmarshal(rGet.Body.Bytes(), &tgResp); err != nil {
		t.Fatalf("decode get telegram resp: %v", err)
	}
	if tgResp.Config.MutedUntil != muteResp.MutedUntil {
		t.Fatalf("expected muted_until %q preserved after PUT /api/admin/telegram, got %q", muteResp.MutedUntil, tgResp.Config.MutedUntil)
	}

	// 3. Clear mute via duration="off"
	rOff := doJSONReq(srv, http.MethodPost, "/api/admin/telegram/mute", map[string]any{"carpool_id": 1, "duration": "off"}, ownerCookie, "")
	if rOff.Code != http.StatusOK {
		t.Fatalf("mute off expected 200, got %d body=%s", rOff.Code, rOff.Body.String())
	}
	var offResp struct {
		MutedUntil string `json:"muted_until"`
	}
	_ = json.Unmarshal(rOff.Body.Bytes(), &offResp)
	if offResp.MutedUntil != "" {
		t.Fatalf("expected empty muted_until after off, got %q", offResp.MutedUntil)
	}
}

func TestDashboardTeamStatsAndPoolScopedTelemetry(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("agys_own_dash_tele")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)

	rJoinA := doJSONReq(srv, http.MethodPost, "/api/carpool/join", map[string]any{
		"code":        boot.DefaultCarpoolCode,
		"email":       "alice@gmail.com",
		"client_type": "orca",
		"device_id":   "aa11bb22cc33dd44",
	}, nil, "")
	if rJoinA.Code != http.StatusCreated {
		t.Fatalf("join A expected 201, got %d body=%s", rJoinA.Code, rJoinA.Body.String())
	}
	var joinA struct {
		DeviceToken string `json:"device_token"`
	}
	_ = json.Unmarshal(rJoinA.Body.Bytes(), &joinA)

	rJoinB := doJSONReq(srv, http.MethodPost, "/api/carpool/join", map[string]any{
		"code":        boot.DefaultCarpoolCode,
		"email":       "bob@gmail.com",
		"client_type": "magpie",
		"device_id":   "ee55ff6677889900",
	}, nil, "")
	if rJoinB.Code != http.StatusCreated {
		t.Fatalf("join B expected 201, got %d body=%s", rJoinB.Code, rJoinB.Body.String())
	}

	nowStr := time.Now().UTC().Add(-5 * time.Minute).Format(time.RFC3339)
	rIngest := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"agent_version": "0.6.2",
		"agent_os":      "darwin/arm64",
		"usage": []map[string]any{
			{
				"session_hash":      "dash000000000001",
				"step_index":        1,
				"created_at":        nowStr,
				"model":             "gemini-4-neon-high",
				"input_tokens":      1000,
				"cache_read_tokens": 3000,
				"output_tokens":     500,
			},
			{
				"session_hash":      "dash000000000002",
				"step_index":        1,
				"created_at":        nowStr,
				"model":             "claude-opus-5-5",
				"input_tokens":      2000,
				"cache_read_tokens": 2000,
				"output_tokens":     1000,
			},
		},
	}, nil, joinA.DeviceToken)
	if rIngest.Code != http.StatusOK {
		t.Fatalf("ingest expected 200, got %d body=%s", rIngest.Code, rIngest.Body.String())
	}

	// 1. pool=all
	rAll := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=all", nil, nil, joinA.DeviceToken)
	if rAll.Code != http.StatusOK {
		t.Fatalf("dashboard all expected 200, got %d", rAll.Code)
	}
	var dashAll struct {
		TeamStats struct {
			EventCount     int     `json:"event_count"`
			InputTokens    int64   `json:"input_tokens"`
			CacheReadTok   int64   `json:"cache_read_tokens"`
			OutputTokens   int64   `json:"output_tokens"`
			CacheHitRate   float64 `json:"cache_hit_rate"`
			OnlineMembers  int     `json:"online_members"`
			EnabledMembers int     `json:"enabled_members"`
			TotalDevices   int     `json:"total_devices"`
		} `json:"team_stats"`
		Members []struct {
			HeartbeatStatus   string  `json:"heartbeat_status"`
			ShareBenchmarkPct float64 `json:"share_benchmark_pct"`
			TeamSharePct      float64 `json:"team_share_pct"`
			EventCount        int     `json:"event_count"`
			TopModels         []struct {
				Pool string `json:"pool"`
			} `json:"top_models"`
		} `json:"members"`
	}
	if err := json.Unmarshal(rAll.Body.Bytes(), &dashAll); err != nil {
		t.Fatalf("decode dashboard all: %v", err)
	}
	if dashAll.TeamStats.EventCount != 2 || dashAll.TeamStats.InputTokens != 3000 || dashAll.TeamStats.CacheReadTok != 5000 || dashAll.TeamStats.OutputTokens != 1500 {
		t.Fatalf("unexpected team_stats all: %+v", dashAll.TeamStats)
	}
	if dashAll.TeamStats.EnabledMembers != 2 || dashAll.TeamStats.TotalDevices < 2 || dashAll.TeamStats.OnlineMembers < 1 {
		t.Fatalf("unexpected member/device counts: %+v", dashAll.TeamStats)
	}
	if len(dashAll.Members) != 2 || dashAll.Members[0].HeartbeatStatus != "online" || dashAll.Members[0].ShareBenchmarkPct != 50 || dashAll.Members[0].TeamSharePct != 100 {
		t.Fatalf("unexpected members[0] all: %+v", dashAll.Members)
	}

	// 2. pool=gemini
	rGem := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=gemini", nil, nil, joinA.DeviceToken)
	if rGem.Code != http.StatusOK {
		t.Fatalf("dashboard gemini expected 200, got %d", rGem.Code)
	}
	var dashGem struct {
		TeamStats struct {
			EventCount   int   `json:"event_count"`
			InputTokens  int64 `json:"input_tokens"`
			CacheReadTok int64 `json:"cache_read_tokens"`
		} `json:"team_stats"`
		Members []struct {
			EventCount        int     `json:"event_count"`
			ShareBenchmarkPct float64 `json:"share_benchmark_pct"`
			TeamSharePct      float64 `json:"team_share_pct"`
			TopModels         []struct {
				Model    string  `json:"model"`
				Pool     string  `json:"pool"`
				SharePct float64 `json:"share_pct"`
			} `json:"top_models"`
		} `json:"members"`
	}
	if err := json.Unmarshal(rGem.Body.Bytes(), &dashGem); err != nil {
		t.Fatalf("decode dashboard gemini: %v", err)
	}
	if dashGem.TeamStats.EventCount != 1 || dashGem.TeamStats.InputTokens != 1000 || dashGem.TeamStats.CacheReadTok != 3000 {
		t.Fatalf("unexpected team_stats gemini: %+v", dashGem.TeamStats)
	}
	if len(dashGem.Members) != 2 || dashGem.Members[0].EventCount != 1 || dashGem.Members[0].ShareBenchmarkPct != 50 || dashGem.Members[0].TeamSharePct != 100 {
		t.Fatalf("unexpected members[0] gemini: %+v", dashGem.Members)
	}
	if len(dashGem.Members[0].TopModels) != 1 || dashGem.Members[0].TopModels[0].Pool != "gemini" || dashGem.Members[0].TopModels[0].SharePct != 100 {
		t.Fatalf("unexpected top_models gemini: %+v", dashGem.Members[0].TopModels)
	}
}

func TestCarpoolRevealCodeEndpoint(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "reveal.db")
	store, err := storage.OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("agys_own_reveal_test")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)

	// 1. Unauthenticated -> 401
	rUnauth := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, nil, "")
	if rUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated reveal-code expected 401, got %d", rUnauth.Code)
	}

	// 2. Viewer session -> 403
	rEnter := doJSONReq(srv, http.MethodPost, "/api/carpool/enter", map[string]any{"code": boot.DefaultCarpoolCode}, nil, "")
	var viewerCookie *http.Cookie
	for _, c := range rEnter.Result().Cookies() {
		if c.Name == sessionCookieName {
			viewerCookie = c
		}
	}
	if viewerCookie == nil {
		t.Fatalf("expected viewer cookie")
	}
	rViewer := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, viewerCookie, "")
	if rViewer.Code != http.StatusForbidden {
		t.Fatalf("viewer reveal-code expected 403, got %d", rViewer.Code)
	}

	// 3. Owner login
	rOwner := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_reveal_test"}, nil, "")
	var ownerCookie *http.Cookie
	for _, c := range rOwner.Result().Cookies() {
		if c.Name == sessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("expected owner cookie")
	}

	// 4. Cross-origin owner request -> 403
	crossReq := httptest.NewRequest(http.MethodPost, "http://scout.local/api/carpool/reveal-code", nil)
	crossReq.Header.Set("Origin", "https://evil.example")
	crossReq.Header.Set("X-Requested-With", "agy-scout")
	crossReq.AddCookie(ownerCookie)
	crossRec := httptest.NewRecorder()
	srv.ServeHTTP(crossRec, crossReq)
	if crossRec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin owner reveal-code expected 403, got %d", crossRec.Code)
	}

	// 5. Same-origin owner request -> 200, no-store, exact code & AGYS-XXXX-****-**** hint
	rReveal1 := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, ownerCookie, "")
	if rReveal1.Code != http.StatusOK {
		t.Fatalf("owner reveal-code expected 200, got %d body=%s", rReveal1.Code, rReveal1.Body.String())
	}
	if !strings.Contains(rReveal1.Header().Get("Cache-Control"), "no-store") {
		t.Fatalf("expected no-store header on reveal-code")
	}
	var rev1 struct {
		OK          bool   `json:"ok"`
		CarpoolID   int64  `json:"carpool_id"`
		CodeHint    string `json:"code_hint"`
		CarpoolCode string `json:"carpool_code"`
	}
	if err := json.Unmarshal(rReveal1.Body.Bytes(), &rev1); err != nil {
		t.Fatalf("decode reveal resp: %v", err)
	}
	if !rev1.OK || rev1.CarpoolCode != boot.DefaultCarpoolCode || !strings.HasSuffix(rev1.CodeHint, "-****-****") {
		t.Fatalf("unexpected reveal response: %+v", rev1)
	}

	// 6. /api/owner/carpools and /api/dashboard must not leak plaintext carpool_code or code_enc
	rList := doJSONReq(srv, http.MethodGet, "/api/owner/carpools", nil, ownerCookie, "")
	if strings.Contains(rList.Body.String(), boot.DefaultCarpoolCode) || strings.Contains(rList.Body.String(), "code_enc") {
		t.Fatalf("owner/carpools leaked carpool_code or code_enc")
	}
	rDash := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=all", nil, ownerCookie, "")
	if strings.Contains(rDash.Body.String(), boot.DefaultCarpoolCode) || strings.Contains(rDash.Body.String(), "code_enc") {
		t.Fatalf("dashboard leaked carpool_code or code_enc")
	}

	// 7. Create second carpool, switch -> reveals carpool 2's code (tenant isolation)
	rCp2 := doJSONReq(srv, http.MethodPost, "/api/owner/carpools", map[string]any{"name": "第二车队"}, ownerCookie, "")
	var cp2Resp struct {
		Carpool     storage.Carpool `json:"carpool"`
		CarpoolCode string          `json:"carpool_code"`
	}
	if err := json.Unmarshal(rCp2.Body.Bytes(), &cp2Resp); err != nil {
		t.Fatalf("decode create carpool 2: %v", err)
	}
	_ = doJSONReq(srv, http.MethodPost, "/api/owner/switch-carpool", map[string]any{"carpool_id": cp2Resp.Carpool.ID}, ownerCookie, "")
	rReveal2 := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, ownerCookie, "")
	if rReveal2.Code != http.StatusOK {
		t.Fatalf("carpool 2 reveal-code expected 200, got %d", rReveal2.Code)
	}
	var rev2 struct {
		CarpoolID   int64  `json:"carpool_id"`
		CarpoolCode string `json:"carpool_code"`
	}
	_ = json.Unmarshal(rReveal2.Body.Bytes(), &rev2)
	if rev2.CarpoolID != cp2Resp.Carpool.ID || rev2.CarpoolCode != cp2Resp.CarpoolCode {
		t.Fatalf("expected carpool 2 code %q, got %+v", cp2Resp.CarpoolCode, rev2)
	}

	// 8. Legacy carpool (code_enc='') -> 409 Conflict
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw db: %v", err)
	}
	defer rawDB.Close()
	if _, err := rawDB.Exec(`UPDATE carpools SET code_enc='' WHERE id=?`, cp2Resp.Carpool.ID); err != nil {
		t.Fatalf("clear code_enc: %v", err)
	}
	rLegacy := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, ownerCookie, "")
	if rLegacy.Code != http.StatusConflict {
		t.Fatalf("legacy carpool reveal-code expected 409, got %d body=%s", rLegacy.Code, rLegacy.Body.String())
	}
}

func TestCarpoolBackfillCodeEndpointAndAutoBackfill(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "backfill_srv.db")
	store, err := storage.OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("agys_own_backfill_test")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)

	// 1. Unauthenticated -> 401
	rUnauth := doJSONReq(srv, http.MethodPost, "/api/carpool/backfill-code", map[string]any{"code": boot.DefaultCarpoolCode}, nil, "")
	if rUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated backfill-code expected 401, got %d", rUnauth.Code)
	}

	// 2. Viewer session -> 403
	rEnter := doJSONReq(srv, http.MethodPost, "/api/carpool/enter", map[string]any{"code": boot.DefaultCarpoolCode}, nil, "")
	var viewerCookie *http.Cookie
	for _, c := range rEnter.Result().Cookies() {
		if c.Name == sessionCookieName {
			viewerCookie = c
		}
	}
	if viewerCookie == nil {
		t.Fatalf("expected viewer cookie")
	}
	rViewer := doJSONReq(srv, http.MethodPost, "/api/carpool/backfill-code", map[string]any{"code": boot.DefaultCarpoolCode}, viewerCookie, "")
	if rViewer.Code != http.StatusForbidden {
		t.Fatalf("viewer backfill-code expected 403, got %d", rViewer.Code)
	}

	// 3. Owner login
	rOwner := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_backfill_test"}, nil, "")
	var ownerCookie *http.Cookie
	for _, c := range rOwner.Result().Cookies() {
		if c.Name == sessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("expected owner cookie")
	}

	// 4. Cross-origin owner request -> 403
	crossReq := httptest.NewRequest(http.MethodPost, "http://scout.local/api/carpool/backfill-code", strings.NewReader(`{"code":"`+boot.DefaultCarpoolCode+`"}`))
	crossReq.Header.Set("Content-Type", "application/json")
	crossReq.Header.Set("Origin", "https://evil.example")
	crossReq.Header.Set("X-Requested-With", "agy-scout")
	crossReq.AddCookie(ownerCookie)
	crossRec := httptest.NewRecorder()
	srv.ServeHTTP(crossRec, crossReq)
	if crossRec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin owner backfill-code expected 403, got %d", crossRec.Code)
	}

	// 5. Simulate legacy default carpool (empty code_enc, old code_hint) -> reveal returns 409
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw db: %v", err)
	}
	defer rawDB.Close()
	if _, err := rawDB.Exec(`UPDATE carpools SET code_enc='', code_hint='AGYS-****-OLD1' WHERE id=?`, boot.DefaultCarpool.ID); err != nil {
		t.Fatalf("clear default code_enc: %v", err)
	}
	if r409 := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, ownerCookie, ""); r409.Code != http.StatusConflict {
		t.Fatalf("expected 409 before backfill, got %d body=%s", r409.Code, r409.Body.String())
	}

	// 6. Invalid format -> 400
	if rBad := doJSONReq(srv, http.MethodPost, "/api/carpool/backfill-code", map[string]any{"code": "bad"}, ownerCookie, ""); rBad.Code != http.StatusBadRequest {
		t.Fatalf("invalid format backfill-code expected 400, got %d body=%s", rBad.Code, rBad.Body.String())
	}

	// 7. Wrong valid-format code -> 400
	if rWrong := doJSONReq(srv, http.MethodPost, "/api/carpool/backfill-code", map[string]any{"code": "AGYS-AAAA-BBBB-CCCC"}, ownerCookie, ""); rWrong.Code != http.StatusBadRequest {
		t.Fatalf("wrong code backfill-code expected 400, got %d body=%s", rWrong.Code, rWrong.Body.String())
	}

	// 8. Matching lowercase/no-hyphen code -> 200, no-store, no plaintext leak, unlocks reveal
	compactLower := strings.ToLower(strings.ReplaceAll(strings.TrimPrefix(boot.DefaultCarpoolCode, "AGYS-"), "-", ""))
	rBackfill := doJSONReq(srv, http.MethodPost, "/api/carpool/backfill-code", map[string]any{"code": compactLower}, ownerCookie, "")
	if rBackfill.Code != http.StatusOK {
		t.Fatalf("valid backfill-code expected 200, got %d body=%s", rBackfill.Code, rBackfill.Body.String())
	}
	if !strings.Contains(rBackfill.Header().Get("Cache-Control"), "no-store") {
		t.Fatalf("expected no-store header on backfill-code")
	}
	bodyStr := rBackfill.Body.String()
	if strings.Contains(bodyStr, boot.DefaultCarpoolCode) || strings.Contains(bodyStr, "code_enc") {
		t.Fatalf("backfill-code response leaked plaintext code or code_enc: %s", bodyStr)
	}
	var bfResp struct {
		OK      bool            `json:"ok"`
		Carpool storage.Carpool `json:"carpool"`
	}
	if err := json.Unmarshal(rBackfill.Body.Bytes(), &bfResp); err != nil {
		t.Fatalf("decode backfill resp: %v", err)
	}
	if !bfResp.OK || !bfResp.Carpool.CanRevealCode {
		t.Fatalf("unexpected backfill resp: %+v", bfResp)
	}
	rReveal := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, ownerCookie, "")
	if rReveal.Code != http.StatusOK {
		t.Fatalf("reveal-code after backfill expected 200, got %d body=%s", rReveal.Code, rReveal.Body.String())
	}
	var revResp struct {
		CarpoolCode string `json:"carpool_code"`
	}
	if err := json.Unmarshal(rReveal.Body.Bytes(), &revResp); err != nil || revResp.CarpoolCode != boot.DefaultCarpoolCode {
		t.Fatalf("reveal-code after backfill got=%q err=%v want %q", revResp.CarpoolCode, err, boot.DefaultCarpoolCode)
	}

	// 9. Second carpool: clear code_enc -> 409 -> /api/carpool/enter triggers auto-backfill -> reveal 200
	rCp2 := doJSONReq(srv, http.MethodPost, "/api/owner/carpools", map[string]any{"name": "自动回填车队"}, ownerCookie, "")
	var cp2Resp struct {
		Carpool     storage.Carpool `json:"carpool"`
		CarpoolCode string          `json:"carpool_code"`
	}
	if err := json.Unmarshal(rCp2.Body.Bytes(), &cp2Resp); err != nil {
		t.Fatalf("decode create carpool 2: %v", err)
	}
	_ = doJSONReq(srv, http.MethodPost, "/api/owner/switch-carpool", map[string]any{"carpool_id": cp2Resp.Carpool.ID}, ownerCookie, "")
	if _, err := rawDB.Exec(`UPDATE carpools SET code_enc='' WHERE id=?`, cp2Resp.Carpool.ID); err != nil {
		t.Fatalf("clear cp2 code_enc: %v", err)
	}
	if r409 := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, ownerCookie, ""); r409.Code != http.StatusConflict {
		t.Fatalf("expected 409 before auto-backfill, got %d", r409.Code)
	}
	rEnter2 := doJSONReq(srv, http.MethodPost, "/api/carpool/enter", map[string]any{"code": cp2Resp.CarpoolCode}, nil, "")
	if rEnter2.Code != http.StatusOK {
		t.Fatalf("enter cp2 expected 200, got %d body=%s", rEnter2.Code, rEnter2.Body.String())
	}
	rReveal2 := doJSONReq(srv, http.MethodPost, "/api/carpool/reveal-code", nil, ownerCookie, "")
	if rReveal2.Code != http.StatusOK {
		t.Fatalf("reveal cp2 after auto-backfill expected 200, got %d body=%s", rReveal2.Code, rReveal2.Body.String())
	}
	var rev2 struct {
		CarpoolID   int64  `json:"carpool_id"`
		CarpoolCode string `json:"carpool_code"`
	}
	if err := json.Unmarshal(rReveal2.Body.Bytes(), &rev2); err != nil || rev2.CarpoolID != cp2Resp.Carpool.ID || rev2.CarpoolCode != cp2Resp.CarpoolCode {
		t.Fatalf("reveal cp2 after auto-backfill got=%+v err=%v want code %q", rev2, err, cp2Resp.CarpoolCode)
	}
}

func TestCarpoolPlanNameSettingsAndDashboard(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "plan_srv.db")
	store, err := storage.OpenServerStore(dbPath)
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	if _, err := store.EnsureBootstrap("agys_own_plan_test"); err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)

	rOwner := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_plan_test"}, nil, "")
	var ownerCookie *http.Cookie
	for _, c := range rOwner.Result().Cookies() {
		if c.Name == sessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("expected owner cookie")
	}

	// 1. Set plan_name via PUT /api/admin/settings
	rSet := doJSONReq(srv, http.MethodPut, "/api/admin/settings", map[string]any{
		"name":      "家庭车队",
		"plan_name": "Google 家庭组 Ultra 20x",
		"max_seats": 5,
	}, ownerCookie, "")
	if rSet.Code != http.StatusOK {
		t.Fatalf("PUT /api/admin/settings expected 200, got %d body=%s", rSet.Code, rSet.Body.String())
	}

	// 2. True stale-AuthContext interleaving: capture old AuthContext, update plan_name directly in store, then invoke handleAdminUpdateSettings with omitted plan_name
	cps, err := store.ListCarpools()
	if err != nil || len(cps) == 0 {
		t.Fatalf("ListCarpools: err=%v len=%d", err, len(cps))
	}
	staleCarpool := cps[0]
	staleCarpool.PlanName = "Old Plan"
	staleAuth := &AuthContext{
		Role:      storage.SessionTypeOwner,
		IsOwner:   true,
		CarpoolID: staleCarpool.ID,
		Carpool:   &staleCarpool,
	}
	if _, err := store.UpdateCarpoolSettingsWithPlan(staleCarpool.ID, staleCarpool.Name, "Concurrent New Plan", staleCarpool.MaxSeats, staleCarpool.BoundAccounts, staleCarpool.StrictAccountMatch); err != nil {
		t.Fatalf("concurrent UpdateCarpoolSettingsWithPlan: %v", err)
	}
	staleBody := bytes.NewBufferString(`{"name":"并发改名车队","max_seats":7}`)
	staleReq := httptest.NewRequest(http.MethodPut, "http://scout.local/api/admin/settings", staleBody)
	staleReq.Header.Set("Content-Type", "application/json")
	staleRec := httptest.NewRecorder()
	srv.handleAdminUpdateSettings(staleRec, staleReq, staleAuth)
	if staleRec.Code != http.StatusOK {
		t.Fatalf("stale handleAdminUpdateSettings expected 200, got %d body=%s", staleRec.Code, staleRec.Body.String())
	}

	// Verify DB preserved Concurrent New Plan while updating name & max_seats
	afterStale, err := store.GetCarpoolByID(staleCarpool.ID)
	if err != nil || afterStale == nil {
		t.Fatalf("GetCarpoolByID after stale update: err=%v cp=%+v", err, afterStale)
	}
	if afterStale.PlanName != "Concurrent New Plan" || afterStale.Name != "并发改名车队" || afterStale.MaxSeats != 7 {
		t.Fatalf("stale auth overwrote plan_name or failed to update fields: %+v", afterStale)
	}

	// 3. GET /api/dashboard returns the concurrently updated plan_name
	rDash := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=all", nil, ownerCookie, "")
	if rDash.Code != http.StatusOK {
		t.Fatalf("GET /api/dashboard expected 200, got %d body=%s", rDash.Code, rDash.Body.String())
	}
	var dash struct {
		PlanName   string `json:"plan_name"`
		PlanSource string `json:"plan_source"`
	}
	if err := json.Unmarshal(rDash.Body.Bytes(), &dash); err != nil {
		t.Fatalf("decode dashboard: %v", err)
	}
	if dash.PlanName != "Concurrent New Plan" || dash.PlanSource != "configured" {
		t.Fatalf("unexpected plan fields after omitted update: %+v", dash)
	}

	// 4. Explicit empty string clears plan_name
	rClear := doJSONReq(srv, http.MethodPut, "/api/admin/settings", map[string]any{
		"name":      "家庭车队",
		"plan_name": "",
		"max_seats": 6,
	}, ownerCookie, "")
	if rClear.Code != http.StatusOK {
		t.Fatalf("PUT /api/admin/settings clear plan_name expected 200, got %d body=%s", rClear.Code, rClear.Body.String())
	}
	rDash2 := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=all", nil, ownerCookie, "")
	var dash2 struct {
		PlanName   string `json:"plan_name"`
		PlanSource string `json:"plan_source"`
	}
	if err := json.Unmarshal(rDash2.Body.Bytes(), &dash2); err != nil {
		t.Fatalf("decode dashboard2: %v", err)
	}
	if dash2.PlanName != "" || dash2.PlanSource != "" {
		t.Fatalf("expected cleared plan_name, got %+v", dash2)
	}
}

func TestMemberTelegramEndpointsAndOwnerIssuance(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("owner-tg-secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp := boot.DefaultCarpool
	m1, tok1, err := store.CreateMember(cp.ID, "alice@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	srv := New(store)

	// 1. Auth boundary: unauthenticated /api/member/telegram -> 401
	if r := doJSONReq(srv, http.MethodGet, "/api/member/telegram", nil, nil, ""); r.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without bearer, got %d", r.Code)
	}

	// 2. Owner logs in and updates telegram config with allow_member_code_bind=false
	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "owner-tg-secret"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login failed: %d", rLogin.Code)
	}
	ownerCookie := rLogin.Result().Cookies()[0]

	rTG := doJSONReq(srv, http.MethodPut, "/api/admin/telegram", map[string]any{
		"enabled":                true,
		"allow_member_code_bind": false,
		"notify_warn_target":     "admin",
		"notify_critical_target": "both",
		"notify_digest_target":   "group",
	}, ownerCookie, "")
	if rTG.Code != http.StatusOK {
		t.Fatalf("PUT /api/admin/telegram failed: %d body=%s", rTG.Code, rTG.Body.String())
	}
	// Omitting allow_member_code_bind preserves false
	rTG2 := doJSONReq(srv, http.MethodPut, "/api/admin/telegram", map[string]any{
		"enabled":                true,
		"notify_warn_target":     "admin",
		"notify_critical_target": "both",
		"notify_digest_target":   "group",
	}, ownerCookie, "")
	if rTG2.Code != http.StatusOK {
		t.Fatalf("PUT /api/admin/telegram omit failed: %d", rTG2.Code)
	}
	rawCfg, _ := store.GetTelegramConfigRaw(cp.ID)
	if rawCfg.MemberCodeBindAllowed() {
		t.Fatalf("expected allow_member_code_bind preserved as false")
	}

	// 3. Member GET /api/member/telegram
	rStatus := doJSONReq(srv, http.MethodGet, "/api/member/telegram", nil, nil, tok1)
	if rStatus.Code != http.StatusOK {
		t.Fatalf("GET /api/member/telegram failed: %d body=%s", rStatus.Code, rStatus.Body.String())
	}
	var stPayload struct {
		AllowCodeBind bool `json:"allow_code_bind"`
		Bound         bool `json:"bound"`
	}
	if err := json.Unmarshal(rStatus.Body.Bytes(), &stPayload); err != nil {
		t.Fatalf("decode member tg status: %v", err)
	}
	if stPayload.AllowCodeBind || stPayload.Bound {
		t.Fatalf("unexpected initial status: %+v", stPayload)
	}

	// 4. Member POST /api/member/telegram/bind-token
	rBind := doJSONReq(srv, http.MethodPost, "/api/member/telegram/bind-token", nil, nil, tok1)
	if rBind.Code != http.StatusCreated {
		t.Fatalf("POST /api/member/telegram/bind-token failed: %d body=%s", rBind.Code, rBind.Body.String())
	}
	var bt struct {
		BindToken     string `json:"bind_token"`
		ManualCommand string `json:"manual_command"`
	}
	if err := json.Unmarshal(rBind.Body.Bytes(), &bt); err != nil {
		t.Fatalf("decode bind token: %v", err)
	}
	if !strings.HasPrefix(bt.BindToken, "TGB_") || bt.ManualCommand != "/bind "+bt.BindToken {
		t.Fatalf("unexpected bind token response: %+v", bt)
	}

	// Simulate binding via storage (use context.Background, never ResponseRecorder.Result().Request)
	if _, _, err := store.ConsumeTGBindTokenContext(context.Background(), bt.BindToken, []int64{cp.ID}, "12345678"); err != nil {
		t.Fatalf("ConsumeTGBindTokenContext: %v", err)
	}

	// 5. Member PUT /api/member/telegram/prefs
	f := false
	rPrefs := doJSONReq(srv, http.MethodPut, "/api/member/telegram/prefs", map[string]any{
		"notify_alerts": f,
		"mute_duration": "2h",
	}, nil, tok1)
	if rPrefs.Code != http.StatusOK {
		t.Fatalf("PUT /api/member/telegram/prefs failed: %d body=%s", rPrefs.Code, rPrefs.Body.String())
	}
	mAfter, _ := store.GetMemberByIDInCarpool(cp.ID, m1.ID)
	if mAfter.TGNotifyAlerts || !mAfter.TGNotifyDigest || mAfter.TGMutedUntil == "" {
		t.Fatalf("unexpected member prefs after PUT: %+v", mAfter)
	}

	// 6. Member DELETE /api/member/telegram
	rUnbind := doJSONReq(srv, http.MethodDelete, "/api/member/telegram", nil, nil, tok1)
	if rUnbind.Code != http.StatusOK {
		t.Fatalf("DELETE /api/member/telegram failed: %d body=%s", rUnbind.Code, rUnbind.Body.String())
	}
	mUnbound, _ := store.GetMemberByIDInCarpool(cp.ID, m1.ID)
	if mUnbound.TGUserID != "" || mUnbound.TGMutedUntil != "" {
		t.Fatalf("expected unbound member, got %+v", mUnbound)
	}

	// 7. Owner POST /api/admin/members/{id}/tg-bind-token
	memberIDStr := strconv.FormatInt(m1.ID, 10)
	rOwnerBT := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+memberIDStr+"/tg-bind-token", nil, ownerCookie, "")
	if rOwnerBT.Code != http.StatusCreated {
		t.Fatalf("owner tg-bind-token failed: %d body=%s", rOwnerBT.Code, rOwnerBT.Body.String())
	}
	// Member bearer must NOT call owner endpoint
	rForbidden := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+memberIDStr+"/tg-bind-token", nil, nil, tok1)
	if rForbidden.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for member calling owner tg-bind-token, got %d", rForbidden.Code)
	}

	// 8. Tenant isolation: carpool 1 owner cannot issue bind token for carpool 2 member
	cp2, _, err := store.CreateCarpool("二号车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp2: %v", err)
	}
	m2, _, err := store.CreateMember(cp2.ID, "bob@example.com", "Bob", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember m2: %v", err)
	}
	rCross := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+strconv.FormatInt(m2.ID, 10)+"/tg-bind-token", nil, ownerCookie, "")
	if rCross.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for cross-carpool owner tg-bind-token, got %d body=%s", rCross.Code, rCross.Body.String())
	}

	// 9. getMe failure fallback: still returns bind_token & manual_command with empty bot_username & deep_link
	failTG := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "telegram unavailable", http.StatusBadGateway)
	}))
	defer failTG.Close()
	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := notify.New(store, eng, guard.DefaultLocation())
	n.SetAPIBase(failTG.URL)
	srvWithFailTG := NewWithOptions(store, Options{Engine: eng, Notifier: n})
	_, _ = store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:  true,
		BotToken: "123:FAILTOK",
	})
	rFallback := doJSONReq(srvWithFailTG, http.MethodPost, "/api/member/telegram/bind-token", nil, nil, tok1)
	if rFallback.Code != http.StatusCreated {
		t.Fatalf("bind-token getMe fallback expected 201, got %d body=%s", rFallback.Code, rFallback.Body.String())
	}
	var fb struct {
		BindToken     string `json:"bind_token"`
		BotUsername   string `json:"bot_username"`
		DeepLink      string `json:"deep_link"`
		ManualCommand string `json:"manual_command"`
	}
	if err := json.Unmarshal(rFallback.Body.Bytes(), &fb); err != nil {
		t.Fatalf("decode fallback bind-token: %v", err)
	}
	if !strings.HasPrefix(fb.BindToken, "TGB_") || fb.ManualCommand != "/bind "+fb.BindToken || fb.BotUsername != "" || fb.DeepLink != "" {
		t.Fatalf("unexpected getMe fallback response: %+v", fb)
	}
}

func TestAdminUsageAdjustmentEndpointsAndDashboard(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("owner-adj-secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp := boot.DefaultCarpool
	alice, tokAlice, err := store.CreateMember(cp.ID, "alice@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember alice: %v", err)
	}
	aliceIDStr := strconv.FormatInt(alice.ID, 10)
	srv := New(store)

	// Login as viewer and owner
	rEnter := doJSONReq(srv, http.MethodPost, "/api/carpool/enter", map[string]any{"code": boot.DefaultCarpoolCode}, nil, "")
	if rEnter.Code != http.StatusOK {
		t.Fatalf("viewer enter failed: %d", rEnter.Code)
	}
	viewerCookie := rEnter.Result().Cookies()[0]

	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "owner-adj-secret"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login failed: %d", rLogin.Code)
	}
	ownerCookie := rLogin.Result().Cookies()[0]

	// 1. Auth & CSRF boundaries
	if r := doJSONReq(srv, http.MethodGet, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", nil, nil, ""); r.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauth GET adjustments, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodGet, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", nil, viewerCookie, ""); r.Code != http.StatusForbidden {
		t.Fatalf("expected 403 viewer GET adjustments, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", map[string]any{
		"pool": "gemini", "mode": "delta", "window_key": "7d", "amount_usd": 10,
	}, nil, tokAlice); r.Code != http.StatusForbidden {
		t.Fatalf("expected 403 bearer POST adjustment, got %d", r.Code)
	}
	reqNoCSRF := httptest.NewRequest(http.MethodPost, "http://scout.local/api/admin/members/"+aliceIDStr+"/usage-adjustments", bytes.NewBufferString(`{"pool":"gemini","mode":"delta","amount_usd":10}`))
	reqNoCSRF.Header.Set("Content-Type", "application/json")
	reqNoCSRF.Header.Set("Origin", "http://scout.local")
	reqNoCSRF.AddCookie(ownerCookie)
	recNoCSRF := httptest.NewRecorder()
	srv.ServeHTTP(recNoCSRF, reqNoCSRF)
	if recNoCSRF.Code != http.StatusForbidden {
		t.Fatalf("expected 403 missing CSRF header POST, got %d", recNoCSRF.Code)
	}
	reqDelNoCSRF := httptest.NewRequest(http.MethodDelete, "http://scout.local/api/admin/usage-adjustments/1", nil)
	reqDelNoCSRF.Header.Set("Origin", "http://scout.local")
	reqDelNoCSRF.AddCookie(ownerCookie)
	recDelNoCSRF := httptest.NewRecorder()
	srv.ServeHTTP(recDelNoCSRF, reqDelNoCSRF)
	if recDelNoCSRF.Code != http.StatusForbidden {
		t.Fatalf("expected 403 missing CSRF header DELETE, got %d", recDelNoCSRF.Code)
	}

	// 2. Ingest initial usage event ($100) for Alice via custom price gemini-adj-100
	now := time.Now().UTC().Truncate(time.Second)
	rPrice := doJSONReq(srv, http.MethodPost, "/api/admin/pricing", map[string]any{
		"model_pattern": "gemini-adj-100", "match_type": "exact", "pool": "gemini",
		"input_price": 0, "cache_read_price": 0, "output_price": 100, "enabled": true,
	}, ownerCookie, "")
	if rPrice.Code != http.StatusOK {
		t.Fatalf("upsert pricing failed: %d body=%s", rPrice.Code, rPrice.Body.String())
	}
	rIng1 := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"usage": []map[string]any{
			{
				"session_hash": "srvadj0000000001", "step_index": 1,
				"created_at": now.Add(-10 * time.Minute).Format(time.RFC3339),
				"model":      "gemini-adj-100", "output_tokens": 1_000_000, // $100
			},
		},
	}, nil, tokAlice)
	if rIng1.Code != http.StatusOK {
		t.Fatalf("ingest1 failed: %d body=%s", rIng1.Code, rIng1.Body.String())
	}

	// 3. Owner GET /api/admin/members/{id}/usage-adjustments
	rGet := doJSONReq(srv, http.MethodGet, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", nil, ownerCookie, "")
	if rGet.Code != http.StatusOK {
		t.Fatalf("GET member adjustments failed: %d body=%s", rGet.Code, rGet.Body.String())
	}
	var getPayload struct {
		CurrentSpent       map[string]map[string]float64 `json:"current_spent"`
		DefaultEffectiveAt map[string]map[string]string  `json:"default_effective_at"`
		Adjustments        []storage.UsageAdjustment     `json:"adjustments"`
	}
	if err := json.Unmarshal(rGet.Body.Bytes(), &getPayload); err != nil {
		t.Fatalf("decode getPayload: %v", err)
	}
	if math.Abs(getPayload.CurrentSpent["gemini"]["7d"]-100) > 0.01 || getPayload.DefaultEffectiveAt["gemini"]["7d"] == "" {
		t.Fatalf("unexpected initial getPayload: %+v", getPayload)
	}

	// 4. POST set_total -> $500 on gemini 7d
	rSet := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", map[string]any{
		"pool": "gemini", "mode": "set_total", "window_key": "7d", "target_usd": 500, "note": "补录旧数据",
	}, ownerCookie, "")
	if rSet.Code != http.StatusCreated {
		t.Fatalf("POST set_total failed: %d body=%s", rSet.Code, rSet.Body.String())
	}
	var setResp struct {
		Adjustment       storage.UsageAdjustment `json:"adjustment"`
		PreviousSpentUSD float64                 `json:"previous_spent_usd"`
		NewSpentUSD      float64                 `json:"new_spent_usd"`
	}
	if err := json.Unmarshal(rSet.Body.Bytes(), &setResp); err != nil {
		t.Fatalf("decode setResp: %v", err)
	}
	if math.Abs(setResp.PreviousSpentUSD-100) > 0.01 || math.Abs(setResp.NewSpentUSD-500) > 0.01 || math.Abs(setResp.Adjustment.AmountUSD-400) > 0.01 {
		t.Fatalf("unexpected setResp: %+v", setResp)
	}

	// Check dashboard pool=all, pool=gemini, pool=claude_gpt
	checkDashMember := func(pool string) (total, gem, adj float64) {
		t.Helper()
		r := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool="+pool, nil, ownerCookie, "")
		if r.Code != http.StatusOK {
			t.Fatalf("dashboard pool=%s failed: %d body=%s", pool, r.Code, r.Body.String())
		}
		var d struct {
			Members []struct {
				TotalSpent          float64 `json:"total_spent_usd"`
				GeminiSpent         float64 `json:"gemini_spent_usd"`
				ManualAdjustmentUSD float64 `json:"manual_adjustment_usd"`
			} `json:"members"`
		}
		if err := json.Unmarshal(r.Body.Bytes(), &d); err != nil {
			t.Fatalf("decode dashboard pool=%s: %v", pool, err)
		}
		if len(d.Members) != 1 {
			t.Fatalf("expected 1 member, got %d", len(d.Members))
		}
		return d.Members[0].TotalSpent, d.Members[0].GeminiSpent, d.Members[0].ManualAdjustmentUSD
	}
	if tot, _, adj := checkDashMember("all"); math.Abs(tot-500) > 0.01 || math.Abs(adj-400) > 0.01 {
		t.Fatalf("pool=all expected tot=500 adj=400, got tot=%.2f adj=%.2f", tot, adj)
	}
	if _, gem, adj := checkDashMember("gemini"); math.Abs(gem-500) > 0.01 || math.Abs(adj-400) > 0.01 {
		t.Fatalf("pool=gemini expected gem=500 adj=400, got gem=%.2f adj=%.2f", gem, adj)
	}
	if _, _, adj := checkDashMember("claude_gpt"); adj != 0 {
		t.Fatalf("pool=claude_gpt expected adj=0, got %.2f", adj)
	}

	// 5. Subsequent real usage (+$25) continues billing on top of $500 -> $525
	rIng2 := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"usage": []map[string]any{
			{
				"session_hash": "srvadj0000000002", "step_index": 1,
				"created_at": now.Add(-1 * time.Minute).Format(time.RFC3339),
				"model":      "gemini-adj-100", "output_tokens": 250_000, // $25
			},
		},
	}, nil, tokAlice)
	if rIng2.Code != http.StatusOK {
		t.Fatalf("ingest2 failed: %d", rIng2.Code)
	}
	if tot, _, adj := checkDashMember("all"); math.Abs(tot-525) > 0.01 || math.Abs(adj-400) > 0.01 {
		t.Fatalf("after continuous billing expected tot=525 adj=400, got tot=%.2f adj=%.2f", tot, adj)
	}

	// 6. Delta mode (+10 and -15) & validation failures
	rDeltaPos := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", map[string]any{
		"pool": "gemini", "mode": "delta", "window_key": "7d", "amount_usd": 10,
	}, ownerCookie, "")
	if rDeltaPos.Code != http.StatusCreated {
		t.Fatalf("delta +10 failed: %d body=%s", rDeltaPos.Code, rDeltaPos.Body.String())
	}
	rDeltaNeg := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", map[string]any{
		"pool": "gemini", "mode": "delta", "window_key": "7d", "amount_usd": -15,
	}, ownerCookie, "")
	if rDeltaNeg.Code != http.StatusCreated {
		t.Fatalf("delta -15 failed: %d body=%s", rDeltaNeg.Code, rDeltaNeg.Body.String())
	}
	if tot, _, adj := checkDashMember("all"); math.Abs(tot-520) > 0.01 || math.Abs(adj-395) > 0.01 {
		t.Fatalf("after +10/-15 deltas expected tot=520 adj=395, got tot=%.2f adj=%.2f", tot, adj)
	}

	// Validation errors
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", map[string]any{
		"pool": "gemini", "mode": "delta", "window_key": "7d", "amount_usd": 0,
	}, ownerCookie, ""); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 zero delta, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", map[string]any{
		"pool": "gemini", "mode": "set_total", "window_key": "7d", "target_usd": -5,
	}, ownerCookie, ""); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 negative target, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", map[string]any{
		"pool": "gemini", "mode": "set_total", "window_key": "7d", "target_usd": 600,
		"effective_at": now.Add(-15 * 24 * time.Hour).Format(time.RFC3339),
	}, ownerCookie, ""); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 out-of-window effective_at for set_total, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+aliceIDStr+"/usage-adjustments", map[string]any{
		"pool": "all", "mode": "delta", "window_key": "7d", "amount_usd": 10,
	}, ownerCookie, ""); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 invalid pool, got %d", r.Code)
	}

	// 7. Cross-carpool isolation
	cp2, _, err := store.CreateCarpool("二号隔离车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool cp2: %v", err)
	}
	bob, _, err := store.CreateMember(cp2.ID, "bob@example.com", "Bob", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember bob: %v", err)
	}
	bobAdj, err := store.CreateUsageAdjustment(cp2.ID, bob.ID, "gemini", 50, now, "cp2", now)
	if err != nil {
		t.Fatalf("CreateUsageAdjustment bob: %v", err)
	}
	if r := doJSONReq(srv, http.MethodGet, "/api/admin/members/"+strconv.FormatInt(bob.ID, 10)+"/usage-adjustments", nil, ownerCookie, ""); r.Code != http.StatusNotFound {
		t.Fatalf("expected 404 cross-carpool GET, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/members/"+strconv.FormatInt(bob.ID, 10)+"/usage-adjustments", map[string]any{
		"pool": "gemini", "mode": "delta", "window_key": "7d", "amount_usd": 10,
	}, ownerCookie, ""); r.Code != http.StatusNotFound {
		t.Fatalf("expected 404 cross-carpool POST, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/admin/usage-adjustments/"+strconv.FormatInt(bobAdj.ID, 10), nil, ownerCookie, ""); r.Code != http.StatusNotFound {
		t.Fatalf("expected 404 cross-carpool DELETE, got %d", r.Code)
	}

	// 8. List & DELETE original set_total adjustment -> reverts cleanly by $400
	rList := doJSONReq(srv, http.MethodGet, "/api/admin/usage-adjustments?member_id="+aliceIDStr, nil, ownerCookie, "")
	if rList.Code != http.StatusOK {
		t.Fatalf("GET list adjustments failed: %d", rList.Code)
	}
	var listResp struct {
		Adjustments []storage.UsageAdjustment `json:"adjustments"`
	}
	if err := json.Unmarshal(rList.Body.Bytes(), &listResp); err != nil || len(listResp.Adjustments) != 3 {
		t.Fatalf("expected 3 adjustments, got %+v err=%v", listResp, err)
	}
	rDel := doJSONReq(srv, http.MethodDelete, "/api/admin/usage-adjustments/"+strconv.FormatInt(setResp.Adjustment.ID, 10), nil, ownerCookie, "")
	if rDel.Code != http.StatusOK {
		t.Fatalf("DELETE adjustment failed: %d body=%s", rDel.Code, rDel.Body.String())
	}
	if tot, _, adj := checkDashMember("all"); math.Abs(tot-120) > 0.01 || math.Abs(adj-(-5)) > 0.01 {
		t.Fatalf("after DELETE expected tot=120 adj=-5, got tot=%.2f adj=%.2f", tot, adj)
	}
}

func TestWebTitleAndFaviconAssets(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	if _, err := store.EnsureBootstrap("agys_own_test_secret"); err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)

	// 1. Index HTML title and icon links
	rIndex := httptest.NewRecorder()
	srv.ServeHTTP(rIndex, httptest.NewRequest(http.MethodGet, "http://scout.local/", nil))
	if rIndex.Code != http.StatusOK {
		t.Fatalf("GET / expected 200, got %d", rIndex.Code)
	}
	html := rIndex.Body.String()
	for _, want := range []string{
		"<title>AGY拼车中心</title>",
		`<link rel="icon" type="image/svg+xml" href="/static/favicon.svg"`,
		`<link rel="icon" href="/favicon.ico"`,
		`<link rel="apple-touch-icon" sizes="180x180" href="/static/apple-touch-icon.png"`,
		`<img src="/static/favicon.svg"`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("GET / HTML missing %q", want)
		}
	}
	if got := strings.Count(html, `src="/static/favicon.svg"`); got != 2 {
		t.Fatalf("GET / HTML expected 2 brand-mark images using /static/favicon.svg, got %d", got)
	}

	// 2. /favicon.ico returns valid ICO payload
	rIco := httptest.NewRecorder()
	srv.ServeHTTP(rIco, httptest.NewRequest(http.MethodGet, "http://scout.local/favicon.ico", nil))
	if rIco.Code != http.StatusOK {
		t.Fatalf("GET /favicon.ico expected 200, got %d", rIco.Code)
	}
	if ct := rIco.Header().Get("Content-Type"); !strings.Contains(ct, "image/x-icon") {
		t.Fatalf("GET /favicon.ico unexpected Content-Type: %q", ct)
	}
	if !bytes.HasPrefix(rIco.Body.Bytes(), []byte{0x00, 0x00, 0x01, 0x00}) {
		t.Fatalf("GET /favicon.ico missing ICO magic header, len=%d", rIco.Body.Len())
	}

	// 3. /static/favicon.svg returns SVG asset
	rSvg := httptest.NewRecorder()
	srv.ServeHTTP(rSvg, httptest.NewRequest(http.MethodGet, "http://scout.local/static/favicon.svg", nil))
	if rSvg.Code != http.StatusOK {
		t.Fatalf("GET /static/favicon.svg expected 200, got %d", rSvg.Code)
	}
	if ct := rSvg.Header().Get("Content-Type"); !strings.Contains(ct, "image/svg+xml") {
		t.Fatalf("GET /static/favicon.svg unexpected Content-Type: %q", ct)
	}
	if !strings.Contains(rSvg.Body.String(), `viewBox="0 0 64 64"`) {
		t.Fatalf("GET /static/favicon.svg missing expected viewBox")
	}

	// 4. /static/apple-touch-icon.png returns valid PNG payload
	rPng := httptest.NewRecorder()
	srv.ServeHTTP(rPng, httptest.NewRequest(http.MethodGet, "http://scout.local/static/apple-touch-icon.png", nil))
	if rPng.Code != http.StatusOK {
		t.Fatalf("GET /static/apple-touch-icon.png expected 200, got %d", rPng.Code)
	}
	if ct := rPng.Header().Get("Content-Type"); !strings.Contains(ct, "image/png") {
		t.Fatalf("GET /static/apple-touch-icon.png unexpected Content-Type: %q", ct)
	}
	if !bytes.HasPrefix(rPng.Body.Bytes(), []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		t.Fatalf("GET /static/apple-touch-icon.png missing PNG magic header, len=%d", rPng.Body.Len())
	}
}

func TestOfficialQuotaResetCycleEndpointsAndIngest(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("owner-reset-secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp := boot.DefaultCarpool
	alice, tokAlice, err := store.CreateMember(cp.ID, "reset-cycle@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	srv := New(store)

	rEnter := doJSONReq(srv, http.MethodPost, "/api/carpool/enter", map[string]any{"code": boot.DefaultCarpoolCode}, nil, "")
	if rEnter.Code != http.StatusOK {
		t.Fatalf("viewer enter failed: %d", rEnter.Code)
	}
	viewerCookie := rEnter.Result().Cookies()[0]
	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "owner-reset-secret"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login failed: %d", rLogin.Code)
	}
	ownerCookie := rLogin.Result().Cookies()[0]

	// Custom price: 1M output tokens = $100.
	rPrice := doJSONReq(srv, http.MethodPost, "/api/admin/pricing", map[string]any{
		"model_pattern": "gemini-reset-100", "match_type": "exact", "pool": "gemini",
		"input_price": 0, "cache_read_price": 0, "output_price": 100, "enabled": true,
	}, ownerCookie, "")
	if rPrice.Code != http.StatusOK {
		t.Fatalf("upsert pricing failed: %d body=%s", rPrice.Code, rPrice.Body.String())
	}
	now := time.Now().UTC().Truncate(time.Second)
	rIng := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"usage": []map[string]any{
			{"session_hash": "resetcycle000001", "step_index": 1, "created_at": now.Add(-10 * time.Minute).Format(time.RFC3339), "model": "gemini-reset-100", "output_tokens": 1_000_000},
		},
	}, nil, tokAlice)
	if rIng.Code != http.StatusOK {
		t.Fatalf("ingest usage failed: %d body=%s", rIng.Code, rIng.Body.String())
	}

	resetAt := now.Add(5 * 24 * time.Hour)
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.80, ResetTime: resetAt.Format(time.RFC3339), ObservedAt: now.Add(-20 * time.Second).Format(time.RFC3339),
	}, storage.QuotaSourceManual, alice.ID); err != nil {
		t.Fatalf("seed snapshot: %v", err)
	}

	dashPoolWin := func(pool, win string) (spent float64, hasSnap bool, cycleResetAt string) {
		t.Helper()
		r := doJSONReq(srv, http.MethodGet, "/api/dashboard?window="+win+"&pool="+pool, nil, ownerCookie, "")
		if r.Code != http.StatusOK {
			t.Fatalf("dashboard failed: %d body=%s", r.Code, r.Body.String())
		}
		var d struct {
			Pools []struct {
				Pool                string  `json:"pool"`
				WindowKey           string  `json:"window_key"`
				SpentUSD            float64 `json:"spent_usd"`
				HasOfficialSnapshot bool    `json:"has_official_snapshot"`
				CycleResetAt        string  `json:"cycle_reset_at"`
			} `json:"pools"`
		}
		if err := json.Unmarshal(r.Body.Bytes(), &d); err != nil {
			t.Fatalf("decode dashboard: %v", err)
		}
		for _, p := range d.Pools {
			if p.Pool == pool && p.WindowKey == win {
				return p.SpentUSD, p.HasOfficialSnapshot, p.CycleResetAt
			}
		}
		return 0, false, ""
	}
	dashPool := func(pool string) (spent float64, hasSnap bool) {
		spent, hasSnap, _ = dashPoolWin(pool, "7d")
		return spent, hasSnap
	}

	if spent, hasSnap := dashPool("gemini"); math.Abs(spent-100) > 0.01 || !hasSnap {
		t.Fatalf("expected initial $100 spend with snapshot, got spent=%.2f hasSnap=%v", spent, hasSnap)
	}

	// 1. Non-owner manual reset_cycle => 403 without writing.
	rViewerManual := doJSONReq(srv, http.MethodPost, "/api/official-quotas/manual", map[string]any{
		"bucket_id": "gemini-weekly", "remaining_pct": 80, "reset_time": resetAt.Format(time.RFC3339), "reset_cycle": true,
	}, viewerCookie, "")
	if rViewerManual.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for viewer reset_cycle, got %d body=%s", rViewerManual.Code, rViewerManual.Body.String())
	}

	// 2. Owner manual reset_cycle => 200, zeroes 7d and cascades to 5h, preserves 30d spend.
	rOwnerManual := doJSONReq(srv, http.MethodPost, "/api/official-quotas/manual", map[string]any{
		"bucket_id": "gemini-weekly", "remaining_pct": 80, "reset_time": resetAt.Format(time.RFC3339), "reset_cycle": true,
	}, ownerCookie, "")
	if rOwnerManual.Code != http.StatusOK {
		t.Fatalf("owner manual reset_cycle failed: %d body=%s", rOwnerManual.Code, rOwnerManual.Body.String())
	}
	if spent, hasSnap := dashPool("gemini"); math.Abs(spent) > 0.01 || !hasSnap {
		t.Fatalf("expected owner reset to zero spend and keep snapshot, got spent=%.2f hasSnap=%v", spent, hasSnap)
	}
	if spent5h, _, reset5h := dashPoolWin("gemini", "5h"); math.Abs(spent5h) > 0.01 || reset5h == "" {
		t.Fatalf("expected owner manual reset_cycle on 7d to cascade to 5h, got spent=%.2f reset=%q", spent5h, reset5h)
	}
	if spent30, hasSnap30, reset30 := dashPoolWin("gemini", "30d"); math.Abs(spent30-100) > 0.01 || hasSnap30 || reset30 != "" {
		t.Fatalf("expected owner manual reset_cycle on 7d to preserve 30d spend $100, got spent=%.2f hasSnap=%v reset=%q", spent30, hasSnap30, reset30)
	}

	// 3. Admin reset-cycle auth + missing snapshot boundaries.
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/pools/gemini/reset-cycle", map[string]any{"window": "7d"}, viewerCookie, ""); r.Code != http.StatusForbidden {
		t.Fatalf("expected 403 viewer admin reset-cycle, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/admin/pools/gemini/reset-cycle?window=7d", nil, viewerCookie, ""); r.Code != http.StatusForbidden {
		t.Fatalf("expected 403 viewer admin clear, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/pools/gemini/reset-cycle", map[string]any{"window": "5h"}, ownerCookie, ""); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 missing snapshot, got %d body=%s", r.Code, r.Body.String())
	}

	// 4. Owner reset (empty body defaults to 7d) cascades to 5h and preserves 30d; undo restores both 7d and 5h.
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/pools/gemini/reset-cycle", nil, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("owner admin reset-cycle failed: %d body=%s", r.Code, r.Body.String())
	}
	if spent, hasSnap := dashPool("gemini"); math.Abs(spent) > 0.01 || !hasSnap {
		t.Fatalf("expected admin reset to zero spend, got spent=%.2f hasSnap=%v", spent, hasSnap)
	}
	if spent5h, _, reset5h := dashPoolWin("gemini", "5h"); math.Abs(spent5h) > 0.01 || reset5h == "" {
		t.Fatalf("expected admin 7d reset to cascade to 5h, got spent=%.2f reset=%q", spent5h, reset5h)
	}
	if spent30, _, reset30 := dashPoolWin("gemini", "30d"); math.Abs(spent30-100) > 0.01 || reset30 != "" {
		t.Fatalf("expected admin 7d reset to preserve 30d spend $100, got spent=%.2f reset=%q", spent30, reset30)
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/admin/pools/gemini/reset-cycle?window=7d", nil, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("owner admin clear failed: %d body=%s", r.Code, r.Body.String())
	}
	if spent, _ := dashPool("gemini"); math.Abs(spent-100) > 0.01 {
		t.Fatalf("expected undo to restore $100 spend, got %.2f", spent)
	}
	if spent5h, _, reset5h := dashPoolWin("gemini", "5h"); math.Abs(spent5h-100) > 0.01 || reset5h != "" {
		t.Fatalf("expected 7d undo to restore 5h spend $100, got spent=%.2f reset=%q", spent5h, reset5h)
	}

	// 4b. Direct 30d reset & undo endpoints (without requiring official snapshot).
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/pools/gemini/reset-cycle", map[string]any{"window": "30d"}, viewerCookie, ""); r.Code != http.StatusForbidden {
		t.Fatalf("expected 403 viewer 30d reset-cycle, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/pools/gemini/reset-cycle", map[string]any{"window": "30d"}, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("owner direct 30d reset-cycle failed: %d body=%s", r.Code, r.Body.String())
	}
	if spent30, _, reset30 := dashPoolWin("gemini", "30d"); math.Abs(spent30) > 0.01 || reset30 == "" {
		t.Fatalf("expected direct 30d reset to zero 30d spend, got spent=%.2f reset=%q", spent30, reset30)
	}
	if spent7, _ := dashPool("gemini"); math.Abs(spent7-100) > 0.01 {
		t.Fatalf("direct 30d reset must not alter 7d spend, got %.2f", spent7)
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/admin/pools/gemini/reset-cycle?window=30d", nil, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("owner direct 30d clear failed: %d body=%s", r.Code, r.Body.String())
	}
	if spent30, _, reset30 := dashPoolWin("gemini", "30d"); math.Abs(spent30-100) > 0.01 || reset30 != "" {
		t.Fatalf("expected direct 30d undo to restore $100 spend, got spent=%.2f reset=%q", spent30, reset30)
	}

	// 5. Mid-cycle CLI refill via /api/ingest zeroes 7d and cascades to 5h while preserving 30d spend ($20).
	if _, err := store.InsertUsageEvents(cp.ID, alice.ID, []scanner.UsageRecord{
		{SessionHash: "resetclaude00001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 1_000_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents claude: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "3p-weekly", RemainingFraction: 0.80, ResetTime: resetAt.Format(time.RFC3339), ObservedAt: now.Add(-20 * time.Second).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, alice.ID); err != nil {
		t.Fatalf("seed 3p snapshot: %v", err)
	}
	rRefill := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"official_quotas": []map[string]any{
			{"bucket_id": "3p-weekly", "remaining_fraction": 0.99, "reset_time": resetAt.Format(time.RFC3339), "observed_at": time.Now().UTC().Format(time.RFC3339)},
		},
	}, nil, tokAlice)
	if rRefill.Code != http.StatusOK {
		t.Fatalf("refill ingest failed: %d body=%s", rRefill.Code, rRefill.Body.String())
	}
	snaps, err := store.ListQuotaSnapshots(cp.ID)
	if err != nil {
		t.Fatalf("ListQuotaSnapshots: %v", err)
	}
	foundAnchor := false
	for _, s := range snaps {
		if s.BucketID == "3p-weekly" && s.ResetReason == storage.QuotaResetReasonOfficialRefill && s.DetectedResetAt != "" {
			foundAnchor = true
		}
	}
	if !foundAnchor {
		t.Fatalf("expected official_refill anchor after mid-cycle CLI refill, got %+v", snaps)
	}
	if spent, hasSnap := dashPool("claude_gpt"); math.Abs(spent) > 0.01 || !hasSnap {
		t.Fatalf("expected ingest refill to zero cycle spend, got spent=%.2f hasSnap=%v", spent, hasSnap)
	}
	if spent5h, _, reset5h := dashPoolWin("claude_gpt", "5h"); math.Abs(spent5h) > 0.01 || reset5h == "" {
		t.Fatalf("expected ingest refill on 3p-weekly to cascade to 5h, got spent=%.2f reset=%q", spent5h, reset5h)
	}
	if spent30, hasSnap30, reset30 := dashPoolWin("claude_gpt", "30d"); math.Abs(spent30-20) > 0.01 || hasSnap30 || reset30 != "" {
		t.Fatalf("expected ingest refill on 3p-weekly to preserve 30d spend $20, got spent=%.2f hasSnap=%v reset=%q", spent30, hasSnap30, reset30)
	}
}

func TestPoolCalibratedCapEndpointsPreservationAndSnapshotBeforeReset(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("owner-cal-secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp := boot.DefaultCarpool
	alice, _, err := store.CreateMember(cp.ID, "cal@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	srv := New(store)

	rEnter := doJSONReq(srv, http.MethodPost, "/api/carpool/enter", map[string]any{"code": boot.DefaultCarpoolCode}, nil, "")
	viewerCookie := rEnter.Result().Cookies()[0]
	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "owner-cal-secret"}, nil, "")
	ownerCookie := rLogin.Result().Cookies()[0]

	// Seed a >=5% cycle so manual reset-cycle snapshots it beforehand.
	if rPrice := doJSONReq(srv, http.MethodPost, "/api/admin/pricing", map[string]any{
		"model_pattern": "gemini-cal-100", "match_type": "exact", "pool": "gemini",
		"input_price": 0, "cache_read_price": 0, "output_price": 100, "enabled": true,
	}, ownerCookie, ""); rPrice.Code != http.StatusOK {
		t.Fatalf("upsert pricing failed: %d body=%s", rPrice.Code, rPrice.Body.String())
	}
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := store.InsertUsageEvents(cp.ID, alice.ID, []scanner.UsageRecord{
		{SessionHash: "calreset00000001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "gemini-cal-100", OutputTokens: 2_000_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents: %v", err)
	}
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.90, ResetTime: now.Add(5 * 24 * time.Hour).Format(time.RFC3339), ObservedAt: now.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, alice.ID); err != nil {
		t.Fatalf("seed snapshot: %v", err)
	}

	findPool := func(rows []storage.PoolSetting, pool string) storage.PoolSetting {
		t.Helper()
		for _, row := range rows {
			if row.Pool == pool {
				return row
			}
		}
		t.Fatalf("pool %q not found in %+v", pool, rows)
		return storage.PoolSetting{}
	}
	assertCalibratedZero := func(ps storage.PoolSetting) {
		t.Helper()
		if ps.Cap5hCalibrated != 0 || ps.Cap7dCalibrated != 0 ||
			ps.Cap5hPrevCalibrated != 0 || ps.Cap7dPrevCalibrated != 0 ||
			ps.Cap5hCalibratedCycle != "" || ps.Cap7dCalibratedCycle != "" {
			t.Fatalf("expected pool %s calibrated fields zero/empty, got %+v", ps.Pool, ps)
		}
	}
	assertRefCapsEqual := func(got, want storage.PoolSetting) {
		t.Helper()
		if math.Abs(got.Cap5hUSD-want.Cap5hUSD) > 1e-6 ||
			math.Abs(got.Cap7dUSD-want.Cap7dUSD) > 1e-6 ||
			math.Abs(got.Cap30dUSD-want.Cap30dUSD) > 1e-6 {
			t.Fatalf("expected pool %s reference caps intact (want=%+v got=%+v)", got.Pool, want, got)
		}
	}

	preList, err := store.ListPoolSettings(cp.ID)
	if err != nil || len(preList) != 2 {
		t.Fatalf("expected 2 seeded pool settings rows, got len=%d err=%v rows=%+v", len(preList), err, preList)
	}
	origClaPS := findPool(preList, "claude_gpt")
	assertCalibratedZero(origClaPS)

	// Manual reset snapshots $200 / 0.10 = $2000 before setting the anchor.
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/pools/gemini/reset-cycle", map[string]any{"window": "7d"}, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("reset-cycle failed: %d body=%s", r.Code, r.Body.String())
	}
	psList, err := store.ListPoolSettings(cp.ID)
	if err != nil || len(psList) != 2 {
		t.Fatalf("expected 2 pool settings rows, got len=%d err=%v rows=%+v", len(psList), err, psList)
	}
	gemPS := findPool(psList, "gemini")
	if math.Abs(gemPS.Cap7dCalibrated-2000) > 0.05 {
		t.Fatalf("expected reset-cycle to snapshot gemini calibrated cap $2000, got %+v", gemPS)
	}
	claPS := findPool(psList, "claude_gpt")
	assertCalibratedZero(claPS)
	assertRefCapsEqual(claPS, origClaPS)

	// PUT /api/admin/pools/gemini preserves learned calibrated cap and leaves claude_gpt untouched.
	if r := doJSONReq(srv, http.MethodPut, "/api/admin/pools/gemini", map[string]any{
		"cap_5h_usd": 700, "cap_7d_usd": 2800, "cap_30d_usd": 11200, "cycle_start_override": "",
	}, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("PUT pool failed: %d body=%s", r.Code, r.Body.String())
	}
	psList, err = store.ListPoolSettings(cp.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings: %v", err)
	}
	gemPS = findPool(psList, "gemini")
	if math.Abs(gemPS.Cap7dCalibrated-2000) > 0.05 || math.Abs(gemPS.Cap7dUSD-2800) > 0.01 {
		t.Fatalf("expected PUT pool to preserve gemini calibrated cap $2000, got %+v", gemPS)
	}
	claPS = findPool(psList, "claude_gpt")
	assertCalibratedZero(claPS)
	assertRefCapsEqual(claPS, origClaPS)

	// Missing CSRF header returns 403, viewer forbidden, invalid pool 400, owner clears calibrated cap.
	reqNoCSRF := httptest.NewRequest(http.MethodDelete, "http://scout.local/api/admin/pools/gemini/calibrated-cap", nil)
	reqNoCSRF.Header.Set("Origin", "http://scout.local")
	reqNoCSRF.AddCookie(ownerCookie)
	recNoCSRF := httptest.NewRecorder()
	srv.ServeHTTP(recNoCSRF, reqNoCSRF)
	if recNoCSRF.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for missing CSRF header on delete calibrated-cap, got %d body=%s", recNoCSRF.Code, recNoCSRF.Body.String())
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/admin/pools/gemini/calibrated-cap", nil, viewerCookie, ""); r.Code != http.StatusForbidden {
		t.Fatalf("expected 403 viewer delete calibrated-cap, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/admin/pools/invalid/calibrated-cap", nil, ownerCookie, ""); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 invalid pool delete calibrated-cap, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/admin/pools/gemini/calibrated-cap", nil, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("owner delete calibrated-cap failed: %d body=%s", r.Code, r.Body.String())
	}
	psList, err = store.ListPoolSettings(cp.ID)
	if err != nil {
		t.Fatalf("ListPoolSettings: %v", err)
	}
	gemPS = findPool(psList, "gemini")
	assertCalibratedZero(gemPS)
	claPS = findPool(psList, "claude_gpt")
	assertCalibratedZero(claPS)
	assertRefCapsEqual(claPS, origClaPS)
}

func TestManualOfficialQuotaResetCycleSnapshotsGeminiCap(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("owner-manual-cal-secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp := boot.DefaultCarpool
	alice, _, err := store.CreateMember(cp.ID, "manual-cal@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	srv := New(store)

	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "owner-manual-cal-secret"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login failed: %d body=%s", rLogin.Code, rLogin.Body.String())
	}
	ownerCookie := rLogin.Result().Cookies()[0]

	findPool := func(rows []storage.PoolSetting, pool string) storage.PoolSetting {
		t.Helper()
		for _, row := range rows {
			if row.Pool == pool {
				return row
			}
		}
		t.Fatalf("pool %q not found in %+v", pool, rows)
		return storage.PoolSetting{}
	}
	assertCalibratedZero := func(ps storage.PoolSetting) {
		t.Helper()
		if ps.Cap5hCalibrated != 0 || ps.Cap7dCalibrated != 0 ||
			ps.Cap5hPrevCalibrated != 0 || ps.Cap7dPrevCalibrated != 0 ||
			ps.Cap5hCalibratedCycle != "" || ps.Cap7dCalibratedCycle != "" {
			t.Fatalf("expected pool %s calibrated fields zero/empty, got %+v", ps.Pool, ps)
		}
	}

	if rPrice := doJSONReq(srv, http.MethodPost, "/api/admin/pricing", map[string]any{
		"model_pattern": "gemini-manual-100", "match_type": "exact", "pool": "gemini",
		"input_price": 0, "cache_read_price": 0, "output_price": 100, "enabled": true,
	}, ownerCookie, ""); rPrice.Code != http.StatusOK {
		t.Fatalf("upsert gemini pricing failed: %d body=%s", rPrice.Code, rPrice.Body.String())
	}
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := store.InsertUsageEvents(cp.ID, alice.ID, []scanner.UsageRecord{
		{SessionHash: "manualgem0000001", StepIndex: 1, CreatedAt: now.Add(-10 * time.Minute).Format(time.RFC3339), Model: "gemini-manual-100", OutputTokens: 2_000_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents gemini: %v", err)
	}
	resetTime := now.Add(5 * 24 * time.Hour).Format(time.RFC3339)
	if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, scanner.OfficialQuotaRecord{
		BucketID: "gemini-weekly", RemainingFraction: 0.90, ResetTime: resetTime, ObservedAt: now.Add(-1 * time.Minute).Format(time.RFC3339),
	}, storage.QuotaSourceCLI, alice.ID); err != nil {
		t.Fatalf("seed gemini-weekly snapshot: %v", err)
	}

	preList, err := store.ListPoolSettings(cp.ID)
	if err != nil || len(preList) != 2 {
		t.Fatalf("expected 2 pool settings rows before manual reset_cycle, got len=%d err=%v rows=%+v", len(preList), err, preList)
	}
	assertCalibratedZero(findPool(preList, "gemini"))
	assertCalibratedZero(findPool(preList, "claude_gpt"))

	// Manual official quota with remaining_pct=100 and reset_cycle=true must synchronously snapshot $200 / 0.10 = $2000 first.
	if rManual := doJSONReq(srv, http.MethodPost, "/api/official-quotas/manual", map[string]any{
		"bucket_id": "gemini-weekly", "remaining_pct": 100, "reset_time": resetTime, "reset_cycle": true,
	}, ownerCookie, ""); rManual.Code != http.StatusOK {
		t.Fatalf("manual reset_cycle failed: %d body=%s", rManual.Code, rManual.Body.String())
	}
	postList, err := store.ListPoolSettings(cp.ID)
	if err != nil || len(postList) != 2 {
		t.Fatalf("expected 2 pool settings rows after manual reset_cycle, got len=%d err=%v rows=%+v", len(postList), err, postList)
	}
	gemPS := findPool(postList, "gemini")
	if math.Abs(gemPS.Cap7dCalibrated-2000.0) > 0.05 {
		t.Fatalf("expected manual reset_cycle to snapshot gemini calibrated cap $2000, got %+v", gemPS)
	}
	assertCalibratedZero(findPool(postList, "claude_gpt"))
}

type ingestResetAlertCapture struct {
	mu     sync.Mutex
	alerts []guard.PendingAlert
	ch     chan guard.PendingAlert
}

func (c *ingestResetAlertCapture) SendAlert(alert guard.PendingAlert) (bool, bool, error) {
	if strings.HasPrefix(alert.RuleKey, "pool_official_reset:") {
		c.mu.Lock()
		c.alerts = append(c.alerts, alert)
		c.mu.Unlock()
		select {
		case c.ch <- alert:
		default:
		}
	}
	return true, false, nil
}

func (c *ingestResetAlertCapture) resetAlerts() []guard.PendingAlert {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]guard.PendingAlert, len(c.alerts))
	copy(out, c.alerts)
	return out
}

func (c *ingestResetAlertCapture) clear() {
	c.mu.Lock()
	c.alerts = nil
	c.mu.Unlock()
	for {
		select {
		case <-c.ch:
		default:
			return
		}
	}
}

func TestIngestOfficialResetConditional5hCascadeAndNotificationDedup(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("owner-dedup-secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp := boot.DefaultCarpool
	alice, tokAlice, err := store.CreateMember(cp.ID, "dedup@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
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

	srv := New(store)
	capDisp := &ingestResetAlertCapture{ch: make(chan guard.PendingAlert, 16)}
	srv.engine.SetDispatcher(capDisp)
	now := time.Now().UTC().Truncate(time.Second)
	srv.engine.SetNowFunc(func() time.Time { return now })

	resetWeek := now.Add(5 * 24 * time.Hour).Format(time.RFC3339)
	reset5h := now.Add(3 * time.Hour).Format(time.RFC3339)
	seedObs := now.Add(-10 * time.Minute).Format(time.RFC3339)
	batchObs := now.Add(-10 * time.Second).Format(time.RFC3339)

	// Seed prior snapshots for both pools.
	for _, rec := range []scanner.OfficialQuotaRecord{
		{BucketID: "gemini-weekly", RemainingFraction: 0.30, ResetTime: resetWeek, ObservedAt: seedObs},
		{BucketID: "gemini-5h", RemainingFraction: 0.30, ResetTime: reset5h, ObservedAt: seedObs},
		{BucketID: "3p-weekly", RemainingFraction: 0.30, ResetTime: resetWeek, ObservedAt: seedObs},
		{BucketID: "3p-5h", RemainingFraction: 0.50, ResetTime: reset5h, ObservedAt: seedObs},
	} {
		if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, rec, storage.QuotaSourceCLI, alice.ID); err != nil {
			t.Fatalf("seed %s: %v", rec.BucketID, err)
		}
	}

	getSnap := func(bucket string) *storage.QuotaSnapshot {
		t.Helper()
		snaps, sErr := store.ListQuotaSnapshots(cp.ID)
		if sErr != nil {
			t.Fatalf("ListQuotaSnapshots: %v", sErr)
		}
		for i := range snaps {
			if snaps[i].BucketID == bucket {
				return &snaps[i]
			}
		}
		return nil
	}

	// Batch 1: gemini-weekly (0.30->0.99) + gemini-5h (0.30->0.99) -> both anchored at 0.99, exactly 1 TG alert.
	r1 := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"official_quotas": []map[string]any{
			{"bucket_id": "gemini-weekly", "remaining_fraction": 0.99, "reset_time": resetWeek, "observed_at": batchObs},
			{"bucket_id": "gemini-5h", "remaining_fraction": 0.99, "reset_time": reset5h, "observed_at": batchObs},
		},
	}, nil, tokAlice)
	if r1.Code != http.StatusOK {
		t.Fatalf("batch 1 ingest failed: %d body=%s", r1.Code, r1.Body.String())
	}
	select {
	case <-capDisp.ch:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for gemini-weekly reset alert")
	}
	time.Sleep(150 * time.Millisecond)

	gw := getSnap("gemini-weekly")
	g5 := getSnap("gemini-5h")
	if gw == nil || gw.DetectedResetAt == "" || gw.ResetReason != storage.QuotaResetReasonOfficialRefill {
		t.Fatalf("expected gemini-weekly refill anchor, got %+v", gw)
	}
	if g5 == nil || g5.DetectedResetAt != gw.DetectedResetAt || math.Abs(g5.DetectedResetRemainingFraction-0.99) > 1e-9 {
		t.Fatalf("expected gemini-5h anchored with baseline 0.99, got %+v", g5)
	}
	alerts1 := capDisp.resetAlerts()
	if len(alerts1) != 1 || alerts1[0].RuleKey != "pool_official_reset:gemini-weekly" {
		t.Fatalf("expected exactly 1 deduplicated gemini-weekly reset alert, got %+v", alerts1)
	}

	// Batch 2: 3p-weekly (0.30->0.99) + 3p-5h (0.50->0.40) -> weekly anchored, 5h NOT anchored, 1 alert mentioning skipped 5h.
	capDisp.clear()
	r2 := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"official_quotas": []map[string]any{
			{"bucket_id": "3p-weekly", "remaining_fraction": 0.99, "reset_time": resetWeek, "observed_at": batchObs},
			{"bucket_id": "3p-5h", "remaining_fraction": 0.40, "reset_time": reset5h, "observed_at": batchObs},
		},
	}, nil, tokAlice)
	if r2.Code != http.StatusOK {
		t.Fatalf("batch 2 ingest failed: %d body=%s", r2.Code, r2.Body.String())
	}
	select {
	case <-capDisp.ch:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for 3p-weekly reset alert")
	}
	time.Sleep(150 * time.Millisecond)

	cw := getSnap("3p-weekly")
	c5 := getSnap("3p-5h")
	if cw == nil || cw.DetectedResetAt == "" || cw.ResetReason != storage.QuotaResetReasonOfficialRefill {
		t.Fatalf("expected 3p-weekly refill anchor, got %+v", cw)
	}
	if c5 == nil || c5.DetectedResetAt != "" || c5.ResetReason != "" {
		t.Fatalf("expected 3p-5h NOT cascaded when low and unrefilled, got %+v", c5)
	}
	alerts2 := capDisp.resetAlerts()
	if len(alerts2) != 1 || alerts2[0].RuleKey != "pool_official_reset:3p-weekly" {
		t.Fatalf("expected exactly 1 3p-weekly reset alert, got %+v", alerts2)
	}
	if !strings.Contains(alerts2[0].Message, "5h 未回满保持原统计") {
		t.Fatalf("expected alert message to note skipped 5h cascade, got %q", alerts2[0].Message)
	}
}

func TestDashboardDisabledMembersReconciliationAndAdminList(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	store.SetNowFunc(func() time.Time { return now })

	boot, err := store.EnsureBootstrap("agys_own_disabled_dash_secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)
	srv.nowFunc = func() time.Time { return now }
	srv.engine.SetNowFunc(func() time.Time { return now })

	// Owner login cookie.
	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_disabled_dash_secret"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login failed: %d body=%s", rLogin.Code, rLogin.Body.String())
	}
	var ownerCookie *http.Cookie
	for _, c := range rLogin.Result().Cookies() {
		if c.Name == sessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("missing owner session cookie")
	}

	mActive, _, err := store.CreateMember(boot.DefaultCarpool.ID, "act@example.com", "Active", "", "123456", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember active: %v", err)
	}
	mDisSpend, _, err := store.CreateMember(boot.DefaultCarpool.ID, "dis-spend@example.com", "DisSpend", "", "", storage.RoleMember, 1, 50, 50)
	if err != nil {
		t.Fatalf("CreateMember disSpend: %v", err)
	}
	mDisZero, _, err := store.CreateMember(boot.DefaultCarpool.ID, "dis-zero@example.com", "DisZero", "", "", storage.RoleMember, 1, 50, 50)
	if err != nil {
		t.Fatalf("CreateMember disZero: %v", err)
	}

	// Spend on active ($10) and disSpend ($20) in claude_gpt pool 2h ago (inside 24h/7d windows,
	// outside the default 15m burst protection rule); disZero has $0 spend.
	if _, err := store.InsertUsageEvents(boot.DefaultCarpool.ID, mActive.ID, []scanner.UsageRecord{
		{SessionHash: "dact000000000001", StepIndex: 1, CreatedAt: now.Add(-2 * time.Hour).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 500_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents active: %v", err)
	}
	if _, err := store.InsertUsageEvents(boot.DefaultCarpool.ID, mDisSpend.ID, []scanner.UsageRecord{
		{SessionHash: "ddis000000000001", StepIndex: 1, CreatedAt: now.Add(-2 * time.Hour).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 1_000_000},
	}, now); err != nil {
		t.Fatalf("InsertUsageEvents disSpend: %v", err)
	}

	// Add a rule that triggers on spend >= 10% of pool cap; disabled members must NOT inflate warn/critical counts.
	if _, err := store.CreateLimitRule(boot.DefaultCarpool.ID, storage.LimitRule{
		Name:            "禁用过滤规则",
		Pool:            "claude_gpt",
		WindowType:      "rolling",
		WindowSeconds:   86400,
		Basis:           "pool",
		ReferenceWindow: "7d",
		WarnPct:         25,
		LimitPct:        35,
		CooldownMinutes: 30,
		Enabled:         true,
	}); err != nil {
		t.Fatalf("CreateLimitRule: %v", err)
	}

	// Disable both disSpend and disZero.
	for _, dm := range []*storage.Member{mDisSpend, mDisZero} {
		if _, err := store.UpdateMember(boot.DefaultCarpool.ID, dm.ID, storage.MemberUpdateInput{
			Name:           dm.Name,
			Role:           dm.Role,
			ShareWeight:    dm.ShareWeight,
			ShareGeminiPct: dm.ShareGeminiPct,
			Share3PPct:     dm.Share3PPct,
			Enabled:        false,
		}); err != nil {
			t.Fatalf("disable member %s: %v", dm.Email, err)
		}
	}

	// Dashboard pool=all should include Active + DisSpend (reconciling $30), omit DisZero,
	// count only Active's device (1) in total_devices, and have 0 warn/critical rules (Active is $10/$50 = 20% < 25%).
	rDash := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=all", nil, ownerCookie, "")
	if rDash.Code != http.StatusOK {
		t.Fatalf("dashboard expected 200, got %d body=%s", rDash.Code, rDash.Body.String())
	}
	var dash struct {
		TeamStats struct {
			TotalSpentUSD  float64 `json:"total_spent_usd"`
			EnabledMembers int     `json:"enabled_members"`
			TotalDevices   int     `json:"total_devices"`
			WarnRules      int     `json:"warn_rules"`
			CriticalRules  int     `json:"critical_rules"`
		} `json:"team_stats"`
		Members []struct {
			Member struct {
				ID      int64 `json:"id"`
				Enabled bool  `json:"enabled"`
			} `json:"member"`
			TotalSpentUSD float64 `json:"total_spent_usd"`
			TGBound       bool    `json:"tg_bound"`
		} `json:"members"`
	}
	if err := json.Unmarshal(rDash.Body.Bytes(), &dash); err != nil {
		t.Fatalf("decode dashboard: %v", err)
	}
	if dash.TeamStats.EnabledMembers != 1 || dash.TeamStats.TotalDevices != 1 {
		t.Fatalf("expected enabled_members=1 total_devices=1, got %+v", dash.TeamStats)
	}
	if dash.TeamStats.WarnRules != 0 || dash.TeamStats.CriticalRules != 0 {
		t.Fatalf("disabled members must not pollute warn/critical rules, got %+v", dash.TeamStats)
	}
	if len(dash.Members) != 2 {
		t.Fatalf("expected 2 members (active + historical-spend disabled), got %d: %+v", len(dash.Members), dash.Members)
	}
	sumSpent := 0.0
	sawActive, sawDisSpend := false, false
	for _, m := range dash.Members {
		sumSpent += m.TotalSpentUSD
		if m.Member.ID == mDisZero.ID {
			t.Fatalf("0-spend disabled member must be omitted from /api/dashboard")
		}
		if m.Member.ID == mActive.ID {
			sawActive = true
			if !m.TGBound {
				t.Fatalf("expected tg_bound=true for active member with tg_user_id")
			}
		}
		if m.Member.ID == mDisSpend.ID {
			sawDisSpend = true
			if m.TGBound {
				t.Fatalf("expected tg_bound=false for disSpend member without tg_user_id")
			}
		}
	}
	if !sawActive || !sawDisSpend {
		t.Fatalf("expected both active and disSpend in /api/dashboard, got %+v", dash.Members)
	}
	if math.Abs(sumSpent-dash.TeamStats.TotalSpentUSD) > 0.01 || math.Abs(dash.TeamStats.TotalSpentUSD-30.0) > 0.01 {
		t.Fatalf("expected member spend sum ($%.2f) == team total ($%.2f) == $30.00", sumSpent, dash.TeamStats.TotalSpentUSD)
	}

	// Single-pool view where disSpend also has $0 spend (gemini) should omit both disabled members.
	rGem := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=gemini", nil, ownerCookie, "")
	if rGem.Code != http.StatusOK {
		t.Fatalf("dashboard gemini expected 200, got %d", rGem.Code)
	}
	var dashGem struct {
		Members []struct {
			Member struct {
				ID int64 `json:"id"`
			} `json:"member"`
		} `json:"members"`
	}
	if err := json.Unmarshal(rGem.Body.Bytes(), &dashGem); err != nil {
		t.Fatalf("decode dashboard gemini: %v", err)
	}
	if len(dashGem.Members) != 1 || dashGem.Members[0].Member.ID != mActive.ID {
		t.Fatalf("expected only active member in gemini pool with 0 disabled spend, got %+v", dashGem.Members)
	}

	// /api/admin/members must still return all 3 members (including 0-spend disabled member).
	rAdmin := doJSONReq(srv, http.MethodGet, "/api/admin/members", nil, ownerCookie, "")
	if rAdmin.Code != http.StatusOK {
		t.Fatalf("admin members expected 200, got %d", rAdmin.Code)
	}
	var adminResp struct {
		Members []struct {
			ID int64 `json:"id"`
		} `json:"members"`
	}
	if err := json.Unmarshal(rAdmin.Body.Bytes(), &adminResp); err != nil {
		t.Fatalf("decode admin members: %v", err)
	}
	if len(adminResp.Members) != 3 {
		t.Fatalf("expected /api/admin/members to return all 3 members, got %d", len(adminResp.Members))
	}
}

func TestQuotaAllocationSummaryAndNonBlockingWarnings(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	store.SetNowFunc(func() time.Time { return now })
	boot, err := store.EnsureBootstrap("agys_own_alloc_warn_secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	srv := New(store)
	srv.nowFunc = func() time.Time { return now }
	srv.engine.SetNowFunc(func() time.Time { return now })

	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_alloc_warn_secret"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login failed: %d", rLogin.Code)
	}
	var ownerCookie *http.Cookie
	for _, c := range rLogin.Result().Cookies() {
		if c.Name == sessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("missing owner cookie")
	}

	m1, _, err := store.CreateMember(boot.DefaultCarpool.ID, "u1@example.com", "U1", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember u1: %v", err)
	}
	m2, _, err := store.CreateMember(boot.DefaultCarpool.ID, "u2@example.com", "U2", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember u2: %v", err)
	}

	// GET /api/admin/pools returns 6 allocation summaries.
	rPools := doJSONReq(srv, http.MethodGet, "/api/admin/pools", nil, ownerCookie, "")
	if rPools.Code != http.StatusOK {
		t.Fatalf("admin pools expected 200, got %d", rPools.Code)
	}
	var poolsResp struct {
		AllocationSummaries []guard.QuotaAllocationSummary `json:"allocation_summaries"`
	}
	if err := json.Unmarshal(rPools.Body.Bytes(), &poolsResp); err != nil {
		t.Fatalf("decode admin pools: %v", err)
	}
	if len(poolsResp.AllocationSummaries) != 6 {
		t.Fatalf("expected 6 allocation summaries, got %d", len(poolsResp.AllocationSummaries))
	}

	// PUT /api/admin/members/{id} is non-blocking even when gemini fixed shares sum to 120%.
	rM1 := doJSONReq(srv, http.MethodPut, "/api/admin/members/"+strconv.FormatInt(m1.ID, 10), map[string]any{
		"name": m1.Name, "role": m1.Role, "share_weight": 1, "share_gemini_pct": 70, "share_3p_pct": -1, "enabled": true,
	}, ownerCookie, "")
	if rM1.Code != http.StatusOK {
		t.Fatalf("update m1 expected 200, got %d body=%s", rM1.Code, rM1.Body.String())
	}
	rM2 := doJSONReq(srv, http.MethodPut, "/api/admin/members/"+strconv.FormatInt(m2.ID, 10), map[string]any{
		"name": m2.Name, "role": m2.Role, "share_weight": 1, "share_gemini_pct": 50, "share_3p_pct": -1, "enabled": true,
	}, ownerCookie, "")
	if rM2.Code != http.StatusOK {
		t.Fatalf("update m2 expected 200, got %d body=%s", rM2.Code, rM2.Body.String())
	}
	var updResp struct {
		AllocationWarnings []guard.QuotaAllocationSummary `json:"allocation_warnings"`
	}
	if err := json.Unmarshal(rM2.Body.Bytes(), &updResp); err != nil {
		t.Fatalf("decode update m2: %v", err)
	}
	sawOver := false
	for _, w := range updResp.AllocationWarnings {
		if w.Pool == "gemini" && w.Status == "over_allocated" && w.Warning != "" {
			sawOver = true
		}
	}
	if !sawOver {
		t.Fatalf("expected non-blocking gemini over_allocated warning, got %+v", updResp.AllocationWarnings)
	}

	// PUT /api/admin/members/{id}/quotas is non-blocking and reports under_allocated when all members are fixed < 100%.
	for _, mid := range []int64{m1.ID, m2.ID} {
		rQ := doJSONReq(srv, http.MethodPut, "/api/admin/members/"+strconv.FormatInt(mid, 10)+"/quotas", map[string]any{
			"overrides": []map[string]any{
				{"pool": "claude_gpt", "window_key": "7d", "quota_pct": 30},
			},
		}, ownerCookie, "")
		if rQ.Code != http.StatusOK {
			t.Fatalf("update quotas expected 200, got %d body=%s", rQ.Code, rQ.Body.String())
		}
		if mid == m2.ID {
			var qResp struct {
				AllocationWarnings []guard.QuotaAllocationSummary `json:"allocation_warnings"`
			}
			if err := json.Unmarshal(rQ.Body.Bytes(), &qResp); err != nil {
				t.Fatalf("decode update quotas: %v", err)
			}
			sawUnder := false
			for _, w := range qResp.AllocationWarnings {
				if w.Pool == "claude_gpt" && w.WindowKey == "7d" && w.Status == "under_allocated" && math.Abs(w.AutoRemainingPct-40) < 0.01 {
					sawUnder = true
				}
			}
			if !sawUnder {
				t.Fatalf("expected claude_gpt 7d under_allocated warning, got %+v", qResp.AllocationWarnings)
			}
		}
	}

	// GET /api/dashboard?window=today&pool=gemini filters to gemini + 7d.
	rDash := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=today&pool=gemini", nil, ownerCookie, "")
	if rDash.Code != http.StatusOK {
		t.Fatalf("dashboard expected 200, got %d", rDash.Code)
	}
	var dashResp struct {
		QuotaAllocationSummary []guard.QuotaAllocationSummary `json:"quota_allocation_summary"`
	}
	if err := json.Unmarshal(rDash.Body.Bytes(), &dashResp); err != nil {
		t.Fatalf("decode dashboard: %v", err)
	}
	if len(dashResp.QuotaAllocationSummary) != 1 || dashResp.QuotaAllocationSummary[0].Pool != "gemini" || dashResp.QuotaAllocationSummary[0].WindowKey != "7d" || dashResp.QuotaAllocationSummary[0].Status != "over_allocated" {
		t.Fatalf("unexpected dashboard quota_allocation_summary: %+v", dashResp.QuotaAllocationSummary)
	}

	// GET /api/dashboard?window=7d&pool=all returns both pools.
	rDashAll := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=all", nil, ownerCookie, "")
	if rDashAll.Code != http.StatusOK {
		t.Fatalf("dashboard all expected 200, got %d", rDashAll.Code)
	}
	var dashAllResp struct {
		QuotaAllocationSummary []guard.QuotaAllocationSummary `json:"quota_allocation_summary"`
	}
	if err := json.Unmarshal(rDashAll.Body.Bytes(), &dashAllResp); err != nil {
		t.Fatalf("decode dashboard all: %v", err)
	}
	if len(dashAllResp.QuotaAllocationSummary) != 2 {
		t.Fatalf("expected 2 summaries for all/7d, got %+v", dashAllResp.QuotaAllocationSummary)
	}
}

type resetNoticeCapture struct {
	mu     sync.Mutex
	alerts []guard.PendingAlert
}

func (c *resetNoticeCapture) SendAlert(alert guard.PendingAlert) (bool, bool, error) {
	if strings.HasPrefix(alert.RuleKey, "pool_official_reset:") ||
		strings.HasPrefix(alert.RuleKey, "pool_natural_reset:") ||
		strings.HasPrefix(alert.RuleKey, "pool_manual_reset:") {
		c.mu.Lock()
		c.alerts = append(c.alerts, alert)
		c.mu.Unlock()
	}
	return true, false, nil
}

func (c *resetNoticeCapture) snapshot() []guard.PendingAlert {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]guard.PendingAlert, len(c.alerts))
	copy(out, c.alerts)
	return out
}

func TestAgentConfigOfficialResetTimesAndNaturalVsManualResetNotices(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	boot, err := store.EnsureBootstrap("owner-reset-all-secret")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp := boot.DefaultCarpool
	alice, tokAlice, err := store.CreateMember(cp.ID, "rall@example.com", "Alice", "", "", storage.RoleMember, 1, -1, -1)
	if err != nil {
		t.Fatalf("CreateMember: %v", err)
	}
	if _, err := store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:          true,
		BotToken:         "123:TOK",
		AdminChatID:      "77",
		NotifyWarnTarget: "admin",
		SilentStartHour:  0,
		SilentEndHour:    0,
	}); err != nil {
		t.Fatalf("UpdateTelegramConfig: %v", err)
	}

	srv := New(store)
	capDisp := &resetNoticeCapture{}
	srv.engine.SetDispatcher(capDisp)
	now := time.Now().UTC().Truncate(time.Second)
	srv.nowFunc = func() time.Time { return now }
	srv.engine.SetNowFunc(func() time.Time { return now })

	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "owner-reset-all-secret"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login failed: %d", rLogin.Code)
	}
	ownerCookie := rLogin.Result().Cookies()[0]

	if rPrice := doJSONReq(srv, http.MethodPost, "/api/admin/pricing", map[string]any{
		"model_pattern": "gemini-roll-100", "match_type": "exact", "pool": "gemini",
		"output_price": 100, "enabled": true,
	}, ownerCookie, ""); rPrice.Code != http.StatusOK {
		t.Fatalf("upsert pricing failed: %d", rPrice.Code)
	}

	oldReset := now.Add(-1 * time.Hour)
	oldObs := now.Add(-2 * time.Hour)
	newObs := now.Add(-10 * time.Second)
	if _, err := store.InsertUsageEvents(cp.ID, alice.ID, []scanner.UsageRecord{
		{SessionHash: "natroll000000001", StepIndex: 1, CreatedAt: now.Add(-90 * time.Minute).Format(time.RFC3339), Model: "gemini-roll-100", OutputTokens: 1_000_000},
	}, now); err != nil {
		t.Fatalf("insert old usage: %v", err)
	}
	for _, rec := range []scanner.OfficialQuotaRecord{
		{BucketID: "gemini-weekly", RemainingFraction: 0.25, ResetTime: oldReset.Format(time.RFC3339), ObservedAt: oldObs.Format(time.RFC3339)},
		{BucketID: "gemini-5h", RemainingFraction: 0.30, ResetTime: oldReset.Format(time.RFC3339), ObservedAt: oldObs.Format(time.RFC3339)},
	} {
		if err := store.UpsertQuotaSnapshotContext(context.Background(), cp.ID, rec, storage.QuotaSourceCLI, alice.ID); err != nil {
			t.Fatalf("seed %s: %v", rec.BucketID, err)
		}
	}

	// 1. /api/agent/config exposes official_reset_times.
	rCfg := doJSONReq(srv, http.MethodGet, "/api/agent/config", nil, nil, tokAlice)
	if rCfg.Code != http.StatusOK {
		t.Fatalf("agent config failed: %d body=%s", rCfg.Code, rCfg.Body.String())
	}
	var cfgResp struct {
		OfficialResetTimes map[string]string `json:"official_reset_times"`
	}
	if err := json.Unmarshal(rCfg.Body.Bytes(), &cfgResp); err != nil {
		t.Fatalf("decode agent config: %v", err)
	}
	if cfgResp.OfficialResetTimes["gemini-weekly"] == "" || cfgResp.OfficialResetTimes["gemini-5h"] == "" {
		t.Fatalf("expected official_reset_times for gemini-weekly & gemini-5h, got %+v", cfgResp.OfficialResetTimes)
	}

	// 2. Natural rollover: 5h stays silent, 7d blank reset_time anchors to oldReset (0 spend) and sends notification.
	rIngest := doJSONReq(srv, http.MethodPost, "/api/ingest", map[string]any{
		"official_quotas": []map[string]any{
			{"bucket_id": "gemini-5h", "remaining_fraction": 1.0, "reset_time": oldReset.Add(5 * time.Hour).Format(time.RFC3339), "observed_at": newObs.Format(time.RFC3339)},
			{"bucket_id": "gemini-weekly", "remaining_fraction": 1.0, "observed_at": newObs.Format(time.RFC3339)},
		},
	}, nil, tokAlice)
	if rIngest.Code != http.StatusOK {
		t.Fatalf("ingest natural rollover failed: %d body=%s", rIngest.Code, rIngest.Body.String())
	}
	rDash := doJSONReq(srv, http.MethodGet, "/api/dashboard?window=7d&pool=gemini", nil, ownerCookie, "")
	var dashResp struct {
		Pools []struct {
			Pool     string  `json:"pool"`
			SpentUSD float64 `json:"spent_usd"`
		} `json:"pools"`
	}
	if err := json.Unmarshal(rDash.Body.Bytes(), &dashResp); err != nil {
		t.Fatalf("decode dash: %v", err)
	}
	if len(dashResp.Pools) != 1 || dashResp.Pools[0].SpentUSD > 0.01 {
		t.Fatalf("expected 7d spend zeroed after post-deadline blank reset_time, got %+v", dashResp.Pools)
	}

	// 3. Manual resets (30d endpoint + manual official batch dedup).
	if r := doJSONReq(srv, http.MethodPost, "/api/admin/pools/gemini/reset-cycle", map[string]any{"window": "30d"}, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("30d manual reset failed: %d body=%s", r.Code, r.Body.String())
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/official-quotas/manual", map[string]any{
		"reset_cycle": true,
		"buckets": []map[string]any{
			{"bucket_id": "3p-weekly", "remaining_fraction": 1.0, "observed_at": now.Format(time.RFC3339)},
			{"bucket_id": "3p-5h", "remaining_fraction": 1.0, "observed_at": now.Format(time.RFC3339)},
		},
	}, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("manual batch reset failed: %d body=%s", r.Code, r.Body.String())
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if len(capDisp.snapshot()) >= 3 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)

	seen := map[string]int{}
	for _, a := range capDisp.snapshot() {
		seen[a.RuleKey]++
	}
	if seen["pool_natural_reset:gemini-weekly"] != 1 {
		t.Fatalf("expected 1 pool_natural_reset:gemini-weekly, got %+v", seen)
	}
	if seen["pool_natural_reset:gemini-5h"] != 0 {
		t.Fatalf("5h natural rollover must stay silent, got %+v", seen)
	}
	if seen["pool_manual_reset:gemini-30d"] != 1 {
		t.Fatalf("expected 1 pool_manual_reset:gemini-30d, got %+v", seen)
	}
	if seen["pool_manual_reset:3p-weekly"] != 1 || seen["pool_manual_reset:3p-5h"] != 0 {
		t.Fatalf("expected deduplicated manual batch reset notice on 3p-weekly only, got %+v", seen)
	}
}

func TestMemberSelfEnrollAndDevicesEndpoints(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	store.SetNowFunc(func() time.Time { return now })

	boot, err := store.EnsureBootstrap("agys_own_self_enroll_test")
	if err != nil {
		t.Fatalf("EnsureBootstrap: %v", err)
	}
	cp2, code2, err := store.CreateCarpool("隔壁车队", 4)
	if err != nil {
		t.Fatalf("CreateCarpool: %v", err)
	}
	srv := New(store)
	srv.nowFunc = func() time.Time { return now }

	// Owner login
	rLogin := doJSONReq(srv, http.MethodPost, "/api/owner/login", map[string]any{"owner_key": "agys_own_self_enroll_test"}, nil, "")
	if rLogin.Code != http.StatusOK {
		t.Fatalf("owner login failed: %d body=%s", rLogin.Code, rLogin.Body.String())
	}
	var ownerCookie *http.Cookie
	for _, c := range rLogin.Result().Cookies() {
		if c.Name == sessionCookieName {
			ownerCookie = c
		}
	}
	if ownerCookie == nil {
		t.Fatalf("missing owner cookie")
	}

	// Alice & Bob join default carpool; Carol joins cp2
	join := func(code, email, name, devID, client string) (string, int64) {
		t.Helper()
		r := doJSONReq(srv, http.MethodPost, "/api/carpool/join", map[string]any{
			"code": code, "email": email, "name": name, "device_id": devID, "client_type": client,
		}, nil, "")
		if r.Code != http.StatusCreated && r.Code != http.StatusOK {
			t.Fatalf("join %s failed: %d body=%s", email, r.Code, r.Body.String())
		}
		var out struct {
			DeviceToken string `json:"device_token"`
			TokenID     int64  `json:"token_id"`
		}
		if err := json.Unmarshal(r.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode join %s: %v", email, err)
		}
		return out.DeviceToken, out.TokenID
	}
	aliceTok1, aliceDev1 := join(boot.DefaultCarpoolCode, "alice@gmail.com", "Alice", "device-alice-001", "orca")
	bobTok1, bobDev1 := join(boot.DefaultCarpoolCode, "bob@gmail.com", "Bob", "device-bob-00001", "magpie")
	_, carolDev1 := join(code2, "carol@gmail.com", "Carol", "device-carol-001", "go")
	_ = bobTok1
	_ = cp2

	// GET /api/member/devices
	rList := doJSONReq(srv, http.MethodGet, "/api/member/devices", nil, nil, aliceTok1)
	if rList.Code != http.StatusOK {
		t.Fatalf("GET /api/member/devices expected 200, got %d body=%s", rList.Code, rList.Body.String())
	}
	var listResp struct {
		AllowMemberSelfEnroll bool `json:"allow_member_self_enroll"`
		MaxMemberDevices      int  `json:"max_member_devices"`
		DeviceCount           int  `json:"device_count"`
		CurrentTokenID        int64 `json:"current_token_id"`
		Devices               []struct {
			ID        int64 `json:"id"`
			IsCurrent bool  `json:"is_current"`
		} `json:"devices"`
	}
	if err := json.Unmarshal(rList.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode devices: %v", err)
	}
	if !listResp.AllowMemberSelfEnroll || listResp.MaxMemberDevices != 0 || listResp.DeviceCount != 1 || listResp.CurrentTokenID != aliceDev1 || !listResp.Devices[0].IsCurrent {
		t.Fatalf("unexpected devices payload: %+v", listResp)
	}

	// Owner sets all 7 carpool settings explicitly
	rSet := doJSONReq(srv, http.MethodPut, "/api/admin/settings", map[string]any{
		"name":                     "初始车队",
		"plan_name":                "Pro Team",
		"max_seats":                6,
		"bound_accounts":           "team@gmail.com",
		"strict_account_match":     false,
		"allow_member_self_enroll": true,
		"max_member_devices":       2,
	}, ownerCookie, "")
	if rSet.Code != http.StatusOK {
		t.Fatalf("PUT settings failed: %d body=%s", rSet.Code, rSet.Body.String())
	}

	// Stale AuthContext omitting other fields must preserve ALL 7 omitted fields in DB
	staleCP := *boot.DefaultCarpool
	staleCP.Name = "过期名字"
	staleCP.PlanName = "过期套餐"
	staleCP.MaxSeats = 99
	staleCP.BoundAccounts = "stale@gmail.com"
	staleCP.StrictAccountMatch = true
	staleCP.AllowMemberSelfEnroll = false
	staleCP.MaxMemberDevices = 9
	staleAuth := &AuthContext{Role: storage.SessionTypeOwner, IsOwner: true, CarpoolID: staleCP.ID, Carpool: &staleCP}
	staleReq := httptest.NewRequest(http.MethodPut, "http://scout.local/api/admin/settings", bytes.NewBufferString(`{"name":"并发保留车队"}`))
	staleReq.Header.Set("Content-Type", "application/json")
	staleRec := httptest.NewRecorder()
	srv.handleAdminUpdateSettings(staleRec, staleReq, staleAuth)
	if staleRec.Code != http.StatusOK {
		t.Fatalf("stale settings update failed: %d body=%s", staleRec.Code, staleRec.Body.String())
	}
	cpNow, _ := store.GetCarpoolByID(boot.DefaultCarpool.ID)
	if cpNow.Name != "并发保留车队" || cpNow.PlanName != "Pro Team" || cpNow.MaxSeats != 6 ||
		cpNow.BoundAccounts != "team@gmail.com" || cpNow.StrictAccountMatch ||
		!cpNow.AllowMemberSelfEnroll || cpNow.MaxMemberDevices != 2 {
		t.Fatalf("expected all omitted settings preserved, got %+v", cpNow)
	}
	staleReq2 := httptest.NewRequest(http.MethodPut, "http://scout.local/api/admin/settings", bytes.NewBufferString(`{"max_member_devices":2}`))
	staleReq2.Header.Set("Content-Type", "application/json")
	staleRec2 := httptest.NewRecorder()
	srv.handleAdminUpdateSettings(staleRec2, staleReq2, staleAuth)
	if staleRec2.Code != http.StatusOK {
		t.Fatalf("stale settings update #2 failed: %d body=%s", staleRec2.Code, staleRec2.Body.String())
	}
	cpNow, _ = store.GetCarpoolByID(boot.DefaultCarpool.ID)
	if cpNow.Name != "并发保留车队" || cpNow.PlanName != "Pro Team" || cpNow.MaxSeats != 6 ||
		cpNow.BoundAccounts != "team@gmail.com" || cpNow.StrictAccountMatch ||
		!cpNow.AllowMemberSelfEnroll || cpNow.MaxMemberDevices != 2 {
		t.Fatalf("expected name and all omitted settings preserved on #2, got %+v", cpNow)
	}

	// Issue self-enroll grant & bind Alice's 2nd device
	rGrant := doJSONReq(srv, http.MethodPost, "/api/member/enroll-grant", nil, nil, aliceTok1)
	if rGrant.Code != http.StatusCreated {
		t.Fatalf("POST /api/member/enroll-grant expected 201, got %d body=%s", rGrant.Code, rGrant.Body.String())
	}
	var grantResp struct {
		EnrollToken   string `json:"enroll_token"`
		TTLSeconds    int    `json:"ttl_seconds"`
		AtDeviceLimit bool   `json:"at_device_limit"`
	}
	if err := json.Unmarshal(rGrant.Body.Bytes(), &grantResp); err != nil {
		t.Fatalf("decode grant: %v", err)
	}
	if !strings.HasPrefix(grantResp.EnrollToken, "agys_enr_") || grantResp.TTLSeconds != 900 || grantResp.AtDeviceLimit {
		t.Fatalf("unexpected grant response: %+v", grantResp)
	}
	rJoin2 := doJSONReq(srv, http.MethodPost, "/api/carpool/join", map[string]any{
		"code": boot.DefaultCarpoolCode, "email": "alice@gmail.com", "name": "Alice", "device_id": "device-alice-002", "client_type": "magpie", "enroll_token": grantResp.EnrollToken,
	}, nil, "")
	if rJoin2.Code != http.StatusOK {
		t.Fatalf("2nd device join failed: %d body=%s", rJoin2.Code, rJoin2.Body.String())
	}
	var j2 struct {
		DeviceToken string `json:"device_token"`
		TokenID     int64  `json:"token_id"`
	}
	_ = json.Unmarshal(rJoin2.Body.Bytes(), &j2)

	// Cannot delete current device (400), cannot delete Bob's or Carol's device (404)
	if r := doJSONReq(srv, http.MethodDelete, "/api/member/devices/"+strconv.FormatInt(aliceDev1, 10), nil, nil, aliceTok1); r.Code != http.StatusBadRequest {
		t.Fatalf("self-delete current device expected 400, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/member/devices/"+strconv.FormatInt(bobDev1, 10), nil, nil, aliceTok1); r.Code != http.StatusNotFound {
		t.Fatalf("cross-member delete expected 404, got %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodDelete, "/api/member/devices/"+strconv.FormatInt(carolDev1, 10), nil, nil, aliceTok1); r.Code != http.StatusNotFound {
		t.Fatalf("cross-carpool delete expected 404, got %d", r.Code)
	}

	// Device cap (2/2) rejects 3rd device with 403 while keeping enroll token reusable after revoking dev-2
	rGrantCap := doJSONReq(srv, http.MethodPost, "/api/member/enroll-grant", nil, nil, aliceTok1)
	if rGrantCap.Code != http.StatusCreated {
		t.Fatalf("2nd self grant expected 201, got %d", rGrantCap.Code)
	}
	var grantCap struct {
		EnrollToken   string `json:"enroll_token"`
		AtDeviceLimit bool   `json:"at_device_limit"`
	}
	_ = json.Unmarshal(rGrantCap.Body.Bytes(), &grantCap)
	if !grantCap.AtDeviceLimit {
		t.Fatalf("expected at_device_limit=true at 2/2")
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/carpool/join", map[string]any{
		"code": boot.DefaultCarpoolCode, "email": "alice@gmail.com", "name": "Alice", "device_id": "device-alice-003", "client_type": "go", "enroll_token": grantCap.EnrollToken,
	}, nil, ""); r.Code != http.StatusForbidden {
		t.Fatalf("3rd device at cap expected 403, got %d body=%s", r.Code, r.Body.String())
	}

	// Revoke dev-2 -> dev-2 token immediately gets 401; grantCap can now bind dev-3
	if r := doJSONReq(srv, http.MethodDelete, "/api/member/devices/"+strconv.FormatInt(j2.TokenID, 10), nil, nil, aliceTok1); r.Code != http.StatusOK {
		t.Fatalf("revoke dev-2 expected 200, got %d body=%s", r.Code, r.Body.String())
	}
	if r := doJSONReq(srv, http.MethodGet, "/api/member/devices", nil, nil, j2.DeviceToken); r.Code != http.StatusUnauthorized {
		t.Fatalf("revoked dev-2 token expected 401, got %d", r.Code)
	}
	// Direct handler revalidation: revoked currentTokenID must return 401 even if caller had an earlier auth lookup.
	aliceMember, _, err := store.GetMemberByDeviceTokenAt(aliceTok1, now)
	if err != nil || aliceMember == nil {
		t.Fatalf("GetMemberByDeviceTokenAt aliceTok1 failed: m=%+v err=%v", aliceMember, err)
	}
	revRec := httptest.NewRecorder()
	revReq := httptest.NewRequest(http.MethodPost, "http://scout.local/api/member/enroll-grant", nil)
	revReq.Header.Set("Authorization", "Bearer "+j2.DeviceToken)
	srv.handleMemberCreateEnrollGrant(revRec, revReq, aliceMember, cpNow, j2.TokenID)
	if revRec.Code != http.StatusUnauthorized {
		t.Fatalf("revoked currentTokenID in handleMemberCreateEnrollGrant expected 401, got %d body=%s", revRec.Code, revRec.Body.String())
	}
	// Same-device in-place rotation replaces token_hash on aliceDev1; presenting the old bearer with aliceDev1 must return 401.
	rRot := doJSONReq(srv, http.MethodPost, "/api/carpool/join", map[string]any{
		"code": boot.DefaultCarpoolCode, "email": "alice@gmail.com", "name": "Alice", "device_id": "device-alice-001", "client_type": "orca",
	}, nil, aliceTok1)
	if rRot.Code != http.StatusOK {
		t.Fatalf("rotate alice dev-1 expected 200, got %d body=%s", rRot.Code, rRot.Body.String())
	}
	var rotated struct {
		DeviceToken string `json:"device_token"`
		TokenID     int64  `json:"token_id"`
	}
	if err := json.Unmarshal(rRot.Body.Bytes(), &rotated); err != nil {
		t.Fatalf("decode rotated dev-1: %v", err)
	}
	if rotated.TokenID != aliceDev1 || rotated.DeviceToken == aliceTok1 {
		t.Fatalf("expected same-device rotation on token_id=%d with new token, got %+v", aliceDev1, rotated)
	}
	staleRotRec := httptest.NewRecorder()
	staleRotReq := httptest.NewRequest(http.MethodPost, "http://scout.local/api/member/enroll-grant", nil)
	staleRotReq.Header.Set("Authorization", "Bearer "+aliceTok1)
	srv.handleMemberCreateEnrollGrant(staleRotRec, staleRotReq, aliceMember, cpNow, aliceDev1)
	if staleRotRec.Code != http.StatusUnauthorized {
		t.Fatalf("old bearer after same-device rotation expected 401, got %d body=%s", staleRotRec.Code, staleRotRec.Body.String())
	}
	aliceTok1 = rotated.DeviceToken
	if r := doJSONReq(srv, http.MethodPost, "/api/carpool/join", map[string]any{
		"code": boot.DefaultCarpoolCode, "email": "alice@gmail.com", "name": "Alice", "device_id": "device-alice-003", "client_type": "go", "enroll_token": grantCap.EnrollToken,
	}, nil, ""); r.Code != http.StatusOK {
		t.Fatalf("expected unconsumed grantCap to bind dev-3 after revoking dev-2, got %d body=%s", r.Code, r.Body.String())
	}

	// Rate limit 5/hour -> 6th returns 429 with Retry-After
	for i := 3; i <= 5; i++ {
		if r := doJSONReq(srv, http.MethodPost, "/api/member/enroll-grant", nil, nil, aliceTok1); r.Code != http.StatusCreated {
			t.Fatalf("grant #%d expected 201, got %d body=%s", i, r.Code, r.Body.String())
		}
	}
	rRL := doJSONReq(srv, http.MethodPost, "/api/member/enroll-grant", nil, nil, aliceTok1)
	if rRL.Code != http.StatusTooManyRequests || strings.TrimSpace(rRL.Header().Get("Retry-After")) == "" {
		t.Fatalf("6th grant expected 429 with Retry-After, got %d retry=%q", rRL.Code, rRL.Header().Get("Retry-After"))
	}

	// Owner disables allow_member_self_enroll -> 403
	now = now.Add(61 * time.Minute)
	if r := doJSONReq(srv, http.MethodPut, "/api/admin/settings", map[string]any{
		"name":                     cpNow.Name,
		"max_seats":                cpNow.MaxSeats,
		"allow_member_self_enroll": false,
	}, ownerCookie, ""); r.Code != http.StatusOK {
		t.Fatalf("disable self-enroll failed: %d", r.Code)
	}
	if r := doJSONReq(srv, http.MethodPost, "/api/member/enroll-grant", nil, nil, aliceTok1); r.Code != http.StatusForbidden {
		t.Fatalf("disabled self-enroll expected 403, got %d", r.Code)
	}
}
