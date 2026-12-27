package aicatalog

// v2.go：模型目录 v2 的票据同步与独立缓存（docs/unfinished-plans/model-catalog-v2.md §5）。
//
// 分工：前端（model-catalog.ts 的 store）负责完整校验与版本/字节口径比较；Go 侧只做
// 「暂存候选原文 → 凭一次性票据提交 → 持锁与同源磁盘槽比较 → 原子落盘」：
//   - 票据：随机 16 字节 hex，一次性消费，60 秒过期，Service 实例最多保留 4 份；
//   - 缓存：固定文件 model-catalog.v2.json 单槽 {sourceKey, revision, fetchedAt, text}，
//     只读取来源匹配的槽；磁盘与日志都不写原 URL（sourceKey = 去首尾空白完整 URL 的 SHA-256）；
//   - 提交：同一来源时旧 revision 拒绝、同 revision 不同原文拒绝、同 revision 同内容只刷新时间；
//     来源切换后替换单槽；损坏槽不作为版本下限；已提交更新请求后拒绝更早的 fetch 覆盖单槽。
//   - v1 缓存（model-catalog.json）与 v2 缓存互不覆盖。

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
)

const (
	modelCatalogV2FileName    = "model-catalog.v2.json"
	modelCatalogV2TicketTTL   = 60 * time.Second
	modelCatalogV2TicketMax   = 4
	modelCatalogV2RevisionMax = int64(9007199254740991)
	// 封装文件读取上限：解包后的原文 ≤ modelCatalogFileMax（2 MiB）；
	// JSON 转义最坏每字节 6 字符（\u00XX），另加信封字段开销。
	modelCatalogV2EnvelopeMax = modelCatalogFileMax*6 + 8192
)

// BlobV2 是 v2 缓存槽回给前端的形态（已按来源键匹配并解开封装）。
type BlobV2 struct {
	Text      string `json:"text"`
	FetchedAt int64  `json:"fetchedAt"`
	Revision  int64  `json:"revision"`
}

// TicketV2 是一次 v2 拉取得到的候选：原文尚未落盘，只有凭票据提交才会写缓存。
type TicketV2 struct {
	Ticket    string `json:"ticket"`
	Text      string `json:"text"`
	SourceKey string `json:"sourceKey"`
	Revision  int64  `json:"revision"`
}

// storedV2 是单槽缓存文件的磁盘封装（不得含原 URL）。
type storedV2 struct {
	SourceKey string `json:"sourceKey"`
	Revision  int64  `json:"revision"`
	FetchedAt int64  `json:"fetchedAt"`
	Text      string `json:"text"`
}

// pendingV2 是服务实例内存里等待提交的候选票据。
type pendingV2 struct {
	ticket    string
	sourceKey string
	revision  int64
	text      string
	seq       uint64
	expiresAt time.Time
}

func (s *Service) now() time.Time {
	if s.deps.Now != nil {
		return s.deps.Now()
	}
	return time.Now()
}

func (s *Service) pathV2() string {
	if s.deps.AppDataDir == nil {
		return ""
	}
	return PathV2At(s.deps.AppDataDir())
}

// catalogSourceKey 是来源标识：只存哈希，磁盘与日志都不出现原 URL（含查询串）。
func catalogSourceKey(rawURL string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(rawURL)))
	return hex.EncodeToString(sum[:])
}

func validSourceKey(key string) bool {
	if len(key) != 64 {
		return false
	}
	_, err := hex.DecodeString(key)
	return err == nil && strings.ToLower(key) == key
}

// parseSafePositiveInt 只接受 JSON 整数原文（拒绝小数、指数与字符串形态）。
func parseSafePositiveInt(raw json.RawMessage, min, max int64) (int64, bool) {
	text := strings.TrimSpace(string(raw))
	if text == "" || strings.ContainsAny(text, ".eE+\"") {
		return 0, false
	}
	value, err := strconv.ParseInt(text, 10, 64)
	if err != nil || value < min || value > max {
		return 0, false
	}
	return value, true
}

// validateV2Basic 是 Go 侧的「基本结构与 revision」检查（不复制能力语义）：
// schemaVersion 必须为 2、revision 为正安全整数、profiles 为对象、models 为非空数组且每条带非空 id。
func validateV2Basic(text string) (int64, error) {
	var root map[string]json.RawMessage
	if err := json.Unmarshal([]byte(text), &root); err != nil {
		return 0, errors.New("不是合法的 JSON（检查地址是否指向 raw 文件）")
	}
	rawSchema, ok := root["schemaVersion"]
	if !ok {
		return 0, errors.New("目录缺少 schemaVersion（不是 v2 模型目录）")
	}
	schema, ok := parseSafePositiveInt(rawSchema, 0, 1<<20)
	if !ok || schema != 2 {
		return 0, fmt.Errorf("不支持的目录 schemaVersion：%s", strings.TrimSpace(string(rawSchema)))
	}
	rawRevision, ok := root["revision"]
	if !ok {
		return 0, errors.New("目录缺少 revision")
	}
	revision, ok := parseSafePositiveInt(rawRevision, 1, modelCatalogV2RevisionMax)
	if !ok {
		return 0, errors.New("revision 必须是 1..9007199254740991 的整数")
	}
	var profiles map[string]json.RawMessage
	if rawProfiles, ok := root["profiles"]; !ok || json.Unmarshal(rawProfiles, &profiles) != nil || profiles == nil {
		return 0, errors.New("目录缺少合法的 profiles 对象")
	}
	rawModels, ok := root["models"]
	if !ok {
		return 0, errors.New("目录缺少 models 数组")
	}
	var models []json.RawMessage
	if err := json.Unmarshal(rawModels, &models); err != nil || len(models) == 0 {
		return 0, errors.New("目录缺少非空的 models 数组")
	}
	for index, item := range models {
		var entry struct {
			ID json.RawMessage `json:"id"`
		}
		var fields map[string]json.RawMessage
		if json.Unmarshal(item, &fields) != nil {
			return 0, fmt.Errorf("models[%d] 不是对象", index)
		}
		if json.Unmarshal(item, &entry) != nil {
			return 0, fmt.Errorf("models[%d] 不是合法条目", index)
		}
		var id string
		if rawID, ok := fields["id"]; !ok || json.Unmarshal(rawID, &id) != nil || strings.TrimSpace(id) == "" {
			return 0, fmt.Errorf("models[%d] 缺少非空 id", index)
		}
	}
	return revision, nil
}

// readStoredV2 读单槽封装。文件不存在或内容损坏一律按「无缓存」处理（ok=false，不挡提交）；
// 只有真实 I/O 失败才返回 error。解包后的原文超过 2 MiB 同样按损坏处理。
func readStoredV2(path string) (*storedV2, bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	if info.IsDir() || info.Size() > modelCatalogV2EnvelopeMax {
		return nil, false, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, false, err
	}
	var stored storedV2
	if err := json.Unmarshal(raw, &stored); err != nil {
		return nil, false, nil
	}
	if !validSourceKey(stored.SourceKey) || stored.Revision < 1 || stored.Revision > modelCatalogV2RevisionMax ||
		stored.FetchedAt <= 0 || stored.Text == "" || len(stored.Text) > modelCatalogFileMax {
		return nil, false, nil
	}
	return &stored, true, nil
}

func writeStoredV2(path string, stored storedV2) error {
	if path == "" {
		return appdata.ErrNoRoot
	}
	raw, err := json.Marshal(stored)
	if err != nil {
		return err
	}
	return atomfile.WriteFileAtomicMode(path, raw, 0o600)
}

// AIModelCatalogCachedV2 读 v2 缓存：只返回来源键与 url 匹配的槽，否则空对象（前端退回内置）。
func (s *Service) AIModelCatalogCachedV2(rawURL string) (*BlobV2, error) {
	path := s.pathV2()
	if path == "" {
		return nil, appdata.ErrNoRoot
	}
	stored, ok, err := readStoredV2(path)
	if err != nil {
		return nil, err
	}
	if !ok || stored.SourceKey != catalogSourceKey(rawURL) {
		return &BlobV2{}, nil
	}
	return &BlobV2{Text: stored.Text, FetchedAt: stored.FetchedAt, Revision: stored.Revision}, nil
}

func (s *Service) beginFetch() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextFetchSeq++
	return s.nextFetchSeq
}

func (s *Service) pruneTicketsLocked(now time.Time) {
	kept := s.tickets[:0]
	for _, item := range s.tickets {
		if now.Before(item.expiresAt) {
			kept = append(kept, item)
		}
	}
	s.tickets = kept
}

func newTicketID() (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf[:]), nil
}

// AIModelCatalogFetchV2 拉取 v2 候选并暂存为一次性票据；只取原文、做基本结构与 revision 检查。
func (s *Service) AIModelCatalogFetchV2(rawURL string) (*TicketV2, error) {
	addr := strings.TrimSpace(rawURL)
	seq := s.beginFetch()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	text, err := fetchRaw(ctx, addr, s.deps.Version)
	if err != nil {
		return nil, err
	}
	revision, err := validateV2Basic(text)
	if err != nil {
		return nil, err
	}
	ticket, err := newTicketID()
	if err != nil {
		return nil, fmt.Errorf("生成票据失败：%v", err)
	}
	key := catalogSourceKey(addr)
	now := s.now()
	pending := pendingV2{
		ticket: ticket, sourceKey: key, revision: revision, text: text,
		seq: seq, expiresAt: now.Add(modelCatalogV2TicketTTL),
	}
	s.mu.Lock()
	s.pruneTicketsLocked(now)
	for len(s.tickets) >= modelCatalogV2TicketMax {
		// 淘汰最早发起的票据（seq 最小）；同实例最多保留 4 份候选原文。
		oldest := 0
		for i := range s.tickets {
			if s.tickets[i].seq < s.tickets[oldest].seq {
				oldest = i
			}
		}
		s.tickets = append(s.tickets[:oldest], s.tickets[oldest+1:]...)
	}
	s.tickets = append(s.tickets, pending)
	s.mu.Unlock()
	return &TicketV2{Ticket: ticket, Text: text, SourceKey: key, Revision: revision}, nil
}

// AIModelCatalogCommitV2 凭票据提交候选：一次性消费票据，持锁重读同源磁盘槽比较后原子写。
func (s *Service) AIModelCatalogCommitV2(ticket string) (*BlobV2, error) {
	path := s.pathV2()
	if path == "" {
		return nil, appdata.ErrNoRoot
	}
	id := strings.TrimSpace(ticket)
	if id == "" {
		return nil, errors.New("票据为空")
	}
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneTicketsLocked(now)
	index := -1
	for i := range s.tickets {
		if s.tickets[i].ticket == id {
			index = i
			break
		}
	}
	if index < 0 {
		return nil, errors.New("票据无效、已过期或已使用")
	}
	pending := s.tickets[index]
	s.tickets = append(s.tickets[:index], s.tickets[index+1:]...)
	if pending.seq < s.lastCommittedSeq {
		return nil, errors.New("已有更新的同步已提交，拒绝旧请求覆盖缓存")
	}
	current, ok, err := readStoredV2(path)
	if err != nil {
		return nil, err
	}
	fetchedAt := now.Unix()
	if ok && current.SourceKey == pending.sourceKey {
		if pending.revision < current.Revision {
			return nil, fmt.Errorf("候选目录版本过旧（revision %d < 缓存 %d）", pending.revision, current.Revision)
		}
		if pending.revision == current.Revision {
			if pending.text != current.Text {
				return nil, fmt.Errorf("相同 revision（%d）的目录原文与缓存不一致", pending.revision)
			}
			// 同版同内容：只刷新获取时间。
			next := storedV2{SourceKey: current.SourceKey, Revision: current.Revision, FetchedAt: fetchedAt, Text: current.Text}
			if err := writeStoredV2(path, next); err != nil {
				return nil, err
			}
			s.lastCommittedSeq = pending.seq
			return &BlobV2{Text: current.Text, FetchedAt: fetchedAt, Revision: current.Revision}, nil
		}
	}
	next := storedV2{SourceKey: pending.sourceKey, Revision: pending.revision, FetchedAt: fetchedAt, Text: pending.text}
	if err := writeStoredV2(path, next); err != nil {
		return nil, err
	}
	s.lastCommittedSeq = pending.seq
	return &BlobV2{Text: pending.text, FetchedAt: fetchedAt, Revision: pending.revision}, nil
}
