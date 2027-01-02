package storage

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/allen0039/agy-scout/internal/pricing"
	"github.com/allen0039/agy-scout/internal/scanner"
)

const (
	// 成员角色常量。
	RoleAdmin  = "admin"
	RoleMember = "member"

	// 会话类型常量：仅保留 owner 与只读 viewer（取消 bind-self / member 网页会话）。
	SessionTypeOwner  = "owner"
	SessionTypeViewer = "viewer"

	// 客户端类型常量。
	ClientTypeGo     = "go"
	ClientTypeOrca   = "orca"
	ClientTypeMagpie = "magpie"
	ClientTypeCindy  = "cindy"

	// 官方配额来源常量。
	QuotaSourceCLI    = "cli"
	QuotaSourceManual = "manual"
	QuotaSourceTG     = "tg"

	// 配额桶周期重置锚点原因常量。
	QuotaResetReasonOfficialRefill   = "official_refill"
	QuotaResetReasonOfficialRollover = "official_rollover"
	QuotaResetReasonManual           = "manual_reset"

	// 官方重置自动检测阈值：剩余回升到 >= 95% 且单次跃升 >= 15 个百分点。
	AutoResetMinRemainingFraction = 0.95
	AutoResetMinJumpFraction      = 0.15

	// ResetTimeAdvanceThreshold 用于区分「正常跨周期推进」与「同周期内官方重置」。
	ResetTimeAdvanceThreshold = 1 * time.Hour

	// autoResetFloatEpsilon 吸收 IEEE-754 浮点误差（如 0.95-0.80 == 0.149999...），
	// 使恰好 15 个百分点/恰好 95% 的边界仍判定为自动重置。
	autoResetFloatEpsilon = 1e-9

	// 默认参考容量（USD）。
	DefaultGeminiCap5hUSD    = 600.0
	DefaultGeminiCap7dUSD    = 2400.0
	DefaultGeminiCap30dUSD   = 9600.0
	DefaultClaudeGPTCap5hUSD = 25.0
	DefaultClaudeGPTCap7dUSD = 50.0
	DefaultClaudeGPTCap30dUSD = 200.0

	MinRuleWindowSeconds = 60
	MaxRuleWindowSeconds = 30 * 86400
	MaxCooldownMinutes   = 43200 // 30 days
	DefaultEnrollTTL      = 24 * time.Hour
	SelfEnrollTTL         = 15 * time.Minute
	SelfEnrollMaxPerHour  = 5
	SelfEnrollWindow      = time.Hour
	MaxMemberDevicesLimit = 100
	DefaultTGBindTTL      = 10 * time.Minute
	MaxSnapshotSkew       = 5 * time.Minute

	EnrollIssuerAdmin    = "admin"
	EnrollIssuerMember   = "member"
	EnrollIssuerTelegram = "telegram"

	TGBindSourceAdmin = "admin"
	TGBindSourceToken = "token"
	TGBindSourceCode  = "code"

	deviceTokenPrefix = "agys_dev_"
	enrollTokenPrefix = "agys_enr_"
	tgBindTokenPrefix = "TGB_"
	ownerKeyPrefix    = "agys_own_"
	sessionTTL        = 30 * 24 * time.Hour

	activeDeviceCountWindow         = 7 * 24 * time.Hour
	secondaryHeartbeatProtectWindow = 10 * time.Minute

	settingOwnerKeyHash = "owner_key_hash"
	settingCodeEncKey   = "carpool_code_enc_key"
)

var (
	ErrCarpoolNotFound     = errors.New("未找到对应的车队")
	ErrCarpoolLocked       = errors.New("该车队已锁车，暂不接受新成员或新设备绑定")
	ErrCarpoolFull         = errors.New("该车队座位已满")
	ErrMemberNotFound      = errors.New("未找到对应的成员")
	ErrInvalidEmail        = errors.New("请输入有效的 Google 邮箱")
	ErrDuplicateEmail      = errors.New("该邮箱已在当前车队中存在")
	ErrRuleNotFound        = errors.New("未找到对应的限制规则")
	ErrPricingNotFound     = errors.New("未找到对应的模型定价")
	ErrInvalidPool         = errors.New("无效的配额池标识")
	ErrInvalidWindowKey    = errors.New("无效的窗口标识")
	ErrLastCarpool         = errors.New("至少需保留一个车队，无法删除最后一个车队")
	ErrStaleQuotaSnapshot      = errors.New("官方配额快照时间过旧或与现有记录重复")
	ErrInvalidTimestamp        = errors.New("时间戳格式无效，需为 RFC3339")
	ErrInvalidRuleConfig       = errors.New("规则阈值配置无效")
	ErrEnrollmentProofRequired  = errors.New("该邮箱已在车队中注册，重新绑定或新增设备需提供现有设备 Bearer 凭据或一次性 enroll_token")
	ErrInvalidEnrollGrant       = errors.New("enroll_token 无效、已过期或已被使用")
	ErrSelfEnrollDisabled       = errors.New("当前车队已关闭成员自助签发授权码，请联系管理员")
	ErrSelfEnrollRateLimited    = errors.New("授权码签发过于频繁（每小时最多 5 次），请稍后再试")
	ErrMemberDeviceLimitReached = errors.New("已达单成员最大设备数上限，请先解绑旧设备后再绑定新设备")
	ErrDeviceNotFound           = errors.New("未找到该设备凭据")
	ErrDeviceTokenRevoked       = errors.New("当前设备凭据已失效或被吊销，请重新登录后重试")
	ErrTelegramAuthMismatch     = errors.New("当前 Telegram 账号与该成员最新绑定不一致，请重新核对绑定状态")
	ErrTelegramEnrollUnverified = errors.New("当前 Telegram 绑定来源尚未通过客户端或管理员验证，请先在已登录客户端生成一次性绑定码并在私聊发送 /bind <绑定码> 升级验证后再使用 /enroll")
	ErrCarpoolCodeUnavailable  = errors.New("该车队未保存可回显拼车码，请点击「补录原拼车码」或「轮换拼车码」（已绑定设备不受影响）")
	ErrCarpoolCodeMismatch     = errors.New("输入的拼车码与当前车队不匹配，请核对后重试")
	ErrInvalidTGBindToken      = errors.New("Telegram 绑定码无效、已过期或已被使用")
	ErrTGAlreadyBound          = errors.New("该成员已绑定其他 Telegram 账号，请先解绑或使用一次性绑定码换绑")
	ErrTGUserInUse             = errors.New("当前 Telegram 账号已绑定到该车队的其他成员")
	ErrMemberCodeBindDisabled  = errors.New("该车队已关闭「拼车码 + 邮箱」自助绑定，请通过客户端生成一次性绑定码")
	ErrMemberDisabled          = errors.New("该成员已被管理员禁用")
	ErrAdjustmentNotFound      = errors.New("未找到对应的用量校准记录")
	ErrQuotaSnapshotNotFound   = errors.New("当前配额桶暂无官方快照")
)

// Carpool 表示一个独立的多车队租户。
type Carpool struct {
	ID                    int64  `json:"id"`
	Name                  string `json:"name"`
	PlanName              string `json:"plan_name"`
	CodeHint              string `json:"code_hint"`
	CanRevealCode         bool   `json:"can_reveal_code"`
	MaxSeats              int    `json:"max_seats"`
	Locked                bool   `json:"locked"`
	BoundAccounts         string `json:"bound_accounts"`
	StrictAccountMatch    bool   `json:"strict_account_match"`
	AllowMemberSelfEnroll bool   `json:"allow_member_self_enroll"`
	MaxMemberDevices      int    `json:"max_member_devices"`
	CreatedAt             string `json:"created_at"`
	UpdatedAt             string `json:"updated_at"`
}

// Member 表示车队内的一名成员。
type Member struct {
	ID                  int64   `json:"id"`
	CarpoolID           int64   `json:"carpool_id"`
	Email               string  `json:"email"`
	Name                string  `json:"name"`
	Note                string  `json:"note"`
	TGUserID            string  `json:"tg_user_id"`
	TGNotifyAlerts      bool    `json:"tg_notify_alerts"`
	TGNotifyDigest      bool    `json:"tg_notify_digest"`
	TGNotifyPoolLow     bool    `json:"tg_notify_pool_low"`
	TGMutedUntil        string  `json:"tg_muted_until"`
	Role                string  `json:"role"`
	ShareWeight         float64 `json:"share_weight"`
	ShareGeminiPct      float64 `json:"share_gemini_pct"`
	Share3PPct          float64 `json:"share_3p_pct"`
	DeviceTokenPrefix   string  `json:"device_token_prefix"`
	Enabled             bool    `json:"enabled"`
	LastHeartbeatAt     string  `json:"last_heartbeat_at"`
	AgentVersion        string  `json:"agent_version"`
	AgentOS             string  `json:"agent_os"`
	DetectedAccountMask string  `json:"detected_account_mask"`
	AccountMatchStatus  string  `json:"account_match_status"`
	FilteredCount       int     `json:"filtered_count"`
	DeviceCount         int     `json:"device_count"`
	CreatedAt           string  `json:"created_at"`
}

// MemberToken 表示成员绑定的一台设备采集端凭据。
type MemberToken struct {
	ID           int64  `json:"id"`
	MemberID     int64  `json:"member_id"`
	CarpoolID    int64  `json:"carpool_id"`
	TokenPrefix  string `json:"token_prefix"`
	ClientType   string `json:"client_type"`
	Label        string `json:"label"`
	DeviceID     string `json:"device_id"`
	AccountMatch string `json:"account_match"`
	LastUsageAt  string `json:"last_usage_at"`
	AgentOS      string `json:"agent_os"`
	AgentVersion string `json:"agent_version"`
	CreatedAt    string `json:"created_at"`
	LastUsedAt   string `json:"last_used_at"`
}

// Session 表示服务端签发的 HttpOnly 会话记录（仅限 owner 或只读 viewer）。
type Session struct {
	TokenHash   string `json:"-"`
	SessionType string `json:"session_type"`
	CarpoolID   int64  `json:"carpool_id"`
	MemberID    int64  `json:"member_id"`
	ExpiresAt   string `json:"expires_at"`
	CreatedAt   string `json:"created_at"`
}

// UsageEvent 表示服务端存储的一条原始 Token 用量记录。
type UsageEvent struct {
	ID              int64  `json:"id"`
	CarpoolID       int64  `json:"carpool_id"`
	MemberID        int64  `json:"member_id"`
	SessionHash     string `json:"session_hash"`
	StepIndex       int    `json:"step_index"`
	CreatedAt       string `json:"created_at"`
	Model           string `json:"model"`
	InputTokens     int64  `json:"input_tokens"`
	CacheReadTokens int64  `json:"cache_read_tokens"`
	OutputTokens    int64  `json:"output_tokens"`
	IngestedAt      string `json:"ingested_at"`
}

// UsageAdjustment 表示站长手动写入的一条成员用量校准/补录记录（以 USD 计，按 effective_at 计入对应窗口并在换周期时自动失效）。
type UsageAdjustment struct {
	ID          int64   `json:"id"`
	CarpoolID   int64   `json:"carpool_id"`
	MemberID    int64   `json:"member_id"`
	MemberName  string  `json:"member_name,omitempty"`
	MemberEmail string  `json:"member_email,omitempty"`
	Pool        string  `json:"pool"`         // gemini | claude_gpt
	AmountUSD   float64 `json:"amount_usd"`   // 正数=补录/调增，负数=扣减/调减（不可为 0）
	EffectiveAt string  `json:"effective_at"` // RFC3339 UTC
	Note        string  `json:"note"`
	CreatedAt   string  `json:"created_at"`
}

// PoolSetting 表示车队单个配额池的参考容量与周期覆写。
type PoolSetting struct {
	CarpoolID            int64   `json:"carpool_id"`
	Pool                 string  `json:"pool"`
	Cap5hUSD             float64 `json:"cap_5h_usd"`
	Cap7dUSD             float64 `json:"cap_7d_usd"`
	Cap30dUSD            float64 `json:"cap_30d_usd"`
	Cap5hCalibrated      float64 `json:"cap_5h_calibrated"`
	Cap7dCalibrated      float64 `json:"cap_7d_calibrated"`
	Cap5hPrevCalibrated  float64 `json:"cap_5h_prev_calibrated,omitempty"`
	Cap7dPrevCalibrated  float64 `json:"cap_7d_prev_calibrated,omitempty"`
	Cap5hCalibratedCycle string  `json:"cap_5h_calibrated_cycle,omitempty"`
	Cap7dCalibratedCycle string  `json:"cap_7d_calibrated_cycle,omitempty"`
	CycleStartOverride   string  `json:"cycle_start_override"`
	Reset30dAt           string  `json:"reset_30d_at,omitempty"`
	Reset30dReason       string  `json:"reset_30d_reason,omitempty"`
	UpdatedAt            string  `json:"updated_at"`
}

// MemberQuotaOverride 表示某成员在某池子、某窗口（5h/7d/30d）的显式配额百分比覆写。
type MemberQuotaOverride struct {
	ID        int64   `json:"id"`
	CarpoolID int64   `json:"carpool_id"`
	MemberID  int64   `json:"member_id"`
	Pool      string  `json:"pool"`
	WindowKey string  `json:"window_key"`
	QuotaPct  float64 `json:"quota_pct"`
	UpdatedAt string  `json:"updated_at"`
}

// LimitRule 表示自定义风控限制规则。
type LimitRule struct {
	ID              int64   `json:"id"`
	CarpoolID       int64   `json:"carpool_id"`
	MemberID        int64   `json:"member_id"`
	Name            string  `json:"name"`
	Pool            string  `json:"pool"`
	WindowType      string  `json:"window_type"`      // calendar_day | rolling
	WindowSeconds   int     `json:"window_seconds"`   // rolling 时使用 [60, 30*86400]
	Basis           string  `json:"basis"`            // pool | member_quota
	ReferenceWindow string  `json:"reference_window"` // 5h | 7d | 30d
	WarnPct         float64 `json:"warn_pct"`
	LimitPct        float64 `json:"limit_pct"`
	CooldownMinutes int     `json:"cooldown_minutes"`
	Enabled         bool    `json:"enabled"`
	CreatedAt       string  `json:"created_at"`
	UpdatedAt       string  `json:"updated_at"`
}

// QuotaSnapshot 表示车队某个官方配额桶的最新与上一次观测快照。
type QuotaSnapshot struct {
	CarpoolID                      int64   `json:"carpool_id"`
	BucketID                       string  `json:"bucket_id"`
	RemainingFraction              float64 `json:"remaining_fraction"`
	PrevRemainingFraction          float64 `json:"prev_remaining_fraction"`
	PrevObservedAt                 string  `json:"prev_observed_at"`
	ResetTime                      string  `json:"reset_time"`
	ObservedAt                     string  `json:"observed_at"`
	Source                         string  `json:"source"`
	ReportedByMemberID             int64   `json:"reported_by_member_id"`
	UpdatedAt                      string  `json:"updated_at"`
	DetectedResetAt                string  `json:"detected_reset_at,omitempty"`
	ResetReason                    string  `json:"reset_reason,omitempty"`
	DetectedResetRemainingFraction float64 `json:"detected_reset_remaining_fraction"`
}

// QuotaSnapshotUpsertOptions 控制快照写入时的附加行为。
type QuotaSnapshotUpsertOptions struct {
	// ForceResetAnchor 由站长手动归零触发，强制把周期起点对齐到本次观测时刻。
	ForceResetAnchor bool
	// Force5hCascade 在周池自动重置时强制级联同池 5h（例如同批 5h 已有明显回升）。
	Force5hCascade bool
	// Skip5hCascade 在周池自动重置时跳过级联同池 5h（例如同批 5h 仍处于低位且未回升）。
	Skip5hCascade bool
	// NowUTC 可选的当前参考时间（零值时默认使用 time.Now().UTC()，便于单测时间推进）。
	NowUTC time.Time
}

// QuotaSnapshotUpsertResult 返回快照写入后与周期重置锚点相关的诊断信息。
type QuotaSnapshotUpsertResult struct {
	AutoResetTriggered    bool
	NaturalRollover       bool
	DetectedResetAt       string
	ResetReason           string
	PrevRemainingFraction float64
	NewRemainingFraction  float64
	HadPriorSnapshot      bool
	Cascade5hSkipped      bool
}

// TelegramConfig 表示车队的 Telegram Bot 通知与告警策略配置。
type TelegramConfig struct {
	CarpoolID            int64   `json:"carpool_id"`
	Enabled              bool    `json:"enabled"`
	BotToken             string  `json:"bot_token"`
	HasEnvFallback       bool    `json:"has_env_fallback,omitempty"`
	AllowMemberCodeBind  *bool   `json:"allow_member_code_bind,omitempty"`
	GroupChatID          string  `json:"group_chat_id"`
	AdminChatID          string  `json:"admin_chat_id"`
	NotifyWarnTarget     string  `json:"notify_warn_target"`     // none | admin | group | both
	NotifyCriticalTarget string  `json:"notify_critical_target"` // none | admin | group | both
	NotifyDigestTarget   string  `json:"notify_digest_target"`   // none | admin | group | both
	DigestEnabled        bool    `json:"digest_enabled"`
	DigestHour           int     `json:"digest_hour"`
	GapAlertPct          float64 `json:"gap_alert_pct"`
	PoolLowThresholds    string  `json:"pool_low_thresholds"`
	SilentStartHour      int     `json:"silent_start_hour"`
	SilentEndHour        int     `json:"silent_end_hour"`
	MutedUntil           string  `json:"muted_until"`
	UpdatedAt            string  `json:"updated_at"`
}

// MemberCodeBindAllowed 返回是否允许成员通过「拼车码 + 邮箱」首次自助绑定个人 TG。
func (c *TelegramConfig) MemberCodeBindAllowed() bool {
	return c == nil || c.AllowMemberCodeBind == nil || *c.AllowMemberCodeBind
}

// AlertEvent 表示已触发并记录的一条告警或日报事件。
type AlertEvent struct {
	ID         int64  `json:"id"`
	CarpoolID  int64  `json:"carpool_id"`
	MemberID   int64  `json:"member_id"`
	RuleKey    string `json:"rule_key"`
	Severity   string `json:"severity"` // info | warn | critical
	Title      string `json:"title"`
	Message    string `json:"message"`
	TargetChat string `json:"target_chat"`
	SentAt     string `json:"sent_at"`
	ResolvedAt string `json:"resolved_at"`
}

// BootstrapResult 返回首次启动自动生成的站长口令与默认车队拼车码（仅打印一次）。
type BootstrapResult struct {
	GeneratedOwnerKey  string
	DefaultCarpool     *Carpool
	DefaultCarpoolCode string
}

// JoinCarpoolResult 描述成员通过拼车码自动上车/绑定新设备的结果。
type JoinCarpoolResult struct {
	Carpool     *Carpool
	Member      *Member
	DeviceToken string
	TokenID     int64
	Reclaimed   bool
	IsNewMember bool
}

// ServerStore 封装服务端多车队 SQLite 存储（严格按 carpool_id 隔离全部 13 张表）。
type ServerStore struct {
	db      *sql.DB
	nowMu   sync.RWMutex
	nowFunc func() time.Time
}

func buildSQLiteDSN(dbPath string) (string, bool) {
	isMemory := dbPath == ":memory:" || strings.Contains(strings.ToLower(dbPath), "mode=memory")
	if isMemory {
		if strings.HasPrefix(dbPath, "file:") {
			sep := "?"
			if strings.Contains(dbPath, "?") {
				sep = "&"
			}
			return dbPath + sep + "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", false
		}
		return dbPath, false
	}
	if strings.HasPrefix(dbPath, "file:") {
		sep := "?"
		if strings.Contains(dbPath, "?") {
			sep = "&"
		}
		return dbPath + sep + "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)", false
	}
	return dbPath + "?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)", true
}

// OpenServerStore 打开或创建服务端 SQLite 数据库并执行迁移。
func OpenServerStore(dbPath string) (*ServerStore, error) {
	dsn, isFile := buildSQLiteDSN(dbPath)
	if isFile {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
			return nil, fmt.Errorf("创建数据库目录失败: %w", err)
		}
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开服务端数据库失败: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	for _, pragma := range []string{
		"PRAGMA foreign_keys = ON;",
		"PRAGMA busy_timeout = 5000;",
	} {
		if _, err := db.Exec(pragma); err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	if isFile {
		if _, err := db.Exec("PRAGMA journal_mode = WAL;"); err != nil {
			_ = db.Close()
			return nil, err
		}
	}

	s := &ServerStore{
		db:      db,
		nowFunc: func() time.Time { return time.Now().UTC() },
	}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if isFile {
		_ = os.Chmod(dbPath, 0o600)
	}
	return s, nil
}

// Close 关闭服务端数据库。
func (s *ServerStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// SetNowFunc 注入自定义时钟（仅用于测试或时间旅行验证）。
func (s *ServerStore) SetNowFunc(fn func() time.Time) {
	if s == nil || fn == nil {
		return
	}
	s.nowMu.Lock()
	s.nowFunc = fn
	s.nowMu.Unlock()
}

func (s *ServerStore) nowUTC() time.Time {
	if s == nil {
		return time.Now().UTC()
	}
	s.nowMu.RLock()
	fn := s.nowFunc
	s.nowMu.RUnlock()
	if fn != nil {
		return fn().UTC()
	}
	return time.Now().UTC()
}

func (s *ServerStore) activeDeviceCutoff(now time.Time) string {
	if now.IsZero() {
		now = s.nowUTC()
	}
	return now.UTC().Add(-activeDeviceCountWindow).Format(time.RFC3339)
}

// NormalizeAgentOS 归一化采集端 OS/Arch 字符串（如 win32/x64 -> windows/amd64）。
func NormalizeAgentOS(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	normalizeOS := func(v string) string {
		v = strings.TrimSpace(v)
		switch v {
		case "win32":
			return "windows"
		default:
			return v
		}
	}
	normalizeArch := func(v string) string {
		v = strings.TrimSpace(v)
		switch v {
		case "x64":
			return "amd64"
		case "ia32":
			return "386"
		default:
			return v
		}
	}
	if osPart, archPart, ok := strings.Cut(s, "/"); ok {
		osPart = normalizeOS(osPart)
		archPart = normalizeArch(archPart)
		if osPart == "" && archPart == "" {
			return ""
		}
		if archPart == "" {
			return osPart
		}
		if osPart == "" {
			return archPart
		}
		return osPart + "/" + archPart
	}
	switch s {
	case "win32":
		return "windows"
	case "x64":
		return "amd64"
	case "ia32":
		return "386"
	default:
		return s
	}
}

// NormalizeDeviceID 归一化并校验设备标识（允许 8..64 位 [a-z0-9_-]）。
func NormalizeDeviceID(raw string) string {
	id := strings.ToLower(strings.TrimSpace(raw))
	if len(id) < 8 || len(id) > 64 {
		return ""
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isLower := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		if !isLower && !isDigit && c != '-' && c != '_' {
			return ""
		}
	}
	return id
}

func (s *ServerStore) migrate() error {
	schema := `
CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS carpools (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	plan_name TEXT NOT NULL DEFAULT '',
	code_hash TEXT NOT NULL UNIQUE,
	code_hint TEXT NOT NULL,
	code_enc TEXT NOT NULL DEFAULT '',
	max_seats INTEGER NOT NULL DEFAULT 0,
	locked INTEGER NOT NULL DEFAULT 0,
	bound_accounts TEXT NOT NULL DEFAULT '',
	strict_account_match INTEGER NOT NULL DEFAULT 1,
	allow_member_self_enroll INTEGER NOT NULL DEFAULT 1,
	max_member_devices INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	email TEXT NOT NULL,
	name TEXT NOT NULL,
	note TEXT NOT NULL DEFAULT '',
	tg_user_id TEXT NOT NULL DEFAULT '',
	tg_bind_source TEXT NOT NULL DEFAULT '',
	tg_notify_alerts INTEGER NOT NULL DEFAULT 1,
	tg_notify_digest INTEGER NOT NULL DEFAULT 1,
	tg_notify_pool_low INTEGER NOT NULL DEFAULT 1,
	tg_muted_until TEXT NOT NULL DEFAULT '',
	role TEXT NOT NULL DEFAULT 'member',
	share_weight REAL NOT NULL DEFAULT 1.0,
	share_gemini_pct REAL NOT NULL DEFAULT -1.0,
	share_3p_pct REAL NOT NULL DEFAULT -1.0,
	device_token_hash TEXT NOT NULL DEFAULT '',
	device_token_prefix TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	last_heartbeat_at TEXT NOT NULL DEFAULT '',
	agent_version TEXT NOT NULL DEFAULT '',
	agent_os TEXT NOT NULL DEFAULT '',
	detected_account_mask TEXT NOT NULL DEFAULT '',
	account_match_status TEXT NOT NULL DEFAULT 'unknown',
	filtered_count INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	UNIQUE(carpool_id, email),
	UNIQUE(carpool_id, id),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS member_tokens (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	member_id INTEGER NOT NULL,
	carpool_id INTEGER NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	token_prefix TEXT NOT NULL,
	client_type TEXT NOT NULL DEFAULT 'go',
	label TEXT NOT NULL DEFAULT '',
	device_id TEXT NOT NULL DEFAULT '',
	account_match TEXT NOT NULL DEFAULT 'unknown',
	last_usage_at TEXT NOT NULL DEFAULT '',
	agent_os TEXT NOT NULL DEFAULT '',
	agent_version TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	last_used_at TEXT NOT NULL DEFAULT '',
	is_placeholder INTEGER NOT NULL DEFAULT 0,
	FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_member_tokens_carpool_member ON member_tokens(carpool_id, member_id);
CREATE INDEX IF NOT EXISTS idx_member_tokens_active_lookup ON member_tokens(carpool_id, member_id, last_used_at, account_match, device_id);

CREATE TABLE IF NOT EXISTS sessions (
	token_hash TEXT PRIMARY KEY,
	session_type TEXT NOT NULL CHECK(session_type IN ('owner', 'viewer')),
	carpool_id INTEGER NOT NULL DEFAULT 0,
	member_id INTEGER NOT NULL DEFAULT 0,
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	member_id INTEGER NOT NULL,
	session_hash TEXT NOT NULL,
	step_index INTEGER NOT NULL,
	created_at TEXT NOT NULL,
	model TEXT NOT NULL,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	cache_read_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	ingested_at TEXT NOT NULL,
	UNIQUE(carpool_id, member_id, session_hash, step_index),
	FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_usage_carpool_created ON usage_events(carpool_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_carpool_member_created ON usage_events(carpool_id, member_id, created_at);

CREATE TABLE IF NOT EXISTS model_pricing (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	model_pattern TEXT NOT NULL,
	match_type TEXT NOT NULL DEFAULT 'prefix',
	pool TEXT NOT NULL DEFAULT 'gemini',
	input_price REAL NOT NULL DEFAULT 0,
	cache_read_price REAL NOT NULL DEFAULT 0,
	output_price REAL NOT NULL DEFAULT 0,
	note TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	updated_at TEXT NOT NULL,
	UNIQUE(carpool_id, model_pattern),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS pool_settings (
	carpool_id INTEGER NOT NULL,
	pool TEXT NOT NULL,
	cap_5h_usd REAL NOT NULL DEFAULT 0,
	cap_7d_usd REAL NOT NULL DEFAULT 0,
	cap_30d_usd REAL NOT NULL DEFAULT 0,
	cap_5h_calibrated REAL NOT NULL DEFAULT 0,
	cap_7d_calibrated REAL NOT NULL DEFAULT 0,
	cycle_start_override TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	PRIMARY KEY(carpool_id, pool),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS member_quota_overrides (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	member_id INTEGER NOT NULL,
	pool TEXT NOT NULL,
	window_key TEXT NOT NULL,
	quota_pct REAL NOT NULL,
	updated_at TEXT NOT NULL,
	UNIQUE(carpool_id, member_id, pool, window_key),
	FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS limit_rules (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	member_id INTEGER NOT NULL DEFAULT 0,
	name TEXT NOT NULL,
	pool TEXT NOT NULL DEFAULT 'claude_gpt',
	window_type TEXT NOT NULL DEFAULT 'calendar_day',
	window_seconds INTEGER NOT NULL DEFAULT 86400,
	basis TEXT NOT NULL DEFAULT 'member_quota',
	reference_window TEXT NOT NULL DEFAULT '7d',
	warn_pct REAL NOT NULL DEFAULT 80,
	limit_pct REAL NOT NULL DEFAULT 100,
	cooldown_minutes INTEGER NOT NULL DEFAULT 60,
	enabled INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_limit_rules_carpool ON limit_rules(carpool_id);

CREATE TABLE IF NOT EXISTS carpool_quota_snapshots (
	carpool_id INTEGER NOT NULL,
	bucket_id TEXT NOT NULL,
	remaining_fraction REAL NOT NULL DEFAULT 1.0,
	prev_remaining_fraction REAL NOT NULL DEFAULT -1.0,
	prev_observed_at TEXT NOT NULL DEFAULT '',
	reset_time TEXT NOT NULL DEFAULT '',
	observed_at TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT 'cli',
	reported_by_member_id INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	detected_reset_remaining_fraction REAL NOT NULL DEFAULT -1,
	PRIMARY KEY(carpool_id, bucket_id),
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS telegram_configs (
	carpool_id INTEGER PRIMARY KEY,
	enabled INTEGER NOT NULL DEFAULT 0,
	bot_token TEXT NOT NULL DEFAULT '',
	allow_member_code_bind INTEGER NOT NULL DEFAULT 1,
	group_chat_id TEXT NOT NULL DEFAULT '',
	admin_chat_id TEXT NOT NULL DEFAULT '',
	notify_warn_target TEXT NOT NULL DEFAULT 'admin',
	notify_critical_target TEXT NOT NULL DEFAULT 'both',
	notify_digest_target TEXT NOT NULL DEFAULT 'group',
	digest_enabled INTEGER NOT NULL DEFAULT 0,
	digest_hour INTEGER NOT NULL DEFAULT 22,
	gap_alert_pct REAL NOT NULL DEFAULT 15,
	pool_low_thresholds TEXT NOT NULL DEFAULT '50,20,10',
	silent_start_hour INTEGER NOT NULL DEFAULT 23,
	silent_end_hour INTEGER NOT NULL DEFAULT 8,
	muted_until TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS member_enroll_grants (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	member_id INTEGER NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	expires_at TEXT NOT NULL,
	used_at TEXT NOT NULL DEFAULT '',
	issued_by TEXT NOT NULL DEFAULT 'admin',
	created_at TEXT NOT NULL,
	FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_member_enroll_grants_lookup ON member_enroll_grants(carpool_id, member_id);

CREATE TABLE IF NOT EXISTS alert_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	carpool_id INTEGER NOT NULL,
	member_id INTEGER NOT NULL DEFAULT 0,
	rule_key TEXT NOT NULL,
	severity TEXT NOT NULL DEFAULT 'info',
	title TEXT NOT NULL,
	message TEXT NOT NULL,
	target_chat TEXT NOT NULL DEFAULT '',
	sent_at TEXT NOT NULL,
	resolved_at TEXT NOT NULL DEFAULT '',
	FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_alert_events_lookup ON alert_events(carpool_id, rule_key, sent_at);
`
	if _, err := s.db.Exec(schema); err != nil {
		return err
	}

	// 有序版本化迁移（PRAGMA user_version）
	var userVer int
	if err := s.db.QueryRow(`PRAGMA user_version`).Scan(&userVer); err != nil {
		return err
	}
	if userVer < 2 {
		if err := s.migrateV0ToV2(); err != nil {
			return err
		}
	}
	if userVer < 3 {
		if err := s.migrateV2ToV3(); err != nil {
			return err
		}
	}
	if userVer < 4 {
		if err := s.migrateV3ToV4(); err != nil {
			return err
		}
	}
	if userVer < 5 {
		if err := s.migrateV4ToV5(); err != nil {
			return err
		}
	}
	if userVer < 6 {
		if err := s.migrateV5ToV6(); err != nil {
			return err
		}
	}
	if userVer < 7 {
		if err := s.migrateV6ToV7(); err != nil {
			return err
		}
	}
	if userVer < 8 {
		if err := s.migrateV7ToV8(); err != nil {
			return err
		}
	}
	if userVer < 9 {
		if err := s.migrateV8ToV9(); err != nil {
			return err
		}
	}
	if userVer < 10 {
		if err := s.migrateV9ToV10(); err != nil {
			return err
		}
	}
	if userVer < 11 {
		if err := s.migrateV10ToV11(); err != nil {
			return err
		}
	}
	if userVer < 12 {
		if err := s.migrateV11ToV12(); err != nil {
			return err
		}
	}
	if userVer < 13 {
		if err := s.migrateV12ToV13(); err != nil {
			return err
		}
	}

	// 校验外键完整性
	rows, err := s.db.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		return errors.New("SQLite 外键完整性校验失败 (foreign_key_check)")
	}
	return rows.Err()
}

func (s *ServerStore) tableHasSQLFragment(table, fragment string) (bool, error) {
	var sqlText string
	err := s.db.QueryRow(`SELECT COALESCE(sql, '') FROM sqlite_master WHERE type='table' AND name=?`, table).Scan(&sqlText)
	if errors.Is(err, sql.ErrNoRows) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return strings.Contains(strings.ToLower(strings.ReplaceAll(sqlText, " ", "")), strings.ToLower(strings.ReplaceAll(fragment, " ", ""))), nil
}

// migrateV0ToV2 在单事务内重建缺少复合键/外键的旧版表、去重历史日报、补齐 member_tokens，
// 仅在提交且 foreign_key_check 通过后才推进 PRAGMA user_version = 2。
func (s *ServerStore) migrateV0ToV2() error {
	needMembers, err := s.tableHasSQLFragment("members", "UNIQUE(carpool_id,id)")
	if err != nil {
		return err
	}
	needTokens, err := s.tableHasSQLFragment("member_tokens", "FOREIGNKEY(carpool_id,member_id)")
	if err != nil {
		return err
	}
	needUsage, err := s.tableHasSQLFragment("usage_events", "FOREIGNKEY(carpool_id,member_id)")
	if err != nil {
		return err
	}
	needOverrides, err := s.tableHasSQLFragment("member_quota_overrides", "FOREIGNKEY(carpool_id,member_id)")
	if err != nil {
		return err
	}
	rebuildAny := !needMembers || !needTokens || !needUsage || !needOverrides

	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	if rebuildAny {
		if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys = OFF`); err != nil {
			return err
		}
		defer func() {
			_, _ = conn.ExecContext(context.Background(), `PRAGMA foreign_keys = ON`)
		}()
	}

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if !needMembers {
		stmts := []string{
			`CREATE TABLE members_v2 (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				carpool_id INTEGER NOT NULL,
				email TEXT NOT NULL,
				name TEXT NOT NULL,
				note TEXT NOT NULL DEFAULT '',
				tg_user_id TEXT NOT NULL DEFAULT '',
				role TEXT NOT NULL DEFAULT 'member',
				share_weight REAL NOT NULL DEFAULT 1.0,
				share_gemini_pct REAL NOT NULL DEFAULT -1.0,
				share_3p_pct REAL NOT NULL DEFAULT -1.0,
				device_token_hash TEXT NOT NULL DEFAULT '',
				device_token_prefix TEXT NOT NULL DEFAULT '',
				enabled INTEGER NOT NULL DEFAULT 1,
				last_heartbeat_at TEXT NOT NULL DEFAULT '',
				agent_version TEXT NOT NULL DEFAULT '',
				agent_os TEXT NOT NULL DEFAULT '',
				detected_account_mask TEXT NOT NULL DEFAULT '',
				account_match_status TEXT NOT NULL DEFAULT 'unknown',
				filtered_count INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				UNIQUE(carpool_id, email),
				UNIQUE(carpool_id, id),
				FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
			)`,
			`INSERT INTO members_v2(
				id, carpool_id, email, name, note, tg_user_id, role,
				share_weight, share_gemini_pct, share_3p_pct,
				device_token_hash, device_token_prefix, enabled, last_heartbeat_at,
				agent_version, agent_os, detected_account_mask, account_match_status, filtered_count, created_at
			) SELECT
				id, carpool_id, email, name, note, tg_user_id, role,
				share_weight, share_gemini_pct, share_3p_pct,
				COALESCE(device_token_hash, ''), COALESCE(device_token_prefix, ''), enabled, last_heartbeat_at,
				agent_version, agent_os, detected_account_mask, account_match_status, filtered_count, created_at
			FROM members`,
			`DROP TABLE members`,
			`ALTER TABLE members_v2 RENAME TO members`,
		}
		for _, q := range stmts {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}

	if !needTokens {
		stmts := []string{
			`CREATE TABLE member_tokens_v2 (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				member_id INTEGER NOT NULL,
				carpool_id INTEGER NOT NULL,
				token_hash TEXT NOT NULL UNIQUE,
				token_prefix TEXT NOT NULL,
				client_type TEXT NOT NULL DEFAULT 'go',
				label TEXT NOT NULL DEFAULT '',
				device_id TEXT NOT NULL DEFAULT '',
				account_match TEXT NOT NULL DEFAULT 'unknown',
				last_usage_at TEXT NOT NULL DEFAULT '',
				agent_os TEXT NOT NULL DEFAULT '',
				agent_version TEXT NOT NULL DEFAULT '',
				created_at TEXT NOT NULL,
				last_used_at TEXT NOT NULL DEFAULT '',
				FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
				FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
			)`,
			`INSERT INTO member_tokens_v2(
				id, member_id, carpool_id, token_hash, token_prefix, client_type, label,
				device_id, account_match, last_usage_at, agent_os, agent_version, created_at, last_used_at
			) SELECT
				id, member_id, carpool_id, token_hash, token_prefix, client_type, label,
				device_id, account_match, last_usage_at, agent_os, agent_version, created_at, last_used_at
			FROM member_tokens`,
			`DROP TABLE member_tokens`,
			`ALTER TABLE member_tokens_v2 RENAME TO member_tokens`,
			`CREATE INDEX IF NOT EXISTS idx_member_tokens_carpool_member ON member_tokens(carpool_id, member_id)`,
		}
		for _, q := range stmts {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}

	if !needUsage {
		stmts := []string{
			`CREATE TABLE usage_events_v2 (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				carpool_id INTEGER NOT NULL,
				member_id INTEGER NOT NULL,
				session_hash TEXT NOT NULL,
				step_index INTEGER NOT NULL,
				created_at TEXT NOT NULL,
				model TEXT NOT NULL,
				input_tokens INTEGER NOT NULL DEFAULT 0,
				cache_read_tokens INTEGER NOT NULL DEFAULT 0,
				output_tokens INTEGER NOT NULL DEFAULT 0,
				ingested_at TEXT NOT NULL,
				UNIQUE(carpool_id, member_id, session_hash, step_index),
				FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
				FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
			)`,
			`INSERT INTO usage_events_v2(
				id, carpool_id, member_id, session_hash, step_index, created_at, model,
				input_tokens, cache_read_tokens, output_tokens, ingested_at
			) SELECT
				id, carpool_id, member_id, session_hash, step_index, created_at, model,
				input_tokens, cache_read_tokens, output_tokens, ingested_at
			FROM usage_events`,
			`DROP TABLE usage_events`,
			`ALTER TABLE usage_events_v2 RENAME TO usage_events`,
			`CREATE INDEX IF NOT EXISTS idx_usage_carpool_created ON usage_events(carpool_id, created_at)`,
			`CREATE INDEX IF NOT EXISTS idx_usage_carpool_member_created ON usage_events(carpool_id, member_id, created_at)`,
		}
		for _, q := range stmts {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}

	if !needOverrides {
		stmts := []string{
			`CREATE TABLE member_quota_overrides_v2 (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				carpool_id INTEGER NOT NULL,
				member_id INTEGER NOT NULL,
				pool TEXT NOT NULL,
				window_key TEXT NOT NULL,
				quota_pct REAL NOT NULL,
				updated_at TEXT NOT NULL,
				UNIQUE(carpool_id, member_id, pool, window_key),
				FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
				FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
			)`,
			`INSERT INTO member_quota_overrides_v2(id, carpool_id, member_id, pool, window_key, quota_pct, updated_at)
			SELECT id, carpool_id, member_id, pool, window_key, quota_pct, updated_at FROM member_quota_overrides`,
			`DROP TABLE member_quota_overrides`,
			`ALTER TABLE member_quota_overrides_v2 RENAME TO member_quota_overrides`,
		}
		for _, q := range stmts {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
	}

	// 去重历史 daily_digest:YYYY-MM-DD 记录，保留最早一条
	if _, err := tx.Exec(`
		DELETE FROM alert_events
		WHERE rule_key LIKE 'daily_digest:____-__-__'
		  AND id NOT IN (
			SELECT MIN(id) FROM alert_events
			WHERE rule_key LIKE 'daily_digest:____-__-__'
			GROUP BY carpool_id, rule_key
		  )
	`); err != nil {
		return err
	}
	// 补齐仅存在于旧 members.device_token_hash 的 member_tokens 行
	if _, err := tx.Exec(`
		INSERT OR IGNORE INTO member_tokens(member_id, carpool_id, token_hash, token_prefix, client_type, label, created_at)
		SELECT id, carpool_id, device_token_hash, device_token_prefix, 'go', '迁移设备', created_at
		FROM members
		WHERE device_token_hash <> ''
		  AND device_token_hash NOT IN (SELECT token_hash FROM member_tokens)
	`); err != nil {
		return err
	}
	// 创建日报唯一索引
	if _, err := tx.Exec(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_events_daily_digest_unique
		ON alert_events(carpool_id, rule_key)
		WHERE rule_key LIKE 'daily_digest:____-__-__'
	`); err != nil {
		return err
	}

	// 在同一事务内校验外键完整性：任何跨租户脏数据都会触发回滚，保持旧库在 user_version=0 不变。
	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("迁移后外键完整性校验失败 (foreign_key_check)，已回滚至原数据库版本")
	}
	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 2`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV2ToV3 为 carpools 表幂等添加 code_enc 列（默认空串兼容旧车队），并推进 PRAGMA user_version = 3。
func (s *ServerStore) migrateV2ToV3() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	colRows, err := tx.QueryContext(ctx, `PRAGMA table_info(carpools)`)
	if err != nil {
		return err
	}
	hasCodeEnc := false
	for colRows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := colRows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = colRows.Close()
			return err
		}
		if name == "code_enc" {
			hasCodeEnc = true
		}
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return colErr
	}

	if !hasCodeEnc {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE carpools ADD COLUMN code_enc TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v2->v3 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 3`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV3ToV4 为存量车队一次性无损补齐新增的 Orchestrator 默认模型费率（绝不覆盖站长已自定义单价），并推进 PRAGMA user_version = 4。
func (s *ServerStore) migrateV3ToV4() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	targets := map[string]struct{}{
		"gemini-pro-orchestrator-neon": {},
		"gemini-pro-orchestrator":      {},
		"gemini-flash-worker-agy":      {},
	}
	now := time.Now().UTC().Format(time.RFC3339)
	for _, p := range pricing.DefaultPrices() {
		pattern := strings.ToLower(strings.TrimSpace(p.ModelPattern))
		if _, ok := targets[pattern]; !ok {
			continue
		}
		enabledInt := 0
		if p.Enabled {
			enabledInt = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO model_pricing(
				carpool_id, model_pattern, match_type, pool, input_price, cache_read_price, output_price, note, enabled, updated_at
			)
			SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM carpools
		`, pattern, pricing.NormalizeMatchType(p.MatchType), pricing.NormalizePool(p.Pool),
			p.InputPrice, p.CacheReadPrice, p.OutputPrice, p.Note, enabledInt, now); err != nil {
			return fmt.Errorf("补齐默认模型费率 %s 失败: %w", pattern, err)
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v3->v4 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 4`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV4ToV5 为 carpools 表幂等添加 plan_name 列（默认空串兼容旧车队），并推进 PRAGMA user_version = 5。
func (s *ServerStore) migrateV4ToV5() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	colRows, err := tx.QueryContext(ctx, `PRAGMA table_info(carpools)`)
	if err != nil {
		return err
	}
	hasPlanName := false
	for colRows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := colRows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = colRows.Close()
			return err
		}
		if name == "plan_name" {
			hasPlanName = true
		}
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return colErr
	}

	if !hasPlanName {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE carpools ADD COLUMN plan_name TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v4->v5 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 5`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV5ToV6 为 members 添加个人 Telegram 推送偏好与静音列、为 telegram_configs 添加自助绑定开关，
// 并创建 member_tg_bind_tokens 表，最后校验外键并推进 PRAGMA user_version = 6。
func (s *ServerStore) migrateV5ToV6() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	memCols := map[string]bool{}
	colRows, err := tx.QueryContext(ctx, `PRAGMA table_info(members)`)
	if err != nil {
		return err
	}
	for colRows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := colRows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = colRows.Close()
			return err
		}
		memCols[name] = true
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return colErr
	}

	memAlters := []struct {
		col  string
		stmt string
	}{
		{"tg_notify_alerts", `ALTER TABLE members ADD COLUMN tg_notify_alerts INTEGER NOT NULL DEFAULT 1`},
		{"tg_notify_digest", `ALTER TABLE members ADD COLUMN tg_notify_digest INTEGER NOT NULL DEFAULT 1`},
		{"tg_notify_pool_low", `ALTER TABLE members ADD COLUMN tg_notify_pool_low INTEGER NOT NULL DEFAULT 1`},
		{"tg_muted_until", `ALTER TABLE members ADD COLUMN tg_muted_until TEXT NOT NULL DEFAULT ''`},
	}
	for _, a := range memAlters {
		if !memCols[a.col] {
			if _, err := tx.ExecContext(ctx, a.stmt); err != nil {
				return err
			}
		}
	}

	hasAllowCodeBind := false
	tgRows, err := tx.QueryContext(ctx, `PRAGMA table_info(telegram_configs)`)
	if err != nil {
		return err
	}
	for tgRows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := tgRows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = tgRows.Close()
			return err
		}
		if name == "allow_member_code_bind" {
			hasAllowCodeBind = true
		}
	}
	tgErr := tgRows.Err()
	_ = tgRows.Close()
	if tgErr != nil {
		return tgErr
	}
	if !hasAllowCodeBind {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE telegram_configs ADD COLUMN allow_member_code_bind INTEGER NOT NULL DEFAULT 1`); err != nil {
			return err
		}
	}

	if _, err := tx.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS member_tg_bind_tokens (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			carpool_id INTEGER NOT NULL,
			member_id INTEGER NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			expires_at TEXT NOT NULL,
			used_at TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
			FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
		)
	`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		CREATE INDEX IF NOT EXISTS idx_member_tg_bind_tokens_lookup ON member_tg_bind_tokens(carpool_id, member_id)
	`); err != nil {
		return err
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v5->v6 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 6`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV6ToV7 创建 usage_adjustments 表与索引（仅在事务内建表以保障旧库脏数据回滚语义），
// 校验外键完整性并推进 PRAGMA user_version = 7。
func (s *ServerStore) migrateV6ToV7() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	stmts := []string{
		`CREATE TABLE IF NOT EXISTS usage_adjustments (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			carpool_id INTEGER NOT NULL,
			member_id INTEGER NOT NULL,
			pool TEXT NOT NULL DEFAULT 'gemini' CHECK(pool IN ('gemini', 'claude_gpt')),
			amount_usd REAL NOT NULL,
			effective_at TEXT NOT NULL,
			note TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			FOREIGN KEY(carpool_id, member_id) REFERENCES members(carpool_id, id) ON DELETE CASCADE,
			FOREIGN KEY(carpool_id) REFERENCES carpools(id) ON DELETE CASCADE
		)`,
		`CREATE INDEX IF NOT EXISTS idx_usage_adjustments_carpool_effective ON usage_adjustments(carpool_id, effective_at)`,
		`CREATE INDEX IF NOT EXISTS idx_usage_adjustments_carpool_member_effective ON usage_adjustments(carpool_id, member_id, effective_at)`,
	}
	for _, stmt := range stmts {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v6->v7 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 7`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV7ToV8 为 carpool_quota_snapshots 幂等添加官方周期重置锚点列，
// 仅在事务内 ALTER 并校验外键完整性通过后推进 PRAGMA user_version = 8。
func (s *ServerStore) migrateV7ToV8() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	snapCols := map[string]bool{}
	colRows, err := tx.QueryContext(ctx, `PRAGMA table_info(carpool_quota_snapshots)`)
	if err != nil {
		return err
	}
	for colRows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := colRows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = colRows.Close()
			return err
		}
		snapCols[name] = true
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return colErr
	}

	alters := []struct {
		col  string
		stmt string
	}{
		{"detected_reset_at", `ALTER TABLE carpool_quota_snapshots ADD COLUMN detected_reset_at TEXT NOT NULL DEFAULT ''`},
		{"reset_reason", `ALTER TABLE carpool_quota_snapshots ADD COLUMN reset_reason TEXT NOT NULL DEFAULT ''`},
	}
	for _, a := range alters {
		if !snapCols[a.col] {
			if _, err := tx.ExecContext(ctx, a.stmt); err != nil {
				return err
			}
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v7->v8 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 8`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV8ToV9 为 carpool_quota_snapshots 幂等添加重置基线剩余比例列，
// 仅在事务内 ALTER 并校验外键完整性通过后推进 PRAGMA user_version = 9。
func (s *ServerStore) migrateV8ToV9() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	snapCols := map[string]bool{}
	colRows, err := tx.QueryContext(ctx, `PRAGMA table_info(carpool_quota_snapshots)`)
	if err != nil {
		return err
	}
	for colRows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := colRows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = colRows.Close()
			return err
		}
		snapCols[name] = true
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return colErr
	}

	if !snapCols["detected_reset_remaining_fraction"] {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE carpool_quota_snapshots ADD COLUMN detected_reset_remaining_fraction REAL NOT NULL DEFAULT -1`); err != nil {
			return err
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v8->v9 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 9`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV9ToV10 为 pool_settings 幂等添加历史校准基线与周期键列，
// 仅在事务内 ALTER 并校验外键完整性通过后推进 PRAGMA user_version = 10。
func (s *ServerStore) migrateV9ToV10() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	cols := map[string]bool{}
	colRows, err := tx.QueryContext(ctx, `PRAGMA table_info(pool_settings)`)
	if err != nil {
		return err
	}
	for colRows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := colRows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = colRows.Close()
			return err
		}
		cols[name] = true
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return colErr
	}

	alters := []struct {
		col  string
		stmt string
	}{
		{"cap_5h_prev_calibrated", `ALTER TABLE pool_settings ADD COLUMN cap_5h_prev_calibrated REAL NOT NULL DEFAULT 0`},
		{"cap_7d_prev_calibrated", `ALTER TABLE pool_settings ADD COLUMN cap_7d_prev_calibrated REAL NOT NULL DEFAULT 0`},
		{"cap_5h_calibrated_cycle", `ALTER TABLE pool_settings ADD COLUMN cap_5h_calibrated_cycle TEXT NOT NULL DEFAULT ''`},
		{"cap_7d_calibrated_cycle", `ALTER TABLE pool_settings ADD COLUMN cap_7d_calibrated_cycle TEXT NOT NULL DEFAULT ''`},
	}
	for _, a := range alters {
		if !cols[a.col] {
			if _, err := tx.ExecContext(ctx, a.stmt); err != nil {
				return err
			}
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v9->v10 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 10`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV10ToV11 为 pool_settings 幂等添加 30d 统计起点重置锚点列（默认留空，不自动回填周池锚点，
// 仅用于站长手动 30d 归零/撤销），校验外键完整性通过后推进 PRAGMA user_version = 11。
func (s *ServerStore) migrateV10ToV11() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	cols := map[string]bool{}
	colRows, err := tx.QueryContext(ctx, `PRAGMA table_info(pool_settings)`)
	if err != nil {
		return err
	}
	for colRows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := colRows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = colRows.Close()
			return err
		}
		cols[name] = true
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return colErr
	}

	alters := []struct {
		col  string
		stmt string
	}{
		{"reset_30d_at", `ALTER TABLE pool_settings ADD COLUMN reset_30d_at TEXT NOT NULL DEFAULT ''`},
		{"reset_30d_reason", `ALTER TABLE pool_settings ADD COLUMN reset_30d_reason TEXT NOT NULL DEFAULT ''`},
	}
	for _, a := range alters {
		if !cols[a.col] {
			if _, err := tx.ExecContext(ctx, a.stmt); err != nil {
				return err
			}
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v10->v11 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 11`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV11ToV12 幂等添加活跃设备去重复合索引并归一化存量 agent_os 字符串（如 win32/x64 -> windows/amd64），
// 校验外键完整性通过后推进 PRAGMA user_version = 12。
func (s *ServerStore) migrateV11ToV12() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		CREATE INDEX IF NOT EXISTS idx_member_tokens_active_lookup
		  ON member_tokens(carpool_id, member_id, last_used_at, account_match, device_id)
	`); err != nil {
		return err
	}

	type osUpdate struct {
		id  int64
		val string
	}
	normalizeTableOS := func(table string) error {
		rows, qErr := tx.QueryContext(ctx, `SELECT id, agent_os FROM `+table+` WHERE agent_os != ''`)
		if qErr != nil {
			return qErr
		}
		var updates []osUpdate
		for rows.Next() {
			var id int64
			var raw string
			if sErr := rows.Scan(&id, &raw); sErr != nil {
				_ = rows.Close()
				return sErr
			}
			if norm := NormalizeAgentOS(raw); norm != raw {
				updates = append(updates, osUpdate{id: id, val: norm})
			}
		}
		rErr := rows.Err()
		_ = rows.Close()
		if rErr != nil {
			return rErr
		}
		for _, u := range updates {
			if _, eErr := tx.ExecContext(ctx, `UPDATE `+table+` SET agent_os=? WHERE id=?`, u.val, u.id); eErr != nil {
				return eErr
			}
		}
		return nil
	}
	if err := normalizeTableOS("member_tokens"); err != nil {
		return err
	}
	if err := normalizeTableOS("members"); err != nil {
		return err
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v11->v12 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 12`); err != nil {
		return err
	}
	return tx.Commit()
}

// migrateV12ToV13 为 carpools 幂等添加 allow_member_self_enroll / max_member_devices 列，
// 为 member_enroll_grants 幂等添加 issued_by 列（默认 'admin'），为 members 幂等添加 tg_bind_source 列（默认 ''），
// 为 member_tokens 幂等添加 is_placeholder 列（默认 0），校验外键完整性后推进 PRAGMA user_version = 13。
func (s *ServerStore) migrateV12ToV13() error {
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	readTableCols := func(table string) (map[string]bool, error) {
		rows, qErr := tx.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
		if qErr != nil {
			return nil, qErr
		}
		cols := map[string]bool{}
		for rows.Next() {
			var cid int
			var name, colType string
			var notNull, pk int
			var dflt sql.NullString
			if sErr := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); sErr != nil {
				_ = rows.Close()
				return nil, sErr
			}
			cols[name] = true
		}
		rErr := rows.Err()
		_ = rows.Close()
		if rErr != nil {
			return nil, rErr
		}
		return cols, nil
	}

	cpCols, err := readTableCols("carpools")
	if err != nil {
		return err
	}
	if !cpCols["allow_member_self_enroll"] {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE carpools ADD COLUMN allow_member_self_enroll INTEGER NOT NULL DEFAULT 1`); err != nil {
			return err
		}
	}
	if !cpCols["max_member_devices"] {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE carpools ADD COLUMN max_member_devices INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}

	grantCols, err := readTableCols("member_enroll_grants")
	if err != nil {
		return err
	}
	if !grantCols["issued_by"] {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE member_enroll_grants ADD COLUMN issued_by TEXT NOT NULL DEFAULT 'admin'`); err != nil {
			return err
		}
	}

	memberCols, err := readTableCols("members")
	if err != nil {
		return err
	}
	if !memberCols["tg_bind_source"] {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE members ADD COLUMN tg_bind_source TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}

	tokCols, err := readTableCols("member_tokens")
	if err != nil {
		return err
	}
	if !tokCols["is_placeholder"] {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE member_tokens ADD COLUMN is_placeholder INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}

	fkRows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	hasViolation := fkRows.Next()
	fkErr := fkRows.Err()
	_ = fkRows.Close()
	if fkErr != nil {
		return fkErr
	}
	if hasViolation {
		return errors.New("v12->v13 迁移后外键完整性校验失败 (foreign_key_check)，已回滚")
	}

	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 13`); err != nil {
		return err
	}
	return tx.Commit()
}

func normalizeResetBaselineFraction(rf float64) float64 {
	if !math.IsNaN(rf) && !math.IsInf(rf, 0) && rf >= 0 && rf <= 1.0 {
		return rf
	}
	return -1.0
}

func (s *ServerStore) getOrInitCodeEncKey(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if env := strings.TrimSpace(os.Getenv("AGY_SCOUT_CODE_SECRET")); env != "" {
		return DeriveCodeEncKey(env), nil
	}
	var hexKey string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key=?`, settingCodeEncKey).Scan(&hexKey)
	if err == nil {
		if key, decErr := hex.DecodeString(strings.TrimSpace(hexKey)); decErr == nil && len(key) == 32 {
			return key, nil
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if _, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO settings(key, value, updated_at) VALUES(?, ?, ?)
	`, settingCodeEncKey, hex.EncodeToString(buf), now); err != nil {
		return nil, err
	}

	if err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key=?`, settingCodeEncKey).Scan(&hexKey); err != nil {
		return nil, err
	}
	key, err := hex.DecodeString(strings.TrimSpace(hexKey))
	if err != nil || len(key) != 32 {
		return nil, errors.New("数据库中的拼车码加密密钥无效")
	}
	return key, nil
}

func (s *ServerStore) getOrInitCodeEncKeyTx(tx *sql.Tx) ([]byte, error) {
	if env := strings.TrimSpace(os.Getenv("AGY_SCOUT_CODE_SECRET")); env != "" {
		return DeriveCodeEncKey(env), nil
	}
	var hexKey string
	err := tx.QueryRow(`SELECT value FROM settings WHERE key=?`, settingCodeEncKey).Scan(&hexKey)
	if err == nil {
		if key, decErr := hex.DecodeString(strings.TrimSpace(hexKey)); decErr == nil && len(key) == 32 {
			return key, nil
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if _, err := tx.Exec(`
		INSERT OR IGNORE INTO settings(key, value, updated_at) VALUES(?, ?, ?)
	`, settingCodeEncKey, hex.EncodeToString(buf), now); err != nil {
		return nil, err
	}

	if err := tx.QueryRow(`SELECT value FROM settings WHERE key=?`, settingCodeEncKey).Scan(&hexKey); err != nil {
		return nil, err
	}
	key, err := hex.DecodeString(strings.TrimSpace(hexKey))
	if err != nil || len(key) != 32 {
		return nil, errors.New("数据库中的拼车码加密密钥无效")
	}
	return key, nil
}

func validateMemberInCarpoolTx(tx *sql.Tx, carpoolID, memberID int64) error {
	return validateMemberInCarpoolTxContext(context.Background(), tx, carpoolID, memberID)
}

func validateMemberInCarpoolTxContext(ctx context.Context, tx *sql.Tx, carpoolID, memberID int64) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if memberID <= 0 {
		return nil
	}
	var exists int
	err := tx.QueryRowContext(ctx, `SELECT 1 FROM members WHERE carpool_id=? AND id=? LIMIT 1`, carpoolID, memberID).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrMemberNotFound
	}
	return err
}

// --- Settings ---

func (s *ServerStore) GetSetting(key string) (string, error) {
	var val string
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key=?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return val, err
}

func (s *ServerStore) SetSetting(key, value string) error {
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.Exec(`
		INSERT INTO settings(key, value, updated_at)
		VALUES(?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
	`, key, value, now)
	return err
}

// --- Bootstrap & Owner Auth ---

func (s *ServerStore) EnsureBootstrap(envOwnerKey string) (BootstrapResult, error) {
	var res BootstrapResult
	existingHash, err := s.GetSetting(settingOwnerKeyHash)
	if err != nil {
		return res, err
	}
	envKey := strings.TrimSpace(envOwnerKey)
	if envKey != "" {
		envHash := HashSecret(envKey)
		if existingHash != envHash {
			if err := s.SetSetting(settingOwnerKeyHash, envHash); err != nil {
				return res, err
			}
		}
	} else if existingHash == "" {
		plain, hash, _, err := GenerateSecretToken(ownerKeyPrefix)
		if err != nil {
			return res, err
		}
		if err := s.SetSetting(settingOwnerKeyHash, hash); err != nil {
			return res, err
		}
		res.GeneratedOwnerKey = plain
	}

	carpools, err := s.ListCarpools()
	if err != nil {
		return res, err
	}
	if len(carpools) == 0 {
		cp, code, err := s.CreateCarpool("默认拼车车队", 0)
		if err != nil {
			return res, err
		}
		res.DefaultCarpool = cp
		res.DefaultCarpoolCode = code
	}
	return res, nil
}

func (s *ServerStore) VerifyOwnerKey(plain string) (bool, error) {
	p := strings.TrimSpace(plain)
	if p == "" {
		return false, nil
	}
	storedHash, err := s.GetSetting(settingOwnerKeyHash)
	if err != nil || storedHash == "" {
		return false, err
	}
	return ConstantTimeHashEqual(HashSecret(p), storedHash), nil
}

// --- Carpools ---

func (s *ServerStore) CreateCarpool(name string, maxSeats int) (*Carpool, string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, "", errors.New("车队名称不能为空")
	}
	if maxSeats < 0 {
		maxSeats = 0
	}
	plainCode, codeHash, codeHint, err := GenerateCarpoolCode()
	if err != nil {
		return nil, "", err
	}
	now := time.Now().UTC().Format(time.RFC3339)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = tx.Rollback() }()

	encKey, err := s.getOrInitCodeEncKeyTx(tx)
	if err != nil {
		return nil, "", err
	}
	codeEnc, err := EncryptCarpoolCode(encKey, codeHash, plainCode)
	if err != nil {
		return nil, "", err
	}

	res, err := tx.Exec(`
		INSERT INTO carpools(name, code_hash, code_hint, code_enc, max_seats, locked, bound_accounts, strict_account_match, created_at, updated_at)
		VALUES(?, ?, ?, ?, ?, 0, '', 1, ?, ?)
	`, name, codeHash, codeHint, codeEnc, maxSeats, now, now)
	if err != nil {
		return nil, "", err
	}
	carpoolID, err := res.LastInsertId()
	if err != nil {
		return nil, "", err
	}

	if err = seedCarpoolDefaultsTx(tx, carpoolID, now); err != nil {
		return nil, "", err
	}
	if err = tx.Commit(); err != nil {
		return nil, "", err
	}

	return &Carpool{
		ID:                 carpoolID,
		Name:               name,
		CodeHint:           codeHint,
		CanRevealCode:      true,
		MaxSeats:           maxSeats,
		Locked:             false,
		BoundAccounts:      "",
		StrictAccountMatch: true,
		CreatedAt:          now,
		UpdatedAt:          now,
	}, plainCode, nil
}

func seedCarpoolDefaultsTx(tx *sql.Tx, carpoolID int64, now string) error {
	for _, p := range pricing.DefaultPrices() {
		enabledInt := 0
		if p.Enabled {
			enabledInt = 1
		}
		if _, err := tx.Exec(`
			INSERT INTO model_pricing(carpool_id, model_pattern, match_type, pool, input_price, cache_read_price, output_price, note, enabled, updated_at)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, carpoolID, strings.ToLower(p.ModelPattern), pricing.NormalizeMatchType(p.MatchType), pricing.NormalizePool(p.Pool),
			p.InputPrice, p.CacheReadPrice, p.OutputPrice, p.Note, enabledInt, now); err != nil {
			return err
		}
	}

	pools := []struct {
		pool   string
		cap5h  float64
		cap7d  float64
		cap30d float64
	}{
		{pricing.PoolGemini, DefaultGeminiCap5hUSD, DefaultGeminiCap7dUSD, DefaultGeminiCap30dUSD},
		{pricing.PoolClaudeGPT, DefaultClaudeGPTCap5hUSD, DefaultClaudeGPTCap7dUSD, DefaultClaudeGPTCap30dUSD},
	}
	for _, ps := range pools {
		if _, err := tx.Exec(`
			INSERT INTO pool_settings(carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd, cap_5h_calibrated, cap_7d_calibrated, cycle_start_override, updated_at)
			VALUES(?, ?, ?, ?, ?, 0, 0, '', ?)
		`, carpoolID, ps.pool, ps.cap5h, ps.cap7d, ps.cap30d, now); err != nil {
			return err
		}
	}

	defaultRules := []LimitRule{
		{
			Name:            "Claude/GPT 自然日限",
			Pool:            pricing.PoolClaudeGPT,
			WindowType:      "calendar_day",
			WindowSeconds:   86400,
			Basis:           "member_quota",
			ReferenceWindow: "7d",
			WarnPct:         25,
			LimitPct:        35,
			CooldownMinutes: 120,
			Enabled:         true,
		},
		{
			Name:            "Claude/GPT 15分钟突增保护",
			Pool:            pricing.PoolClaudeGPT,
			WindowType:      "rolling",
			WindowSeconds:   900,
			Basis:           "pool",
			ReferenceWindow: "5h",
			WarnPct:         15,
			LimitPct:        25,
			CooldownMinutes: 30,
			Enabled:         true,
		},
	}
	for _, r := range defaultRules {
		if _, err := tx.Exec(`
			INSERT INTO limit_rules(carpool_id, member_id, name, pool, window_type, window_seconds, basis, reference_window, warn_pct, limit_pct, cooldown_minutes, enabled, created_at, updated_at)
			VALUES(?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
		`, carpoolID, r.Name, r.Pool, r.WindowType, r.WindowSeconds, r.Basis, r.ReferenceWindow, r.WarnPct, r.LimitPct, r.CooldownMinutes, now, now); err != nil {
			return err
		}
	}

	if _, err := tx.Exec(`
		INSERT INTO telegram_configs(
			carpool_id, enabled, bot_token, allow_member_code_bind, group_chat_id, admin_chat_id,
			notify_warn_target, notify_critical_target, notify_digest_target,
			digest_enabled, digest_hour, gap_alert_pct, pool_low_thresholds,
			silent_start_hour, silent_end_hour, muted_until, updated_at
		) VALUES(?, 0, '', 1, '', '', 'admin', 'both', 'group', 0, 22, 15, '50,20,10', 23, 8, '', ?)
	`, carpoolID, now); err != nil {
		return err
	}
	return nil
}

const carpoolSelectColumns = `id, name, plan_name, code_hint, max_seats, locked, bound_accounts, strict_account_match, allow_member_self_enroll, max_member_devices, created_at, updated_at,
		       CASE WHEN code_enc <> '' THEN 1 ELSE 0 END`

func scanCarpool(sc interface{ Scan(dest ...any) error }) (*Carpool, error) {
	var cp Carpool
	var locked, strict, allowSelfEnroll, canReveal int
	if err := sc.Scan(&cp.ID, &cp.Name, &cp.PlanName, &cp.CodeHint, &cp.MaxSeats, &locked, &cp.BoundAccounts, &strict, &allowSelfEnroll, &cp.MaxMemberDevices, &cp.CreatedAt, &cp.UpdatedAt, &canReveal); err != nil {
		return nil, err
	}
	cp.Locked = locked == 1
	cp.StrictAccountMatch = strict == 1
	cp.AllowMemberSelfEnroll = allowSelfEnroll != 0
	cp.CanRevealCode = canReveal == 1
	return &cp, nil
}

func (s *ServerStore) ListCarpools() ([]Carpool, error) {
	return s.ListCarpoolsContext(context.Background())
}

func (s *ServerStore) ListCarpoolsContext(ctx context.Context) ([]Carpool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+carpoolSelectColumns+` FROM carpools ORDER BY id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Carpool, 0)
	for rows.Next() {
		cp, err := scanCarpool(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *cp)
	}
	return out, rows.Err()
}

func (s *ServerStore) GetCarpoolByID(id int64) (*Carpool, error) {
	return s.GetCarpoolByIDContext(context.Background(), id)
}

func (s *ServerStore) GetCarpoolByIDContext(ctx context.Context, id int64) (*Carpool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cp, err := scanCarpool(s.db.QueryRowContext(ctx, `SELECT `+carpoolSelectColumns+` FROM carpools WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return cp, err
}

func (s *ServerStore) GetCarpoolByCode(rawCode string) (*Carpool, error) {
	norm := NormalizeCarpoolCode(rawCode)
	if norm == "" {
		return nil, nil
	}
	hash := HashSecret(norm)
	cp, err := scanCarpool(s.db.QueryRow(`SELECT `+carpoolSelectColumns+` FROM carpools WHERE code_hash=?`, hash))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !cp.CanRevealCode {
		s.tryBackfillCarpoolCodeEnc(context.Background(), cp, hash, norm)
	}
	return cp, nil
}

func (s *ServerStore) UpdateCarpoolSettings(carpoolID int64, name string, maxSeats int, boundAccounts string, strict bool) (*Carpool, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errors.New("车队名称不能为空")
	}
	if maxSeats < 0 {
		maxSeats = 0
	}
	normBound := scanner.FormatBoundAccounts(scanner.ParseBoundAccounts(boundAccounts))
	strictInt := 0
	if strict {
		strictInt = 1
	}
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.Exec(`
		UPDATE carpools SET name=?, max_seats=?, bound_accounts=?, strict_account_match=?, updated_at=?
		WHERE id=?
	`, name, maxSeats, normBound, strictInt, now, carpoolID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrCarpoolNotFound
	}
	return s.GetCarpoolByID(carpoolID)
}

// UpdateCarpoolSettingsWithPlan 更新车队设置及可选套餐名称（按 Unicode rune 截断至最多 64 字符）。
func (s *ServerStore) UpdateCarpoolSettingsWithPlan(carpoolID int64, name, planName string, maxSeats int, boundAccounts string, strict bool) (*Carpool, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errors.New("车队名称不能为空")
	}
	if maxSeats < 0 {
		maxSeats = 0
	}
	planName = strings.TrimSpace(planName)
	if runes := []rune(planName); len(runes) > 64 {
		planName = string(runes[:64])
	}
	normBound := scanner.FormatBoundAccounts(scanner.ParseBoundAccounts(boundAccounts))
	strictInt := 0
	if strict {
		strictInt = 1
	}
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.Exec(`
		UPDATE carpools SET name=?, plan_name=?, max_seats=?, bound_accounts=?, strict_account_match=?, updated_at=?
		WHERE id=?
	`, name, planName, maxSeats, normBound, strictInt, now, carpoolID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrCarpoolNotFound
	}
	return s.GetCarpoolByID(carpoolID)
}

// CarpoolSettingsPatch 定义车队设置的增量更新字段；指针为 nil 时保持数据库当前值不变。
type CarpoolSettingsPatch struct {
	Name                  *string
	PlanName              *string
	MaxSeats              *int
	BoundAccounts         *string
	StrictAccountMatch    *bool
	AllowMemberSelfEnroll *bool
	MaxMemberDevices      *int
}

// UpdateCarpoolSettingsPatch 按给定字段增量更新车队设置，避免并发保存覆盖未传字段。
func (s *ServerStore) UpdateCarpoolSettingsPatch(carpoolID int64, patch CarpoolSettingsPatch) (*Carpool, error) {
	now := s.nowUTC().Format(time.RFC3339)
	setClauses := []string{"updated_at=?"}
	args := []any{now}

	if patch.Name != nil {
		name := strings.TrimSpace(*patch.Name)
		if name == "" {
			return nil, errors.New("车队名称不能为空")
		}
		setClauses = append(setClauses, "name=?")
		args = append(args, name)
	}
	if patch.PlanName != nil {
		planName := strings.TrimSpace(*patch.PlanName)
		if runes := []rune(planName); len(runes) > 64 {
			planName = string(runes[:64])
		}
		setClauses = append(setClauses, "plan_name=?")
		args = append(args, planName)
	}
	if patch.MaxSeats != nil {
		maxSeats := *patch.MaxSeats
		if maxSeats < 0 {
			maxSeats = 0
		}
		setClauses = append(setClauses, "max_seats=?")
		args = append(args, maxSeats)
	}
	if patch.BoundAccounts != nil {
		normBound := scanner.FormatBoundAccounts(scanner.ParseBoundAccounts(*patch.BoundAccounts))
		setClauses = append(setClauses, "bound_accounts=?")
		args = append(args, normBound)
	}
	if patch.StrictAccountMatch != nil {
		strictInt := 0
		if *patch.StrictAccountMatch {
			strictInt = 1
		}
		setClauses = append(setClauses, "strict_account_match=?")
		args = append(args, strictInt)
	}
	if patch.AllowMemberSelfEnroll != nil {
		allowInt := 0
		if *patch.AllowMemberSelfEnroll {
			allowInt = 1
		}
		setClauses = append(setClauses, "allow_member_self_enroll=?")
		args = append(args, allowInt)
	}
	if patch.MaxMemberDevices != nil {
		maxDev := *patch.MaxMemberDevices
		if maxDev < 0 || maxDev > MaxMemberDevicesLimit {
			return nil, fmt.Errorf("单成员最大设备数必须在 0~%d 之间（0 表示不限）", MaxMemberDevicesLimit)
		}
		setClauses = append(setClauses, "max_member_devices=?")
		args = append(args, maxDev)
	}
	args = append(args, carpoolID)

	res, err := s.db.Exec(`UPDATE carpools SET `+strings.Join(setClauses, ", ")+` WHERE id=?`, args...)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrCarpoolNotFound
	}
	return s.GetCarpoolByID(carpoolID)
}

func (s *ServerStore) SetCarpoolLocked(carpoolID int64, locked bool) (*Carpool, error) {
	val := 0
	if locked {
		val = 1
	}
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.Exec(`UPDATE carpools SET locked=?, updated_at=? WHERE id=?`, val, now, carpoolID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrCarpoolNotFound
	}
	return s.GetCarpoolByID(carpoolID)
}

func (s *ServerStore) RotateCarpoolCode(carpoolID int64) (string, *Carpool, error) {
	plain, hash, hint, err := GenerateCarpoolCode()
	if err != nil {
		return "", nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339)

	tx, err := s.db.Begin()
	if err != nil {
		return "", nil, err
	}
	defer func() { _ = tx.Rollback() }()

	encKey, err := s.getOrInitCodeEncKeyTx(tx)
	if err != nil {
		return "", nil, err
	}
	codeEnc, err := EncryptCarpoolCode(encKey, hash, plain)
	if err != nil {
		return "", nil, err
	}

	res, err := tx.Exec(`UPDATE carpools SET code_hash=?, code_hint=?, code_enc=?, updated_at=? WHERE id=?`, hash, hint, codeEnc, now, carpoolID)
	if err != nil {
		return "", nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return "", nil, ErrCarpoolNotFound
	}
	if err := tx.Commit(); err != nil {
		return "", nil, err
	}
	cp, err := s.GetCarpoolByID(carpoolID)
	if err != nil {
		return "", nil, err
	}
	if cp == nil {
		return "", nil, ErrCarpoolNotFound
	}
	return plain, cp, nil
}

// RevealCarpoolCode 解密并返回指定车队保存的完整拼车码。
func (s *ServerStore) RevealCarpoolCode(carpoolID int64) (string, *Carpool, error) {
	var codeHash, codeEnc string
	err := s.db.QueryRow(`SELECT code_hash, code_enc FROM carpools WHERE id=?`, carpoolID).Scan(&codeHash, &codeEnc)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil, ErrCarpoolNotFound
	}
	if err != nil {
		return "", nil, err
	}
	if strings.TrimSpace(codeEnc) == "" {
		return "", nil, ErrCarpoolCodeUnavailable
	}
	encKey, err := s.getOrInitCodeEncKey(context.Background())
	if err != nil {
		return "", nil, err
	}
	plain, err := DecryptCarpoolCode(encKey, codeHash, codeEnc)
	if err != nil {
		return "", nil, ErrCarpoolCodeUnavailable
	}
	cp, err := s.GetCarpoolByID(carpoolID)
	if err != nil {
		return "", nil, err
	}
	if cp == nil {
		return "", nil, ErrCarpoolNotFound
	}
	return plain, cp, nil
}

// tryBackfillCarpoolCodeEncTx 在现有事务内为旧车队幂等补写加密拼车码副本（不修改 code_hash）。
func (s *ServerStore) tryBackfillCarpoolCodeEncTx(ctx context.Context, tx *sql.Tx, carpoolID int64, codeHash, normCode string) (bool, string) {
	if carpoolID <= 0 || ValidateCarpoolCodeFormat(normCode) != nil {
		return false, ""
	}
	if ctx == nil {
		ctx = context.Background()
	}
	encKey, err := s.getOrInitCodeEncKeyTx(tx)
	if err != nil {
		return false, ""
	}
	codeEnc, err := EncryptCarpoolCode(encKey, codeHash, normCode)
	if err != nil {
		return false, ""
	}
	hint := CarpoolCodeHint(normCode)
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := tx.ExecContext(ctx, `
		UPDATE carpools SET code_enc=?, code_hint=?, updated_at=?
		WHERE id=? AND code_hash=? AND code_enc=''
	`, codeEnc, hint, now, carpoolID, codeHash)
	if err != nil {
		return false, ""
	}
	if n, _ := res.RowsAffected(); n > 0 {
		return true, hint
	}
	return false, ""
}

// tryBackfillCarpoolCodeEnc 静默尝试回填旧车队拼车码密文副本，失败时不中断正常业务流程。
func (s *ServerStore) tryBackfillCarpoolCodeEnc(ctx context.Context, cp *Carpool, codeHash, normCode string) {
	if cp == nil || cp.CanRevealCode || ValidateCarpoolCodeFormat(normCode) != nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return
	}
	defer func() { _ = tx.Rollback() }()
	updated, hint := s.tryBackfillCarpoolCodeEncTx(ctx, tx, cp.ID, codeHash, normCode)
	if !updated {
		return
	}
	if err := tx.Commit(); err != nil {
		return
	}
	cp.CanRevealCode = true
	if hint != "" {
		cp.CodeHint = hint
	}
}

// BackfillCarpoolCode 校验原拼车码与现有 code_hash 匹配后，在不更换拼车码的前提下补写/重写 code_enc 加密副本。
func (s *ServerStore) BackfillCarpoolCode(carpoolID int64, rawCode string) (*Carpool, error) {
	norm := NormalizeCarpoolCode(rawCode)
	if err := ValidateCarpoolCodeFormat(norm); err != nil {
		return nil, err
	}
	inputHash := HashSecret(norm)
	now := time.Now().UTC().Format(time.RFC3339)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var codeHash string
	err = tx.QueryRow(`SELECT code_hash FROM carpools WHERE id=?`, carpoolID).Scan(&codeHash)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrCarpoolNotFound
	}
	if err != nil {
		return nil, err
	}
	if !ConstantTimeHashEqual(inputHash, codeHash) {
		return nil, ErrCarpoolCodeMismatch
	}
	encKey, err := s.getOrInitCodeEncKeyTx(tx)
	if err != nil {
		return nil, err
	}
	codeEnc, err := EncryptCarpoolCode(encKey, codeHash, norm)
	if err != nil {
		return nil, err
	}
	hint := CarpoolCodeHint(norm)
	res, err := tx.Exec(`
		UPDATE carpools SET code_hint=?, code_enc=?, updated_at=?
		WHERE id=? AND code_hash=?
	`, hint, codeEnc, now, carpoolID, codeHash)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrCarpoolNotFound
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	cp, err := s.GetCarpoolByID(carpoolID)
	if err != nil {
		return nil, err
	}
	if cp == nil {
		return nil, ErrCarpoolNotFound
	}
	return cp, nil
}

func (s *ServerStore) DeleteCarpool(carpoolID int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var total int
	if err := tx.QueryRow(`SELECT COUNT(1) FROM carpools`).Scan(&total); err != nil {
		return err
	}
	if total <= 1 {
		return ErrLastCarpool
	}
	if _, err := tx.Exec(`DELETE FROM sessions WHERE carpool_id=? AND session_type='viewer'`, carpoolID); err != nil {
		return err
	}
	res, err := tx.Exec(`DELETE FROM carpools WHERE id=?`, carpoolID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrCarpoolNotFound
	}
	return tx.Commit()
}

// --- Sessions (owner & viewer ONLY) ---

func (s *ServerStore) CreateSession(sessionType string, carpoolID, memberID int64, now time.Time) (string, time.Time, error) {
	if sessionType != SessionTypeOwner && sessionType != SessionTypeViewer {
		return "", time.Time{}, errors.New("不支持的会话类型")
	}
	if memberID > 0 {
		return "", time.Time{}, errors.New("owner/viewer 会话不允许绑定 member_id")
	}
	plain, hash, _, err := GenerateSecretToken("agys_sess_")
	if err != nil {
		return "", time.Time{}, err
	}
	created := now.UTC()
	exp := created.Add(sessionTTL)
	_, err = s.db.Exec(`
		INSERT INTO sessions(token_hash, session_type, carpool_id, member_id, expires_at, created_at)
		VALUES(?, ?, ?, 0, ?, ?)
	`, hash, sessionType, carpoolID, exp.Format(time.RFC3339), created.Format(time.RFC3339))
	if err != nil {
		return "", time.Time{}, err
	}
	return plain, exp, nil
}

func (s *ServerStore) GetSession(plainToken string) (*Session, error) {
	return s.GetSessionAt(plainToken, time.Now().UTC())
}

func (s *ServerStore) GetSessionAt(plainToken string, now time.Time) (*Session, error) {
	if strings.TrimSpace(plainToken) == "" {
		return nil, nil
	}
	hash := HashSecret(plainToken)
	var sess Session
	err := s.db.QueryRow(`
		SELECT token_hash, session_type, carpool_id, member_id, expires_at, created_at
		FROM sessions WHERE token_hash=?
	`, hash).Scan(&sess.TokenHash, &sess.SessionType, &sess.CarpoolID, &sess.MemberID, &sess.ExpiresAt, &sess.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if exp, parseErr := time.Parse(time.RFC3339, sess.ExpiresAt); parseErr == nil && !exp.After(now.UTC()) {
		_, _ = s.db.Exec(`DELETE FROM sessions WHERE token_hash=?`, hash)
		return nil, nil
	}
	return &sess, nil
}

func (s *ServerStore) UpdateSessionCarpool(plainToken string, carpoolID int64) error {
	hash := HashSecret(plainToken)
	_, err := s.db.Exec(`UPDATE sessions SET carpool_id=? WHERE token_hash=?`, carpoolID, hash)
	return err
}

func (s *ServerStore) DeleteSession(plainToken string) error {
	if strings.TrimSpace(plainToken) == "" {
		return nil
	}
	_, err := s.db.Exec(`DELETE FROM sessions WHERE token_hash=?`, HashSecret(plainToken))
	return err
}

// --- Members & Tokens ---

// NormalizeClientType 将各端上报的 client_type / 旧版 client 别名归一化为 go | orca | magpie | cindy。
func NormalizeClientType(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case s == ClientTypeOrca || strings.HasPrefix(s, "orca"):
		return ClientTypeOrca
	case s == ClientTypeMagpie || strings.HasPrefix(s, "magpie"):
		return ClientTypeMagpie
	case s == ClientTypeCindy || strings.HasPrefix(s, "cindy"):
		return ClientTypeCindy
	default:
		return ClientTypeGo
	}
}

func normalizeMemberRole(raw string) string {
	if strings.EqualFold(strings.TrimSpace(raw), RoleAdmin) {
		return RoleAdmin
	}
	return RoleMember
}

func scanMember(sc interface{ Scan(dest ...any) error }) (*Member, error) {
	var m Member
	var enabled, tgAlerts, tgDigest, tgPoolLow int
	if err := sc.Scan(
		&m.ID, &m.CarpoolID, &m.Email, &m.Name, &m.Note, &m.TGUserID,
		&tgAlerts, &tgDigest, &tgPoolLow, &m.TGMutedUntil,
		&m.Role, &m.ShareWeight, &m.ShareGeminiPct, &m.Share3PPct,
		&m.DeviceTokenPrefix, &enabled, &m.LastHeartbeatAt, &m.AgentVersion,
		&m.AgentOS, &m.DetectedAccountMask, &m.AccountMatchStatus, &m.FilteredCount, &m.CreatedAt, &m.DeviceCount,
	); err != nil {
		return nil, err
	}
	m.Enabled = enabled == 1
	m.TGNotifyAlerts = tgAlerts == 1
	m.TGNotifyDigest = tgDigest == 1
	m.TGNotifyPoolLow = tgPoolLow == 1
	return &m, nil
}

const memberSelectCols = `
	m.id, m.carpool_id, m.email, m.name, m.note, m.tg_user_id,
	m.tg_notify_alerts, m.tg_notify_digest, m.tg_notify_pool_low, m.tg_muted_until,
	m.role, m.share_weight, m.share_gemini_pct, m.share_3p_pct,
	m.device_token_prefix, m.enabled, m.last_heartbeat_at, m.agent_version,
	m.agent_os, m.detected_account_mask, m.account_match_status, m.filtered_count, m.created_at,
	(SELECT COUNT(DISTINCT COALESCE(NULLIF(mt.device_id, ''), 'tok:' || mt.id))
	 FROM member_tokens mt
	 WHERE mt.member_id = m.id
	   AND mt.carpool_id = m.carpool_id
	   AND mt.last_used_at != ''
	   AND mt.last_used_at >= ?
	   AND (
	     mt.account_match = 'matched'
	     OR (mt.last_usage_at != '' AND mt.last_usage_at >= ?)
	     OR (mt.account_match IN ('unknown', '') AND mt.last_used_at >= ?)
	   )
	) AS device_count
`

func (s *ServerStore) ListMembers(carpoolID int64) ([]Member, error) {
	return s.ListMembersContext(context.Background(), carpoolID)
}

func (s *ServerStore) ListMembersContext(ctx context.Context, carpoolID int64) ([]Member, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cutoff7d := s.activeDeviceCutoff(s.nowUTC())
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+memberSelectCols+`
		FROM members m
		WHERE m.carpool_id=?
		ORDER BY m.id ASC
	`, cutoff7d, cutoff7d, cutoff7d, carpoolID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Member, 0)
	for rows.Next() {
		m, err := scanMember(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *m)
	}
	return out, rows.Err()
}

func (s *ServerStore) GetMemberByIDInCarpool(carpoolID, memberID int64) (*Member, error) {
	return s.getMemberByIDInCarpoolAt(context.Background(), carpoolID, memberID, s.nowUTC())
}

func (s *ServerStore) getMemberByIDInCarpoolAt(ctx context.Context, carpoolID, memberID int64, now time.Time) (*Member, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cutoff7d := s.activeDeviceCutoff(now)
	m, err := scanMember(s.db.QueryRowContext(ctx, `
		SELECT `+memberSelectCols+`
		FROM members m
		WHERE m.carpool_id=? AND m.id=?
	`, cutoff7d, cutoff7d, cutoff7d, carpoolID, memberID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return m, err
}

func (s *ServerStore) GetMemberByEmail(carpoolID int64, email string) (*Member, error) {
	norm := scanner.NormalizeEmail(email)
	cutoff7d := s.activeDeviceCutoff(s.nowUTC())
	m, err := scanMember(s.db.QueryRow(`
		SELECT `+memberSelectCols+`
		FROM members m
		WHERE m.carpool_id=? AND m.email=?
	`, cutoff7d, cutoff7d, cutoff7d, carpoolID, norm))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return m, err
}

func (s *ServerStore) FindMemberByTGUserID(carpoolID int64, tgUserID string) (*Member, error) {
	return s.FindMemberByTGUserIDContext(context.Background(), carpoolID, tgUserID)
}

func (s *ServerStore) FindMemberByTGUserIDContext(ctx context.Context, carpoolID int64, tgUserID string) (*Member, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	uid := strings.TrimSpace(tgUserID)
	if uid == "" {
		return nil, nil
	}
	cutoff7d := s.activeDeviceCutoff(s.nowUTC())
	m, err := scanMember(s.db.QueryRowContext(ctx, `
		SELECT `+memberSelectCols+`
		FROM members m
		WHERE m.carpool_id=? AND m.tg_user_id=?
		LIMIT 1
	`, cutoff7d, cutoff7d, cutoff7d, carpoolID, uid))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return m, err
}

func (s *ServerStore) CreateMember(carpoolID int64, email, name, note, tgUserID, role string, shareWeight, shareGeminiPct, share3PPct float64) (*Member, string, error) {
	normEmail := scanner.NormalizeEmail(email)
	if !scanner.IsValidEmail(normEmail) {
		return nil, "", ErrInvalidEmail
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = scanner.DefaultNicknameFromEmail(normEmail)
	}
	if math.IsNaN(shareWeight) || math.IsInf(shareWeight, 0) || shareWeight <= 0 {
		shareWeight = 1.0
	} else if shareWeight > 1e6 {
		shareWeight = 1e6
	}
	if math.IsNaN(shareGeminiPct) || math.IsInf(shareGeminiPct, 0) || shareGeminiPct < -1 || shareGeminiPct > 100 {
		shareGeminiPct = -1
	}
	if math.IsNaN(share3PPct) || math.IsInf(share3PPct, 0) || share3PPct < -1 || share3PPct > 100 {
		share3PPct = -1
	}
	plain, hash, prefix, err := GenerateSecretToken(deviceTokenPrefix)
	if err != nil {
		return nil, "", err
	}
	now := s.nowUTC().Format(time.RFC3339)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = tx.Rollback() }()

	trimmedTG := strings.TrimSpace(tgUserID)
	tgBindSource := ""
	if trimmedTG != "" {
		tgBindSource = TGBindSourceAdmin
	}
	res, err := tx.Exec(`
		INSERT INTO members(
			carpool_id, email, name, note, tg_user_id, tg_bind_source, role,
			share_weight, share_gemini_pct, share_3p_pct,
			device_token_hash, device_token_prefix, enabled, created_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
	`, carpoolID, normEmail, name, strings.TrimSpace(note), trimmedTG, tgBindSource, normalizeMemberRole(role),
		shareWeight, shareGeminiPct, share3PPct, hash, prefix, now)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return nil, "", ErrDuplicateEmail
		}
		return nil, "", err
	}
	memberID, err := res.LastInsertId()
	if err != nil {
		return nil, "", err
	}
	if _, err = tx.Exec(`
		INSERT INTO member_tokens(member_id, carpool_id, token_hash, token_prefix, client_type, label, account_match, agent_os, created_at, last_used_at, is_placeholder)
		VALUES(?, ?, ?, ?, 'go', '默认设备', 'unknown', '', ?, ?, 1)
	`, memberID, carpoolID, hash, prefix, now, now); err != nil {
		return nil, "", err
	}
	if err = tx.Commit(); err != nil {
		return nil, "", err
	}
	m, err := s.GetMemberByIDInCarpool(carpoolID, memberID)
	return m, plain, err
}

// CreateEnrollGrant 为指定成员签发一次性设备重新绑定授权令牌（agys_enr_...，默认 24h 有效）。
func (s *ServerStore) CreateEnrollGrant(carpoolID, memberID int64, ttl time.Duration) (string, time.Time, error) {
	if ttl <= 0 || ttl > 7*24*time.Hour {
		ttl = DefaultEnrollTTL
	}
	plain, hash, _, err := GenerateSecretToken(enrollTokenPrefix)
	if err != nil {
		return "", time.Time{}, err
	}
	now := s.nowUTC()
	exp := now.Add(ttl)

	tx, err := s.db.Begin()
	if err != nil {
		return "", time.Time{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if err := validateMemberInCarpoolTx(tx, carpoolID, memberID); err != nil {
		return "", time.Time{}, err
	}
	if _, err := tx.Exec(`
		INSERT INTO member_enroll_grants(carpool_id, member_id, token_hash, expires_at, used_at, issued_by, created_at)
		VALUES(?, ?, ?, ?, '', ?, ?)
	`, carpoolID, memberID, hash, exp.Format(time.RFC3339Nano), EnrollIssuerAdmin, now.Format(time.RFC3339Nano)); err != nil {
		return "", time.Time{}, err
	}
	if err := tx.Commit(); err != nil {
		return "", time.Time{}, err
	}
	return plain, exp, nil
}

// SelfEnrollGrantResult 表示成员自助签发一次性授权码的结果及设备上限状态。
type SelfEnrollGrantResult struct {
	EnrollToken      string
	ExpiresAt        time.Time
	DeviceCount      int
	MaxMemberDevices int
	AtDeviceLimit    bool
	RetryAfterSec    int
}

// SelfEnrollAuth 封装自助签发授权码时需在事务内复核的调用方凭据。
type SelfEnrollAuth struct {
	Issuer          string // EnrollIssuerMember | EnrollIssuerTelegram
	DeviceTokenID   int64  // Issuer == EnrollIssuerMember 时必填，事务内复核仍存在于 member_tokens
	DeviceTokenHash string // Issuer == EnrollIssuerMember 时必填，事务内同步复核 token_hash 未被同设备重绑轮换
	TelegramUserID  string // Issuer == EnrollIssuerTelegram 时必填，事务内复核仍与 members.tg_user_id 精确匹配且来源已核验
}

// CreateSelfEnrollGrantContext 为已启用成员自助签发短期一次性授权码（默认 15 分钟有效、每小时最多 5 次、同一时刻仅保留最新未用自助码）。
func (s *ServerStore) CreateSelfEnrollGrantContext(ctx context.Context, carpoolID, memberID int64, auth SelfEnrollAuth, ttl time.Duration) (*SelfEnrollGrantResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	normIssuer := strings.ToLower(strings.TrimSpace(auth.Issuer))
	if normIssuer != EnrollIssuerMember && normIssuer != EnrollIssuerTelegram {
		return nil, ErrDeviceTokenRevoked
	}
	if ttl <= 0 || ttl > 24*time.Hour {
		ttl = SelfEnrollTTL
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	cp, err := scanCarpool(tx.QueryRowContext(ctx, `SELECT `+carpoolSelectColumns+` FROM carpools WHERE id=?`, carpoolID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrCarpoolNotFound
	}
	if err != nil {
		return nil, err
	}
	if !cp.AllowMemberSelfEnroll {
		return nil, ErrSelfEnrollDisabled
	}
	if cp.Locked {
		return nil, ErrCarpoolLocked
	}

	var enabled int
	var tgUserID, tgBindSource string
	err = tx.QueryRowContext(ctx, `SELECT enabled, tg_user_id, tg_bind_source FROM members WHERE carpool_id=? AND id=?`, carpoolID, memberID).Scan(&enabled, &tgUserID, &tgBindSource)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrMemberNotFound
	}
	if err != nil {
		return nil, err
	}
	if enabled != 1 {
		return nil, ErrMemberDisabled
	}
	if normIssuer == EnrollIssuerTelegram {
		reqTG := strings.TrimSpace(auth.TelegramUserID)
		if reqTG == "" || strings.TrimSpace(tgUserID) != reqTG {
			return nil, ErrTelegramAuthMismatch
		}
		if tgBindSource != TGBindSourceToken && tgBindSource != TGBindSourceAdmin {
			return nil, ErrTelegramEnrollUnverified
		}
	} else {
		tokenHash := strings.TrimSpace(auth.DeviceTokenHash)
		if auth.DeviceTokenID <= 0 || tokenHash == "" {
			return nil, ErrDeviceTokenRevoked
		}
		var tokExists int
		if err := tx.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM member_tokens WHERE id=? AND carpool_id=? AND member_id=? AND token_hash=?
		`, auth.DeviceTokenID, carpoolID, memberID, tokenHash).Scan(&tokExists); err != nil {
			return nil, err
		}
		if tokExists != 1 {
			return nil, ErrDeviceTokenRevoked
		}
	}

	nowUTC := s.nowUTC()
	windowStart := nowUTC.Add(-SelfEnrollWindow)
	pruneCutoff := nowUTC.Add(-24 * time.Hour)

	rows, err := tx.QueryContext(ctx, `
		SELECT id, created_at, expires_at, used_at
		FROM member_enroll_grants
		WHERE carpool_id=? AND member_id=? AND issued_by != ?
	`, carpoolID, memberID, EnrollIssuerAdmin)
	if err != nil {
		return nil, err
	}
	recentCount := 0
	var earliestRecent time.Time
	var pruneIDs []int64
	for rows.Next() {
		var gid int64
		var createdStr, expStr, usedAt string
		if sErr := rows.Scan(&gid, &createdStr, &expStr, &usedAt); sErr != nil {
			_ = rows.Close()
			return nil, sErr
		}
		createdT, cErr := parseStrictRFC3339UTC(createdStr)
		expT, eErr := parseStrictRFC3339UTC(expStr)
		if cErr == nil {
			if !createdT.Before(windowStart) {
				recentCount++
				if earliestRecent.IsZero() || createdT.Before(earliestRecent) {
					earliestRecent = createdT
				}
			}
			if createdT.Before(pruneCutoff) && (strings.TrimSpace(usedAt) != "" || (eErr == nil && !expT.After(nowUTC))) {
				pruneIDs = append(pruneIDs, gid)
			}
		}
	}
	rErr := rows.Err()
	_ = rows.Close()
	if rErr != nil {
		return nil, rErr
	}

	if recentCount >= SelfEnrollMaxPerHour {
		retrySec := int(math.Ceil(earliestRecent.Add(SelfEnrollWindow).Sub(nowUTC).Seconds()))
		if retrySec < 1 {
			retrySec = 1
		}
		return &SelfEnrollGrantResult{RetryAfterSec: retrySec}, ErrSelfEnrollRateLimited
	}

	supersededTag := "superseded:" + nowUTC.Format(time.RFC3339)
	if _, err := tx.ExecContext(ctx, `
		UPDATE member_enroll_grants
		SET used_at=?
		WHERE carpool_id=? AND member_id=? AND used_at='' AND issued_by != ?
	`, supersededTag, carpoolID, memberID, EnrollIssuerAdmin); err != nil {
		return nil, err
	}
	for _, pid := range pruneIDs {
		if _, err := tx.ExecContext(ctx, `DELETE FROM member_enroll_grants WHERE id=?`, pid); err != nil {
			return nil, err
		}
	}

	plain, hash, _, err := GenerateSecretToken(enrollTokenPrefix)
	if err != nil {
		return nil, err
	}
	exp := nowUTC.Add(ttl)
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO member_enroll_grants(carpool_id, member_id, token_hash, expires_at, used_at, issued_by, created_at)
		VALUES(?, ?, ?, ?, '', ?, ?)
	`, carpoolID, memberID, hash, exp.Format(time.RFC3339Nano), normIssuer, nowUTC.Format(time.RFC3339Nano)); err != nil {
		return nil, err
	}

	var devCount int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM member_tokens WHERE carpool_id=? AND member_id=?`, carpoolID, memberID).Scan(&devCount); err != nil {
		return nil, err
	}
	var placeholderCount int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM member_tokens
		WHERE carpool_id=? AND member_id=?
		  AND is_placeholder=1 AND device_id='' AND last_usage_at=''
	`, carpoolID, memberID).Scan(&placeholderCount); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &SelfEnrollGrantResult{
		EnrollToken:      plain,
		ExpiresAt:        exp,
		DeviceCount:      devCount,
		MaxMemberDevices: cp.MaxMemberDevices,
		AtDeviceLimit:    cp.MaxMemberDevices > 0 && devCount >= cp.MaxMemberDevices && placeholderCount == 0,
	}, nil
}

// JoinCarpoolByCode 保持新成员零门槛 3 参数上车；已有成员必须通过 JoinCarpoolByCodeWithProof 提供凭据证明。
func (s *ServerStore) JoinCarpoolByCode(rawCode, email, name, clientType, deviceID, label, agentOS, agentVersion string) (*JoinCarpoolResult, error) {
	return s.JoinCarpoolByCodeWithProof(rawCode, email, name, clientType, deviceID, label, agentOS, agentVersion, "", "")
}

// JoinCarpoolByCodeWithProof 在单个原子事务内校验拼车码、锁车状态、座位上限、现有成员凭据证明并签发/轮换设备 Token。
// - 新邮箱（解锁车队）：允许直接 3 参数上车；
// - 已有成员：即使车队未锁，也必须提供匹配 (carpool_id, member_id) 的有效 Bearer token 或未使用/未过期 enroll_token。
func (s *ServerStore) JoinCarpoolByCodeWithProof(rawCode, email, name, clientType, deviceID, label, agentOS, agentVersion, bearerProof, enrollToken string) (*JoinCarpoolResult, error) {
	normCode := NormalizeCarpoolCode(rawCode)
	if normCode == "" {
		return nil, ErrCarpoolNotFound
	}
	normEmail := scanner.NormalizeEmail(email)
	if !scanner.IsValidEmail(normEmail) {
		return nil, ErrInvalidEmail
	}
	ct := NormalizeClientType(clientType)
	deviceID = NormalizeDeviceID(deviceID)
	agentOS = NormalizeAgentOS(agentOS)
	agentVersion = strings.TrimSpace(agentVersion)
	label = strings.TrimSpace(label)
	if label == "" {
		label = ct
	}
	nowUTC := s.nowUTC()
	now := nowUTC.Format(time.RFC3339)

	plain, hash, prefix, err := GenerateSecretToken(deviceTokenPrefix)
	if err != nil {
		return nil, err
	}

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	codeHash := HashSecret(normCode)
	cp, err := scanCarpool(tx.QueryRow(`SELECT `+carpoolSelectColumns+` FROM carpools WHERE code_hash=?`, codeHash))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrCarpoolNotFound
	}
	if err != nil {
		return nil, err
	}
	if cp.Locked {
		return nil, ErrCarpoolLocked
	}

	var existingID int64
	var existingEnabled int
	err = tx.QueryRow(`SELECT id, enabled FROM members WHERE carpool_id=? AND email=?`, cp.ID, normEmail).Scan(&existingID, &existingEnabled)
	isNew := errors.Is(err, sql.ErrNoRows)
	if err != nil && !isNew {
		return nil, err
	}

	var memberID int64
	var tokID int64
	if isNew {
		if cp.MaxSeats > 0 {
			var count int
			if err := tx.QueryRow(`SELECT COUNT(1) FROM members WHERE carpool_id=?`, cp.ID).Scan(&count); err != nil {
				return nil, err
			}
			if count >= cp.MaxSeats {
				return nil, ErrCarpoolFull
			}
		}
		displayName := strings.TrimSpace(name)
		if displayName == "" {
			displayName = scanner.DefaultNicknameFromEmail(normEmail)
		}
		res, err := tx.Exec(`
			INSERT INTO members(
				carpool_id, email, name, note, tg_user_id, role,
				share_weight, share_gemini_pct, share_3p_pct,
				device_token_hash, device_token_prefix, enabled,
				last_heartbeat_at, agent_version, agent_os, created_at
			) VALUES(?, ?, ?, '', '', 'member', 1.0, -1.0, -1.0, ?, ?, 1, ?, ?, ?, ?)
		`, cp.ID, normEmail, displayName, hash, prefix, now, agentVersion, agentOS, now)
		if err != nil {
			return nil, err
		}
		memberID, err = res.LastInsertId()
		if err != nil {
			return nil, err
		}
		tokRes, err := tx.Exec(`
			INSERT INTO member_tokens(
				member_id, carpool_id, token_hash, token_prefix, client_type, label, device_id, account_match, agent_os, agent_version, created_at, last_used_at
			) VALUES(?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?)
		`, memberID, cp.ID, hash, prefix, ct, label, deviceID, agentOS, agentVersion, now, now)
		if err != nil {
			return nil, err
		}
		tokID, _ = tokRes.LastInsertId()
	} else {
		if existingEnabled != 1 {
			return nil, errors.New("成员账号已被管理员禁用")
		}
		memberID = existingID

		// P1-3: 已有成员重新绑定/新增设备必须提供有效 Bearer 证明或一次性 enroll_token（同事务原子校验与核销）
		proven := false
		if bp := strings.TrimSpace(bearerProof); bp != "" {
			var proofID int64
			pErr := tx.QueryRow(`
				SELECT id FROM member_tokens WHERE carpool_id=? AND member_id=? AND token_hash=? LIMIT 1
			`, cp.ID, memberID, HashSecret(bp)).Scan(&proofID)
			if pErr == nil && proofID > 0 {
				if _, uErr := tx.Exec(`
					UPDATE member_tokens SET is_placeholder=0 WHERE id=? AND carpool_id=? AND member_id=?
				`, proofID, cp.ID, memberID); uErr != nil {
					return nil, uErr
				}
				proven = true
			} else if pErr != nil && !errors.Is(pErr, sql.ErrNoRows) {
				return nil, pErr
			}
		}
		if !proven {
			if et := strings.TrimSpace(enrollToken); et != "" {
				var grantID int64
				var expStr, usedAt string
				gErr := tx.QueryRow(`
					SELECT id, expires_at, used_at FROM member_enroll_grants
					WHERE carpool_id=? AND member_id=? AND token_hash=? LIMIT 1
				`, cp.ID, memberID, HashSecret(et)).Scan(&grantID, &expStr, &usedAt)
				if errors.Is(gErr, sql.ErrNoRows) {
					return nil, ErrInvalidEnrollGrant
				}
				if gErr != nil {
					return nil, gErr
				}
				if strings.TrimSpace(usedAt) != "" {
					return nil, ErrInvalidEnrollGrant
				}
				expT, pErr := parseStrictRFC3339UTC(expStr)
				if pErr != nil || !expT.After(s.nowUTC()) {
					return nil, ErrInvalidEnrollGrant
				}
				updRes, uErr := tx.Exec(`
					UPDATE member_enroll_grants SET used_at=? WHERE id=? AND used_at=''
				`, now, grantID)
				if uErr != nil {
					return nil, uErr
				}
				if n, _ := updRes.RowsAffected(); n != 1 {
					return nil, ErrInvalidEnrollGrant
				}
				proven = true
			}
		}
		if !proven {
			return nil, ErrEnrollmentProofRequired
		}

		if deviceID != "" {
			err = tx.QueryRow(`
				SELECT id FROM member_tokens WHERE carpool_id=? AND member_id=? AND device_id=? AND client_type=? LIMIT 1
			`, cp.ID, memberID, deviceID, ct).Scan(&tokID)
			if errors.Is(err, sql.ErrNoRows) {
				tokID = 0
			} else if err != nil {
				return nil, err
			}
		}
		if tokID > 0 {
			if _, err = tx.Exec(`
				UPDATE member_tokens
				SET token_hash=?, token_prefix=?, client_type=?, label=?, device_id=?, agent_os=?, agent_version=?, last_used_at=?, is_placeholder=0
				WHERE id=? AND carpool_id=? AND member_id=?
			`, hash, prefix, ct, label, deviceID, agentOS, agentVersion, now, tokID, cp.ID, memberID); err != nil {
				return nil, err
			}
		} else {
			if cp.MaxMemberDevices > 0 {
				var devCount int
				if err = tx.QueryRow(`SELECT COUNT(1) FROM member_tokens WHERE carpool_id=? AND member_id=?`, cp.ID, memberID).Scan(&devCount); err != nil {
					return nil, err
				}
				if devCount >= cp.MaxMemberDevices {
					var placeholderID int64
					pErr := tx.QueryRow(`
						SELECT id FROM member_tokens
						WHERE carpool_id=? AND member_id=?
						  AND is_placeholder=1 AND device_id='' AND last_usage_at=''
						ORDER BY id ASC LIMIT 1
					`, cp.ID, memberID).Scan(&placeholderID)
					if pErr == nil && placeholderID > 0 {
						if _, uErr := tx.Exec(`
							UPDATE member_tokens
							SET token_hash=?, token_prefix=?, client_type=?, label=?, device_id=?, agent_os=?, agent_version=?, last_used_at=?, is_placeholder=0
							WHERE id=? AND carpool_id=? AND member_id=?
						`, hash, prefix, ct, label, deviceID, agentOS, agentVersion, now, placeholderID, cp.ID, memberID); uErr != nil {
							return nil, uErr
						}
						tokID = placeholderID
					} else if pErr != nil && !errors.Is(pErr, sql.ErrNoRows) {
						return nil, pErr
					} else {
						return nil, fmt.Errorf("%w（上限 %d 台）", ErrMemberDeviceLimitReached, cp.MaxMemberDevices)
					}
				}
			}
			if tokID == 0 {
				tokRes, insertErr := tx.Exec(`
					INSERT INTO member_tokens(
						member_id, carpool_id, token_hash, token_prefix, client_type, label, device_id, account_match, agent_os, agent_version, created_at, last_used_at
					) VALUES(?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?)
				`, memberID, cp.ID, hash, prefix, ct, label, deviceID, agentOS, agentVersion, now, now)
				if insertErr != nil {
					return nil, insertErr
				}
				tokID, _ = tokRes.LastInsertId()
			}
		}
		protectCutoff := nowUTC.Add(-secondaryHeartbeatProtectWindow).Format(time.RFC3339)
		var activeMatched int
		if err = tx.QueryRow(`
			SELECT COUNT(1) FROM member_tokens
			WHERE carpool_id=? AND member_id=?
			  AND id != ?
			  AND account_match = 'matched'
			  AND last_used_at != ''
			  AND last_used_at >= ?
		`, cp.ID, memberID, tokID, protectCutoff).Scan(&activeMatched); err != nil {
			return nil, err
		}
		if activeMatched > 0 {
			if _, err = tx.Exec(`
				UPDATE members SET device_token_hash=?, device_token_prefix=?
				WHERE id=? AND carpool_id=?
			`, hash, prefix, memberID, cp.ID); err != nil {
				return nil, err
			}
		} else {
			if _, err = tx.Exec(`
				UPDATE members SET device_token_hash=?, device_token_prefix=?, last_heartbeat_at=?, agent_version=?, agent_os=?
				WHERE id=? AND carpool_id=?
			`, hash, prefix, now, agentVersion, agentOS, memberID, cp.ID); err != nil {
				return nil, err
			}
		}
	}

	if !cp.CanRevealCode {
		if updated, hint := s.tryBackfillCarpoolCodeEncTx(context.Background(), tx, cp.ID, codeHash, normCode); updated {
			cp.CanRevealCode = true
			if hint != "" {
				cp.CodeHint = hint
			}
		}
	}

	if err = tx.Commit(); err != nil {
		return nil, err
	}
	m, err := s.GetMemberByIDInCarpool(cp.ID, memberID)
	if err != nil {
		return nil, err
	}
	return &JoinCarpoolResult{
		Carpool:     cp,
		Member:      m,
		DeviceToken: plain,
		TokenID:     tokID,
		Reclaimed:   !isNew,
		IsNewMember: isNew,
	}, nil
}

// MemberUpdateInput 成员资料更新请求参数。
type MemberUpdateInput struct {
	Name           string  `json:"name"`
	Note           string  `json:"note"`
	TGUserID       string  `json:"tg_user_id"`
	Role           string  `json:"role"`
	ShareWeight    float64 `json:"share_weight"`
	ShareGeminiPct float64 `json:"share_gemini_pct"`
	Share3PPct     float64 `json:"share_3p_pct"`
	Enabled        bool    `json:"enabled"`
}

func (s *ServerStore) UpdateMember(carpoolID, memberID int64, in MemberUpdateInput) (*Member, error) {
	if math.IsNaN(in.ShareWeight) || math.IsInf(in.ShareWeight, 0) || in.ShareWeight <= 0 {
		in.ShareWeight = 1.0
	} else if in.ShareWeight > 1e6 {
		in.ShareWeight = 1e6
	}
	if math.IsNaN(in.ShareGeminiPct) || math.IsInf(in.ShareGeminiPct, 0) || in.ShareGeminiPct < -1 || in.ShareGeminiPct > 100 {
		in.ShareGeminiPct = -1
	}
	if math.IsNaN(in.Share3PPct) || math.IsInf(in.Share3PPct, 0) || in.Share3PPct < -1 || in.Share3PPct > 100 {
		in.Share3PPct = -1
	}
	enabledInt := 0
	if in.Enabled {
		enabledInt = 1
	}
	tgUID := strings.TrimSpace(in.TGUserID)
	res, err := s.db.Exec(`
		UPDATE members
		SET name=?, note=?, tg_user_id=?,
		    tg_bind_source=CASE WHEN ?='' THEN '' WHEN tg_user_id != ? THEN 'admin' ELSE tg_bind_source END,
		    tg_muted_until=CASE WHEN ?='' THEN '' ELSE tg_muted_until END,
		    role=?, share_weight=?, share_gemini_pct=?, share_3p_pct=?, enabled=?
		WHERE carpool_id=? AND id=?
	`, strings.TrimSpace(in.Name), strings.TrimSpace(in.Note), tgUID, tgUID, tgUID, tgUID,
		normalizeMemberRole(in.Role), in.ShareWeight, in.ShareGeminiPct, in.Share3PPct, enabledInt, carpoolID, memberID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrMemberNotFound
	}
	return s.GetMemberByIDInCarpool(carpoolID, memberID)
}

func (s *ServerStore) DeleteMember(carpoolID, memberID int64) error {
	res, err := s.db.Exec(`DELETE FROM members WHERE carpool_id=? AND id=?`, carpoolID, memberID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrMemberNotFound
	}
	return nil
}

func (s *ServerStore) ResetMemberToken(carpoolID, memberID int64) (string, error) {
	devTok, _, _, err := s.ResetMemberTokenAndGrant(carpoolID, memberID, DefaultEnrollTTL)
	return devTok, err
}

// ResetMemberTokenAndGrant 在单事务内吊销该成员全部旧设备 Token 与未使用 enroll_token，
// 并签发新的默认设备 Token 与一次性重新绑定 enroll_token。
func (s *ServerStore) ResetMemberTokenAndGrant(carpoolID, memberID int64, ttl time.Duration) (deviceToken, enrollToken string, enrollExp time.Time, err error) {
	if ttl <= 0 || ttl > 7*24*time.Hour {
		ttl = DefaultEnrollTTL
	}
	plain, hash, prefix, err := GenerateSecretToken(deviceTokenPrefix)
	if err != nil {
		return "", "", time.Time{}, err
	}
	enrPlain, enrHash, _, err := GenerateSecretToken(enrollTokenPrefix)
	if err != nil {
		return "", "", time.Time{}, err
	}
	nowUTC := s.nowUTC()
	now := nowUTC.Format(time.RFC3339)
	exp := nowUTC.Add(ttl)

	tx, err := s.db.Begin()
	if err != nil {
		return "", "", time.Time{}, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(`UPDATE members SET device_token_hash=?, device_token_prefix=? WHERE carpool_id=? AND id=?`, hash, prefix, carpoolID, memberID)
	if err != nil {
		return "", "", time.Time{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return "", "", time.Time{}, ErrMemberNotFound
	}
	if _, err = tx.Exec(`DELETE FROM member_tokens WHERE carpool_id=? AND member_id=?`, carpoolID, memberID); err != nil {
		return "", "", time.Time{}, err
	}
	revokedTag := "revoked:" + now
	if _, err = tx.Exec(`UPDATE member_enroll_grants SET used_at=? WHERE carpool_id=? AND member_id=? AND used_at=''`, revokedTag, carpoolID, memberID); err != nil {
		return "", "", time.Time{}, err
	}
	if _, err = tx.Exec(`
		INSERT INTO member_tokens(member_id, carpool_id, token_hash, token_prefix, client_type, label, account_match, agent_os, created_at, last_used_at, is_placeholder)
		VALUES(?, ?, ?, ?, 'go', '重置后默认设备', 'unknown', '', ?, ?, 1)
	`, memberID, carpoolID, hash, prefix, now, now); err != nil {
		return "", "", time.Time{}, err
	}
	if _, err = tx.Exec(`
		INSERT INTO member_enroll_grants(carpool_id, member_id, token_hash, expires_at, used_at, issued_by, created_at)
		VALUES(?, ?, ?, ?, '', ?, ?)
	`, carpoolID, memberID, enrHash, exp.Format(time.RFC3339Nano), EnrollIssuerAdmin, now); err != nil {
		return "", "", time.Time{}, err
	}
	if err = tx.Commit(); err != nil {
		return "", "", time.Time{}, err
	}
	return plain, enrPlain, exp, nil
}

// GetMemberByDeviceTokenAt 仅从权威表 member_tokens 校验设备 Token（彻底移除 members.device_token_hash 回退）。
func (s *ServerStore) GetMemberByDeviceTokenAt(plainToken string, now time.Time) (*Member, int64, error) {
	t := strings.TrimSpace(plainToken)
	if t == "" {
		return nil, 0, nil
	}
	hash := HashSecret(t)
	var memberID, carpoolID, tokenID int64
	err := s.db.QueryRow(`
		SELECT id, member_id, carpool_id FROM member_tokens WHERE token_hash=?
	`, hash).Scan(&tokenID, &memberID, &carpoolID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, 0, nil
	}
	if err != nil {
		return nil, 0, err
	}
	if now.IsZero() {
		now = s.nowUTC()
	}
	m, err := s.getMemberByIDInCarpoolAt(context.Background(), carpoolID, memberID, now)
	if err != nil || m == nil {
		return m, 0, err
	}
	_, _ = s.db.Exec(`UPDATE member_tokens SET last_used_at=?, is_placeholder=0 WHERE id=? AND carpool_id=?`, now.UTC().Format(time.RFC3339), tokenID, carpoolID)
	return m, tokenID, nil
}

func (s *ServerStore) ListMemberDevices(carpoolID, memberID int64) ([]MemberToken, error) {
	rows, err := s.db.Query(`
		SELECT id, member_id, carpool_id, token_prefix, client_type, label, device_id, account_match, last_usage_at, agent_os, agent_version, created_at, last_used_at
		FROM member_tokens
		WHERE carpool_id=? AND member_id=?
		ORDER BY id DESC
	`, carpoolID, memberID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]MemberToken, 0)
	for rows.Next() {
		var tk MemberToken
		if err := rows.Scan(&tk.ID, &tk.MemberID, &tk.CarpoolID, &tk.TokenPrefix, &tk.ClientType, &tk.Label, &tk.DeviceID, &tk.AccountMatch, &tk.LastUsageAt, &tk.AgentOS, &tk.AgentVersion, &tk.CreatedAt, &tk.LastUsedAt); err != nil {
			return nil, err
		}
		out = append(out, tk)
	}
	return out, rows.Err()
}

// DeleteMemberDevice 在事务内吊销设备 Token，并同步/清空 members 表展示用的最新 hash/prefix。
func (s *ServerStore) DeleteMemberDevice(carpoolID, memberID, tokenID int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(`DELETE FROM member_tokens WHERE carpool_id=? AND member_id=? AND id=?`, carpoolID, memberID, tokenID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrDeviceNotFound
	}

	var nextHash, nextPrefix string
	err = tx.QueryRow(`
		SELECT token_hash, token_prefix FROM member_tokens
		WHERE carpool_id=? AND member_id=? ORDER BY id DESC LIMIT 1
	`, carpoolID, memberID).Scan(&nextHash, &nextPrefix)
	if errors.Is(err, sql.ErrNoRows) {
		nextHash = ""
		nextPrefix = ""
	} else if err != nil {
		return err
	}
	if _, err = tx.Exec(`
		UPDATE members SET device_token_hash=?, device_token_prefix=? WHERE carpool_id=? AND id=?
	`, nextHash, nextPrefix, carpoolID, memberID); err != nil {
		return err
	}
	return tx.Commit()
}

// RecordTokenHeartbeat 记录单设备心跳与状态回填；未登录/未匹配且无流水的副机在近 10m 有已匹配主设备活跃时不覆盖成员级摘要。
func (s *ServerStore) RecordTokenHeartbeat(carpoolID, memberID, tokenID int64, rawDeviceID, agentVersion, agentOS, detectedMask, matchStatus string, filteredCount int, hasUsage bool, now time.Time) error {
	if now.IsZero() {
		now = s.nowUTC()
	}
	nowUTC := now.UTC()
	ts := nowUTC.Format(time.RFC3339)
	normDeviceID := NormalizeDeviceID(rawDeviceID)
	normOS := NormalizeAgentOS(agentOS)
	ver := strings.TrimSpace(agentVersion)
	status := strings.TrimSpace(matchStatus)
	if status == "" {
		status = "unknown"
	}
	mask := strings.TrimSpace(detectedMask)
	if status != "matched" {
		mask = ""
	}
	if filteredCount < 0 {
		filteredCount = 0
	}

	if tokenID > 0 {
		if hasUsage {
			if _, err := s.db.Exec(`
				UPDATE member_tokens
				SET agent_version = CASE WHEN ? != '' THEN ? ELSE agent_version END,
				    agent_os = CASE WHEN ? != '' THEN ? ELSE agent_os END,
				    device_id = CASE WHEN ? != '' THEN ? ELSE device_id END,
				    account_match = ?,
				    last_used_at = ?,
				    last_usage_at = ?
				WHERE id = ? AND carpool_id = ? AND member_id = ?
			`, ver, ver, normOS, normOS, normDeviceID, normDeviceID, status, ts, ts, tokenID, carpoolID, memberID); err != nil {
				return err
			}
		} else {
			if _, err := s.db.Exec(`
				UPDATE member_tokens
				SET agent_version = CASE WHEN ? != '' THEN ? ELSE agent_version END,
				    agent_os = CASE WHEN ? != '' THEN ? ELSE agent_os END,
				    device_id = CASE WHEN ? != '' THEN ? ELSE device_id END,
				    account_match = ?,
				    last_used_at = ?
				WHERE id = ? AND carpool_id = ? AND member_id = ?
			`, ver, ver, normOS, normOS, normDeviceID, normDeviceID, status, ts, tokenID, carpoolID, memberID); err != nil {
				return err
			}
		}

		if status == "mismatched" && !hasUsage {
			protectCutoff := nowUTC.Add(-secondaryHeartbeatProtectWindow).Format(time.RFC3339)
			var activeMatched int
			if err := s.db.QueryRow(`
				SELECT COUNT(1) FROM member_tokens
				WHERE carpool_id = ? AND member_id = ?
				  AND id != ?
				  AND account_match = 'matched'
				  AND last_used_at != ''
				  AND last_used_at >= ?
			`, carpoolID, memberID, tokenID, protectCutoff).Scan(&activeMatched); err != nil {
				return err
			}
			if activeMatched > 0 {
				return nil
			}
		}
	}

	_, err := s.db.Exec(`
		UPDATE members
		SET last_heartbeat_at = ?, agent_version = ?, agent_os = ?, detected_account_mask = ?, account_match_status = ?, filtered_count = ?
		WHERE carpool_id = ? AND id = ?
	`, ts, ver, normOS, mask, status, filteredCount, carpoolID, memberID)
	return err
}

func (s *ServerStore) UpdateMemberHeartbeat(carpoolID, memberID, tokenID int64, agentVersion, agentOS, detectedMask, matchStatus string, filteredCount int, hasUsage bool, now time.Time) error {
	return s.RecordTokenHeartbeat(carpoolID, memberID, tokenID, "", agentVersion, agentOS, detectedMask, matchStatus, filteredCount, hasUsage, now)
}

// --- Usage Events ---

func (s *ServerStore) InsertUsageEvents(carpoolID, memberID int64, events []scanner.UsageRecord, ingestedAt time.Time) (int, error) {
	if len(events) == 0 {
		return 0, nil
	}
	ts := ingestedAt.UTC().Format(time.RFC3339)
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, prepErr := tx.Prepare(`
		INSERT OR IGNORE INTO usage_events(
			carpool_id, member_id, session_hash, step_index, created_at, model,
			input_tokens, cache_read_tokens, output_tokens, ingested_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`)
	if prepErr != nil {
		return 0, prepErr
	}
	defer stmt.Close()

	added := 0
	for _, e := range events {
		model := strings.TrimSpace(e.Model)
		if model == "" {
			continue
		}
		res, execErr := stmt.Exec(
			carpoolID, memberID, strings.TrimSpace(e.SessionHash), e.StepIndex,
			strings.TrimSpace(e.CreatedAt), model,
			maxZeroInt64(e.InputTokens), maxZeroInt64(e.CacheReadTokens), maxZeroInt64(e.OutputTokens), ts,
		)
		if execErr != nil {
			return 0, execErr
		}
		if n, _ := res.RowsAffected(); n > 0 {
			added++
		}
	}
	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return added, nil
}

func (s *ServerStore) QueryUsageEvents(carpoolID int64, startUTC, endUTC time.Time) ([]UsageEvent, error) {
	return s.QueryUsageEventsContext(context.Background(), carpoolID, startUTC, endUTC)
}

func (s *ServerStore) QueryUsageEventsContext(ctx context.Context, carpoolID int64, startUTC, endUTC time.Time) ([]UsageEvent, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, carpool_id, member_id, session_hash, step_index, created_at, model, input_tokens, cache_read_tokens, output_tokens, ingested_at
		FROM usage_events
		WHERE carpool_id=? AND created_at >= ? AND created_at <= ?
		ORDER BY created_at ASC
	`, carpoolID, startUTC.UTC().Format(time.RFC3339), endUTC.UTC().Format(time.RFC3339))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]UsageEvent, 0)
	for rows.Next() {
		var e UsageEvent
		if err := rows.Scan(&e.ID, &e.CarpoolID, &e.MemberID, &e.SessionHash, &e.StepIndex, &e.CreatedAt, &e.Model, &e.InputTokens, &e.CacheReadTokens, &e.OutputTokens, &e.IngestedAt); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *ServerStore) ListDistinctModels(carpoolID int64) ([]string, error) {
	rows, err := s.db.Query(`SELECT DISTINCT model FROM usage_events WHERE carpool_id=? ORDER BY model ASC`, carpoolID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]string, 0)
	for rows.Next() {
		var m string
		if err := rows.Scan(&m); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// --- Usage Adjustments ---

func (s *ServerStore) CreateUsageAdjustment(carpoolID, memberID int64, pool string, amountUSD float64, effectiveAt time.Time, note string, createdAt time.Time) (*UsageAdjustment, error) {
	return s.CreateUsageAdjustmentContext(context.Background(), carpoolID, memberID, pool, amountUSD, effectiveAt, note, createdAt)
}

func (s *ServerStore) CreateUsageAdjustmentContext(ctx context.Context, carpoolID, memberID int64, pool string, amountUSD float64, effectiveAt time.Time, note string, createdAt time.Time) (*UsageAdjustment, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	p := strings.ToLower(strings.TrimSpace(pool))
	if p != pricing.PoolGemini && p != pricing.PoolClaudeGPT {
		return nil, ErrInvalidPool
	}
	if math.IsNaN(amountUSD) || math.IsInf(amountUSD, 0) {
		return nil, errors.New("校准金额必须为有限数值")
	}
	absAmt := math.Abs(amountUSD)
	if absAmt < 0.005 {
		return nil, errors.New("校准金额绝对值不能小于 $0.005")
	}
	if absAmt > 1_000_000 {
		return nil, errors.New("单笔校准金额绝对值不能超过 $1,000,000")
	}
	amountUSD = math.Round(amountUSD*10000) / 10000
	if effectiveAt.IsZero() {
		return nil, ErrInvalidTimestamp
	}
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}
	trimmedNote := strings.TrimSpace(note)
	if len([]rune(trimmedNote)) > 200 {
		return nil, errors.New("备注长度不能超过 200 个字符")
	}

	m, err := s.GetMemberByIDInCarpoolContext(ctx, carpoolID, memberID)
	if err != nil {
		return nil, err
	}
	if m == nil {
		return nil, ErrMemberNotFound
	}

	effStr := effectiveAt.UTC().Format(time.RFC3339)
	createdStr := createdAt.UTC().Format(time.RFC3339)
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO usage_adjustments(carpool_id, member_id, pool, amount_usd, effective_at, note, created_at)
		VALUES(?, ?, ?, ?, ?, ?, ?)
	`, carpoolID, memberID, p, amountUSD, effStr, trimmedNote, createdStr)
	if err != nil {
		return nil, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return nil, err
	}
	return &UsageAdjustment{
		ID:          id,
		CarpoolID:   carpoolID,
		MemberID:    memberID,
		MemberName:  m.Name,
		MemberEmail: m.Email,
		Pool:        p,
		AmountUSD:   amountUSD,
		EffectiveAt: effStr,
		Note:        trimmedNote,
		CreatedAt:   createdStr,
	}, nil
}

func (s *ServerStore) ListUsageAdjustments(carpoolID, memberID int64, limit int) ([]UsageAdjustment, error) {
	return s.ListUsageAdjustmentsContext(context.Background(), carpoolID, memberID, limit)
}

func (s *ServerStore) ListUsageAdjustmentsContext(ctx context.Context, carpoolID, memberID int64, limit int) ([]UsageAdjustment, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if limit <= 0 {
		limit = 200
	}
	if limit > 500 {
		limit = 500
	}
	var rows *sql.Rows
	var err error
	if memberID > 0 {
		rows, err = s.db.QueryContext(ctx, `
			SELECT ua.id, ua.carpool_id, ua.member_id, m.name, m.email, ua.pool, ua.amount_usd, ua.effective_at, ua.note, ua.created_at
			FROM usage_adjustments ua
			JOIN members m ON m.carpool_id = ua.carpool_id AND m.id = ua.member_id
			WHERE ua.carpool_id = ? AND ua.member_id = ?
			ORDER BY ua.effective_at DESC, ua.id DESC
			LIMIT ?
		`, carpoolID, memberID, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT ua.id, ua.carpool_id, ua.member_id, m.name, m.email, ua.pool, ua.amount_usd, ua.effective_at, ua.note, ua.created_at
			FROM usage_adjustments ua
			JOIN members m ON m.carpool_id = ua.carpool_id AND m.id = ua.member_id
			WHERE ua.carpool_id = ?
			ORDER BY ua.effective_at DESC, ua.id DESC
			LIMIT ?
		`, carpoolID, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]UsageAdjustment, 0)
	for rows.Next() {
		var a UsageAdjustment
		if err := rows.Scan(&a.ID, &a.CarpoolID, &a.MemberID, &a.MemberName, &a.MemberEmail, &a.Pool, &a.AmountUSD, &a.EffectiveAt, &a.Note, &a.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *ServerStore) QueryUsageAdjustments(carpoolID int64, startUTC, endUTC time.Time) ([]UsageAdjustment, error) {
	return s.QueryUsageAdjustmentsContext(context.Background(), carpoolID, startUTC, endUTC)
}

func (s *ServerStore) QueryUsageAdjustmentsContext(ctx context.Context, carpoolID int64, startUTC, endUTC time.Time) ([]UsageAdjustment, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, carpool_id, member_id, pool, amount_usd, effective_at, note, created_at
		FROM usage_adjustments
		WHERE carpool_id=? AND effective_at >= ? AND effective_at <= ?
		ORDER BY effective_at ASC, id ASC
	`, carpoolID, startUTC.UTC().Format(time.RFC3339), endUTC.UTC().Format(time.RFC3339))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]UsageAdjustment, 0)
	for rows.Next() {
		var a UsageAdjustment
		if err := rows.Scan(&a.ID, &a.CarpoolID, &a.MemberID, &a.Pool, &a.AmountUSD, &a.EffectiveAt, &a.Note, &a.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *ServerStore) DeleteUsageAdjustment(carpoolID, id int64) error {
	return s.DeleteUsageAdjustmentContext(context.Background(), carpoolID, id)
}

func (s *ServerStore) DeleteUsageAdjustmentContext(ctx context.Context, carpoolID, id int64) error {
	if ctx == nil {
		ctx = context.Background()
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM usage_adjustments WHERE carpool_id=? AND id=?`, carpoolID, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrAdjustmentNotFound
	}
	return nil
}

// --- Model Pricing ---

func (s *ServerStore) ListPricing(carpoolID int64) ([]pricing.ModelPrice, error) {
	return s.ListPricingContext(context.Background(), carpoolID)
}

func (s *ServerStore) ListPricingContext(ctx context.Context, carpoolID int64) ([]pricing.ModelPrice, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, carpool_id, model_pattern, match_type, pool, input_price, cache_read_price, output_price, note, enabled, updated_at
		FROM model_pricing
		WHERE carpool_id=?
		ORDER BY model_pattern ASC
	`, carpoolID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]pricing.ModelPrice, 0)
	for rows.Next() {
		var p pricing.ModelPrice
		var enabled int
		if err := rows.Scan(&p.ID, &p.CarpoolID, &p.ModelPattern, &p.MatchType, &p.Pool, &p.InputPrice, &p.CacheReadPrice, &p.OutputPrice, &p.Note, &enabled, &p.UpdatedAt); err != nil {
			return nil, err
		}
		p.Enabled = enabled == 1
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *ServerStore) UpsertPricing(carpoolID int64, p pricing.ModelPrice) (*pricing.ModelPrice, error) {
	pattern := strings.ToLower(strings.TrimSpace(p.ModelPattern))
	if pattern == "" {
		return nil, errors.New("模型匹配模式不能为空")
	}
	matchType := pricing.NormalizeMatchType(p.MatchType)
	pool := pricing.NormalizePool(p.Pool)
	enabledInt := 0
	if p.Enabled {
		enabledInt = 1
	}
	now := time.Now().UTC().Format(time.RFC3339)

	_, err := s.db.Exec(`
		INSERT INTO model_pricing(carpool_id, model_pattern, match_type, pool, input_price, cache_read_price, output_price, note, enabled, updated_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(carpool_id, model_pattern) DO UPDATE SET
			match_type=excluded.match_type,
			pool=excluded.pool,
			input_price=excluded.input_price,
			cache_read_price=excluded.cache_read_price,
			output_price=excluded.output_price,
			note=excluded.note,
			enabled=excluded.enabled,
			updated_at=excluded.updated_at
	`, carpoolID, pattern, matchType, pool, maxZeroFloat(p.InputPrice), maxZeroFloat(p.CacheReadPrice), maxZeroFloat(p.OutputPrice), strings.TrimSpace(p.Note), enabledInt, now)
	if err != nil {
		return nil, err
	}
	var out pricing.ModelPrice
	var en int
	err = s.db.QueryRow(`
		SELECT id, carpool_id, model_pattern, match_type, pool, input_price, cache_read_price, output_price, note, enabled, updated_at
		FROM model_pricing WHERE carpool_id=? AND model_pattern=?
	`, carpoolID, pattern).Scan(&out.ID, &out.CarpoolID, &out.ModelPattern, &out.MatchType, &out.Pool, &out.InputPrice, &out.CacheReadPrice, &out.OutputPrice, &out.Note, &en, &out.UpdatedAt)
	if err != nil {
		return nil, err
	}
	out.Enabled = en == 1
	return &out, nil
}

// UpdatePricingByID 按行 ID 原地更新模型定价（支持重命名 model_pattern 而不残留旧行）。
func (s *ServerStore) UpdatePricingByID(carpoolID, pricingID int64, p pricing.ModelPrice) (*pricing.ModelPrice, error) {
	pattern := strings.ToLower(strings.TrimSpace(p.ModelPattern))
	if pattern == "" {
		return nil, errors.New("模型匹配模式不能为空")
	}
	matchType := pricing.NormalizeMatchType(p.MatchType)
	pool := pricing.NormalizePool(p.Pool)
	enabledInt := 0
	if p.Enabled {
		enabledInt = 1
	}
	now := time.Now().UTC().Format(time.RFC3339)

	res, err := s.db.Exec(`
		UPDATE model_pricing
		SET model_pattern=?, match_type=?, pool=?, input_price=?, cache_read_price=?, output_price=?, note=?, enabled=?, updated_at=?
		WHERE carpool_id=? AND id=?
	`, pattern, matchType, pool, maxZeroFloat(p.InputPrice), maxZeroFloat(p.CacheReadPrice), maxZeroFloat(p.OutputPrice), strings.TrimSpace(p.Note), enabledInt, now, carpoolID, pricingID)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return nil, errors.New("目标模型模式已存在")
		}
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrPricingNotFound
	}
	var out pricing.ModelPrice
	var en int
	err = s.db.QueryRow(`
		SELECT id, carpool_id, model_pattern, match_type, pool, input_price, cache_read_price, output_price, note, enabled, updated_at
		FROM model_pricing WHERE carpool_id=? AND id=?
	`, carpoolID, pricingID).Scan(&out.ID, &out.CarpoolID, &out.ModelPattern, &out.MatchType, &out.Pool, &out.InputPrice, &out.CacheReadPrice, &out.OutputPrice, &out.Note, &en, &out.UpdatedAt)
	if err != nil {
		return nil, err
	}
	out.Enabled = en == 1
	return &out, nil
}

func (s *ServerStore) DeletePricing(carpoolID, pricingID int64) error {
	res, err := s.db.Exec(`DELETE FROM model_pricing WHERE carpool_id=? AND id=?`, carpoolID, pricingID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrPricingNotFound
	}
	return nil
}

// --- Pool Settings ---

func defaultCapsForPool(pool string) (cap5h, cap7d, cap30d float64) {
	if pool == pricing.PoolGemini {
		return DefaultGeminiCap5hUSD, DefaultGeminiCap7dUSD, DefaultGeminiCap30dUSD
	}
	return DefaultClaudeGPTCap5hUSD, DefaultClaudeGPTCap7dUSD, DefaultClaudeGPTCap30dUSD
}

func scanPoolSetting(row interface{ Scan(dest ...any) error }) (*PoolSetting, error) {
	var ps PoolSetting
	if err := row.Scan(
		&ps.CarpoolID,
		&ps.Pool,
		&ps.Cap5hUSD,
		&ps.Cap7dUSD,
		&ps.Cap30dUSD,
		&ps.Cap5hCalibrated,
		&ps.Cap7dCalibrated,
		&ps.Cap5hPrevCalibrated,
		&ps.Cap7dPrevCalibrated,
		&ps.Cap5hCalibratedCycle,
		&ps.Cap7dCalibratedCycle,
		&ps.CycleStartOverride,
		&ps.Reset30dAt,
		&ps.Reset30dReason,
		&ps.UpdatedAt,
	); err != nil {
		return nil, err
	}
	return &ps, nil
}

func fiveHBucketForWeeklyBucket(bucketID string) (string, bool) {
	switch strings.TrimSpace(bucketID) {
	case "gemini-weekly":
		return "gemini-5h", true
	case "3p-weekly":
		return "3p-5h", true
	default:
		return "", false
	}
}

func cascade5hResetTx(ctx context.Context, tx *sql.Tx, carpoolID int64, fiveHBucket, resetAt, reason, nowStr string, checkCoTemporalLow bool, obsTime time.Time) (bool, error) {
	var cur5hRF float64
	var cur5hObs string
	err := tx.QueryRowContext(ctx, `SELECT remaining_fraction, observed_at FROM carpool_quota_snapshots WHERE carpool_id=? AND bucket_id=?`, carpoolID, fiveHBucket).Scan(&cur5hRF, &cur5hObs)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if checkCoTemporalLow && !obsTime.IsZero() {
		if fiveHObsT, pErr := parseStrictRFC3339UTC(cur5hObs); pErr == nil &&
			!fiveHObsT.Before(obsTime.Add(-2*time.Minute)) &&
			cur5hRF+autoResetFloatEpsilon < AutoResetMinRemainingFraction {
			return true, nil
		}
	}
	baselineRF := normalizeResetBaselineFraction(cur5hRF)
	_, err = tx.ExecContext(ctx, `
		UPDATE carpool_quota_snapshots
		SET detected_reset_at=?, reset_reason=?, detected_reset_remaining_fraction=?, prev_remaining_fraction=-1.0, prev_observed_at='', updated_at=?
		WHERE carpool_id=? AND bucket_id=?
	`, strings.TrimSpace(resetAt), strings.TrimSpace(reason), baselineRF, nowStr, carpoolID, fiveHBucket)
	return false, err
}

func setPool30dResetTx(ctx context.Context, tx *sql.Tx, carpoolID int64, pool, resetAt, reason, nowStr string) error {
	def5h, def7d, def30d := defaultCapsForPool(pool)
	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO pool_settings(
			carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
			cap_5h_calibrated, cap_7d_calibrated,
			cap_5h_prev_calibrated, cap_7d_prev_calibrated,
			cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
			cycle_start_override, reset_30d_at, reset_30d_reason, updated_at
		) VALUES(?, ?, ?, ?, ?, 0, 0, 0, 0, '', '', '', '', '', ?)
	`, carpoolID, pool, def5h, def7d, def30d, nowStr); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `
		UPDATE pool_settings
		SET reset_30d_at=?, reset_30d_reason=?, updated_at=?
		WHERE carpool_id=? AND pool=?
	`, strings.TrimSpace(resetAt), strings.TrimSpace(reason), nowStr, carpoolID, pool)
	return err
}

func (s *ServerStore) ListPoolSettings(carpoolID int64) ([]PoolSetting, error) {
	return s.ListPoolSettingsContext(context.Background(), carpoolID)
}

func (s *ServerStore) ListPoolSettingsContext(ctx context.Context, carpoolID int64) ([]PoolSetting, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
		       cap_5h_calibrated, cap_7d_calibrated,
		       cap_5h_prev_calibrated, cap_7d_prev_calibrated,
		       cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
		       cycle_start_override, reset_30d_at, reset_30d_reason, updated_at
		FROM pool_settings WHERE carpool_id=? ORDER BY pool ASC
	`, carpoolID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]PoolSetting, 0)
	for rows.Next() {
		ps, err := scanPoolSetting(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *ps)
	}
	return out, rows.Err()
}

func (s *ServerStore) UpsertPoolSetting(carpoolID int64, ps PoolSetting) (*PoolSetting, error) {
	pool := strings.ToLower(strings.TrimSpace(ps.Pool))
	if pool != pricing.PoolGemini && pool != pricing.PoolClaudeGPT {
		return nil, ErrInvalidPool
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.Exec(`
		INSERT INTO pool_settings(
			carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
			cap_5h_calibrated, cap_7d_calibrated,
			cap_5h_prev_calibrated, cap_7d_prev_calibrated,
			cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
			cycle_start_override, reset_30d_at, reset_30d_reason, updated_at
		)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(carpool_id, pool) DO UPDATE SET
			cap_5h_usd=excluded.cap_5h_usd,
			cap_7d_usd=excluded.cap_7d_usd,
			cap_30d_usd=excluded.cap_30d_usd,
			cap_5h_calibrated=CASE WHEN excluded.cap_5h_calibrated > 0 THEN excluded.cap_5h_calibrated ELSE pool_settings.cap_5h_calibrated END,
			cap_7d_calibrated=CASE WHEN excluded.cap_7d_calibrated > 0 THEN excluded.cap_7d_calibrated ELSE pool_settings.cap_7d_calibrated END,
			cap_5h_prev_calibrated=CASE WHEN excluded.cap_5h_calibrated > 0 THEN excluded.cap_5h_prev_calibrated ELSE pool_settings.cap_5h_prev_calibrated END,
			cap_7d_prev_calibrated=CASE WHEN excluded.cap_7d_calibrated > 0 THEN excluded.cap_7d_prev_calibrated ELSE pool_settings.cap_7d_prev_calibrated END,
			cap_5h_calibrated_cycle=CASE WHEN excluded.cap_5h_calibrated > 0 THEN excluded.cap_5h_calibrated_cycle ELSE pool_settings.cap_5h_calibrated_cycle END,
			cap_7d_calibrated_cycle=CASE WHEN excluded.cap_7d_calibrated > 0 THEN excluded.cap_7d_calibrated_cycle ELSE pool_settings.cap_7d_calibrated_cycle END,
			cycle_start_override=excluded.cycle_start_override,
			updated_at=excluded.updated_at
	`, carpoolID, pool, maxZeroFloat(ps.Cap5hUSD), maxZeroFloat(ps.Cap7dUSD), maxZeroFloat(ps.Cap30dUSD),
		maxZeroFloat(ps.Cap5hCalibrated), maxZeroFloat(ps.Cap7dCalibrated),
		maxZeroFloat(ps.Cap5hPrevCalibrated), maxZeroFloat(ps.Cap7dPrevCalibrated),
		strings.TrimSpace(ps.Cap5hCalibratedCycle), strings.TrimSpace(ps.Cap7dCalibratedCycle),
		strings.TrimSpace(ps.CycleStartOverride), strings.TrimSpace(ps.Reset30dAt), strings.TrimSpace(ps.Reset30dReason), now)
	if err != nil {
		return nil, err
	}
	return scanPoolSetting(s.db.QueryRow(`
		SELECT carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
		       cap_5h_calibrated, cap_7d_calibrated,
		       cap_5h_prev_calibrated, cap_7d_prev_calibrated,
		       cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
		       cycle_start_override, reset_30d_at, reset_30d_reason, updated_at
		FROM pool_settings WHERE carpool_id=? AND pool=?
	`, carpoolID, pool))
}

// RecordCalibratedPoolCap 记录某配额池指定周期的实测容量估计（按周期键幂等更新并支持跨周期 EMA 记忆）。
func (s *ServerStore) RecordCalibratedPoolCap(carpoolID int64, pool, windowKey, cycleKey string, liveCap, calOffUsed float64) error {
	return s.RecordCalibratedPoolCapContext(context.Background(), carpoolID, pool, windowKey, cycleKey, liveCap, calOffUsed)
}

// RecordCalibratedPoolCapContext 在单事务内按周期键幂等持久化实测容量学习值。
func (s *ServerStore) RecordCalibratedPoolCapContext(ctx context.Context, carpoolID int64, pool, windowKey, cycleKey string, liveCap, calOffUsed float64) error {
	if ctx == nil {
		ctx = context.Background()
	}
	p := strings.ToLower(strings.TrimSpace(pool))
	if p != pricing.PoolGemini && p != pricing.PoolClaudeGPT {
		return ErrInvalidPool
	}
	wk := strings.ToLower(strings.TrimSpace(windowKey))
	if wk != "5h" && wk != "7d" {
		return ErrInvalidWindowKey
	}
	ck := strings.TrimSpace(cycleKey)
	if ck == "" {
		return errors.New("周期标识不能为空")
	}
	if math.IsNaN(liveCap) || math.IsInf(liveCap, 0) || liveCap < 1.0 || liveCap > 1_000_000.0 {
		return errors.New("实测容量必须为 [1, 1000000] 范围内的有限数值")
	}
	if math.IsNaN(calOffUsed) || math.IsInf(calOffUsed, 0) || calOffUsed+1e-9 < 0.05 || calOffUsed > 1.0+1e-9 {
		return errors.New("样本消耗占比必须在 [5%, 100%] 范围内")
	}

	now := time.Now().UTC().Format(time.RFC3339)
	def5h, def7d, def30d := defaultCapsForPool(p)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO pool_settings(
			carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
			cap_5h_calibrated, cap_7d_calibrated,
			cap_5h_prev_calibrated, cap_7d_prev_calibrated,
			cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
			cycle_start_override, updated_at
		) VALUES(?, ?, ?, ?, ?, 0, 0, 0, 0, '', '', '', ?)
	`, carpoolID, p, def5h, def7d, def30d, now); err != nil {
		return err
	}

	var refCap, curCal, curPrev float64
	var curCycle string
	if wk == "5h" {
		err = tx.QueryRowContext(ctx, `
			SELECT cap_5h_usd, cap_5h_calibrated, cap_5h_prev_calibrated, cap_5h_calibrated_cycle
			FROM pool_settings WHERE carpool_id=? AND pool=?
		`, carpoolID, p).Scan(&refCap, &curCal, &curPrev, &curCycle)
	} else {
		err = tx.QueryRowContext(ctx, `
			SELECT cap_7d_usd, cap_7d_calibrated, cap_7d_prev_calibrated, cap_7d_calibrated_cycle
			FROM pool_settings WHERE carpool_id=? AND pool=?
		`, carpoolID, p).Scan(&refCap, &curCal, &curPrev, &curCycle)
	}
	if err != nil {
		return err
	}

	minCap := minPersistedPoolCapUSD(wk, refCap)
	if liveCap < minCap {
		return fmt.Errorf("实测容量 %.2f 低于当前池合理下限 %.2f，拒绝持久化异常校准值", liveCap, minCap)
	}

	newPrev := curPrev
	newCycle := curCycle
	if curCycle != ck {
		newPrev = curCal
		newCycle = ck
	}
	// 丢弃历史残留的极端失真基线，避免新周期 EMA 融合被旧脏值拉低。
	if newPrev < minCap || newPrev > 1_000_000.0 {
		newPrev = 0
	}
	var newCal float64
	if newPrev > 0 {
		if (liveCap/newPrev >= 2.5 || newPrev/liveCap >= 2.5) && calOffUsed+1e-9 >= 0.15 {
			newCal = liveCap
			newPrev = 0
		} else {
			newCal = 0.35*newPrev + 0.65*liveCap
		}
	} else {
		newCal = liveCap
	}

	if curCycle == newCycle && math.Abs(curCal-newCal) <= 1e-9 && math.Abs(curPrev-newPrev) <= 1e-9 {
		return tx.Commit()
	}

	if wk == "5h" {
		_, err = tx.ExecContext(ctx, `
			UPDATE pool_settings
			SET cap_5h_calibrated=?, cap_5h_prev_calibrated=?, cap_5h_calibrated_cycle=?, updated_at=?
			WHERE carpool_id=? AND pool=?
		`, newCal, newPrev, newCycle, now, carpoolID, p)
	} else {
		_, err = tx.ExecContext(ctx, `
			UPDATE pool_settings
			SET cap_7d_calibrated=?, cap_7d_prev_calibrated=?, cap_7d_calibrated_cycle=?, updated_at=?
			WHERE carpool_id=? AND pool=?
		`, newCal, newPrev, newCycle, now, carpoolID, p)
	}
	if err != nil {
		return err
	}
	return tx.Commit()
}

func minPersistedPoolCapUSD(windowKey string, refCap float64) float64 {
	floor := 1.0
	if refCap > 0 && !math.IsNaN(refCap) && !math.IsInf(refCap, 0) {
		ratioFloor := refCap * 0.25
		ceiling := 30.0
		if strings.EqualFold(strings.TrimSpace(windowKey), "5h") {
			ceiling = 10.0
		}
		if ratioFloor > ceiling {
			ratioFloor = ceiling
		}
		if ratioFloor > floor {
			floor = ratioFloor
		}
	}
	return floor
}

// ClearPoolCalibratedCap 清除指定配额池的全部历史校准学习值与周期键。
func (s *ServerStore) ClearPoolCalibratedCap(carpoolID int64, pool string) (*PoolSetting, error) {
	p := strings.ToLower(strings.TrimSpace(pool))
	if p != pricing.PoolGemini && p != pricing.PoolClaudeGPT {
		return nil, ErrInvalidPool
	}
	now := time.Now().UTC().Format(time.RFC3339)
	def5h, def7d, def30d := defaultCapsForPool(p)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.Exec(`
		INSERT OR IGNORE INTO pool_settings(
			carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
			cap_5h_calibrated, cap_7d_calibrated,
			cap_5h_prev_calibrated, cap_7d_prev_calibrated,
			cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
			cycle_start_override, updated_at
		) VALUES(?, ?, ?, ?, ?, 0, 0, 0, 0, '', '', '', ?)
	`, carpoolID, p, def5h, def7d, def30d, now); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`
		UPDATE pool_settings
		SET cap_5h_calibrated=0, cap_7d_calibrated=0,
		    cap_5h_prev_calibrated=0, cap_7d_prev_calibrated=0,
		    cap_5h_calibrated_cycle='', cap_7d_calibrated_cycle='',
		    updated_at=?
		WHERE carpool_id=? AND pool=?
	`, now, carpoolID, p); err != nil {
		return nil, err
	}
	out, err := scanPoolSetting(tx.QueryRow(`
		SELECT carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
		       cap_5h_calibrated, cap_7d_calibrated,
		       cap_5h_prev_calibrated, cap_7d_prev_calibrated,
		       cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
		       cycle_start_override, reset_30d_at, reset_30d_reason, updated_at
		FROM pool_settings WHERE carpool_id=? AND pool=?
	`, carpoolID, p))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// SetPool30dCycleResetContext 将指定配额池的 30d 统计起点对齐到 resetAt（站长手动归零）。
func (s *ServerStore) SetPool30dCycleResetContext(ctx context.Context, carpoolID int64, pool string, resetAt time.Time, reason string) (*PoolSetting, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	p := strings.ToLower(strings.TrimSpace(pool))
	if p != pricing.PoolGemini && p != pricing.PoolClaudeGPT {
		return nil, ErrInvalidPool
	}
	if resetAt.IsZero() {
		return nil, errors.New("重置时间不能为空")
	}
	resetUTC := resetAt.UTC()
	nowUTC := time.Now().UTC()
	if resetUTC.After(nowUTC.Add(MaxSnapshotSkew)) {
		return nil, errors.New("重置时间不能晚于当前时间")
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = QuotaResetReasonManual
	}
	if reason != QuotaResetReasonManual && reason != QuotaResetReasonOfficialRefill {
		return nil, errors.New("无效的重置原因")
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	nowStr := nowUTC.Format(time.RFC3339Nano)
	if err := setPool30dResetTx(ctx, tx, carpoolID, p, resetUTC.Format(time.RFC3339Nano), reason, nowStr); err != nil {
		return nil, err
	}
	out, err := scanPoolSetting(tx.QueryRowContext(ctx, `
		SELECT carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
		       cap_5h_calibrated, cap_7d_calibrated,
		       cap_5h_prev_calibrated, cap_7d_prev_calibrated,
		       cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
		       cycle_start_override, reset_30d_at, reset_30d_reason, updated_at
		FROM pool_settings WHERE carpool_id=? AND pool=?
	`, carpoolID, p))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// ClearPool30dCycleResetContext 撤销指定配额池的 30d 统计起点锚点（恢复近 30 天滚动统计）。
func (s *ServerStore) ClearPool30dCycleResetContext(ctx context.Context, carpoolID int64, pool string) (*PoolSetting, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	p := strings.ToLower(strings.TrimSpace(pool))
	if p != pricing.PoolGemini && p != pricing.PoolClaudeGPT {
		return nil, ErrInvalidPool
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	nowStr := time.Now().UTC().Format(time.RFC3339Nano)
	if err := setPool30dResetTx(ctx, tx, carpoolID, p, "", "", nowStr); err != nil {
		return nil, err
	}
	out, err := scanPoolSetting(tx.QueryRowContext(ctx, `
		SELECT carpool_id, pool, cap_5h_usd, cap_7d_usd, cap_30d_usd,
		       cap_5h_calibrated, cap_7d_calibrated,
		       cap_5h_prev_calibrated, cap_7d_prev_calibrated,
		       cap_5h_calibrated_cycle, cap_7d_calibrated_cycle,
		       cycle_start_override, reset_30d_at, reset_30d_reason, updated_at
		FROM pool_settings WHERE carpool_id=? AND pool=?
	`, carpoolID, p))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// --- Member Quota Overrides ---

func (s *ServerStore) ListMemberQuotaOverrides(carpoolID, memberID int64) ([]MemberQuotaOverride, error) {
	return s.ListMemberQuotaOverridesContext(context.Background(), carpoolID, memberID)
}

func (s *ServerStore) ListMemberQuotaOverridesContext(ctx context.Context, carpoolID, memberID int64) ([]MemberQuotaOverride, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	q := `SELECT id, carpool_id, member_id, pool, window_key, quota_pct, updated_at FROM member_quota_overrides WHERE carpool_id=?`
	args := []any{carpoolID}
	if memberID > 0 {
		q += ` AND member_id=?`
		args = append(args, memberID)
	}
	q += ` ORDER BY member_id ASC, pool ASC, window_key ASC`
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]MemberQuotaOverride, 0)
	for rows.Next() {
		var o MemberQuotaOverride
		if err := rows.Scan(&o.ID, &o.CarpoolID, &o.MemberID, &o.Pool, &o.WindowKey, &o.QuotaPct, &o.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func (s *ServerStore) SetMemberQuotaOverrides(carpoolID, memberID int64, items []MemberQuotaOverride) error {
	now := time.Now().UTC().Format(time.RFC3339)
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := validateMemberInCarpoolTx(tx, carpoolID, memberID); err != nil {
		return err
	}
	for _, it := range items {
		pool := strings.ToLower(strings.TrimSpace(it.Pool))
		if pool != pricing.PoolGemini && pool != pricing.PoolClaudeGPT {
			return ErrInvalidPool
		}
		wk := strings.ToLower(strings.TrimSpace(it.WindowKey))
		if wk != "5h" && wk != "7d" && wk != "30d" {
			return ErrInvalidWindowKey
		}
		if math.IsNaN(it.QuotaPct) || math.IsInf(it.QuotaPct, 0) || it.QuotaPct < 0 {
			if _, err = tx.Exec(`
				DELETE FROM member_quota_overrides WHERE carpool_id=? AND member_id=? AND pool=? AND window_key=?
			`, carpoolID, memberID, pool, wk); err != nil {
				return err
			}
			continue
		}
		pct := it.QuotaPct
		if pct > 100 {
			pct = 100
		}
		if _, err = tx.Exec(`
			INSERT INTO member_quota_overrides(carpool_id, member_id, pool, window_key, quota_pct, updated_at)
			VALUES(?, ?, ?, ?, ?, ?)
			ON CONFLICT(carpool_id, member_id, pool, window_key) DO UPDATE SET
				quota_pct=excluded.quota_pct,
				updated_at=excluded.updated_at
		`, carpoolID, memberID, pool, wk, pct, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// --- Custom Limit Rules ---

func scanLimitRule(sc interface{ Scan(dest ...any) error }) (*LimitRule, error) {
	var r LimitRule
	var enabled int
	if err := sc.Scan(&r.ID, &r.CarpoolID, &r.MemberID, &r.Name, &r.Pool, &r.WindowType, &r.WindowSeconds, &r.Basis, &r.ReferenceWindow, &r.WarnPct, &r.LimitPct, &r.CooldownMinutes, &enabled, &r.CreatedAt, &r.UpdatedAt); err != nil {
		return nil, err
	}
	r.Enabled = enabled == 1
	return &r, nil
}

func normalizeAndValidateLimitRule(r *LimitRule) error {
	r.Name = strings.TrimSpace(r.Name)
	if r.Name == "" {
		return errors.New("规则名称不能为空")
	}
	switch strings.ToLower(strings.TrimSpace(r.Pool)) {
	case pricing.PoolGemini:
		r.Pool = pricing.PoolGemini
	case pricing.PoolClaudeGPT, "3p":
		r.Pool = pricing.PoolClaudeGPT
	default:
		r.Pool = pricing.PoolAll
	}
	if strings.ToLower(strings.TrimSpace(r.WindowType)) == "rolling" {
		r.WindowType = "rolling"
	} else {
		r.WindowType = "calendar_day"
	}
	if r.WindowSeconds <= 0 {
		r.WindowSeconds = 86400
	}
	if r.WindowSeconds < MinRuleWindowSeconds {
		r.WindowSeconds = MinRuleWindowSeconds
	}
	if r.WindowSeconds > MaxRuleWindowSeconds {
		r.WindowSeconds = MaxRuleWindowSeconds
	}
	if strings.ToLower(strings.TrimSpace(r.Basis)) == "pool" {
		r.Basis = "pool"
	} else {
		r.Basis = "member_quota"
	}
	switch strings.ToLower(strings.TrimSpace(r.ReferenceWindow)) {
	case "5h":
		r.ReferenceWindow = "5h"
	case "30d":
		r.ReferenceWindow = "30d"
	default:
		r.ReferenceWindow = "7d"
	}
	if math.IsNaN(r.WarnPct) || math.IsInf(r.WarnPct, 0) || math.IsNaN(r.LimitPct) || math.IsInf(r.LimitPct, 0) {
		return ErrInvalidRuleConfig
	}
	if r.WarnPct < 0 || r.LimitPct < 0 {
		return errors.New("预警与上限阈值不能为负数")
	}
	if r.WarnPct == 0 && r.LimitPct == 0 {
		return errors.New("预警阈值与上限阈值至少需设置一项大于 0（0 表示禁用该档）")
	}
	if r.WarnPct > 0 && r.LimitPct > 0 && r.WarnPct > r.LimitPct {
		return errors.New("预警阈值不能大于上限阈值")
	}
	if r.CooldownMinutes < 0 {
		r.CooldownMinutes = 0
	}
	if r.CooldownMinutes > MaxCooldownMinutes {
		r.CooldownMinutes = MaxCooldownMinutes
	}
	return nil
}

func (s *ServerStore) ListLimitRules(carpoolID int64) ([]LimitRule, error) {
	return s.ListLimitRulesContext(context.Background(), carpoolID)
}

func (s *ServerStore) ListLimitRulesContext(ctx context.Context, carpoolID int64) ([]LimitRule, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, carpool_id, member_id, name, pool, window_type, window_seconds, basis, reference_window, warn_pct, limit_pct, cooldown_minutes, enabled, created_at, updated_at
		FROM limit_rules WHERE carpool_id=? ORDER BY id ASC
	`, carpoolID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]LimitRule, 0)
	for rows.Next() {
		r, err := scanLimitRule(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *r)
	}
	return out, rows.Err()
}

func (s *ServerStore) CreateLimitRule(carpoolID int64, r LimitRule) (*LimitRule, error) {
	if err := normalizeAndValidateLimitRule(&r); err != nil {
		return nil, err
	}
	enabledInt := 0
	if r.Enabled {
		enabledInt = 1
	}
	now := time.Now().UTC().Format(time.RFC3339)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if r.MemberID > 0 {
		if err := validateMemberInCarpoolTx(tx, carpoolID, r.MemberID); err != nil {
			return nil, err
		}
	} else {
		r.MemberID = 0
	}
	res, err := tx.Exec(`
		INSERT INTO limit_rules(
			carpool_id, member_id, name, pool, window_type, window_seconds, basis, reference_window, warn_pct, limit_pct, cooldown_minutes, enabled, created_at, updated_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, carpoolID, r.MemberID, r.Name, r.Pool, r.WindowType, r.WindowSeconds, r.Basis, r.ReferenceWindow, r.WarnPct, r.LimitPct, r.CooldownMinutes, enabledInt, now, now)
	if err != nil {
		return nil, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return nil, err
	}
	out, err := scanLimitRule(tx.QueryRow(`
		SELECT id, carpool_id, member_id, name, pool, window_type, window_seconds, basis, reference_window, warn_pct, limit_pct, cooldown_minutes, enabled, created_at, updated_at
		FROM limit_rules WHERE carpool_id=? AND id=?
	`, carpoolID, id))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *ServerStore) UpdateLimitRule(carpoolID, ruleID int64, r LimitRule) (*LimitRule, error) {
	if err := normalizeAndValidateLimitRule(&r); err != nil {
		return nil, err
	}
	enabledInt := 0
	if r.Enabled {
		enabledInt = 1
	}
	now := time.Now().UTC().Format(time.RFC3339)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if r.MemberID > 0 {
		if err := validateMemberInCarpoolTx(tx, carpoolID, r.MemberID); err != nil {
			return nil, err
		}
	} else {
		r.MemberID = 0
	}
	res, err := tx.Exec(`
		UPDATE limit_rules
		SET member_id=?, name=?, pool=?, window_type=?, window_seconds=?, basis=?, reference_window=?, warn_pct=?, limit_pct=?, cooldown_minutes=?, enabled=?, updated_at=?
		WHERE carpool_id=? AND id=?
	`, r.MemberID, r.Name, r.Pool, r.WindowType, r.WindowSeconds, r.Basis, r.ReferenceWindow, r.WarnPct, r.LimitPct, r.CooldownMinutes, enabledInt, now, carpoolID, ruleID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrRuleNotFound
	}
	out, err := scanLimitRule(tx.QueryRow(`
		SELECT id, carpool_id, member_id, name, pool, window_type, window_seconds, basis, reference_window, warn_pct, limit_pct, cooldown_minutes, enabled, created_at, updated_at
		FROM limit_rules WHERE carpool_id=? AND id=?
	`, carpoolID, ruleID))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *ServerStore) DeleteLimitRule(carpoolID, ruleID int64) error {
	res, err := s.db.Exec(`DELETE FROM limit_rules WHERE carpool_id=? AND id=?`, carpoolID, ruleID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrRuleNotFound
	}
	return nil
}

// --- Quota Snapshots ---

func parseStrictRFC3339UTC(raw string) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, ErrInvalidTimestamp
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), nil
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UTC(), nil
	}
	return time.Time{}, ErrInvalidTimestamp
}

func bucketDurationForID(bucketID string) time.Duration {
	if strings.HasSuffix(bucketID, "-5h") {
		return 5 * time.Hour
	}
	return 7 * 24 * time.Hour
}

// UpsertQuotaSnapshot 保持向后兼容，内部调用带上下文版本。
func (s *ServerStore) UpsertQuotaSnapshot(carpoolID int64, rec scanner.OfficialQuotaRecord, source string, reportedByMemberID int64) error {
	return s.UpsertQuotaSnapshotContext(context.Background(), carpoolID, rec, source, reportedByMemberID)
}

// UpsertQuotaSnapshotContext 保持向后兼容，内部调用详细版本并忽略诊断信息。
func (s *ServerStore) UpsertQuotaSnapshotContext(ctx context.Context, carpoolID int64, rec scanner.OfficialQuotaRecord, source string, reportedByMemberID int64) error {
	_, err := s.UpsertQuotaSnapshotDetailedContext(ctx, carpoolID, rec, source, reportedByMemberID, QuotaSnapshotUpsertOptions{})
	return err
}

// UpsertQuotaSnapshotDetailedContext 在单个事务内原子校验时间、周期窗口边界、拒绝过旧/重复/超远未来观测，
// 自动检测官方周期内的配额回升（重置锚点），并返回本次写入的锚点诊断信息。
func (s *ServerStore) UpsertQuotaSnapshotDetailedContext(ctx context.Context, carpoolID int64, rec scanner.OfficialQuotaRecord, source string, reportedByMemberID int64, opts QuotaSnapshotUpsertOptions) (QuotaSnapshotUpsertResult, error) {
	res := QuotaSnapshotUpsertResult{}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return res, err
	}
	bucketID := strings.TrimSpace(rec.BucketID)
	if !scanner.IsAllowedOfficialBucket(bucketID) {
		return res, fmt.Errorf("不支持的配额桶: %s", bucketID)
	}
	if math.IsNaN(rec.RemainingFraction) || math.IsInf(rec.RemainingFraction, 0) || rec.RemainingFraction < 0 || rec.RemainingFraction > 1 {
		return res, errors.New("无效的剩余比例（需在 0–1 之间）")
	}
	src := strings.ToLower(strings.TrimSpace(source))
	if src != QuotaSourceCLI && src != QuotaSourceManual && src != QuotaSourceTG {
		src = QuotaSourceManual
	}
	nowUTC := opts.NowUTC.UTC()
	if nowUTC.IsZero() {
		nowUTC = time.Now().UTC()
	}
	var obsTime time.Time
	var err error
	if strings.TrimSpace(rec.ObservedAt) == "" {
		obsTime = nowUTC
	} else {
		obsTime, err = parseStrictRFC3339UTC(rec.ObservedAt)
		if err != nil {
			return res, fmt.Errorf("observed_at %w", err)
		}
	}
	if obsTime.After(nowUTC.Add(MaxSnapshotSkew)) {
		return res, fmt.Errorf("observed_at 超出允许的未来时钟偏差 (%v)", MaxSnapshotSkew)
	}
	bucketDur := bucketDurationForID(bucketID)
	var resetTime time.Time
	hasReset := false
	if strings.TrimSpace(rec.ResetTime) != "" {
		resetTime, err = parseStrictRFC3339UTC(rec.ResetTime)
		if err != nil {
			return res, fmt.Errorf("reset_time %w", err)
		}
		if !resetTime.After(obsTime) {
			return res, errors.New("reset_time 必须晚于 observed_at")
		}
		if resetTime.After(obsTime.Add(bucketDur + MaxSnapshotSkew)) {
			return res, fmt.Errorf("reset_time 超出该配额桶合理周期上限 (%v)", bucketDur)
		}
		hasReset = true
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return res, err
	}
	defer func() { _ = tx.Rollback() }()

	if reportedByMemberID > 0 {
		if err := validateMemberInCarpoolTxContext(ctx, tx, carpoolID, reportedByMemberID); err != nil {
			return res, err
		}
	} else {
		reportedByMemberID = 0
	}

	var curRF, curPrevRF, curDetectedResetRF float64
	var curReset, curObs, curPrevObs, curDetectedResetAt, curResetReason string
	err = tx.QueryRowContext(ctx, `
		SELECT remaining_fraction, prev_remaining_fraction, prev_observed_at, reset_time, observed_at, detected_reset_at, reset_reason, detected_reset_remaining_fraction
		FROM carpool_quota_snapshots WHERE carpool_id=? AND bucket_id=?
	`, carpoolID, bucketID).Scan(&curRF, &curPrevRF, &curPrevObs, &curReset, &curObs, &curDetectedResetAt, &curResetReason, &curDetectedResetRF)

	prevRF := -1.0
	prevObs := ""
	resetStr := ""
	if hasReset {
		resetStr = resetTime.Format(time.RFC3339Nano)
	}

	hasExistingRow := false
	var curObsTime time.Time
	var curObsErr error
	var curResetTime time.Time
	hasCurReset := false
	if err == nil {
		hasExistingRow = true
		curObsTime, curObsErr = parseStrictRFC3339UTC(curObs)
		if curObsErr == nil && !obsTime.After(curObsTime) {
			return res, ErrStaleQuotaSnapshot
		}
		if strings.TrimSpace(curReset) != "" {
			if crt, pErr := parseStrictRFC3339UTC(curReset); pErr == nil {
				curResetTime = crt
				hasCurReset = true
			}
		}
		// 若 manual/tg 未提供 reset_time，仅当已有 reset_time 未过期且在合理桶周期上限内时继承。
		if !hasReset && (src == QuotaSourceManual || src == QuotaSourceTG) && hasCurReset &&
			curResetTime.After(obsTime) && !curResetTime.After(obsTime.Add(bucketDur+MaxSnapshotSkew)) {
			resetTime = curResetTime
			resetStr = curResetTime.Format(time.RFC3339Nano)
			hasReset = true
		}
		// 仅当双方观测均落在同一有效周期 [reset - bucketDur, reset] 内且 reset 未过期时视为同一周期。
		sameCycle := false
		if hasReset && hasCurReset && curObsErr == nil && curResetTime.After(obsTime) && curResetTime.Equal(resetTime) {
			cycleStart := resetTime.Add(-bucketDur)
			curInCycle := !curObsTime.Before(cycleStart) && !curObsTime.After(resetTime)
			newInCycle := !obsTime.Before(cycleStart) && !obsTime.After(resetTime)
			sameCycle = curInCycle && newInCycle
		}
		if sameCycle && rec.RemainingFraction < curRF {
			prevRF = curRF
			prevObs = curObs
		} else {
			prevRF = -1.0
			prevObs = ""
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return res, err
	}

	// 计算本周期自然起点（未截断前），用于锚点有效期与自动检测判定。
	baseStart := obsTime.Add(-bucketDur)
	if hasReset {
		baseStart = resetTime.Add(-bucketDur)
	}

	nextDetectedResetAt := ""
	nextResetReason := ""
	nextDetectedResetRF := -1.0
	if hasExistingRow {
		nextDetectedResetAt = curDetectedResetAt
		nextResetReason = curResetReason
		nextDetectedResetRF = curDetectedResetRF
	}

	// 区分「真实自然跨周期轮转」与「周期中段 reset_time 前移 + 明显回满跳变」：
	// 若旧周期已接近或超过截止时间，或新周期自然起点已晚于旧观测（自然排除重置前花费），
	// 则视为真实自然轮转，清理旧锚点且不得触发自动重置。
	// 若仍在旧周期中段且 baseStart <= curObsTime（新周期回溯窗口仍会拉回旧花费），
	// 则在无回满跳变时仍清理旧锚点（保持既有行为），在满足 CLI 回满条件时允许触发 official_refill。
	resetTimeAdvanced := hasReset && hasCurReset && resetTime.After(curResetTime.Add(ResetTimeAdvanceThreshold))
	blankResetAfterDeadline := !hasReset && hasCurReset && !obsTime.Before(curResetTime)
	oldCycleEnded := hasCurReset && !obsTime.Before(curResetTime.Add(-ResetTimeAdvanceThreshold))
	baseStartPastCurObs := curObsErr == nil && baseStart.After(curObsTime)
	midCycleResetShift := resetTimeAdvanced && !oldCycleEnded && !baseStartPastCurObs
	trueRollover := blankResetAfterDeadline || (resetTimeAdvanced && !midCycleResetShift)
	if trueRollover || resetTimeAdvanced {
		nextDetectedResetAt = ""
		nextResetReason = ""
		nextDetectedResetRF = -1.0
	}
	// 当旧周期已越过 curResetTime 且新快照因尚未消耗而不带 reset_time（如 100% 满额待启，含 CLI/手动/TG），
	// 以旧周期截止时刻 curResetTime 作为新周期统计起点锚点（标记 official_rollover，不触发 5h/30d 级联或中段重置通知），
	// 直到后续首笔消耗带上新 reset_time（其 baseStart >= curResetTime）后自动清除。
	if blankResetAfterDeadline && !opts.ForceResetAnchor && curResetTime.After(baseStart) {
		nextDetectedResetAt = curResetTime.Format(time.RFC3339Nano)
		nextResetReason = QuotaResetReasonOfficialRollover
		nextDetectedResetRF = 1.0
	}
	if nextDetectedResetAt != "" {
		if detT, dErr := parseStrictRFC3339UTC(nextDetectedResetAt); dErr != nil || !detT.After(baseStart) {
			nextDetectedResetAt = ""
			nextResetReason = ""
			nextDetectedResetRF = -1.0
		}
	}

	autoReset := false
	naturalRollover := false
	if opts.ForceResetAnchor {
		nextDetectedResetAt = obsTime.Format(time.RFC3339Nano)
		nextResetReason = QuotaResetReasonManual
		nextDetectedResetRF = normalizeResetBaselineFraction(rec.RemainingFraction)
		prevRF = -1.0
		prevObs = ""
	} else if src == QuotaSourceCLI && hasExistingRow && trueRollover {
		naturalRollover = true
		if hasCurReset && curResetTime.After(baseStart) && !curResetTime.After(obsTime) {
			nextDetectedResetAt = curResetTime.Format(time.RFC3339Nano)
			nextResetReason = QuotaResetReasonOfficialRollover
			nextDetectedResetRF = 1.0
		}
		prevRF = -1.0
		prevObs = ""
	} else if src == QuotaSourceCLI && hasExistingRow && curObsErr == nil &&
		rec.RemainingFraction+autoResetFloatEpsilon >= AutoResetMinRemainingFraction &&
		(rec.RemainingFraction-curRF)+autoResetFloatEpsilon >= AutoResetMinJumpFraction &&
		!trueRollover &&
		!curObsTime.Before(baseStart) {
		nextDetectedResetAt = obsTime.Format(time.RFC3339Nano)
		nextResetReason = QuotaResetReasonOfficialRefill
		nextDetectedResetRF = normalizeResetBaselineFraction(rec.RemainingFraction)
		prevRF = -1.0
		prevObs = ""
		autoReset = true
		res.PrevRemainingFraction = curRF
		res.NewRemainingFraction = rec.RemainingFraction
	} else if !opts.ForceResetAnchor && !autoReset && nextDetectedResetAt != "" && nextDetectedResetRF >= 0 {
		// 同批上报中若周池先级联重置了 5h，2 分钟内紧随其后的 5h 新快照用于校准基线或撤销误级联。
		if detT, dErr := parseStrictRFC3339UTC(nextDetectedResetAt); dErr == nil && !obsTime.Before(detT) && !obsTime.After(detT.Add(2*time.Minute)) {
			fiveHLooksRefilled := rec.RemainingFraction+autoResetFloatEpsilon >= AutoResetMinRemainingFraction ||
				(rec.RemainingFraction-nextDetectedResetRF)+autoResetFloatEpsilon >= AutoResetMinJumpFraction
			if src == QuotaSourceCLI && nextResetReason == QuotaResetReasonOfficialRefill &&
				nextDetectedResetRF+autoResetFloatEpsilon < AutoResetMinRemainingFraction &&
				!fiveHLooksRefilled {
				nextDetectedResetAt = ""
				nextResetReason = ""
				nextDetectedResetRF = -1.0
			} else if rec.RemainingFraction > nextDetectedResetRF {
				nextDetectedResetRF = normalizeResetBaselineFraction(rec.RemainingFraction)
			}
		}
	}
	res.HadPriorSnapshot = hasExistingRow
	res.AutoResetTriggered = autoReset
	res.NaturalRollover = naturalRollover
	res.DetectedResetAt = nextDetectedResetAt
	res.ResetReason = nextResetReason
	if !autoReset {
		res.PrevRemainingFraction = curRF
		res.NewRemainingFraction = rec.RemainingFraction
	}

	obsStr := obsTime.Format(time.RFC3339Nano)
	nowStr := nowUTC.Format(time.RFC3339Nano)
	_, err = tx.ExecContext(ctx, `
		INSERT INTO carpool_quota_snapshots(
			carpool_id, bucket_id, remaining_fraction, prev_remaining_fraction, prev_observed_at,
			reset_time, observed_at, source, reported_by_member_id, updated_at, detected_reset_at, reset_reason, detected_reset_remaining_fraction
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(carpool_id, bucket_id) DO UPDATE SET
			remaining_fraction=excluded.remaining_fraction,
			prev_remaining_fraction=excluded.prev_remaining_fraction,
			prev_observed_at=excluded.prev_observed_at,
			reset_time=excluded.reset_time,
			observed_at=excluded.observed_at,
			source=excluded.source,
			reported_by_member_id=excluded.reported_by_member_id,
			updated_at=excluded.updated_at,
			detected_reset_at=excluded.detected_reset_at,
			reset_reason=excluded.reset_reason,
			detected_reset_remaining_fraction=excluded.detected_reset_remaining_fraction
	`, carpoolID, bucketID, rec.RemainingFraction, prevRF, prevObs, resetStr, obsStr, src, reportedByMemberID, nowStr, nextDetectedResetAt, nextResetReason, nextDetectedResetRF)
	if err != nil {
		return res, err
	}
	if (opts.ForceResetAnchor || autoReset) && nextDetectedResetAt != "" {
		if fiveH, ok := fiveHBucketForWeeklyBucket(bucketID); ok {
			if !opts.ForceResetAnchor && opts.Skip5hCascade {
				res.Cascade5hSkipped = true
			} else {
				checkCoTemporalLow := !opts.ForceResetAnchor && !opts.Force5hCascade
				skippedLow, err := cascade5hResetTx(ctx, tx, carpoolID, fiveH, nextDetectedResetAt, nextResetReason, nowStr, checkCoTemporalLow, obsTime)
				if err != nil {
					return res, err
				}
				res.Cascade5hSkipped = skippedLow
			}
		}
	}
	return res, tx.Commit()
}

func (s *ServerStore) ListQuotaSnapshots(carpoolID int64) ([]QuotaSnapshot, error) {
	return s.ListQuotaSnapshotsContext(context.Background(), carpoolID)
}

func (s *ServerStore) ListQuotaSnapshotsContext(ctx context.Context, carpoolID int64) ([]QuotaSnapshot, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT carpool_id, bucket_id, remaining_fraction, prev_remaining_fraction, prev_observed_at, reset_time, observed_at, source, reported_by_member_id, updated_at, detected_reset_at, reset_reason, detected_reset_remaining_fraction
		FROM carpool_quota_snapshots WHERE carpool_id=? ORDER BY bucket_id ASC
	`, carpoolID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]QuotaSnapshot, 0)
	for rows.Next() {
		var qs QuotaSnapshot
		if err := rows.Scan(&qs.CarpoolID, &qs.BucketID, &qs.RemainingFraction, &qs.PrevRemainingFraction, &qs.PrevObservedAt, &qs.ResetTime, &qs.ObservedAt, &qs.Source, &qs.ReportedByMemberID, &qs.UpdatedAt, &qs.DetectedResetAt, &qs.ResetReason, &qs.DetectedResetRemainingFraction); err != nil {
			return nil, err
		}
		out = append(out, qs)
	}
	return out, rows.Err()
}

// getQuotaSnapshotTxContext 在事务内读取某个配额桶的完整快照行。
func getQuotaSnapshotTxContext(ctx context.Context, tx *sql.Tx, carpoolID int64, bucketID string) (*QuotaSnapshot, error) {
	var qs QuotaSnapshot
	err := tx.QueryRowContext(ctx, `
		SELECT carpool_id, bucket_id, remaining_fraction, prev_remaining_fraction, prev_observed_at, reset_time, observed_at, source, reported_by_member_id, updated_at, detected_reset_at, reset_reason, detected_reset_remaining_fraction
		FROM carpool_quota_snapshots WHERE carpool_id=? AND bucket_id=?
	`, carpoolID, bucketID).Scan(&qs.CarpoolID, &qs.BucketID, &qs.RemainingFraction, &qs.PrevRemainingFraction, &qs.PrevObservedAt, &qs.ResetTime, &qs.ObservedAt, &qs.Source, &qs.ReportedByMemberID, &qs.UpdatedAt, &qs.DetectedResetAt, &qs.ResetReason, &qs.DetectedResetRemainingFraction)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrQuotaSnapshotNotFound
		}
		return nil, err
	}
	return &qs, nil
}

// SetQuotaSnapshotCycleReset 保持向后兼容，内部调用带上下文版本。
func (s *ServerStore) SetQuotaSnapshotCycleReset(carpoolID int64, bucketID string, resetAt time.Time, reason string) (*QuotaSnapshot, error) {
	return s.SetQuotaSnapshotCycleResetContext(context.Background(), carpoolID, bucketID, resetAt, reason)
}

// SetQuotaSnapshotCycleResetContext 将某个配额桶的统计起点手动对齐到 resetAt（站长手动归零）。
func (s *ServerStore) SetQuotaSnapshotCycleResetContext(ctx context.Context, carpoolID int64, bucketID string, resetAt time.Time, reason string) (*QuotaSnapshot, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	bucketID = strings.TrimSpace(bucketID)
	if !scanner.IsAllowedOfficialBucket(bucketID) {
		return nil, fmt.Errorf("不支持的配额桶: %s", bucketID)
	}
	if resetAt.IsZero() {
		return nil, errors.New("重置时间不能为空")
	}
	resetUTC := resetAt.UTC()
	nowUTC := time.Now().UTC()
	if resetUTC.After(nowUTC.Add(MaxSnapshotSkew)) {
		return nil, errors.New("重置时间不能晚于当前时间")
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = QuotaResetReasonManual
	}
	if reason != QuotaResetReasonManual && reason != QuotaResetReasonOfficialRefill {
		return nil, errors.New("无效的重置原因")
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var curRF float64
	err = tx.QueryRowContext(ctx, `SELECT remaining_fraction FROM carpool_quota_snapshots WHERE carpool_id=? AND bucket_id=?`, carpoolID, bucketID).Scan(&curRF)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrQuotaSnapshotNotFound
	}
	if err != nil {
		return nil, err
	}

	baselineRF := normalizeResetBaselineFraction(curRF)
	nowStr := nowUTC.Format(time.RFC3339Nano)
	resetAnchorStr := resetUTC.Format(time.RFC3339Nano)
	if _, err := tx.ExecContext(ctx, `
		UPDATE carpool_quota_snapshots
		SET detected_reset_at=?, reset_reason=?, detected_reset_remaining_fraction=?, prev_remaining_fraction=-1.0, prev_observed_at='', updated_at=?
		WHERE carpool_id=? AND bucket_id=?
	`, resetAnchorStr, reason, baselineRF, nowStr, carpoolID, bucketID); err != nil {
		return nil, err
	}
	if fiveH, ok := fiveHBucketForWeeklyBucket(bucketID); ok {
		if _, err := cascade5hResetTx(ctx, tx, carpoolID, fiveH, resetAnchorStr, reason, nowStr, false, time.Time{}); err != nil {
			return nil, err
		}
	}
	snap, err := getQuotaSnapshotTxContext(ctx, tx, carpoolID, bucketID)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return snap, nil
}

// ClearQuotaSnapshotCycleReset 保持向后兼容，内部调用带上下文版本。
func (s *ServerStore) ClearQuotaSnapshotCycleReset(carpoolID int64, bucketID string) (*QuotaSnapshot, error) {
	return s.ClearQuotaSnapshotCycleResetContext(context.Background(), carpoolID, bucketID)
}

// ClearQuotaSnapshotCycleResetContext 撤销某个配额桶的手动/自动统计起点锚点（恢复原周期）。
func (s *ServerStore) ClearQuotaSnapshotCycleResetContext(ctx context.Context, carpoolID int64, bucketID string) (*QuotaSnapshot, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	bucketID = strings.TrimSpace(bucketID)
	if !scanner.IsAllowedOfficialBucket(bucketID) {
		return nil, fmt.Errorf("不支持的配额桶: %s", bucketID)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var prevDetectedResetAt string
	err = tx.QueryRowContext(ctx, `SELECT detected_reset_at FROM carpool_quota_snapshots WHERE carpool_id=? AND bucket_id=?`, carpoolID, bucketID).Scan(&prevDetectedResetAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrQuotaSnapshotNotFound
	}
	if err != nil {
		return nil, err
	}

	nowStr := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := tx.ExecContext(ctx, `
		UPDATE carpool_quota_snapshots
		SET detected_reset_at='', reset_reason='', detected_reset_remaining_fraction=-1.0, updated_at=?
		WHERE carpool_id=? AND bucket_id=?
	`, nowStr, carpoolID, bucketID); err != nil {
		return nil, err
	}
	if fiveH, ok := fiveHBucketForWeeklyBucket(bucketID); ok && strings.TrimSpace(prevDetectedResetAt) != "" {
		if _, err := tx.ExecContext(ctx, `
			UPDATE carpool_quota_snapshots
			SET detected_reset_at='', reset_reason='', detected_reset_remaining_fraction=-1.0, updated_at=?
			WHERE carpool_id=? AND bucket_id=? AND detected_reset_at=?
		`, nowStr, carpoolID, fiveH, strings.TrimSpace(prevDetectedResetAt)); err != nil {
			return nil, err
		}
	}
	snap, err := getQuotaSnapshotTxContext(ctx, tx, carpoolID, bucketID)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return snap, nil
}

// --- Telegram Configs ---

func normalizeNotifyTarget(t string, fallback string) string {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "none", "admin", "group", "both":
		return strings.ToLower(strings.TrimSpace(t))
	default:
		return fallback
	}
}

func boolPtr(v bool) *bool {
	b := v
	return &b
}

func defaultTelegramConfig(carpoolID int64) TelegramConfig {
	return TelegramConfig{
		CarpoolID:            carpoolID,
		Enabled:              false,
		AllowMemberCodeBind:  boolPtr(true),
		NotifyWarnTarget:     "admin",
		NotifyCriticalTarget: "both",
		NotifyDigestTarget:   "group",
		DigestEnabled:        false,
		DigestHour:           22,
		GapAlertPct:          15,
		PoolLowThresholds:    "50,20,10",
		SilentStartHour:      23,
		SilentEndHour:        8,
	}
}

func (s *ServerStore) GetTelegramConfigRaw(carpoolID int64) (*TelegramConfig, error) {
	return s.GetTelegramConfigRawContext(context.Background(), carpoolID)
}

func (s *ServerStore) GetTelegramConfigRawContext(ctx context.Context, carpoolID int64) (*TelegramConfig, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cfg := defaultTelegramConfig(carpoolID)
	var enabled, digestEnabled, allowCodeBind int
	err := s.db.QueryRowContext(ctx, `
		SELECT carpool_id, enabled, bot_token, allow_member_code_bind, group_chat_id, admin_chat_id,
		       notify_warn_target, notify_critical_target, notify_digest_target,
		       digest_enabled, digest_hour, gap_alert_pct, pool_low_thresholds,
		       silent_start_hour, silent_end_hour, muted_until, updated_at
		FROM telegram_configs WHERE carpool_id=?
	`, carpoolID).Scan(
		&cfg.CarpoolID, &enabled, &cfg.BotToken, &allowCodeBind, &cfg.GroupChatID, &cfg.AdminChatID,
		&cfg.NotifyWarnTarget, &cfg.NotifyCriticalTarget, &cfg.NotifyDigestTarget,
		&digestEnabled, &cfg.DigestHour, &cfg.GapAlertPct, &cfg.PoolLowThresholds,
		&cfg.SilentStartHour, &cfg.SilentEndHour, &cfg.MutedUntil, &cfg.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return &cfg, nil
	}
	if err != nil {
		return nil, err
	}
	cfg.Enabled = enabled == 1
	cfg.DigestEnabled = digestEnabled == 1
	cfg.AllowMemberCodeBind = boolPtr(allowCodeBind == 1)
	return &cfg, nil
}

func (s *ServerStore) GetTelegramConfigMasked(carpoolID int64) (*TelegramConfig, error) {
	cfg, err := s.GetTelegramConfigRaw(carpoolID)
	if err != nil {
		return nil, err
	}
	cfg.HasEnvFallback = strings.TrimSpace(os.Getenv("AGY_SCOUT_TG_BOT_TOKEN")) != ""
	cfg.BotToken = MaskBotToken(cfg.BotToken)
	return cfg, nil
}

func (s *ServerStore) UpdateTelegramConfig(carpoolID int64, in TelegramConfig) (*TelegramConfig, error) {
	existing, err := s.GetTelegramConfigRaw(carpoolID)
	if err != nil {
		return nil, err
	}
	token := strings.TrimSpace(in.BotToken)
	if IsMaskedPlaceholder(token) {
		token = existing.BotToken
	}
	enabledInt := 0
	if in.Enabled {
		enabledInt = 1
	}
	digestInt := 0
	if in.DigestEnabled {
		digestInt = 1
	}
	digestHour := in.DigestHour
	if digestHour < 0 || digestHour > 23 {
		digestHour = 22
	}
	silentStart := in.SilentStartHour
	if silentStart < 0 || silentStart > 23 {
		silentStart = 23
	}
	silentEnd := in.SilentEndHour
	if silentEnd < 0 || silentEnd > 23 {
		silentEnd = 8
	}
	gapPct := in.GapAlertPct
	if gapPct <= 0 {
		gapPct = 15
	}
	thresholds := strings.TrimSpace(in.PoolLowThresholds)
	if thresholds == "" {
		thresholds = "50,20,10"
	}
	allowCodeBind := existing.MemberCodeBindAllowed()
	if in.AllowMemberCodeBind != nil {
		allowCodeBind = *in.AllowMemberCodeBind
	}
	allowCodeBindInt := 0
	if allowCodeBind {
		allowCodeBindInt = 1
	}
	// UpdateTelegramConfig 保留现有 muted_until，防止网页保存无关配置覆盖 Bot 刚设置的静音状态。
	mutedUntil := existing.MutedUntil
	now := time.Now().UTC().Format(time.RFC3339)
	_, err = s.db.Exec(`
		INSERT INTO telegram_configs(
			carpool_id, enabled, bot_token, allow_member_code_bind, group_chat_id, admin_chat_id,
			notify_warn_target, notify_critical_target, notify_digest_target,
			digest_enabled, digest_hour, gap_alert_pct, pool_low_thresholds,
			silent_start_hour, silent_end_hour, muted_until, updated_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(carpool_id) DO UPDATE SET
			enabled=excluded.enabled,
			bot_token=excluded.bot_token,
			allow_member_code_bind=excluded.allow_member_code_bind,
			group_chat_id=excluded.group_chat_id,
			admin_chat_id=excluded.admin_chat_id,
			notify_warn_target=excluded.notify_warn_target,
			notify_critical_target=excluded.notify_critical_target,
			notify_digest_target=excluded.notify_digest_target,
			digest_enabled=excluded.digest_enabled,
			digest_hour=excluded.digest_hour,
			gap_alert_pct=excluded.gap_alert_pct,
			pool_low_thresholds=excluded.pool_low_thresholds,
			silent_start_hour=excluded.silent_start_hour,
			silent_end_hour=excluded.silent_end_hour,
			updated_at=excluded.updated_at
	`, carpoolID, enabledInt, token, allowCodeBindInt, strings.TrimSpace(in.GroupChatID), strings.TrimSpace(in.AdminChatID),
		normalizeNotifyTarget(in.NotifyWarnTarget, "admin"),
		normalizeNotifyTarget(in.NotifyCriticalTarget, "both"),
		normalizeNotifyTarget(in.NotifyDigestTarget, "group"),
		digestInt, digestHour, gapPct, thresholds, silentStart, silentEnd, mutedUntil, now)
	if err != nil {
		return nil, err
	}
	return s.GetTelegramConfigMasked(carpoolID)
}

// UpdateTelegramMutedUntil 仅原子更新 muted_until 与 updated_at，避免覆写并发修改的其他配置字段。
func (s *ServerStore) UpdateTelegramMutedUntil(carpoolID int64, mutedUntil string) error {
	return s.UpdateTelegramMutedUntilContext(context.Background(), carpoolID, mutedUntil)
}

func (s *ServerStore) UpdateTelegramMutedUntilContext(ctx context.Context, carpoolID int64, mutedUntil string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.ExecContext(ctx, `
		UPDATE telegram_configs SET muted_until=?, updated_at=? WHERE carpool_id=?
	`, strings.TrimSpace(mutedUntil), now, carpoolID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		_, err = s.db.ExecContext(ctx, `
			INSERT INTO telegram_configs(
				carpool_id, enabled, bot_token, allow_member_code_bind, group_chat_id, admin_chat_id,
				notify_warn_target, notify_critical_target, notify_digest_target,
				digest_enabled, digest_hour, gap_alert_pct, pool_low_thresholds,
				silent_start_hour, silent_end_hour, muted_until, updated_at
			) VALUES(?, 0, '', 1, '', '', 'admin', 'both', 'group', 0, 22, 15, '50,20,10', 23, 8, ?, ?)
		`, carpoolID, strings.TrimSpace(mutedUntil), now)
		return err
	}
	return nil
}

func (s *ServerStore) SetTelegramMutedUntil(carpoolID int64, mutedUntil string) error {
	return s.UpdateTelegramMutedUntil(carpoolID, mutedUntil)
}

// --- Personal Telegram Binding & Preferences ---

func generateTGBindToken() (plain string, hash string, err error) {
	buf := make([]byte, 10)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	plain = tgBindTokenPrefix + strings.ToUpper(hex.EncodeToString(buf))
	return plain, HashSecret(plain), nil
}

func containsInt64(slice []int64, target int64) bool {
	for _, v := range slice {
		if v == target {
			return true
		}
	}
	return false
}

func (s *ServerStore) GetMemberByIDInCarpoolContext(ctx context.Context, carpoolID, memberID int64) (*Member, error) {
	return s.getMemberByIDInCarpoolAt(ctx, carpoolID, memberID, s.nowUTC())
}

// CreateTGBindTokenContext 为指定成员生成一次性个人 Telegram 绑定码（仅存 SHA-256 哈希，清理已过期或已使用记录）。
func (s *ServerStore) CreateTGBindTokenContext(ctx context.Context, carpoolID, memberID int64, ttl time.Duration) (string, time.Time, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if ttl <= 0 || ttl > 24*time.Hour {
		ttl = DefaultTGBindTTL
	}
	plain, hash, err := generateTGBindToken()
	if err != nil {
		return "", time.Time{}, err
	}
	nowUTC := time.Now().UTC()
	exp := nowUTC.Add(ttl)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", time.Time{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if err := validateMemberInCarpoolTxContext(ctx, tx, carpoolID, memberID); err != nil {
		return "", time.Time{}, err
	}
	_, _ = tx.ExecContext(ctx, `
		DELETE FROM member_tg_bind_tokens
		WHERE carpool_id=? AND member_id=? AND (used_at <> '' OR expires_at <= ?)
	`, carpoolID, memberID, nowUTC.Format(time.RFC3339Nano))

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO member_tg_bind_tokens(carpool_id, member_id, token_hash, expires_at, used_at, created_at)
		VALUES(?, ?, ?, ?, '', ?)
	`, carpoolID, memberID, hash, exp.Format(time.RFC3339Nano), nowUTC.Format(time.RFC3339Nano)); err != nil {
		return "", time.Time{}, err
	}
	if err := tx.Commit(); err != nil {
		return "", time.Time{}, err
	}
	return plain, exp, nil
}

// ConsumeTGBindTokenContext 在单个事务内核销一次性绑定码并绑定/换绑成员的 Telegram User ID。
func (s *ServerStore) ConsumeTGBindTokenContext(ctx context.Context, rawToken string, allowedCarpoolIDs []int64, tgUserID string) (*Carpool, *Member, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	tok := strings.TrimSpace(rawToken)
	uid := strings.TrimSpace(tgUserID)
	if tok == "" || uid == "" || len(allowedCarpoolIDs) == 0 {
		return nil, nil, ErrInvalidTGBindToken
	}
	nowUTC := time.Now().UTC()
	nowStr := nowUTC.Format(time.RFC3339Nano)
	hash := HashSecret(tok)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var tokID, carpoolID, memberID int64
	var expStr, usedAt string
	err = tx.QueryRowContext(ctx, `
		SELECT id, carpool_id, member_id, expires_at, used_at
		FROM member_tg_bind_tokens
		WHERE token_hash=? LIMIT 1
	`, hash).Scan(&tokID, &carpoolID, &memberID, &expStr, &usedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, ErrInvalidTGBindToken
	}
	if err != nil {
		return nil, nil, err
	}
	if !containsInt64(allowedCarpoolIDs, carpoolID) {
		return nil, nil, ErrInvalidTGBindToken
	}
	if strings.TrimSpace(usedAt) != "" {
		return nil, nil, ErrInvalidTGBindToken
	}
	expT, pErr := parseStrictRFC3339UTC(expStr)
	if pErr != nil || !expT.After(nowUTC) {
		return nil, nil, ErrInvalidTGBindToken
	}

	var curTG string
	var enabled int
	err = tx.QueryRowContext(ctx, `
		SELECT tg_user_id, enabled FROM members WHERE carpool_id=? AND id=? LIMIT 1
	`, carpoolID, memberID).Scan(&curTG, &enabled)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, ErrMemberNotFound
	}
	if err != nil {
		return nil, nil, err
	}
	if enabled != 1 {
		return nil, nil, ErrMemberDisabled
	}

	var otherID int64
	oErr := tx.QueryRowContext(ctx, `
		SELECT id FROM members WHERE carpool_id=? AND tg_user_id=? AND id<>? LIMIT 1
	`, carpoolID, uid, memberID).Scan(&otherID)
	if oErr == nil && otherID > 0 {
		return nil, nil, ErrTGUserInUse
	}
	if oErr != nil && !errors.Is(oErr, sql.ErrNoRows) {
		return nil, nil, oErr
	}

	updTok, err := tx.ExecContext(ctx, `
		UPDATE member_tg_bind_tokens SET used_at=? WHERE id=? AND used_at=''
	`, nowStr, tokID)
	if err != nil {
		return nil, nil, err
	}
	if n, _ := updTok.RowsAffected(); n != 1 {
		return nil, nil, ErrInvalidTGBindToken
	}

	if strings.TrimSpace(curTG) != uid {
		if _, err := tx.ExecContext(ctx, `
			UPDATE members
			SET tg_user_id=?, tg_bind_source=?, tg_notify_alerts=1, tg_notify_digest=1, tg_notify_pool_low=1, tg_muted_until=''
			WHERE carpool_id=? AND id=?
		`, uid, TGBindSourceToken, carpoolID, memberID); err != nil {
			return nil, nil, err
		}
	} else {
		if _, err := tx.ExecContext(ctx, `
			UPDATE members
			SET tg_bind_source=?
			WHERE carpool_id=? AND id=?
		`, TGBindSourceToken, carpoolID, memberID); err != nil {
			return nil, nil, err
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, nil, err
	}
	cp, err := s.GetCarpoolByIDContext(ctx, carpoolID)
	if err != nil {
		return nil, nil, err
	}
	m, err := s.GetMemberByIDInCarpoolContext(ctx, carpoolID, memberID)
	if err != nil {
		return nil, nil, err
	}
	return cp, m, nil
}

// BindMemberTGByCarpoolCodeContext 通过「拼车码 + 邮箱」首次自助绑定个人 Telegram（防劫持：已绑定其他 TG 账号时拒绝）。
func (s *ServerStore) BindMemberTGByCarpoolCodeContext(ctx context.Context, code, email string, allowedCarpoolIDs []int64, tgUserID string) (*Carpool, *Member, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	normCode := NormalizeCarpoolCode(code)
	normEmail := scanner.NormalizeEmail(email)
	uid := strings.TrimSpace(tgUserID)
	if normCode == "" {
		return nil, nil, false, ErrCarpoolNotFound
	}
	if !scanner.IsValidEmail(normEmail) {
		return nil, nil, false, ErrInvalidEmail
	}
	if uid == "" || len(allowedCarpoolIDs) == 0 {
		return nil, nil, false, ErrCarpoolNotFound
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, false, err
	}
	defer func() { _ = tx.Rollback() }()

	codeHash := HashSecret(normCode)
	cp, err := scanCarpool(tx.QueryRowContext(ctx, `SELECT `+carpoolSelectColumns+` FROM carpools WHERE code_hash=?`, codeHash))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, false, ErrCarpoolNotFound
	}
	if err != nil {
		return nil, nil, false, err
	}
	if !containsInt64(allowedCarpoolIDs, cp.ID) {
		return nil, nil, false, ErrCarpoolNotFound
	}

	var allowCodeBind int
	cfgErr := tx.QueryRowContext(ctx, `
		SELECT allow_member_code_bind FROM telegram_configs WHERE carpool_id=? LIMIT 1
	`, cp.ID).Scan(&allowCodeBind)
	if cfgErr == nil && allowCodeBind != 1 {
		return nil, nil, false, ErrMemberCodeBindDisabled
	}
	if cfgErr != nil && !errors.Is(cfgErr, sql.ErrNoRows) {
		return nil, nil, false, cfgErr
	}

	var memberID int64
	var curTG string
	var enabled int
	err = tx.QueryRowContext(ctx, `
		SELECT id, tg_user_id, enabled FROM members WHERE carpool_id=? AND email=? LIMIT 1
	`, cp.ID, normEmail).Scan(&memberID, &curTG, &enabled)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, false, ErrMemberNotFound
	}
	if err != nil {
		return nil, nil, false, err
	}
	if enabled != 1 {
		return nil, nil, false, ErrMemberDisabled
	}

	curTG = strings.TrimSpace(curTG)
	if curTG != "" && curTG != uid {
		return nil, nil, false, ErrTGAlreadyBound
	}
	if !cp.CanRevealCode {
		if updated, hint := s.tryBackfillCarpoolCodeEncTx(ctx, tx, cp.ID, codeHash, normCode); updated {
			cp.CanRevealCode = true
			if hint != "" {
				cp.CodeHint = hint
			}
		}
	}
	if curTG == uid {
		if err := tx.Commit(); err != nil {
			return nil, nil, false, err
		}
		m, mErr := s.GetMemberByIDInCarpoolContext(ctx, cp.ID, memberID)
		return cp, m, true, mErr
	}

	var otherID int64
	oErr := tx.QueryRowContext(ctx, `
		SELECT id FROM members WHERE carpool_id=? AND tg_user_id=? AND id<>? LIMIT 1
	`, cp.ID, uid, memberID).Scan(&otherID)
	if oErr == nil && otherID > 0 {
		return nil, nil, false, ErrTGUserInUse
	}
	if oErr != nil && !errors.Is(oErr, sql.ErrNoRows) {
		return nil, nil, false, oErr
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE members
		SET tg_user_id=?, tg_bind_source=?, tg_notify_alerts=1, tg_notify_digest=1, tg_notify_pool_low=1, tg_muted_until=''
		WHERE carpool_id=? AND id=?
	`, uid, TGBindSourceCode, cp.ID, memberID); err != nil {
		return nil, nil, false, err
	}
	if err := tx.Commit(); err != nil {
		return nil, nil, false, err
	}
	m, err := s.GetMemberByIDInCarpoolContext(ctx, cp.ID, memberID)
	return cp, m, false, err
}

// UnbindMemberTGContext 解除成员的个人 Telegram 绑定、清空个人静音状态，并作废该成员未使用的绑定码。
func (s *ServerStore) UnbindMemberTGContext(ctx context.Context, carpoolID, memberID int64) error {
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	res, err := tx.ExecContext(ctx, `
		UPDATE members SET tg_user_id='', tg_bind_source='', tg_muted_until='' WHERE carpool_id=? AND id=?
	`, carpoolID, memberID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrMemberNotFound
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM member_tg_bind_tokens WHERE carpool_id=? AND member_id=? AND used_at=''
	`, carpoolID, memberID); err != nil {
		return err
	}
	return tx.Commit()
}

// UpdateMemberTGPrefsContext 原子更新成员个人 Telegram 推送开关与可选静音截止时间（mutedUntil==nil 保持原值）。
func (s *ServerStore) UpdateMemberTGPrefsContext(ctx context.Context, carpoolID, memberID int64, notifyAlerts, notifyDigest, notifyPoolLow bool, mutedUntil *string) (*Member, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	alertsInt, digestInt, poolInt := 0, 0, 0
	if notifyAlerts {
		alertsInt = 1
	}
	if notifyDigest {
		digestInt = 1
	}
	if notifyPoolLow {
		poolInt = 1
	}
	var res sql.Result
	var err error
	if mutedUntil != nil {
		res, err = s.db.ExecContext(ctx, `
			UPDATE members
			SET tg_notify_alerts=?, tg_notify_digest=?, tg_notify_pool_low=?, tg_muted_until=?
			WHERE carpool_id=? AND id=?
		`, alertsInt, digestInt, poolInt, strings.TrimSpace(*mutedUntil), carpoolID, memberID)
	} else {
		res, err = s.db.ExecContext(ctx, `
			UPDATE members
			SET tg_notify_alerts=?, tg_notify_digest=?, tg_notify_pool_low=?
			WHERE carpool_id=? AND id=?
		`, alertsInt, digestInt, poolInt, carpoolID, memberID)
	}
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrMemberNotFound
	}
	return s.GetMemberByIDInCarpoolContext(ctx, carpoolID, memberID)
}

// --- Alert Events ---

func (s *ServerStore) RecordAlertEvent(ev AlertEvent) (int64, error) {
	return s.RecordAlertEventContext(context.Background(), ev)
}

func (s *ServerStore) RecordAlertEventContext(ctx context.Context, ev AlertEvent) (int64, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	sentAt := strings.TrimSpace(ev.SentAt)
	if sentAt == "" {
		sentAt = time.Now().UTC().Format(time.RFC3339)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	if ev.MemberID > 0 {
		if err := validateMemberInCarpoolTxContext(ctx, tx, ev.CarpoolID, ev.MemberID); err != nil {
			return 0, err
		}
	} else {
		ev.MemberID = 0
	}
	res, err := tx.ExecContext(ctx, `
		INSERT INTO alert_events(carpool_id, member_id, rule_key, severity, title, message, target_chat, sent_at, resolved_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, ev.CarpoolID, ev.MemberID, ev.RuleKey, ev.Severity, ev.Title, ev.Message, ev.TargetChat, sentAt, ev.ResolvedAt)
	if err != nil {
		return 0, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return id, nil
}

// TryClaimAlertEvent 在单个事务内检查冷却并原子占位（防并发重复发送）。
func (s *ServerStore) TryClaimAlertEvent(ev AlertEvent, cooldownSinceUTC time.Time) (int64, bool, error) {
	return s.TryClaimAlertEventContext(context.Background(), ev, cooldownSinceUTC)
}

func (s *ServerStore) TryClaimAlertEventContext(ctx context.Context, ev AlertEvent, cooldownSinceUTC time.Time) (int64, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, false, err
	}
	sentAt := strings.TrimSpace(ev.SentAt)
	if sentAt == "" {
		sentAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, false, err
	}
	defer func() { _ = tx.Rollback() }()

	if ev.MemberID > 0 {
		if err := validateMemberInCarpoolTxContext(ctx, tx, ev.CarpoolID, ev.MemberID); err != nil {
			return 0, false, err
		}
	} else {
		ev.MemberID = 0
	}

	var count int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM alert_events
		WHERE carpool_id=? AND rule_key=? AND sent_at >= ?
	`, ev.CarpoolID, ev.RuleKey, cooldownSinceUTC.UTC().Format(time.RFC3339Nano)).Scan(&count); err != nil {
		return 0, false, err
	}
	if count > 0 {
		return 0, false, nil
	}

	res, err := tx.ExecContext(ctx, `
		INSERT INTO alert_events(carpool_id, member_id, rule_key, severity, title, message, target_chat, sent_at, resolved_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, ev.CarpoolID, ev.MemberID, ev.RuleKey, ev.Severity, ev.Title, ev.Message, ev.TargetChat, sentAt, ev.ResolvedAt)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return 0, false, nil
		}
		return 0, false, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return 0, false, err
	}
	if err := tx.Commit(); err != nil {
		return 0, false, err
	}
	return id, true, nil
}

func (s *ServerStore) ReleaseAlertClaimContext(ctx context.Context, carpoolID, alertID int64) error {
	if ctx == nil {
		ctx = context.Background()
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM alert_events WHERE carpool_id=? AND id=?`, carpoolID, alertID)
	return err
}

func (s *ServerStore) UpdateAlertTargetChat(carpoolID, alertID int64, targetChat string) error {
	return s.UpdateAlertTargetChatContext(context.Background(), carpoolID, alertID, targetChat)
}

func (s *ServerStore) UpdateAlertTargetChatContext(ctx context.Context, carpoolID, alertID int64, targetChat string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	_, err := s.db.ExecContext(ctx, `UPDATE alert_events SET target_chat=? WHERE carpool_id=? AND id=?`, targetChat, carpoolID, alertID)
	return err
}

func (s *ServerStore) DeleteAlertEvent(carpoolID, alertID int64) error {
	_, err := s.db.Exec(`DELETE FROM alert_events WHERE carpool_id=? AND id=?`, carpoolID, alertID)
	return err
}

func (s *ServerStore) HasRecentAlert(carpoolID int64, ruleKey string, sinceUTC time.Time) (bool, error) {
	var count int
	err := s.db.QueryRow(`
		SELECT COUNT(1) FROM alert_events
		WHERE carpool_id=? AND rule_key=? AND sent_at >= ?
	`, carpoolID, ruleKey, sinceUTC.UTC().Format(time.RFC3339)).Scan(&count)
	return count > 0, err
}

func (s *ServerStore) ListAlertEvents(carpoolID int64, limit int) ([]AlertEvent, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := s.db.Query(`
		SELECT id, carpool_id, member_id, rule_key, severity, title, message, target_chat, sent_at, resolved_at
		FROM alert_events WHERE carpool_id=? ORDER BY id DESC LIMIT ?
	`, carpoolID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]AlertEvent, 0)
	for rows.Next() {
		var ev AlertEvent
		if err := rows.Scan(&ev.ID, &ev.CarpoolID, &ev.MemberID, &ev.RuleKey, &ev.Severity, &ev.Title, &ev.Message, &ev.TargetChat, &ev.SentAt, &ev.ResolvedAt); err != nil {
			return nil, err
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}

func maxZeroInt64(v int64) int64 {
	if v < 0 {
		return 0
	}
	return v
}

func maxZeroFloat(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	const maxAllowed = 1e12
	if v > maxAllowed {
		return maxAllowed
	}
	return v
}
