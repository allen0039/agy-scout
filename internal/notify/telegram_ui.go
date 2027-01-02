package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/scanner"
	"github.com/allen0039/agy-scout/internal/storage"
)

type tgBotCommand struct {
	Command     string `json:"command"`
	Description string `json:"description"`
}

type tgInlineButton struct {
	Text         string `json:"text"`
	CallbackData string `json:"callback_data,omitempty"`
	URL          string `json:"url,omitempty"`
}

type authorizedCarpool struct {
	cp     storage.Carpool
	cfg    *storage.TelegramConfig
	member *storage.Member
}

var reTGUsername = regexp.MustCompile(`^[A-Za-z0-9_]{3,64}$`)

const (
	kbLabelMe      = "👤 我的额度"
	kbLabelStatus  = "🌊 实时水位"
	kbLabelDigest  = "📊 今日简报"
	kbLabelNotify  = "🔔 推送设置"
	kbLabelMembers = "👥 成员状态"
	kbLabelEnroll  = "🔑 生成授权码"
	kbLabelHelp    = "📖 帮助/更多"
	kbLabelHide    = "🙈 收起键盘"

	callbackDebounceWindow = time.Second
	callbackCacheMaxSize   = 256
	callbackCacheTTL       = 5 * time.Minute
)

// initPollerBotMeta 在 Poller 启动后异步注册原生命令菜单并预热 Bot 用户名缓存，绝不阻塞长轮询。
func (n *Notifier) initPollerBotMeta(ctx context.Context, botToken string) {
	if ctx == nil || ctx.Err() != nil || strings.TrimSpace(botToken) == "" {
		return
	}
	initCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	n.syncBotCommands(initCtx, botToken)
	_, _ = n.fetchBotUsernameByToken(initCtx, botToken)
}

func (n *Notifier) syncBotCommands(ctx context.Context, botToken string) {
	privateCmds := []tgBotCommand{
		{Command: "me", Description: "查看我的额度与规则进度"},
		{Command: "status", Description: "查看双池实时水位与成员状态"},
		{Command: "digest", Description: "获取今日汇总简报"},
		{Command: "notify", Description: "管理个人推送开关与静音"},
		{Command: "members", Description: "查看成员在线状态与设备数"},
		{Command: "enroll", Description: "生成 15 分钟一次性设备授权码"},
		{Command: "official", Description: "录入官方剩余百分比"},
		{Command: "mute", Description: "管理员车队告警静音控制"},
		{Command: "menu", Description: "显示或收起底部快捷键盘"},
		{Command: "bind", Description: "绑定个人 Telegram 推送"},
		{Command: "unbind", Description: "解绑个人 Telegram 推送"},
		{Command: "help", Description: "查看全部指令说明"},
	}
	groupCmds := []tgBotCommand{
		{Command: "status", Description: "查看双池实时水位与成员状态"},
		{Command: "me", Description: "查看我的额度与规则进度"},
		{Command: "digest", Description: "获取今日汇总简报"},
		{Command: "members", Description: "查看成员在线状态与设备数"},
		{Command: "official", Description: "录入官方剩余百分比"},
		{Command: "mute", Description: "管理员车队告警静音控制"},
		{Command: "menu", Description: "打开群聊快捷导航面板"},
		{Command: "help", Description: "查看全部指令说明"},
	}
	_ = n.setMyCommands(ctx, botToken, map[string]any{"type": "all_private_chats"}, privateCmds)
	_ = n.setMyCommands(ctx, botToken, map[string]any{"type": "all_group_chats"}, groupCmds)
}

func (n *Notifier) setMyCommands(ctx context.Context, botToken string, scope map[string]any, commands []tgBotCommand) error {
	if ctx == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	url := fmt.Sprintf("%s/bot%s/setMyCommands", n.apiBase, botToken)
	payload := map[string]any{
		"commands": commands,
		"scope":    scope,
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
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return redactTokenError(fmt.Errorf("setMyCommands status %d: %s", resp.StatusCode, strings.TrimSpace(string(raw))), botToken)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return nil
}

// cachedBotUsername 仅读取内存缓存（绝不触发 HTTP 请求），用于推送路径无额外开销地生成群聊 deep-link。
func (n *Notifier) cachedBotUsername(botToken string) string {
	tok := strings.TrimSpace(botToken)
	if tok == "" {
		return ""
	}
	now := time.Now().UTC()
	n.mu.Lock()
	entry, ok := n.botUserCache[tok]
	n.mu.Unlock()
	if !ok || !entry.expiresAt.After(now) {
		return ""
	}
	u := strings.TrimPrefix(strings.TrimSpace(entry.username), "@")
	if !reTGUsername.MatchString(u) {
		return ""
	}
	return u
}

func (n *Notifier) editMessageReplyMarkup(ctx context.Context, botToken, chatID string, messageID int64, replyMarkup any) error {
	if ctx == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	url := fmt.Sprintf("%s/bot%s/editMessageReplyMarkup", n.apiBase, botToken)
	payload := map[string]any{
		"chat_id":    chatID,
		"message_id": messageID,
	}
	if replyMarkup != nil {
		payload["reply_markup"] = replyMarkup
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
	if resp.StatusCode == http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode == http.StatusBadRequest && strings.Contains(strings.ToLower(string(raw)), "message is not modified") {
		return nil
	}
	return redactTokenError(fmt.Errorf("editMessageReplyMarkup error (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw))), botToken)
}

func privateQuickReplyKeyboard() map[string]any {
	return map[string]any{
		"keyboard": [][]map[string]string{
			{
				{"text": kbLabelMe},
				{"text": kbLabelStatus},
				{"text": kbLabelDigest},
			},
			{
				{"text": kbLabelEnroll},
				{"text": kbLabelNotify},
				{"text": kbLabelMembers},
			},
			{
				{"text": kbLabelHelp},
				{"text": kbLabelHide},
			},
		},
		"resize_keyboard": true,
		"is_persistent":   false,
	}
}

func removeReplyKeyboard() map[string]any {
	return map[string]any{
		"remove_keyboard": true,
	}
}

// mapPrivateShortcutText 仅在私聊中将底部快捷键盘文案精确映射为内部斜杠指令。
func mapPrivateShortcutText(chatType, rawText string) (string, bool) {
	if !strings.EqualFold(strings.TrimSpace(chatType), "private") {
		return "", false
	}
	switch strings.TrimSpace(rawText) {
	case kbLabelMe:
		return "/me", true
	case kbLabelStatus:
		return "/status", true
	case kbLabelDigest:
		return "/digest", true
	case kbLabelNotify:
		return "/notify", true
	case kbLabelMembers:
		return "/members", true
	case kbLabelEnroll:
		return "/enroll", true
	case kbLabelHelp, "📖 帮助":
		return "/help", true
	case "🔇 静音控制":
		return "/mute", true
	case "✏️ 录入余量":
		return "/official", true
	case kbLabelHide:
		return "/menu hide", true
	default:
		return "", false
	}
}

func isTimestampFuture(raw string, nowUTC time.Time) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		t, err = time.Parse(time.RFC3339, s)
		if err != nil {
			return false
		}
	}
	return t.After(nowUTC)
}

func isAdminCaller(cfg *storage.TelegramConfig, member *storage.Member, chatID, fromID string) bool {
	adminChat := ""
	if cfg != nil {
		adminChat = strings.TrimSpace(cfg.AdminChatID)
	}
	return (adminChat != "" && chatID != "" && chatID == adminChat) ||
		(adminChat != "" && fromID != "" && fromID == adminChat) ||
		(member != nil && member.Enabled && member.Role == storage.RoleAdmin)
}

func isAuthorizedOfficialWriter(cfg *storage.TelegramConfig, member *storage.Member, chatID string, isPrivate bool) bool {
	if cfg != nil && chatID != "" && (chatID == strings.TrimSpace(cfg.AdminChatID) || chatID == strings.TrimSpace(cfg.GroupChatID)) {
		return true
	}
	return isPrivate && member != nil && member.Enabled
}

func (n *Notifier) allowCallback(fromID, key string, cooldown time.Duration) bool {
	if cooldown <= 0 || fromID == "" || key == "" {
		return true
	}
	now := time.Now().UTC()
	cacheKey := fromID + ":" + key
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.cbCooldowns == nil {
		n.cbCooldowns = make(map[string]time.Time)
	}
	if len(n.cbCooldowns) > callbackCacheMaxSize {
		cutoff := now.Add(-callbackCacheTTL)
		for k, ts := range n.cbCooldowns {
			if ts.Before(cutoff) {
				delete(n.cbCooldowns, k)
			}
		}
	}
	if last, ok := n.cbCooldowns[cacheKey]; ok && now.Sub(last) < cooldown {
		return false
	}
	n.cbCooldowns[cacheKey] = now
	return true
}

func (n *Notifier) personalMeDeepLink(botToken string) string {
	u := n.cachedBotUsername(botToken)
	if u == "" {
		return ""
	}
	return "https://t.me/" + u + "?start=me"
}

func (n *Notifier) buildTeamAlertMarkup(botToken string, cpID int64, isAdminChat, muted bool) map[string]any {
	rows := [][]tgInlineButton{
		{
			{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_q:%d:status", cpID)},
			{Text: "📊 今日简报", CallbackData: fmt.Sprintf("cb_q:%d:digest", cpID)},
		},
	}
	if isAdminChat {
		muteBtn := tgInlineButton{Text: "🔇 静音 2h", CallbackData: fmt.Sprintf("cb_ma:%d:2h", cpID)}
		if muted {
			muteBtn = tgInlineButton{Text: "🔔 解除静音", CallbackData: fmt.Sprintf("cb_ma:%d:off", cpID)}
		}
		rows = append(rows, []tgInlineButton{
			muteBtn,
			{Text: "👥 成员状态", CallbackData: fmt.Sprintf("cb_q:%d:members", cpID)},
		})
	} else if url := n.personalMeDeepLink(botToken); url != "" {
		rows = append(rows, []tgInlineButton{
			{Text: "👤 私聊看我的额度 ↗", URL: url},
		})
	}
	return map[string]any{"inline_keyboard": rows}
}

func buildPersonalPushMarkup(cpID int64, muted bool) map[string]any {
	muteBtn := tgInlineButton{Text: "🔇 个人静音 2h", CallbackData: fmt.Sprintf("cb_pm:%d:2h", cpID)}
	if muted {
		muteBtn = tgInlineButton{Text: "🔔 解除个人静音", CallbackData: fmt.Sprintf("cb_pm:%d:off", cpID)}
	}
	return map[string]any{
		"inline_keyboard": [][]tgInlineButton{
			{
				{Text: "👤 我的额度", CallbackData: fmt.Sprintf("cb_q:%d:me", cpID)},
				{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_q:%d:status", cpID)},
			},
			{
				{Text: "🔔 推送设置", CallbackData: fmt.Sprintf("cb_q:%d:notify", cpID)},
				muteBtn,
			},
		},
	}
}

func (n *Notifier) buildTeamDigestPushMarkup(botToken string, cpID int64, isAdminChat bool) map[string]any {
	rows := [][]tgInlineButton{
		{
			{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_q:%d:status", cpID)},
			{Text: "👥 成员状态", CallbackData: fmt.Sprintf("cb_q:%d:members", cpID)},
		},
	}
	if isAdminChat {
		rows = append(rows, []tgInlineButton{
			{Text: "🔇 静音控制", CallbackData: fmt.Sprintf("cb_q:%d:mute", cpID)},
			{Text: "🔄 刷新简报", CallbackData: fmt.Sprintf("cb_q:%d:digest", cpID)},
		})
	} else if url := n.personalMeDeepLink(botToken); url != "" {
		rows = append(rows, []tgInlineButton{
			{Text: "👤 私聊看我的额度 ↗", URL: url},
		})
	}
	return map[string]any{"inline_keyboard": rows}
}

func buildTestMessageMarkup(cpID int64) map[string]any {
	return map[string]any{
		"inline_keyboard": [][]tgInlineButton{
			{
				{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_q:%d:status", cpID)},
				{Text: "📊 今日简报", CallbackData: fmt.Sprintf("cb_q:%d:digest", cpID)},
				{Text: "👥 成员状态", CallbackData: fmt.Sprintf("cb_q:%d:members", cpID)},
			},
		},
	}
}

func appendInlineRow(rows [][]tgInlineButton, buttons ...tgInlineButton) [][]tgInlineButton {
	if len(buttons) == 0 {
		return rows
	}
	for i := 0; i < len(buttons); i += 3 {
		end := i + 3
		if end > len(buttons) {
			end = len(buttons)
		}
		rows = append(rows, buttons[i:end])
	}
	return rows
}

func (n *Notifier) buildViewCardMarkup(botToken string, cpID int64, activeView string, isPrivate, hasBoundMember, isAdmin, multiCarpool bool) map[string]any {
	row1 := []tgInlineButton{
		{Text: "🔄 刷新", CallbackData: fmt.Sprintf("cb_v:%d:%s", cpID, activeView)},
	}
	switch activeView {
	case "status":
		row1 = append(row1,
			tgInlineButton{Text: "📊 今日简报", CallbackData: fmt.Sprintf("cb_v:%d:digest", cpID)},
			tgInlineButton{Text: "👥 成员状态", CallbackData: fmt.Sprintf("cb_v:%d:members", cpID)},
		)
	case "digest":
		row1 = append(row1,
			tgInlineButton{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_v:%d:status", cpID)},
			tgInlineButton{Text: "👥 成员状态", CallbackData: fmt.Sprintf("cb_v:%d:members", cpID)},
		)
	default:
		row1 = append(row1,
			tgInlineButton{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_v:%d:status", cpID)},
			tgInlineButton{Text: "📊 今日简报", CallbackData: fmt.Sprintf("cb_v:%d:digest", cpID)},
		)
	}
	rows := [][]tgInlineButton{row1}

	var row2 []tgInlineButton
	if isPrivate && hasBoundMember {
		if activeView != "me" {
			row2 = append(row2, tgInlineButton{Text: "👤 我的额度", CallbackData: fmt.Sprintf("cb_v:%d:me", cpID)})
		}
		if activeView != "notify" {
			row2 = append(row2, tgInlineButton{Text: "🔔 推送设置", CallbackData: fmt.Sprintf("cb_v:%d:notify", cpID)})
		}
		if isAdmin {
			row2 = append(row2, tgInlineButton{Text: "🔇 静音", CallbackData: fmt.Sprintf("cb_v:%d:mute", cpID)})
		}
	} else if !isPrivate {
		if url := n.personalMeDeepLink(botToken); url != "" {
			row2 = append(row2, tgInlineButton{Text: "👤 私聊看我的额度 ↗", URL: url})
		}
		if isAdmin {
			row2 = append(row2, tgInlineButton{Text: "🔇 静音", CallbackData: fmt.Sprintf("cb_v:%d:mute", cpID)})
		}
	} else if isAdmin {
		row2 = append(row2, tgInlineButton{Text: "🔇 静音", CallbackData: fmt.Sprintf("cb_v:%d:mute", cpID)})
	}
	rows = appendInlineRow(rows, row2...)

	if multiCarpool {
		rows = append(rows, []tgInlineButton{
			{Text: "🔀 切换车队", CallbackData: fmt.Sprintf("cb_p:%s", activeView)},
		})
	}
	return map[string]any{"inline_keyboard": rows}
}

func buildCarpoolPickerMarkup(candidates []authorizedCarpool, view string) map[string]any {
	rows := make([][]tgInlineButton, 0, (len(candidates)+1)/2)
	var cur []tgInlineButton
	for _, c := range candidates {
		cb := fmt.Sprintf("cb_v:%d:%s", c.cp.ID, view)
		if view == "official" {
			cb = fmt.Sprintf("cb_o:%d:menu", c.cp.ID)
		}
		cur = append(cur, tgInlineButton{
			Text:         "🚗 " + c.cp.Name,
			CallbackData: cb,
		})
		if len(cur) == 2 {
			rows = append(rows, cur)
			cur = nil
		}
	}
	if len(cur) > 0 {
		rows = append(rows, cur)
	}
	return map[string]any{"inline_keyboard": rows}
}

func (n *Notifier) buildGroupMenuMarkup(botToken string, cpID int64, isAdmin, multiCarpool bool) map[string]any {
	rows := [][]tgInlineButton{
		{
			{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_q:%d:status", cpID)},
			{Text: "📊 今日简报", CallbackData: fmt.Sprintf("cb_q:%d:digest", cpID)},
			{Text: "👥 成员状态", CallbackData: fmt.Sprintf("cb_q:%d:members", cpID)},
		},
	}
	var row2 []tgInlineButton
	if url := n.personalMeDeepLink(botToken); url != "" {
		row2 = append(row2, tgInlineButton{Text: "👤 私聊看我的额度 ↗", URL: url})
	}
	if isAdmin {
		row2 = append(row2, tgInlineButton{Text: "🔇 静音控制", CallbackData: fmt.Sprintf("cb_q:%d:mute", cpID)})
	}
	if multiCarpool {
		row2 = append(row2, tgInlineButton{Text: "🔀 切换车队", CallbackData: "cb_p:status"})
	}
	rows = appendInlineRow(rows, row2...)
	return map[string]any{"inline_keyboard": rows}
}

func (n *Notifier) buildHelpMarkup(_ string, authorized []authorizedCarpool, chatID, fromID string, isPrivate bool) map[string]any {
	if !isPrivate && len(authorized) == 0 {
		return nil
	}
	var rows [][]tgInlineButton
	if len(authorized) == 1 {
		sel := authorized[0]
		cpID := sel.cp.ID
		if isPrivate {
			rows = append(rows, []tgInlineButton{
				{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_q:%d:status", cpID)},
				{Text: "📊 今日简报", CallbackData: fmt.Sprintf("cb_q:%d:digest", cpID)},
				{Text: "✏️ 录入余量", CallbackData: fmt.Sprintf("cb_q:%d:official", cpID)},
			})
			var row2 []tgInlineButton
			if sel.member != nil && sel.member.Enabled {
				row2 = append(row2,
					tgInlineButton{Text: kbLabelEnroll, CallbackData: fmt.Sprintf("cb_q:%d:enroll", cpID)},
					tgInlineButton{Text: "🔔 推送设置", CallbackData: fmt.Sprintf("cb_q:%d:notify", cpID)},
				)
			}
			if isAdminCaller(sel.cfg, sel.member, chatID, fromID) {
				row2 = append(row2, tgInlineButton{Text: "🔇 静音控制", CallbackData: fmt.Sprintf("cb_q:%d:mute", cpID)})
			}
			rows = appendInlineRow(rows, row2...)
		} else {
			rows = append(rows, []tgInlineButton{
				{Text: "🌊 实时水位", CallbackData: fmt.Sprintf("cb_q:%d:status", cpID)},
				{Text: "📊 今日简报", CallbackData: fmt.Sprintf("cb_q:%d:digest", cpID)},
				{Text: "👥 成员状态", CallbackData: fmt.Sprintf("cb_q:%d:members", cpID)},
			})
		}
	} else if len(authorized) > 1 && isPrivate {
		var enrollEligible []authorizedCarpool
		for _, a := range authorized {
			if a.member != nil && a.member.Enabled {
				enrollEligible = append(enrollEligible, a)
			}
		}
		if len(enrollEligible) == 1 {
			rows = append(rows, []tgInlineButton{
				{Text: kbLabelEnroll, CallbackData: fmt.Sprintf("cb_q:%d:enroll", enrollEligible[0].cp.ID)},
			})
		} else if len(enrollEligible) > 1 {
			rows = append(rows, []tgInlineButton{
				{Text: kbLabelEnroll, CallbackData: "cb_p:enroll"},
			})
		}
	}
	if isPrivate {
		rows = append(rows, []tgInlineButton{
			{Text: "📌 显示底部键盘", CallbackData: "cb_kb:show"},
			{Text: "🙈 收起底部键盘", CallbackData: "cb_kb:hide"},
		})
	}
	if len(rows) == 0 {
		return nil
	}
	return map[string]any{"inline_keyboard": rows}
}

func buildOfficialSuccessMarkup(cpID int64) map[string]any {
	return map[string]any{
		"inline_keyboard": [][]tgInlineButton{
			{
				{Text: "🌊 查看实时水位", CallbackData: fmt.Sprintf("cb_v:%d:status", cpID)},
				{Text: "✏️ 继续录入", CallbackData: fmt.Sprintf("cb_o:%d:menu", cpID)},
			},
		},
	}
}

func buildMuteResultMarkup(cpID int64) map[string]any {
	return map[string]any{
		"inline_keyboard": [][]tgInlineButton{
			{
				{Text: "🌊 查看实时水位", CallbackData: fmt.Sprintf("cb_v:%d:status", cpID)},
				{Text: "🔇 静音设置", CallbackData: fmt.Sprintf("cb_v:%d:mute", cpID)},
			},
		},
	}
}

func officialCodeMeta(codeKey string) (bucketID, displayName, poolArg, winArg string, ok bool) {
	switch strings.ToLower(strings.TrimSpace(codeKey)) {
	case "g5h":
		return "gemini-5h", "Gemini 5h", "g", "5h", true
	case "g7d":
		return "gemini-weekly", "Gemini 7d", "g", "7d", true
	case "c5h":
		return "3p-5h", "Claude & GPT 5h", "c", "5h", true
	case "c7d":
		return "3p-weekly", "Claude & GPT 7d", "c", "7d", true
	default:
		return "", "", "", "", false
	}
}

func (n *Notifier) renderTeamMuteCard(cp *storage.Carpool, cfg *storage.TelegramConfig, nowUTC time.Time, multiCarpool bool) (string, map[string]any) {
	muteText := "未静音"
	if cfg != nil && isTimestampFuture(cfg.MutedUntil, nowUTC) {
		if until, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(cfg.MutedUntil)); err == nil {
			muteText = "静音至 " + until.In(n.loc).Format("01-02 15:04")
		} else if until, err := time.Parse(time.RFC3339, strings.TrimSpace(cfg.MutedUntil)); err == nil {
			muteText = "静音至 " + until.In(n.loc).Format("01-02 15:04")
		}
	}
	text := strings.Join([]string{
		"🔇 <b>车队告警静音控制</b>",
		fmt.Sprintf("车队：<code>%s</code>", tgEsc(cp.Name)),
		fmt.Sprintf("<blockquote>当前状态：<code>%s</code>\n选择预设时长即时生效，静音期间团队预警将暂停推送。</blockquote>", tgEsc(muteText)),
		"<i>💡 也可使用 /mute 30m|2h|24h|off</i>",
	}, "\n")
	rows := [][]tgInlineButton{
		{
			{Text: "🔇 30分钟", CallbackData: fmt.Sprintf("cb_m:%d:30m", cp.ID)},
			{Text: "🔇 2小时", CallbackData: fmt.Sprintf("cb_m:%d:2h", cp.ID)},
		},
		{
			{Text: "🔇 24小时", CallbackData: fmt.Sprintf("cb_m:%d:24h", cp.ID)},
			{Text: "🔔 解除静音", CallbackData: fmt.Sprintf("cb_m:%d:off", cp.ID)},
		},
		{
			{Text: "🌊 返回水位", CallbackData: fmt.Sprintf("cb_v:%d:status", cp.ID)},
		},
	}
	if multiCarpool {
		rows[2] = append(rows[2], tgInlineButton{Text: "🔀 切换车队", CallbackData: "cb_p:mute"})
	}
	return text, map[string]any{"inline_keyboard": rows}
}

func renderOfficialMenuCard(cp *storage.Carpool, multiCarpool bool) (string, map[string]any) {
	text := strings.Join([]string{
		"✏️ <b>录入官方余量</b>",
		fmt.Sprintf("车队：<code>%s</code>", tgEsc(cp.Name)),
		"<blockquote>请先选择要更新的池子与窗口，再点选官方剩余百分比。</blockquote>",
		"<i>💡 也可直接发送 /official g|c 5h|7d 0-100</i>",
	}, "\n")
	rows := [][]tgInlineButton{
		{
			{Text: "🔵 Gemini 5h", CallbackData: fmt.Sprintf("cb_o:%d:g5h", cp.ID)},
			{Text: "🔵 Gemini 7d", CallbackData: fmt.Sprintf("cb_o:%d:g7d", cp.ID)},
		},
		{
			{Text: "🟠 Claude 5h", CallbackData: fmt.Sprintf("cb_o:%d:c5h", cp.ID)},
			{Text: "🟠 Claude 7d", CallbackData: fmt.Sprintf("cb_o:%d:c7d", cp.ID)},
		},
		{
			{Text: "🌊 返回水位", CallbackData: fmt.Sprintf("cb_v:%d:status", cp.ID)},
		},
	}
	if multiCarpool {
		rows[2] = append(rows[2], tgInlineButton{Text: "🔀 切换车队", CallbackData: "cb_p:official"})
	}
	return text, map[string]any{"inline_keyboard": rows}
}

func renderOfficialBucketCard(cp *storage.Carpool, codeKey string) (string, map[string]any, bool) {
	_, displayName, poolArg, winArg, ok := officialCodeMeta(codeKey)
	if !ok {
		return "", nil, false
	}
	text := fmt.Sprintf(
		"✏️ <b>录入官方余量 · %s</b>\n车队：<code>%s</code>\n<blockquote>请选择当前剩余百分比档位，或直接发送：\n<code>/official %s %s &lt;0-100&gt;</code></blockquote>",
		tgEsc(displayName), tgEsc(cp.Name), poolArg, winArg,
	)
	markup := map[string]any{
		"inline_keyboard": [][]tgInlineButton{
			{
				{Text: "100%", CallbackData: fmt.Sprintf("cb_o:%d:%s:100", cp.ID, codeKey)},
				{Text: "80%", CallbackData: fmt.Sprintf("cb_o:%d:%s:80", cp.ID, codeKey)},
				{Text: "60%", CallbackData: fmt.Sprintf("cb_o:%d:%s:60", cp.ID, codeKey)},
			},
			{
				{Text: "40%", CallbackData: fmt.Sprintf("cb_o:%d:%s:40", cp.ID, codeKey)},
				{Text: "20%", CallbackData: fmt.Sprintf("cb_o:%d:%s:20", cp.ID, codeKey)},
				{Text: "0%", CallbackData: fmt.Sprintf("cb_o:%d:%s:0", cp.ID, codeKey)},
			},
			{
				{Text: "⬅️ 重选池子", CallbackData: fmt.Sprintf("cb_o:%d:menu", cp.ID)},
				{Text: "🌊 返回水位", CallbackData: fmt.Sprintf("cb_v:%d:status", cp.ID)},
			},
		},
	}
	return text, markup, true
}

func (n *Notifier) appendUpdatedTimestamp(text string, refreshedAt time.Time) string {
	if refreshedAt.IsZero() {
		return text
	}
	ts := "更新于 " + refreshedAt.In(n.loc).Format("15:04:05")
	if strings.HasSuffix(text, "</i>") {
		return strings.TrimSuffix(text, "</i>") + " · " + ts + "</i>"
	}
	return text + "\n<i>" + ts + "</i>"
}

func (n *Notifier) renderStatusCard(ctx context.Context, botToken string, cp *storage.Carpool, cfg *storage.TelegramConfig, member *storage.Member, chatID, fromID string, isPrivate, multiCarpool bool, refreshedAt time.Time) (string, any) {
	rep, err := n.engine.EvaluateCarpoolContext(ctx, cp.ID, "7d")
	if err != nil {
		return "获取状态失败: " + tgEsc(err.Error()), nil
	}
	nowUTC := time.Now().UTC()
	var b strings.Builder
	planSuffix := ""
	if strings.TrimSpace(rep.ResolvedPlanName) != "" {
		planSuffix = fmt.Sprintf(" · ✦ <i>%s</i>", tgEsc(strings.TrimSpace(rep.ResolvedPlanName)))
	}
	b.WriteString(fmt.Sprintf("📈 <b>AGY Scout · 实时水位</b>\n车队 <b>%s</b>%s\n\n", tgEsc(cp.Name), planSuffix))
	b.WriteString("🌊 <b>双池实时水位</b>\n" + tgRenderStatusPoolsCard(rep.AllPoolSummaries, nowUTC, n.loc))

	onlineCount := 0
	total7d := 0.0
	totalRules := 0
	type abnormalRule struct {
		memberName string
		rs         guard.RuleStatus
	}
	var abnormalRules []abnormalRule
	for _, m := range rep.Members {
		if m.Online {
			onlineCount++
		}
		total7d += m.TotalSpent
		for _, rs := range m.RuleStatuses {
			totalRules++
			switch strings.ToLower(strings.TrimSpace(rs.Status)) {
			case "warn", "critical":
				abnormalRules = append(abnormalRules, abnormalRule{memberName: m.Member.Name, rs: rs})
			}
		}
	}
	b.WriteString(fmt.Sprintf("\n\n👥 <b>成员状态</b> · %d/%d 在线 · 7d 合计 <b>%s</b>",
		onlineCount, len(rep.Members), tgFormatUSD(total7d)))

	if len(abnormalRules) > 0 {
		b.WriteString("\n🛡️ <b>风控预警</b>\n<blockquote>")
		for i, a := range abnormalRules {
			if i > 0 {
				b.WriteString("\n")
			}
			rIcon, rLabel := tgRuleStatusMeta(a.rs.Status)
			b.WriteString(fmt.Sprintf("%s <b>%s</b> · %s <b>%.1f%%</b>（%s）",
				rIcon, tgEsc(a.memberName), tgEsc(a.rs.Name), a.rs.UsedPct, rLabel))
		}
		b.WriteString("</blockquote>")
	}

	switch {
	case len(rep.Members) == 0:
		b.WriteString("\n<blockquote>• 暂无成员记录</blockquote>")
	case len(rep.Members) <= 2 && totalRules == 0:
		b.WriteString("\n<blockquote>")
		for _, m := range rep.Members {
			b.WriteString(fmt.Sprintf("\n• <b>%s</b> (%s) · <b>%s</b>",
				tgEsc(m.Member.Name), tgOnlineBadge(m.Member.LastHeartbeatAt, nowUTC), tgFormatUSD(m.TotalSpent)))
		}
		b.WriteString("\n</blockquote>")
	default:
		b.WriteString("\n📎 <b>成员消耗与规则明细</b> <i>（点击展开）</i>\n<blockquote expandable>")
		if len(abnormalRules) == 0 {
			b.WriteString(fmt.Sprintf("\n风控状态：✅ 全部正常 · 点击查看 %d 位成员详情", len(rep.Members)))
		} else {
			b.WriteString(fmt.Sprintf("\n存在 %d 项风控预警 · 点击查看 %d 位成员详情", len(abnormalRules), len(rep.Members)))
		}
		b.WriteString("\n" + tgDivider)
		for _, m := range rep.Members {
			b.WriteString(fmt.Sprintf("\n• <b>%s</b> (%s) · <b>%s</b>",
				tgEsc(m.Member.Name), tgOnlineBadge(m.Member.LastHeartbeatAt, nowUTC), tgFormatUSD(m.TotalSpent)))
			for _, rs := range m.RuleStatuses {
				switch strings.ToLower(strings.TrimSpace(rs.Status)) {
				case "warn", "critical":
					continue
				}
				rIcon, rLabel := tgRuleStatusMeta(rs.Status)
				b.WriteString(fmt.Sprintf("\n   %s %s · %.1f%%（%s）", rIcon, tgEsc(rs.Name), rs.UsedPct, rLabel))
			}
		}
		b.WriteString("</blockquote>")
	}
	b.WriteString("\n<i>💡 发送 /me 查看个人额度 · /digest 获取今日简报</i>")
	hasBound := member != nil && member.Enabled
	isAdmin := isAdminCaller(cfg, member, chatID, fromID)
	markup := n.buildViewCardMarkup(botToken, cp.ID, "status", isPrivate, hasBound, isAdmin, multiCarpool)
	return n.appendUpdatedTimestamp(b.String(), refreshedAt), markup
}

func (n *Notifier) renderMeCard(ctx context.Context, botToken string, cp *storage.Carpool, cfg *storage.TelegramConfig, member *storage.Member, chatID, fromID string, isPrivate, multiCarpool bool, refreshedAt time.Time) (string, any) {
	if member == nil {
		return "你的 Telegram ID (" + tgEsc(fromID) + ") 尚未绑定到该车队的已启用成员。", nil
	}
	rep, err := n.engine.EvaluateCarpoolContext(ctx, cp.ID, "7d")
	if err != nil {
		return "评估失败: " + tgEsc(err.Error()), nil
	}
	nowUTC := time.Now().UTC()
	for i := range rep.Members {
		me := &rep.Members[i]
		if me.Member.ID != member.ID {
			continue
		}
		sections := make([]string, 0, 5)
		sections = append(sections, fmt.Sprintf("👤 <b>AGY Scout · 个人额度</b>\n成员 <b>%s</b> · 车队 <b>%s</b> · %s",
			tgEsc(member.Name), tgEsc(cp.Name), tgOnlineBadge(member.LastHeartbeatAt, nowUTC)))
		sections = append(sections, tgRenderSpendCard("近 7 日消费", me.TotalSpent, me.GeminiSpent, me.ClaudeSpent, me.TopModels))
		activeBlock, alertRulesBlock, expandableBlock := tgRenderMemberQuotaAndRules(me)
		if activeBlock != "" {
			sections = append(sections, activeBlock)
		}
		if alertRulesBlock != "" {
			sections = append(sections, alertRulesBlock)
		}
		if expandableBlock != "" {
			sections = append(sections, expandableBlock)
		}
		sections = append(sections, "<i>💡 发送 /status 查看共享池水位 · /notify 管理个人推送</i>")
		isAdmin := isAdminCaller(cfg, member, chatID, fromID)
		markup := n.buildViewCardMarkup(botToken, cp.ID, "me", isPrivate, true, isAdmin, multiCarpool)
		return n.appendUpdatedTimestamp(strings.Join(sections, "\n\n"), refreshedAt), markup
	}
	return "未找到成员统计数据。", nil
}

func (n *Notifier) renderDigestCard(ctx context.Context, botToken string, cp *storage.Carpool, cfg *storage.TelegramConfig, member *storage.Member, chatID, fromID string, isPrivate, multiCarpool bool, refreshedAt time.Time) (string, any) {
	txt, err := n.FormatDigestTextContext(ctx, cp.ID)
	if err != nil {
		return "生成日报失败: " + tgEsc(err.Error()), nil
	}
	hasBound := member != nil && member.Enabled
	isAdmin := isAdminCaller(cfg, member, chatID, fromID)
	markup := n.buildViewCardMarkup(botToken, cp.ID, "digest", isPrivate, hasBound, isAdmin, multiCarpool)
	return n.appendUpdatedTimestamp(txt, refreshedAt), markup
}

func (n *Notifier) renderMembersCard(ctx context.Context, botToken string, cp *storage.Carpool, cfg *storage.TelegramConfig, member *storage.Member, chatID, fromID string, isPrivate, multiCarpool bool, refreshedAt time.Time) (string, any) {
	members, err := n.store.ListMembersContext(ctx, cp.ID)
	if err != nil {
		return "读取成员失败: " + tgEsc(err.Error()), nil
	}
	nowUTC := time.Now().UTC()
	var b strings.Builder
	b.WriteString(fmt.Sprintf("👥 <b>%s · 成员列表 (%d)</b>\n<blockquote>", tgEsc(cp.Name), len(members)))
	for _, m := range members {
		b.WriteString(fmt.Sprintf("• <b>%s</b> (<code>%s</code>)\n   %s · 设备 %d · 匹配 %s\n",
			tgEsc(m.Name), tgEsc(m.Email), tgOnlineBadge(m.LastHeartbeatAt, nowUTC), m.DeviceCount, tgEsc(m.AccountMatchStatus)))
	}
	b.WriteString("</blockquote>")
	hasBound := member != nil && member.Enabled
	isAdmin := isAdminCaller(cfg, member, chatID, fromID)
	markup := n.buildViewCardMarkup(botToken, cp.ID, "members", isPrivate, hasBound, isAdmin, multiCarpool)
	return n.appendUpdatedTimestamp(b.String(), refreshedAt), markup
}

func (n *Notifier) authorizeCarpoolCallback(ctx context.Context, botToken, chatID, chatType, fromID string, cpID int64) (*storage.Carpool, *storage.TelegramConfig, *storage.Member, bool, string) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, nil, false, "请求已取消"
	}
	isPrivate := strings.EqualFold(strings.TrimSpace(chatType), "private")
	if isPrivate && (chatID == "" || chatID != fromID) {
		return nil, nil, nil, false, "无权操作"
	}
	authorized, errMsg := n.listAuthorizedCarpools(ctx, botToken, chatID, chatType, fromID)
	if errMsg != "" {
		return nil, nil, nil, false, "无权访问"
	}
	validCount := 0
	var matched *authorizedCarpool
	for i := range authorized {
		a := &authorized[i]
		if isPrivate {
			adminChat := strings.TrimSpace(a.cfg.AdminChatID)
			if !(adminChat != "" && chatID == adminChat) && !(a.member != nil && a.member.Enabled) {
				continue
			}
		}
		validCount++
		if a.cp.ID == cpID {
			matched = a
		}
	}
	if matched == nil {
		return nil, nil, nil, false, "无权访问该车队"
	}
	return &matched.cp, matched.cfg, matched.member, validCount > 1, ""
}

// HandleCallbackQuery 处理内联按钮回调（覆盖 /notify 开关、视图切换/刷新、通知触发查询、车队/个人静音、键盘显隐、多车队选择与 /official 向导）。
func (n *Notifier) HandleCallbackQuery(ctx context.Context, botToken string, cb *tgCallbackQuery) {
	if ctx == nil || ctx.Err() != nil || cb == nil || cb.Message == nil {
		return
	}
	chatID := strconv.FormatInt(cb.Message.Chat.ID, 10)
	chatType := cb.Message.Chat.Type
	fromID := strconv.FormatInt(cb.From.ID, 10)
	isPrivate := strings.EqualFold(strings.TrimSpace(chatType), "private")
	data := strings.TrimSpace(cb.Data)
	parts := strings.Split(data, ":")
	if len(parts) < 2 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
		return
	}

	switch parts[0] {
	case "cb_kb":
		n.handleKeyboardCallback(ctx, botToken, cb, chatID, fromID, isPrivate, parts)
	case "cb_p":
		n.handlePickerCallback(ctx, botToken, cb, chatID, chatType, fromID, isPrivate, parts)
	case "cb_n":
		n.handleNotifyPrefCallback(ctx, botToken, cb, chatID, fromID, isPrivate, parts)
	case "cb_pm":
		n.handlePersonalMuteCallback(ctx, botToken, cb, chatID, fromID, isPrivate, parts)
	case "cb_m":
		n.handleTeamMuteCallback(ctx, botToken, cb, chatID, chatType, fromID, parts)
	case "cb_ma":
		n.handleTeamAlertMuteCallback(ctx, botToken, cb, chatID, chatType, fromID, parts)
	case "cb_v", "cb_q":
		n.handleViewCallback(ctx, botToken, cb, chatID, chatType, fromID, isPrivate, parts)
	case "cb_o":
		n.handleOfficialWizardCallback(ctx, botToken, cb, chatID, chatType, fromID, isPrivate, parts)
	default:
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
	}
}

func (n *Notifier) handleKeyboardCallback(ctx context.Context, botToken string, cb *tgCallbackQuery, chatID, fromID string, isPrivate bool, parts []string) {
	if len(parts) != 2 || !isPrivate || chatID == "" || chatID != fromID {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "仅私聊可用")
		return
	}
	switch parts[1] {
	case "show":
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "已显示底部快捷键盘")
		_ = n.SendMessageWithMarkupContext(ctx, botToken, chatID,
			"⌨️ <b>已显示私聊快捷键盘</b>\n<i>点击「🙈 收起键盘」、输入框折叠图标或发送 /menu hide 可随时收起。</i>",
			privateQuickReplyKeyboard())
	case "hide":
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "已收起底部快捷键盘")
		_ = n.SendMessageWithMarkupContext(ctx, botToken, chatID,
			"已收起底部快捷键盘。发送 /menu 可随时重新显示。",
			removeReplyKeyboard())
	default:
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
	}
}

func (n *Notifier) handlePickerCallback(ctx context.Context, botToken string, cb *tgCallbackQuery, chatID, chatType, fromID string, isPrivate bool, parts []string) {
	if len(parts) != 2 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
		return
	}
	view := parts[1]
	switch view {
	case "status", "me", "digest", "members", "notify", "mute", "official", "enroll":
	default:
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效视图")
		return
	}
	if isPrivate && (chatID == "" || chatID != fromID) {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无权操作")
		return
	}
	if (view == "me" || view == "notify" || view == "enroll") && !isPrivate {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "请在私聊中操作")
		return
	}
	authorized, errMsg := n.listAuthorizedCarpools(ctx, botToken, chatID, chatType, fromID)
	if errMsg != "" {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无权访问")
		return
	}
	var filtered []authorizedCarpool
	for _, a := range authorized {
		if isPrivate {
			adminChat := strings.TrimSpace(a.cfg.AdminChatID)
			if !(adminChat != "" && chatID == adminChat) && !(a.member != nil && a.member.Enabled) {
				continue
			}
		}
		if (view == "me" || view == "notify" || view == "enroll") && (a.member == nil || !a.member.Enabled) {
			continue
		}
		if view == "mute" && !isAdminCaller(a.cfg, a.member, chatID, fromID) {
			continue
		}
		if view == "official" && !isAuthorizedOfficialWriter(a.cfg, a.member, chatID, isPrivate) {
			continue
		}
		filtered = append(filtered, a)
	}
	if len(filtered) == 0 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无可用车队")
		return
	}
	names := make([]string, 0, len(filtered))
	for _, f := range filtered {
		names = append(names, f.cp.Name)
	}
	_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "请选择车队")
	_ = n.editMessageText(ctx, botToken, chatID, cb.Message.MessageID,
		tgEsc("请选择要查看的车队："+strings.Join(names, " / ")),
		buildCarpoolPickerMarkup(filtered, view))
}

func (n *Notifier) handleNotifyPrefCallback(ctx context.Context, botToken string, cb *tgCallbackQuery, chatID, fromID string, isPrivate bool, parts []string) {
	if !isPrivate || chatID == "" || chatID != fromID {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无权操作")
		return
	}
	if len(parts) != 3 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
		return
	}
	cpID, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || cpID <= 0 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效车队")
		return
	}
	action := parts[2]
	if action != "alerts" && action != "digest" && action != "pool" && action != "mute2h" && action != "unmute" {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "不支持的开关")
		return
	}
	cfg, err := n.store.GetTelegramConfigRawContext(ctx, cpID)
	if err != nil || !cfg.Enabled || resolveEffectiveToken(cfg) != botToken {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无权访问该车队")
		return
	}
	cp, err := n.store.GetCarpoolByIDContext(ctx, cpID)
	if err != nil || cp == nil {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "车队不存在")
		return
	}
	member, err := n.store.FindMemberByTGUserIDContext(ctx, cpID, fromID)
	if err != nil || member == nil || !member.Enabled {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "账号未绑定或已禁用")
		return
	}
	a, d, p := member.TGNotifyAlerts, member.TGNotifyDigest, member.TGNotifyPoolLow
	var mutePtr *string
	toastMsg := "已更新"
	switch action {
	case "alerts":
		a = !a
		toastMsg = "个人告警已" + map[bool]string{true: "开启", false: "关闭"}[a]
	case "digest":
		d = !d
		toastMsg = "个人日报已" + map[bool]string{true: "开启", false: "关闭"}[d]
	case "pool":
		p = !p
		toastMsg = "池低水位预警已" + map[bool]string{true: "开启", false: "关闭"}[p]
	case "mute2h":
		s := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
		mutePtr = &s
		toastMsg = "已静音 2 小时"
	case "unmute":
		empty := ""
		mutePtr = &empty
		toastMsg = "已解除个人静音"
	}
	if ctx.Err() != nil {
		return
	}
	updated, err := n.store.UpdateMemberTGPrefsContext(ctx, cpID, member.ID, a, d, p, mutePtr)
	if err != nil {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "保存失败")
		return
	}
	multiCarpool := false
	if authorized, aErr := n.listAuthorizedCarpools(ctx, botToken, chatID, "private", fromID); aErr == "" {
		boundCount := 0
		for _, item := range authorized {
			if item.member != nil && item.member.Enabled {
				boundCount++
			}
		}
		multiCarpool = boundCount > 1
	}
	panelText, markup := n.formatNotifyPanelWithNav(cp, updated, time.Now().UTC(), multiCarpool)
	_ = n.answerCallbackQuery(ctx, botToken, cb.ID, toastMsg)
	_ = n.editMessageText(ctx, botToken, chatID, cb.Message.MessageID, panelText, markup)
}

func (n *Notifier) handlePersonalMuteCallback(ctx context.Context, botToken string, cb *tgCallbackQuery, chatID, fromID string, isPrivate bool, parts []string) {
	if !isPrivate || chatID == "" || chatID != fromID {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无权操作")
		return
	}
	if len(parts) != 3 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
		return
	}
	cpID, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || cpID <= 0 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效车队")
		return
	}
	action := parts[2]
	if action != "2h" && action != "off" {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效时长")
		return
	}
	cfg, err := n.store.GetTelegramConfigRawContext(ctx, cpID)
	if err != nil || !cfg.Enabled || resolveEffectiveToken(cfg) != botToken {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无权访问该车队")
		return
	}
	member, err := n.store.FindMemberByTGUserIDContext(ctx, cpID, fromID)
	if err != nil || member == nil || !member.Enabled {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "账号未绑定或已禁用")
		return
	}
	var muteVal string
	toastMsg := "已解除个人静音"
	muted := false
	if action == "2h" {
		muteVal = time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
		toastMsg = "已静音个人推送 2 小时"
		muted = true
	}
	if ctx.Err() != nil {
		return
	}
	if _, err := n.store.UpdateMemberTGPrefsContext(ctx, cpID, member.ID, member.TGNotifyAlerts, member.TGNotifyDigest, member.TGNotifyPoolLow, &muteVal); err != nil {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "保存失败")
		return
	}
	_ = n.answerCallbackQuery(ctx, botToken, cb.ID, toastMsg)
	_ = n.editMessageReplyMarkup(ctx, botToken, chatID, cb.Message.MessageID, buildPersonalPushMarkup(cpID, muted))
}

func (n *Notifier) handleTeamMuteCallback(ctx context.Context, botToken string, cb *tgCallbackQuery, chatID, chatType, fromID string, parts []string) {
	if len(parts) != 3 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
		return
	}
	cpID, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || cpID <= 0 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效车队")
		return
	}
	cp, cfg, member, multiCarpool, errMsg := n.authorizeCarpoolCallback(ctx, botToken, chatID, chatType, fromID, cpID)
	if errMsg != "" {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, errMsg)
		return
	}
	if !isAdminCaller(cfg, member, chatID, fromID) {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "仅车队管理员可操作")
		return
	}
	durStr := parts[2]
	var mutedUntil string
	toastMsg := "已解除车队静音"
	nowUTC := time.Now().UTC()
	switch durStr {
	case "off":
		mutedUntil = ""
	case "30m":
		mutedUntil = nowUTC.Add(30 * time.Minute).Format(time.RFC3339)
		toastMsg = "已静音车队告警 30 分钟"
	case "2h":
		mutedUntil = nowUTC.Add(2 * time.Hour).Format(time.RFC3339)
		toastMsg = "已静音车队告警 2 小时"
	case "24h":
		mutedUntil = nowUTC.Add(24 * time.Hour).Format(time.RFC3339)
		toastMsg = "已静音车队告警 24 小时"
	default:
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效时长")
		return
	}
	if ctx.Err() != nil {
		return
	}
	if err := n.store.UpdateTelegramMutedUntilContext(ctx, cp.ID, mutedUntil); err != nil {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "保存静音失败")
		return
	}
	cfg.MutedUntil = mutedUntil
	text, markup := n.renderTeamMuteCard(cp, cfg, nowUTC, multiCarpool)
	_ = n.answerCallbackQuery(ctx, botToken, cb.ID, toastMsg)
	_ = n.editMessageText(ctx, botToken, chatID, cb.Message.MessageID, text, markup)
}

func (n *Notifier) handleTeamAlertMuteCallback(ctx context.Context, botToken string, cb *tgCallbackQuery, chatID, chatType, fromID string, parts []string) {
	if len(parts) != 3 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
		return
	}
	cpID, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || cpID <= 0 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效车队")
		return
	}
	cp, cfg, member, _, errMsg := n.authorizeCarpoolCallback(ctx, botToken, chatID, chatType, fromID, cpID)
	if errMsg != "" {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, errMsg)
		return
	}
	if !isAdminCaller(cfg, member, chatID, fromID) {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "仅车队管理员可操作")
		return
	}
	action := parts[2]
	var mutedUntil string
	muted := false
	toastMsg := "已解除车队静音"
	switch action {
	case "2h":
		mutedUntil = time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
		muted = true
		toastMsg = "已静音车队告警 2 小时"
	case "off":
		mutedUntil = ""
	default:
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效时长")
		return
	}
	if ctx.Err() != nil {
		return
	}
	if err := n.store.UpdateTelegramMutedUntilContext(ctx, cp.ID, mutedUntil); err != nil {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "保存静音失败")
		return
	}
	isAdminChat := chatID != "" && chatID == strings.TrimSpace(cfg.AdminChatID)
	_ = n.answerCallbackQuery(ctx, botToken, cb.ID, toastMsg)
	_ = n.editMessageReplyMarkup(ctx, botToken, chatID, cb.Message.MessageID, n.buildTeamAlertMarkup(botToken, cp.ID, isAdminChat, muted))
}

func (n *Notifier) handleViewCallback(ctx context.Context, botToken string, cb *tgCallbackQuery, chatID, chatType, fromID string, isPrivate bool, parts []string) {
	if len(parts) != 3 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
		return
	}
	cpID, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || cpID <= 0 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效车队")
		return
	}
	view := parts[2]
	switch view {
	case "status", "me", "digest", "members", "notify", "mute", "official", "enroll":
	default:
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "不支持的视图")
		return
	}
	isNewMsg := parts[0] == "cb_q"
	if !n.allowCallback(fromID, parts[0]+":"+parts[1]+":"+view, callbackDebounceWindow) {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "操作过快，请稍候")
		return
	}
	cp, cfg, member, multiCarpool, errMsg := n.authorizeCarpoolCallback(ctx, botToken, chatID, chatType, fromID, cpID)
	if errMsg != "" {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, errMsg)
		return
	}

	nowUTC := time.Now().UTC()
	var text string
	var markup any
	switch view {
	case "status":
		text, markup = n.renderStatusCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multiCarpool, nowUTC)
	case "me":
		if !isPrivate || chatID == "" || chatID != fromID || member == nil || !member.Enabled {
			_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "请在私聊中查看已绑定个人额度")
			return
		}
		text, markup = n.renderMeCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multiCarpool, nowUTC)
	case "digest":
		text, markup = n.renderDigestCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multiCarpool, nowUTC)
	case "members":
		text, markup = n.renderMembersCard(ctx, botToken, cp, cfg, member, chatID, fromID, isPrivate, multiCarpool, nowUTC)
	case "notify":
		if !isPrivate || chatID == "" || chatID != fromID || member == nil || !member.Enabled {
			_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "请在私聊中管理已绑定个人推送")
			return
		}
		text, markup = n.formatNotifyPanelWithNav(cp, member, nowUTC, multiCarpool)
	case "mute":
		if !isAdminCaller(cfg, member, chatID, fromID) {
			_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "仅车队管理员可操作")
			return
		}
		text, markup = n.renderTeamMuteCard(cp, cfg, nowUTC, multiCarpool)
	case "official":
		if !isAuthorizedOfficialWriter(cfg, member, chatID, isPrivate) {
			_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无权录入官方余量")
			return
		}
		text, markup = renderOfficialMenuCard(cp, multiCarpool)
	case "enroll":
		if !isPrivate || chatID == "" || chatID != fromID || member == nil || !member.Enabled {
			_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "请在私聊中生成一次性设备授权码")
			return
		}
		text, markup = n.renderEnrollGrantCard(ctx, cp, member, fromID, multiCarpool)
	}

	_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "已刷新")
	if isNewMsg {
		_ = n.SendMessageWithMarkupContext(ctx, botToken, chatID, text, markup)
		return
	}
	_ = n.editMessageText(ctx, botToken, chatID, cb.Message.MessageID, text, markup)
}

func (n *Notifier) handleOfficialWizardCallback(ctx context.Context, botToken string, cb *tgCallbackQuery, chatID, chatType, fromID string, isPrivate bool, parts []string) {
	if len(parts) != 3 && len(parts) != 4 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效操作")
		return
	}
	cpID, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || cpID <= 0 {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效车队")
		return
	}
	cp, cfg, member, multiCarpool, errMsg := n.authorizeCarpoolCallback(ctx, botToken, chatID, chatType, fromID, cpID)
	if errMsg != "" {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, errMsg)
		return
	}
	if !isAuthorizedOfficialWriter(cfg, member, chatID, isPrivate) {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无权录入官方余量")
		return
	}

	if len(parts) == 3 {
		if parts[2] == "menu" {
			text, markup := renderOfficialMenuCard(cp, multiCarpool)
			_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "请选择池子与窗口")
			_ = n.editMessageText(ctx, botToken, chatID, cb.Message.MessageID, text, markup)
			return
		}
		text, markup, ok := renderOfficialBucketCard(cp, parts[2])
		if !ok {
			_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效桶位")
			return
		}
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "请选择剩余百分比")
		_ = n.editMessageText(ctx, botToken, chatID, cb.Message.MessageID, text, markup)
		return
	}

	bucketID, displayName, _, _, ok := officialCodeMeta(parts[2])
	if !ok {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "无效桶位")
		return
	}
	pct, err := strconv.ParseFloat(parts[3], 64)
	if err != nil || !(pct >= 0 && pct <= 100) {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "百分比需为 0-100")
		return
	}
	if ctx.Err() != nil {
		return
	}
	var reporterID int64
	if member != nil {
		reporterID = member.ID
	}
	if err := n.store.UpsertQuotaSnapshotContext(ctx, cp.ID, scanner.OfficialQuotaRecord{
		BucketID:          bucketID,
		RemainingFraction: pct / 100.0,
		ObservedAt:        time.Now().UTC().Format(time.RFC3339Nano),
	}, storage.QuotaSourceTG, reporterID); err != nil {
		_ = n.answerCallbackQuery(ctx, botToken, cb.ID, "写入失败")
		return
	}
	if n.engine != nil {
		n.engine.TriggerAsyncCheck(cp.ID)
	}
	text := fmt.Sprintf(
		"✅ <b>已录入官方余量</b>\n车队：<code>%s</code>\n<blockquote>池子：<b>%s</b> (<code>%s</code>)\n官方剩余：<b>%.1f%%</b> %s\n来源：<code>tg</code> · 已触发额度评估</blockquote>",
		tgEsc(cp.Name), tgEsc(displayName), tgEsc(bucketID), pct, tgProgressBar(pct, 10),
	)
	_ = n.answerCallbackQuery(ctx, botToken, cb.ID, fmt.Sprintf("已录入 %.0f%%", pct))
	_ = n.editMessageText(ctx, botToken, chatID, cb.Message.MessageID, text, buildOfficialSuccessMarkup(cp.ID))
}
