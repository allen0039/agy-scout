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

type botUsernameEntry struct {
	username  string
	expiresAt time.Time
}

type bindFailEntry struct {
	count   int
	resetAt time.Time
}

const (
	botUsernameCacheTTL = 6 * time.Hour
	bindMaxFailures     = 5
	bindFailWindow      = 15 * time.Minute
)

// Notifier 管理 Telegram Bot API 发送、多车队共享 bot_token 去重长轮询与每日定时日报。
type Notifier struct {
	store      *storage.ServerStore
	engine     *guard.Engine
	loc        *time.Location
	httpClient *http.Client
	apiBase    string

	mu           sync.Mutex
	pollers      map[string]*pollerHandle
	rootCtx      context.Context
	botUserCache map[string]botUsernameEntry
	bindFails    map[string]*bindFailEntry
	cbCooldowns  map[string]time.Time
}

// New 创建 Telegram 通知器。
func New(store *storage.ServerStore, engine *guard.Engine, loc *time.Location) *Notifier {
	if loc == nil {
		loc = guard.DefaultLocation()
	}
	return &Notifier{
		store:        store,
		engine:       engine,
		loc:          loc,
		httpClient:   &http.Client{Timeout: 35 * time.Second},
		apiBase:      defaultTelegramAPIBase,
		pollers:      make(map[string]*pollerHandle),
		botUserCache: make(map[string]botUsernameEntry),
		bindFails:    make(map[string]*bindFailEntry),
		cbCooldowns:  make(map[string]time.Time),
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

// SendAlert 实现 guard.AlertDispatcher，内部委托给 SendAlertWithReceipts。
func (n *Notifier) SendAlert(alert guard.PendingAlert) (sent bool, skipped bool, err error) {
	sentChats, skipped, err := n.SendAlertWithReceipts(alert)
	return len(sentChats) > 0, skipped, err
}

// SendAlertWithReceipts 实现 guard.ReceiptAlertDispatcher，返回实际成功投递的 chat_id 列表。
func (n *Notifier) SendAlertWithReceipts(alert guard.PendingAlert) (sentChats []string, skipped bool, err error) {
	cfg, err := n.store.GetTelegramConfigRaw(alert.CarpoolID)
	if err != nil {
		return nil, false, err
	}
	target := cfg.NotifyWarnTarget
	if alert.Severity == "critical" {
		target = cfg.NotifyCriticalTarget
	}
	chats := selectChats(cfg, target)
	tok := resolveEffectiveToken(cfg)
	if !cfg.Enabled || tok == "" || len(chats) == 0 {
		return nil, true, nil
	}

	ctx := context.Background()
	n.mu.Lock()
	if n.rootCtx != nil {
		ctx = n.rootCtx
	}
	n.mu.Unlock()
	if ctx.Err() != nil {
		return nil, false, ctx.Err()
	}

	nowUTC := time.Now().UTC()
	text := formatAlertHTML(alert, nowUTC.In(n.loc))
	isMuted := isTimestampFuture(cfg.MutedUntil, nowUTC)
	adminChat := strings.TrimSpace(cfg.AdminChatID)
	var lastErr error
	for _, cid := range chats {
		if ctx.Err() != nil {
			lastErr = ctx.Err()
			break
		}
		isAdminChat := adminChat != "" && cid == adminChat
		markup := n.buildTeamAlertMarkup(tok, alert.CarpoolID, isAdminChat, isMuted)
		if sendErr := n.SendMessageWithMarkupContext(ctx, tok, cid, text, markup); sendErr != nil {
			lastErr = sendErr
		} else {
			sentChats = append(sentChats, cid)
		}
	}
	if len(sentChats) == 0 {
		if lastErr != nil {
			return nil, false, lastErr
		}
		return nil, true, nil
	}
	return sentChats, false, nil
}

// SendPersonalAlert 实现 guard.PersonalAlertDispatcher，向单个已绑定成员发送个人 DM 告警。
func (n *Notifier) SendPersonalAlert(member storage.Member, alert guard.PendingAlert) (sent bool, skipped bool, err error) {
	uid := strings.TrimSpace(member.TGUserID)
	if !member.Enabled || uid == "" {
		return false, true, nil
	}
	cfg, err := n.store.GetTelegramConfigRaw(alert.CarpoolID)
	if err != nil {
		return false, false, err
	}
	tok := resolveEffectiveToken(cfg)
	if !cfg.Enabled || tok == "" {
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
	nowUTC := time.Now().UTC()
	text := formatPersonalAlertHTML(alert, nowUTC.In(n.loc))
	markup := buildPersonalPushMarkup(alert.CarpoolID, isTimestampFuture(member.TGMutedUntil, nowUTC))
	if sendErr := n.SendMessageWithMarkupContext(ctx, tok, uid, text, markup); sendErr != nil {
		return false, false, sendErr
	}
	return true, false, nil
}

// GetBotUsername 通过 Telegram getMe 查询并缓存 6 小时 Bot 用户名（错误自动脱敏 Token）。
func (n *Notifier) GetBotUsername(ctx context.Context, carpoolID int64) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cfg, err := n.store.GetTelegramConfigRawContext(ctx, carpoolID)
	if err != nil {
		return "", err
	}
	tok := resolveEffectiveToken(cfg)
	if tok == "" {
		return "", nil
	}
	return n.fetchBotUsernameByToken(ctx, tok)
}

func (n *Notifier) fetchBotUsernameByToken(ctx context.Context, tok string) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return "", nil
	}
	now := time.Now().UTC()
	n.mu.Lock()
	if entry, ok := n.botUserCache[tok]; ok && entry.expiresAt.After(now) {
		u := entry.username
		n.mu.Unlock()
		return u, nil
	}
	n.mu.Unlock()

	url := fmt.Sprintf("%s/bot%s/getMe", n.apiBase, tok)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", redactTokenError(err, tok)
	}
	resp, err := n.httpClient.Do(req)
	if err != nil {
		return "", redactTokenError(err, tok)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return "", redactTokenError(fmt.Errorf("getMe status %d: %s", resp.StatusCode, strings.TrimSpace(string(raw))), tok)
	}
	var parsed struct {
		OK     bool `json:"ok"`
		Result struct {
			Username string `json:"username"`
		} `json:"result"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&parsed); err != nil {
		return "", redactTokenError(err, tok)
	}
	username := strings.TrimPrefix(strings.TrimSpace(parsed.Result.Username), "@")
	if !parsed.OK || username == "" {
		return "", errors.New("getMe 未返回有效 username")
	}
	n.mu.Lock()
	if n.botUserCache == nil {
		n.botUserCache = make(map[string]botUsernameEntry)
	}
	n.botUserCache[tok] = botUsernameEntry{username: username, expiresAt: now.Add(botUsernameCacheTTL)}
	n.mu.Unlock()
	return username, nil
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
	testMarkup := buildTestMessageMarkup(carpoolID)
	var lastErr error
	sent := 0
	for _, cid := range chats {
		if err := ctx.Err(); err != nil {
			lastErr = err
			break
		}
		if err := n.SendMessageWithMarkupContext(ctx, tok, cid, msg, testMarkup); err != nil {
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
	adminChat := strings.TrimSpace(cfg.AdminChatID)
	var lastErr error
	for _, cid := range chats {
		if err := ctx.Err(); err != nil {
			lastErr = err
			break
		}
		isAdminChat := adminChat != "" && cid == adminChat
		markup := n.buildTeamDigestPushMarkup(tok, carpoolID, isAdminChat)
		if err := n.SendMessageWithMarkupContext(ctx, tok, cid, text, markup); err != nil {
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

	planSuffix := ""
	if strings.TrimSpace(rep.ResolvedPlanName) != "" {
		planSuffix = fmt.Sprintf(" · ✦ <i>%s</i>", tgEsc(strings.TrimSpace(rep.ResolvedPlanName)))
	}

	sections := make([]string, 0, 5)
	sections = append(sections, fmt.Sprintf("📊 <b>AGY Scout · 每日简报</b>\n车队 <b>%s</b>%s · %s",
		tgEsc(rep.Carpool.Name), planSuffix, dateStr))
	sections = append(sections, "🌊 <b>共享池水位</b>\n"+
		tgRenderSharedPoolsCard(rep.Pools, rep.AllPoolSummaries, true, nowUTC, n.loc))

	totalToday := 0.0
	for _, m := range rep.Members {
		totalToday += m.TotalSpent
	}
	var rank strings.Builder
	rank.WriteString(fmt.Sprintf("🏆 <b>今日消费排行</b> · 合计 <b>%s</b>", tgFormatUSD(totalToday)))
	if len(rep.Members) == 0 {
		rank.WriteString("\n<blockquote>• 暂无成员用量记录</blockquote>")
	} else {
		topEnd := min(3, len(rep.Members))
		topLines := make([]string, 0, topEnd)
		for i := 0; i < topEnd; i++ {
			m := rep.Members[i]
			share := 0.0
			if totalToday > 0 {
				share = (m.TotalSpent / totalToday) * 100.0
			}
			topLines = append(topLines, fmt.Sprintf("%s <b>%s</b> · <b>%s</b> (%.1f%%)\n   G %s · C %s",
				tgRankMedal(i), tgEsc(m.Member.Name), tgFormatUSD(m.TotalSpent), share,
				tgFormatUSD(m.GeminiSpent), tgFormatUSD(m.ClaudeSpent)))
		}
		rank.WriteString("\n<blockquote>" + strings.Join(topLines, "\n") + "</blockquote>")

		if len(rep.Members) > 3 {
			endIdx := len(rep.Members)
			if endIdx > 10 {
				endIdx = 10
			}
			restTotal := 0.0
			for i := 3; i < endIdx; i++ {
				restTotal += rep.Members[i].TotalSpent
			}
			var exp strings.Builder
			restCount := endIdx - 3
			exp.WriteString(fmt.Sprintf("📎 <b>其余 %d 位成员</b> <i>（点击展开）</i>\n<blockquote expandable>", restCount))
			exp.WriteString(fmt.Sprintf("\n第 4–%d 名合计 %s · 点击查看明细", endIdx, tgFormatUSD(restTotal)))
			exp.WriteString("\n" + tgDivider)
			for i := 3; i < endIdx; i++ {
				m := rep.Members[i]
				share := 0.0
				if totalToday > 0 {
					share = (m.TotalSpent / totalToday) * 100.0
				}
				exp.WriteString(fmt.Sprintf("\n%s <b>%s</b> · %s (%.1f%%) · G %s / C %s",
					tgRankMedal(i), tgEsc(m.Member.Name), tgFormatUSD(m.TotalSpent), share,
					tgFormatUSD(m.GeminiSpent), tgFormatUSD(m.ClaudeSpent)))
			}
			exp.WriteString("</blockquote>")
			rank.WriteString("\n" + exp.String())
		}
	}
	sections = append(sections, rank.String())

	if len(rep.UnconfiguredModels) > 0 {
		escaped := make([]string, 0, len(rep.UnconfiguredModels))
		for _, m := range rep.UnconfiguredModels {
			escaped = append(escaped, "<code>"+tgEsc(m)+"</code>")
		}
		sections = append(sections, "🧩 未定价模型："+strings.Join(escaped, ", "))
	}

	sections = append(sections, "<i>💡 发送 /status 查看实时水位 · /me 查看个人额度</i>")
	return strings.Join(sections, "\n\n"), nil
}

// FormatPersonalDigestText 生成仅含该成员个人消费/配额与共享池剩余水位的隐私日报（绝不泄露他人信息）。
func (n *Notifier) FormatPersonalDigestText(rep *guard.EvaluationReport, member storage.Member, nowUTC time.Time) string {
	dateStr := nowUTC.In(n.loc).Format("2006-01-02")
	// 隐私：个人简报的套餐标签只能来源于车队配置的静态元数据，
	// 绝不能使用 rep.ResolvedPlanName —— 它可能由团队聚合消费推算得出，
	// 从而在官方快照前泄露其他成员的消费下界。
	planSuffix := ""
	if configuredPlan := strings.TrimSpace(rep.Carpool.PlanName); configuredPlan != "" {
		planSuffix = fmt.Sprintf(" · ✦ <i>%s</i>", tgEsc(configuredPlan))
	}
	sections := make([]string, 0, 6)
	sections = append(sections, fmt.Sprintf("📬 <b>AGY Scout · 个人每日简报</b>\n车队 <b>%s</b>%s · 成员 <b>%s</b> · %s",
		tgEsc(rep.Carpool.Name), planSuffix, tgEsc(member.Name), dateStr))

	var targetEval *guard.MemberEvaluation
	for i := range rep.Members {
		if rep.Members[i].Member.ID == member.ID {
			targetEval = &rep.Members[i]
			break
		}
	}
	var expandableBlock string
	if targetEval != nil {
		sections = append(sections, tgRenderSpendCard("今日消费", targetEval.TotalSpent, targetEval.GeminiSpent, targetEval.ClaudeSpent, targetEval.TopModels))
		activeBlock, alertRulesBlock, expBlock := tgRenderMemberQuotaAndRules(targetEval)
		expandableBlock = expBlock
		if activeBlock != "" {
			sections = append(sections, activeBlock)
		}
		if alertRulesBlock != "" {
			sections = append(sections, alertRulesBlock)
		}
	}
	sections = append(sections, "🌊 <b>共享池剩余水位</b>\n"+
		tgRenderSharedPoolsCard(rep.Pools, rep.AllPoolSummaries, false, nowUTC, n.loc))
	if expandableBlock != "" {
		sections = append(sections, expandableBlock)
	}
	sections = append(sections, "<i>💡 发送 /me 查看详情 · /notify 管理个人推送</i>")
	return strings.Join(sections, "\n\n")
}

// SendPersonalDigests 向车队内开启个人日报且未静音的已绑定成员发送隐私个人日报（独立于团队日报开关）。
func (n *Notifier) SendPersonalDigests(ctx context.Context, carpoolID int64, nowUTC time.Time) {
	if ctx == nil || ctx.Err() != nil {
		return
	}
	cfg, err := n.store.GetTelegramConfigRawContext(ctx, carpoolID)
	if err != nil || !cfg.Enabled {
		return
	}
	tok := resolveEffectiveToken(cfg)
	if tok == "" {
		return
	}
	members, err := n.store.ListMembersContext(ctx, carpoolID)
	if err != nil || len(members) == 0 {
		return
	}
	var targets []storage.Member
	for _, m := range members {
		uid := strings.TrimSpace(m.TGUserID)
		if !m.Enabled || uid == "" || !m.TGNotifyDigest {
			continue
		}
		if strings.TrimSpace(m.TGMutedUntil) != "" {
			if until, pErr := time.Parse(time.RFC3339, strings.TrimSpace(m.TGMutedUntil)); pErr == nil && until.After(nowUTC) {
				continue
			}
		}
		targets = append(targets, m)
	}
	if len(targets) == 0 {
		return
	}
	rep, err := n.engine.EvaluateCarpoolContext(ctx, carpoolID, "today")
	if err != nil || rep == nil {
		return
	}
	dateStr := nowUTC.In(n.loc).Format("2006-01-02")
	for _, m := range targets {
		if ctx.Err() != nil {
			return
		}
		uid := strings.TrimSpace(m.TGUserID)
		text := n.FormatPersonalDigestText(rep, m, nowUTC)
		plainText := tgSanitizeAlertLog(text)
		ruleKey := fmt.Sprintf("personal_digest:%d:%s", m.ID, dateStr)
		claimID, claimed, cErr := n.store.TryClaimAlertEventContext(ctx, storage.AlertEvent{
			CarpoolID:  carpoolID,
			MemberID:   m.ID,
			RuleKey:    ruleKey,
			Severity:   "info",
			Title:      "个人每日简报",
			Message:    plainText,
			TargetChat: "dm:" + uid,
			SentAt:     nowUTC.Format(time.RFC3339Nano),
		}, nowUTC.Add(-20*time.Hour))
		if cErr != nil || !claimed {
			continue
		}
		if sErr := n.SendMessageWithMarkupContext(ctx, tok, uid, text, buildPersonalPushMarkup(carpoolID, false)); sErr != nil {
			relCtx, relCancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = n.store.ReleaseAlertClaimContext(relCtx, carpoolID, claimID)
			relCancel()
		}
	}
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
		if err != nil || !cfg.Enabled {
			continue
		}
		if localNow.Hour() != cfg.DigestHour {
			continue
		}
		if cfg.DigestEnabled && cfg.NotifyDigestTarget != "none" {
			_ = n.SendDigest(ctx, cp.ID, false)
		}
		if resolveEffectiveToken(cfg) != "" {
			n.SendPersonalDigests(ctx, cp.ID, nowUTC)
		}
	}
}

func (n *Notifier) SendMessageContext(ctx context.Context, botToken, chatID, text string) error {
	return n.SendMessageWithMarkupContext(ctx, botToken, chatID, text, nil)
}

func (n *Notifier) SendMessageWithMarkupContext(ctx context.Context, botToken, chatID, text string, replyMarkup any) error {
	if ctx == nil {
		return errors.New("缺少请求上下文")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	status, rawBody, err := n.postSendMessageWithMarkup(ctx, botToken, chatID, text, "HTML", replyMarkup)
	if err != nil {
		return err
	}
	if status == http.StatusOK {
		return nil
	}
	if status == http.StatusBadRequest && strings.Contains(strings.ToLower(rawBody), "parse entities") {
		plain := tgStripHTML(text)
		status2, rawBody2, err2 := n.postSendMessageWithMarkup(ctx, botToken, chatID, plain, "", replyMarkup)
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

func (n *Notifier) postSendMessageWithMarkup(ctx context.Context, botToken, chatID, text, parseMode string, replyMarkup any) (int, string, error) {
	url := fmt.Sprintf("%s/bot%s/sendMessage", n.apiBase, botToken)
	payload := map[string]any{
		"chat_id":                  chatID,
		"text":                     text,
		"disable_web_page_preview": true,
	}
	if parseMode != "" {
		payload["parse_mode"] = parseMode
	}
	if replyMarkup != nil {
		payload["reply_markup"] = replyMarkup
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

func (n *Notifier) answerCallbackQuery(ctx context.Context, botToken, callbackID, text string) error {
	url := fmt.Sprintf("%s/bot%s/answerCallbackQuery", n.apiBase, botToken)
	payload := map[string]any{
		"callback_query_id": callbackID,
	}
	if strings.TrimSpace(text) != "" {
		payload["text"] = text
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return redactTokenError(err, botToken)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := n.httpClient.Do(req)
	if err != nil {
		return redactTokenError(err, botToken)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return nil
}

func (n *Notifier) editMessageText(ctx context.Context, botToken, chatID string, messageID int64, text string, replyMarkup any) error {
	status, rawBody, err := n.postEditMessageText(ctx, botToken, chatID, messageID, text, "HTML", replyMarkup)
	if err != nil {
		return err
	}
	if status == http.StatusOK {
		return nil
	}
	if status == http.StatusBadRequest && strings.Contains(strings.ToLower(rawBody), "message is not modified") {
		return nil
	}
	if status == http.StatusBadRequest && strings.Contains(strings.ToLower(rawBody), "parse entities") {
		plain := tgStripHTML(text)
		status2, rawBody2, err2 := n.postEditMessageText(ctx, botToken, chatID, messageID, plain, "", replyMarkup)
		if err2 != nil {
			return err2
		}
		if status2 == http.StatusOK {
			return nil
		}
		return redactTokenError(fmt.Errorf("editMessageText error (%d): %s", status2, strings.TrimSpace(rawBody2)), botToken)
	}
	return redactTokenError(fmt.Errorf("editMessageText error (%d): %s", status, strings.TrimSpace(rawBody)), botToken)
}

func (n *Notifier) postEditMessageText(ctx context.Context, botToken, chatID string, messageID int64, text, parseMode string, replyMarkup any) (int, string, error) {
	url := fmt.Sprintf("%s/bot%s/editMessageText", n.apiBase, botToken)
	payload := map[string]any{
		"chat_id":                  chatID,
		"message_id":               messageID,
		"text":                     text,
		"disable_web_page_preview": true,
	}
	if parseMode != "" {
		payload["parse_mode"] = parseMode
	}
	if replyMarkup != nil {
		payload["reply_markup"] = replyMarkup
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
	UpdateID      int64            `json:"update_id"`
	Message       *tgMessage       `json:"message"`
	CallbackQuery *tgCallbackQuery `json:"callback_query"`
}

type tgCallbackQuery struct {
	ID   string `json:"id"`
	From struct {
		ID int64 `json:"id"`
	} `json:"from"`
	Message *tgMessage `json:"message"`
	Data    string     `json:"data"`
}

type tgMessage struct {
	MessageID int64 `json:"message_id"`
	Chat      struct {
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

	go n.initPollerBotMeta(ctx, botToken)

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
			if u.Message != nil {
				txt := strings.TrimSpace(u.Message.Text)
				if _, mapped := mapPrivateShortcutText(u.Message.Chat.Type, txt); strings.HasPrefix(txt, "/") || mapped {
					n.handleCommand(ctx, botToken, u.Message)
				}
			} else if u.CallbackQuery != nil {
				n.HandleCallbackQuery(ctx, botToken, u.CallbackQuery)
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

func (n *Notifier) listAuthorizedCarpools(ctx context.Context, botToken, chatID, chatType, fromID string) ([]authorizedCarpool, string) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, "请求已取消。"
	}
	if strings.TrimSpace(botToken) == "" {
		return nil, "无效的 Bot 凭据。"
	}
	cps, err := n.store.ListCarpoolsContext(ctx)
	if err != nil || len(cps) == 0 {
		return nil, "当前无可用车队。"
	}

	isPrivate := strings.EqualFold(strings.TrimSpace(chatType), "private")
	var authorized []authorizedCarpool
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
				authorized = append(authorized, authorizedCarpool{cp: cp, cfg: cfg, member: boundMember})
			}
		} else {
			// 非私聊（group/supergroup/channel）：必须当前群组本身已绑定该车队，严禁凭发送者私权跨群泄露数据
			if chatMatched {
				authorized = append(authorized, authorizedCarpool{cp: cp, cfg: cfg, member: boundMember})
			}
		}
	}
	if len(authorized) == 0 {
		return nil, "无权访问：当前群组或 Telegram 账号未绑定到该 Bot 下的任何已启用车队。"
	}
	return authorized, ""
}

// resolveAuthorizedCarpool 严格按 Chat.Type 限制回复受众并隔离跨车队权限（返回的错误消息为纯文本，输出需由调用方 tgEsc）。
func (n *Notifier) resolveAuthorizedCarpool(ctx context.Context, botToken, chatID, chatType, fromID, nameHint string) (*storage.Carpool, *storage.TelegramConfig, *storage.Member, string) {
	authorized, errMsg := n.listAuthorizedCarpools(ctx, botToken, chatID, chatType, fromID)
	if errMsg != "" {
		return nil, nil, nil, errMsg
	}

	hint := strings.TrimSpace(nameHint)
	if hint != "" {
		var filtered []authorizedCarpool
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

// resolveAuthorizedCarpoolWithPicker 解析授权车队；多车队未指定车队名时返回已转义纯文本提示（不含 <b>）与内联车队选择器。
func (n *Notifier) resolveAuthorizedCarpoolWithPicker(ctx context.Context, botToken, chatID, chatType, fromID, nameHint, pickerView string) (*storage.Carpool, *storage.TelegramConfig, *storage.Member, bool, string, any) {
	authorized, errMsg := n.listAuthorizedCarpools(ctx, botToken, chatID, chatType, fromID)
	if errMsg != "" {
		return nil, nil, nil, false, tgEsc(errMsg), nil
	}
	multiCarpool := len(authorized) > 1
	candidates := authorized
	if pickerView == "enroll" {
		var bound []authorizedCarpool
		for _, c := range authorized {
			if c.member != nil && c.member.Enabled {
				bound = append(bound, c)
			}
		}
		if len(bound) == 0 {
			return nil, nil, nil, false, tgEsc("你的 Telegram 账号尚未绑定任何已启用的车队成员，请先发送 /bind 绑定。"), nil
		}
		candidates = bound
		multiCarpool = len(bound) > 1
	}

	hint := strings.TrimSpace(nameHint)
	if hint != "" {
		var filtered []authorizedCarpool
		for _, c := range candidates {
			if strings.EqualFold(c.cp.Name, hint) {
				filtered = append(filtered, c)
			}
		}
		if len(filtered) == 0 {
			return nil, nil, nil, multiCarpool, tgEsc("未在你已授权的车队中找到名为「" + hint + "」的车队。"), nil
		}
		candidates = filtered
	}

	if len(candidates) > 1 {
		names := make([]string, 0, len(candidates))
		for _, c := range candidates {
			names = append(names, c.cp.Name)
		}
		return nil, nil, nil, true,
			tgEsc("你已授权多个车队，请点击下方按钮选择，或在指令后指定车队名：" + strings.Join(names, " / ")),
			buildCarpoolPickerMarkup(candidates, pickerView)
	}

	sel := candidates[0]
	return &sel.cp, sel.cfg, sel.member, multiCarpool, "", nil
}

func (n *Notifier) checkBindRateLimit(fromID string) bool {
	if fromID == "" {
		return true
	}
	now := time.Now().UTC()
	n.mu.Lock()
	defer n.mu.Unlock()
	e, ok := n.bindFails[fromID]
	if !ok || !e.resetAt.After(now) {
		return true
	}
	return e.count < bindMaxFailures
}

func (n *Notifier) recordBindFailure(fromID string) {
	if fromID == "" {
		return
	}
	now := time.Now().UTC()
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.bindFails == nil {
		n.bindFails = make(map[string]*bindFailEntry)
	}
	e, ok := n.bindFails[fromID]
	if !ok || !e.resetAt.After(now) {
		n.bindFails[fromID] = &bindFailEntry{count: 1, resetAt: now.Add(bindFailWindow)}
		return
	}
	e.count++
}

func (n *Notifier) clearBindFailure(fromID string) {
	if fromID == "" {
		return
	}
	n.mu.Lock()
	delete(n.bindFails, fromID)
	n.mu.Unlock()
}

func (n *Notifier) listEnabledCarpoolIDsForBot(ctx context.Context, botToken string) []int64 {
	if strings.TrimSpace(botToken) == "" {
		return nil
	}
	cps, err := n.store.ListCarpoolsContext(ctx)
	if err != nil {
		return nil
	}
	var ids []int64
	for _, cp := range cps {
		cfg, cErr := n.store.GetTelegramConfigRawContext(ctx, cp.ID)
		if cErr != nil || !cfg.Enabled {
			continue
		}
		if resolveEffectiveToken(cfg) == botToken {
			ids = append(ids, cp.ID)
		}
	}
	return ids
}

func tgSwitchLabel(on bool) string {
	if on {
		return "✅ 开启"
	}
	return "⏸ 关闭"
}

func (n *Notifier) formatNotifyPanel(cp *storage.Carpool, m *storage.Member, nowUTC time.Time) (string, map[string]any) {
	return n.formatNotifyPanelWithNav(cp, m, nowUTC, false)
}

func (n *Notifier) formatNotifyPanelWithNav(cp *storage.Carpool, m *storage.Member, nowUTC time.Time, multiCarpool bool) (string, map[string]any) {
	muteText := "未静音"
	if strings.TrimSpace(m.TGMutedUntil) != "" {
		if until, err := time.Parse(time.RFC3339, strings.TrimSpace(m.TGMutedUntil)); err == nil && until.After(nowUTC) {
			muteText = "静音至 " + until.In(n.loc).Format("01-02 15:04")
		}
	}
	text := strings.Join([]string{
		"🔔 <b>个人 Telegram 推送设置</b>",
		fmt.Sprintf("车队：<code>%s</code> · 成员：<b>%s</b>", tgEsc(cp.Name), tgEsc(m.Name)),
		"<blockquote>",
		fmt.Sprintf("• 个人告警（配额/规则/离线）：%s", tgSwitchLabel(m.TGNotifyAlerts)),
		fmt.Sprintf("• 个人每日简报（仅含个人数据）：%s", tgSwitchLabel(m.TGNotifyDigest)),
		fmt.Sprintf("• 共享池低水位与重置通知：%s", tgSwitchLabel(m.TGNotifyPoolLow)),
		fmt.Sprintf("• 个人静音状态：<code>%s</code>", tgEsc(muteText)),
		"</blockquote>",
		"<i>点击下方按钮即时切换，也可使用 /notify alerts|digest|pool on|off 或 /notify mute 2h|off</i>",
	}, "\n")

	alertsBtn := "个人告警: 关"
	if m.TGNotifyAlerts {
		alertsBtn = "个人告警: 开"
	}
	digestBtn := "个人日报: 关"
	if m.TGNotifyDigest {
		digestBtn = "个人日报: 开"
	}
	poolBtn := "池低水位: 关"
	if m.TGNotifyPoolLow {
		poolBtn = "池低水位: 开"
	}
	rows := [][]tgInlineButton{
		{
			{Text: alertsBtn, CallbackData: fmt.Sprintf("cb_n:%d:alerts", cp.ID)},
			{Text: digestBtn, CallbackData: fmt.Sprintf("cb_n:%d:digest", cp.ID)},
		},
		{
			{Text: poolBtn, CallbackData: fmt.Sprintf("cb_n:%d:pool", cp.ID)},
			{Text: "静音 2h", CallbackData: fmt.Sprintf("cb_n:%d:mute2h", cp.ID)},
			{Text: "解除静音", CallbackData: fmt.Sprintf("cb_n:%d:unmute", cp.ID)},
		},
		{
			{Text: "👤 我的额度", CallbackData: fmt.Sprintf("cb_v:%d:me", cp.ID)},
			{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_v:%d:status", cp.ID)},
		},
	}
	if multiCarpool {
		rows = append(rows, []tgInlineButton{
			{Text: "🔀 切换车队", CallbackData: "cb_p:notify"},
		})
	}
	return text, map[string]any{"inline_keyboard": rows}
}

func formatHelpText(isPrivate bool) string {
	lines := []string{
		"📖 <b>AGY Scout · 指令手册</b>",
		"<blockquote>",
		"• <code>/bind &lt;绑定码&gt;</code> — 私聊使用客户端生成的一次性绑定码绑定/换绑",
		"• <code>/bind &lt;拼车码&gt; &lt;邮箱&gt;</code> — 私聊首次自助绑定个人推送",
		"• <code>/unbind [车队名]</code> — 私聊解绑个人推送",
		"• <code>/notify [alerts|digest|pool on|off | mute 30m|2h|24h|off] [车队名]</code> — 管理个人推送开关",
		"• <code>/enroll [车队名]</code> — 私聊生成 15 分钟一次性设备授权码（多设备/换机上车）",
		"• <code>/status [车队名]</code> — 双池 5h/7d 水位、30d 累计账单与规则状态",
		"• <code>/me [车队名]</code> — 查看个人绑定额度与规则进度",
		"• <code>/members [车队名]</code> — 查看成员在线状态与设备数",
		"• <code>/official &lt;g|c&gt; &lt;5h|7d&gt; &lt;0-100&gt; [车队名]</code> — 录入官方剩余%（无参可点选）",
		"• <code>/digest [车队名]</code> — 获取今日汇总简报",
		"• <code>/mute &lt;30m|2h|24h|off&gt; [车队名]</code> — 管理员静音控制（无参可点选）",
		"• <code>/menu [hide]</code> — 显示/收起私聊快捷键盘（群聊打开导航面板）",
		"</blockquote>",
	}
	if isPrivate {
		lines = append(lines, "<i>💡 发送 /menu 可唤出底部快捷键盘，发送 /menu hide 可随时收起</i>")
	}
	return strings.Join(lines, "\n")
}

func (n *Notifier) handleCommandWithMarkup(ctx context.Context, botToken, chatID, chatType, fromID, rawText string) (string, any) {
	if ctx == nil || ctx.Err() != nil {
		return "", nil
	}
	if mapped, ok := mapPrivateShortcutText(chatType, rawText); ok {
		rawText = mapped
	}
	fields := strings.Fields(strings.TrimSpace(rawText))
	if len(fields) == 0 {
		return "", nil
	}
	cmd := strings.ToLower(fields[0])
	if idx := strings.IndexByte(cmd, '@'); idx > 0 {
		cmd = cmd[:idx]
	}
	args := fields[1:]
	isPrivate := strings.EqualFold(strings.TrimSpace(chatType), "private")

	// Deep-link /start bind_<token> 与 /start me
	if cmd == "/start" && len(args) == 1 {
		if strings.HasPrefix(args[0], "bind_") {
			tok := strings.TrimSpace(strings.TrimPrefix(args[0], "bind_"))
			if !isPrivate {
				return "出于隐私保护，请在私聊中使用绑定指令。", nil
			}
			return n.handleBindToken(ctx, botToken, fromID, tok)
		}
		if strings.EqualFold(args[0], "me") {
			if !isPrivate {
				return "出于隐私保护，请在私聊中查看个人额度。", nil
			}
			cp, cfg, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, "", "me")
			if errMsg != "" {
				return errMsg, picker
			}
			return n.renderMeCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multi, time.Time{})
		}
	}

	switch cmd {
	case "/start":
		if isPrivate {
			return formatHelpText(true), privateQuickReplyKeyboard()
		}
		authorized, _ := n.listAuthorizedCarpools(ctx, botToken, chatID, chatType, fromID)
		return formatHelpText(false), n.buildHelpMarkup(botToken, authorized, chatID, fromID, false)

	case "/help":
		authorized, _ := n.listAuthorizedCarpools(ctx, botToken, chatID, chatType, fromID)
		return formatHelpText(isPrivate), n.buildHelpMarkup(botToken, authorized, chatID, fromID, isPrivate)

	case "/menu":
		if isPrivate {
			if len(args) >= 1 && (strings.EqualFold(args[0], "hide") || strings.EqualFold(args[0], "off")) {
				return "已收起底部快捷键盘。发送 /menu 可随时重新显示。", removeReplyKeyboard()
			}
			return "⌨️ <b>已开启私聊快捷交互栏</b>\n<blockquote>点击输入框下方按钮即可快速查询额度、水位、简报、推送设置或生成一次性设备授权码。\n点击「🙈 收起键盘」、输入框折叠图标或发送 <code>/menu hide</code> 可随时收起。</blockquote>", privateQuickReplyKeyboard()
		}
		cp, cfg, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "), "status")
		if errMsg != "" {
			return errMsg, picker
		}
		text := fmt.Sprintf("🧭 <b>AGY Scout · 群聊快捷导航</b>\n车队：<code>%s</code>\n<blockquote>点击下方按钮快速查看水位、简报或成员状态（个人额度请点击私聊跳转）。</blockquote>", tgEsc(cp.Name))
		return text, n.buildGroupMenuMarkup(botToken, cp.ID, isAdminCaller(cfg, member, chatID, fromID), multi)

	case "/bind":
		if !isPrivate {
			return "出于隐私保护，请私聊 Bot 发送 /bind 指令进行绑定。", nil
		}
		if len(args) == 1 {
			return n.handleBindToken(ctx, botToken, fromID, args[0])
		}
		if len(args) == 2 {
			if !n.checkBindRateLimit(fromID) {
				return "失败次数过多，请 15 分钟后再试或使用客户端生成的一次性绑定码。", nil
			}
			allowedIDs := n.listEnabledCarpoolIDsForBot(ctx, botToken)
			cp, m, already, err := n.store.BindMemberTGByCarpoolCodeContext(ctx, args[0], args[1], allowedIDs, fromID)
			if err != nil {
				n.recordBindFailure(fromID)
				return "绑定失败: " + tgEsc(err.Error()), nil
			}
			n.clearBindFailure(fromID)
			panelText, markup := n.formatNotifyPanel(cp, m, time.Now().UTC())
			prefix := "✅ <b>绑定成功</b>\n"
			if already {
				prefix = "ℹ️ <b>你已绑定该成员</b>\n"
			}
			return prefix + panelText, markup
		}
		return "用法：\n• <code>/bind &lt;一次性绑定码&gt;</code>\n• <code>/bind &lt;拼车码&gt; &lt;邮箱&gt;</code>", nil

	case "/unbind":
		if !isPrivate {
			return "出于隐私保护，请私聊 Bot 发送 /unbind 解绑。", nil
		}
		cp, _, member, errMsg := n.resolveAuthorizedCarpool(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "))
		if errMsg != "" {
			return tgEsc(errMsg), nil
		}
		if member == nil {
			return "你的 Telegram 账号尚未绑定该车队的任何成员。", nil
		}
		if err := n.store.UnbindMemberTGContext(ctx, cp.ID, member.ID); err != nil {
			return "解绑失败: " + tgEsc(err.Error()), nil
		}
		return fmt.Sprintf("✅ <b>已解除个人推送绑定</b>\n车队：<code>%s</code> · 成员：<b>%s</b>\n已停止向你推送个人告警与个人日报。",
			tgEsc(cp.Name), tgEsc(member.Name)), nil

	case "/notify":
		if !isPrivate {
			return "出于隐私保护，请私聊 Bot 使用 /notify 管理个人推送。", nil
		}
		if len(args) >= 2 {
			sub := strings.ToLower(args[0])
			val := strings.ToLower(args[1])
			nameHint := strings.Join(args[2:], " ")
			if sub == "alerts" || sub == "digest" || sub == "pool" || sub == "mute" {
				cp, _, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, nameHint, "notify")
				if errMsg != "" {
					return errMsg, picker
				}
				if member == nil {
					return "你的 Telegram 账号尚未绑定该车队的已启用成员，请先发送 /bind 绑定。", nil
				}
				a, d, p := member.TGNotifyAlerts, member.TGNotifyDigest, member.TGNotifyPoolLow
				var mutePtr *string
				switch sub {
				case "alerts":
					if val != "on" && val != "off" {
						return "参数仅支持 on 或 off。", nil
					}
					a = val == "on"
				case "digest":
					if val != "on" && val != "off" {
						return "参数仅支持 on 或 off。", nil
					}
					d = val == "on"
				case "pool":
					if val != "on" && val != "off" {
						return "参数仅支持 on 或 off。", nil
					}
					p = val == "on"
				case "mute":
					nowUTC := time.Now().UTC()
					switch val {
					case "off":
						empty := ""
						mutePtr = &empty
					case "30m":
						s := nowUTC.Add(30 * time.Minute).Format(time.RFC3339)
						mutePtr = &s
					case "2h":
						s := nowUTC.Add(2 * time.Hour).Format(time.RFC3339)
						mutePtr = &s
					case "24h":
						s := nowUTC.Add(24 * time.Hour).Format(time.RFC3339)
						mutePtr = &s
					default:
						return "静音时长仅支持：30m / 2h / 24h / off。", nil
					}
				}
				updated, err := n.store.UpdateMemberTGPrefsContext(ctx, cp.ID, member.ID, a, d, p, mutePtr)
				if err != nil {
					return "更新偏好失败: " + tgEsc(err.Error()), nil
				}
				return n.formatNotifyPanelWithNav(cp, updated, time.Now().UTC(), multi)
			}
		}
		cp, _, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "), "notify")
		if errMsg != "" {
			return errMsg, picker
		}
		if member == nil {
			return "你的 Telegram 账号尚未绑定该车队的已启用成员，请先发送 /bind 绑定。", nil
		}
		return n.formatNotifyPanelWithNav(cp, member, time.Now().UTC(), multi)

	case "/enroll":
		if !isPrivate || strings.TrimSpace(chatID) == "" || strings.TrimSpace(fromID) == "" || strings.TrimSpace(chatID) != strings.TrimSpace(fromID) {
			return "出于隐私保护，请私聊 Bot 发送 /enroll 获取一次性设备授权码。", nil
		}
		cp, _, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "), "enroll")
		if errMsg != "" {
			return errMsg, picker
		}
		return n.renderEnrollGrantCard(ctx, cp, member, fromID, multi)

	default:
		return n.handleLegacyCommandWithMarkup(ctx, botToken, chatID, chatType, fromID, cmd, args, isPrivate)
	}
}

func (n *Notifier) renderEnrollGrantCard(ctx context.Context, cp *storage.Carpool, member *storage.Member, fromID string, multiCarpool bool) (string, any) {
	if member == nil || !member.Enabled {
		return "你的 Telegram 账号尚未绑定该车队的已启用成员，请先发送 /bind 绑定。", nil
	}
	res, err := n.store.CreateSelfEnrollGrantContext(ctx, cp.ID, member.ID, storage.SelfEnrollAuth{
		Issuer:         storage.EnrollIssuerTelegram,
		TelegramUserID: fromID,
	}, storage.SelfEnrollTTL)
	if err != nil {
		switch {
		case errors.Is(err, storage.ErrSelfEnrollDisabled):
			return "⛔ 当前车队已关闭成员自助签发授权码，请联系管理员获取。", nil
		case errors.Is(err, storage.ErrCarpoolLocked):
			return "⛔ 该车队已锁车，暂不接受新设备绑定，请联系管理员解锁。", nil
		case errors.Is(err, storage.ErrSelfEnrollRateLimited):
			return "⏳ 授权码签发过于频繁（每小时最多 5 次），请稍后再试。", nil
		case errors.Is(err, storage.ErrMemberDisabled):
			return "⛔ 你的成员账号已被管理员禁用，无法签发授权码。", nil
		case errors.Is(err, storage.ErrTelegramAuthMismatch):
			return "⛔ 你的 Telegram 账号已不再绑定到该成员，无法签发授权码。", nil
		case errors.Is(err, storage.ErrTelegramEnrollUnverified):
			return "⛔ 出于安全保护，通过「拼车码 + 邮箱」或旧版方式绑定的 Telegram 暂不支持直接签发设备授权码。请先在已登录客户端（Orca / Magpie / Cindy）生成一次性绑定码，私聊发送 <code>/bind &lt;绑定码&gt;</code> 完成验证升级，或联系管理员在后台核验绑定。", nil
		default:
			return "签发授权码失败: " + tgEsc(err.Error()), nil
		}
	}
	loc := n.loc
	if loc == nil {
		loc = time.UTC
	}
	limitLabel := "不限"
	if res.MaxMemberDevices > 0 {
		limitLabel = fmt.Sprintf("%d 台", res.MaxMemberDevices)
	}
	lines := []string{
		fmt.Sprintf("🔑 <b>AGY Scout · 新设备一次性授权码</b>\n车队：<code>%s</code> · 成员：<b>%s</b>", tgEsc(cp.Name), tgEsc(member.Name)),
		fmt.Sprintf("<blockquote><code>%s</code></blockquote>", tgEsc(res.EnrollToken)),
		fmt.Sprintf("• 有效期至：<code>%s</code>（15 分钟，单次使用即失效）", tgEsc(res.ExpiresAt.In(loc).Format("01-02 15:04:05"))),
		fmt.Sprintf("• 当前设备：<b>%d</b> / <code>%s</code>", res.DeviceCount, tgEsc(limitLabel)),
	}
	if res.AtDeviceLimit {
		lines = append(lines, "⚠️ <b>提示：你已达单成员设备上限，请先在已登录客户端「我的设备」中解绑一台旧设备后再使用此授权码绑定新设备。</b>")
	}
	lines = append(lines, "<i>生成新码会自动作废之前未使用的自助授权码（不影响管理员签发的授权码），请勿转发给他人。</i>")

	rows := [][]tgInlineButton{
		{
			{Text: "👤 我的额度", CallbackData: fmt.Sprintf("cb_v:%d:me", cp.ID)},
			{Text: "🔄 重新生成", CallbackData: fmt.Sprintf("cb_v:%d:enroll", cp.ID)},
		},
	}
	if multiCarpool {
		rows = append(rows, []tgInlineButton{
			{Text: "🔀 切换车队", CallbackData: "cb_p:enroll"},
		})
	}
	return strings.Join(lines, "\n"), map[string]any{"inline_keyboard": rows}
}

func (n *Notifier) handleBindToken(ctx context.Context, botToken, fromID, rawToken string) (string, any) {
	if !n.checkBindRateLimit(fromID) {
		return "失败次数过多，请 15 分钟后再试。", nil
	}
	trimmed := strings.TrimSpace(rawToken)
	if strings.HasPrefix(strings.ToLower(trimmed), "agys_enr_") {
		return "绑定失败：你输入的是「设备授权码（agys_enr_...）」，仅用于客户端新增或重绑设备，不能用于绑定 Telegram。\n\n请改用 <code>TGB_</code> 开头的 <b>Telegram 一次性绑定码</b>（在已登录客户端的「个人 Telegram 推送」点击「生成绑定链接」，或请管理员在后台点击「签发个人 Telegram 绑定码」），也可以私聊发送 <code>/bind &lt;拼车码&gt; &lt;邮箱&gt;</code>。", nil
	}
	allowedIDs := n.listEnabledCarpoolIDsForBot(ctx, botToken)
	cp, m, err := n.store.ConsumeTGBindTokenContext(ctx, trimmed, allowedIDs, fromID)
	if err != nil {
		n.recordBindFailure(fromID)
		return "绑定失败: " + tgEsc(err.Error()), nil
	}
	n.clearBindFailure(fromID)
	panelText, markup := n.formatNotifyPanel(cp, m, time.Now().UTC())
	return "✅ <b>绑定成功</b>\n" + panelText, markup
}

// HandleCommandText 处理单条 Telegram 指令（带上下文与 chatType）。
func (n *Notifier) HandleCommandText(ctx context.Context, botToken, chatID, chatType, fromID, rawText string) string {
	txt, _ := n.handleCommandWithMarkup(ctx, botToken, chatID, chatType, fromID, rawText)
	return txt
}

func (n *Notifier) handleLegacyCommandWithMarkup(ctx context.Context, botToken, chatID, chatType, fromID, cmd string, args []string, isPrivate bool) (string, any) {
	switch cmd {

	case "/status":
		cp, cfg, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "), "status")
		if errMsg != "" {
			return errMsg, picker
		}
		return n.renderStatusCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multi, time.Time{})

	case "/me":
		cp, cfg, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "), "me")
		if errMsg != "" {
			return errMsg, picker
		}
		return n.renderMeCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multi, time.Time{})

	case "/members":
		cp, cfg, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "), "members")
		if errMsg != "" {
			return errMsg, picker
		}
		return n.renderMembersCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multi, time.Time{})

	case "/official":
		if len(args) == 0 {
			cp, cfg, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, "", "official")
			if errMsg != "" {
				return errMsg, picker
			}
			if !isAuthorizedOfficialWriter(cfg, member, chatID, isPrivate) {
				return "无权录入该车队官方余量。", nil
			}
			return renderOfficialMenuCard(cp, multi)
		}
		if len(args) < 3 {
			return "用法: <code>/official &lt;g|c&gt; &lt;5h|7d&gt; &lt;0-100&gt; [车队名]</code>", nil
		}
		poolArg := strings.ToLower(args[0])
		winArg := strings.ToLower(args[1])
		pct, err := strconv.ParseFloat(args[2], 64)
		if err != nil || pct < 0 || pct > 100 {
			return "剩余百分比需为 0–100 之间的数字。", nil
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
			return "参数无效，池子支持 g/c（兼容 gemini/claude/3p），窗口支持 5h/7d。", nil
		}
		cp, cfg, member, _, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args[3:], " "), "official")
		if errMsg != "" {
			return errMsg, picker
		}
		if !isAuthorizedOfficialWriter(cfg, member, chatID, isPrivate) {
			return "无权录入该车队官方余量。", nil
		}
		if ctx.Err() != nil {
			return "", nil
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
			return "写入快照失败: " + tgEsc(err.Error()), nil
		}
		if n.engine != nil {
			n.engine.TriggerAsyncCheck(cp.ID)
		}
		return fmt.Sprintf("✅ <b>已录入官方余量</b>\n车队：<code>%s</code>\n<blockquote>桶位：<code>%s</code>\n官方剩余：<b>%.1f%%</b> %s\n来源：<code>tg</code> · 已触发额度评估</blockquote>",
			tgEsc(cp.Name), tgEsc(bucket), pct, tgProgressBar(pct, 10)), buildOfficialSuccessMarkup(cp.ID)

	case "/digest":
		cp, cfg, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args, " "), "digest")
		if errMsg != "" {
			return errMsg, picker
		}
		return n.renderDigestCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multi, time.Time{})

	case "/mute":
		if len(args) < 1 {
			cp, cfg, member, multi, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, "", "mute")
			if errMsg != "" {
				return errMsg, picker
			}
			if !isAdminCaller(cfg, member, chatID, fromID) {
				return "仅已启用的车队管理员可执行静音指令。", nil
			}
			return n.renderTeamMuteCard(cp, cfg, time.Now().UTC(), multi)
		}
		cp, cfg, member, _, errMsg, picker := n.resolveAuthorizedCarpoolWithPicker(ctx, botToken, chatID, chatType, fromID, strings.Join(args[1:], " "), "mute")
		if errMsg != "" {
			return errMsg, picker
		}
		if !isAdminCaller(cfg, member, chatID, fromID) {
			return "仅已启用的车队管理员可执行静音指令。", nil
		}
		durStr := strings.ToLower(strings.TrimSpace(args[0]))
		var d time.Duration
		switch durStr {
		case "off":
			if ctx.Err() != nil {
				return "", nil
			}
			if err := n.store.UpdateTelegramMutedUntilContext(ctx, cp.ID, ""); err != nil {
				return "解除静音失败: " + tgEsc(err.Error()), nil
			}
			return fmt.Sprintf("🔔 <b>已解除告警静音</b>\n车队：<code>%s</code>", tgEsc(cp.Name)), buildMuteResultMarkup(cp.ID)
		case "30m":
			d = 30 * time.Minute
		case "2h":
			d = 2 * time.Hour
		case "24h":
			d = 24 * time.Hour
		default:
			return "无效时长，仅支持预设值：30m / 2h / 24h / off。", nil
		}
		if ctx.Err() != nil {
			return "", nil
		}
		until := time.Now().UTC().Add(d)
		if err := n.store.UpdateTelegramMutedUntilContext(ctx, cp.ID, until.Format(time.RFC3339)); err != nil {
			return "保存静音配置失败: " + tgEsc(err.Error()), nil
		}
		return fmt.Sprintf("🔇 <b>已静音告警 %s</b>\n车队：<code>%s</code> · 至 <code>%s</code>",
			tgEsc(durStr), tgEsc(cp.Name), tgEsc(until.In(n.loc).Format("01-02 15:04"))), buildMuteResultMarkup(cp.ID)

	default:
		return "未知指令，发送 /help 查看可用命令。", nil
	}
}

func (n *Notifier) handleCommand(ctx context.Context, botToken string, msg *tgMessage) {
	if ctx.Err() != nil {
		return
	}
	chatID := strconv.FormatInt(msg.Chat.ID, 10)
	fromID := strconv.FormatInt(msg.From.ID, 10)
	reply, markup := n.handleCommandWithMarkup(ctx, botToken, chatID, msg.Chat.Type, fromID, msg.Text)
	if reply != "" && ctx.Err() == nil {
		_ = n.SendMessageWithMarkupContext(ctx, botToken, chatID, reply, markup)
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
