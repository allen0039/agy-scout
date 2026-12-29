package server

import (
	"math"
	"net/http"
	"strings"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/pricing"
)

type dashboardMemberDTO struct {
	guard.MemberEvaluation
	IsSelf  bool `json:"is_self"`
	TGBound bool `json:"tg_bound"`
}

type dashboardTeamStats struct {
	TotalSpentUSD   float64 `json:"total_spent_usd"`
	InputTokens     int64   `json:"input_tokens"`
	CacheReadTokens int64   `json:"cache_read_tokens"`
	OutputTokens    int64   `json:"output_tokens"`
	CacheHitRate    float64 `json:"cache_hit_rate"`
	EventCount      int     `json:"event_count"`
	OnlineMembers   int     `json:"online_members"`
	EnabledMembers  int     `json:"enabled_members"`
	TotalDevices    int     `json:"total_devices"`
	WarnRules       int     `json:"warn_rules"`
	CriticalRules   int     `json:"critical_rules"`
}

func round2Dash(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*100) / 100
}

func addInt64Clamped(a, b int64) int64 {
	if a < 0 {
		a = 0
	}
	if b < 0 {
		b = 0
	}
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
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

	singlePool := poolFilter == pricing.PoolGemini || poolFilter == pricing.PoolClaudeGPT
	poolTotalSpent := 0.0
	if singlePool {
		for _, me := range rep.Members {
			if poolFilter == pricing.PoolGemini {
				poolTotalSpent += me.GeminiSpent
			} else {
				poolTotalSpent += me.ClaudeSpent
			}
		}
	}

	quotaWK := windowKey
	if quotaWK == "today" {
		quotaWK = "7d"
	}

	var teamStats dashboardTeamStats
	membersDTO := make([]dashboardMemberDTO, 0, len(rep.Members))
	for _, me := range rep.Members {
		dtoEval := me
		activePoolWindowSpent := dtoEval.TotalSpent
		if singlePool {
			memberPoolSpent := me.ClaudeSpent
			if poolFilter == pricing.PoolGemini {
				memberPoolSpent = me.GeminiSpent
				dtoEval.ManualAdjustmentUSD = me.GeminiAdjustmentUSD
			} else {
				dtoEval.ManualAdjustmentUSD = me.ClaudeAdjustmentUSD
			}
			activePoolWindowSpent = memberPoolSpent
			if poolTotalSpent > 0 && memberPoolSpent > 0 {
				dtoEval.TeamSharePct = round2Dash((memberPoolSpent / poolTotalSpent) * 100.0)
			} else {
				dtoEval.TeamSharePct = 0
			}
			if pt, ok := me.PoolTelemetry[poolFilter]; ok {
				dtoEval.InputTokens = pt.InputTokens
				dtoEval.CacheReadTokens = pt.CacheReadTokens
				dtoEval.OutputTokens = pt.OutputTokens
				dtoEval.CacheHitRate = pt.CacheHitRate
				dtoEval.EventCount = pt.EventCount
			} else {
				dtoEval.InputTokens = 0
				dtoEval.CacheReadTokens = 0
				dtoEval.OutputTokens = 0
				dtoEval.CacheHitRate = 0
				dtoEval.EventCount = 0
			}
			filteredModels := make([]guard.ModelBreakdown, 0, len(me.TopModels))
			for _, md := range me.TopModels {
				if md.Pool != poolFilter {
					continue
				}
				mdCopy := md
				if memberPoolSpent > 0 && mdCopy.SpentUSD > 0 {
					mdCopy.SharePct = round2Dash((mdCopy.SpentUSD / memberPoolSpent) * 100.0)
				} else {
					mdCopy.SharePct = 0
				}
				filteredModels = append(filteredModels, mdCopy)
			}
			dtoEval.TopModels = filteredModels

			for _, q := range me.Quotas {
				if q.Pool == poolFilter && q.WindowKey == quotaWK {
					dtoEval.ShareBenchmarkPct = q.QuotaPct
					break
				}
			}
			teamStats.TotalSpentUSD += memberPoolSpent
		} else {
			teamStats.TotalSpentUSD += dtoEval.TotalSpent
		}

		teamStats.InputTokens = addInt64Clamped(teamStats.InputTokens, dtoEval.InputTokens)
		teamStats.CacheReadTokens = addInt64Clamped(teamStats.CacheReadTokens, dtoEval.CacheReadTokens)
		teamStats.OutputTokens = addInt64Clamped(teamStats.OutputTokens, dtoEval.OutputTokens)
		teamStats.EventCount += dtoEval.EventCount
		if dtoEval.Online {
			teamStats.OnlineMembers++
		}
		if dtoEval.Member.Enabled {
			teamStats.EnabledMembers++
			if dtoEval.Member.DeviceCount > 0 {
				teamStats.TotalDevices += dtoEval.Member.DeviceCount
			}
		}
		for _, rs := range dtoEval.RuleStatuses {
			if singlePool && rs.Pool != poolFilter && rs.Pool != pricing.PoolAll {
				continue
			}
			switch rs.Status {
			case "warn":
				teamStats.WarnRules++
			case "critical":
				teamStats.CriticalRules++
			}
		}

		if !me.Member.Enabled && activePoolWindowSpent <= 0 {
			continue
		}

		membersDTO = append(membersDTO, dashboardMemberDTO{
			MemberEvaluation: dtoEval,
			IsSelf:           selfID > 0 && me.Member.ID == selfID,
			TGBound:          strings.TrimSpace(me.Member.TGUserID) != "",
		})
	}

	teamStats.TotalSpentUSD = round2Dash(teamStats.TotalSpentUSD)
	if teamStats.CacheReadTokens > 0 {
		denom := float64(teamStats.InputTokens) + float64(teamStats.CacheReadTokens)
		if denom > 0 {
			teamStats.CacheHitRate = round2Dash((float64(teamStats.CacheReadTokens) / denom) * 100.0)
		}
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

	allocSummaries := make([]guard.QuotaAllocationSummary, 0, len(rep.AllocationSummaries))
	for _, item := range rep.AllocationSummaries {
		if item.WindowKey != quotaWK {
			continue
		}
		if singlePool && item.Pool != poolFilter {
			continue
		}
		allocSummaries = append(allocSummaries, item)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"role":                     auth.Role,
		"is_owner":                 auth.IsOwner,
		"window":                   windowKey,
		"pool_filter":              poolFilter,
		"evaluated_at":             rep.EvaluatedAt,
		"carpool":                  rep.Carpool,
		"plan_name":                rep.ResolvedPlanName,
		"plan_source":              rep.PlanSource,
		"pools":                    pools,
		"quota_allocation_summary": allocSummaries,
		"team_stats":               teamStats,
		"members":                  membersDTO,
		"unconfigured_models":      rep.UnconfiguredModels,
	})
}
