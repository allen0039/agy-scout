package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
