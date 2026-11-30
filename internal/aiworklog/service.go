package aiworklog

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
// 方法名与迁移前根壳（原 ai_worklog_app.go）一致，前端零改动。
//
// 依赖走构造函数注入（2026-12-01 deps 契约）：Service 自带 Deps，
// 不再有包级 Logf 变量——同进程两个实例（测试、未来的多工作区）互不干扰。

// Service 是 AI 工作日志的绑定承载类型。
type Service struct {
	deps Deps
}

// New 构造绑定承载类型。
func New(deps Deps) *Service {
	return &Service{deps: deps}
}

// AIWorklogAppend write_worklog 工具的后端通道：向 <工作区>/.cadt/logs/ 追加一条工作日志，
// 返回条目正文的绝对路径。root 必须是绝对路径的工作区根；标题必填，摘要可选。
func (s *Service) AIWorklogAppend(root string, title string, summary string) (string, error) {
	return s.append(root, title, summary)
}
