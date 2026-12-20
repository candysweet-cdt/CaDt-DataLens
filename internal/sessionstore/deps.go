package sessionstore

// deps.go：宿主注入与绑定层的构造入口。
//
// 此前 AppDataDir / OwnerForCall / 四个索引标脏钩子都是包级变量：同进程里只能有
// 一份，测试之间互相串，且 sessionindex 只能靠 sessionstore.Default() 反过来拿
// 应用数据目录。现在存储实例由根壳显式构造并注入，一个进程里想有几个就有几个。

import (
	"context"
	"datalens/internal/turnreview"
	"strings"
	"sync"

	"datalens/internal/appdata"
)

// Hooks 是派生搜索索引（internal/sessionindex）的观察口。
// 引擎本身不 import sessionindex：谁关心就在 Deps 里接上，四个都可以为空。
type Hooks struct {
	// BodyChanged 会话正文变化（追加、删除、压缩）。
	BodyChanged func(id string)
	// MetaChanged 会话 meta 变化（标题、工作区、计数）。
	MetaChanged func(id, metaJSON string)
	// Removed 会话被删除。
	Removed func(id string)
	// Cleared 全部会话被清空。
	Cleared func()
}

// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Store 是已解析好根目录的存储实例（根壳在 NewApp 里按应用数据目录构造）。
	// 为空表示「没有可用的应用数据目录」，此时各绑定返回 appdata.ErrNoRoot。
	Store *Store
	// ReviewRoot is an app-private directory, never a workspace or ai-artifacts.
	ReviewRoot       string
	WorkspaceForCall func(context.Context) string
	// Owner 返回绑定调用方窗口名，用于跨窗口写权/回合租约的归属分桶。可为空。
	Owner func(ctx context.Context) string
	// Hooks 派生索引的标脏回调。可为空。
	Hooks Hooks
}

// Service 是 AI 会话存储的绑定入口；每个方法成功后通知 Hooks（派生索引标脏）。
type Service struct {
	deps           Deps
	historyGate    chan struct{}
	reviewLife     sync.RWMutex
	reviewMu       sync.Mutex
	reviewNext     int64
	reviewPending  map[string]*pendingReview
	reviewChoice   sync.RWMutex
	reviewSelected map[string]*reviewSelection
	reviews        *turnreview.Store
}

// NewService 构造绑定入口。包内已有 New(root) 返回 *Store，故这里用 NewService 区分。
func NewService(deps Deps) *Service {
	s := &Service{deps: deps, historyGate: make(chan struct{}, 1), reviewPending: make(map[string]*pendingReview)}
	if deps.ReviewRoot != "" {
		s.reviews = turnreview.New(deps.ReviewRoot)
	}
	return s
}

func (s *Service) store() (*Store, error) {
	if s.deps.Store == nil {
		return nil, appdata.ErrNoRoot
	}
	return s.deps.Store, nil
}

// owner 取调用方窗口名；未注入或为空时返回空串（调用方按进程级语义处理）。
func (s *Service) owner(ctx context.Context) string {
	if s.deps.Owner == nil {
		return ""
	}
	return strings.TrimSpace(s.deps.Owner(ctx))
}
