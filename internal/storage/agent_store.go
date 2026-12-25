package storage

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"github.com/allen0039/agy-scout/internal/scanner"
)

// FileOffset 保存单个本地 transcript.jsonl 的扫描偏移状态（仅存本机，不上传）。
type FileOffset struct {
	FilePath  string
	Offset    int64
	LastModel string
}

// LocalUsageRow 表示采集器本地缓存的一条模型调用记录。
type LocalUsageRow struct {
	ID              int64  `json:"id"`
	SessionHash     string `json:"session_hash"`
	StepIndex       int    `json:"step_index"`
	CreatedAt       string `json:"created_at"`
	Model           string `json:"model"`
	InputTokens     int64  `json:"input_tokens"`
	CacheReadTokens int64  `json:"cache_read_tokens"`
	OutputTokens    int64  `json:"output_tokens"`
	AccountEmail    string `json:"account_email"`
	Synced          bool   `json:"synced"`
	UploadSkipped   bool   `json:"upload_skipped"`
	AccountFiltered bool   `json:"account_filtered"`
}

// LocalSyncStats 汇总本机缓存记录的同步与账号过滤计数。
type LocalSyncStats struct {
	TotalUsage           int `json:"total_usage"`
	IncludedUsage        int `json:"included_usage"`
	SyncedUsage          int `json:"synced_usage"`
	PendingUsage         int `json:"pending_usage"`
	SkippedUsage         int `json:"skipped_usage"`
	AccountFilteredUsage int `json:"account_filtered_usage"`
}

// AgentStore 封装采集器本机 SQLite 缓存。
type AgentStore struct {
	db *sql.DB
}

// OpenAgentStore 打开或创建采集器本机 SQLite 缓存（数据库文件权限收紧至 0600）。
func OpenAgentStore(dbPath string) (*AgentStore, error) {
	isFile := dbPath != ":memory:" && !strings.HasPrefix(dbPath, "file:")
	if isFile {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
			return nil, fmt.Errorf("创建本机缓存目录失败: %w", err)
		}
	}
	dsn := dbPath
	if isFile {
		dsn = dbPath + "?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开本机缓存数据库失败: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	for _, p := range []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA busy_timeout=5000;",
	} {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, err
		}
	}

	s := &AgentStore{db: db}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if isFile {
		_ = os.Chmod(dbPath, 0o600)
	}
	return s, nil
}

// Close 关闭本机缓存数据库。
func (s *AgentStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

func (s *AgentStore) migrate() error {
	schema := `
CREATE TABLE IF NOT EXISTS scan_offsets (
	file_path TEXT PRIMARY KEY,
	offset INTEGER NOT NULL DEFAULT 0,
	last_model TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_usage_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_hash TEXT NOT NULL,
	step_index INTEGER NOT NULL,
	created_at TEXT NOT NULL,
	model TEXT NOT NULL,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	cache_read_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	account_email TEXT NOT NULL DEFAULT '',
	synced INTEGER NOT NULL DEFAULT 0,
	upload_skipped INTEGER NOT NULL DEFAULT 0,
	account_filtered INTEGER NOT NULL DEFAULT 0,
	UNIQUE(session_hash, step_index)
);
CREATE INDEX IF NOT EXISTS idx_local_usage_created_at ON local_usage_events(created_at);
CREATE INDEX IF NOT EXISTS idx_local_usage_sync ON local_usage_events(synced, upload_skipped);
`
	if _, err := s.db.Exec(schema); err != nil {
		return err
	}
	return nil
}

// GetFileOffset 读取指定文件的已扫描字节偏移量。
func (s *AgentStore) GetFileOffset(filePath string) (FileOffset, error) {
	var fo FileOffset
	fo.FilePath = filePath
	err := s.db.QueryRow(`SELECT offset, last_model FROM scan_offsets WHERE file_path=?`, filePath).Scan(&fo.Offset, &fo.LastModel)
	if errors.Is(err, sql.ErrNoRows) {
		return fo, nil
	}
	return fo, err
}

// SaveFileOffset 保存文件最新字节偏移量。
func (s *AgentStore) SaveFileOffset(filePath string, offset int64, lastModel string) error {
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.Exec(`
		INSERT INTO scan_offsets(file_path, offset, last_model, updated_at)
		VALUES(?, ?, ?, ?)
		ON CONFLICT(file_path) DO UPDATE SET
			offset=excluded.offset,
			last_model=excluded.last_model,
			updated_at=excluded.updated_at
	`, filePath, offset, lastModel, now)
	return err
}

// ResetAllScanOffsets 清空所有文件的扫描偏移。
func (s *AgentStore) ResetAllScanOffsets() error {
	_, err := s.db.Exec(`DELETE FROM scan_offsets`)
	return err
}

// SaveScannedRecords 将一次增量扫描产出的脱敏记录写入本机缓存。
func (s *AgentStore) SaveScannedRecords(usage []scanner.UsageRecord, uploadSkipped bool) (usageAdded int, err error) {
	return s.SaveScannedRecordsWithFilter(usage, uploadSkipped, nil, false, false)
}

// SaveScannedRecordsWithFilter 写入增量或全量重扫记录，同时落库本机 account_email 与实时账号过滤标记。
func (s *AgentStore) SaveScannedRecordsWithFilter(
	usage []scanner.UsageRecord,
	uploadSkipped bool,
	boundAccounts []string,
	strict bool,
	backfillAccount bool,
) (usageAdded int, err error) {
	if len(usage) == 0 {
		return 0, nil
	}
	skipInt := 0
	if uploadSkipped {
		skipInt = 1
	}

	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	q := `
		INSERT OR IGNORE INTO local_usage_events(
			session_hash, step_index, created_at, model,
			input_tokens, cache_read_tokens, output_tokens, account_email,
			synced, upload_skipped, account_filtered
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
	`
	if backfillAccount {
		q = `
			INSERT INTO local_usage_events(
				session_hash, step_index, created_at, model,
				input_tokens, cache_read_tokens, output_tokens, account_email,
				synced, upload_skipped, account_filtered
			) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
			ON CONFLICT(session_hash, step_index) DO UPDATE SET
				account_email = excluded.account_email,
				account_filtered = excluded.account_filtered
		`
	}
	stmt, prepErr := tx.Prepare(q)
	if prepErr != nil {
		err = prepErr
		return 0, err
	}
	for _, r := range usage {
		email := scanner.NormalizeEmail(r.AccountEmail)
		filteredInt := 0
		if !scanner.MatchesBoundAccounts(email, boundAccounts, strict) {
			filteredInt = 1
		}
		res, execErr := stmt.Exec(
			r.SessionHash, r.StepIndex, r.CreatedAt, r.Model,
			r.InputTokens, r.CacheReadTokens, r.OutputTokens, email,
			skipInt, filteredInt,
		)
		if execErr != nil {
			_ = stmt.Close()
			err = execErr
			return 0, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			usageAdded++
		}
	}
	_ = stmt.Close()

	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return usageAdded, nil
}

// ReevaluateAccountFilter 根据最新生效的绑定账号与严格模式重算本机缓存过滤标记。
func (s *AgentStore) ReevaluateAccountFilter(boundAccounts []string, strict bool) (matchedUsage, filteredUsage int, err error) {
	tx, err := s.db.Begin()
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, qErr := tx.Query(`SELECT id, account_email, account_filtered FROM local_usage_events`)
	if qErr != nil {
		err = qErr
		return 0, 0, err
	}
	type item struct {
		id      int64
		newFlag int
	}
	var updates []item
	for rows.Next() {
		var id int64
		var email string
		var curFlag int
		if scanErr := rows.Scan(&id, &email, &curFlag); scanErr != nil {
			_ = rows.Close()
			err = scanErr
			return 0, 0, err
		}
		wantFlag := 0
		if !scanner.MatchesBoundAccounts(email, boundAccounts, strict) {
			wantFlag = 1
			filteredUsage++
		} else {
			matchedUsage++
		}
		if wantFlag != curFlag {
			updates = append(updates, item{id: id, newFlag: wantFlag})
		}
	}
	if closeErr := rows.Close(); closeErr != nil {
		err = closeErr
		return 0, 0, err
	}
	if len(updates) > 0 {
		stmt, pErr := tx.Prepare(`UPDATE local_usage_events SET account_filtered=? WHERE id=?`)
		if pErr != nil {
			err = pErr
			return 0, 0, err
		}
		for _, u := range updates {
			if _, eErr := stmt.Exec(u.newFlag, u.id); eErr != nil {
				_ = stmt.Close()
				err = eErr
				return 0, 0, err
			}
		}
		_ = stmt.Close()
	}
	if err = tx.Commit(); err != nil {
		return 0, 0, err
	}
	return matchedUsage, filteredUsage, nil
}

// GetPendingUsage 获取待上报的调用记录批次。
func (s *AgentStore) GetPendingUsage(limit int) ([]LocalUsageRow, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.db.Query(`
		SELECT id, session_hash, step_index, created_at, model, input_tokens, cache_read_tokens, output_tokens, account_email
		FROM local_usage_events
		WHERE synced = 0 AND upload_skipped = 0 AND account_filtered = 0
		ORDER BY id ASC LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	list := make([]LocalUsageRow, 0)
	for rows.Next() {
		var r LocalUsageRow
		if err := rows.Scan(&r.ID, &r.SessionHash, &r.StepIndex, &r.CreatedAt, &r.Model, &r.InputTokens, &r.CacheReadTokens, &r.OutputTokens, &r.AccountEmail); err != nil {
			return nil, err
		}
		list = append(list, r)
	}
	return list, rows.Err()
}

// MarkUsageAccountFiltered 将指定调用记录标记为账号过滤跳过。
func (s *AgentStore) MarkUsageAccountFiltered(ids []int64) error {
	return markTableColumnFlag(s.db, "local_usage_events", "account_filtered", 1, ids)
}

// MarkUsageSynced 将一批调用记录标记为已同步。
func (s *AgentStore) MarkUsageSynced(ids []int64) error {
	return markTableColumnFlag(s.db, "local_usage_events", "synced", 1, ids)
}

func markTableColumnFlag(db *sql.DB, table, column string, val int, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	placeholders := make([]string, len(ids))
	args := make([]any, 0, len(ids)+1)
	args = append(args, val)
	for i, id := range ids {
		placeholders[i] = "?"
		args = append(args, id)
	}
	q := fmt.Sprintf("UPDATE %s SET %s = ? WHERE id IN (%s)", table, column, strings.Join(placeholders, ","))
	_, err := db.Exec(q, args...)
	return err
}

// GetSyncStats 统计本机缓存同步与账号过滤状态。
func (s *AgentStore) GetSyncStats() (LocalSyncStats, error) {
	var st LocalSyncStats
	if err := s.db.QueryRow(`
		SELECT
			COUNT(1),
			COALESCE(SUM(CASE WHEN upload_skipped = 0 AND account_filtered = 0 THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN synced = 1 THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN synced = 0 AND upload_skipped = 0 AND account_filtered = 0 THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN upload_skipped = 1 THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN account_filtered = 1 THEN 1 ELSE 0 END), 0)
		FROM local_usage_events
	`).Scan(&st.TotalUsage, &st.IncludedUsage, &st.SyncedUsage, &st.PendingUsage, &st.SkippedUsage, &st.AccountFilteredUsage); err != nil {
		return st, err
	}
	return st, nil
}
