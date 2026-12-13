// Package presetcatalog：桥预设目录（catalog.json）的远端拉取、校验与 appdata 缓存读写。
// 与 internal/aicatalog 同构：Go 侧只搬原始文本并挡掉明显垃圾，合并规则在 mcpbridge
// （MergeCatalogs）— 两份数据都用同一个目录模型，避免两边各写一套解析。
package presetcatalog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
)

// 预设目录：内置快照在 internal/mcpbridge/presets/catalog.json，远端由
// cadt-datalens-data/preset-catalog 仓库的 catalog.json 提供（设置页可覆盖地址）。
const catalogFileMax = 2 << 20

// 独立 client：不走 AI 请求的代理配置，但保留环境变量代理。
var catalogHTTPClient = &http.Client{Timeout: 20 * time.Second}

// Blob 前后端之间搬的原始文本：Text 为 catalog.json 原文，FetchedAt 为落盘时间（Unix 秒）。
type Blob struct {
	Text      string `json:"text"`
	FetchedAt int64  `json:"fetchedAt"`
}

// Deps 宿主注入的引擎依赖。
type Deps struct {
	// AppDataDir 应用数据根目录（根壳的 appDataRoot）。
	AppDataDir func() string
	// Version 应用版本，用于 User-Agent。
	Version string
}

// PathAt 返回指定应用数据根下的预设目录缓存路径。
func PathAt(root string) string {
	if root == "" {
		return ""
	}
	return filepath.Join(root, "preset-catalog.json")
}

func (s *Service) path() string {
	if s.deps.AppDataDir == nil {
		return ""
	}
	return PathAt(s.deps.AppDataDir())
}

// ReadAt 读指定路径的缓存（toolsettings 合并时用；路径入参便于测试用 t.TempDir()）。
func ReadAt(path string) (string, int64, error) {
	if path == "" {
		return "", 0, appdata.ErrNoRoot
	}
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", 0, nil
		}
		return "", 0, err
	}
	if info.Size() > catalogFileMax {
		return "", 0, errors.New("预设目录缓存超过上限")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", 0, err
	}
	return string(raw), info.ModTime().Unix(), nil
}

func writeFile(path, text string) (*Blob, error) {
	if path == "" {
		return nil, appdata.ErrNoRoot
	}
	if err := atomfile.WriteFileAtomicMode(path, []byte(text), 0o600); err != nil {
		return nil, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	return &Blob{Text: text, FetchedAt: info.ModTime().Unix()}, nil
}

// fetch 只接受 http/https（挡掉 file:// 把本地文件读成「目录」的玩法）。
func fetch(ctx context.Context, rawURL, version string) (string, error) {
	addr := strings.TrimSpace(rawURL)
	if addr == "" {
		return "", errors.New("同步地址为空")
	}
	parsed, err := url.Parse(addr)
	if err != nil {
		return "", fmt.Errorf("同步地址不合法：%v", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", errors.New("同步地址必须是 http 或 https")
	}
	if parsed.Host == "" {
		return "", errors.New("同步地址缺少主机名")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, addr, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "CaDt-DataLens/"+version)
	res, err := catalogHTTPClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("拉取失败：%v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("拉取失败：HTTP %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, catalogFileMax+1))
	if err != nil {
		return "", fmt.Errorf("读取响应失败：%v", err)
	}
	if len(body) > catalogFileMax {
		return "", fmt.Errorf("预设目录超过 %d KB", catalogFileMax/1024)
	}
	text := string(body)
	if err := validate(text); err != nil {
		return "", err
	}
	return text, nil
}

// validate 只挡「HTML 错误页 / 空表」这一级：必须是 JSON 对象、presets 非空数组、
// 至少一条带 id 且带 baseUrl。条目级深校验由 mcpbridge.ParseCatalog 在合并时做
// （那边能复用桥配置校验器，不在这里重复一份规则）。
func validate(text string) error {
	var probe struct {
		Version string            `json:"version"`
		Presets []json.RawMessage `json:"presets"`
	}
	if err := json.Unmarshal([]byte(text), &probe); err != nil {
		return errors.New("不是合法的 JSON（检查地址是否指向 raw 文件）")
	}
	if len(probe.Presets) == 0 {
		return errors.New("预设目录缺少 presets 数组")
	}
	var entry struct {
		ID      string `json:"id"`
		BaseURL string `json:"baseUrl"`
	}
	for _, item := range probe.Presets {
		entry.ID, entry.BaseURL = "", ""
		if err := json.Unmarshal(item, &entry); err == nil {
			if strings.TrimSpace(entry.ID) != "" && strings.TrimSpace(entry.BaseURL) != "" {
				return nil
			}
		}
	}
	return errors.New("预设目录里没有带 id 与 baseUrl 的条目")
}

// cached 读缓存；没有缓存返回空 blob（不是错误——内置目录兜底）。
func (s *Service) cached() (*Blob, error) {
	path := s.path()
	if path == "" {
		return &Blob{}, nil
	}
	text, fetchedAt, err := ReadAt(path)
	if err != nil {
		return nil, err
	}
	return &Blob{Text: text, FetchedAt: fetchedAt}, nil
}

// syncFrom 拉取远端目录：校验通过才落盘，失败时旧缓存原样保留。
func (s *Service) syncFrom(ctx context.Context, rawURL string) (*Blob, error) {
	text, err := fetch(ctx, rawURL, s.deps.Version)
	if err != nil {
		return nil, err
	}
	return writeFile(s.path(), text)
}

// reset 删除缓存（回到内置目录）。非导出：只经 service.go 的 ToolsPresetCatalogReset 暴露，
// 避免通用名 Reset 匿名嵌入提升成 *App 绑定（同 Start / EnsureDir 事故口径）。
func (s *Service) reset() error {
	path := s.path()
	if path == "" {
		return appdata.ErrNoRoot
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
