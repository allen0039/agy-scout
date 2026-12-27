package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/pricing"
	"github.com/allen0039/agy-scout/internal/scanner"
	"github.com/allen0039/agy-scout/internal/storage"
	"github.com/allen0039/agy-scout/internal/version"
)

const defaultTelegramAPIBase = "https://api.telegram.org"

var reBotTokenURL = regexp.MustCompile(`/bot[^/\s]+`)

func redactTokenError(err error, botToken string) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	msg = reBotTokenURL.ReplaceAllString(msg, "/bot[REDACTED]")
	if botToken != "" {
		msg = strings.ReplaceAll(msg, botToken, "[REDACTED]")
	}
	return errors.New(msg)
}

type pollerHandle struct {
	cancel   context.CancelFunc
	done     chan struct{}
	token    string
	retiring bool
}

// Notifier 管理 Telegram Bot API 发送、多车队共享 bot_token 去重长轮询与每日定时日报。
type Notifier struct {
	store      *storage.ServerStore
	engine     *guard.Engine
	loc        *time.Location
	httpClient *http.Client
	apiBase    string

	mu      sync.Mutex
	pollers map[string]*pollerHandle
	rootCtx context.Context
}

// New 创建 Telegram 通知器。
func New(store *storage.ServerStore, engine *guard.Engine, loc *time.Location) *Notifier {
	if loc == nil {
		loc = guard.DefaultLocation()
	}
	return &Notifier{
		store:      store,
		engine:     engine,
		loc:        loc,
		httpClient: &http.Client{Timeout: 35 * time.Second},
		apiBase:    defaultTelegramAPIBase,
		pollers:    make(map[string]*pollerHandle),
	}
}

func (n *Notifier) SetAPIBase(base string) {
	n.apiBase = strings.TrimRight(strings.TrimSpace(base), "/")
}

func (n *Notifier) SetHTTPClient(c *http.Client) {
	if c != nil {
		n.httpClient = c
	}
}

func (n *Notifier) Start(ctx context.Context) {
	n.mu.Lock()
	n.rootCtx = ctx
	n.mu.Unlock()

	n.Reload()

	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				n.stopAllPollers()
				return
			case <-ticker.C:
				n.checkDailyDigests(ctx, time.Now().UTC())
			}
		}
	}()
}

// Reload 根据所有车队当前 Telegram 配置热增删按 bot_token 去重的 Poller。
// 正在退出的旧 Poller 会保留在 map 中直到 done 关闭，避免快速禁/启用时出现两个重叠 Poller。
func (n *Notifier) Reload() {
	n.mu.Lock()
	defer n.mu.Unlock()

	ctx := n.rootCtx
	if ctx == nil || ctx.Err() != nil {
		return
	}
	cps, err := n.store.ListCarpoolsContext(ctx)
	if err != nil {
		return
	}

	desiredTokens := make(map[string]struct{})
	for _, cp := range cps {
		cfg, err := n.store.GetTelegramConfigRawContext(ctx, cp.ID)
		if err != nil || !cfg.Enabled {
			continue
		}
		tok := resolveEffectiveToken(cfg)
		if tok != "" {
			desiredTokens[tok] = struct{}{}
		}
	}

	for tok, h := range n.pollers {
		if _, keep := desiredTokens[tok]; !keep {
			if !h.retiring {
				h.retiring = true
				h.cancel()
			}
		}
	}

	for tok := range desiredTokens {
		if _, exists := n.pollers[tok]; exists {
			continue
		}
		pCtx, cancel := context.WithCancel(ctx)
		done := make(chan struct{})
		n.pollers[tok] = &pollerHandle{cancel: cancel, done: done, token: tok}
		go n.runPoller(pCtx, tok, done)
	}
}

func (n *Notifier) ActivePollerCount() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	count := 0
	for _, h := range n.pollers {
		if !h.retiring {
			count++
		}
	}
	return count
}

func (n *Notifier) stopAllPollers() {
	n.mu.Lock()
	for _, h := range n.pollers {
		if !h.retiring {
			h.retiring = true
			h.cancel()
		}
	}
	n.mu.Unlock()
}

func resolveEffectiveToken(cfg *storage.TelegramConfig) string {
	if cfg != nil && strings.TrimSpace(cfg.BotToken) != "" {
		return strings.TrimSpace(cfg.BotToken)
	}
	return strings.TrimSpace(os.Getenv("AGY_SCOUT_TG_BOT_TOKEN"))
}

// SendAlert 实现 guard.AlertDispatcher，明确区分 sent / skipped / err 以便调用方释放未发送的冷却占位。
func (n *Notifier) SendAlert(alert guard.PendingAlert) (sent bool, skipped bool, err error) {
	cfg, err := n.store.GetTelegramConfigRaw(alert.CarpoolID)
	if err != nil {
		return false, false, err
	}
	target := cfg.NotifyWarnTarget
	if alert.Severity == "critical" {
		target = cfg.NotifyCriticalTarget
	}
	chats := selectChats(cfg, target)
	tok := resolveEffectiveToken(cfg)
	if !cfg.Enabled || tok == "" || len(chats) == 0 {
		return false, true, nil
	}

	ctx := context.Background()
	n.mu.Lock()
	if n.rootCtx != nil {
		ctx = n.rootCtx
	}
	n.mu.Unlock()
	if ctx.Err() != nil {
		return false, false, ctx.Err()
	}

	text := formatAlertHTML(alert, time.Now().In(n.loc))
	var lastErr error
	delivered := 0
	for _, cid := range chats {
		if ctx.Err() != nil {
			lastErr = ctx.Err()
			break
		}
		if sendErr := n.SendMessageContext(ctx, tok, cid, text); sendErr != nil {
			lastErr = sendErr
		} else {
			delivered++
		}
	}
	if delivered == 0 {
		if lastErr != nil {
			return false, false, lastErr
		}
		return false, true, nil
	}
	return true, false, nil
}

func (n *Notifier) SendTestMessage(ctx context.Context, carpoolID int64) error {
	if ctx == nil {
		return errors.New("缺少请求上下文")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	cfg, err := n.store.GetTelegramConfigRawContext(ctx, carpoolID)
	if err != nil {
		return err
	}
	tok := resolveEffectiveToken(cfg)
	if tok == "" {
		return errors.New("未配置 Telegram Bot Token")
	}
	chats := selectChats(cfg, "both")
	if len(chats) == 0 {
		return errors.New("请先填写 admin_chat_id 或 group_chat_id")
	}
	cp, _ := n.store.GetCarpoolByID(carpoolID)
	cpName := "默认车队"
	if cp != nil {
		cpName = cp.Name
	}
	ver := strings.TrimSpace(version.Version)
	if ver == "" {
		ver = "dev"
	} else if !strings.HasPrefix(strings.ToLower(ver), "v") {
		ver = "v" + ver
	}
	msg := fmt.Sprintf(
		"✅ <b>AGY Scout · 通知测试成功</b>\n车队：<code>%s</code> · <code>%s</code>\n<blockquote>时间：<code>%s</code>\nTelegram Bot 通道与 HTML 排版校验已就绪。</blockquote>\n<i>💡 发送 /help 查看全部指令</i>",
		tgEsc(cpName),
		tgEsc(ver),
		tgEsc(time.Now().In(n.loc).Format("2006-01-02 15:04:05")),
	)
	var lastErr error
	sent := 0
	for _, cid := range chats {
		if err := ctx.Err(); err != nil {
			lastErr = err
			break
		}
		if err := n.SendMessageContext(ctx, tok, cid, msg); err != nil {
			lastErr = err
		} else {
			sent++
		}
	}
	if sent == 0 && lastErr != nil {
		return lastErr
	}
	return nil
}

// SendDigest 发送指定车队的今日汇总报告；严格尊重 ctx 取消与 notify_digest_target="none"。
func (n *Notifier) SendDigest(ctx context.Context, carpoolID int64, manual bool) error {
	if ctx == nil {
		return errors.New("缺少请求上下文")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	cfg, err := n.store.GetTelegramConfigRawContext(ctx, carpoolID)
	if err != nil {
		return err
	}
	if cfg.NotifyDigestTarget == "none" {
		if manual {
			return errors.New("当前车队日报目标设置为「不发」(none)")
		}
		return nil
	}
	tok := resolveEffectiveToken(cfg)
	if tok == "" {
		return errors.New("未配置 Telegram Bot Token")
	}
	chats := selectChats(cfg, cfg.NotifyDigestTarget)
	if len(chats) == 0 {
		return errors.New("未配置日报接收 Chat ID")
	}
	text, err := n.FormatDigestTextContext(ctx, carpoolID)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	nowUTC := time.Now().UTC()
	ruleKey := "daily_digest:" + nowUTC.In(n.loc).Format("2006-01-02")
	if manual {
		ruleKey += ":manual"
	}

	plainText := tgSanitizeAlertLog(text)
	var claimID int64
	if !manual {
		id, claimed, err := n.store.TryClaimAlertEventContext(ctx, storage.AlertEvent{
			CarpoolID:  carpoolID,
			RuleKey:    ruleKey,
			Severity:   "info",
			Title:      "每日汇总报告",
			Message:    plainText,
			TargetChat: strings.Join(chats, ","),
			SentAt:     nowUTC.Format(time.RFC3339Nano),
		}, nowUTC.Add(-20*time.Hour))
		if err != nil {
			return err
		}
		if !claimed {
			return nil
		}
		claimID = id
	}

	sentChats := make([]string, 0, len(chats))
	var lastErr error
	for _, cid := range chats {
		if err := ctx.Err(); err != nil {
			lastErr = err
			break
		}
		if err := n.SendMessageContext(ctx, tok, cid, text); err != nil {
			lastErr = err
		} else {
			sentChats = append(sentChats, cid)
		}
	}
	if len(sentChats) == 0 {
		if claimID > 0 {
			relCtx, relCancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = n.store.ReleaseAlertClaimContext(relCtx, carpoolID, claimID)
			relCancel()
		}
		if lastErr != nil {
			return lastErr
		}
		return errors.New("日报发送失败，请检查 Bot Token 与 Chat ID")
	}
	// 发送已完成，使用独立短超时上下文落盘已发送记录，避免发送后 ctx 取消丢失去重/审计记录。
	persistCtx, persistCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer persistCancel()
	if claimID > 0 {
		_ = n.store.UpdateAlertTargetChatContext(persistCtx, carpoolID, claimID, strings.Join(sentChats, ","))
	} else {
		_, _ = n.store.RecordAlertEventContext(persistCtx, storage.AlertEvent{
			CarpoolID:  carpoolID,
			RuleKey:    ruleKey,
			Severity:   "info",
			Title:      "每日汇总报告",
			Message:    plainText,
			TargetChat: strings.Join(sentChats, ","),
			SentAt:     nowUTC.Format(time.RFC3339Nano),
		})
	}
	return nil
}

func (n *Notifier) SendDigestNow(ctx context.Context, carpoolID int64, manual bool) error {
	return n.SendDigest(ctx, carpoolID, manual)
}

func (n *Notifier) FormatDigestText(carpoolID int64) (string, error) {
	return n.FormatDigestTextContext(context.Background(), carpoolID)
}

func (n *Notifier) FormatDigestTextContext(ctx context.Context, carpoolID int64) (string, error) {
	rep, err := n.engine.EvaluateCarpoolContext(ctx, carpoolID, "today")
	if err != nil {
		return "", err
	}
	nowUTC := time.Now().UTC()
	dateStr := nowUTC.In(n.loc).Format("2006-01-02")

	var b strings.Builder
	planSuffix := ""
	if strings.TrimSpace(rep.ResolvedPlanName) != "" {
		planSuffix = fmt.Sprintf(" · ✦ <i>%s</i>", tgEsc(strings.TrimSpace(rep.ResolvedPlanName)))
	}
	b.WriteString(fmt.Sprintf("📊 <b>AGY Scout · 每日简报</b>\n车队：<code>%s</code>%s · %s\n", tgEsc(rep.Carpool.Name), planSuffix, dateStr))

	b.WriteString("<blockquote>")
	for i, p := range rep.Pools {
		if i > 0 {
			b.WriteString("\n")
		}
		poolDot := "🔵"
		if p.Pool == pricing.PoolClaudeGPT {
			poolDot = "🟠"
		}
		name := pricing.PoolDisplayName(p.Pool)
		b.WriteString(fmt.Sprintf("%s <b>%s</b> · 今日 <code>$%.2f</code>\n", poolDot, tgEsc(name), p.SpentUSD))

		weekP := p
		if byWin, ok := rep.AllPoolSummaries[p.Pool]; ok {
			if wp, ok2 := byWin["7d"]; ok2 {
				weekP = wp
			}
		}
		remPct := weekP.RemainingPct
		pctLabel := "参考剩"
		if weekP.HasOfficialSnapshot {
			remPct = weekP.OfficialRemainingPct
			pctLabel = "官方剩"
		}
		b.WriteString(fmt.Sprintf("   <code>%s</code> %s <b>%.1f%%</b>", tgProgressBar(remPct, 10), pctLabel, remPct))
		if weekP.ResetTime != "" {
			cd, abs := tgFormatCountdownCN(weekP.ResetTime, nowUTC, n.loc)
			if abs != "" {
				b.WriteString(fmt.Sprintf(" · %s (%s)", tgEsc(cd), tgEsc(abs)))
			} else if cd != "" {
				b.WriteString(fmt.Sprintf(" · %s", tgEsc(cd)))
			}
		}
		b.WriteString("\n")
	}
	b.WriteString("</blockquote>\n")

	totalToday := 0.0
	for _, m := range rep.Members {
		totalToday += m.TotalSpent
	}
	b.WriteString(fmt.Sprintf("\n🏆 <b>今日成员消费排行</b>（合计 <code>$%.2f</code>）\n", totalToday))
	if len(rep.Members) == 0 {
		b.WriteString("• 暂无成员用量记录\n")
	}
	for i, m := range rep.Members {
		if i >= 10 {
			break
		}
		share := 0.0
		if totalToday > 0 {
			share = (m.TotalSpent / totalToday) * 100.0
		}
		b.WriteString(fmt.Sprintf("%s <b>%s</b> · <code>$%.2f</code> (%.1f%%)\n   └ G <code>$%.2f</code> · C <code>$%.2f</code>\n",
			tgRankMedal(i), tgEsc(m.Member.Name), m.TotalSpent, share, m.GeminiSpent, m.ClaudeSpent))
	}
	if len(rep.UnconfiguredModels) > 0 {
		escaped := make([]string, 0, len(rep.UnconfiguredModels))
		for _, m := range rep.UnconfiguredModels {
			escaped = append(escaped, "<code>"+tgEsc(m)+"</code>")
		}
		b.WriteString("\n🧩 未定价模型：" + strings.Join(escaped, ", ") + "\n")
	}
	b.WriteString("\n<i>💡 发送 /status 查看实时水位 · /me 查看个人额度</i>")
	return b.String(), nil
}

func (n *Notifier) checkDailyDigests(ctx context.Context, nowUTC time.Time) {
	if ctx.Err() != nil {
		return
	}
	cps, err := n.store.ListCarpoolsContext(ctx)
	if err != nil {
		return
	}
	localNow := nowUTC.In(n.loc)
	for _, cp := range cps {
		if ctx.Err() != nil {
			return
		}
		cfg, err := n.store.GetTelegramConfigRawContext(ctx, cp.ID)
		if err != nil || !cfg.Enabled || !cfg.DigestEnabled || cfg.NotifyDigestTarget == "none" {
			continue
		}
		if localNow.Hour() != cfg.DigestHour {
			continue
		}
		_ = n.SendDigest(ctx, cp.ID, false)
	}
}

func (n *Notifier) SendMessageContext(ctx context.Context, botToken, chatID, text string) error {
	if ctx == nil {
		return errors.New("缺少请求上下文")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	status, rawBody, err := n.postSendMessage(ctx, botToken, chatID, text, "HTML")
	if err != nil {
		return err
	}
	if status == http.StatusOK {
		return nil
	}
	if status == http.StatusBadRequest && strings.Contains(strings.ToLower(rawBody), "parse entities") {
		plain := tgStripHTML(text)
		status2, rawBody2, err2 := n.postSendMessage(ctx, botToken, chatID, plain, "")
		if err2 != nil {
			return err2
		}
		if status2 == http.StatusOK {
			return nil
		}
		return redactTokenError(fmt.Errorf("Telegram API 错误 (%d): %s", status2, strings.TrimSpace(rawBody2)), botToken)
	}
	return redactTokenError(fmt.Errorf("Telegram API 错误 (%d): %s", status, strings.TrimSpace(rawBody)), botToken)
}

func (n *Notifier) postSendMessage(ctx context.Context, botToken, chatID, text, parseMode string) (int, string, error) {
	url := fmt.Sprintf("%s/bot%s/sendMessage", n.apiBase, botToken)
	payload := map[string]any{
		"chat_id":                  chatID,
		"text":                     text,
		"disable_web_page_preview": true,
	}
	if parseMode != "" {
		payload["parse_mode"] = parseMode
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return 0, "", redactTokenError(err, botToken)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := n.httpClient.Do(req)
	if err != nil {
		return 0, "", redactTokenError(err, botToken)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return resp.StatusCode, "", nil
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return resp.StatusCode, string(raw), nil
}

type tgUpdateResponse struct {
	OK     bool       `json:"ok"`
	Result []tgUpdate `json:"result"`
}

type tgUpdate struct {
	UpdateID int64      `json:"update_id"`
	Message  *tgMessage `json:"message"`
}

type tgMessage struct {
	Chat struct {
		ID   int64  `json:"id"`
		Type string `json:"type"` // private | group | supergroup | channel
	} `json:"chat"`
	From struct {
		ID int64 `json:"id"`
	} `json:"from"`
	Text string `json:"text"`
}

func (n *Notifier) runPoller(ctx context.Context, botToken string, done chan struct{}) {
	defer func() {
		close(done)
		n.mu.Lock()
		if cur, ok := n.pollers[botToken]; ok && cur.done == done {
			delete(n.pollers, botToken)
		}
		n.mu.Unlock()
		n.Reload()
	}()

	var offset int64
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}
		updates, err := n.getUpdates(ctx, botToken, offset)
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Second):
			}
			continue
		}
		for _, u := range updates {
			if ctx.Err() != nil {
				return
			}
			if u.UpdateID >= offset {
				offset = u.UpdateID + 1
			}
			if u.Message != nil && strings.HasPrefix(strings.TrimSpace(u.Message.Text), "/") {
				n.handleCommand(ctx, botToken, u.Message)
			}
		}
	}
}

func (n *Notifier) getUpdates(ctx context.Context, botToken string, offset int64) ([]tgUpdate, error) {
	url := fmt.Sprintf("%s/bot%s/getUpdates?timeout=25&offset=%d", n.apiBase, botToken, offset)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, redactTokenError(err, botToken)
	}
	resp, err := n.httpClient.Do(req)
	if err != nil {
		return nil, redactTokenError(err, botToken)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("getUpdates status %d", resp.StatusCode)
	}
	var parsed tgUpdateResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&parsed); err != nil {
		return nil, redactTokenError(err, botToken)
	}
	return parsed.Result, nil
}

// resolveAuthorizedCarpool 严格按 Chat.Type 限制回复受众并隔离跨车队权限：
// 1. 仅保留 enabled=true 且有效 bot_token 匹配当前接收 Bot 的车队；
// 2. 非私聊（group/supergroup/channel）严格仅允许 chatID == GroupChatID 或 chatID == AdminChatID，绝不按 fromID 跨群回复；
// 3. 私聊（chatType == "private"）才允许按 fromID 匹配已启用成员进行路由；
// 4. 先授权再应用 nameHint 过滤；0 命中或 >1 歧义命中一律拒绝。
func (n *Notifier) resolveAuthorizedCarpool(ctx context.Context, botToken, chatID, chatType, fromID, nameHint string) (*storage.Carpool, *storage.TelegramConfig, *storage.Member, string) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, nil, "请求已取消。"
	}
	if strings.TrimSpace(botToken) == "" {
		return nil, nil, nil, "无效的 Bot 凭据。"
	}
	cps, err := n.store.ListCarpoolsContext(ctx)
	if err != nil || len(cps) == 0 {
		return nil, nil, nil, "当前无可用车队。"
	}

	isPrivate := strings.EqualFold(strings.TrimSpace(chatType), "private")

	type candidate struct {
		cp     storage.Carpool
		cfg    *storage.TelegramConfig
		member *storage.Member
	}
	var authorized []candidate
	for _, cp := range cps {
		cfg, err := n.store.GetTelegramConfigRawContext(ctx, cp.ID)
		if err != nil || !cfg.Enabled {
			continue
		}
		if resolveEffectiveToken(cfg) != botToken {
			continue
		}
		chatMatched := chatID != "" && (chatID == strings.TrimSpace(cfg.GroupChatID) || chatID == strings.TrimSpace(cfg.AdminChatID))
		var boundMember *storage.Member
		if fromID != "" {
			if m, mErr := n.store.FindMemberByTGUserIDContext(ctx, cp.ID, fromID); mErr == nil && m != nil && m.Enabled {
				boundMember = m
			}
		}
		if isPrivate {
			if chatMatched || boundMember != nil {
				authorized = append(authorized, candidate{cp: cp, cfg: cfg, member: boundMember})
			}
		} else {
			// 非私聊（group/supergroup/channel）：必须当前群组本身已绑定该车队，严禁凭发送者私权跨群泄露数据
			if chatMatched {
				authorized = append(authorized, candidate{cp: cp, cfg: cfg, member: boundMember})
			}
		}
	}

	if len(authorized) == 0 {
		return nil, nil, nil, "无权访问：当前群组或 Telegram 账号未绑定到该 Bot 下的任何已启用车队。"
	}

	hint := strings.TrimSpace(nameHint)
	if hint != "" {
		var filtered []candidate
		for _, c := range authorized {
			if strings.EqualFold(c.cp.Name, hint) {
				filtered = append(filtered, c)
			}
		}
		if len(filtered) == 0 {
			return nil, nil, nil, "未在你已授权的车队中找到名为「" + hint + "」的车队。"
		}
		authorized = filtered
	}

	if len(authorized) > 1 {
		names := make([]string, 0, len(authorized))
		for _, c := range authorized {
			names = append(names, c.cp.Name)
		}
		return nil, nil, nil, "你已授权多个车队，请在指令后指定车队名：" + strings.Join(names, " / ")
	}

	sel := authorized[0]
	return &sel.cp, sel.cfg, sel.member, ""
}

// HandleCommandText 处理单条 Telegram 指令（带上下文与 chatType）。
func (n *Notifier) HandleCommandText(ctx context.Context, botToken, chatID, chatType, fromID, rawText string) string {
	if ctx == nil || ctx.Err() != nil {
		return ""
	}
	fields := strings.Fields(strings.TrimSpace(rawText))
	if len(fields) == 0 {
		return ""
	}
	cmd := strings.ToLower(fields[0])
	if idx := strings.IndexByte(cmd, '@'); idx > 0 {
		cmd = cmd[:idx]
	}
	args := fields[1:]
	isPrivate := strings.EqualFold(strings.TrimSpace(chatType), "private")

	switch cmd {
	case "/help", "/start":
		return strings.Join([]string{
			"📖 <b>AGY Scout · 指令手册</b>",
			"<blockquote>",
			"• <code>/status [车队名]</code> — 双池 5h/7d/30d 水位、重置倒计时与规则状态",
			"• <code>/me [车队名]</code> — 查看个人绑定额度与规则进度",
			"• <code>/members [车队名]</code> — 查看成员在线状态与设备数",
			"• <code>/official &lt;g|c&gt; &lt;5h|7d&gt; &lt;0-100&gt; [车队名]</code> — 录入官方剩余%",
			"• <code>/digest [车队名]</code> — 获取今日汇总简报",
			"• <code>/mute &lt;30m|2h|24h|off&gt; [车队名]</code> — 管理员静音控制",
			"</blockquote>",
		}, "\n")

	case "/status":
		cp, _, _, errMsg := n.resolveAuthorizedCarpool(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "))
		if errMsg != "" {
			return tgEsc(errMsg)
		}
		rep, err := n.engine.EvaluateCarpoolContext(ctx, cp.ID, "7d")
		if err != nil {
			return "获取状态失败: " + tgEsc(err.Error())
		}
		nowUTC := time.Now().UTC()
		var b strings.Builder
		planSuffix := ""
		if strings.TrimSpace(rep.ResolvedPlanName) != "" {
			planSuffix = fmt.Sprintf(" · ✦ <i>%s</i>", tgEsc(strings.TrimSpace(rep.ResolvedPlanName)))
		}
		b.WriteString(fmt.Sprintf("📈 <b>AGY Scout · 实时水位</b>\n车队：<code>%s</code>%s\n", tgEsc(cp.Name), planSuffix))
		b.WriteString("<blockquote>")
		for idx, pool := range []string{pricing.PoolGemini, pricing.PoolClaudeGPT} {
			if idx > 0 {
				b.WriteString("\n")
			}
			poolDot := "🔵"
			if pool == pricing.PoolClaudeGPT {
				poolDot = "🟠"
			}
			b.WriteString(fmt.Sprintf("%s <b>%s</b>\n", poolDot, tgEsc(pricing.PoolDisplayName(pool))))
			for _, wk := range []string{"5h", "7d", "30d"} {
				p := rep.AllPoolSummaries[pool][wk]
				remPct := p.RemainingPct
				if p.HasOfficialSnapshot {
					remPct = p.OfficialRemainingPct
				}
				line := fmt.Sprintf("  <b>%s</b> <code>%s</code> <b>%.1f%%</b> · <code>$%.2f/$%.2f</code>",
					tgEsc(wk), tgProgressBar(remPct, 8), remPct, p.SpentUSD, p.EffectiveCapUSD)
				if p.HasOfficialSnapshot {
					line += " (官方)"
				}
				if p.ResetTime != "" {
					cd, abs := tgFormatCountdownCN(p.ResetTime, nowUTC, n.loc)
					if abs != "" {
						line += fmt.Sprintf("\n     ⏱ %s (%s)", tgEsc(cd), tgEsc(abs))
					} else if cd != "" {
						line += fmt.Sprintf("\n     ⏱ %s", tgEsc(cd))
					}
				}
				b.WriteString(line + "\n")
			}
		}
		b.WriteString("</blockquote>\n")
		b.WriteString("\n👥 <b>成员消耗与规则</b>\n")
		for _, m := range rep.Members {
			b.WriteString(fmt.Sprintf("• <b>%s</b> (%s) · <code>$%.2f</code>\n",
				tgEsc(m.Member.Name), tgOnlineBadge(m.Member.LastHeartbeatAt, nowUTC), m.TotalSpent))
			for _, rs := range m.RuleStatuses {
				rIcon, _ := tgSeverityMeta(rs.Status)
				b.WriteString(fmt.Sprintf("   └ %s %s: <code>%.1f%%</code> [%s]\n",
					rIcon, tgEsc(rs.Name), rs.UsedPct, tgEsc(rs.Status)))
			}
		}
		return b.String()

	case "/me":
		cp, _, member, errMsg := n.resolveAuthorizedCarpool(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "))
		if errMsg != "" {
			return tgEsc(errMsg)
		}
		if member == nil {
			return "你的 Telegram ID (" + tgEsc(fromID) + ") 尚未绑定到该车队的已启用成员。"
		}
		rep, err := n.engine.EvaluateCarpoolContext(ctx, cp.ID, "7d")
		if err != nil {
			return "评估失败: " + tgEsc(err.Error())
		}
		for _, me := range rep.Members {
			if me.Member.ID == member.ID {
				var b strings.Builder
				b.WriteString(fmt.Sprintf("👤 <b>%s · 个人额度</b>\n车队：<code>%s</code>\n", tgEsc(member.Name), tgEsc(cp.Name)))
				b.WriteString("<blockquote>")
				for _, q := range me.Quotas {
					b.WriteString(fmt.Sprintf("• <b>%s %s</b> · <code>$%.2f / $%.2f</code>\n   <code>%s</code> 已用 <b>%.1f%%</b>\n",
						tgEsc(pricing.PoolDisplayName(q.Pool)), tgEsc(q.WindowKey), q.SpentUSD, q.CapUSD, tgProgressBar(q.UsedPct, 10), q.UsedPct))
				}
				b.WriteString("</blockquote>")
				if len(me.RuleStatuses) > 0 {
					b.WriteString("\n🛡️ <b>规则状态</b>\n")
					for _, rs := range me.RuleStatuses {
						rIcon, _ := tgSeverityMeta(rs.Status)
						b.WriteString(fmt.Sprintf("• %s %s: <code>%.1f%%</code> [%s]\n",
							rIcon, tgEsc(rs.Name), rs.UsedPct, tgEsc(rs.Status)))
					}
				}
				return b.String()
			}
		}
		return "未找到成员统计数据。"

	case "/members":
		cp, _, _, errMsg := n.resolveAuthorizedCarpool(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "))
		if errMsg != "" {
			return tgEsc(errMsg)
		}
		members, err := n.store.ListMembersContext(ctx, cp.ID)
		if err != nil {
			return "读取成员失败: " + tgEsc(err.Error())
		}
		nowUTC := time.Now().UTC()
		var b strings.Builder
		b.WriteString(fmt.Sprintf("👥 <b>%s · 成员列表 (%d)</b>\n<blockquote>", tgEsc(cp.Name), len(members)))
		for _, m := range members {
			b.WriteString(fmt.Sprintf("• <b>%s</b> (<code>%s</code>)\n   %s · 设备 %d · 匹配 %s\n",
				tgEsc(m.Name), tgEsc(m.Email), tgOnlineBadge(m.LastHeartbeatAt, nowUTC), m.DeviceCount, tgEsc(m.AccountMatchStatus)))
		}
		b.WriteString("</blockquote>")
		return b.String()

	case "/official":
		if len(args) < 3 {
			return "用法: <code>/official &lt;g|c&gt; &lt;5h|7d&gt; &lt;0-100&gt; [车队名]</code>"
		}
		poolArg := strings.ToLower(args[0])
		winArg := strings.ToLower(args[1])
		pct, err := strconv.ParseFloat(args[2], 64)
		if err != nil || pct < 0 || pct > 100 {
			return "剩余百分比需为 0–100 之间的数字。"
		}
		var bucket string
		switch {
		case (poolArg == "gemini" || poolArg == "g") && winArg == "5h":
			bucket = "gemini-5h"
		case (poolArg == "gemini" || poolArg == "g") && winArg == "7d":
			bucket = "gemini-weekly"
		case (poolArg == "c" || poolArg == "3p" || poolArg == "claude" || poolArg == "claude_gpt") && winArg == "5h":
			bucket = "3p-5h"
		case (poolArg == "c" || poolArg == "3p" || poolArg == "claude" || poolArg == "claude_gpt") && winArg == "7d":
			bucket = "3p-weekly"
		default:
			return "参数无效，池子支持 g/c（兼容 gemini/claude/3p），窗口支持 5h/7d。"
		}
		cp, cfg, member, errMsg := n.resolveAuthorizedCarpool(ctx, botToken, chatID, chatType, fromID, strings.Join(args[3:], " "))
		if errMsg != "" {
			return tgEsc(errMsg)
		}
		authorizedWriter := (chatID != "" && (chatID == strings.TrimSpace(cfg.AdminChatID) || chatID == strings.TrimSpace(cfg.GroupChatID))) ||
			(isPrivate && member != nil && member.Enabled)
		if !authorizedWriter {
			return "无权录入该车队官方余量。"
		}
		if ctx.Err() != nil {
			return ""
		}
		var reporterID int64
		if member != nil {
			reporterID = member.ID
		}
		if err := n.store.UpsertQuotaSnapshotContext(ctx, cp.ID, scanner.OfficialQuotaRecord{
			BucketID:          bucket,
			RemainingFraction: pct / 100.0,
			ObservedAt:        time.Now().UTC().Format(time.RFC3339Nano),
		}, storage.QuotaSourceTG, reporterID); err != nil {
			return "写入快照失败: " + tgEsc(err.Error())
		}
		if n.engine != nil {
			n.engine.TriggerAsyncCheck(cp.ID)
		}
		return fmt.Sprintf("✅ <b>已录入官方余量</b>\n车队：<code>%s</code>\n<blockquote>桶位：<code>%s</code>\n官方剩余：<b>%.1f%%</b> <code>%s</code>\n来源：<code>tg</code> · 已触发额度评估</blockquote>",
			tgEsc(cp.Name), tgEsc(bucket), pct, tgProgressBar(pct, 10))

	case "/digest":
		cp, _, _, errMsg := n.resolveAuthorizedCarpool(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "))
		if errMsg != "" {
			return tgEsc(errMsg)
		}
		txt, err := n.FormatDigestTextContext(ctx, cp.ID)
		if err != nil {
			return "生成日报失败: " + tgEsc(err.Error())
		}
		return txt

	case "/mute":
		if len(args) < 1 {
			return "用法: <code>/mute &lt;30m|2h|24h|off&gt; [车队名]</code>"
		}
		cp, cfg, member, errMsg := n.resolveAuthorizedCarpool(ctx, botToken, chatID, chatType, fromID, strings.Join(args[1:], " "))
		if errMsg != "" {
			return tgEsc(errMsg)
		}
		isAdmin := (chatID != "" && chatID == strings.TrimSpace(cfg.AdminChatID)) ||
			(fromID != "" && fromID == strings.TrimSpace(cfg.AdminChatID)) ||
			(member != nil && member.Enabled && member.Role == storage.RoleAdmin)
		if !isAdmin {
			return "仅已启用的车队管理员可执行静音指令。"
		}
		durStr := strings.ToLower(strings.TrimSpace(args[0]))
		var d time.Duration
		switch durStr {
		case "off":
			if ctx.Err() != nil {
				return ""
			}
			if err := n.store.UpdateTelegramMutedUntilContext(ctx, cp.ID, ""); err != nil {
				return "解除静音失败: " + tgEsc(err.Error())
			}
			return fmt.Sprintf("🔔 <b>已解除告警静音</b>\n车队：<code>%s</code>", tgEsc(cp.Name))
		case "30m":
			d = 30 * time.Minute
		case "2h":
			d = 2 * time.Hour
		case "24h":
			d = 24 * time.Hour
		default:
			return "无效时长，仅支持预设值：30m / 2h / 24h / off。"
		}
		if ctx.Err() != nil {
			return ""
		}
		until := time.Now().UTC().Add(d)
		if err := n.store.UpdateTelegramMutedUntilContext(ctx, cp.ID, until.Format(time.RFC3339)); err != nil {
			return "保存静音配置失败: " + tgEsc(err.Error())
		}
		return fmt.Sprintf("🔇 <b>已静音告警 %s</b>\n车队：<code>%s</code> · 至 <code>%s</code>",
			tgEsc(durStr), tgEsc(cp.Name), tgEsc(until.In(n.loc).Format("01-02 15:04")))

	default:
		return "未知指令，发送 /help 查看可用命令。"
	}
}

func (n *Notifier) handleCommand(ctx context.Context, botToken string, msg *tgMessage) {
	if ctx.Err() != nil {
		return
	}
	chatID := strconv.FormatInt(msg.Chat.ID, 10)
	fromID := strconv.FormatInt(msg.From.ID, 10)
	reply := n.HandleCommandText(ctx, botToken, chatID, msg.Chat.Type, fromID, msg.Text)
	if reply != "" && ctx.Err() == nil {
		_ = n.SendMessageContext(ctx, botToken, chatID, reply)
	}
}

func selectChats(cfg *storage.TelegramConfig, target string) []string {
	if cfg == nil {
		return nil
	}
	admin := strings.TrimSpace(cfg.AdminChatID)
	group := strings.TrimSpace(cfg.GroupChatID)
	var out []string
	add := func(id string) {
		if id == "" {
			return
		}
		for _, e := range out {
			if e == id {
				return
			}
		}
		out = append(out, id)
	}
	switch target {
	case "none":
		return nil
	case "admin":
		add(admin)
	case "group":
		add(group)
	case "both":
		add(admin)
		add(group)
	}
	return out
}
