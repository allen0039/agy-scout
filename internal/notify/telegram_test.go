package notify

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/scanner"
	"github.com/allen0039/agy-scout/internal/storage"
	"github.com/allen0039/agy-scout/internal/version"
)

func TestSharedTokenPollerDeduplication(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": []any{}})
	}))
	defer ts.Close()

	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp1, _, _ := store.CreateCarpool("A车", 0)
	cp2, _, _ := store.CreateCarpool("B车", 0)
	shared := "111111:SHAREDTOKEN123456"
	_, _ = store.UpdateTelegramConfig(cp1.ID, storage.TelegramConfig{Enabled: true, BotToken: shared, AdminChatID: "100"})
	_, _ = store.UpdateTelegramConfig(cp2.ID, storage.TelegramConfig{Enabled: true, BotToken: shared, AdminChatID: "200"})

	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := New(store, eng, guard.DefaultLocation())
	n.SetAPIBase(ts.URL)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)
	time.Sleep(50 * time.Millisecond)

	if got := n.ActivePollerCount(); got != 1 {
		t.Fatalf("expected 1 deduplicated poller for shared token, got %d", got)
	}
}

func TestTelegramChatTypeIsolationMutePresetsAndContext(t *testing.T) {
	var mu sync.Mutex
	var sentTexts []string
	var cancelAfterFirstSend context.CancelFunc
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/sendMessage") {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			if s, ok := body["text"].(string); ok {
				sentTexts = append(sentTexts, s)
			}
			c := cancelAfterFirstSend
			cancelAfterFirstSend = nil
			mu.Unlock()
			if c != nil {
				c()
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": []any{}})
	}))
	defer ts.Close()

	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp1, _, _ := store.CreateCarpool("家庭车", 0)
	cp2, _, _ := store.CreateCarpool("秘密车", 0)
	_, _, _ = store.CreateMember(cp1.ID, "alice@gmail.com", "Alice", "", "42", storage.RoleAdmin, 1, -1, -1)
	_, _ = store.UpdateTelegramConfig(cp1.ID, storage.TelegramConfig{
		Enabled:            true,
		BotToken:           "222:TOKENXYZ",
		AdminChatID:        "42",
		GroupChatID:        "-10099",
		NotifyWarnTarget:   "admin",
		NotifyDigestTarget: "none",
	})
	_, _ = store.UpdateTelegramConfig(cp2.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    "222:TOKENXYZ",
		AdminChatID: "999",
		GroupChatID: "-20099",
	})

	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := New(store, eng, guard.DefaultLocation())
	n.SetAPIBase(ts.URL)
	eng.SetDispatcher(n)
	ctx := context.Background()

	// P0-2: Alice is bound to cp1, but asking from cp2's group MUST NOT leak cp1's data into cp2's group!
	if reply := n.HandleCommandText(ctx, "222:TOKENXYZ", "-20099", "supergroup", "42", "/status 家庭车"); !strings.Contains(reply, "无权访问") && !strings.Contains(reply, "未在你已授权的车队中找到") {
		t.Fatalf("expected denial when bound user queries cp1 from unrelated group, got: %s", reply)
	}
	// P0-2: Alice asking from an completely unbound group MUST be denied
	if reply := n.HandleCommandText(ctx, "222:TOKENXYZ", "-77777", "group", "42", "/status"); !strings.Contains(reply, "无权访问") {
		t.Fatalf("expected denial from unbound group even for bound member, got: %s", reply)
	}
	// P0-2: Private DM from Alice IS allowed and can write /official (supports both new `c` and legacy `3p`)
	if reply := n.HandleCommandText(ctx, "222:TOKENXYZ", "42", "private", "42", "/official c 5h 72"); !strings.Contains(reply, "72.0%") {
		t.Fatalf("expected private DM /official c to succeed, got: %s", reply)
	}
	if reply := n.HandleCommandText(ctx, "222:TOKENXYZ", "42", "private", "42", "/official 3p 5h 72"); !strings.Contains(reply, "72.0%") {
		t.Fatalf("expected private DM /official 3p to succeed, got: %s", reply)
	}
	// P1-14: /mute strictly enforces preset allowlist
	if reply := n.HandleCommandText(ctx, "222:TOKENXYZ", "-10099", "supergroup", "42", "/mute 45m"); !strings.Contains(reply, "30m / 2h / 24h / off") {
		t.Fatalf("expected non-preset /mute 45m to be rejected, got: %s", reply)
	}
	if reply := n.HandleCommandText(ctx, "222:TOKENXYZ", "-10099", "supergroup", "42", "/mute 2h"); !strings.Contains(reply, "静音") {
		t.Fatalf("expected /mute 2h to succeed, got: %s", reply)
	}

	// P1-11: canceled ctx aborts command write before mutating DB
	canceledCtx, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	if reply := n.HandleCommandText(canceledCtx, "222:TOKENXYZ", "42", "private", "42", "/mute off"); reply != "" {
		t.Fatalf("expected canceled command to abort cleanly, got: %s", reply)
	}

	// P1-11: multi-recipient digest respects mid-delivery cancellation
	_, _ = store.UpdateTelegramConfig(cp1.ID, storage.TelegramConfig{
		Enabled:            true,
		BotToken:           "222:TOKENXYZ",
		AdminChatID:        "42",
		GroupChatID:        "-10099",
		NotifyDigestTarget: "both",
	})
	dCtx, dCancel := context.WithCancel(context.Background())
	mu.Lock()
	sentTexts = nil
	cancelAfterFirstSend = dCancel
	mu.Unlock()
	_ = n.SendDigest(dCtx, cp1.ID, true)
	mu.Lock()
	gotCount := len(sentTexts)
	mu.Unlock()
	if gotCount != 1 {
		t.Fatalf("expected digest to stop after 1st send on cancel, got %d", gotCount)
	}

	// P2-5: redact bot token
	redacted := redactTokenError(errors.New("Post https://api.telegram.org/bot222:TOKENXYZ/sendMessage: dial error"), "222:TOKENXYZ")
	if strings.Contains(redacted.Error(), "TOKENXYZ") {
		t.Fatalf("expected token redacted, got: %s", redacted.Error())
	}
}

func TestTelegramHTMLFormattingFallbackAndEscaping(t *testing.T) {
	// 1. SendMessageContext sends parse_mode=HTML and retries plain text on HTTP 400 "can't parse entities"
	var mu sync.Mutex
	var calls []map[string]any
	attempt := 0
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		calls = append(calls, body)
		attempt++
		cur := attempt
		mu.Unlock()
		if cur == 1 {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"ok":false,"error_code":400,"description":"Bad Request: can't parse entities"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{}})
	}))
	defer ts.Close()

	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	loc := guard.DefaultLocation()
	eng := guard.New(store, loc, nil)
	n := New(store, eng, loc)
	n.SetAPIBase(ts.URL)

	ctx := context.Background()
	if err := n.SendMessageContext(ctx, "333:TOK", "42", "<b>Hello</b> &amp; <code>world</code>"); err != nil {
		t.Fatalf("expected fallback retry to succeed, got: %v", err)
	}
	mu.Lock()
	if len(calls) != 2 {
		mu.Unlock()
		t.Fatalf("expected 2 HTTP calls (HTML + plain fallback), got %d", len(calls))
	}
	if calls[0]["parse_mode"] != "HTML" {
		mu.Unlock()
		t.Fatalf("expected 1st call parse_mode=HTML, got %v", calls[0]["parse_mode"])
	}
	if _, hasPM := calls[1]["parse_mode"]; hasPM {
		mu.Unlock()
		t.Fatalf("expected 2nd call to omit parse_mode, got %v", calls[1]["parse_mode"])
	}
	if got, _ := calls[1]["text"].(string); strings.Contains(got, "<b>") || !strings.Contains(got, "Hello & world") {
		mu.Unlock()
		t.Fatalf("expected stripped plain text on fallback, got %q", got)
	}
	mu.Unlock()

	// 2. formatAlertHTML formats unknown_model with real guard wording into bulleted <code> lines without duplicate instructions
	alert := guard.PendingAlert{
		CarpoolID: 1,
		RuleKey:   "unknown_model:test",
		Severity:  "warn",
		Title:     "[车队<A>&B] 发现未定价模型",
		Message:   "请前往 Web 主控台「模型与定价」补录：gemini-flash-worker-agy, gemini-pro-orchestrator-neon, <script>bad</script>",
	}
	formatted := formatAlertHTML(alert, time.Date(2026, 12, 27, 15, 30, 0, 0, loc))
	if !strings.Contains(formatted, "🧩") || !strings.Contains(formatted, "<blockquote>") {
		t.Fatalf("expected unknown_model icon and blockquote, got:\n%s", formatted)
	}
	if !strings.Contains(formatted, "以下模型暂未配置单价：\n• <code>gemini-flash-worker-agy</code>\n• <code>gemini-pro-orchestrator-neon</code>\n• <code>&lt;script&gt;bad&lt;/script&gt;</code></blockquote>") {
		t.Fatalf("expected neutral header and bulleted code list without trailing blank line, got:\n%s", formatted)
	}
	if strings.Count(formatted, "模型与定价") != 1 {
		t.Fatalf("expected single instruction copy for 模型与定价, got count=%d:\n%s", strings.Count(formatted, "模型与定价"), formatted)
	}
	if !strings.Contains(formatted, "<code>车队&lt;A&gt;&amp;B</code>") {
		t.Fatalf("expected escaped carpool name in meta line, got:\n%s", formatted)
	}
	if strings.Contains(formatted, "<script>") {
		t.Fatalf("raw <script> leaked into HTML alert:\n%s", formatted)
	}

	// 3. FormatDigestTextContext + SendDigest (stores tag-free text in DB) + SendTestMessage + commands
	cp, _, _ := store.CreateCarpool("极光<队>&1", 0)
	_, _, _ = store.CreateMember(cp.ID, "alice@gmail.com", "Alice<X>&Y", "", "77", storage.RoleAdmin, 1, -1, -1)
	_, _ = store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:            true,
		BotToken:           "333:TOK",
		AdminChatID:        "77",
		NotifyDigestTarget: "admin",
	})
	_ = store.UpsertQuotaSnapshotContext(ctx, cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          "gemini-weekly",
		RemainingFraction: 0.72,
		ResetTime:         time.Now().UTC().Add(26 * time.Hour).Format(time.RFC3339),
		ObservedAt:        time.Now().UTC().Format(time.RFC3339Nano),
	}, storage.QuotaSourceCLI, 0)

	digestHTML, err := n.FormatDigestTextContext(ctx, cp.ID)
	if err != nil {
		t.Fatalf("FormatDigestTextContext: %v", err)
	}
	for _, want := range []string{"<b>AGY Scout · 每日简报</b>", "<code>极光&lt;队&gt;&amp;1</code>", "72.0%", "▰", "▱", "🥇", "<b>Alice&lt;X&gt;&amp;Y</b>", "后 (", "G <code>$", "C <code>$"} {
		if !strings.Contains(digestHTML, want) {
			t.Fatalf("expected digest HTML to contain %q, got:\n%s", want, digestHTML)
		}
	}
	if strings.Contains(digestHTML, "3P") {
		t.Fatalf("expected digest HTML not to contain 3P, got:\n%s", digestHTML)
	}

	// Reset HTTP server handler to always succeed for SendDigest and SendTestMessage
	tsOK := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		calls = append(calls, body)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{}})
	}))
	defer tsOK.Close()
	n.SetAPIBase(tsOK.URL)

	if err := n.SendDigest(ctx, cp.ID, true); err != nil {
		t.Fatalf("SendDigest manual: %v", err)
	}
	events, err := store.ListAlertEvents(cp.ID, 10)
	if err != nil || len(events) == 0 {
		t.Fatalf("expected alert_events record after SendDigest, err=%v len=%d", err, len(events))
	}
	if strings.Contains(events[0].Message, "<b>") || strings.Contains(events[0].Message, "<blockquote>") {
		t.Fatalf("expected tag-free plain text in alert_events, got:\n%s", events[0].Message)
	}

	mu.Lock()
	calls = nil
	mu.Unlock()
	if err := n.SendTestMessage(ctx, cp.ID); err != nil {
		t.Fatalf("SendTestMessage: %v", err)
	}
	mu.Lock()
	if len(calls) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 test send, got %d", len(calls))
	}
	testText, _ := calls[0]["text"].(string)
	mu.Unlock()
	if !strings.Contains(testText, "<b>") || !strings.Contains(testText, version.Version) || !strings.Contains(testText, "极光&lt;队&gt;&amp;1") {
		t.Fatalf("expected versioned escaped HTML in test message, got:\n%s", testText)
	}

	// Commands return well-formed escaped HTML
	helpReply := n.HandleCommandText(ctx, "333:TOK", "77", "private", "77", "/help")
	if !strings.Contains(helpReply, "<b>") || !strings.Contains(helpReply, "&lt;g|c&gt;") {
		t.Fatalf("unexpected /help HTML:\n%s", helpReply)
	}
	statusReply := n.HandleCommandText(ctx, "333:TOK", "77", "private", "77", "/status")
	if !strings.Contains(statusReply, "<blockquote>") || !strings.Contains(statusReply, "极光&lt;队&gt;&amp;1") || !strings.Contains(statusReply, "Alice&lt;X&gt;&amp;Y") {
		t.Fatalf("unexpected /status HTML:\n%s", statusReply)
	}
	meReply := n.HandleCommandText(ctx, "333:TOK", "77", "private", "77", "/me")
	if !strings.Contains(meReply, "<blockquote>") || !strings.Contains(meReply, "Alice&lt;X&gt;&amp;Y") {
		t.Fatalf("unexpected /me HTML:\n%s", meReply)
	}
	membersReply := n.HandleCommandText(ctx, "333:TOK", "77", "private", "77", "/members")
	if !strings.Contains(membersReply, "<blockquote>") || !strings.Contains(membersReply, "Alice&lt;X&gt;&amp;Y") {
		t.Fatalf("unexpected /members HTML:\n%s", membersReply)
	}

	// 4. Invalid carpool hint in authorization error must be HTML-escaped at output boundary
	badHintReply := n.HandleCommandText(ctx, "333:TOK", "77", "private", "77", "/status <script>x</script>")
	if !strings.Contains(badHintReply, "&lt;script&gt;x&lt;/script&gt;") || strings.Contains(badHintReply, "<script>") {
		t.Fatalf("expected escaped invalid carpool hint in error reply, got:\n%s", badHintReply)
	}

	// 5. Ambiguity reply across 2 authorized carpools escapes stored HTML-like carpool name
	cpLit, _, _ := store.CreateCarpool("<b>A&B</b>", 0)
	_, _, _ = store.CreateMember(cpLit.ID, "alice@gmail.com", "Alice", "", "77", storage.RoleAdmin, 1, -1, -1)
	_, _ = store.UpdateTelegramConfig(cpLit.ID, storage.TelegramConfig{
		Enabled:            true,
		BotToken:           "333:TOK",
		AdminChatID:        "77",
		NotifyDigestTarget: "admin",
	})
	ambigReply := n.HandleCommandText(ctx, "333:TOK", "77", "private", "77", "/status")
	if !strings.Contains(ambigReply, "&lt;b&gt;A&amp;B&lt;/b&gt;") || strings.Contains(ambigReply, "<b>") {
		t.Fatalf("expected escaped carpool name in ambiguity reply, got:\n%s", ambigReply)
	}

	// 6. SendDigest with literal HTML-like carpool name escapes HTML output and sanitizes DB alert_events
	cpTag, _, _ := store.CreateCarpool("<b>literal</b> & Co", 0)
	_, _ = store.UpdateTelegramConfig(cpTag.ID, storage.TelegramConfig{
		Enabled:            true,
		BotToken:           "444:TAGTOK",
		AdminChatID:        "88",
		NotifyDigestTarget: "admin",
	})
	tagDigest, err := n.FormatDigestTextContext(ctx, cpTag.ID)
	if err != nil {
		t.Fatalf("FormatDigestTextContext tag carpool: %v", err)
	}
	if !strings.Contains(tagDigest, "&lt;b&gt;literal&lt;/b&gt; &amp; Co") {
		t.Fatalf("expected escaped literal HTML carpool name in digest HTML, got:\n%s", tagDigest)
	}
	if err := n.SendDigest(ctx, cpTag.ID, true); err != nil {
		t.Fatalf("SendDigest tag carpool: %v", err)
	}
	tagEvents, err := store.ListAlertEvents(cpTag.ID, 5)
	if err != nil || len(tagEvents) == 0 {
		t.Fatalf("expected alert_events record for tag carpool, err=%v len=%d", err, len(tagEvents))
	}
	for _, forbidden := range []string{"<b>", "</b>", "<blockquote>", "<code>"} {
		if strings.Contains(tagEvents[0].Message, forbidden) {
			t.Fatalf("expected sanitized DB message without %q, got:\n%s", forbidden, tagEvents[0].Message)
		}
	}
	if !strings.Contains(tagEvents[0].Message, "literal & Co") {
		t.Fatalf("expected preserved plain text literal & Co in DB message, got:\n%s", tagEvents[0].Message)
	}

	// 7. Plan name is HTML-escaped in digest and /status
	cpPlan, _, _ := store.CreateCarpool("PlanPool", 0)
	_, _ = store.UpdateCarpoolSettingsWithPlan(cpPlan.ID, "PlanPool", "Ultra <20x> & Family", 0, "", true)
	_, _ = store.UpdateTelegramConfig(cpPlan.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    "555:PLANTOK",
		AdminChatID: "99",
	})
	planDigest, err := n.FormatDigestTextContext(ctx, cpPlan.ID)
	if err != nil {
		t.Fatalf("FormatDigestTextContext plan: %v", err)
	}
	if !strings.Contains(planDigest, "✦ <i>Ultra &lt;20x&gt; &amp; Family</i>") {
		t.Fatalf("expected escaped plan_name in digest, got:\n%s", planDigest)
	}
	statusReply = n.HandleCommandText(ctx, "555:PLANTOK", "99", "private", "99", "/status")
	if !strings.Contains(statusReply, "✦ <i>Ultra &lt;20x&gt; &amp; Family</i>") {
		t.Fatalf("expected escaped plan_name in /status reply, got:\n%s", statusReply)
	}
}
