package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/pricing"
	"github.com/allen0039/agy-scout/internal/storage"
)

func parsePathInt64(r *http.Request, key string) (int64, bool) {
	v, err := strconv.ParseInt(strings.TrimSpace(r.PathValue(key)), 10, 64)
	return v, err == nil && v > 0
}

// --- Owner Multi-Carpool ---

func (s *Server) handleOwnerListCarpools(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	list, err := s.store.ListCarpools()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "获取车队列表失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"current_carpool_id": auth.CarpoolID,
		"carpools":           list,
	})
}

func (s *Server) handleOwnerCreateCarpool(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req struct {
		Name     string `json:"name"`
		MaxSeats int    `json:"max_seats"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	cp, code, err := s.store.CreateCarpool(req.Name, req.MaxSeats)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":           true,
		"carpool":      cp,
		"carpool_code": code,
	})
}

func (s *Server) handleOwnerSwitchCarpool(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req struct {
		CarpoolID int64 `json:"carpool_id"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	cp, err := s.store.GetCarpoolByID(req.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "查询车队失败")
		return
	}
	if cp == nil {
		writeError(w, http.StatusNotFound, "车队不存在")
		return
	}
	if err := s.store.UpdateSessionCarpool(auth.SessionToken, cp.ID); err != nil {
		writeError(w, http.StatusInternalServerError, "切换车队失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"carpool": cp,
	})
}

func (s *Server) handleOwnerDeleteCarpool(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的车队 ID")
		return
	}
	if err := s.store.DeleteCarpool(id); err != nil {
		switch {
		case errors.Is(err, storage.ErrLastCarpool):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, storage.ErrCarpoolNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "删除车队失败")
		}
		return
	}
	if auth.CarpoolID == id {
		if cps, err := s.store.ListCarpools(); err == nil && len(cps) > 0 {
			_ = s.store.UpdateSessionCarpool(auth.SessionToken, cps[0].ID)
		}
	}
	if s.engine != nil {
		s.engine.RetireCarpool(id)
	}
	if s.notifier != nil {
		go s.notifier.Reload()
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- Carpool Settings ---

func (s *Server) handleAdminGetSettings(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	cp, err := s.store.GetCarpoolByID(auth.CarpoolID)
	if err != nil || cp == nil {
		writeError(w, http.StatusNotFound, "车队不存在")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"carpool": cp})
}

func (s *Server) handleAdminUpdateSettings(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req struct {
		Name                  *string `json:"name"`
		PlanName              *string `json:"plan_name"`
		MaxSeats              *int    `json:"max_seats"`
		BoundAccounts         *string `json:"bound_accounts"`
		StrictAccountMatch    *bool   `json:"strict_account_match"`
		AllowMemberSelfEnroll *bool   `json:"allow_member_self_enroll"`
		MaxMemberDevices      *int    `json:"max_member_devices"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	cp, err := s.store.UpdateCarpoolSettingsPatch(auth.CarpoolID, storage.CarpoolSettingsPatch{
		Name:                  req.Name,
		PlanName:              req.PlanName,
		MaxSeats:              req.MaxSeats,
		BoundAccounts:         req.BoundAccounts,
		StrictAccountMatch:    req.StrictAccountMatch,
		AllowMemberSelfEnroll: req.AllowMemberSelfEnroll,
		MaxMemberDevices:      req.MaxMemberDevices,
	})
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "carpool": cp})
}

func (s *Server) handleCarpoolLock(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req struct {
		Locked bool `json:"locked"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	cp, err := s.store.SetCarpoolLocked(auth.CarpoolID, req.Locked)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "carpool": cp})
}

func (s *Server) handleCarpoolRotateCode(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	code, cp, err := s.store.RotateCarpoolCode(auth.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "轮换拼车码失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"carpool":      cp,
		"carpool_code": code,
	})
}

func (s *Server) handleCarpoolRevealCode(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	code, cp, err := s.store.RevealCarpoolCode(auth.CarpoolID)
	if err != nil {
		switch {
		case errors.Is(err, storage.ErrCarpoolNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, storage.ErrCarpoolCodeUnavailable):
			writeError(w, http.StatusConflict, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "获取拼车码失败")
		}
		return
	}
	if cp == nil {
		writeError(w, http.StatusNotFound, storage.ErrCarpoolNotFound.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"carpool_id":   cp.ID,
		"code_hint":    cp.CodeHint,
		"carpool_code": code,
	})
}

func (s *Server) handleCarpoolBackfillCode(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	rlKey, ok := s.checkActionRateLimit(w, r, "carpool_backfill")
	if !ok {
		return
	}
	var req struct {
		Code        string `json:"code"`
		CarpoolCode string `json:"carpool_code"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	raw := strings.TrimSpace(req.Code)
	if raw == "" {
		raw = strings.TrimSpace(req.CarpoolCode)
	}
	norm := storage.NormalizeCarpoolCode(raw)
	if err := storage.ValidateCarpoolCodeFormat(norm); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	cp, err := s.store.BackfillCarpoolCode(auth.CarpoolID, norm)
	if err != nil {
		switch {
		case errors.Is(err, storage.ErrCarpoolNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, storage.ErrCarpoolCodeMismatch):
			s.limiter.RecordFailure(rlKey, s.nowFunc())
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "补录拼车码失败")
		}
		return
	}
	if cp == nil {
		writeError(w, http.StatusNotFound, storage.ErrCarpoolNotFound.Error())
		return
	}
	s.limiter.Clear(rlKey)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"carpool": cp,
	})
}

// --- Members & Devices ---

func (s *Server) handleAdminListMembers(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	members, err := s.store.ListMembers(auth.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取成员失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": members})
}

func (s *Server) handleAdminCreateMember(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req struct {
		Email          string  `json:"email"`
		Name           string  `json:"name"`
		Note           string  `json:"note"`
		TGUserID       string  `json:"tg_user_id"`
		Role           string  `json:"role"`
		ShareWeight    float64 `json:"share_weight"`
		ShareGeminiPct *float64 `json:"share_gemini_pct"`
		Share3PPct     *float64 `json:"share_3p_pct"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	gemPct := -1.0
	if req.ShareGeminiPct != nil {
		gemPct = *req.ShareGeminiPct
	}
	p3Pct := -1.0
	if req.Share3PPct != nil {
		p3Pct = *req.Share3PPct
	}
	m, tok, err := s.store.CreateMember(auth.CarpoolID, req.Email, req.Name, req.Note, req.TGUserID, req.Role, req.ShareWeight, gemPct, p3Pct)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, storage.ErrDuplicateEmail) {
			status = http.StatusConflict
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "member": m, "device_token": tok})
}

func (s *Server) allocationFeedback(carpoolID int64) ([]guard.QuotaAllocationSummary, []guard.QuotaAllocationSummary) {
	members, err := s.store.ListMembers(carpoolID)
	if err != nil {
		return []guard.QuotaAllocationSummary{}, []guard.QuotaAllocationSummary{}
	}
	overrides, err := s.store.ListMemberQuotaOverrides(carpoolID, 0)
	if err != nil {
		return []guard.QuotaAllocationSummary{}, []guard.QuotaAllocationSummary{}
	}
	summaries := guard.ComputeAllAllocationSummaries(members, overrides)
	warnings := make([]guard.QuotaAllocationSummary, 0)
	for _, item := range summaries {
		if item.Status != "ok" {
			warnings = append(warnings, item)
		}
	}
	return summaries, warnings
}

func (s *Server) handleAdminUpdateMember(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的成员 ID")
		return
	}
	var req storage.MemberUpdateInput
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	m, err := s.store.UpdateMember(auth.CarpoolID, id, req)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, storage.ErrMemberNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	summaries, warnings := s.allocationFeedback(auth.CarpoolID)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                   true,
		"member":               m,
		"allocation_summaries": summaries,
		"allocation_warnings":  warnings,
	})
}

func (s *Server) handleAdminDeleteMember(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的成员 ID")
		return
	}
	if err := s.store.DeleteMember(auth.CarpoolID, id); err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, storage.ErrMemberNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminListMemberDevices(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的成员 ID")
		return
	}
	m, err := s.store.GetMemberByIDInCarpool(auth.CarpoolID, id)
	if err != nil || m == nil {
		writeError(w, http.StatusNotFound, "成员不存在")
		return
	}
	devs, err := s.store.ListMemberDevices(auth.CarpoolID, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取设备列表失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": devs})
}

func (s *Server) handleAdminDeleteMemberDevice(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok1 := parsePathInt64(r, "id")
	tokID, ok2 := parsePathInt64(r, "tokenId")
	if !ok1 || !ok2 {
		writeError(w, http.StatusBadRequest, "无效的成员或设备 ID")
		return
	}
	if err := s.store.DeleteMemberDevice(auth.CarpoolID, id, tokID); err != nil {
		if errors.Is(err, storage.ErrDeviceNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminResetToken(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的成员 ID")
		return
	}
	tok, enrollTok, exp, err := s.store.ResetMemberTokenAndGrant(auth.CarpoolID, id, storage.DefaultEnrollTTL)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, storage.ErrMemberNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"device_token": tok,
		"enroll_token": enrollTok,
		"expires_at":   exp.Format(time.RFC3339),
	})
}

func (s *Server) handleAdminCreateEnrollGrant(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的成员 ID")
		return
	}
	tok, exp, err := s.store.CreateEnrollGrant(auth.CarpoolID, id, storage.DefaultEnrollTTL)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, storage.ErrMemberNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":           true,
		"enroll_token": tok,
		"expires_at":   exp.Format("2006-01-02T15:04:05Z"),
	})
}

// --- Pools & Member Quota Overrides ---

func (s *Server) handleAdminListPools(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	pools, err := s.store.ListPoolSettings(auth.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取池配置失败")
		return
	}
	overrides, _ := s.store.ListMemberQuotaOverrides(auth.CarpoolID, 0)
	members, _ := s.store.ListMembers(auth.CarpoolID)
	summaries := guard.ComputeAllAllocationSummaries(members, overrides)
	writeJSON(w, http.StatusOK, map[string]any{
		"pools":                pools,
		"overrides":            overrides,
		"allocation_summaries": summaries,
	})
}

func (s *Server) handleAdminUpdatePool(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	pool := strings.ToLower(strings.TrimSpace(r.PathValue("pool")))
	var req storage.PoolSetting
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	req.Pool = pool
	ps, err := s.store.UpsertPoolSetting(auth.CarpoolID, req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pool": ps})
}

// handleAdminClearPoolCalibratedCap 清除某配额池的历史实测容量学习值。
func (s *Server) handleAdminClearPoolCalibratedCap(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	pool := strings.ToLower(strings.TrimSpace(r.PathValue("pool")))
	if pool != pricing.PoolGemini && pool != pricing.PoolClaudeGPT {
		writeError(w, http.StatusBadRequest, "无效的配额池")
		return
	}
	ps, err := s.store.ClearPoolCalibratedCap(auth.CarpoolID, pool)
	if err != nil {
		if errors.Is(err, storage.ErrInvalidPool) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "清除学习值失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pool": ps})
}

// handleAdminResetPoolCycle 由站长手动将某池某窗口的本周期统计起点归零（对齐到当前时刻）。
func (s *Server) handleAdminResetPoolCycle(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	pool := strings.ToLower(strings.TrimSpace(r.PathValue("pool")))
	if pool != pricing.PoolGemini && pool != pricing.PoolClaudeGPT {
		writeError(w, http.StatusBadRequest, "无效的配额池")
		return
	}
	var req struct {
		Window string `json:"window"`
	}
	if r.Body != nil {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxJSONBodyBytes))
		if err := dec.Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeError(w, http.StatusBadRequest, "请求参数格式无效")
			return
		}
	}
	win := strings.ToLower(strings.TrimSpace(req.Window))
	if win == "" {
		win = "7d"
	}
	if win == "30d" {
		ps, err := s.store.SetPool30dCycleResetContext(r.Context(), auth.CarpoolID, pool, s.nowFunc().UTC(), storage.QuotaResetReasonManual)
		if err != nil {
			if errors.Is(err, storage.ErrInvalidPool) {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			writeError(w, http.StatusInternalServerError, "重置 30d 统计失败")
			return
		}
		s.triggerAsyncCheck(auth.CarpoolID)
		if s.engine != nil {
			go s.engine.NotifyPoolManualReset(auth.CarpoolID, pool+"-30d", ps.Reset30dAt)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":                true,
			"bucket_id":         pool + "-30d",
			"detected_reset_at": ps.Reset30dAt,
			"reset_reason":      ps.Reset30dReason,
		})
		return
	}
	bucket := guard.SnapshotBucketForPoolWindow(pool, win)
	if bucket == "" {
		writeError(w, http.StatusBadRequest, "无效的窗口标识")
		return
	}
	if s.engine != nil {
		s.engine.SnapshotCalibratedCapsBeforeReset(auth.CarpoolID)
	}
	snap, err := s.store.SetQuotaSnapshotCycleResetContext(r.Context(), auth.CarpoolID, bucket, s.nowFunc().UTC(), storage.QuotaResetReasonManual)
	if err != nil {
		if errors.Is(err, storage.ErrQuotaSnapshotNotFound) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "重置本周期统计失败")
		return
	}
	s.triggerAsyncCheck(auth.CarpoolID)
	if s.engine != nil {
		go s.engine.NotifyPoolManualReset(auth.CarpoolID, bucket, snap.DetectedResetAt)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                true,
		"bucket_id":         bucket,
		"detected_reset_at": snap.DetectedResetAt,
		"reset_reason":      snap.ResetReason,
	})
}

// handleAdminClearPoolCycleReset 撤销站长手动归零，恢复官方自然周期边界。
func (s *Server) handleAdminClearPoolCycleReset(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	pool := strings.ToLower(strings.TrimSpace(r.PathValue("pool")))
	if pool != pricing.PoolGemini && pool != pricing.PoolClaudeGPT {
		writeError(w, http.StatusBadRequest, "无效的配额池")
		return
	}
	win := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("window")))
	if win == "" {
		win = "7d"
	}
	if win == "30d" {
		if _, err := s.store.ClearPool30dCycleResetContext(r.Context(), auth.CarpoolID, pool); err != nil {
			if errors.Is(err, storage.ErrInvalidPool) {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			writeError(w, http.StatusInternalServerError, "撤销 30d 归零失败")
			return
		}
		s.triggerAsyncCheck(auth.CarpoolID)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "bucket_id": pool + "-30d"})
		return
	}
	bucket := guard.SnapshotBucketForPoolWindow(pool, win)
	if bucket == "" {
		writeError(w, http.StatusBadRequest, "无效的窗口标识")
		return
	}
	if _, err := s.store.ClearQuotaSnapshotCycleResetContext(r.Context(), auth.CarpoolID, bucket); err != nil {
		if errors.Is(err, storage.ErrQuotaSnapshotNotFound) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "撤销归零失败")
		return
	}
	s.triggerAsyncCheck(auth.CarpoolID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "bucket_id": bucket})
}

func (s *Server) handleAdminGetMemberQuotas(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的成员 ID")
		return
	}
	m, err := s.store.GetMemberByIDInCarpool(auth.CarpoolID, id)
	if err != nil || m == nil {
		writeError(w, http.StatusNotFound, "成员不存在")
		return
	}
	overrides, err := s.store.ListMemberQuotaOverrides(auth.CarpoolID, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取配额覆写失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"overrides": overrides})
}

func (s *Server) handleAdminUpdateMemberQuotas(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的成员 ID")
		return
	}
	var req struct {
		Overrides []storage.MemberQuotaOverride `json:"overrides"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	if err := s.store.SetMemberQuotaOverrides(auth.CarpoolID, id, req.Overrides); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, storage.ErrMemberNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	ovs, _ := s.store.ListMemberQuotaOverrides(auth.CarpoolID, id)
	summaries, warnings := s.allocationFeedback(auth.CarpoolID)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                   true,
		"overrides":            ovs,
		"allocation_summaries": summaries,
		"allocation_warnings":  warnings,
	})
}

// --- Custom Limit Rules ---

func (s *Server) handleAdminListRules(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	rules, err := s.store.ListLimitRules(auth.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取规则列表失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rules": rules})
}

func (s *Server) handleAdminCreateRule(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req storage.LimitRule
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	rule, err := s.store.CreateLimitRule(auth.CarpoolID, req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "rule": rule})
}

func (s *Server) handleAdminUpdateRule(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的规则 ID")
		return
	}
	var req storage.LimitRule
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	rule, err := s.store.UpdateLimitRule(auth.CarpoolID, id, req)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, storage.ErrRuleNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "rule": rule})
}

func (s *Server) handleAdminDeleteRule(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的规则 ID")
		return
	}
	if err := s.store.DeleteLimitRule(auth.CarpoolID, id); err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, storage.ErrRuleNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- Model Pricing ---

func (s *Server) handleAdminListPricing(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	prices, err := s.store.ListPricing(auth.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取模型定价失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pricing": prices})
}

func (s *Server) handleAdminUpsertPricing(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req struct {
		ModelPattern   string  `json:"model_pattern"`
		MatchType      string  `json:"match_type"`
		Pool           string  `json:"pool"`
		InputPrice     float64 `json:"input_price"`
		CacheReadPrice float64 `json:"cache_read_price"`
		OutputPrice    float64 `json:"output_price"`
		Note           string  `json:"note"`
		Enabled        *bool   `json:"enabled"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	out, err := s.store.UpsertPricing(auth.CarpoolID, pricing.ModelPrice{
		ModelPattern:   req.ModelPattern,
		MatchType:      req.MatchType,
		Pool:           req.Pool,
		InputPrice:     req.InputPrice,
		CacheReadPrice: req.CacheReadPrice,
		OutputPrice:    req.OutputPrice,
		Note:           req.Note,
		Enabled:        enabled,
	})
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pricing": out})
}

func (s *Server) handleAdminUpdatePricingByID(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的定价 ID")
		return
	}
	var req struct {
		ModelPattern   string  `json:"model_pattern"`
		MatchType      string  `json:"match_type"`
		Pool           string  `json:"pool"`
		InputPrice     float64 `json:"input_price"`
		CacheReadPrice float64 `json:"cache_read_price"`
		OutputPrice    float64 `json:"output_price"`
		Note           string  `json:"note"`
		Enabled        *bool   `json:"enabled"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	out, err := s.store.UpdatePricingByID(auth.CarpoolID, id, pricing.ModelPrice{
		ModelPattern:   req.ModelPattern,
		MatchType:      req.MatchType,
		Pool:           req.Pool,
		InputPrice:     req.InputPrice,
		CacheReadPrice: req.CacheReadPrice,
		OutputPrice:    req.OutputPrice,
		Note:           req.Note,
		Enabled:        enabled,
	})
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, storage.ErrPricingNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pricing": out})
}

func (s *Server) handleAdminDeletePricing(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	id, ok := parsePathInt64(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "无效的定价 ID")
		return
	}
	if err := s.store.DeletePricing(auth.CarpoolID, id); err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, storage.ErrPricingNotFound) {
			status = http.StatusNotFound
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminUnconfiguredModels(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	models, err := s.store.ListDistinctModels(auth.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "扫描模型失败")
		return
	}
	prices, err := s.store.ListPricing(auth.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取定价表失败")
		return
	}
	cat := pricing.NewCatalog(prices)
	unconfigured := make([]string, 0)
	for _, m := range models {
		if cat.Resolve(m).Unconfigured {
			unconfigured = append(unconfigured, m)
		}
	}
	sort.Strings(unconfigured)
	writeJSON(w, http.StatusOK, map[string]any{"unconfigured_models": unconfigured})
}

// --- Telegram & Alerts ---

func (s *Server) handleAdminGetTelegram(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	cfg, err := s.store.GetTelegramConfigMasked(auth.CarpoolID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取 Telegram 配置失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"telegram": cfg})
}

func (s *Server) handleAdminUpdateTelegram(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req storage.TelegramConfig
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	cfg, err := s.store.UpdateTelegramConfig(auth.CarpoolID, req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if s.notifier != nil {
		go s.notifier.Reload()
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "telegram": cfg})
}

func (s *Server) handleAdminMuteTelegram(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req struct {
		CarpoolID int64  `json:"carpool_id"`
		Duration  string `json:"duration"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	if req.CarpoolID <= 0 {
		writeError(w, http.StatusBadRequest, "缺少有效的 carpool_id")
		return
	}
	if req.CarpoolID != auth.CarpoolID {
		writeError(w, http.StatusConflict, "当前车队已切换，请刷新页面后重试静音操作")
		return
	}
	durStr := strings.ToLower(strings.TrimSpace(req.Duration))
	var d time.Duration
	switch durStr {
	case "off":
		if err := s.store.UpdateTelegramMutedUntilContext(r.Context(), auth.CarpoolID, ""); err != nil {
			writeError(w, http.StatusInternalServerError, "解除静音失败")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "muted_until": ""})
		return
	case "30m":
		d = 30 * time.Minute
	case "2h":
		d = 2 * time.Hour
	case "12h":
		d = 12 * time.Hour
	case "24h":
		d = 24 * time.Hour
	default:
		writeError(w, http.StatusBadRequest, "无效静音时长，仅支持：30m / 2h / 12h / 24h / off")
		return
	}
	until := s.nowFunc().UTC().Add(d).Format(time.RFC3339)
	if err := s.store.UpdateTelegramMutedUntilContext(r.Context(), auth.CarpoolID, until); err != nil {
		writeError(w, http.StatusInternalServerError, "更新静音状态失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "muted_until": until})
}

func (s *Server) handleAdminTestTelegram(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	if s.notifier == nil {
		writeError(w, http.StatusServiceUnavailable, "Telegram 通知模块未启用")
		return
	}
	if err := s.notifier.SendTestMessage(r.Context(), auth.CarpoolID); err != nil {
		writeError(w, http.StatusBadRequest, sanitizeErrorMsg(err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminSendDigest(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	if s.notifier == nil {
		writeError(w, http.StatusServiceUnavailable, "Telegram 通知模块未启用")
		return
	}
	if err := s.notifier.SendDigestNow(r.Context(), auth.CarpoolID, true); err != nil {
		writeError(w, http.StatusBadRequest, sanitizeErrorMsg(err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func sanitizeErrorMsg(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	for {
		idx := strings.Index(msg, "/bot")
		if idx < 0 {
			break
		}
		end := idx + 4
		for end < len(msg) && msg[end] != '/' && msg[end] != ' ' && msg[end] != '?' {
			end++
		}
		msg = msg[:idx] + "/bot[REDACTED]" + msg[end:]
	}
	return msg
}

func (s *Server) handleAdminListAlerts(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	limit := 100
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	alerts, err := s.store.ListAlertEvents(auth.CarpoolID, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取告警历史失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"alerts": alerts})
}
