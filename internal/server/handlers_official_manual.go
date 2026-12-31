package server

import (
	"net/http"
	"strings"
	"time"

	"github.com/allen0039/agy-scout/internal/scanner"
	"github.com/allen0039/agy-scout/internal/storage"
)

func (s *Server) handleManualOfficialQuota(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
	var req struct {
		BucketID          string                        `json:"bucket_id"`
		RemainingPct      *float64                      `json:"remaining_pct"`
		RemainingFraction *float64                      `json:"remaining_fraction"`
		ResetTime         string                        `json:"reset_time"`
		ResetCycle        bool                          `json:"reset_cycle"`
		Buckets           []scanner.OfficialQuotaRecord `json:"buckets"`
	}
	if status, msg := decodeJSONWithLimit(w, r, maxJSONBodyBytes, &req); status != 0 {
		writeError(w, status, msg)
		return
	}
	if req.ResetCycle && !auth.IsOwner {
		writeError(w, http.StatusForbidden, "仅站长可重置本周期个人统计")
		return
	}

	var reporterID int64
	if auth.Member != nil {
		reporterID = auth.Member.ID
	}
	nowStr := s.nowFunc().UTC().Format(time.RFC3339)

	records := make([]scanner.OfficialQuotaRecord, 0, len(req.Buckets)+1)
	if len(req.Buckets) > 0 {
		for _, b := range req.Buckets {
			if strings.TrimSpace(b.ObservedAt) == "" {
				b.ObservedAt = nowStr
			}
			records = append(records, b)
		}
	} else if strings.TrimSpace(req.BucketID) != "" {
		rf := -1.0
		if req.RemainingFraction != nil {
			rf = *req.RemainingFraction
		} else if req.RemainingPct != nil {
			rf = *req.RemainingPct / 100.0
		}
		if rf < 0 || rf > 1 {
			writeError(w, http.StatusBadRequest, "剩余比例需在 0%–100%（或 0–1）之间")
			return
		}
		records = append(records, scanner.OfficialQuotaRecord{
			BucketID:          strings.TrimSpace(req.BucketID),
			RemainingFraction: rf,
			ResetTime:         strings.TrimSpace(req.ResetTime),
			ObservedAt:        nowStr,
		})
	} else {
		writeError(w, http.StatusBadRequest, "请提供 bucket_id 与 remaining_pct 或 buckets 数组")
		return
	}

	if req.ResetCycle && auth.IsOwner && s.engine != nil {
		s.engine.SnapshotCalibratedCapsBeforeReset(auth.CarpoolID)
	}
	type manualResetNotice struct {
		bucketID string
		resetAt  string
	}
	manualResets := make([]manualResetNotice, 0, len(records))
	suppressedFiveH := make(map[string]bool)
	updated := 0
	for _, rec := range records {
		bid := strings.TrimSpace(rec.BucketID)
		if !scanner.IsAllowedOfficialBucket(bid) {
			continue
		}
		res, err := s.store.UpsertQuotaSnapshotDetailedContext(r.Context(), auth.CarpoolID, rec, storage.QuotaSourceManual, reporterID, storage.QuotaSnapshotUpsertOptions{
			ForceResetAnchor: req.ResetCycle && auth.IsOwner,
		})
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		updated++
		if req.ResetCycle && auth.IsOwner {
			manualResets = append(manualResets, manualResetNotice{
				bucketID: bid,
				resetAt:  res.DetectedResetAt,
			})
			if fiveH, hasPair := fiveHBucketForWeekly(bid); hasPair {
				suppressedFiveH[fiveH] = true
			}
		}
	}
	if updated == 0 {
		writeError(w, http.StatusBadRequest, "未包含有效的官方配额桶（支持 gemini-5h/gemini-weekly/3p-5h/3p-weekly）")
		return
	}
	if s.engine != nil && len(manualResets) > 0 {
		for _, n := range manualResets {
			if suppressedFiveH[n.bucketID] {
				continue
			}
			go s.engine.NotifyPoolManualReset(auth.CarpoolID, n.bucketID, n.resetAt)
		}
	}

	s.triggerAsyncCheck(auth.CarpoolID)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"updated": updated,
	})
}
