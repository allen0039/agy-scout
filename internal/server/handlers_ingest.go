package server

import (
	"net/http"
	"strings"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/scanner"
	"github.com/allen0039/agy-scout/internal/storage"
)

func (s *Server) handleAgentConfig(w http.ResponseWriter, r *http.Request, member *storage.Member, cp *storage.Carpool, tokenID int64) {
	var memberQuotas []guard.MemberQuotaSummary
	var ruleStatuses []guard.RuleStatus
	if s.engine != nil {
		if rep, err := s.engine.EvaluateCarpool(cp.ID, "7d"); err == nil {
			for _, me := range rep.Members {
				if me.Member.ID == member.ID {
					memberQuotas = me.Quotas
					ruleStatuses = me.RuleStatuses
					break
				}
			}
		}
	}
	bound := scanner.ParseBoundAccounts(cp.BoundAccounts)
	if member.Email != "" {
		bound = []string{member.Email}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"carpool_id":                cp.ID,
		"carpool_name":              cp.Name,
		"bound_accounts":            bound,
		"bound_accounts_configured": len(bound) > 0,
		"strict_account_match":      cp.StrictAccountMatch,
		"updated_at":                cp.UpdatedAt,
		"member_id":                 member.ID,
		"member_name":               member.Name,
		"member_email":              member.Email,
		"member_quotas":             memberQuotas,
		"rule_statuses":             ruleStatuses,
	})
}

func (s *Server) handleIngest(w http.ResponseWriter, r *http.Request, member *storage.Member, cp *storage.Carpool, tokenID int64) {
	var req struct {
		AgentVersion         string                        `json:"agent_version"`
		AgentOS              string                        `json:"agent_os"`
		DeviceID             string                        `json:"device_id"`
		Usage                []scanner.UsageRecord         `json:"usage"`
		OfficialQuotas       []scanner.OfficialQuotaRecord `json:"official_quotas"`
		FilteredCount        int                           `json:"filtered_count"`
		Paused               bool                          `json:"paused"`
		DetectedAccountMatch *bool                         `json:"detected_account_match"`
		MatchedAccountMask   string                        `json:"matched_account_mask"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxIngestBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	if len(req.Usage) > maxIngestBatchItems {
		writeError(w, http.StatusBadRequest, "单批上报记录数超过上限 (500)")
		return
	}

	now := s.nowFunc()
	added := 0
	if !req.Paused && len(req.Usage) > 0 {
		n, err := s.store.InsertUsageEvents(cp.ID, member.ID, req.Usage, now)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "写入用量记录失败")
			return
		}
		added = n
	}

	matchStatus := "unknown"
	if req.Paused {
		matchStatus = "paused"
	} else if req.DetectedAccountMatch != nil {
		if *req.DetectedAccountMatch {
			matchStatus = "matched"
		} else {
			matchStatus = "mismatched"
		}
	}
	_ = s.store.UpdateMemberHeartbeat(cp.ID, member.ID, tokenID, req.AgentVersion, req.AgentOS, req.MatchedAccountMask, matchStatus, req.FilteredCount, added > 0, now)

	quotasUpdated := 0
	for _, q := range req.OfficialQuotas {
		if !scanner.IsAllowedOfficialBucket(strings.TrimSpace(q.BucketID)) {
			continue
		}
		res, err := s.store.UpsertQuotaSnapshotDetailedContext(r.Context(), cp.ID, q, storage.QuotaSourceCLI, member.ID, storage.QuotaSnapshotUpsertOptions{})
		if err == nil {
			quotasUpdated++
			if res.AutoResetTriggered && s.engine != nil {
				go s.engine.NotifyPoolOfficialReset(cp.ID, strings.TrimSpace(q.BucketID), res.PrevRemainingFraction*100.0, res.NewRemainingFraction*100.0, res.DetectedResetAt)
			}
		}
	}

	if added > 0 || quotasUpdated > 0 {
		s.triggerAsyncCheck(cp.ID)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                      true,
		"member_name":             member.Name,
		"usage_accepted":          len(req.Usage),
		"usage_added":             added,
		"official_quotas_updated": quotasUpdated,
	})
}
