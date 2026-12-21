package aigen

import (
	"encoding/json"
	"strings"
)

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
// 方法名与迁移前根壳（原 ai_gen_app.go）一致，前端零改动。
//
// 两条都是「哑通道」：前端渲染好请求规格，这里只发请求 / 落盘产物。

// Deps 是宿主注入的引擎依赖（目前只有版本号，用于 User-Agent）。
type Deps struct {
	Version       string
	DataContainer func(workspace string) (string, error)
}

// Service 是生图/视频执行通道的绑定承载类型。
type Service struct {
	deps Deps
}

// New 构造绑定承载类型。
func New(deps Deps) *Service { return &Service{deps: deps} }

// AIGenHTTPRequest 按前端渲染好的规格发一次同步 HTTP。
func (s *Service) AIGenHTTPRequest(specJSON string) HTTPResult {
	return HTTPRequest(specJSON, s.deps.Version)
}

// AIGenSaveProducts 产物解码/下载 + 工作区路径校验落盘 .cadt/gen/。
func (s *Service) AIGenSaveProducts(specJSON string) SaveResult {
	container := ""
	if s.deps.DataContainer != nil {
		var probe struct {
			Workspace string `json:"workspace"`
		}
		if err := json.Unmarshal([]byte(specJSON), &probe); err == nil && strings.TrimSpace(probe.Workspace) != "" {
			resolved, err := s.deps.DataContainer(probe.Workspace)
			if err != nil {
				return SaveResult{Error: "工作区数据目录不可用：" + err.Error()}
			}
			container = resolved
		}
	}
	return SaveProductsWithContainer(specJSON, s.deps.Version, container)
}
