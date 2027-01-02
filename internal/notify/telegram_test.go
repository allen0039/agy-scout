package notify

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strconv"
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
	for _, want := range []string{"<b>AGY Scout · 每日简报</b>", "<b>极光&lt;队&gt;&amp;1</b>", "72.0%", "▰", "▱", "🥇", "<b>Alice&lt;X&gt;&amp;Y</b>", "后 (", "G $", "C $"} {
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

func TestMemberPersonalBindingNotifyCallbacksDigestAndGetMe(t *testing.T) {
	var mu sync.Mutex
	getMeCalls := 0
	var editedTexts []string
	var sentMsgs []struct {
		chatID string
		text   string
	}
	var answered []string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			mu.Lock()
			getMeCalls++
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{"username": "agy_test_bot"}})
		case strings.HasSuffix(r.URL.Path, "/sendMessage"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			cid, _ := body["chat_id"].(string)
			txt, _ := body["text"].(string)
			sentMsgs = append(sentMsgs, struct {
				chatID string
				text   string
			}{chatID: cid, text: txt})
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case strings.HasSuffix(r.URL.Path, "/editMessageText"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			txt, _ := body["text"].(string)
			editedTexts = append(editedTexts, txt)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case strings.HasSuffix(r.URL.Path, "/answerCallbackQuery"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			txt, _ := body["text"].(string)
			answered = append(answered, txt)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		}
	}))
	defer ts.Close()

	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, code, _ := store.CreateCarpool("个人推送车队", 5)
	botTok := "777:PERSONALTOK"
	otherTok := "888:OTHERTOK"
	_, _ = store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:       true,
		BotToken:      botTok,
		DigestEnabled: false, // Team digest disabled; personal digest must still work!
		DigestHour:    22,
	})
	m1, _, _ := store.CreateMember(cp.ID, "alice@example.com", "AliceSecret", "", "", storage.RoleMember, 1, -1, -1)
	m2, _, _ := store.CreateMember(cp.ID, "bob@example.com", "BobPrivate", "", "", storage.RoleMember, 1, -1, -1)

	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := New(store, eng, guard.DefaultLocation())
	n.SetAPIBase(ts.URL)
	ctx := context.Background()

	// 1. GetBotUsername caching
	u1, err := n.GetBotUsername(ctx, cp.ID)
	if err != nil || u1 != "agy_test_bot" {
		t.Fatalf("GetBotUsername 1: got=%q err=%v", u1, err)
	}
	u2, err := n.GetBotUsername(ctx, cp.ID)
	if err != nil || u2 != "agy_test_bot" {
		t.Fatalf("GetBotUsername 2: got=%q err=%v", u2, err)
	}
	mu.Lock()
	calls := getMeCalls
	mu.Unlock()
	if calls != 1 {
		t.Fatalf("expected 1 cached getMe call, got %d", calls)
	}

	// 2. Group chat rejects /bind /unbind /notify
	if rep := n.HandleCommandText(ctx, botTok, "-1001", "group", "501", "/bind "+code+" alice@example.com"); !strings.Contains(rep, "私聊") {
		t.Fatalf("expected group /bind rejection, got %q", rep)
	}

	// 3. Deep-link /start bind_<token>, enroll_token mistake guidance & cross-bot rejection
	bindTok, _, err := store.CreateTGBindTokenContext(ctx, cp.ID, m1.ID, storage.DefaultTGBindTTL)
	if err != nil {
		t.Fatalf("CreateTGBindTokenContext: %v", err)
	}
	if rep := n.HandleCommandText(ctx, botTok, "501", "private", "501", "/bind agys_enr_0123456789abcdef"); !strings.Contains(rep, "绑定失败") || !strings.Contains(rep, "设备授权码") || !strings.Contains(rep, "TGB_") {
		t.Fatalf("expected enroll_token mistake guidance, got %q", rep)
	}
	if rep := n.HandleCommandText(ctx, botTok, "501", "private", "501", "/bind Agys_enr_0123456789abcdef"); !strings.Contains(rep, "设备授权码") || !strings.Contains(rep, "TGB_") {
		t.Fatalf("expected case-insensitive enroll_token mistake guidance, got %q", rep)
	}
	if rep := n.HandleCommandText(ctx, otherTok, "501", "private", "501", "/start bind_"+bindTok); !strings.Contains(rep, "失败") {
		t.Fatalf("expected cross-bot bind rejection, got %q", rep)
	}
	if rep := n.HandleCommandText(ctx, botTok, "501", "private", "501", "/start bind_"+bindTok); !strings.Contains(rep, "绑定成功") {
		t.Fatalf("expected deep-link bind success, got %q", rep)
	}
	if rep := n.HandleCommandText(ctx, botTok, "502", "private", "502", "/bind "+bindTok); !strings.Contains(rep, "失败") {
		t.Fatalf("expected reused token rejection, got %q", rep)
	}

	// 4. Code bind first-claim + anti-hijacking
	if rep := n.HandleCommandText(ctx, botTok, "601", "private", "601", "/bind "+code+" bob@example.com"); !strings.Contains(rep, "绑定成功") {
		t.Fatalf("expected code bind success for m2, got %q", rep)
	}
	if rep := n.HandleCommandText(ctx, botTok, "999", "private", "999", "/bind "+code+" bob@example.com"); !strings.Contains(rep, "失败") {
		t.Fatalf("expected hijack rejection for m2, got %q", rep)
	}

	// 5. Inline callback toggle + spoofing rejection
	cbSpoof := &tgCallbackQuery{ID: "cb1", Data: "cb_n:" + "1" + ":alerts", Message: &tgMessage{MessageID: 10}}
	cbSpoof.From.ID = 999
	cbSpoof.Message.Chat.ID = 501
	cbSpoof.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbSpoof)
	m1Check, _ := store.GetMemberByIDInCarpoolContext(ctx, cp.ID, m1.ID)
	if !m1Check.TGNotifyAlerts {
		t.Fatalf("spoofed callback must not toggle alerts")
	}

	cbValid := &tgCallbackQuery{ID: "cb2", Data: "cb_n:" + "1" + ":alerts", Message: &tgMessage{MessageID: 11}}
	cbValid.From.ID = 501
	cbValid.Message.Chat.ID = 501
	cbValid.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbValid)
	m1After, _ := store.GetMemberByIDInCarpoolContext(ctx, cp.ID, m1.ID)
	if m1After.TGNotifyAlerts {
		t.Fatalf("valid callback should toggle alerts off")
	}
	mu.Lock()
	editCnt := len(editedTexts)
	ansCnt := len(answered)
	mu.Unlock()
	if editCnt != 1 || ansCnt != 2 {
		t.Fatalf("expected 1 editMessageText and 2 answerCallbackQuery calls, got edit=%d ans=%d", editCnt, ansCnt)
	}

	// 6. Personal digest privacy (ZERO leak of BobPrivate or bob@example.com to Alice)
	nowUTC := time.Now().UTC()
	_, _ = store.InsertUsageEvents(cp.ID, m1.ID, []scanner.UsageRecord{
		{SessionHash: "s1", StepIndex: 1, CreatedAt: nowUTC.Add(-time.Minute).Format(time.RFC3339), Model: "gemini-2.5-pro", OutputTokens: 1000},
	}, nowUTC)
	_, _ = store.InsertUsageEvents(cp.ID, m2.ID, []scanner.UsageRecord{
		{SessionHash: "s2", StepIndex: 1, CreatedAt: nowUTC.Add(-time.Minute).Format(time.RFC3339), Model: "claude-opus-5-5", OutputTokens: 2000},
	}, nowUTC)
	n.SendPersonalDigests(ctx, cp.ID, nowUTC)

	mu.Lock()
	var aliceDigest string
	for _, sm := range sentMsgs {
		if sm.chatID == "501" {
			aliceDigest = sm.text
		}
	}
	mu.Unlock()
	if aliceDigest == "" || !strings.Contains(aliceDigest, "AliceSecret") {
		t.Fatalf("expected personal digest for Alice, got %q", aliceDigest)
	}
	if strings.Contains(aliceDigest, "BobPrivate") || strings.Contains(aliceDigest, "bob@example.com") {
		t.Fatalf("personal digest leaked other member info:\n%s", aliceDigest)
	}

	// 7. SendPersonalAlert
	sent, skipped, err := n.SendPersonalAlert(*m1After, guard.PendingAlert{
		CarpoolID: cp.ID,
		MemberID:  m1.ID,
		RuleKey:   "member_window_quota:1:gemini:7d:warn",
		Severity:  "warn",
		Title:     "[个人推送车队] 配额接近预警",
		Message:   "已用 82%",
	})
	if err != nil || skipped || !sent {
		t.Fatalf("SendPersonalAlert failed: sent=%v skipped=%v err=%v", sent, skipped, err)
	}

	// 8. /unbind
	if rep := n.HandleCommandText(ctx, botTok, "501", "private", "501", "/unbind"); !strings.Contains(rep, "已解除") {
		t.Fatalf("expected unbind confirmation, got %q", rep)
	}
	m1Unbound, _ := store.GetMemberByIDInCarpoolContext(ctx, cp.ID, m1.ID)
	if m1Unbound.TGUserID != "" {
		t.Fatalf("expected m1 tg_user_id cleared, got %q", m1Unbound.TGUserID)
	}
}

func TestTelegramRedesignedACTemplates(t *testing.T) {
	assertBalanced := func(t *testing.T, label, s string) {
		t.Helper()
		var stack []string
		blockquoteDepth := 0
		for i := 0; i < len(s); i++ {
			if s[i] != '<' {
				continue
			}
			rel := strings.IndexByte(s[i:], '>')
			if rel < 0 {
				t.Fatalf("%s: unterminated tag starting at byte %d:\n%s", label, i, s)
			}
			tag := s[i : i+rel+1]
			i += rel
			switch tag {
			case "<b>", "<i>", "<code>", "<blockquote>", "<blockquote expandable>":
				if strings.HasPrefix(tag, "<blockquote") {
					blockquoteDepth++
					if blockquoteDepth > 1 {
						t.Fatalf("%s: nested %s is not allowed in Telegram HTML:\n%s", label, tag, s)
					}
				}
				stack = append(stack, tag)
			case "</b>", "</i>", "</code>", "</blockquote>":
				if len(stack) == 0 {
					t.Fatalf("%s: closing tag %s with empty stack:\n%s", label, tag, s)
				}
				top := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				switch tag {
				case "</b>":
					if top != "<b>" {
						t.Fatalf("%s: </b> closes %s:\n%s", label, top, s)
					}
				case "</i>":
					if top != "<i>" {
						t.Fatalf("%s: </i> closes %s:\n%s", label, top, s)
					}
				case "</code>":
					if top != "<code>" {
						t.Fatalf("%s: </code> closes %s:\n%s", label, top, s)
					}
				case "</blockquote>":
					if top != "<blockquote>" && top != "<blockquote expandable>" {
						t.Fatalf("%s: </blockquote> closes %s:\n%s", label, top, s)
					}
					blockquoteDepth--
				}
			default:
				t.Fatalf("%s: unexpected raw tag %q (dynamic text must be escaped):\n%s", label, tag, s)
			}
		}
		if len(stack) != 0 {
			t.Fatalf("%s: unclosed tags %v:\n%s", label, stack, s)
		}
		if blockquoteDepth != 0 {
			t.Fatalf("%s: unbalanced blockquote depth %d:\n%s", label, blockquoteDepth, s)
		}
	}

	// blockAfter 严格锚定标题所在行：标题行结束后换行必须紧接 openTag，
	// 不允许跨过空行/其他章节去抓后面的 blockquote。
	blockAfter := func(t *testing.T, s, heading, openTag string) (string, bool) {
		t.Helper()
		hi := strings.Index(s, heading)
		if hi < 0 {
			return "", false
		}
		rel := strings.IndexByte(s[hi:], '\n')
		if rel < 0 {
			return "", false
		}
		after := s[hi+rel+1:]
		if !strings.HasPrefix(after, openTag) {
			return "", false
		}
		ci := strings.Index(after, "</blockquote>")
		if ci < 0 {
			return "", false
		}
		return after[:ci+len("</blockquote>")], true
	}

	// tgFormatUSD
	for _, tc := range []struct {
		in   float64
		want string
	}{
		{0, "$0.00"},
		{12.345, "$12.35"},
		{999.999, "$1,000"},
		{2400, "$2,400"},
		{2400.5, "$2,400.50"},
		{1234567.89, "$1,234,567.89"},
		{-5, "$0.00"},
		{math.NaN(), "$0.00"},
		{math.Inf(1), "$0.00"},
		{math.Inf(-1), "$0.00"},
	} {
		if got := tgFormatUSD(tc.in); got != tc.want {
			t.Fatalf("tgFormatUSD(%v) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// tgWindowTag
	for _, tc := range []struct{ in, want string }{
		{"today", "<code>今日</code>"},
		{"5h", "<code>5h\u00a0\u00a0</code>"},
		{"7d", "<code>7d\u00a0\u00a0</code>"},
		{"30d", "<code>30d\u00a0</code>"},
		{"<custom>&", "<code>&lt;custom&gt;&amp;</code>"},
	} {
		if got := tgWindowTag(tc.in); got != tc.want {
			t.Fatalf("tgWindowTag(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// tgSortQuotas sorts by window order without mutating the input.
	in := []guard.MemberQuotaSummary{
		{WindowKey: "30d"}, {WindowKey: "today"}, {WindowKey: "7d"}, {WindowKey: "5h"},
	}
	before := append([]guard.MemberQuotaSummary(nil), in...)
	sorted := tgSortQuotas(in)
	wantOrder := []string{"today", "5h", "7d", "30d"}
	for i, want := range wantOrder {
		if sorted[i].WindowKey != want {
			t.Fatalf("tgSortQuotas order[%d] = %q, want %q", i, sorted[i].WindowKey, want)
		}
	}
	for i := range in {
		if in[i].WindowKey != before[i].WindowKey {
			t.Fatalf("tgSortQuotas mutated input at %d: %q -> %q", i, before[i].WindowKey, in[i].WindowKey)
		}
	}

	// tgRuleStatusMeta never emits 🔵 or [ok].
	for _, tc := range []struct{ in, emoji, label string }{
		{"ok", "🟢", "正常"},
		{" OK ", "🟢", "正常"},
		{"warn", "🟡", "预警"},
		{"critical", "🔴", "触限"},
	} {
		emoji, label := tgRuleStatusMeta(tc.in)
		if emoji != tc.emoji || label != tc.label {
			t.Fatalf("tgRuleStatusMeta(%q) = (%q,%q), want (%q,%q)", tc.in, emoji, label, tc.emoji, tc.label)
		}
		if emoji == "🔵" || strings.Contains(label, "[ok]") {
			t.Fatalf("tgRuleStatusMeta(%q) leaked legacy ok rendering", tc.in)
		}
	}

	loc := guard.DefaultLocation()
	n := New(nil, nil, loc)
	nowUTC := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	poolSummaries := func(gemRemain, claRemain float64, todayGem float64) map[string]map[string]guard.PoolSummary {
		return map[string]map[string]guard.PoolSummary{
			"gemini": {
				"7d":    {Pool: "gemini", WindowKey: "7d", RemainingPct: gemRemain, EffectiveCapUSD: 10, SpentUSD: 10 - gemRemain/10, ResetTime: nowUTC.Add(5 * time.Hour).Format(time.RFC3339)},
				"today": {Pool: "gemini", WindowKey: "today", SpentUSD: todayGem},
			},
			"claude_gpt": {
				"7d": {Pool: "claude_gpt", WindowKey: "7d", RemainingPct: claRemain, EffectiveCapUSD: 10, SpentUSD: 10 - claRemain/10},
			},
		}
	}

	baseRep := func() *guard.EvaluationReport {
		return &guard.EvaluationReport{
			Carpool:          storage.Carpool{ID: 1, Name: "星舰<队>"},
			ResolvedPlanName: "Ultra <20x>",
			Pools: []guard.PoolSummary{
				{Pool: "gemini", WindowKey: "7d", RemainingPct: 72, EffectiveCapUSD: 10, SpentUSD: 2.8},
				{Pool: "claude_gpt", WindowKey: "7d", RemainingPct: 55, EffectiveCapUSD: 10, SpentUSD: 4.5},
				{Pool: "gemini", WindowKey: "today", SpentUSD: 1.25},
			},
			AllPoolSummaries: poolSummaries(72, 55, 1.25),
		}
	}

	// Active Gemini + idle Claude + ok rules + one promotional alert rule.
	rep := baseRep()
	rep.Members = []guard.MemberEvaluation{{
		Member:      storage.Member{ID: 7, Name: "Alice<X>"},
		GeminiSpent: 1.25,
		ClaudeSpent: 0,
		TotalSpent:  1.25,
		TopModels:   []guard.ModelBreakdown{{Model: "gemini-2.5<pro>", SpentUSD: 1.25, SharePct: 100}},
		Quotas: []guard.MemberQuotaSummary{
			{Pool: "gemini", WindowKey: "7d", CapUSD: 10, SpentUSD: 1.25, UsedPct: 12.5, Status: "ok"},
			{Pool: "claude_gpt", WindowKey: "7d", CapUSD: 10, SpentUSD: 0, UsedPct: 0, Status: "ok"},
		},
		RuleStatuses: []guard.RuleStatus{
			{Name: "每周<限>额", Status: "ok", UsedPct: 12.5},
			{Name: "紧急规则", Status: "critical", UsedPct: 100},
		},
	}}
	member := storage.Member{ID: 7, Name: "Alice<X>"}
	out := n.FormatPersonalDigestText(rep, member, nowUTC)
	assertBalanced(t, "personal digest", out)

	if !strings.Contains(out, "📊 <b>我的额度</b>") {
		t.Fatalf("expected active quota block, got:\n%s", out)
	}
	if !strings.Contains(out, "<blockquote expandable>") {
		t.Fatalf("expected idle Claude + ok rules inside expandable block, got:\n%s", out)
	}
	if !strings.Contains(out, "Claude &amp; GPT 池：全窗口空闲") {
		t.Fatalf("expected idle Claude preview line, got:\n%s", out)
	}
	if !strings.Contains(out, "🟢 每周&lt;限&gt;额") {
		t.Fatalf("expected escaped ok rule with green status in fold, got:\n%s", out)
	}
	if strings.Contains(out, "[ok]") {
		t.Fatalf("personal digest must not contain [ok]:\n%s", out)
	}
	if strings.Contains(out, "<code>▰") || strings.Contains(out, "<code>▱") {
		t.Fatalf("progress bars must not be wrapped in <code>:\n%s", out)
	}
	if !strings.Contains(out, "<code>gemini-2.5&lt;pro&gt;</code> (100%)") {
		t.Fatalf("expected escaped TopModels inline, got:\n%s", out)
	}
	alertIdx := strings.Index(out, "🛡️ <b>风控预警</b>")
	foldIdx := strings.Index(out, "<blockquote expandable>")
	if alertIdx < 0 || foldIdx < 0 || alertIdx > foldIdx {
		t.Fatalf("expected warning rule promoted outside fold, alertIdx=%d foldIdx=%d:\n%s", alertIdx, foldIdx, out)
	}
	if !strings.Contains(out, "🔴 紧急规则 · <b>100.0%</b>（触限）") {
		t.Fatalf("expected warning rule line, got:\n%s", out)
	}
	if !strings.Contains(out, "星舰&lt;队&gt;") {
		t.Fatalf("expected escaped carpool name, got:\n%s", out)
	}
	// Privacy: inferred ResolvedPlanName must never reach the personal digest.
	if strings.Contains(out, "Ultra") || strings.Contains(out, "✦") {
		t.Fatalf("personal digest leaked ResolvedPlanName: %s", out)
	}

	// Section membership: promoted alert outside the fold, idle/ok details only inside it.
	alertBlock, ok := blockAfter(t, out, "🛡️ <b>风控预警</b>", "<blockquote>")
	if !ok {
		t.Fatalf("missing 风控预警 block:\n%s", out)
	}
	if !strings.Contains(alertBlock, "紧急规则") {
		t.Fatalf("promoted rule missing from 风控预警 block:\n%s", alertBlock)
	}
	foldBlock, ok := blockAfter(t, out, "📎 <b>次要明细与风控</b>", "<blockquote expandable>")
	if !ok {
		t.Fatalf("missing expandable details block:\n%s", out)
	}
	if strings.Contains(foldBlock, "紧急规则") {
		t.Fatalf("promoted rule duplicated inside expandable block:\n%s", foldBlock)
	}
	if !strings.Contains(foldBlock, "每周&lt;限&gt;额") {
		t.Fatalf("ok rule missing from expandable block:\n%s", foldBlock)
	}
	activeBlock, ok := blockAfter(t, out, "📊 <b>我的额度</b>", "<blockquote>")
	if !ok {
		t.Fatalf("missing active quota block:\n%s", out)
	}
	if strings.Contains(activeBlock, "每周&lt;限&gt;额") || strings.Contains(activeBlock, "Claude &amp; GPT 池") {
		t.Fatalf("idle pool/ok rule leaked into active block:\n%s", activeBlock)
	}

	// Configured plan metadata IS shown (escaped); inferred plan is not.
	configured := baseRep()
	configured.Carpool.PlanName = "Ultra <20x>"
	configured.Members = rep.Members
	configuredOut := n.FormatPersonalDigestText(configured, member, nowUTC)
	assertBalanced(t, "configured plan digest", configuredOut)
	if !strings.Contains(configuredOut, "✦ <i>Ultra &lt;20x&gt;</i>") {
		t.Fatalf("expected escaped configured plan, got:\n%s", configuredOut)
	}
	inferred := baseRep()
	inferred.ResolvedPlanName = "Google AI Ultra（推算）"
	inferred.PlanSource = "inferred"
	inferred.Members = rep.Members
	inferredOut := n.FormatPersonalDigestText(inferred, member, nowUTC)
	assertBalanced(t, "inferred plan digest", inferredOut)
	if strings.Contains(inferredOut, "Google AI Ultra") || strings.Contains(inferredOut, "推算") {
		t.Fatalf("inferred plan leaked into personal digest:\n%s", inferredOut)
	}

	// Two-member privacy: peer name, spend, cap and rule name never appear.
	twoMember := baseRep()
	twoMember.Members = append([]guard.MemberEvaluation{}, rep.Members...)
	twoMember.Members = append(twoMember.Members, guard.MemberEvaluation{
		Member:      storage.Member{ID: 8, Name: "BobSecret"},
		GeminiSpent: 99.99,
		TotalSpent:  99.99,
		Quotas: []guard.MemberQuotaSummary{
			{Pool: "gemini", WindowKey: "7d", CapUSD: 1234.56, SpentUSD: 99.99, UsedPct: 8.1, Status: "ok"},
		},
		RuleStatuses: []guard.RuleStatus{{Name: "BobRule", Status: "ok", UsedPct: 8.1}},
	})
	twoOut := n.FormatPersonalDigestText(twoMember, member, nowUTC)
	assertBalanced(t, "two-member personal digest", twoOut)
	for _, secret := range []string{"BobSecret", "99.99", "1,234", "BobRule"} {
		if strings.Contains(twoOut, secret) {
			t.Fatalf("personal digest leaked peer field %q:\n%s", secret, twoOut)
		}
	}

	// Both pools idle still renders a clean expandable section.
	idleRep := baseRep()
	idleRep.Members = []guard.MemberEvaluation{{
		Member: storage.Member{ID: 7, Name: "Alice<X>"},
		Quotas: []guard.MemberQuotaSummary{
			{Pool: "gemini", WindowKey: "today", CapUSD: 10, SpentUSD: 0, UsedPct: 0, Status: "ok"},
			{Pool: "claude_gpt", WindowKey: "today", CapUSD: 10, SpentUSD: 0, UsedPct: 0, Status: "ok"},
		},
	}}
	idleOut := n.FormatPersonalDigestText(idleRep, member, nowUTC)
	assertBalanced(t, "idle personal digest", idleOut)
	if !strings.Contains(idleOut, "<blockquote expandable>") || !strings.Contains(idleOut, "全窗口空闲") {
		t.Fatalf("expected idle pools inside expandable block, got:\n%s", idleOut)
	}
	if strings.Contains(idleOut, "📊 <b>我的额度</b>") {
		t.Fatalf("idle-only digest must not render active quota block, got:\n%s", idleOut)
	}

	// Missing/partial summaries must be explicit, never fabricated as 0%/$0.00.
	partialStatus := tgRenderStatusPoolsCard(map[string]map[string]guard.PoolSummary{
		"gemini": {
			"7d": {Pool: "gemini", WindowKey: "7d", RemainingPct: 50, SpentUSD: 5, EffectiveCapUSD: 10},
		},
	}, nowUTC, loc)
	assertBalanced(t, "partial /status pools", partialStatus)
	if got := strings.Count(partialStatus, "暂无数据"); got != 5 {
		t.Fatalf("/status missing windows: expected 5 暂无数据 rows, got %d:\n%s", got, partialStatus)
	}
	if !strings.Contains(partialStatus, "<b>50.0%</b>") {
		t.Fatalf("/status known 7d row must render <b>50.0%%</b>:\n%s", partialStatus)
	}
	halves := strings.Split(partialStatus, tgDivider)
	if len(halves) != 2 {
		t.Fatalf("expected Gemini/Claude halves split by divider, got %d:\n%s", len(halves), partialStatus)
	}
	unavailable := map[string]string{
		"gemini-5h":  "⚪ <code>5h\u00a0\u00a0</code> 暂无数据",
		"gemini-30d": "⚪ <code>30d\u00a0</code> 暂无数据",
	}
	for name, want := range unavailable {
		if !strings.Contains(halves[0], want) {
			t.Fatalf("Gemini half missing %s row %q:\n%s", name, want, halves[0])
		}
	}
	for _, want := range []string{
		"⚪ <code>5h\u00a0\u00a0</code> 暂无数据",
		"⚪ <code>7d\u00a0\u00a0</code> 暂无数据",
		"⚪ <code>30d\u00a0</code> 暂无数据",
	} {
		if !strings.Contains(halves[1], want) {
			t.Fatalf("Claude half missing row %q:\n%s", want, halves[1])
		}
	}
	for _, bad := range []string{"🔴", "<b>0.0%</b>", "$0.00/$0.00"} {
		if strings.Contains(partialStatus, bad) {
			t.Fatalf("/status fabricated %q for missing windows:\n%s", bad, partialStatus)
		}
	}

	missingWeek := tgRenderSharedPoolsCard(nil, map[string]map[string]guard.PoolSummary{
		"gemini": {"today": {Pool: "gemini", WindowKey: "today", SpentUSD: 1.23}},
	}, true, nowUTC, loc)
	assertBalanced(t, "shared card missing week", missingWeek)
	if !strings.Contains(missingWeek, "今日 <b>$1.23</b>") || !strings.Contains(missingWeek, "暂无周期水位数据") {
		t.Fatalf("expected known today spend + missing week marker, got:\n%s", missingWeek)
	}
	if strings.Contains(missingWeek, "$0.00") {
		t.Fatalf("shared card fabricated $0.00 for missing week:\n%s", missingWeek)
	}

	missingToday := tgRenderSharedPoolsCard(nil, map[string]map[string]guard.PoolSummary{
		"gemini": {"7d": {Pool: "gemini", WindowKey: "7d", RemainingPct: 55, SpentUSD: 4.5, EffectiveCapUSD: 10}},
	}, true, nowUTC, loc)
	assertBalanced(t, "shared card missing today", missingToday)
	if !strings.Contains(missingToday, "今日 暂无数据") || strings.Contains(missingToday, "今日 <b>$0.00</b>") {
		t.Fatalf("expected 今日 暂无数据 instead of $0.00, got:\n%s", missingToday)
	}

	bothMissing := tgRenderSharedPoolsCard(nil, nil, true, nowUTC, loc)
	if bothMissing != "<blockquote>• 暂无池水位数据</blockquote>" {
		t.Fatalf("expected empty-pool fallback, got %q", bothMissing)
	}

	// tgSanitizeAlertLog strips expandable blockquote tags cleanly.
	sanitized := tgSanitizeAlertLog("<blockquote expandable>hi <b>x</b>\n" + tgDivider + "</blockquote>")
	if strings.ContainsAny(sanitized, "<>") || !strings.Contains(sanitized, "hi x") {
		t.Fatalf("expected tag-free sanitized log, got %q", sanitized)
	}

	// Handler-level coverage: /status & /me with real engine data + a warn rule.
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, _ := store.CreateCarpool("星舰<b>队</b>", 0)
	m1, _, _ := store.CreateMember(cp.ID, "alice@example.com", "Alice<X>", "", "901", storage.RoleAdmin, 1, -1, -1)
	_, _, _ = store.CreateMember(cp.ID, "bob@example.com", "Bob2", "", "902", storage.RoleMember, 1, -1, -1)
	_, _, _ = store.CreateMember(cp.ID, "carol@example.com", "Carol3", "", "903", storage.RoleMember, 1, -1, -1)
	_, _, _ = store.CreateMember(cp.ID, "dave@example.com", "Dave4", "", "904", storage.RoleMember, 1, -1, -1)
	_, _ = store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    "999:ACTTOK",
		AdminChatID: "901",
	})
	// 固定引擎时钟在 Asia/Shanghai 当日 14:00（UTC 06:00），避免跨零点导致的
	// calendar_day 规则从 warn 退化为 ok 的时序抖动。
	fixedNow := time.Date(2026, 12, 27, 6, 0, 0, 0, time.UTC)
	_, _ = store.InsertUsageEvents(cp.ID, m1.ID, []scanner.UsageRecord{
		{SessionHash: "act1", StepIndex: 1, CreatedAt: fixedNow.Add(-5 * time.Minute).Format(time.RFC3339), Model: "gemini-4-neon", OutputTokens: 200000},
	}, fixedNow)
	if _, err := store.CreateLimitRule(cp.ID, storage.LimitRule{
		MemberID:        m1.ID,
		Name:            "每日<硬>限",
		Pool:            "gemini",
		WindowType:      "calendar_day",
		Basis:           "member_quota",
		ReferenceWindow: "7d",
		WarnPct:         0.0001,
		LimitPct:        0,
		Enabled:         true,
	}); err != nil {
		t.Fatalf("CreateLimitRule: %v", err)
	}

	eng := guard.New(store, loc, nil)
	eng.SetNowFunc(func() time.Time { return fixedNow })
	hn := New(store, eng, loc)
	ctx := context.Background()

	statusReply := hn.HandleCommandText(ctx, "999:ACTTOK", "901", "private", "901", "/status")
	assertBalanced(t, "/status", statusReply)
	if !strings.Contains(statusReply, "风控预警") || !strings.Contains(statusReply, "（预警）") {
		t.Fatalf("expected promoted warn rule in /status, got:\n%s", statusReply)
	}
	if strings.Contains(statusReply, "[ok]") {
		t.Fatalf("/status must not contain [ok]:\n%s", statusReply)
	}
	if !strings.Contains(statusReply, "Alice&lt;X&gt;") || !strings.Contains(statusReply, "每日&lt;硬&gt;限") {
		t.Fatalf("expected escaped member/rule names in /status, got:\n%s", statusReply)
	}
	if !strings.Contains(statusReply, "<blockquote expandable>") {
		t.Fatalf("expected member/rule details in expandable fold for /status, got:\n%s", statusReply)
	}
	statusAlert, ok := blockAfter(t, statusReply, "🛡️ <b>风控预警</b>", "<blockquote>")
	if !ok || !strings.Contains(statusAlert, "每日&lt;硬&gt;限") {
		t.Fatalf("promoted rule missing from /status 风控预警 block:\n%s", statusReply)
	}
	statusFold, ok := blockAfter(t, statusReply, "📎 <b>成员消耗与规则明细</b>", "<blockquote expandable>")
	if !ok {
		t.Fatalf("missing /status expandable member fold:\n%s", statusReply)
	}
	if strings.Contains(statusFold, "每日&lt;硬&gt;限") {
		t.Fatalf("warn rule duplicated inside /status expandable fold:\n%s", statusFold)
	}
	if !strings.Contains(statusFold, "Alice&lt;X&gt;") {
		t.Fatalf("expected member detail inside /status fold:\n%s", statusFold)
	}

	meReply := hn.HandleCommandText(ctx, "999:ACTTOK", "901", "private", "901", "/me")
	assertBalanced(t, "/me", meReply)
	if !strings.Contains(meReply, "风控预警") || !strings.Contains(meReply, "（预警）") {
		t.Fatalf("expected promoted warn rule in /me, got:\n%s", meReply)
	}
	if strings.Contains(meReply, "[ok]") {
		t.Fatalf("/me must not contain [ok]:\n%s", meReply)
	}
	if !strings.Contains(meReply, "Alice&lt;X&gt;") || !strings.Contains(meReply, "每日&lt;硬&gt;限") {
		t.Fatalf("expected escaped member/rule names in /me, got:\n%s", meReply)
	}
	meAlert, ok := blockAfter(t, meReply, "🛡️ <b>风控预警</b>", "<blockquote>")
	if !ok || !strings.Contains(meAlert, "每日&lt;硬&gt;限") {
		t.Fatalf("promoted rule missing from /me 风控预警 block:\n%s", meReply)
	}
	meFold, ok := blockAfter(t, meReply, "📎 <b>次要明细与风控</b>", "<blockquote expandable>")
	if !ok {
		t.Fatalf("missing /me expandable details block:\n%s", meReply)
	}
	if strings.Contains(meFold, "每日&lt;硬&gt;限") {
		t.Fatalf("warn rule duplicated inside /me expandable block:\n%s", meFold)
	}
	if !strings.Contains(meFold, "Claude &amp; GPT 池：全窗口空闲") {
		t.Fatalf("expected idle Claude inside /me expandable block:\n%s", meFold)
	}
	meActive, ok := blockAfter(t, meReply, "📊 <b>我的额度</b>", "<blockquote>")
	if !ok {
		t.Fatalf("missing /me active quota block:\n%s", meReply)
	}
	if strings.Contains(meActive, "Claude &amp; GPT 池") {
		t.Fatalf("idle Claude leaked into /me active quota block:\n%s", meActive)
	}

	// Team digest: >3 members puts Top3 in normal blockquote, ranks 4+ in expandable.
	digest := hn.HandleCommandText(ctx, "999:ACTTOK", "901", "private", "901", "/digest")
	assertBalanced(t, "/digest command", digest)
	digestText, err := hn.FormatDigestTextContext(ctx, cp.ID)
	if err != nil {
		t.Fatalf("FormatDigestTextContext: %v", err)
	}
	assertBalanced(t, "team digest", digestText)
	if !strings.Contains(digestText, "<blockquote expandable>") || !strings.Contains(digestText, "其余 1 位成员") {
		t.Fatalf("expected ranks 4+ inside expandable fold, got:\n%s", digestText)
	}
	firstFold := strings.Index(digestText, "<blockquote expandable>")
	if firstFold < 0 {
		t.Fatalf("missing expandable fold:\n%s", digestText)
	}
	if !strings.Contains(digestText[:firstFold], "🥇") {
		t.Fatalf("expected Top 3 before fold, got:\n%s", digestText)
	}
	topBlock, ok := blockAfter(t, digestText, "🏆 <b>今日消费排行</b>", "<blockquote>")
	if !ok {
		t.Fatalf("missing team digest Top 3 block:\n%s", digestText)
	}
	for _, name := range []string{"Alice&lt;X&gt;", "Bob2", "Carol3"} {
		if !strings.Contains(topBlock, name) {
			t.Fatalf("Top 3 block missing %q:\n%s", name, topBlock)
		}
	}
	if strings.Contains(topBlock, "Dave4") {
		t.Fatalf("rank 4 leaked into Top 3 block:\n%s", topBlock)
	}
	restFold, ok := blockAfter(t, digestText, "📎 <b>其余 1 位成员</b>", "<blockquote expandable>")
	if !ok {
		t.Fatalf("missing ranks 4+ expandable block:\n%s", digestText)
	}
	if !strings.Contains(restFold, "Dave4") {
		t.Fatalf("expected Dave4 inside ranks 4+ block:\n%s", restFold)
	}
	for _, name := range []string{"Alice&lt;X&gt;", "Bob2", "Carol3"} {
		if strings.Contains(restFold, name) {
			t.Fatalf("Top 3 member %q duplicated in ranks 4+ block:\n%s", name, restFold)
		}
	}

	// <=3 members has no expandable fold.
	cpSmall, _, _ := store.CreateCarpool("小队", 0)
	_, _, _ = store.CreateMember(cpSmall.ID, "s1@example.com", "Solo1", "", "911", storage.RoleMember, 1, -1, -1)
	_, _, _ = store.CreateMember(cpSmall.ID, "s2@example.com", "Solo2", "", "912", storage.RoleMember, 1, -1, -1)
	_, _ = store.UpdateTelegramConfig(cpSmall.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    "912:SMALLTOK",
		AdminChatID: "911",
	})
	smallDigest, err := hn.FormatDigestTextContext(ctx, cpSmall.ID)
	if err != nil {
		t.Fatalf("FormatDigestTextContext small: %v", err)
	}
	assertBalanced(t, "small team digest", smallDigest)
	if strings.Contains(smallDigest, "<blockquote expandable>") {
		t.Fatalf("<=3 members must not render expandable fold, got:\n%s", smallDigest)
	}

	// All four layouts: balanced non-nested HTML, no legacy [ok], unwrapped bars.
	for name, s := range map[string]string{
		"personal digest": out,
		"team digest":     digestText,
		"/status":         statusReply,
		"/me":             meReply,
	} {
		assertBalanced(t, "final "+name, s)
		if strings.Contains(s, "[ok]") {
			t.Fatalf("%s must not contain [ok]:\n%s", name, s)
		}
		if strings.Contains(s, "<code>▰") || strings.Contains(s, "<code>▱") {
			t.Fatalf("%s must not wrap progress bars in <code>:\n%s", name, s)
		}
	}
}

func TestFormatAlertHTMLPoolOfficialResetIcon(t *testing.T) {
	loc := time.FixedZone("CST", 8*3600)
	for _, rk := range []string{
		"pool_official_reset:gemini-weekly",
		"pool_natural_reset:gemini-weekly",
		"pool_manual_reset:gemini-30d",
	} {
		alert := guard.PendingAlert{
			CarpoolID: 1,
			RuleKey:   rk,
			Severity:  "info",
			Title:     "[测试车队] Gemini 7d 周池检测到官方重置",
			Message:   "官方剩余从 26.0% 回升至 99.0%，已自动将 7d 与 5h 统计起点对齐至 2026-12-29 08:15（30d/今日历史账单完整保留）。",
		}
		out := formatAlertHTML(alert, time.Date(2026, 12, 29, 12, 0, 0, 0, loc))
		if !strings.Contains(out, "🔄") {
			t.Fatalf("expected reset icon 🔄 for %s, got:\n%s", rk, out)
		}
		if !strings.Contains(out, "检测到官方重置") {
			t.Fatalf("expected reset title in output for %s, got:\n%s", rk, out)
		}
	}
}

func TestCycleResetAnnotationsInTelegramCards(t *testing.T) {
	loc := guard.DefaultLocation()
	nowUTC := time.Date(2026, 12, 29, 6, 0, 0, 0, time.UTC)
	refillISO := "2026-12-29T00:15:00Z" // 08:15 CST
	manualISO := "2026-12-29T02:30:00Z" // 10:30 CST
	overrideISO := "2026-12-25T01:00:00Z"

	allSummaries := map[string]map[string]guard.PoolSummary{
		"gemini": {
			"5h": {
				Pool: "gemini", WindowKey: "5h", RemainingPct: 90, SpentUSD: 10, EffectiveCapUSD: 100,
				CycleResetAt: refillISO, CycleResetReason: storage.QuotaResetReasonOfficialRefill,
			},
			"7d": {
				Pool: "gemini", WindowKey: "7d", RemainingPct: 95, SpentUSD: 50, EffectiveCapUSD: 1000,
				CycleResetAt: refillISO, CycleResetReason: storage.QuotaResetReasonOfficialRefill,
			},
			"30d": {
				Pool: "gemini", WindowKey: "30d", SpentUSD: 800,
				CycleResetAt: manualISO, CycleResetReason: storage.QuotaResetReasonManual,
			},
			"today": {Pool: "gemini", WindowKey: "today", SpentUSD: 20},
		},
		"claude_gpt": {
			"5h": {
				Pool: "claude_gpt", WindowKey: "5h", RemainingPct: 100, SpentUSD: 0, EffectiveCapUSD: 25,
				CycleResetAt: refillISO, CycleResetReason: storage.QuotaResetReasonOfficialRollover,
			},
			"7d": {
				Pool: "claude_gpt", WindowKey: "7d", RemainingPct: 80, SpentUSD: 10, EffectiveCapUSD: 50,
				CycleStartIsOverride: true, EffectiveCycleStart: overrideISO,
			},
		},
	}

	statusCard := tgRenderStatusPoolsCard(allSummaries, nowUTC, loc)
	for _, want := range []string{
		"🔄 已于 12/29 08:15 跟随官方重置",
		"🔄 已于 12/29 08:15 自然重置",
		"🔄 已于 12/29 10:30 手动归零",
		"🔄 自 12/25 09:00 起算",
	} {
		if !strings.Contains(statusCard, want) {
			t.Fatalf("statusCard missing %q:\n%s", want, statusCard)
		}
	}

	pools := []guard.PoolSummary{allSummaries["gemini"]["7d"], allSummaries["claude_gpt"]["7d"]}
	for _, showToday := range []bool{true, false} {
		shared := tgRenderSharedPoolsCard(pools, allSummaries, showToday, nowUTC, loc)
		if !strings.Contains(shared, "🔄 已于 12/29 08:15 跟随官方重置") {
			t.Fatalf("sharedCard(showToday=%v) missing refill note:\n%s", showToday, shared)
		}
		if !strings.Contains(shared, "🔄 自 12/25 09:00 起算") {
			t.Fatalf("sharedCard(showToday=%v) missing override note:\n%s", showToday, shared)
		}
		if strings.Count(shared, "<blockquote>") != strings.Count(shared, "</blockquote>") {
			t.Fatalf("unbalanced blockquote in sharedCard(showToday=%v):\n%s", showToday, shared)
		}
	}

	rolloverShared := tgRenderSharedPoolsCard([]guard.PoolSummary{allSummaries["claude_gpt"]["5h"]}, map[string]map[string]guard.PoolSummary{
		"claude_gpt": {"7d": allSummaries["claude_gpt"]["5h"]},
	}, false, nowUTC, loc)
	if !strings.Contains(rolloverShared, "🔄 已于 12/29 08:15 自然重置") {
		t.Fatalf("rolloverShared missing natural reset note:\n%s", rolloverShared)
	}
	if strings.Contains(rolloverShared, "手动归零") {
		t.Fatalf("rolloverShared must not mislabel official_rollover as 手动归零:\n%s", rolloverShared)
	}
}

func Test30dLedgerRenderingInStatusAndPersonalQuota(t *testing.T) {
	loc := guard.DefaultLocation()
	nowUTC := time.Date(2026, 12, 29, 6, 0, 0, 0, time.UTC)

	statusCard := tgRenderStatusPoolsCard(map[string]map[string]guard.PoolSummary{
		"gemini": {
			"7d":  {Pool: "gemini", WindowKey: "7d", RemainingPct: 80, SpentUSD: 100, EffectiveCapUSD: 500},
			"30d": {Pool: "gemini", WindowKey: "30d", RemainingPct: 0, SpentUSD: 1617.15, EffectiveCapUSD: 740.81},
		},
	}, nowUTC, loc)
	if !strings.Contains(statusCard, "🧾 <code>30d\u00a0</code> 累计 <b>$1,617.15</b>") {
		t.Fatalf("expected pure 30d ledger line in /status card, got:\n%s", statusCard)
	}
	if strings.Contains(statusCard, "$740.81") {
		t.Fatalf("30d ledger line must not show /cap denominator, got:\n%s", statusCard)
	}
	if !strings.Contains(statusCard, "⚪ <code>30d\u00a0</code> 暂无数据") {
		t.Fatalf("expected missing claude 30d row marked 暂无数据, got:\n%s", statusCard)
	}

	quotas := []guard.MemberQuotaSummary{
		{Pool: "gemini", WindowKey: "7d", CapUSD: 600, SpentUSD: 100, UsedPct: 16.7, Status: "ok"},
		{Pool: "gemini", WindowKey: "30d", CapUSD: 740.81, SpentUSD: 1200, UsedPct: 162, Status: "critical"},
	}
	emoji, label := tgPoolWorstStatusMeta(quotas)
	if emoji != "🟢" || label != "正常" {
		t.Fatalf("30d status must be ignored in tgPoolWorstStatusMeta, got %s %s", emoji, label)
	}
	activeBlock, _, _ := tgRenderMemberQuotaAndRules(&guard.MemberEvaluation{
		Member: storage.Member{ID: 1, Name: "Alice"},
		Quotas: quotas,
	})
	if !strings.Contains(activeBlock, "🧾 <code>30d\u00a0</code> 累计 <b>$1,200</b>") {
		t.Fatalf("expected pure 30d ledger row in personal quota block, got:\n%s", activeBlock)
	}
	if strings.Contains(activeBlock, "触限") || strings.Contains(activeBlock, "162.0%") {
		t.Fatalf("30d row must not mark pool critical or show percentage, got:\n%s", activeBlock)
	}
}

func TestTodayLedgerRenderingInPersonalQuota(t *testing.T) {
	quotas := []guard.MemberQuotaSummary{
		{Pool: "gemini", WindowKey: "7d", CapUSD: 600, SpentUSD: 87.08, UsedPct: 14.5, Status: "ok"},
		{Pool: "gemini", WindowKey: "today", CapUSD: 85.71, SpentUSD: 148.08, UsedPct: 162, Status: "critical"},
	}
	emoji, label := tgPoolWorstStatusMeta(quotas)
	if emoji != "🟢" || label != "正常" {
		t.Fatalf("today status must be ignored in tgPoolWorstStatusMeta, got %s %s", emoji, label)
	}
	activeBlock, _, _ := tgRenderMemberQuotaAndRules(&guard.MemberEvaluation{
		Member: storage.Member{ID: 1, Name: "Alice"},
		Quotas: quotas,
	})
	if !strings.Contains(activeBlock, "🧾 <code>今日</code> 累计 <b>$148.08</b>") {
		t.Fatalf("expected pure today ledger row in personal quota block, got:\n%s", activeBlock)
	}
	if strings.Contains(activeBlock, "触限") || strings.Contains(activeBlock, "162.0%") {
		t.Fatalf("today row must not mark pool critical or show percentage, got:\n%s", activeBlock)
	}

	idleActive, _, idleFold := tgRenderMemberQuotaAndRules(&guard.MemberEvaluation{
		Member: storage.Member{ID: 2, Name: "Bob"},
		Quotas: []guard.MemberQuotaSummary{
			{Pool: "gemini", WindowKey: "today", CapUSD: 85.71, SpentUSD: 0, UsedPct: 0, Status: "critical"},
		},
	})
	if idleActive != "" {
		t.Fatalf("zero-spend critical today quota must not make pool active, got:\n%s", idleActive)
	}
	if !strings.Contains(idleFold, "🧾 <code>今日</code> 累计 <b>$0.00</b>") {
		t.Fatalf("expected pure zero-spend today ledger row in expandable block, got:\n%s", idleFold)
	}
}

func TestBotCommandsSyncAndUsernameWarmup(t *testing.T) {
	var mu sync.Mutex
	var cmdScopes []struct {
		scopeType string
		commands  []string
	}
	getMeCalls := 0
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/setMyCommands"):
			var body struct {
				Scope struct {
					Type string `json:"type"`
				} `json:"scope"`
				Commands []struct {
					Command string `json:"command"`
				} `json:"commands"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			names := make([]string, 0, len(body.Commands))
			for _, c := range body.Commands {
				names = append(names, c.Command)
			}
			mu.Lock()
			cmdScopes = append(cmdScopes, struct {
				scopeType string
				commands  []string
			}{scopeType: body.Scope.Type, commands: names})
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": true})
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			mu.Lock()
			getMeCalls++
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{"username": "agy_menu_bot"}})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": []any{}})
		}
	}))
	defer ts.Close()

	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, _ := store.CreateCarpool("菜单车队", 0)
	botTok := "12345:MENUTOKEN"
	_, _ = store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    botTok,
		AdminChatID: "100",
	})

	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := New(store, eng, guard.DefaultLocation())
	n.SetAPIBase(ts.URL)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		ready := len(cmdScopes) >= 2 && getMeCalls >= 1
		mu.Unlock()
		if ready {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	mu.Lock()
	scopesCopy := append([]struct {
		scopeType string
		commands  []string
	}(nil), cmdScopes...)
	gotGetMe := getMeCalls
	mu.Unlock()

	if len(scopesCopy) != 2 {
		t.Fatalf("expected 2 setMyCommands calls (private & group), got %d", len(scopesCopy))
	}
	var hasPriv, hasGrp bool
	for _, sc := range scopesCopy {
		joined := "," + strings.Join(sc.commands, ",") + ","
		switch sc.scopeType {
		case "all_private_chats":
			hasPriv = true
			for _, want := range []string{",bind,", ",unbind,", ",notify,", ",menu,", ",me,", ",status,", ",enroll,", ",official,", ",mute,"} {
				if !strings.Contains(joined, want) {
					t.Fatalf("private commands missing %q: %s", want, joined)
				}
			}
		case "all_group_chats":
			hasGrp = true
			for _, forbidden := range []string{",bind,", ",unbind,", ",notify,", ",enroll,"} {
				if strings.Contains(joined, forbidden) {
					t.Fatalf("group commands must hide %q: %s", forbidden, joined)
				}
			}
			for _, want := range []string{",status,", ",menu,", ",help,"} {
				if !strings.Contains(joined, want) {
					t.Fatalf("group commands missing %q: %s", want, joined)
				}
			}
		}
	}
	if !hasPriv || !hasGrp {
		t.Fatalf("missing expected scopes: priv=%v grp=%v", hasPriv, hasGrp)
	}
	if gotGetMe != 1 {
		t.Fatalf("expected 1 getMe warmup call, got %d", gotGetMe)
	}
	if got := n.cachedBotUsername(botTok); got != "agy_menu_bot" {
		t.Fatalf("expected cached username agy_menu_bot, got %q", got)
	}
}

func TestPrivateReplyKeyboardAndShortcutMapping(t *testing.T) {
	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, _ := store.CreateCarpool("键盘车队", 0)
	_, _, _ = store.CreateMember(cp.ID, "alice@example.com", "Alice", "", "501", storage.RoleAdmin, 1, -1, -1)
	botTok := "23456:KBTOKEN"
	_, _ = store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    botTok,
		AdminChatID: "501",
		GroupChatID: "-10088",
	})

	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := New(store, eng, guard.DefaultLocation())
	ctx := context.Background()

	// Private /start and /menu return collapsible resize ReplyKeyboardMarkup with enroll & hide buttons.
	for _, cmd := range []string{"/start", "/menu"} {
		txt, markup := n.handleCommandWithMarkup(ctx, botTok, "501", "private", "501", cmd)
		if !strings.Contains(txt, "<b>") {
			t.Fatalf("expected HTML reply for private %s, got %q", cmd, txt)
		}
		m, ok := markup.(map[string]any)
		if !ok {
			t.Fatalf("expected ReplyKeyboardMarkup map for private %s, got %T", cmd, markup)
		}
		if m["resize_keyboard"] != true || m["is_persistent"] != false {
			t.Fatalf("expected resize_keyboard=true & is_persistent=false for private %s, got %#v", cmd, m)
		}
		kb, hasKB := m["keyboard"]
		if !hasKB {
			t.Fatalf("expected keyboard field for private %s, got %#v", cmd, m)
		}
		kbRaw, _ := json.Marshal(kb)
		if !strings.Contains(string(kbRaw), kbLabelEnroll) || !strings.Contains(string(kbRaw), kbLabelHide) {
			t.Fatalf("private %s keyboard missing enroll or hide button: %s", cmd, string(kbRaw))
		}
	}

	// Private /menu hide returns remove_keyboard: true.
	_, hideMarkup := n.handleCommandWithMarkup(ctx, botTok, "501", "private", "501", "/menu hide")
	hm, ok := hideMarkup.(map[string]any)
	if !ok || hm["remove_keyboard"] != true {
		t.Fatalf("expected remove_keyboard:true for /menu hide, got %#v", hideMarkup)
	}

	// Group /menu NEVER returns ReplyKeyboardMarkup.
	grpTxt, grpMarkup := n.handleCommandWithMarkup(ctx, botTok, "-10088", "supergroup", "501", "/menu")
	if !strings.Contains(grpTxt, "群聊快捷导航") {
		t.Fatalf("unexpected group /menu text: %s", grpTxt)
	}
	gm, ok := grpMarkup.(map[string]any)
	if !ok {
		t.Fatalf("expected inline markup map for group /menu, got %T", grpMarkup)
	}
	if _, hasKB := gm["keyboard"]; hasKB {
		t.Fatalf("group /menu MUST NOT return ReplyKeyboardMarkup: %#v", gm)
	}
	if _, hasInline := gm["inline_keyboard"]; !hasInline {
		t.Fatalf("group /menu expected inline_keyboard, got %#v", gm)
	}

	// Shortcut mapping applies ONLY in private chats.
	if mapped, ok := mapPrivateShortcutText("private", kbLabelMe); !ok || mapped != "/me" {
		t.Fatalf("expected private shortcut %q -> /me, got %q ok=%v", kbLabelMe, mapped, ok)
	}
	if _, ok := mapPrivateShortcutText("group", kbLabelMe); ok {
		t.Fatalf("group chat must not map reply keyboard shortcut text")
	}
	if _, ok := mapPrivateShortcutText("supergroup", kbLabelStatus); ok {
		t.Fatalf("supergroup chat must not map reply keyboard shortcut text")
	}
	if mapped, ok := mapPrivateShortcutText("private", kbLabelEnroll); !ok || mapped != "/enroll" {
		t.Fatalf("expected private shortcut %q -> /enroll, got %q ok=%v", kbLabelEnroll, mapped, ok)
	}
	if _, ok := mapPrivateShortcutText("group", kbLabelEnroll); ok {
		t.Fatalf("group chat must not map enroll shortcut text")
	}
	if _, ok := mapPrivateShortcutText("supergroup", kbLabelEnroll); ok {
		t.Fatalf("supergroup chat must not map enroll shortcut text")
	}
	if mapped, ok := mapPrivateShortcutText("private", kbLabelHide); !ok || mapped != "/menu hide" {
		t.Fatalf("expected private shortcut %q -> /menu hide, got %q ok=%v", kbLabelHide, mapped, ok)
	}
	if _, ok := mapPrivateShortcutText("group", kbLabelHide); ok {
		t.Fatalf("group chat must not map hide shortcut text")
	}
	enrollViaShortcut, _ := n.handleCommandWithMarkup(ctx, botTok, "501", "private", "501", kbLabelEnroll)
	if !strings.Contains(enrollViaShortcut, "agys_enr_") {
		t.Fatalf("expected /enroll token via private shortcut label, got:\n%s", enrollViaShortcut)
	}
	grpEnrollAttempt, _ := n.handleCommandWithMarkup(ctx, botTok, "-10088", "supergroup", "501", kbLabelEnroll)
	if strings.Contains(grpEnrollAttempt, "agys_enr_") {
		t.Fatalf("group chat must not issue enroll token via shortcut label, got:\n%s", grpEnrollAttempt)
	}
	_, hideViaShortcut := n.handleCommandWithMarkup(ctx, botTok, "501", "private", "501", kbLabelHide)
	hsm, ok := hideViaShortcut.(map[string]any)
	if !ok || hsm["remove_keyboard"] != true {
		t.Fatalf("expected remove_keyboard:true via hide shortcut label, got %#v", hideViaShortcut)
	}
	meViaShortcut, _ := n.handleCommandWithMarkup(ctx, botTok, "501", "private", "501", kbLabelMe)
	if !strings.Contains(meViaShortcut, "个人额度") {
		t.Fatalf("expected /me card via private shortcut label, got:\n%s", meViaShortcut)
	}

	// Deep-link /start me works in private chat and is denied in group chat.
	if rep := n.HandleCommandText(ctx, botTok, "-10088", "group", "501", "/start me"); !strings.Contains(rep, "私聊") {
		t.Fatalf("expected group /start me rejection, got: %s", rep)
	}
	if rep := n.HandleCommandText(ctx, botTok, "501", "private", "501", "/start me"); !strings.Contains(rep, "个人额度") {
		t.Fatalf("expected private /start me to render /me card, got: %s", rep)
	}
}

func TestNotificationInlineMarkupsAndPreserveOriginalAlert(t *testing.T) {
	type apiCall struct {
		path string
		body map[string]any
	}
	var mu sync.Mutex
	var calls []apiCall
	getMeCalls := 0
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		if strings.HasSuffix(r.URL.Path, "/getMe") {
			getMeCalls++
		}
		calls = append(calls, apiCall{path: r.URL.Path, body: body})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/getMe") {
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{"username": "agy_alert_bot"}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{}})
	}))
	defer ts.Close()

	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp, _, _ := store.CreateCarpool("告警按钮车队", 0)
	mAlice, _, _ := store.CreateMember(cp.ID, "alice@example.com", "Alice", "", "601", storage.RoleAdmin, 1, -1, -1)
	mBob, _, _ := store.CreateMember(cp.ID, "bob@example.com", "Bob", "", "602", storage.RoleMember, 1, -1, -1)
	botTok := "34567:ALERTTOK"
	_, _ = store.UpdateTelegramConfig(cp.ID, storage.TelegramConfig{
		Enabled:          true,
		BotToken:         botTok,
		AdminChatID:      "601",
		GroupChatID:      "-10077",
		NotifyWarnTarget: "both",
	})

	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := New(store, eng, guard.DefaultLocation())
	n.SetAPIBase(ts.URL)
	ctx := context.Background()

	// Pre-warm username cache once; subsequent SendAlertWithReceipts MUST NOT call getMe again.
	if u, err := n.GetBotUsername(ctx, cp.ID); err != nil || u != "agy_alert_bot" {
		t.Fatalf("GetBotUsername warmup failed: u=%q err=%v", u, err)
	}
	mu.Lock()
	calls = nil
	getMeBefore := getMeCalls
	mu.Unlock()

	sentChats, skipped, err := n.SendAlertWithReceipts(guard.PendingAlert{
		CarpoolID: cp.ID,
		RuleKey:   "pool_low_watermark:gemini-weekly:20",
		Severity:  "warn",
		Title:     "[告警按钮车队] Gemini 低水位",
		Message:   "剩余 18%",
	})
	if err != nil || skipped || len(sentChats) != 2 {
		t.Fatalf("SendAlertWithReceipts: sent=%v skipped=%v err=%v", sentChats, skipped, err)
	}
	mu.Lock()
	if getMeCalls != getMeBefore {
		mu.Unlock()
		t.Fatalf("SendAlertWithReceipts must not call getMe (before=%d after=%d)", getMeBefore, getMeCalls)
	}
	var adminJSON, groupJSON string
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/sendMessage") {
			raw, _ := json.Marshal(c.body["reply_markup"])
			if c.body["chat_id"] == "601" {
				adminJSON = string(raw)
			} else if c.body["chat_id"] == "-10077" {
				groupJSON = string(raw)
			}
		}
	}
	mu.Unlock()
	cpIDStr := strconv.FormatInt(cp.ID, 10)
	if !strings.Contains(adminJSON, "cb_ma:"+cpIDStr+":2h") {
		t.Fatalf("admin alert missing quick mute callback cb_ma, got: %s", adminJSON)
	}
	if !strings.Contains(groupJSON, "https://t.me/agy_alert_bot?start=me") {
		t.Fatalf("group alert missing deep-link URL to private /me, got: %s", groupJSON)
	}
	if strings.Contains(groupJSON, "cb_ma:") {
		t.Fatalf("group alert must not include admin mute button directly, got: %s", groupJSON)
	}

	// cb_q sends a NEW message (sendMessage) without editing the original alert.
	mu.Lock()
	calls = nil
	mu.Unlock()
	cbQuery := &tgCallbackQuery{ID: "q1", Data: "cb_q:" + cpIDStr + ":status", Message: &tgMessage{MessageID: 88}}
	cbQuery.From.ID = 601
	cbQuery.Message.Chat.ID = 601
	cbQuery.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbQuery)
	mu.Lock()
	var sawSend, sawEdit bool
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/sendMessage") {
			sawSend = true
		}
		if strings.HasSuffix(c.path, "/editMessageText") {
			sawEdit = true
		}
	}
	mu.Unlock()
	if !sawSend || sawEdit {
		t.Fatalf("cb_q must send new message without editing original alert: send=%v edit=%v", sawSend, sawEdit)
	}

	// cb_ma rejects non-admin member in group chat, succeeds for admin via editMessageReplyMarkup only.
	mu.Lock()
	calls = nil
	mu.Unlock()
	cbNonAdmin := &tgCallbackQuery{ID: "ma1", Data: "cb_ma:" + cpIDStr + ":2h", Message: &tgMessage{MessageID: 89}}
	cbNonAdmin.From.ID = 602
	cbNonAdmin.Message.Chat.ID = -10077
	cbNonAdmin.Message.Chat.Type = "supergroup"
	n.HandleCallbackQuery(ctx, botTok, cbNonAdmin)
	cfgAfterDenied, _ := store.GetTelegramConfigRaw(cp.ID)
	if cfgAfterDenied.MutedUntil != "" {
		t.Fatalf("non-admin cb_ma must not mute team alerts, got muted_until=%q", cfgAfterDenied.MutedUntil)
	}

	cbAdmin := &tgCallbackQuery{ID: "ma2", Data: "cb_ma:" + cpIDStr + ":2h", Message: &tgMessage{MessageID: 90}}
	cbAdmin.From.ID = 601
	cbAdmin.Message.Chat.ID = 601
	cbAdmin.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbAdmin)
	cfgAfterMute, _ := store.GetTelegramConfigRaw(cp.ID)
	if cfgAfterMute.MutedUntil == "" {
		t.Fatalf("admin cb_ma should set muted_until")
	}
	mu.Lock()
	var sawEditMarkup, sawEditText bool
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/editMessageReplyMarkup") {
			sawEditMarkup = true
		}
		if strings.HasSuffix(c.path, "/editMessageText") {
			sawEditText = true
		}
	}
	mu.Unlock()
	if !sawEditMarkup || sawEditText {
		t.Fatalf("cb_ma must call editMessageReplyMarkup only: editMarkup=%v editText=%v", sawEditMarkup, sawEditText)
	}

	// SendPersonalAlert includes cb_pm markup, and cb_pm rejects spoofed fromID and works for bound member.
	mu.Lock()
	calls = nil
	mu.Unlock()
	if sent, sk, err := n.SendPersonalAlert(*mAlice, guard.PendingAlert{
		CarpoolID: cp.ID,
		MemberID:  mAlice.ID,
		RuleKey:   "member_window_quota:1:gemini:5h:warn",
		Severity:  "warn",
		Title:     "[告警按钮车队] 个人预警",
		Message:   "已用 85%",
	}); err != nil || sk || !sent {
		t.Fatalf("SendPersonalAlert: sent=%v sk=%v err=%v", sent, sk, err)
	}
	mu.Lock()
	var personalMarkup string
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/sendMessage") {
			raw, _ := json.Marshal(c.body["reply_markup"])
			personalMarkup = string(raw)
		}
	}
	mu.Unlock()
	if !strings.Contains(personalMarkup, "cb_pm:"+cpIDStr+":2h") {
		t.Fatalf("personal alert missing cb_pm button, got: %s", personalMarkup)
	}

	cbPMSpoof := &tgCallbackQuery{ID: "pm1", Data: "cb_pm:" + cpIDStr + ":2h", Message: &tgMessage{MessageID: 91}}
	cbPMSpoof.From.ID = 602
	cbPMSpoof.Message.Chat.ID = 601
	cbPMSpoof.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbPMSpoof)
	mAliceCheck, _ := store.GetMemberByIDInCarpoolContext(ctx, cp.ID, mAlice.ID)
	if mAliceCheck.TGMutedUntil != "" {
		t.Fatalf("spoofed cb_pm must not mute Alice")
	}

	cbPMValid := &tgCallbackQuery{ID: "pm2", Data: "cb_pm:" + cpIDStr + ":2h", Message: &tgMessage{MessageID: 92}}
	cbPMValid.From.ID = 601
	cbPMValid.Message.Chat.ID = 601
	cbPMValid.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbPMValid)
	mAliceMuted, _ := store.GetMemberByIDInCarpoolContext(ctx, cp.ID, mAlice.ID)
	if mAliceMuted.TGMutedUntil == "" {
		t.Fatalf("valid cb_pm should mute Alice personal notifications")
	}

	// SendPersonalDigests also attaches cb_pm markup.
	mu.Lock()
	calls = nil
	mu.Unlock()
	n.SendPersonalDigests(ctx, cp.ID, time.Now().UTC())
	mu.Lock()
	var bobDigestMarkup string
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/sendMessage") && c.body["chat_id"] == "602" {
			raw, _ := json.Marshal(c.body["reply_markup"])
			bobDigestMarkup = string(raw)
		}
	}
	mu.Unlock()
	if !strings.Contains(bobDigestMarkup, "cb_pm:"+cpIDStr+":2h") {
		t.Fatalf("personal digest missing cb_pm button, got: %s", bobDigestMarkup)
	}
	_ = mBob
}

func TestInteractiveCardNavigationMultiCarpoolAndOfficialWizard(t *testing.T) {
	type apiCall struct {
		path string
		body map[string]any
	}
	var mu sync.Mutex
	var calls []apiCall
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		calls = append(calls, apiCall{path: r.URL.Path, body: body})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{}})
	}))
	defer ts.Close()

	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	cp1, _, _ := store.CreateCarpool("家庭<A>&1", 0)
	cp2, _, _ := store.CreateCarpool("工作<b>B</b>", 0)
	_, _, _ = store.CreateMember(cp1.ID, "alice@example.com", "Alice", "", "701", storage.RoleAdmin, 1, -1, -1)
	_, _, _ = store.CreateMember(cp2.ID, "alice@example.com", "AliceWork", "", "701", storage.RoleMember, 1, -1, -1)
	botTok := "45678:WIZTOK"
	_, _ = store.UpdateTelegramConfig(cp1.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    botTok,
		AdminChatID: "701",
		GroupChatID: "-10011",
	})
	_, _ = store.UpdateTelegramConfig(cp2.ID, storage.TelegramConfig{
		Enabled:     true,
		BotToken:    botTok,
		AdminChatID: "999",
		GroupChatID: "-10022",
	})

	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := New(store, eng, guard.DefaultLocation())
	n.SetAPIBase(ts.URL)
	ctx := context.Background()

	cp1ID := strconv.FormatInt(cp1.ID, 10)
	cp2ID := strconv.FormatInt(cp2.ID, 10)

	// 1. Multi-carpool /status returns escaped plain text (no <b>) + carpool picker buttons.
	pickerTxt, pickerMarkup := n.handleCommandWithMarkup(ctx, botTok, "701", "private", "701", "/status")
	if strings.Contains(pickerTxt, "<b>") || !strings.Contains(pickerTxt, "&lt;b&gt;B&lt;/b&gt;") {
		t.Fatalf("multi-carpool picker must escape HTML without <b> tag, got: %s", pickerTxt)
	}
	pmBytes, _ := json.Marshal(pickerMarkup)
	if !strings.Contains(string(pmBytes), "cb_v:"+cp1ID+":status") || !strings.Contains(string(pmBytes), "cb_v:"+cp2ID+":status") {
		t.Fatalf("picker markup missing carpool buttons: %s", string(pmBytes))
	}

	// 2. cb_v in-place edit with timestamp + debounce on identical repeat within 1s.
	cbStatus := &tgCallbackQuery{ID: "v1", Data: "cb_v:" + cp1ID + ":status", Message: &tgMessage{MessageID: 1}}
	cbStatus.From.ID = 701
	cbStatus.Message.Chat.ID = 701
	cbStatus.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbStatus)

	mu.Lock()
	var editedText string
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/editMessageText") {
			editedText, _ = c.body["text"].(string)
		}
	}
	calls = nil
	mu.Unlock()
	if !strings.Contains(editedText, "更新于 ") || !strings.Contains(editedText, "实时水位") {
		t.Fatalf("expected updated timestamp in cb_v status edit, got:\n%s", editedText)
	}

	// Immediate repeat of exact same button is debounced (answers toast, no editMessageText).
	cbStatusRepeat := &tgCallbackQuery{ID: "v2", Data: "cb_v:" + cp1ID + ":status", Message: &tgMessage{MessageID: 1}}
	cbStatusRepeat.From.ID = 701
	cbStatusRepeat.Message.Chat.ID = 701
	cbStatusRepeat.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbStatusRepeat)
	mu.Lock()
	var repeatEdited bool
	var repeatToast string
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/editMessageText") {
			repeatEdited = true
		}
		if strings.HasSuffix(c.path, "/answerCallbackQuery") {
			repeatToast, _ = c.body["text"].(string)
		}
	}
	calls = nil
	mu.Unlock()
	if repeatEdited || !strings.Contains(repeatToast, "过快") {
		t.Fatalf("expected repeat click debounced, edited=%v toast=%q", repeatEdited, repeatToast)
	}

	// 3. Cross-group cb_v / cb_q / cb_o denied; group cb_v:*:me & notify denied.
	for _, tc := range []struct {
		name string
		data string
		cid  int64
		ct   string
	}{
		{"cross-group status", "cb_v:" + cp1ID + ":status", -10022, "supergroup"},
		{"cross-group query", "cb_q:" + cp1ID + ":digest", -10022, "supergroup"},
		{"cross-group official", "cb_o:" + cp1ID + ":g5h:80", -10022, "supergroup"},
		{"group me denied", "cb_v:" + cp1ID + ":me", -10011, "supergroup"},
		{"group notify denied", "cb_v:" + cp1ID + ":notify", -10011, "supergroup"},
	} {
		mu.Lock()
		calls = nil
		mu.Unlock()
		cb := &tgCallbackQuery{ID: "sec-" + tc.name, Data: tc.data, Message: &tgMessage{MessageID: 2}}
		cb.From.ID = 701
		cb.Message.Chat.ID = tc.cid
		cb.Message.Chat.Type = tc.ct
		n.HandleCallbackQuery(ctx, botTok, cb)
		mu.Lock()
		var mutated bool
		for _, c := range calls {
			if strings.HasSuffix(c.path, "/editMessageText") || strings.HasSuffix(c.path, "/sendMessage") {
				mutated = true
			}
		}
		mu.Unlock()
		if mutated {
			t.Fatalf("security case %q must not edit or send message", tc.name)
		}
	}

	// 4. cb_p picker switches carpools cleanly without <b>.
	mu.Lock()
	calls = nil
	mu.Unlock()
	cbPick := &tgCallbackQuery{ID: "p1", Data: "cb_p:status", Message: &tgMessage{MessageID: 3}}
	cbPick.From.ID = 701
	cbPick.Message.Chat.ID = 701
	cbPick.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbPick)
	mu.Lock()
	var pickText string
	var pickMarkup string
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/editMessageText") {
			pickText, _ = c.body["text"].(string)
			b, _ := json.Marshal(c.body["reply_markup"])
			pickMarkup = string(b)
		}
	}
	mu.Unlock()
	if strings.Contains(pickText, "<b>") || !strings.Contains(pickMarkup, "cb_v:"+cp2ID+":status") {
		t.Fatalf("cb_p picker unexpected output: text=%q markup=%s", pickText, pickMarkup)
	}

	// 5. No-arg /mute shows preset panel for admin, denies non-admin, and cb_m applies mute.
	muteTxt, muteMarkup := n.handleCommandWithMarkup(ctx, botTok, "-10011", "supergroup", "701", "/mute")
	mmBytes, _ := json.Marshal(muteMarkup)
	if !strings.Contains(muteTxt, "车队告警静音控制") || !strings.Contains(string(mmBytes), "cb_m:"+cp1ID+":30m") {
		t.Fatalf("expected no-arg admin /mute panel, got text=%s markup=%s", muteTxt, string(mmBytes))
	}
	if deniedTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "-10022", "supergroup", "701", "/mute"); !strings.Contains(deniedTxt, "管理员") {
		t.Fatalf("expected non-admin /mute denied, got: %s", deniedTxt)
	}
	cbMute := &tgCallbackQuery{ID: "m1", Data: "cb_m:" + cp1ID + ":30m", Message: &tgMessage{MessageID: 4}}
	cbMute.From.ID = 701
	cbMute.Message.Chat.ID = -10011
	cbMute.Message.Chat.Type = "supergroup"
	n.HandleCallbackQuery(ctx, botTok, cbMute)
	cfgMuted, _ := store.GetTelegramConfigRaw(cp1.ID)
	if cfgMuted.MutedUntil == "" {
		t.Fatalf("expected cb_m 30m to set muted_until")
	}

	// 6. No-arg /official + 2-step cb_o wizard writes QuotaSourceTG snapshot.
	offMenuTxt, offMenuMarkup := n.handleCommandWithMarkup(ctx, botTok, "-10011", "supergroup", "701", "/official")
	omBytes, _ := json.Marshal(offMenuMarkup)
	if !strings.Contains(offMenuTxt, "录入官方余量") || !strings.Contains(string(omBytes), "cb_o:"+cp1ID+":g5h") {
		t.Fatalf("expected /official menu panel, got text=%s markup=%s", offMenuTxt, string(omBytes))
	}
	cbBucket := &tgCallbackQuery{ID: "o1", Data: "cb_o:" + cp1ID + ":g5h", Message: &tgMessage{MessageID: 5}}
	cbBucket.From.ID = 701
	cbBucket.Message.Chat.ID = -10011
	cbBucket.Message.Chat.Type = "supergroup"
	n.HandleCallbackQuery(ctx, botTok, cbBucket)

	cbPct := &tgCallbackQuery{ID: "o2", Data: "cb_o:" + cp1ID + ":g5h:60", Message: &tgMessage{MessageID: 5}}
	cbPct.From.ID = 701
	cbPct.Message.Chat.ID = -10011
	cbPct.Message.Chat.Type = "supergroup"
	n.HandleCallbackQuery(ctx, botTok, cbPct)

	snaps, err := store.ListQuotaSnapshotsContext(ctx, cp1.ID)
	if err != nil {
		t.Fatalf("ListQuotaSnapshotsContext: %v", err)
	}
	var foundSnap bool
	for _, s := range snaps {
		if s.BucketID == "gemini-5h" && s.Source == storage.QuotaSourceTG && math.Abs(s.RemainingFraction-0.60) < 1e-6 {
			foundSnap = true
		}
	}
	if !foundSnap {
		t.Fatalf("expected gemini-5h snapshot 0.60 from tg wizard, got %+v", snaps)
	}

	// 7. cb_kb:show/hide works only in private chat.
	mu.Lock()
	calls = nil
	mu.Unlock()
	cbKBGrp := &tgCallbackQuery{ID: "kb1", Data: "cb_kb:show", Message: &tgMessage{MessageID: 6}}
	cbKBGrp.From.ID = 701
	cbKBGrp.Message.Chat.ID = -10011
	cbKBGrp.Message.Chat.Type = "supergroup"
	n.HandleCallbackQuery(ctx, botTok, cbKBGrp)
	mu.Lock()
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/sendMessage") {
			mu.Unlock()
			t.Fatalf("group cb_kb:show must not send ReplyKeyboardMarkup")
		}
	}
	calls = nil
	mu.Unlock()

	cbKBHide := &tgCallbackQuery{ID: "kb2", Data: "cb_kb:hide", Message: &tgMessage{MessageID: 7}}
	cbKBHide.From.ID = 701
	cbKBHide.Message.Chat.ID = 701
	cbKBHide.Message.Chat.Type = "private"
	n.HandleCallbackQuery(ctx, botTok, cbKBHide)
	mu.Lock()
	var sawRemove bool
	for _, c := range calls {
		if strings.HasSuffix(c.path, "/sendMessage") {
			raw, _ := json.Marshal(c.body["reply_markup"])
			if strings.Contains(string(raw), `"remove_keyboard":true`) {
				sawRemove = true
			}
		}
	}
	mu.Unlock()
	if !sawRemove {
		t.Fatalf("private cb_kb:hide expected remove_keyboard:true")
	}
}

func TestTelegramPrivateEnrollCommandAndCallbacks(t *testing.T) {
	var mu sync.Mutex
	var lastEditedText string
	var lastAnswerText string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		if strings.HasSuffix(r.URL.Path, "/editMessageText") {
			lastEditedText, _ = body["text"].(string)
		}
		if strings.HasSuffix(r.URL.Path, "/answerCallbackQuery") {
			lastAnswerText, _ = body["text"].(string)
		}
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{}})
	}))
	defer ts.Close()

	store, err := storage.OpenServerStore(":memory:")
	if err != nil {
		t.Fatalf("OpenServerStore: %v", err)
	}
	defer store.Close()

	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	store.SetNowFunc(func() time.Time { return now })

	cp1, code1, _ := store.CreateCarpool("家庭车队", 0)
	cp2, _, _ := store.CreateCarpool("工作车队", 0)
	_, _, _ = store.CreateMember(cp1.ID, "alice@gmail.com", "Alice", "", "801", storage.RoleMember, 1, -1, -1)
	_, _, _ = store.CreateMember(cp2.ID, "alice@gmail.com", "AliceWork", "", "801", storage.RoleMember, 1, -1, -1)
	botTok := "12345:ENROLLTOK"
	_, _ = store.UpdateTelegramConfig(cp1.ID, storage.TelegramConfig{
		Enabled: true, BotToken: botTok, AdminChatID: "999", GroupChatID: "-10088",
	})
	_, _ = store.UpdateTelegramConfig(cp2.ID, storage.TelegramConfig{
		Enabled: true, BotToken: botTok, AdminChatID: "999", GroupChatID: "-10089",
	})

	eng := guard.New(store, guard.DefaultLocation(), nil)
	n := New(store, eng, guard.DefaultLocation())
	n.SetAPIBase(ts.URL)
	ctx := context.Background()

	// 1. Group /enroll and mismatched chatID/fromID private /enroll must be denied and never leak a token.
	grpTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "-10088", "supergroup", "801", "/enroll")
	if strings.Contains(grpTxt, "agys_enr_") || !strings.Contains(grpTxt, "私聊") {
		t.Fatalf("group /enroll must be rejected, got: %s", grpTxt)
	}
	mismatchTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "801", "private", "802", "/enroll")
	if strings.Contains(mismatchTxt, "agys_enr_") || !strings.Contains(mismatchTxt, "私聊") {
		t.Fatalf("chatID!=fromID /enroll must be rejected, got: %s", mismatchTxt)
	}
	emptyFromTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "801", "private", "", "/enroll")
	if strings.Contains(emptyFromTxt, "agys_enr_") || !strings.Contains(emptyFromTxt, "私聊") {
		t.Fatalf("empty fromID /enroll must be rejected, got: %s", emptyFromTxt)
	}

	// 2. Unbound private user denied.
	unboundTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "802", "private", "802", "/enroll")
	if strings.Contains(unboundTxt, "agys_enr_") {
		t.Fatalf("unbound /enroll must not issue token, got: %s", unboundTxt)
	}

	// 3. Multi-carpool private /enroll returns picker with cb_v:<id>:enroll.
	pickTxt, pickMarkup := n.handleCommandWithMarkup(ctx, botTok, "801", "private", "801", "/enroll")
	if strings.Contains(pickTxt, "agys_enr_") {
		t.Fatalf("multi-carpool picker must not issue token directly, got: %s", pickTxt)
	}
	pmRaw, _ := json.Marshal(pickMarkup)
	cp1ID := strconv.FormatInt(cp1.ID, 10)
	if !strings.Contains(string(pmRaw), "cb_v:"+cp1ID+":enroll") {
		t.Fatalf("expected enroll picker button, got: %s", string(pmRaw))
	}

	// 4. Group callback cb_v:<id>:enroll must be denied.
	cbGrp := &tgCallbackQuery{ID: "eg1", Data: "cb_v:" + cp1ID + ":enroll", Message: &tgMessage{MessageID: 1}}
	cbGrp.From.ID = 801
	cbGrp.Message.Chat.ID = -10088
	cbGrp.Message.Chat.Type = "supergroup"
	n.HandleCallbackQuery(ctx, botTok, cbGrp)
	mu.Lock()
	if strings.Contains(lastEditedText, "agys_enr_") || !strings.Contains(lastAnswerText, "私聊") {
		mu.Unlock()
		t.Fatalf("group enroll callback must be denied, edited=%q ans=%q", lastEditedText, lastAnswerText)
	}
	lastEditedText = ""
	mu.Unlock()

	// 5. Private /enroll with explicit carpool name issues valid agys_enr_ token.
	okTxt, okMarkup := n.handleCommandWithMarkup(ctx, botTok, "801", "private", "801", "/enroll 家庭车队")
	if !strings.Contains(okTxt, "agys_enr_") {
		t.Fatalf("expected issued enroll token in reply, got: %s", okTxt)
	}
	reStart := strings.Index(okTxt, "agys_enr_")
	reEnd := strings.Index(okTxt[reStart:], "</code>")
	if reEnd <= 0 {
		t.Fatalf("expected token wrapped in <code>, got: %s", okTxt)
	}
	tok := okTxt[reStart : reStart+reEnd]
	if _, err := store.JoinCarpoolByCodeWithProof(code1, "alice@gmail.com", "Alice", storage.ClientTypeOrca, "tg-device-0001", "laptop", "darwin/arm64", "0.1.36", "", tok); err != nil {
		t.Fatalf("expected TG-issued token to bind device, got: %v", err)
	}
	okMRaw, _ := json.Marshal(okMarkup)
	if !strings.Contains(string(okMRaw), "cb_p:enroll") {
		t.Fatalf("expected carpool switcher button in multi-carpool enroll reply: %s", string(okMRaw))
	}

	// 6. Rate limit 5/hour across repeated calls (already issued #1 above).
	for i := 2; i <= 5; i++ {
		tTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "801", "private", "801", "/enroll 家庭车队")
		if !strings.Contains(tTxt, "agys_enr_") {
			t.Fatalf("enroll #%d expected token, got: %s", i, tTxt)
		}
	}
	rlTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "801", "private", "801", "/enroll 家庭车队")
	if strings.Contains(rlTxt, "agys_enr_") || !strings.Contains(rlTxt, "频繁") {
		t.Fatalf("6th enroll expected rate limit warning, got: %s", rlTxt)
	}

	// 7. Disabled toggle after rate-limit window resets.
	now = now.Add(61 * time.Minute)
	allowFalse := false
	if _, err := store.UpdateCarpoolSettingsPatch(cp1.ID, storage.CarpoolSettingsPatch{
		AllowMemberSelfEnroll: &allowFalse,
	}); err != nil {
		t.Fatalf("disable self-enroll: %v", err)
	}
	disTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "801", "private", "801", "/enroll 家庭车队")
	if strings.Contains(disTxt, "agys_enr_") || !strings.Contains(disTxt, "已关闭") {
		t.Fatalf("disabled enroll expected refusal, got: %s", disTxt)
	}

	// 8. Code-bound member is rejected on /enroll until upgraded via client one-time /bind <TGB_...>.
	allowTrue := true
	if _, err := store.UpdateCarpoolSettingsPatch(cp1.ID, storage.CarpoolSettingsPatch{
		AllowMemberSelfEnroll: &allowTrue,
	}); err != nil {
		t.Fatalf("re-enable self-enroll: %v", err)
	}
	bobM, _, _ := store.CreateMember(cp1.ID, "bob@gmail.com", "Bob", "", "", storage.RoleMember, 1, -1, -1)
	if _, _, _, err := store.BindMemberTGByCarpoolCodeContext(ctx, code1, "bob@gmail.com", []int64{cp1.ID}, "805"); err != nil {
		t.Fatalf("bind bob by code: %v", err)
	}
	codeBoundTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "805", "private", "805", "/enroll 家庭车队")
	if strings.Contains(codeBoundTxt, "agys_enr_") || !strings.Contains(codeBoundTxt, "/bind") {
		t.Fatalf("code-bound /enroll must be rejected with upgrade guidance, got: %s", codeBoundTxt)
	}
	tgbTok, _, err := store.CreateTGBindTokenContext(ctx, cp1.ID, bobM.ID, storage.DefaultTGBindTTL)
	if err != nil {
		t.Fatalf("CreateTGBindTokenContext bob: %v", err)
	}
	upgradeTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "805", "private", "805", "/bind "+tgbTok)
	if !strings.Contains(upgradeTxt, "绑定成功") {
		t.Fatalf("expected /bind token upgrade to succeed, got: %s", upgradeTxt)
	}
	afterUpgradeTxt, _ := n.handleCommandWithMarkup(ctx, botTok, "805", "private", "805", "/enroll 家庭车队")
	if !strings.Contains(afterUpgradeTxt, "agys_enr_") {
		t.Fatalf("token-upgraded /enroll expected issued token, got: %s", afterUpgradeTxt)
	}
}

func TestBuildHelpMarkupEnrollCoverage(t *testing.T) {
	n := &Notifier{}
	cfg := &storage.TelegramConfig{}
	cp1 := storage.Carpool{ID: 11, Name: "A"}
	cp2 := storage.Carpool{ID: 22, Name: "B"}
	m1 := &storage.Member{ID: 1, Enabled: true}
	m2 := &storage.Member{ID: 2, Enabled: true}
	mDisabled := &storage.Member{ID: 3, Enabled: false}

	// 1. Private single carpool with enabled member -> cb_q:11:enroll
	raw1, _ := json.Marshal(n.buildHelpMarkup("tok", []authorizedCarpool{{cp: cp1, cfg: cfg, member: m1}}, "100", "100", true))
	if !strings.Contains(string(raw1), kbLabelEnroll) || !strings.Contains(string(raw1), "cb_q:11:enroll") {
		t.Fatalf("single private help missing cb_q:11:enroll: %s", string(raw1))
	}

	// 2. Private multi-carpool with 2 enabled members -> cb_p:enroll
	raw2, _ := json.Marshal(n.buildHelpMarkup("tok", []authorizedCarpool{
		{cp: cp1, cfg: cfg, member: m1},
		{cp: cp2, cfg: cfg, member: m2},
	}, "100", "100", true))
	if !strings.Contains(string(raw2), kbLabelEnroll) || !strings.Contains(string(raw2), "cb_p:enroll") {
		t.Fatalf("multi private help missing cb_p:enroll: %s", string(raw2))
	}

	// 3. Private multi-carpool with 1 enabled + 1 admin-only -> cb_q:22:enroll (no cb_p:enroll)
	raw3, _ := json.Marshal(n.buildHelpMarkup("tok", []authorizedCarpool{
		{cp: cp1, cfg: cfg, member: nil},
		{cp: cp2, cfg: cfg, member: m2},
	}, "100", "100", true))
	if !strings.Contains(string(raw3), "cb_q:22:enroll") || strings.Contains(string(raw3), "cb_p:enroll") {
		t.Fatalf("mixed multi private help expected direct cb_q:22:enroll only: %s", string(raw3))
	}

	// 4. Private multi-carpool with 0 enabled members -> no enroll button
	raw4, _ := json.Marshal(n.buildHelpMarkup("tok", []authorizedCarpool{
		{cp: cp1, cfg: cfg, member: nil},
		{cp: cp2, cfg: cfg, member: mDisabled},
	}, "100", "100", true))
	if strings.Contains(string(raw4), ":enroll") {
		t.Fatalf("ineligible multi private help must omit enroll button: %s", string(raw4))
	}

	// 5. Group chat -> never include enroll button
	raw5, _ := json.Marshal(n.buildHelpMarkup("tok", []authorizedCarpool{
		{cp: cp1, cfg: cfg, member: m1},
		{cp: cp2, cfg: cfg, member: m2},
	}, "-1001", "100", false))
	if strings.Contains(string(raw5), ":enroll") {
		t.Fatalf("group help must never include enroll button: %s", string(raw5))
	}
}
