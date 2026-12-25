package server

import (
	"net/http"
	"strings"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/pricing"
)

type dashboardMemberDTO struct {
	guard.MemberEvaluation
	IsSelf bool `json:"is_self"`
}

func (s *Server) handleDashboard(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	windowKey := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("window")))
	if windowKey != "5h" && windowKey != "7d" && windowKey != "30d" && windowKey != "today" {
		windowKey = "7d"
	}
	poolFilter := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("pool")))
	if poolFilter != pricing.PoolGemini && poolFilter != pricing.PoolClaudeGPT {
		poolFilter = pricing.PoolAll
	}

	rep, err := s.engine.EvaluateCarpool(auth.CarpoolID, windowKey)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "计算配额看板失败")
		return
	}

	var selfID int64
	if auth.Member != nil {
		selfID = auth.Member.ID
	}
	membersDTO := make([]dashboardMemberDTO, 0, len(rep.Members))
	for _, me := range rep.Members {
		membersDTO = append(membersDTO, dashboardMemberDTO{
			MemberEvaluation: me,
			IsSelf:           selfID > 0 && me.Member.ID == selfID,
		})
	}

	pools := rep.Pools
	if poolFilter != pricing.PoolAll {
		filtered := make([]guard.PoolSummary, 0, 1)
		for _, p := range pools {
			if p.Pool == poolFilter {
				filtered = append(filtered, p)
			}
		}
		pools = filtered
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"role":                auth.Role,
		"is_owner":            auth.IsOwner,
		"window":              windowKey,
		"pool_filter":         poolFilter,
		"evaluated_at":        rep.EvaluatedAt,
		"carpool":             rep.Carpool,
		"pools":               pools,
		"members":             membersDTO,
		"unconfigured_models": rep.UnconfiguredModels,
	})
}
