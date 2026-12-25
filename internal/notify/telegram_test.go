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
	"github.com/allen0039/agy-scout/internal/storage"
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
	// P0-2: Private DM from Alice IS allowed and can write /official
	if reply := n.HandleCommandText(ctx, "222:TOKENXYZ", "42", "private", "42", "/official 3p 5h 72"); !strings.Contains(reply, "72.0%") {
		t.Fatalf("expected private DM /official to succeed, got: %s", reply)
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
