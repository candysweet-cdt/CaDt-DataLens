package aitimer

// service.go：Wails 绑定承载类型（原根 timer_app.go 的壳）。
//
// App 匿名嵌入 *Service 后，StartTimer / StopTimer / ListTimers / MarkTimer 四条方法
// 进 *App 方法集，前端 FQN 仍是 main.App.Xxx。不直接嵌 *Registry：Registry 的导出
// 方法（Start / Stop / List / Mark）是引擎内部动作，全部提升会多出一批前端可调绑定
// （Scheduler.Start 那类事故）。
//
// 注册表惰性创建：事件发射钩子（到点 / 正计时自动停止 / 手动停止）由根在 NewApp
// 时经 NewService 注入（内部不 import main）。

import "sync"

// Service 是 AI 计时器的绑定承载类型。
type Service struct {
	mu   sync.Mutex
	reg  *Registry
	emit func(event string, data any)
}

// NewService 构造绑定承载类型；emit 为空时事件静默（测试可省）。
func NewService(emit func(event string, data any)) *Service {
	return &Service{emit: emit}
}

// registry 惰性初始化注册表：App 零值构造，字段按需创建。
func (s *Service) registry() *Registry {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.reg == nil {
		s.reg = NewRegistry(
			func(info Info) {
				if s.emit != nil {
					s.emit("ai-timer-fired", info)
				}
			},
			func(info Info) {
				if s.emit != nil {
					s.emit("ai-timer-stopped", info) // Auto=true：正计时到点自动停止
				}
			},
		)
	}
	return s.reg
}

// StartTimer 启动计时器（前端 AI 工具 start_timer 调用）。
func (s *Service) StartTimer(mode string, seconds int, label string) (StartResult, error) {
	return s.registry().Start(mode, seconds, label)
}

// StopTimer 停止计时器（前端 AI 工具 stop_timer 调用），并广播停止事件让各窗口清掉胶囊。
func (s *Service) StopTimer(id string) (StopResult, error) {
	result, err := s.registry().Stop(id)
	if err != nil {
		return result, err
	}
	if result.Found && s.emit != nil {
		s.emit("ai-timer-stopped", result.Stopped)
	}
	return result, nil
}

// ListTimers 当前运行中的计时器（面板重开/窗口重载时恢复胶囊）。
func (s *Service) ListTimers() ([]Info, error) {
	return s.registry().List(), nil
}

// MarkTimer 给运行中的计时器打时刻标记（可选备注）：攒到停止 / 到点时随事件投递给绑定会话。
func (s *Service) MarkTimer(id string, note string) (Info, error) {
	return s.registry().Mark(id, note)
}
