package pricing

import (
	"math"
	"testing"
)

func TestCatalogExactOverridesPrefixAndDisabledIgnored(t *testing.T) {
	cat := NewCatalog([]ModelPrice{
		{
			ModelPattern:   "claude-sonnet",
			MatchType:      MatchTypePrefix,
			Pool:           PoolClaudeGPT,
			InputPrice:     2,
			CacheReadPrice: 0.1,
			OutputPrice:    10,
			Enabled:        true,
		},
		{
			ModelPattern:   "claude-sonnet-5-5-special",
			MatchType:      MatchTypeExact,
			Pool:           PoolClaudeGPT,
			InputPrice:     9,
			CacheReadPrice: 0.9,
			OutputPrice:    30,
			Enabled:        true,
		},
		{
			ModelPattern:   "claude-sonnet-5-5",
			MatchType:      MatchTypePrefix,
			Pool:           PoolClaudeGPT,
			InputPrice:     5,
			CacheReadPrice: 0.5,
			OutputPrice:    20,
			Enabled:        false, // disabled must be ignored
		},
	})

	exact := cat.Resolve("claude-sonnet-5-5-special")
	if exact.MatchType != MatchTypeExact || exact.InputPrice != 9 || exact.Unconfigured {
		t.Fatalf("expected exact match price 9, got %+v", exact)
	}

	// Prefix longer disabled rule ignored, falls back to enabled prefix "claude-sonnet".
	pref := cat.Resolve("claude-sonnet-5-5-high")
	if pref.MatchType != MatchTypePrefix || pref.ModelPattern != "claude-sonnet" || pref.InputPrice != 2 {
		t.Fatalf("expected enabled prefix claude-sonnet, got %+v", pref)
	}

	// Unknown model returns Unconfigured=true.
	unk := cat.Resolve("mystery-llm-v9")
	if !unk.Unconfigured {
		t.Fatalf("expected Unconfigured=true for unknown model, got %+v", unk)
	}
}

func TestCalculateCostUSD(t *testing.T) {
	p := ResolvedPrice{InputPrice: 4.0, CacheReadPrice: 0.2, OutputPrice: 20.0}
	got := CalculateCostUSD(500_000, 1_000_000, 250_000, p)
	want := 2.0 + 0.2 + 5.0
	if math.Abs(got-want) > 1e-9 {
		t.Fatalf("got %f, want %f", got, want)
	}
	if z := CalculateCostUSD(-10, -20, -30, p); z != 0 {
		t.Fatalf("expected 0 for negative tokens, got %f", z)
	}
}

func TestDefaultPricesEnabled(t *testing.T) {
	defaults := DefaultPrices()
	if len(defaults) == 0 {
		t.Fatal("expected non-empty DefaultPrices")
	}
	for _, p := range defaults {
		if !p.Enabled {
			t.Errorf("default price %s should be enabled", p.ModelPattern)
		}
		if p.MatchType != MatchTypePrefix && p.MatchType != MatchTypeExact {
			t.Errorf("invalid match_type %q for %s", p.MatchType, p.ModelPattern)
		}
	}
}

func TestDefaultPricesOrchestratorModels(t *testing.T) {
	cat := NewCatalog(DefaultPrices())

	cases := []struct {
		model       string
		wantPattern string
		wantIn      float64
		wantCache   float64
		wantOut     float64
	}{
		{"gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-neon", 3.00, 0.15, 15.00},
		{"gemini-pro-orchestrator-neon-high", "gemini-pro-orchestrator-neon", 3.00, 0.15, 15.00},
		{"gemini-pro-orchestrator", "gemini-pro-orchestrator", 12.00, 0.60, 60.00},
		{"gemini-pro-orchestrator-high", "gemini-pro-orchestrator", 12.00, 0.60, 60.00},
		{"gemini-flash-worker-agy", "gemini-flash-worker-agy", 1.50, 0.075, 7.50},
		{"gemini-flash-worker-agy-high", "gemini-flash-worker-agy", 1.50, 0.075, 7.50},
	}
	for _, tc := range cases {
		rp := cat.Resolve(tc.model)
		if rp.Unconfigured {
			t.Fatalf("model %s should be configured, got %+v", tc.model, rp)
		}
		if rp.ModelPattern != tc.wantPattern || rp.MatchType != MatchTypePrefix || rp.Pool != PoolGemini {
			t.Fatalf("model %s resolved metadata mismatch: got %+v want pattern=%s prefix gemini", tc.model, rp, tc.wantPattern)
		}
		if rp.InputPrice != tc.wantIn || rp.CacheReadPrice != tc.wantCache || rp.OutputPrice != tc.wantOut {
			t.Fatalf("model %s resolved price mismatch: got %+v want %.3f/%.3f/%.3f", tc.model, rp, tc.wantIn, tc.wantCache, tc.wantOut)
		}
	}

	costCases := []struct {
		model string
		want  float64
	}{
		{"gemini-pro-orchestrator-neon", 10.8},
		{"gemini-pro-orchestrator", 43.2},
		{"gemini-flash-worker-agy", 5.4},
	}
	for _, tc := range costCases {
		got := CalculateCostUSD(1_000_000, 2_000_000, 500_000, cat.Resolve(tc.model))
		if math.Abs(got-tc.want) > 1e-9 {
			t.Fatalf("model %s cost got %v, want %v", tc.model, got, tc.want)
		}
	}
}
