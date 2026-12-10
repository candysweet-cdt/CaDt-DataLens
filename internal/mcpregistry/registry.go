// Package mcpregistry：官方 MCP Registry 的只读浏览客户端（P4）。
//
// 用途只有一个：按名字搜索 → 把 registry 条目翻成「填好的来源候选」交给用户确认。
// 明确不做的事（与计划一致）：
//   - 不自动信任任何条目：结果只是「建议」，用户必须自己点「使用」才写入配置；
//   - 不自动启用工具：写入的来源 enabledTools 恒为空（= 一个工具都不给）；
//   - 不缓存不落库：每次搜索现取，失败就报错（registry 不保证可用性）。
//
// 官方 API（https://registry.modelcontextprotocol.io，无需鉴权，预览版）：
//
//	GET /v0.1/servers?search=<q>&limit=<n>
//	→ { servers: [{ name, description, status, version, packages: [...], remotes: [...] }], metadata: {...} }
//
// 包类型 → 运行方式的映射：
//
//	npm  → npx -y <identifier>        （stdio）
//	pypi → uvx <identifier>           （stdio）
//	oci  → docker run -i --rm <image> （stdio，保守：很多镜像需要额外参数，仍给用户确认）
//	remotes 里的 streamable-http → 直接给出 URL（http）；sse 标注为「需手动确认」
package mcpregistry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// DefaultBaseURL 官方 Registry 基址（可在设置里覆盖，以支持企业内部 registry）。
const DefaultBaseURL = "https://registry.modelcontextprotocol.io"

// Deps 注入：HTTP 客户端与日志。空即降级（默认 10s 超时客户端、静默日志）。
type Deps struct {
	HTTPClient *http.Client
	BaseURL    string
	Logf       func(level, format string, args ...any)
}

func (d Deps) client() *http.Client {
	if d.HTTPClient != nil {
		return d.HTTPClient
	}
	return &http.Client{Timeout: 10 * time.Second}
}

func (d Deps) baseURL() string {
	if strings.TrimSpace(d.BaseURL) != "" {
		return strings.TrimRight(strings.TrimSpace(d.BaseURL), "/")
	}
	return DefaultBaseURL
}

// Candidate 一条「填好的来源候选」。字段与前端来源编辑器对齐：transport=stdio 用 command/args，
// transport=http 用 url。用户确认后前端把它填进编辑器，不直接写盘。
type Candidate struct {
	Name        string   `json:"name"`        // registry 里的完整名（命名空间/服务器名）
	Title       string   `json:"title"`       // 短名（取 name 的末段）
	Description string   `json:"description"`
	Version     string   `json:"version"`
	Status      string   `json:"status"`
	Transport   string   `json:"transport"`   // stdio | http
	Command     string   `json:"command,omitempty"`
	Args        []string `json:"args,omitempty"`
	URL         string   `json:"url,omitempty"`
	RegistryType string  `json:"registryType,omitempty"` // npm / pypi / oci / remote
	// Note 是给用户看的补充提示（如「需环境变量」「sse 传输请手动核对」）。
	Note string `json:"note,omitempty"`
}

// 官方 schema 的子集（只解析我们需要的字段，容忍多余字段）。
type registryServer struct {
	Name        string             `json:"name"`
	Description string             `json:"description"`
	Status      string             `json:"status"`
	Version     string             `json:"version"`
	Packages    []registryPackage  `json:"packages"`
	Remotes     []registryRemote   `json:"remotes"`
}

type registryPackage struct {
	RegistryType string `json:"registryType"`
	Identifier   string `json:"identifier"`
	Version      string `json:"version"`
	// Transport 在部分 schema 里存在（package 级传输），缺省按 stdio。
	Transport string `json:"transport"`
}

type registryRemote struct {
	Type string `json:"type"` // streamable-http | sse
	URL  string `json:"url"`
}

// Search 按关键词搜索（空 q = 列前 limit 条）。只返回 status=active 的条目。
func Search(ctx context.Context, query string, limit int, deps Deps) ([]Candidate, error) {
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	endpoint, err := url.Parse(deps.baseURL() + "/v0.1/servers")
	if err != nil {
		return nil, err
	}
	q := endpoint.Query()
	q.Set("limit", fmt.Sprint(limit))
	if strings.TrimSpace(query) != "" {
		q.Set("search", strings.TrimSpace(query))
	}
	endpoint.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	res, err := deps.client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("访问 MCP Registry 失败：%w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("MCP Registry 返回 %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	var payload struct {
		Servers []registryServer `json:"servers"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("Registry 响应不是合法 JSON：%w", err)
	}
	out := make([]Candidate, 0, len(payload.Servers))
	for _, srv := range payload.Servers {
		if !strings.EqualFold(strings.TrimSpace(srv.Status), "active") {
			continue // 非 active（deleted / deprecated 等）一律不进候选
		}
		if c, ok := toCandidate(srv); ok {
			out = append(out, c)
		}
	}
	return out, nil
}

// toCandidate 把一条 registry server 翻成候选。优先 remote（http），其次 package（stdio）。
// 翻不出可运行方式（既无包也无 remote）的条目丢弃。
func toCandidate(srv registryServer) (Candidate, bool) {
	base := Candidate{
		Name:        srv.Name,
		Title:       shortName(srv.Name),
		Description: truncate(srv.Description, 240),
		Version:     srv.Version,
		Status:      srv.Status,
	}
	// 先看 remote：streamable-http 直接可用；sse 也给出但加提示（本应用只支持 stdio/http）。
	for _, remote := range srv.Remotes {
		typ := strings.ToLower(strings.TrimSpace(remote.Type))
		u := strings.TrimSpace(remote.URL)
		if u == "" {
			continue
		}
		if typ == "streamable-http" || typ == "http" {
			base.Transport = "http"
			base.URL = u
			base.RegistryType = "remote"
			return base, true
		}
		if typ == "sse" {
			base.Transport = "http"
			base.URL = u
			base.RegistryType = "remote"
			base.Note = "registry 声明为旧版 SSE 传输，本应用走 Streamable HTTP，请核对端点是否兼容"
			return base, true
		}
	}
	for _, pkg := range srv.Packages {
		ident := strings.TrimSpace(pkg.Identifier)
		if ident == "" {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(pkg.RegistryType)) {
		case "npm":
			base.Transport = "stdio"
			base.Command = "npx"
			base.Args = []string{"-y", ident}
			base.RegistryType = "npm"
			return base, true
		case "pypi":
			base.Transport = "stdio"
			base.Command = "uvx"
			base.Args = []string{ident}
			base.RegistryType = "pypi"
			return base, true
		case "oci":
			base.Transport = "stdio"
			base.Command = "docker"
			base.Args = []string{"run", "-i", "--rm", ident}
			base.RegistryType = "oci"
			base.Note = "容器镜像可能需要额外的挂载 / 环境变量参数，请在保存前核对"
			return base, true
		}
	}
	return Candidate{}, false
}

func shortName(full string) string {
	full = strings.TrimSpace(full)
	if i := strings.LastIndex(full, "/"); i >= 0 && i < len(full)-1 {
		return full[i+1:]
	}
	return full
}

func truncate(s string, max int) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

// ErrUnavailable 是 Registry 不可达的哨兵（前端据此提示「稍后再试」而不是配置错误）。
var ErrUnavailable = errors.New("MCP Registry 暂不可用")
