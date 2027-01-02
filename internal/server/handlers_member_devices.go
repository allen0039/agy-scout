package server

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/allen0039/agy-scout/internal/storage"
)

type memberDeviceView struct {
	storage.MemberToken
	IsCurrent bool `json:"is_current"`
}

// GET /api/member/devices
func (s *Server) handleMemberListDevices(w http.ResponseWriter, r *http.Request, member *storage.Member, cp *storage.Carpool, currentTokenID int64) {
	devs, err := s.store.ListMemberDevices(cp.ID, member.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取设备列表失败")
		return
	}
	views := make([]memberDeviceView, 0, len(devs))
	for _, d := range devs {
		views = append(views, memberDeviceView{
			MemberToken: d,
			IsCurrent:   d.ID == currentTokenID,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                       true,
		"allow_member_self_enroll": cp.AllowMemberSelfEnroll,
		"max_member_devices":       cp.MaxMemberDevices,
		"device_count":             len(views),
		"current_token_id":         currentTokenID,
		"devices":                  views,
	})
}

// POST /api/member/enroll-grant
func (s *Server) handleMemberCreateEnrollGrant(w http.ResponseWriter, r *http.Request, member *storage.Member, cp *storage.Carpool, currentTokenID int64) {
	if _, ok := s.checkActionRateLimit(w, r, "member_enroll_grant"); !ok {
		return
	}
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	rawToken := ""
	if strings.HasPrefix(strings.ToLower(authHeader), "bearer ") {
		rawToken = strings.TrimSpace(authHeader[7:])
	}
	if rawToken == "" {
		writeError(w, http.StatusUnauthorized, storage.ErrDeviceTokenRevoked.Error())
		return
	}
	res, err := s.store.CreateSelfEnrollGrantContext(r.Context(), cp.ID, member.ID, storage.SelfEnrollAuth{
		Issuer:          storage.EnrollIssuerMember,
		DeviceTokenID:   currentTokenID,
		DeviceTokenHash: storage.HashSecret(rawToken),
	}, storage.SelfEnrollTTL)
	if err != nil {
		switch {
		case errors.Is(err, storage.ErrDeviceTokenRevoked):
			writeError(w, http.StatusUnauthorized, err.Error())
		case errors.Is(err, storage.ErrSelfEnrollDisabled), errors.Is(err, storage.ErrCarpoolLocked), errors.Is(err, storage.ErrMemberDisabled), errors.Is(err, storage.ErrTelegramEnrollUnverified), errors.Is(err, storage.ErrTelegramAuthMismatch):
			writeError(w, http.StatusForbidden, err.Error())
		case errors.Is(err, storage.ErrSelfEnrollRateLimited):
			retrySec := 60
			if res != nil && res.RetryAfterSec > 0 {
				retrySec = res.RetryAfterSec
			}
			w.Header().Set("Retry-After", strconv.Itoa(retrySec))
			writeError(w, http.StatusTooManyRequests, err.Error())
		case errors.Is(err, storage.ErrMemberNotFound), errors.Is(err, storage.ErrCarpoolNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "签发一次性授权码失败")
		}
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":                 true,
		"enroll_token":       res.EnrollToken,
		"expires_at":         res.ExpiresAt.UTC().Format(time.RFC3339),
		"ttl_seconds":        int(storage.SelfEnrollTTL.Seconds()),
		"device_count":       res.DeviceCount,
		"max_member_devices": res.MaxMemberDevices,
		"at_device_limit":    res.AtDeviceLimit,
	})
}

// DELETE /api/member/devices/{tokenId}
func (s *Server) handleMemberDeleteDevice(w http.ResponseWriter, r *http.Request, member *storage.Member, cp *storage.Carpool, currentTokenID int64) {
	tokenID, ok := parsePathInt64(r, "tokenId")
	if !ok || tokenID <= 0 {
		writeError(w, http.StatusBadRequest, "无效的设备 ID")
		return
	}
	if tokenID == currentTokenID {
		writeError(w, http.StatusBadRequest, "不能在此移除当前正在使用的设备，如需解绑请直接退出车队或从其他设备操作")
		return
	}
	if err := s.store.DeleteMemberDevice(cp.ID, member.ID, tokenID); err != nil {
		if errors.Is(err, storage.ErrDeviceNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "移除设备失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"deleted_token_id": tokenID,
	})
}
