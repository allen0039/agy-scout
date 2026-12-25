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
