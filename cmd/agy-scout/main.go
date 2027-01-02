package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/allen0039/agy-scout/internal/agent"
	"github.com/allen0039/agy-scout/internal/autostart"
	"github.com/allen0039/agy-scout/internal/config"
	"github.com/allen0039/agy-scout/internal/guard"
	"github.com/allen0039/agy-scout/internal/notify"
	"github.com/allen0039/agy-scout/internal/scanner"
	"github.com/allen0039/agy-scout/internal/server"
	"github.com/allen0039/agy-scout/internal/storage"
	"github.com/allen0039/agy-scout/internal/version"
)

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(0)
	}

	sub := strings.ToLower(strings.TrimSpace(os.Args[1]))
	switch sub {
	case "serve":
		runServe(os.Args[2:])
	case "init":
		runInit(os.Args[2:])
	case "rebind":
		runRebind(os.Args[2:])
	case "enroll-grant":
		runEnrollGrant(os.Args[2:])
	case "devices":
		runDevices(os.Args[2:])
	case "agent":
		runAgent(os.Args[2:])
	case "status":
		runStatus(os.Args[2:])
	case "sync-official":
		runSyncOfficial(os.Args[2:])
	case "autostart":
		runAutostart(os.Args[2:])
	case "version", "-v", "--version":
		fmt.Printf("agy-scout %s (commit=%s, build=%s)\n", version.Version, version.Commit, version.BuildTime)
	case "-h", "--help", "help":
		printUsage()
	default:
		fmt.Fprintf(os.Stderr, "未知子命令: %s\n\n", sub)
		printUsage()
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Println(`agy-scout - 轻量级多车队 AGY 拼车额度监控、风控护栏与 Telegram Bot 告警系统

用法:
  agy-scout serve         [选项]   启动多车队服务端、风控护栏、TG Bot 与内嵌 Web 控制台
  agy-scout init          [选项]   快速生成极简 3 参数客户端配置文件（域名、拼车码、邮箱）
  agy-scout agent         [选项]   启动纯后台只读采集器（默认 0 CLI 调用，零本地端口占用）
  agy-scout sync-official [选项]   手动单次只读同步官方 agy usage --json 剩余比例并立刻退出
  agy-scout enroll-grant  [选项]   凭当前已上车设备自助生成 15 分钟一次性新设备授权码
  agy-scout devices       [选项]   查看本人已绑定设备列表（支持 --revoke <ID> 解绑旧设备）
  agy-scout status        [选项]   只读查看当前配置、绑定状态、本机识别邮箱与本地同步统计
  agy-scout autostart <install|uninstall|status> [选项]  管理跨平台开机自启
  agy-scout version                查看构建版本信息

常用示例:
  agy-scout serve --addr 127.0.0.1:8096 --db ./data/agy-scout.db
  agy-scout init --server https://gg.example.com --code AGYS-XXXX-XXXX-XXXX --email member@gmail.com
  agy-scout agent
  agy-scout sync-official
  agy-scout status
  agy-scout autostart install`)
}

func runServe(args []string) {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	defaultAddr := envOrDefault("AGY_SCOUT_ADDR", "127.0.0.1:8096")
	defaultDB := envOrDefault("AGY_SCOUT_DB", "./agy-scout.db")

	addr := fs.String("addr", defaultAddr, "HTTP 监听地址（也可用环境变量 AGY_SCOUT_ADDR）")
	dbPath := fs.String("db", defaultDB, "SQLite 数据库路径（也可用环境变量 AGY_SCOUT_DB）")
	_ = fs.Parse(args)

	store, err := storage.OpenServerStore(*dbPath)
	if err != nil {
		log.Fatalf("初始化服务端数据库失败: %v", err)
	}
	defer store.Close()

	envOwnerKey := os.Getenv("AGY_SCOUT_OWNER_KEY")
	boot, err := store.EnsureBootstrap(envOwnerKey)
	if err != nil {
		log.Fatalf("初始化默认数据失败: %v", err)
	}

	if boot.GeneratedOwnerKey != "" || boot.DefaultCarpoolCode != "" {
		fmt.Println("==================================================================")
		fmt.Println("  [首次启动] 已完成 agy-scout 服务端初始化（数据库仅存 SHA-256 哈希）")
		if boot.GeneratedOwnerKey != "" {
			fmt.Printf("  站长口令 AGY_SCOUT_OWNER_KEY（仅此一次打印，请妥善保存）:\n\n    %s\n\n", boot.GeneratedOwnerKey)
		}
		if boot.DefaultCarpoolCode != "" {
			cpName := "默认拼车车队"
			if boot.DefaultCarpool != nil {
				cpName = boot.DefaultCarpool.Name
			}
			fmt.Printf("  默认拼车车队「%s」拼车码（仅此一次打印，发给同车队友即可上车）:\n\n    %s\n\n", cpName, boot.DefaultCarpoolCode)
		}
		fmt.Println("==================================================================")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	loc := guard.DefaultLocation()
	eng := guard.New(store, loc, nil)
	notifier := notify.New(store, eng, loc)
	eng.SetDispatcher(notifier)
	notifier.Start(ctx)

	// 后台每 60 秒执行一次全车队风控告警评估
	go func() {
		ticker := time.NewTicker(60 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				eng.CheckAllCarpools()
			}
		}
	}()

	srvHandler := server.NewWithOptions(store, server.Options{
		TrustProxy: envOrDefault("AGY_SCOUT_TRUST_PROXY", "127.0.0.1,::1"),
		Engine:     eng,
		Notifier:   notifier,
	})
	httpSrv := &http.Server{
		Addr:              *addr,
		Handler:           srvHandler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		<-ctx.Done()
		log.Println("收到退出信号，正在优雅关闭服务端...")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutdownCtx)
	}()

	log.Printf("agy-scout 服务端已启动 (%s)，数据库: %s，访问地址: http://%s", version.Version, *dbPath, *addr)
	if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("服务端监听失败: %v", err)
	}
}

func runInit(args []string) {
	fs := flag.NewFlagSet("init", flag.ExitOnError)
	cfgPath := fs.String("config", "", "指定生成的配置文件路径")
	serverURL := fs.String("server", config.TemplateServerURL, "远端服务端域名或 URL")
	code := fs.String("code", "", "拼车码（必填，如 AGYS-XXXX-XXXX-XXXX）")
	email := fs.String("email", "", "你的 Google 邮箱（必填）")
	enrollToken := fs.String("enroll-token", "", "一次性管理员绑定码（可选，仅用于已有成员显式重绑；绝不写入配置文件或日志）")
	_ = fs.Parse(args)

	normServer := config.NormalizeServerURL(*serverURL)
	normCode := config.NormalizeCarpoolCode(*code)
	normEmail := scanner.NormalizeEmail(*email)

	if normServer == "" {
		fmt.Fprintln(os.Stderr, "错误：请提供有效的 --server 服务端地址")
		os.Exit(1)
	}
	if normCode == "" {
		fmt.Fprintln(os.Stderr, "错误：请通过 --code 提供拼车码")
		os.Exit(1)
	}
	if !scanner.IsValidEmail(normEmail) {
		fmt.Fprintln(os.Stderr, "错误：请通过 --email 提供有效的 Google 邮箱")
		os.Exit(1)
	}

	targetPath := strings.TrimSpace(*cfgPath)
	if targetPath == "" {
		res := config.ResolveAgentConfigPath("")
		if res.Exists {
			targetPath = res.Path
		} else {
			if exeDir := currentExeDir(); exeDir != "" {
				candidate := filepath.Join(exeDir, config.ConfigFileName)
				if err := config.SaveMinimalAgentConfig(candidate, normServer, normCode, normEmail); err == nil {
					targetPath = candidate
				}
			}
			if targetPath == "" {
				targetPath = config.DefaultAgentConfigPath()
			}
		}
	}

	if err := config.SaveMinimalAgentConfig(targetPath, normServer, normCode, normEmail); err != nil {
		log.Fatalf("写入配置文件失败（%s）: %v", targetPath, err)
	}
	if et := readEnrollTokenFlag(*enrollToken); et != "" {
		performExplicitRebind(targetPath, normServer, normCode, normEmail, et)
	}
	printInitSuccess(targetPath, normServer, normCode, normEmail)
}

func readEnrollTokenFlag(raw string) string {
	val := strings.TrimSpace(raw)
	if val != "-" {
		return val
	}
	fmt.Fprint(os.Stderr, "请输入一次性管理员绑定码（enroll_token）: ")
	reader := bufio.NewReader(os.Stdin)
	line, _ := reader.ReadString('\n')
	return strings.TrimSpace(line)
}

func performExplicitRebind(cfgPath, serverURL, carpoolCode, email, enrollToken string) {
	cfg, err := config.LoadAgentConfig(cfgPath)
	if err != nil {
		log.Fatalf("加载配置失败: %v", err)
	}
	store, err := storage.OpenAgentStore(config.DefaultAgentDBPath())
	if err != nil {
		log.Fatalf("打开本地缓存数据库失败: %v", err)
	}
	defer store.Close()
	ag := agent.New(cfg, store, agent.Options{
		ConfigPath: cfgPath,
		StatePath:  config.DefaultAgentStatePath(),
		DBPath:     config.DefaultAgentDBPath(),
	})
	res, _, err := ag.JoinCarpoolWithProofContext(context.Background(), serverURL, carpoolCode, email, "", "", enrollToken)
	if err != nil {
		log.Fatalf("使用一次性绑定码重新绑定失败: %v", err)
	}
	fmt.Printf("已使用一次性绑定码完成显式重新绑定（车队：%s，成员：%s，设备：%s）。\n", res.CarpoolName, res.MemberName, res.DeviceTokenPrefix)
	fmt.Println("提示：如后台 agy-scout agent 守护进程正在运行，请重启它以加载新的设备凭据。")
}

func runRebind(args []string) {
	fs := flag.NewFlagSet("rebind", flag.ExitOnError)
	cfgFlag := fs.String("config", "", "配置文件路径")
	enrollToken := fs.String("enroll-token", "-", "一次性管理员绑定码（传 - 从标准输入读取，避免进入 Shell 历史）")
	_ = fs.Parse(args)

	res := config.ResolveAgentConfigPath(*cfgFlag)
	if !res.Exists {
		log.Fatalf("未找到配置文件: %s，请先运行 agy-scout init", res.Path)
	}
	cfg, err := config.LoadAgentConfig(res.Path)
	if err != nil {
		log.Fatalf("加载配置文件失败: %v", err)
	}
	et := readEnrollTokenFlag(*enrollToken)
	if et == "" {
		fmt.Fprintln(os.Stderr, "错误：请提供非空的一次性绑定码（enroll_token）")
		os.Exit(1)
	}
	performExplicitRebind(res.Path, cfg.ServerURL, cfg.CarpoolCode, cfg.Email, et)
}

func resolveMemberServerAndTokenFromResolved(res config.ResolveConfigResult, stateFlag string) (string, string, error) {
	if (res.Source == "flag" || res.Source == "env") && !res.Exists {
		return "", "", fmt.Errorf("未找到指定的配置文件（来源 %s）: %s", res.Source, res.Path)
	}
	st, err := config.LoadAgentState(stateFlag)
	if err != nil {
		return "", "", fmt.Errorf("加载运行态凭据失败: %w", err)
	}
	if res.Exists {
		cfg, err := config.LoadAgentConfig(res.Path)
		if err != nil {
			return "", "", fmt.Errorf("加载配置文件失败: %w", err)
		}
		if cfg.IsPlaceholderTemplate() {
			return "", "", errors.New("当前配置文件仍为模板占位值，请先填写服务端域名、拼车码与邮箱并运行 agy-scout agent 完成上车")
		}
		if cfg.IsThreeParamMode() {
			if !st.MatchesBinding(cfg.ServerURL, cfg.CarpoolCode, cfg.Email) {
				return "", "", errors.New("当前运行态设备凭据与配置文件中的服务端、拼车码或邮箱不匹配，请先运行 agy-scout agent（或 agy-scout rebind）重新绑定")
			}
			return st.ServerURL, st.DeviceToken, nil
		}
		if cfg.IsLegacyTokenMode() {
			return cfg.ServerURL, cfg.Token, nil
		}
		return "", "", errors.New("配置文件缺少完整的车队连接信息（server_url / carpool_code / email 或旧版 token），请先运行 agy-scout init")
	}
	if st.ServerURL != "" && st.DeviceToken != "" {
		return st.ServerURL, st.DeviceToken, nil
	}
	return "", "", errors.New("未找到已绑定的车队凭据，请先运行 agy-scout init 与 agy-scout agent 完成上车")
}

func resolveMemberServerAndToken(cfgFlag, stateFlag string) (string, string, error) {
	res := config.ResolveAgentConfigPath(cfgFlag)
	return resolveMemberServerAndTokenFromResolved(res, stateFlag)
}

func runEnrollGrant(args []string) {
	fs := flag.NewFlagSet("enroll-grant", flag.ExitOnError)
	cfgFlag := fs.String("config", "", "配置文件路径")
	stateFlag := fs.String("state", config.DefaultAgentStatePath(), "内部运行态凭据文件路径")
	_ = fs.Parse(args)

	serverURL, token, err := resolveMemberServerAndToken(*cfgFlag, *stateFlag)
	if err != nil {
		log.Fatalf("%v", err)
	}
	info, err := agent.CreateSelfEnrollGrantContext(context.Background(), serverURL, token)
	if err != nil {
		log.Fatalf("生成一次性设备授权码失败: %v", err)
	}
	limitText := "不限"
	if info.MaxMemberDevices > 0 {
		limitText = fmt.Sprintf("%d 台", info.MaxMemberDevices)
	}
	fmt.Printf("一次性新设备授权码（%d 分钟有效，单次使用即失效）：\n\n  %s\n\n", info.TTLSeconds/60, info.EnrollToken)
	fmt.Printf("有效期至: %s\n", info.ExpiresAt)
	fmt.Printf("当前设备: %d / %s\n", info.DeviceCount, limitText)
	if info.AtDeviceLimit {
		fmt.Println("提示: 已达单成员设备上限，请先执行 agy-scout devices --revoke <ID> 解绑一台旧设备后再绑定新设备。")
	}
	fmt.Println("注意: 请勿转发他人；再次生成会自动作废之前未使用的自助授权码。")
}

func runDevices(args []string) {
	fs := flag.NewFlagSet("devices", flag.ExitOnError)
	cfgFlag := fs.String("config", "", "配置文件路径")
	stateFlag := fs.String("state", config.DefaultAgentStatePath(), "内部运行态凭据文件路径")
	revokeID := fs.Int64("revoke", 0, "解绑指定的旧设备 ID（不能解绑当前设备）")
	_ = fs.Parse(args)

	serverURL, token, err := resolveMemberServerAndToken(*cfgFlag, *stateFlag)
	if err != nil {
		log.Fatalf("%v", err)
	}
	if *revokeID > 0 {
		if err := agent.RevokeMemberDeviceContext(context.Background(), serverURL, token, *revokeID); err != nil {
			log.Fatalf("解绑设备失败: %v", err)
		}
		fmt.Printf("已解绑设备 ID=%d，对应凭据已立即吊销。\n", *revokeID)
		return
	}

	info, err := agent.ListMemberDevicesContext(context.Background(), serverURL, token)
	if err != nil {
		log.Fatalf("读取设备列表失败: %v", err)
	}
	limitText := "不限"
	if info.MaxMemberDevices > 0 {
		limitText = fmt.Sprintf("%d 台", info.MaxMemberDevices)
	}
	selfEnrollText := "开启"
	if !info.AllowMemberSelfEnroll {
		selfEnrollText = "已由站长关闭"
	}
	fmt.Printf("已绑定设备: %d / %s | 自助签发授权码: %s\n", info.DeviceCount, limitText, selfEnrollText)
	if len(info.Devices) == 0 {
		fmt.Println("暂无绑定设备。")
		return
	}
	for _, d := range info.Devices {
		curTag := ""
		if d.IsCurrent {
			curTag = " [当前设备]"
		}
		osText := d.AgentOS
		if osText == "" {
			osText = "-"
		}
		lastUsed := d.LastUsedAt
		if lastUsed == "" {
			lastUsed = "-"
		}
		fmt.Printf("  ID=%d%s | %s | %s | %s | 最近活跃: %s\n", d.ID, curTag, d.ClientType, osText, d.TokenPrefix, lastUsed)
	}
}

func printInitSuccess(path, serverURL, code, email string) {
	fmt.Println("已生成极简 3 参数配置文件：")
	fmt.Printf("  配置文件: %s\n", path)
	fmt.Printf("  服务端:   %s\n", serverURL)
	fmt.Printf("  拼车码:   %s\n", config.MaskCarpoolCode(code))
	fmt.Printf("  邮箱:     %s\n\n", email)
	fmt.Println("下一步：运行 agy-scout agent 启动后台静默同步。")
}

func runAgent(args []string) {
	fs := flag.NewFlagSet("agent", flag.ExitOnError)
	cfgFlag := fs.String("config", "", "配置文件路径")
	statePath := fs.String("state", config.DefaultAgentStatePath(), "内部运行态凭据文件路径")
	dbPath := fs.String("db", config.DefaultAgentDBPath(), "本地 SQLite 缓存数据库路径")
	logPath := fs.String("log", config.DefaultAgentLogPath(), "后台日志文件路径")
	serverURL := fs.String("server", "", "远端服务端地址（可选，覆盖配置文件）")
	code := fs.String("code", "", "拼车码（可选，覆盖配置文件）")
	email := fs.String("email", "", "成员 Google 邮箱（可选，覆盖配置文件）")
	token := fs.String("token", "", "旧版个人设备 Token（可选）")
	paused := fs.Bool("paused", false, "以暂停上报模式启动")
	noDefaultRoots := fs.Bool("no-default-roots", false, "不扫描默认 AGY/Orca 目录")
	extraDir := fs.String("extra-dir", "", "追加自定义扫描目录（逗号分隔）")
	_ = fs.Parse(args)

	res := config.ResolveAgentConfigPath(*cfgFlag)
	cliHasThreeParam := strings.TrimSpace(*serverURL) != "" && strings.TrimSpace(*code) != "" && strings.TrimSpace(*email) != ""
	cliHasLegacy := strings.TrimSpace(*serverURL) != "" && strings.TrimSpace(*token) != ""

	if !res.Exists && !cliHasThreeParam && !cliHasLegacy {
		var writtenPath string
		var genErr error
		if res.Source == "flag" || res.Source == "env" {
			genErr = config.SaveMinimalAgentConfig(res.Path, config.TemplateServerURL, config.TemplateCarpoolCode, config.TemplateEmail)
			writtenPath = res.Path
		} else {
			writtenPath, genErr = config.WriteTemplateConfig(currentExeDir(), config.DefaultAgentConfigPath())
		}
		if genErr != nil {
			log.Fatalf("首次运行未找到配置文件，且自动生成模板失败: %v", genErr)
		}
		fmt.Printf("已自动生成 3 参数配置模板：%s\n请填写 server_url / carpool_code / email 后重新运行 agy-scout agent。\n", writtenPath)
		os.Exit(0)
	}

	cfg, err := config.LoadAgentConfig(res.Path)
	if err != nil {
		log.Fatalf("读取配置文件失败（%s）: %v", res.Path, err)
	}
	var extraDirsOverride []string
	if strings.TrimSpace(*extraDir) != "" {
		for _, d := range strings.Split(*extraDir, ",") {
			if d = strings.TrimSpace(d); d != "" {
				extraDirsOverride = append(extraDirsOverride, d)
			}
		}
	}
	if strings.TrimSpace(*serverURL) != "" {
		cfg.ServerURL = *serverURL
	}
	if strings.TrimSpace(*code) != "" {
		cfg.CarpoolCode = *code
	}
	if strings.TrimSpace(*email) != "" {
		cfg.Email = *email
	}
	if strings.TrimSpace(*token) != "" {
		cfg.Token = *token
	}
	if *paused {
		cfg.Paused = true
	}
	if len(extraDirsOverride) > 0 {
		cfg.ExtraDirs = append(cfg.ExtraDirs, extraDirsOverride...)
	}
	cfg.Normalize()

	if cfg.IsPlaceholderTemplate() {
		fmt.Printf("检测到 %s 仍为占位模板，请先填写实际参数后重启。\n", res.Path)
		os.Exit(0)
	}

	logger, logCloser, _ := agent.NewAgentLogger(*logPath, true)
	if logCloser != nil {
		defer logCloser.Close()
	}

	store, err := storage.OpenAgentStore(*dbPath)
	if err != nil {
		logger.Fatalf("打开本地缓存数据库失败: %v", err)
	}
	defer store.Close()

	var roots []scanner.SourceRoot
	if *noDefaultRoots {
		roots = []scanner.SourceRoot{}
	} else {
		roots = scanner.DefaultSourceRoots()
	}

	effectiveCfgPath := ""
	if res.Exists {
		effectiveCfgPath = res.Path
	}
	ag := agent.New(cfg, store, agent.Options{
		ConfigPath:          effectiveCfgPath,
		StatePath:           *statePath,
		DBPath:              *dbPath,
		DefaultRoots:        roots,
		Logger:              logger,
		OverrideServerURL:   *serverURL,
		OverrideCarpoolCode: *code,
		OverrideEmail:       *email,
		OverrideToken:       *token,
		OverridePaused:      *paused,
		OverrideExtraDirs:   extraDirsOverride,
	})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logger.Printf("agy-scout 采集器已启动 (%s)，纯后台静默模式（零本地端口占用）", version.Version)
	ag.StartBackground(ctx)
	<-ctx.Done()
	logger.Println("收到退出信号，采集器已安全退出。")
}

func runStatus(args []string) {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	cfgFlag := fs.String("config", "", "指定配置文件路径")
	statePath := fs.String("state", config.DefaultAgentStatePath(), "内部运行态凭据文件路径")
	dbPath := fs.String("db", config.DefaultAgentDBPath(), "本地 SQLite 缓存数据库路径")
	noDefaultRoots := fs.Bool("no-default-roots", false, "不扫描默认 AGY/Orca 目录")
	_ = fs.Parse(args)

	res := config.ResolveAgentConfigPath(*cfgFlag)
	cfg := config.DefaultAgentConfig()
	if res.Exists {
		loaded, err := config.LoadAgentConfig(res.Path)
		if err != nil {
			log.Fatalf("解析配置文件失败: %v", err)
		}
		cfg = loaded
	}
	st, err := config.LoadAgentState(*statePath)
	if err != nil {
		st = &config.AgentState{}
	}

	var store *storage.AgentStore
	if info, err := os.Stat(*dbPath); err == nil && !info.IsDir() {
		if opened, openErr := storage.OpenAgentStore(*dbPath); openErr == nil {
			store = opened
			defer store.Close()
		}
	}
	var roots []scanner.SourceRoot
	if *noDefaultRoots {
		roots = []scanner.SourceRoot{}
	} else {
		roots = scanner.DefaultSourceRoots()
	}

	rep := agent.InspectStatus(res, cfg, st, store, agent.Options{
		ConfigPath:   res.Path,
		StatePath:    *statePath,
		DBPath:       *dbPath,
		DefaultRoots: roots,
	})
	fmt.Printf("agy-scout 客户端诊断 (%s)\n", version.Version)
	fmt.Printf("配置文件: %s (存在: %v, 来源: %s)\n", rep.ConfigPath, rep.ConfigExists, rep.ConfigSource)
	fmt.Printf("服务端:   %s | 拼车码: %s | 邮箱: %s\n", rep.ServerURL, rep.CarpoolCodeMasked, rep.ConfigEmail)
	fmt.Printf("绑定状态: %s | 车队: %s | 账号匹配: %s\n", rep.BindingStatus, rep.CarpoolName, rep.AccountMatchStatus)
	fmt.Printf("用量统计: 总计 %d | 已计入 %d | 已同步 %d | 待同步 %d | 过滤跳过 %d\n",
		rep.SyncStats.TotalUsage, rep.SyncStats.IncludedUsage, rep.SyncStats.SyncedUsage, rep.SyncStats.PendingUsage, rep.SyncStats.AccountFilteredUsage)
	autoSt := autostart.Query()
	fmt.Printf("开机自启: %v (%s)\n", autoSt.Installed, autoSt.Method)
}

func runSyncOfficial(args []string) {
	fs := flag.NewFlagSet("sync-official", flag.ExitOnError)
	cfgFlag := fs.String("config", "", "指定配置文件路径")
	statePath := fs.String("state", config.DefaultAgentStatePath(), "内部运行态凭据文件路径")
	dbPath := fs.String("db", config.DefaultAgentDBPath(), "本地 SQLite 缓存数据库路径")
	logPath := fs.String("log", config.DefaultAgentLogPath(), "日志文件路径")
	_ = fs.Parse(args)

	res := config.ResolveAgentConfigPath(*cfgFlag)
	if !res.Exists {
		log.Fatalf("未找到配置文件（%s），请先运行 agy-scout init", res.Path)
	}
	cfg, err := config.LoadAgentConfig(res.Path)
	if err != nil {
		log.Fatalf("解析配置文件失败: %v", err)
	}
	store, err := storage.OpenAgentStore(*dbPath)
	if err != nil {
		log.Fatalf("初始化本地缓存数据库失败: %v", err)
	}
	defer store.Close()

	logger, logCloser, _ := agent.NewAgentLogger(*logPath, false)
	if logCloser != nil {
		defer logCloser.Close()
	}
	ag := agent.New(cfg, store, agent.Options{
		ConfigPath: res.Path,
		StatePath:  *statePath,
		DBPath:     *dbPath,
		Logger:     logger,
	})
	ctx, cancel := context.WithTimeout(context.Background(), scanner.DefaultOfficialQuotaTimeout+15*time.Second)
	defer cancel()

	syncRes, err := ag.SyncOfficialOnce(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "同步失败: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("同步成功！已上报 %d 个配额桶（服务端更新 %d 个）。\n", len(syncRes.Records), syncRes.ServerUpdated)
	for _, r := range syncRes.Records {
		fmt.Printf("  - %-14s 剩余 %6.2f%%  重置时间: %s\n", r.BucketID, r.RemainingFraction*100.0, r.ResetTime)
	}
}

func runAutostart(args []string) {
	if len(args) == 0 {
		fmt.Println("用法: agy-scout autostart <install|uninstall|status> [--config <path>] [--db <path>]")
		os.Exit(1)
	}
	action := strings.ToLower(strings.TrimSpace(args[0]))
	fs := flag.NewFlagSet("autostart", flag.ExitOnError)
	cfgPath := fs.String("config", "", "指定配置文件路径")
	dbPath := fs.String("db", "", "指定本地数据库路径")
	_ = fs.Parse(args[1:])

	exe, err := os.Executable()
	if err != nil {
		log.Fatalf("获取可执行文件路径失败: %v", err)
	}
	exe, _ = filepath.Abs(exe)
	opts := autostart.Options{ExecutablePath: exe, ConfigPath: *cfgPath, DBPath: *dbPath}

	switch action {
	case "install":
		if err := autostart.Install(opts); err != nil {
			log.Fatalf("安装开机自启失败: %v", err)
		}
		fmt.Println("已成功安装开机自启。")
	case "uninstall":
		if err := autostart.Uninstall(); err != nil {
			log.Fatalf("卸载开机自启失败: %v", err)
		}
		fmt.Println("已卸载开机自启。")
	case "status":
		st := autostart.Query()
		fmt.Printf("平台: %s | 方式: %s | 已安装: %v | 详情: %s\n", st.Platform, st.Method, st.Installed, st.Detail)
	default:
		fmt.Fprintf(os.Stderr, "未知 autostart 动作: %s\n", action)
		os.Exit(1)
	}
}

func currentExeDir() string {
	exe, err := os.Executable()
	if err != nil || strings.TrimSpace(exe) == "" {
		return ""
	}
	if abs, err := filepath.Abs(exe); err == nil {
		return filepath.Dir(abs)
	}
	return filepath.Dir(exe)
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}
