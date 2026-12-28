package notify

import (
	"fmt"
	"html"
	"math"
	"regexp"
	"strings"
	"time"

	"github.com/allen0039/agy-scout/internal/guard"
)

var reHTMLTag = regexp.MustCompile(`<[^>]*>`)

func tgEsc(s string) string {
	return html.EscapeString(s)
}

func tgProgressBar(pct float64, width int) string {
	if width <= 0 {
		width = 10
	}
	if math.IsNaN(pct) || math.IsInf(pct, 0) {
		pct = 0
	}
	if pct < 0 {
		pct = 0
	}
	if pct > 100 {
		pct = 100
	}
	filled := int(math.Round((pct / 100.0) * float64(width)))
	if filled < 0 {
		filled = 0
	}
	if filled > width {
		filled = width
	}
	return strings.Repeat("▰", filled) + strings.Repeat("▱", width-filled)
}

func tgSeverityMeta(sev string) (emoji, label string) {
	switch strings.ToLower(strings.TrimSpace(sev)) {
	case "critical":
		return "🔴", "紧急触限"
	case "warn":
		return "🟡", "预警提醒"
	default:
		return "🔵", "系统通知"
	}
}

func tgFormatCountdownCN(resetISO string, nowUTC time.Time, loc *time.Location) (countdown string, abs string) {
	raw := strings.TrimSpace(resetISO)
	if raw == "" {
		return "", ""
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		t, err = time.Parse(time.RFC3339, raw)
		if err != nil {
			return raw, ""
		}
	}
	if loc == nil {
		loc = time.UTC
	}
	abs = t.In(loc).Format("01/02 15:04")
	diff := t.UTC().Sub(nowUTC.UTC())
	if diff <= 0 {
		return "即将重置", abs
	}
	if diff < time.Minute {
		return "不足1分钟后", abs
	}
	totalMins := int(diff.Minutes())
	days := totalMins / 1440
	hours := (totalMins % 1440) / 60
	mins := totalMins % 60
	switch {
	case days >= 1 && hours > 0:
		countdown = fmt.Sprintf("%d天 %d小时后", days, hours)
	case days >= 1:
		countdown = fmt.Sprintf("%d天后", days)
	case hours >= 1 && mins > 0:
		countdown = fmt.Sprintf("%d小时 %d分钟后", hours, mins)
	case hours >= 1:
		countdown = fmt.Sprintf("%d小时后", hours)
	default:
		countdown = fmt.Sprintf("%d分钟后", mins)
	}
	return countdown, abs
}

func tgOnlineBadge(lastHB string, nowUTC time.Time) string {
	s := strings.TrimSpace(lastHB)
	if s == "" {
		return "⚫ 未上报"
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		t, err = time.Parse(time.RFC3339, s)
		if err != nil {
			return "⚫ 未上报"
		}
	}
	age := nowUTC.UTC().Sub(t.UTC())
	if age < 0 || age <= 10*time.Minute {
		return "🟢 在线"
	}
	if age <= 2*time.Hour {
		return "🟡 近期活跃"
	}
	return "⚪ 离线"
}

func tgRankMedal(idx int) string {
	switch idx {
	case 0:
		return "🥇"
	case 1:
		return "🥈"
	case 2:
		return "🥉"
	default:
		return fmt.Sprintf("%d.", idx+1)
	}
}

func tgStripHTML(s string) string {
	cleaned := reHTMLTag.ReplaceAllString(s, "")
	return html.UnescapeString(cleaned)
}

func tgSanitizeAlertLog(s string) string {
	return strings.TrimSpace(reHTMLTag.ReplaceAllString(tgStripHTML(s), ""))
}

func tgAlertCategoryIcon(ruleKey, severity string) string {
	rk := strings.ToLower(strings.TrimSpace(ruleKey))
	sev := strings.ToLower(strings.TrimSpace(severity))
	switch {
	case strings.HasPrefix(rk, "unknown_model:"):
		return "🧩"
	case strings.HasPrefix(rk, "pool_low_watermark:"):
		if sev == "critical" {
			return "🚨"
		}
		return "⚠️"
	case strings.HasPrefix(rk, "unreported_gap:"):
		return "📡"
	case strings.HasPrefix(rk, "member_offline_during_drain:"):
		return "💤"
	case strings.HasPrefix(rk, "member_window_quota:"):
		if sev == "critical" {
			return "🔴"
		}
		return "🟡"
	case strings.HasPrefix(rk, "custom_limit_rule:"):
		return "🛡️"
	case strings.HasPrefix(rk, "member_joined:"), strings.HasPrefix(rk, "member_device_bound:"):
		return "🎉"
	default:
		icon, _ := tgSeverityMeta(severity)
		return icon
	}
}

func tgParseCarpoolTitlePrefix(title string) (carpoolName, cleanTitle string) {
	t := strings.TrimSpace(title)
	if strings.HasPrefix(t, "[") {
		if idx := strings.IndexByte(t, ']'); idx > 1 {
			carpoolName = strings.TrimSpace(t[1:idx])
			cleanTitle = strings.TrimSpace(t[idx+1:])
			if cleanTitle == "" {
				cleanTitle = t
			}
			return carpoolName, cleanTitle
		}
	}
	return "", t
}

func formatAlertHTML(alert guard.PendingAlert, nowLocal time.Time) string {
	icon := tgAlertCategoryIcon(alert.RuleKey, alert.Severity)
	_, sevLabel := tgSeverityMeta(alert.Severity)
	carpoolName, cleanTitle := tgParseCarpoolTitlePrefix(alert.Title)

	var b strings.Builder
	b.WriteString(fmt.Sprintf("%s <b>%s</b>\n", icon, tgEsc(cleanTitle)))

	ts := nowLocal.Format("15:04")
	if carpoolName != "" {
		b.WriteString(fmt.Sprintf("车队：<code>%s</code> · %s · %s\n", tgEsc(carpoolName), tgEsc(sevLabel), ts))
	} else {
		b.WriteString(fmt.Sprintf("级别：%s · %s\n", tgEsc(sevLabel), ts))
	}

	isUnknownModel := strings.HasPrefix(strings.ToLower(strings.TrimSpace(alert.RuleKey)), "unknown_model:")
	msg := strings.TrimSpace(alert.Message)
	if isUnknownModel && msg != "" {
		b.WriteString("<blockquote>")
		rest := ""
		hasSep := false
		if idx := strings.Index(msg, "："); idx >= 0 {
			rest = strings.TrimSpace(msg[idx+len("："):])
			hasSep = true
		} else if idx := strings.IndexByte(msg, ':'); idx >= 0 {
			rest = strings.TrimSpace(msg[idx+1:])
			hasSep = true
		}
		if hasSep {
			items := make([]string, 0)
			for _, m := range strings.Split(rest, ",") {
				item := strings.TrimSpace(m)
				if item != "" {
					items = append(items, fmt.Sprintf("• <code>%s</code>", tgEsc(item)))
				}
			}
			b.WriteString("以下模型暂未配置单价：\n" + strings.Join(items, "\n"))
		} else {
			b.WriteString(tgEsc(msg))
		}
		b.WriteString("</blockquote>\n")
		b.WriteString("💡 <i>请前往 Web 主控台「模型与定价」补录价格后即可自动计入账单。</i>")
		return b.String()
	}

	if msg != "" {
		lines := strings.Split(msg, "\n")
		escaped := make([]string, 0, len(lines))
		for _, ln := range lines {
			escaped = append(escaped, tgEsc(strings.TrimSpace(ln)))
		}
		b.WriteString("<blockquote>" + strings.Join(escaped, "\n") + "</blockquote>")
	}
	return strings.TrimRight(b.String(), "\n")
}

func formatPersonalAlertHTML(alert guard.PendingAlert, nowLocal time.Time) string {
	icon := tgAlertCategoryIcon(alert.RuleKey, alert.Severity)
	_, sevLabel := tgSeverityMeta(alert.Severity)
	carpoolName, cleanTitle := tgParseCarpoolTitlePrefix(alert.Title)

	var b strings.Builder
	b.WriteString(fmt.Sprintf("%s <b>个人推送 · %s</b>\n", icon, tgEsc(cleanTitle)))

	ts := nowLocal.Format("15:04")
	if carpoolName != "" {
		b.WriteString(fmt.Sprintf("车队：<code>%s</code> · %s · %s\n", tgEsc(carpoolName), tgEsc(sevLabel), ts))
	} else {
		b.WriteString(fmt.Sprintf("级别：%s · %s\n", tgEsc(sevLabel), ts))
	}
	if msg := strings.TrimSpace(alert.Message); msg != "" {
		lines := strings.Split(msg, "\n")
		escaped := make([]string, 0, len(lines))
		for _, ln := range lines {
			escaped = append(escaped, tgEsc(strings.TrimSpace(ln)))
		}
		b.WriteString("<blockquote>" + strings.Join(escaped, "\n") + "</blockquote>\n")
	}
	b.WriteString("<i>💡 发送 /me 查看详情 · /notify 管理个人推送</i>")
	return b.String()
}
