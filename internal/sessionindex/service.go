package sessionindex

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
// 方法名与迁移前根壳（原 sessionindex_app.go）逐字一致，前端零改动。
//
// 2026-12-01：会话存储实例改由宿主注入（Deps.Sessions），不再内部调
// sessionstore.Default()——那等于绕一圈去读全局的应用数据目录，也让本包
// 无谓依赖 internal/sessionstore（本包只需要它的 List / Read 两个方法）。

import "errors"

// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Index 是派生索引实例（根壳按应用数据目录构造）。
	Index *Index
	// Sessions 返回会话读取能力（internal/sessionstore 的 Store 满足 Store 接口）。
	Sessions func() (Store, error)
}

// Service 是会话搜索索引的绑定承载类型。
type Service struct {
	deps Deps
}

// New 构造绑定承载类型。
func New(deps Deps) *Service { return &Service{deps: deps} }

func (s *Service) index() (*Index, error) {
	if s.deps.Index == nil {
		return nil, errors.New("索引实例未注入")
	}
	return s.deps.Index, nil
}

func (s *Service) sessions() (Store, error) {
	if s.deps.Sessions == nil {
		return nil, errors.New("会话存储未注入")
	}
	return s.deps.Sessions()
}

// AISessionSearch 跨会话检索（简要模式：只含用户消息与每轮最后一条助手回复）。
func (s *Service) AISessionSearch(query string, limit int) ([]SearchHit, error) {
	store, err := s.sessions()
	if err != nil {
		return nil, err
	}
	idx, err := s.index()
	if err != nil {
		return nil, err
	}
	return idx.Search(store, query, limit)
}

// AISessionSearchScoped 跨会话检索（brief=true 时走简要模式）。
// workspace 非空时按工作区收窄（归一化 key），空串 = 搜全部工作区。
func (s *Service) AISessionSearchScoped(query string, limit int, brief bool, workspace string) (ScopedSearchResult, error) {
	store, err := s.sessions()
	if err != nil {
		return ScopedSearchResult{}, err
	}
	idx, err := s.index()
	if err != nil {
		return ScopedSearchResult{}, err
	}
	return idx.SearchScoped(store, query, limit, brief, workspace)
}

// AISessionReindex 重建索引（JSONL 仍是唯一真源）。
func (s *Service) AISessionReindex() (int, error) {
	store, err := s.sessions()
	if err != nil {
		return 0, err
	}
	idx, err := s.index()
	if err != nil {
		return 0, err
	}
	return idx.Reindex(store)
}

// AISessionIndexStats 索引统计（前端设置页展示）。
func (s *Service) AISessionIndexStats() (IndexStats, error) {
	store, err := s.sessions()
	if err != nil {
		return IndexStats{}, err
	}
	idx, err := s.index()
	if err != nil {
		return IndexStats{}, err
	}
	return idx.Stats(store)
}

// AISessionIndexPath 返回索引库文件路径。
func (s *Service) AISessionIndexPath() (string, error) {
	idx, err := s.index()
	if err != nil {
		return "", err
	}
	return idx.Path(), nil
}
