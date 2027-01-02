package server

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"strings"
	"time"

	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/notify"
	"github.com/allen0039/agy-scout/internal/storage"
	"github.com/allen0039/agy-scout/internal/version"
	"github.com/allen0039/agy-scout/web"
)

const (
	sessionCookieName = "agy_scout_session"
	sessionTTL        = 30 * 24 * time.Hour
)

// Options 用于定制服务端运行参数与可选组件注入。
type Options struct {
	TrustProxy string
	Engine     *guard.Engine
	Notifier   *notify.Notifier
}

// AuthContext 描述单次请求的认证身份与所属车队权限边界（仅限 owner / viewer / Bearer agent）。
type AuthContext struct {
	Role         string           `json:"role"` // owner | viewer | member(bearer only)
	IsOwner      bool             `json:"is_owner"`
	ViaCookie    bool             `json:"-"`
	SessionToken string           `json:"-"`
	CarpoolID    int64            `json:"carpool_id"`
	Carpool      *storage.Carpool `json:"carpool"`
	Member       *storage.Member  `json:"member,omitempty"`
}

// Server 封装 agy-scout HTTP 路由、鉴权、风控评估与 Telegram 通知联动。
type Server struct {
	store          *storage.ServerStore
	engine         *guard.Engine
	notifier       *notify.Notifier
	mux            *http.ServeMux
	handler        http.Handler
	limiter        *authRateLimiter
	trustedProxies *trustedProxyMatcher
	loc            *time.Location
	nowFunc        func() time.Time
	staticFS       http.FileSystem
}

// New 使用默认环境变量配置创建服务端实例。
func New(store *storage.ServerStore) *Server {
	return NewWithOptions(store, Options{
		TrustProxy: parseTrustProxyEnv(),
	})
}

// NewWithOptions 使用显式选项创建服务端实例。
func NewWithOptions(store *storage.ServerStore, opts Options) *Server {
	loc := guard.DefaultLocation()
	eng := opts.Engine
	if eng == nil {
		eng = guard.New(store, loc, nil)
	}
	sub, _ := fs.Sub(web.StaticFiles, "static")

	s := &Server{
		store:          store,
		engine:         eng,
		notifier:       opts.Notifier,
		mux:            http.NewServeMux(),
		limiter:        newAuthRateLimiter(5, 15*time.Minute, 15*time.Minute),
		trustedProxies: newTrustedProxyMatcher(opts.TrustProxy),
		loc:            loc,
		nowFunc:        func() time.Time { return time.Now().UTC() },
		staticFS:       http.FS(sub),
	}
	s.registerRoutes()
	s.handler = securityHeadersMiddleware(s.mux)
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

func (s *Server) triggerAsyncCheck(carpoolID int64) {
	if s.engine == nil || carpoolID <= 0 {
		return
	}
	s.engine.TriggerAsyncCheck(carpoolID)
}

func (s *Server) registerRoutes() {
	// 健康检查
	s.mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"version": version.Version,
		})
	})

	// 认证与自动上车（取消网页端 bind-self / select-identity 认领）
	s.mux.HandleFunc("POST /api/carpool/peek", s.handleCarpoolPeek)
	s.mux.HandleFunc("POST /api/carpool/join", s.handleCarpoolJoin)
	s.mux.HandleFunc("POST /api/agent/join", s.handleCarpoolJoin)
	s.mux.HandleFunc("POST /api/carpool/enter", s.handleCarpoolEnter)
	s.mux.HandleFunc("POST /api/owner/login", s.handleOwnerLogin)
	s.mux.HandleFunc("POST /api/auth/logout", s.handleLogout)
	s.mux.HandleFunc("GET /api/auth/me", s.handleMe)

	// 看板与手动官方余量录入（viewer / owner / Bearer 可读）
	s.mux.HandleFunc("GET /api/dashboard", s.requireAuth(s.handleDashboard))
	s.mux.HandleFunc("POST /api/official-quotas/manual", s.requireAuth(s.handleManualOfficialQuota))

	// 采集器接口（Bearer agys_dev_...）
	s.mux.HandleFunc("GET /api/agent/config", s.requireBearer(s.handleAgentConfig))
	s.mux.HandleFunc("POST /api/ingest", s.requireBearer(s.handleIngest))

	// 成员个人 Telegram 自助绑定与偏好接口（Bearer agys_dev_...）
	s.mux.HandleFunc("GET /api/member/telegram", s.requireBearer(s.handleMemberGetTelegram))
	s.mux.HandleFunc("POST /api/member/telegram/bind-token", s.requireBearer(s.handleMemberCreateTGBindToken))
	s.mux.HandleFunc("PUT /api/member/telegram/prefs", s.requireBearer(s.handleMemberUpdateTGPrefs))
	s.mux.HandleFunc("DELETE /api/member/telegram", s.requireBearer(s.handleMemberUnbindTG))

	// 成员自助设备管理与短期一次性授权码签发接口（Bearer agys_dev_...）
	s.mux.HandleFunc("GET /api/member/devices", s.requireBearer(s.handleMemberListDevices))
	s.mux.HandleFunc("POST /api/member/enroll-grant", s.requireBearer(s.handleMemberCreateEnrollGrant))
	s.mux.HandleFunc("DELETE /api/member/devices/{tokenId}", s.requireBearer(s.handleMemberDeleteDevice))

	// 管理员主控台（严格仅 owner）
	s.mux.HandleFunc("GET /api/owner/carpools", s.requireOwner(s.handleOwnerListCarpools))
	s.mux.HandleFunc("POST /api/owner/carpools", s.requireOwner(s.handleOwnerCreateCarpool))
	s.mux.HandleFunc("POST /api/owner/switch-carpool", s.requireOwner(s.handleOwnerSwitchCarpool))
	s.mux.HandleFunc("DELETE /api/owner/carpools/{id}", s.requireOwner(s.handleOwnerDeleteCarpool))

	s.mux.HandleFunc("GET /api/admin/settings", s.requireOwner(s.handleAdminGetSettings))
	s.mux.HandleFunc("PUT /api/admin/settings", s.requireOwner(s.handleAdminUpdateSettings))
	s.mux.HandleFunc("POST /api/carpool/lock", s.requireOwner(s.handleCarpoolLock))
	s.mux.HandleFunc("POST /api/carpool/rotate-code", s.requireOwner(s.handleCarpoolRotateCode))
	s.mux.HandleFunc("POST /api/carpool/reveal-code", s.requireOwner(s.handleCarpoolRevealCode))
	s.mux.HandleFunc("POST /api/carpool/backfill-code", s.requireOwner(s.handleCarpoolBackfillCode))

	s.mux.HandleFunc("GET /api/admin/members", s.requireOwner(s.handleAdminListMembers))
	s.mux.HandleFunc("POST /api/admin/members", s.requireOwner(s.handleAdminCreateMember))
	s.mux.HandleFunc("PUT /api/admin/members/{id}", s.requireOwner(s.handleAdminUpdateMember))
	s.mux.HandleFunc("DELETE /api/admin/members/{id}", s.requireOwner(s.handleAdminDeleteMember))
	s.mux.HandleFunc("GET /api/admin/members/{id}/devices", s.requireOwner(s.handleAdminListMemberDevices))
	s.mux.HandleFunc("DELETE /api/admin/members/{id}/devices/{tokenId}", s.requireOwner(s.handleAdminDeleteMemberDevice))
	s.mux.HandleFunc("POST /api/admin/members/{id}/reset-token", s.requireOwner(s.handleAdminResetToken))
	s.mux.HandleFunc("POST /api/admin/members/{id}/enroll-grant", s.requireOwner(s.handleAdminCreateEnrollGrant))
	s.mux.HandleFunc("POST /api/admin/members/{id}/tg-bind-token", s.requireOwner(s.handleAdminCreateMemberTGBindToken))
	s.mux.HandleFunc("GET /api/admin/members/{id}/quotas", s.requireOwner(s.handleAdminGetMemberQuotas))
	s.mux.HandleFunc("PUT /api/admin/members/{id}/quotas", s.requireOwner(s.handleAdminUpdateMemberQuotas))
	s.mux.HandleFunc("GET /api/admin/usage-adjustments", s.requireOwner(s.handleAdminListUsageAdjustments))
	s.mux.HandleFunc("GET /api/admin/members/{id}/usage-adjustments", s.requireOwner(s.handleAdminGetMemberUsageAdjustments))
	s.mux.HandleFunc("POST /api/admin/members/{id}/usage-adjustments", s.requireOwner(s.handleAdminCreateMemberUsageAdjustment))
	s.mux.HandleFunc("DELETE /api/admin/usage-adjustments/{id}", s.requireOwner(s.handleAdminDeleteUsageAdjustment))

	s.mux.HandleFunc("GET /api/admin/pools", s.requireOwner(s.handleAdminListPools))
	s.mux.HandleFunc("PUT /api/admin/pools/{pool}", s.requireOwner(s.handleAdminUpdatePool))
	s.mux.HandleFunc("DELETE /api/admin/pools/{pool}/calibrated-cap", s.requireOwner(s.handleAdminClearPoolCalibratedCap))
	s.mux.HandleFunc("POST /api/admin/pools/{pool}/reset-cycle", s.requireOwner(s.handleAdminResetPoolCycle))
	s.mux.HandleFunc("DELETE /api/admin/pools/{pool}/reset-cycle", s.requireOwner(s.handleAdminClearPoolCycleReset))

	s.mux.HandleFunc("GET /api/admin/rules", s.requireOwner(s.handleAdminListRules))
	s.mux.HandleFunc("POST /api/admin/rules", s.requireOwner(s.handleAdminCreateRule))
	s.mux.HandleFunc("PUT /api/admin/rules/{id}", s.requireOwner(s.handleAdminUpdateRule))
	s.mux.HandleFunc("DELETE /api/admin/rules/{id}", s.requireOwner(s.handleAdminDeleteRule))

	s.mux.HandleFunc("GET /api/admin/pricing", s.requireOwner(s.handleAdminListPricing))
	s.mux.HandleFunc("POST /api/admin/pricing", s.requireOwner(s.handleAdminUpsertPricing))
	s.mux.HandleFunc("PUT /api/admin/pricing/{id}", s.requireOwner(s.handleAdminUpdatePricingByID))
	s.mux.HandleFunc("DELETE /api/admin/pricing/{id}", s.requireOwner(s.handleAdminDeletePricing))
	s.mux.HandleFunc("GET /api/admin/pricing/unconfigured", s.requireOwner(s.handleAdminUnconfiguredModels))

	s.mux.HandleFunc("GET /api/admin/telegram", s.requireOwner(s.handleAdminGetTelegram))
	s.mux.HandleFunc("PUT /api/admin/telegram", s.requireOwner(s.handleAdminUpdateTelegram))
	s.mux.HandleFunc("POST /api/admin/telegram/mute", s.requireOwner(s.handleAdminMuteTelegram))
	s.mux.HandleFunc("POST /api/admin/telegram/test", s.requireOwner(s.handleAdminTestTelegram))
	s.mux.HandleFunc("POST /api/admin/telegram/digest", s.requireOwner(s.handleAdminSendDigest))
	s.mux.HandleFunc("GET /api/admin/alerts", s.requireOwner(s.handleAdminListAlerts))

	// 内嵌静态资源（ICO/PNG 在内存动态生成，避免仓库包含二进制文件被插件市场拦截）
	s.mux.HandleFunc("GET /favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		setNoCacheHeaders(w)
		w.Header().Set("Content-Type", "image/x-icon")
		_, _ = w.Write(getFaviconICO())
	})
	serveAppleTouchIcon := func(w http.ResponseWriter, r *http.Request) {
		setNoCacheHeaders(w)
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(getAppleTouchIconPNG())
	}
	s.mux.HandleFunc("GET /static/apple-touch-icon.png", serveAppleTouchIcon)
	s.mux.HandleFunc("GET /apple-touch-icon.png", serveAppleTouchIcon)
	fileServer := http.StripPrefix("/static/", http.FileServer(s.staticFS))
	s.mux.HandleFunc("GET /static/", func(w http.ResponseWriter, r *http.Request) {
		setNoCacheHeaders(w)
		fileServer.ServeHTTP(w, r)
	})
	s.mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		data, err := web.StaticFiles.ReadFile("static/index.html")
		if err != nil {
			http.Error(w, "前端资源缺失", http.StatusInternalServerError)
			return
		}
		setNoCacheHeaders(w)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(data)
	})
}

type authedHandler func(w http.ResponseWriter, r *http.Request, auth *AuthContext)
type bearerHandler func(w http.ResponseWriter, r *http.Request, member *storage.Member, cp *storage.Carpool, tokenID int64)

func (s *Server) authenticateRequest(r *http.Request) (*AuthContext, error) {
	// 1. Authorization: Bearer <agys_dev_...>
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if strings.HasPrefix(strings.ToLower(authHeader), "bearer ") {
		token := strings.TrimSpace(authHeader[7:])
		if token == "" {
			return nil, nil
		}
		m, _, err := s.store.GetMemberByDeviceTokenAt(token, s.nowFunc())
		if err != nil || m == nil || !m.Enabled {
			return nil, err
		}
		cp, err := s.store.GetCarpoolByID(m.CarpoolID)
		if err != nil || cp == nil {
			return nil, err
		}
		return &AuthContext{
			Role:      "member",
			IsOwner:   false,
			ViaCookie: false,
			CarpoolID: cp.ID,
			Carpool:   cp,
			Member:    m,
		}, nil
	}

	// 2. HttpOnly Session Cookie（仅限 owner 或 viewer）
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return nil, nil
	}
	sess, err := s.store.GetSessionAt(cookie.Value, s.nowFunc())
	if err != nil || sess == nil {
		return nil, err
	}

	switch sess.SessionType {
	case storage.SessionTypeOwner:
		cp, err := s.store.GetCarpoolByID(sess.CarpoolID)
		if err != nil {
			return nil, err
		}
		if cp == nil {
			all, listErr := s.store.ListCarpools()
			if listErr != nil || len(all) == 0 {
				return nil, listErr
			}
			first := all[0]
			cp = &first
			_ = s.store.UpdateSessionCarpool(cookie.Value, cp.ID)
		}
		return &AuthContext{
			Role:         storage.SessionTypeOwner,
			IsOwner:      true,
			ViaCookie:    true,
			SessionToken: cookie.Value,
			CarpoolID:    cp.ID,
			Carpool:      cp,
		}, nil

	case storage.SessionTypeViewer:
		cp, err := s.store.GetCarpoolByID(sess.CarpoolID)
		if err != nil || cp == nil {
			return nil, err
		}
		return &AuthContext{
			Role:         storage.SessionTypeViewer,
			IsOwner:      false,
			ViaCookie:    true,
			SessionToken: cookie.Value,
			CarpoolID:    cp.ID,
			Carpool:      cp,
		}, nil

	default:
		return nil, nil
	}
}

func (s *Server) requireAuth(next authedHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		auth, err := s.authenticateRequest(r)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "认证校验异常")
			return
		}
		if auth == nil {
			writeError(w, http.StatusUnauthorized, "未登录或会话已失效，请重新输入拼车码或站长口令")
			return
		}
		if auth.ViaCookie && !s.verifyCSRF(r) {
			writeError(w, http.StatusForbidden, "跨站请求校验失败")
			return
		}
		next(w, r, auth)
	}
}

func (s *Server) requireOwner(next authedHandler) http.HandlerFunc {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request, auth *AuthContext) {
		if !auth.IsOwner {
			writeError(w, http.StatusForbidden, "仅持有站长口令的管理员可执行此操作")
			return
		}
		next(w, r, auth)
	})
}

func (s *Server) requireBearer(next bearerHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		auth := strings.TrimSpace(r.Header.Get("Authorization"))
		if !strings.HasPrefix(strings.ToLower(auth), "bearer ") {
			writeError(w, http.StatusUnauthorized, "缺少 Authorization: Bearer <device_token>")
			return
		}
		token := strings.TrimSpace(auth[7:])
		m, tokenID, err := s.store.GetMemberByDeviceTokenAt(token, s.nowFunc())
		if err != nil {
			writeError(w, http.StatusInternalServerError, "设备凭据校验异常")
			return
		}
		if m == nil {
			writeError(w, http.StatusUnauthorized, "无效设备 Token")
			return
		}
		if !m.Enabled {
			writeError(w, http.StatusForbidden, "成员账号已被禁用")
			return
		}
		cp, err := s.store.GetCarpoolByID(m.CarpoolID)
		if err != nil || cp == nil {
			writeError(w, http.StatusUnauthorized, "所属车队不存在")
			return
		}
		next(w, r, m, cp, tokenID)
	}
}

func (s *Server) setSessionCookie(w http.ResponseWriter, r *http.Request, sessToken string, exp time.Time) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    sessToken,
		Path:     "/",
		Expires:  exp,
		MaxAge:   int(sessionTTL.Seconds()),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   s.isHTTPS(r),
	})
}

func (s *Server) clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   s.isHTTPS(r),
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	setNoCacheHeaders(w)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}
