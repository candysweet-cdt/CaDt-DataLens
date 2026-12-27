package aicatalog

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
// v1 方法名与迁移前根壳（原 ai_catalog_app.go）逐字一致，前端零改动；v2 三个
// 绑定（CachedV2 / FetchV2 / CommitV2）见 v2.go。

import (
	"context"
	"sync"
	"time"
)

// Service 是模型配置表的绑定承载类型。
// v2 的候选票据与提交序号按实例持有（跨窗口共享单槽，不新增包级状态）。
type Service struct {
	deps Deps

	mu               sync.Mutex
	tickets          []pendingV2
	nextFetchSeq     uint64
	lastCommittedSeq uint64
}

// New 构造绑定承载类型。
func New(deps Deps) *Service { return &Service{deps: deps} }

// AIModelCatalogCached 读 v1 缓存；没有缓存返回空 blob（不是错误——内置表兜底）。
func (s *Service) AIModelCatalogCached() (*Blob, error) {
	return s.cached()
}

// AIModelCatalogSync 拉取远端 v1 表：校验通过才落盘，失败时旧缓存原样保留。
func (s *Service) AIModelCatalogSync(rawURL string) (*Blob, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.syncFrom(ctx, rawURL)
}
