package server

import (
	"errors"
	"net/http"
	"strings"

	"github.com/allen0039/agy-scout/internal/storage"
	"github.com/allen0039/agy-scout/internal/version"
)

func (s *Server) checkActionRateLimit(w http.ResponseWriter, r *http.Request, action string) (string, bool) {
	key := action + ":" + s.clientIP(r)
	allowed, retryAfter := s.limiter.Check(key, s.nowFunc())
	if !allowed {
		writeRateLimited(w, retryAfter)
		return key, false
	}
	return key, true
}

func (s *Server) handleCarpoolPeek(w http.ResponseWriter, r *http.Request) {
	rlKey, ok := s.checkActionRateLimit(w, r, "carpool_peek")
	if !ok {
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	cp, err := s.store.GetCarpoolByCode(req.Code)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "查询车队失败")
		return
	}
	if cp == nil {
		s.limiter.RecordFailure(rlKey, s.nowFunc())
		writeError(w, http.StatusUnauthorized, "拼车码无效")
		return
	}
	s.limiter.Clear(rlKey)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true,
		"carpool": map[string]any{
			"id":        cp.ID,
			"name":      cp.Name,
			"code_hint": cp.CodeHint,
			"max_seats": cp.MaxSeats,
			"locked":    cp.Locked,
		},
	})
}

func (s *Server) handleCarpoolJoin(w http.ResponseWriter, r *http.Request) {
	rlKey, ok := s.checkActionRateLimit(w, r, "carpool_join")
	if !ok {
		return
	}
	var req struct {
		Code         string `json:"code"`
		Email        string `json:"email"`
		Name         string `json:"name"`
		ClientType   string `json:"client_type"`
		Client       string `json:"client"`
		DeviceID     string `json:"device_id"`
		Label        string `json:"label"`
		AgentOS      string `json:"agent_os"`
		AgentVersion string `json:"agent_version"`
		EnrollToken  string `json:"enroll_token"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	rawCT := strings.TrimSpace(req.ClientType)
	if rawCT == "" {
		rawCT = strings.TrimSpace(req.Client)
	}
	ct := storage.NormalizeClientType(rawCT)

	bearerProof := ""
	if ah := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(strings.ToLower(ah), "bearer ") {
		bearerProof = strings.TrimSpace(ah[7:])
	}

	res, err := s.store.JoinCarpoolByCodeWithProof(req.Code, req.Email, req.Name, ct, req.DeviceID, req.Label, req.AgentOS, req.AgentVersion, bearerProof, req.EnrollToken)
	if err != nil {
		switch {
		case errors.Is(err, storage.ErrCarpoolNotFound):
			s.limiter.RecordFailure(rlKey, s.nowFunc())
			writeError(w, http.StatusUnauthorized, "拼车码无效")
		case errors.Is(err, storage.ErrCarpoolLocked), errors.Is(err, storage.ErrCarpoolFull),
			errors.Is(err, storage.ErrEnrollmentProofRequired), errors.Is(err, storage.ErrInvalidEnrollGrant),
			errors.Is(err, storage.ErrMemberDeviceLimitReached):
			writeError(w, http.StatusForbidden, err.Error())
		case errors.Is(err, storage.ErrInvalidEmail):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusBadRequest, err.Error())
		}
		return
	}
	s.limiter.Clear(rlKey)

	if s.engine != nil && res.Member != nil {
		if res.IsNewMember {
			go s.engine.NotifyMemberJoined(res.Carpool.ID, *res.Member, ct)
		} else {
			go s.engine.NotifyMemberDeviceBound(res.Carpool.ID, *res.Member, ct)
		}
	}

	status := http.StatusOK
	if res.IsNewMember {
		status = http.StatusCreated
	}
	writeJSON(w, status, map[string]any{
		"ok":           true,
		"carpool":      res.Carpool,
		"member":       res.Member,
		"device_token": res.DeviceToken,
		"token_id":     res.TokenID,
		"reclaimed":    res.Reclaimed,
	})
}

// handleCarpoolEnter 使用拼车码签发只读 viewer 会话 Cookie（强制同源校验 + 独立限流域）。
func (s *Server) handleCarpoolEnter(w http.ResponseWriter, r *http.Request) {
	if !s.verifySameOrigin(r) {
		writeError(w, http.StatusForbidden, "跨站请求校验失败")
		return
	}
	rlKey, ok := s.checkActionRateLimit(w, r, "carpool_enter")
	if !ok {
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	cp, err := s.store.GetCarpoolByCode(req.Code)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "校验拼车码失败")
		return
	}
	if cp == nil {
		s.limiter.RecordFailure(rlKey, s.nowFunc())
		writeError(w, http.StatusUnauthorized, "拼车码无效")
		return
	}
	s.limiter.Clear(rlKey)

	tok, exp, err := s.store.CreateSession(storage.SessionTypeViewer, cp.ID, 0, s.nowFunc())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "创建会话失败")
		return
	}
	s.setSessionCookie(w, r, tok, exp)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"role":    storage.SessionTypeViewer,
		"carpool": cp,
	})
}

func (s *Server) handleOwnerLogin(w http.ResponseWriter, r *http.Request) {
	if !s.verifySameOrigin(r) {
		writeError(w, http.StatusForbidden, "跨站请求校验失败")
		return
	}
	rlKey, ok := s.checkActionRateLimit(w, r, "owner_login")
	if !ok {
		return
	}
	var req struct {
		OwnerKey string `json:"owner_key"`
		Key      string `json:"key"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	plain := strings.TrimSpace(req.OwnerKey)
	if plain == "" {
		plain = strings.TrimSpace(req.Key)
	}
	valid, err := s.store.VerifyOwnerKey(plain)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "口令校验失败")
		return
	}
	if !valid {
		s.limiter.RecordFailure(rlKey, s.nowFunc())
		writeError(w, http.StatusUnauthorized, "站长口令无效")
		return
	}
	s.limiter.Clear(rlKey)

	cps, err := s.store.ListCarpools()
	if err != nil || len(cps) == 0 {
		writeError(w, http.StatusInternalServerError, "未找到可用车队")
		return
	}
	tok, exp, err := s.store.CreateSession(storage.SessionTypeOwner, cps[0].ID, 0, s.nowFunc())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "创建站长会话失败")
		return
	}
	s.setSessionCookie(w, r, tok, exp)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"role":    storage.SessionTypeOwner,
		"carpool": cps[0],
	})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if !s.verifySameOrigin(r) {
		writeError(w, http.StatusForbidden, "跨站请求校验失败")
		return
	}
	if cookie, err := r.Cookie(sessionCookieName); err == nil && cookie.Value != "" {
		_ = s.store.DeleteSession(cookie.Value)
	}
	s.clearSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	auth, err := s.authenticateRequest(r)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "会话校验异常")
		return
	}
	if auth == nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated": false,
			"version":       version.Version,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"version":       version.Version,
		"role":          auth.Role,
		"is_owner":      auth.IsOwner,
		"carpool_id":    auth.CarpoolID,
		"carpool":       auth.Carpool,
		"member":        auth.Member,
	})
}
