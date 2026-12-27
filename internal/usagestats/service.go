package usagestats

import (
	"encoding/json"
	"strings"
)

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
// 方法名与迁移前根壳（原 usage_stats_app.go）逐字一致，前端零改动。
//
// 事实库是派生 SQLite（ai-usage.db）。主会话 / 群聊真实 usage 可从会话 JSONL 手动刷新补扫，子代理用量
// 与当场估算直写库的事实只存在这个库里（不可重建，也不进「一键清缓存」）；前端流结束实时上报，
// 面板查询只读日汇总表——启动与打开面板都不扫 JSONL，仅手动刷新按钮触发带游标增量扫描。

// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Logf 诊断日志（根壳注入 writeAppLog）。
	Logf func(level, format string, args ...any)
}

// Service 是 AI 使用统计的绑定承载类型。
type Service struct {
	deps Deps
}

// New 构造绑定承载类型。
func New(deps Deps) *Service { return &Service{deps: deps} }

func (s *Service) logf(level, format string, args ...any) {
	if s.deps.Logf != nil {
		s.deps.Logf(level, format, args...)
	}
}

// AIUsageStatsRecord 静默上报一条用量事实（幂等；失败返回错误文本，前端忽略）。
func (s *Service) AIUsageStatsRecord(payloadJSON string) string {
	if err := Record(payloadJSON); err != nil {
		// 前端静默消费返回值：写失败的诊断信息必须落在运行日志里，否则永久静默
		s.logf("warn", "AI 使用统计上报失败：%v", err)
		return err.Error()
	}
	return ""
}

// AIUsageStatsSnapshot 读取统计快照（rangeKey: today/7d/30d；summary 除 Today* 外与热力图始终全历史）。
func (s *Service) AIUsageStatsSnapshot(rangeKey string) Snapshot {
	snap, err := LoadSnapshot(rangeKey)
	if err != nil {
		snap.Range = rangeKey
		snap.Error = err.Error()
	}
	return snap
}

// AIUsageStatsRequests 按时间倒序分页读取请求日志（只读库，不触发扫描）。
// filterJSON 为可选筛选 JSON（RequestFilter：{model, query, range}），空串等价于不过滤。
func (s *Service) AIUsageStatsRequests(offset, limit int, filterJSON string) RequestPage {
	filter := RequestFilter{}
	if trimmed := strings.TrimSpace(filterJSON); trimmed != "" {
		if err := json.Unmarshal([]byte(trimmed), &filter); err != nil {
			return RequestPage{Offset: offset, Limit: limit, Error: "请求日志筛选参数不是合法 JSON: " + err.Error()}
		}
	}
	page, err := LoadRequests(offset, limit, filter)
	if err != nil {
		page.Error = err.Error()
	}
	return page
}

// AIUsageStatsSync 手动触发增量同步（仅手动刷新按钮调用），返回错误文本（空 = 成功）。
func (s *Service) AIUsageStatsSync() string {
	if err := SyncAll(); err != nil {
		s.logf("warn", "AI 使用统计同步失败：%v", err)
		return err.Error()
	}
	return ""
}
