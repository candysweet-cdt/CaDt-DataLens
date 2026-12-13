package presetcatalog

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
// 方法名与 aicatalog 同风格：Cached / Sync / Reset。

import (
	"context"
	"time"
)

// Service 是预设目录的绑定承载类型。
type Service struct {
	deps Deps
}

// New 构造绑定承载类型。
func New(deps Deps) *Service { return &Service{deps: deps} }

// ToolsPresetCatalogCached 读缓存；没有缓存返回空 blob（内置目录兜底）。
func (s *Service) ToolsPresetCatalogCached() (*Blob, error) {
	return s.cached()
}

// ToolsPresetCatalogSync 拉取远端目录：校验通过才落盘，失败时旧缓存原样保留。
func (s *Service) ToolsPresetCatalogSync(rawURL string) (*Blob, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	return s.syncFrom(ctx, rawURL)
}

// ToolsPresetCatalogReset 删除缓存，回到内置目录。
func (s *Service) ToolsPresetCatalogReset() error {
	return s.reset()
}
