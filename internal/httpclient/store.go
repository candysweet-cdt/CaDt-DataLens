// store.go：接口调试的命名收藏集与环境变量——JSON 文件存储，秘密值 DPAPI 密封。
//
// 照 internal/dbclient/config.go 的安全口径：
//   · 值类字段（头值 / 请求体文本 / urlencoded·formdata 字段值 / 环境变量值）落盘前
//     dpapi.Protect 密封（密文绑定当前用户与本机；换用户 / 换机器解不开 → Unprotect
//     失败给「无法解密，请重新保存」占位并保留原密文，**不覆盖**）；
//   · 非值字段（name / method / url / 分组 / 文件路径）明文，保持文件可人工检视；
//   · 写盘走 sessionlock（跨进程单写者，多窗口模式各自进程）+ atomfile（原子替换），
//     凭据文件 0600（非 Windows 的明文退路下同机其他用户不可读）。
//
// 前端 → 这里的载荷一律**明文**（值在内存态本就明文），密封只发生在落盘边界；
// List 回读时解密，前端全程拿明文（只在文件里是密文）。

package httpclient

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/atomfile"
	"datalens/internal/dpapi"
	"datalens/internal/sessionlock"
)

const (
	storeFileName   = "http-collections.json"
	storeLockFile   = "http-collections.lock"
	storeLockWait   = 2 * time.Second
	sealDescription = "datalens-httpclient"
)

// DecryptFailedPlaceholder：换用户 / 换机器后密文解不开时的占位值（照 dbclient 口径：
// 提示重新保存而不是覆盖——原密文保留在文件里，原用户还能解开）。
const DecryptFailedPlaceholder = "<无法解密，请重新保存>"

// ===== 存储数据类型与密封值 =====
// sealedValue：落盘形态的值。Sealed=true 表示 Value 是 dpapi 密文（Protect 返回的串）。
type sealedValue struct {
	Value  string `json:"value"`
	Sealed bool   `json:"sealed"`
}

type storedNameValue struct {
	Name  string      `json:"name"`
	Value sealedValue `json:"value"`
}

type storedPart struct {
	Name     string      `json:"name"`
	Value    sealedValue `json:"value"`
	FilePath string      `json:"filePath,omitempty"`
}

// storedBody：请求体落盘形态。raw 的整段文本密封（载荷常含凭据，且解密对 UI 透明）；
// urlencoded / formdata 逐字段密封值；binary 只存明文路径（发请求时 Go 现读）。
type storedBody struct {
	Kind     string       `json:"kind"`
	Text     *sealedValue `json:"text,omitempty"`
	Parts    []storedPart `json:"parts,omitempty"`
	FilePath string       `json:"filePath,omitempty"`
}

type collectionRecord struct {
	ID              string            `json:"id"`
	Name            string            `json:"name"`
	Group           string            `json:"group,omitempty"`
	Method          string            `json:"method"`
	URL             string            `json:"url"`
	Headers         []storedNameValue `json:"headers,omitempty"`
	Body            *storedBody       `json:"body,omitempty"`
	TimeoutMs       int               `json:"timeoutMs,omitempty"`
	FollowRedirects *bool             `json:"followRedirects,omitempty"`
	VerifyTLS       *bool             `json:"verifyTls,omitempty"`
	TS              int64             `json:"ts"`
}

type envVarRecord struct {
	Key   string      `json:"key"`
	Value sealedValue `json:"value"`
}

type environmentRecord struct {
	ID   string         `json:"id"`
	Name string         `json:"name"`
	Vars []envVarRecord `json:"vars"`
}

type storeData struct {
	Version      int                 `json:"v"`
	Collections  []collectionRecord  `json:"collections"`
	Environments []environmentRecord `json:"environments"`
}

// ── 密封 / 解封 ─────────────────────────────────────────────────────────

func sealValue(plain string) (sealedValue, error) {
	if plain == "" {
		return sealedValue{}, nil
	}
	// 关键分支（照 dbclient/config.go:301）：非 Windows 没有 DPAPI，dpapi_other 的
	// Protect 是明文直通、Unprotect 恒失败——若照 Windows 一律标 Sealed=true，
	// 非 Windows 构建「保存即自毁」（回读全变占位符）且文件里躺明文打着密封标记。
	if !dpapi.Supported() {
		return sealedValue{Value: plain, Sealed: false}, nil
	}
	sealed, err := dpapi.Protect(plain, sealDescription)
	if err != nil {
		return sealedValue{}, fmt.Errorf("DPAPI 加密失败: %w", err)
	}
	return sealedValue{Value: sealed, Sealed: true}, nil
}

func unsealValue(v sealedValue) string {
	if !v.Sealed {
		return v.Value
	}
	plain, err := dpapi.Unprotect(v.Value)
	if err != nil {
		return DecryptFailedPlaceholder
	}
	return plain
}

// ── 载荷（前端明文形状）→ 记录（落盘形状）───────────────────────────────

// savePayload：SaveHttpCollection 的入参。Kind 取 collection / environment，Item 为对应明文形状。
type savePayload struct {
	Kind string          `json:"kind"`
	Item json.RawMessage `json:"item"`
}

// plainCollection：前端上送的明文收藏（形状与 http-request.js normalizeRequestConfig 的 config 对齐）。
type plainCollection struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Group   string `json:"group"`
	Method  string `json:"method"`
	URL     string `json:"url"`
	Headers []struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	} `json:"headers"`
	Body struct {
		Kind  string `json:"kind"`
		Text  string `json:"text"`
		Parts []struct {
			Name     string `json:"name"`
			Value    string `json:"value"`
			FilePath string `json:"filePath"`
		} `json:"parts"`
		FilePath string `json:"filePath"`
	} `json:"body"`
	TimeoutMs       int   `json:"timeoutMs"`
	FollowRedirects bool  `json:"followRedirects"`
	VerifyTLS       bool  `json:"verifyTls"`
	TS              int64 `json:"ts"`
}

type plainEnvironment struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Vars []struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	} `json:"vars"`
}

// ===== 明文结构与密封/解密转换 =====
func sealBody(in *struct {
	Kind  string `json:"kind"`
	Text  string `json:"text"`
	Parts []struct {
		Name     string `json:"name"`
		Value    string `json:"value"`
		FilePath string `json:"filePath"`
	} `json:"parts"`
	FilePath string `json:"filePath"`
}) (*storedBody, error) {
	out := &storedBody{Kind: in.Kind}
	if in.Kind == "raw" {
		sealed, err := sealValue(in.Text)
		if err != nil {
			return nil, err
		}
		if sealed.Value != "" || sealed.Sealed {
			out.Text = &sealed
		}
		return out, nil
	}
	for _, p := range in.Parts {
		// 空名 part 与发送侧 writeMultipart 同口径丢弃——保存再加载不悄悄丢字段
		if strings.TrimSpace(p.Name) == "" {
			continue
		}
		sealed, err := sealValue(p.Value)
		if err != nil {
			return nil, err
		}
		out.Parts = append(out.Parts, storedPart{Name: p.Name, Value: sealed, FilePath: p.FilePath})
	}
	if in.Kind == "binary" {
		out.FilePath = in.FilePath
	}
	return out, nil
}

func sealCollection(in *plainCollection, now int64) (*collectionRecord, error) {
	if strings.TrimSpace(in.Name) == "" {
		return nil, errors.New("收藏名称不能为空")
	}
	if strings.TrimSpace(in.URL) == "" {
		return nil, errors.New("收藏 URL 不能为空")
	}
	rec := &collectionRecord{
		ID:        in.ID,
		Name:      strings.TrimSpace(in.Name),
		Group:     strings.TrimSpace(in.Group),
		Method:    in.Method,
		URL:       strings.TrimSpace(in.URL),
		TimeoutMs: in.TimeoutMs,
		TS:        in.TS,
	}
	if rec.TS == 0 {
		rec.TS = now
	}
	if rec.ID == "" {
		// UnixNano 而非 UnixMilli：同毫秒两次新建会生成同 id，第二次静默 upsert 覆盖第一条
		rec.ID = fmt.Sprintf("col-%d", time.Now().UnixNano())
	}
	for _, h := range in.Headers {
		sealed, err := sealValue(h.Value)
		if err != nil {
			return nil, err
		}
		rec.Headers = append(rec.Headers, storedNameValue{Name: h.Name, Value: sealed})
	}
	body, err := sealBody(&in.Body)
	if err != nil {
		return nil, err
	}
	if body.Kind != "" && (body.Text != nil || len(body.Parts) > 0 || body.FilePath != "") {
		rec.Body = body
	}
	rec.FollowRedirects = &in.FollowRedirects
	rec.VerifyTLS = &in.VerifyTLS
	return rec, nil
}

func sealEnvironment(in *plainEnvironment, now int64) (*environmentRecord, error) {
	if strings.TrimSpace(in.Name) == "" {
		return nil, errors.New("环境名称不能为空")
	}
	rec := &environmentRecord{ID: in.ID, Name: strings.TrimSpace(in.Name)}
	if rec.ID == "" {
		rec.ID = fmt.Sprintf("env-%d", time.Now().UnixNano())
	}
	for _, v := range in.Vars {
		key := strings.TrimSpace(v.Key)
		if key == "" {
			continue
		}
		sealed, err := sealValue(v.Value)
		if err != nil {
			return nil, err
		}
		rec.Vars = append(rec.Vars, envVarRecord{Key: key, Value: sealed})
	}
	return rec, nil
}

// ── 记录 → 明文（回读给前端）────────────────────────────────────────────

type decryptedHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type decryptedCollection struct {
	ID              string            `json:"id"`
	Name            string            `json:"name"`
	Group           string            `json:"group,omitempty"`
	Method          string            `json:"method"`
	URL             string            `json:"url"`
	Headers         []decryptedHeader `json:"headers"`
	Body            map[string]any    `json:"body,omitempty"`
	TimeoutMs       int               `json:"timeoutMs,omitempty"`
	FollowRedirects *bool             `json:"followRedirects,omitempty"`
	VerifyTLS       *bool             `json:"verifyTls,omitempty"`
	TS              int64             `json:"ts"`
}

func decryptCollection(rec *collectionRecord) *decryptedCollection {
	out := &decryptedCollection{
		ID: rec.ID, Name: rec.Name, Group: rec.Group, Method: rec.Method, URL: rec.URL,
		TimeoutMs: rec.TimeoutMs, FollowRedirects: rec.FollowRedirects, VerifyTLS: rec.VerifyTLS, TS: rec.TS,
	}
	for _, h := range rec.Headers {
		out.Headers = append(out.Headers, decryptedHeader{Name: h.Name, Value: unsealValue(h.Value)})
	}
	if rec.Body != nil {
		body := map[string]any{"kind": rec.Body.Kind}
		if rec.Body.Text != nil {
			body["text"] = unsealValue(*rec.Body.Text)
		}
		if len(rec.Body.Parts) > 0 {
			parts := make([]map[string]any, 0, len(rec.Body.Parts))
			for _, p := range rec.Body.Parts {
				item := map[string]any{"name": p.Name, "value": unsealValue(p.Value)}
				if p.FilePath != "" {
					item["filePath"] = p.FilePath
				}
				parts = append(parts, item)
			}
			body["parts"] = parts
		}
		if rec.Body.FilePath != "" {
			body["filePath"] = rec.Body.FilePath
		}
		out.Body = body
	}
	return out
}

// plainKeyValue：环境变量回读形状（key/value——与前端 env vars 形状一致）。
type plainKeyValue struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type decryptedEnvironment struct {
	ID   string          `json:"id"`
	Name string          `json:"name"`
	Vars []plainKeyValue `json:"vars"`
}

func decryptEnvironment(rec *environmentRecord) *decryptedEnvironment {
	out := &decryptedEnvironment{ID: rec.ID, Name: rec.Name}
	for _, v := range rec.Vars {
		out.Vars = append(out.Vars, plainKeyValue{Key: v.Key, Value: unsealValue(v.Value)})
	}
	return out
}

// ── 文件读写（调用方需已持锁）───────────────────────────────────────────

// ===== 存储读写与加锁 =====
func (s *Service) storePath() (string, error) {
	if s.deps.AppDataDir == nil {
		return "", errors.New("应用数据目录不可用")
	}
	root := s.deps.AppDataDir()
	if root == "" {
		return "", errors.New("应用数据目录不可用")
	}
	return filepath.Join(root, storeFileName), nil
}

func readStore(path string) (*storeData, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return &storeData{Version: 1}, nil
		}
		return nil, err
	}
	var out storeData
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("收藏集文件损坏：%w", err)
	}
	if out.Collections == nil {
		out.Collections = []collectionRecord{}
	}
	if out.Environments == nil {
		out.Environments = []environmentRecord{}
	}
	return &out, nil
}

func writeStore(path string, data *storeData) error {
	if data.Collections == nil {
		data.Collections = []collectionRecord{}
	}
	if data.Environments == nil {
		data.Environments = []environmentRecord{}
	}
	raw, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	// 0600：值字段密封后仍不应让同机其他用户窥探结构（非 Windows 明文退路同理）
	return atomfile.WriteFileAtomicMode(path, append(raw, '\n'), 0o600)
}

// withStoreLock 在文件锁内做读改写。fn 返回非 nil error 时整体放弃（不写盘）。
func (s *Service) withStoreLock(fn func(data *storeData) error) error {
	path, err := s.storePath()
	if err != nil {
		return err
	}
	lock, err := sessionlock.LockFile(filepath.Join(filepath.Dir(path), storeLockFile), storeLockWait)
	if err != nil {
		return err
	}
	defer lock.Release()
	data, err := readStore(path)
	if err != nil {
		return err
	}
	if err := fn(data); err != nil {
		return err
	}
	return writeStore(path, data)
}

// ── 绑定方法（Service 只放前端要调的）───────────────────────────────────

// ===== 集合增删改绑定 API =====
// ListHttpCollections 回读收藏集与环境（值已解密；解不开的给占位，原密文保留在文件里）。
func (s *Service) ListHttpCollections() string {
	path, err := s.storePath()
	if err != nil {
		return marshalResponse(&response{Err: err.Error()})
	}
	lock, err := sessionlock.LockFile(filepath.Join(filepath.Dir(path), storeLockFile), storeLockWait)
	if err != nil {
		return marshalResponse(&response{Err: err.Error()})
	}
	defer lock.Release()
	data, err := readStore(path)
	if err != nil {
		return marshalResponse(&response{Err: err.Error()})
	}
	collections := make([]*decryptedCollection, 0, len(data.Collections))
	for i := range data.Collections {
		collections = append(collections, decryptCollection(&data.Collections[i]))
	}
	environments := make([]*decryptedEnvironment, 0, len(data.Environments))
	for i := range data.Environments {
		environments = append(environments, decryptEnvironment(&data.Environments[i]))
	}
	out, err := json.Marshal(map[string]any{
		"ok":           true,
		"collections":  collections,
		"environments": environments,
	})
	if err != nil {
		return marshalResponse(&response{Err: err.Error()})
	}
	return string(out)
}

// SaveHttpCollection 保存 / 更新一条收藏或环境。payload：{kind:'collection'|'environment', item:{...}}。
// item.id 为空即新建；命中已有 id 则原位覆盖。返回 {ok} 或 {ok:false, err}。
func (s *Service) SaveHttpCollection(payload string) string {
	var in savePayload
	if err := json.Unmarshal([]byte(payload), &in); err != nil {
		return marshalResponse(&response{Err: fmt.Sprintf("保存载荷解析失败: %v", err)})
	}
	now := time.Now().UnixMilli()
	err := s.withStoreLock(func(data *storeData) error {
		switch in.Kind {
		case "collection":
			var item plainCollection
			if err := json.Unmarshal(in.Item, &item); err != nil {
				return fmt.Errorf("收藏载荷无效: %w", err)
			}
			rec, err := sealCollection(&item, now)
			if err != nil {
				return err
			}
			for i := range data.Collections {
				if data.Collections[i].ID == rec.ID {
					data.Collections[i] = *rec
					return nil
				}
			}
			data.Collections = append(data.Collections, *rec)
			return nil
		case "environment":
			var item plainEnvironment
			if err := json.Unmarshal(in.Item, &item); err != nil {
				return fmt.Errorf("环境载荷无效: %w", err)
			}
			rec, err := sealEnvironment(&item, now)
			if err != nil {
				return err
			}
			for i := range data.Environments {
				if data.Environments[i].ID == rec.ID {
					data.Environments[i] = *rec
					return nil
				}
			}
			data.Environments = append(data.Environments, *rec)
			return nil
		default:
			return fmt.Errorf("未知的保存类型：%q", in.Kind)
		}
	})
	if err != nil {
		return marshalResponse(&response{Err: err.Error()})
	}
	return marshalResponse(&response{OK: true})
}

// DeleteHttpCollection 按 id 删除一条收藏或环境（id 前缀 col- / env- 共用一个命名空间）。
// 返回信封：锁超时 / 文件损坏 / 未找到都能区分（bool 会把「没有这条」和「存储坏了」混为一谈）。
func (s *Service) DeleteHttpCollection(id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return marshalResponse(&response{Err: "删除 id 为空"})
	}
	err := s.withStoreLock(func(data *storeData) error {
		found := false
		cols := data.Collections[:0]
		for _, c := range data.Collections {
			if c.ID == id {
				found = true
				continue
			}
			cols = append(cols, c)
		}
		data.Collections = cols
		envs := data.Environments[:0]
		for _, e := range data.Environments {
			if e.ID == id {
				found = true
				continue
			}
			envs = append(envs, e)
		}
		data.Environments = envs
		if !found {
			return errors.New("未找到要删除的条目")
		}
		return nil
	})
	if err != nil {
		return marshalResponse(&response{Err: err.Error()})
	}
	return marshalResponse(&response{OK: true})
}
