package server

import (
	"net/http"
	"strings"
	"time"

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
	officialResetTimes := make(map[string]string)
	if snaps, err := s.store.ListQuotaSnapshotsContext(r.Context(), cp.ID); err == nil {
		for _, sn := range snaps {
			if rt := strings.TrimSpace(sn.ResetTime); rt != "" {
				officialResetTimes[sn.BucketID] = rt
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
		"official_reset_times":      officialResetTimes,
	})
}

type pendingOfficialResetNotice struct {
	bucketID         string
	kind             guard.PoolResetNoticeKind
	prevRemPct       float64
	newRemPct        float64
	detectedResetAt  string
	cascade5hSkipped bool
}

func fiveHBucketForWeekly(bucketID string) (string, bool) {
	switch strings.TrimSpace(bucketID) {
	case "gemini-weekly":
		return "gemini-5h", true
	case "3p-weekly":
		return "3p-5h", true
	default:
		return "", false
	}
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
	_ = s.store.RecordTokenHeartbeat(cp.ID, member.ID, tokenID, req.DeviceID, req.AgentVersion, req.AgentOS, req.MatchedAccountMask, matchStatus, req.FilteredCount, added > 0, now)

	quotasUpdated := 0
	fiveHQuotas := make([]scanner.OfficialQuotaRecord, 0, len(req.OfficialQuotas))
	weeklyQuotas := make([]scanner.OfficialQuotaRecord, 0, len(req.OfficialQuotas))
	for _, q := range req.OfficialQuotas {
		bid := strings.TrimSpace(q.BucketID)
		if !scanner.IsAllowedOfficialBucket(bid) {
			continue
		}
		if strings.HasSuffix(bid, "-5h") {
			fiveHQuotas = append(fiveHQuotas, q)
		} else {
			weeklyQuotas = append(weeklyQuotas, q)
		}
	}

	if s.engine != nil && (len(fiveHQuotas) > 0 || len(weeklyQuotas) > 0) {
		s.engine.SnapshotCalibratedCapsBeforeReset(cp.ID)
	}

	fiveHUpdated := make(map[string]bool, len(fiveHQuotas))
	fiveHRefilled := make(map[string]bool, len(fiveHQuotas))
	fiveHNotices := make([]pendingOfficialResetNotice, 0, len(fiveHQuotas))
	for _, q := range fiveHQuotas {
		bid := strings.TrimSpace(q.BucketID)
		res, err := s.store.UpsertQuotaSnapshotDetailedContext(r.Context(), cp.ID, q, storage.QuotaSourceCLI, member.ID, storage.QuotaSnapshotUpsertOptions{})
		if err != nil {
			continue
		}
		quotasUpdated++
		fiveHUpdated[bid] = true
		refilled := res.AutoResetTriggered ||
			res.NaturalRollover ||
			res.NewRemainingFraction+1e-9 >= storage.AutoResetMinRemainingFraction ||
			(res.HadPriorSnapshot && (res.NewRemainingFraction-res.PrevRemainingFraction)+1e-9 >= storage.AutoResetMinJumpFraction)
		if refilled {
			fiveHRefilled[bid] = true
		}
		// 5h 常规到点自然重置静默重算，不发 Bot 推送防刷屏；仅中途异常回升发通知。
		if res.AutoResetTriggered {
			fiveHNotices = append(fiveHNotices, pendingOfficialResetNotice{
				bucketID:        bid,
				kind:            guard.PoolResetNoticeOfficialRefill,
				prevRemPct:      res.PrevRemainingFraction * 100.0,
				newRemPct:       res.NewRemainingFraction * 100.0,
				detectedResetAt: res.DetectedResetAt,
			})
		}
	}

	weeklyNotices := make([]pendingOfficialResetNotice, 0, len(weeklyQuotas))
	suppressedFiveH := make(map[string]bool, len(weeklyQuotas))
	for _, q := range weeklyQuotas {
		bid := strings.TrimSpace(q.BucketID)
		fiveH, hasFiveHPair := fiveHBucketForWeekly(bid)
		opts := storage.QuotaSnapshotUpsertOptions{}
		if hasFiveHPair && fiveHUpdated[fiveH] {
			if fiveHRefilled[fiveH] {
				opts.Force5hCascade = true
			} else {
				opts.Skip5hCascade = true
			}
		}
		res, err := s.store.UpsertQuotaSnapshotDetailedContext(r.Context(), cp.ID, q, storage.QuotaSourceCLI, member.ID, opts)
		if err != nil {
			continue
		}
		quotasUpdated++
		if res.AutoResetTriggered {
			weeklyNotices = append(weeklyNotices, pendingOfficialResetNotice{
				bucketID:         bid,
				kind:             guard.PoolResetNoticeOfficialRefill,
				prevRemPct:       res.PrevRemainingFraction * 100.0,
				newRemPct:        res.NewRemainingFraction * 100.0,
				detectedResetAt:  res.DetectedResetAt,
				cascade5hSkipped: res.Cascade5hSkipped,
			})
			if hasFiveHPair && !res.Cascade5hSkipped {
				suppressedFiveH[fiveH] = true
			}
		} else if res.NaturalRollover {
			resetAt := strings.TrimSpace(res.DetectedResetAt)
			if resetAt == "" {
				if rtStr := strings.TrimSpace(q.ResetTime); rtStr != "" {
					if rt, pErr := time.Parse(time.RFC3339Nano, rtStr); pErr == nil {
						resetAt = rt.Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
					} else if rt, pErr := time.Parse(time.RFC3339, rtStr); pErr == nil {
						resetAt = rt.Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
					}
				}
			}
			if resetAt == "" {
				if obsStr := strings.TrimSpace(q.ObservedAt); obsStr != "" {
					resetAt = obsStr
				} else {
					resetAt = now.UTC().Format(time.RFC3339)
				}
			}
			weeklyNotices = append(weeklyNotices, pendingOfficialResetNotice{
				bucketID:        bid,
				kind:            guard.PoolResetNoticeNaturalRollover,
				prevRemPct:      res.PrevRemainingFraction * 100.0,
				newRemPct:       res.NewRemainingFraction * 100.0,
				detectedResetAt: resetAt,
			})
			if hasFiveHPair && fiveHRefilled[fiveH] {
				suppressedFiveH[fiveH] = true
			}
		}
	}

	if s.engine != nil {
		for _, n := range weeklyNotices {
			go s.engine.NotifyPoolReset(cp.ID, n.bucketID, n.kind, n.prevRemPct, n.newRemPct, n.detectedResetAt, n.cascade5hSkipped)
		}
		for _, n := range fiveHNotices {
			if suppressedFiveH[n.bucketID] {
				continue
			}
			go s.engine.NotifyPoolReset(cp.ID, n.bucketID, n.kind, n.prevRemPct, n.newRemPct, n.detectedResetAt, false)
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
