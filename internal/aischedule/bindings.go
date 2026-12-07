package aischedule

// bindings.go：AI 定时任务的 Wails 绑定承载类型（原根 ai_schedule_app.go 的壳）。
//
// 不直接嵌 *Scheduler：Scheduler 的 Start / Shutdown / CloseForWipe 是生命周期
// 内部方法，匿名嵌入会把它们提升成前端可调绑定（B8 的 Scheduler.Start 事故）。
// 这里只开前端要用的 6 个 AISchedule* 绑定，FQN 仍是 main.App.AIScheduleXxx；
// 引擎实例由根在 app_core.go 装配，与 App 的具名 scheduler 字段共用同一实例
// ——启停（app_lifecycle.go 的 ai-schedule 表项）与「存储与清理」的 CloseForWipe
// 接线仍走 App 侧的 scheduler 字段，不走这里。

import "errors"

// Bindings 是 AI 定时任务页的绑定承载类型。
type Bindings struct{ sch *Scheduler }

// NewBindings 构造绑定承载类型。
func NewBindings(sch *Scheduler) *Bindings { return &Bindings{sch: sch} }

// scheduler 返回引擎实例。未装配的 App 保留原根壳的错误语义。
func (b *Bindings) scheduler() (*Scheduler, error) {
	if b == nil || b.sch == nil {
		return nil, errors.New("AI 定时任务调度器未初始化")
	}
	return b.sch, nil
}

// AIScheduleList 列出全部任务（含下次触发时刻）。
func (b *Bindings) AIScheduleList() ([]*AISchedule, error) {
	sch, err := b.scheduler()
	if err != nil {
		return nil, err
	}
	return sch.AIScheduleList()
}

// AIScheduleCreate 新建任务并落库。
func (b *Bindings) AIScheduleCreate(input AIScheduleInput) (*AISchedule, error) {
	sch, err := b.scheduler()
	if err != nil {
		return nil, err
	}
	return sch.AIScheduleCreate(input)
}

// AIScheduleUpdate 按字段部分更新任务。
func (b *Bindings) AIScheduleUpdate(id string, input AIScheduleInput) (*AISchedule, error) {
	sch, err := b.scheduler()
	if err != nil {
		return nil, err
	}
	return sch.AIScheduleUpdate(id, input)
}

// AIScheduleDelete 删除任务。
func (b *Bindings) AIScheduleDelete(id string) error {
	sch, err := b.scheduler()
	if err != nil {
		return err
	}
	return sch.AIScheduleDelete(id)
}

// AIScheduleToggle 启用 / 停用任务。
func (b *Bindings) AIScheduleToggle(id string, enabled bool) (*AISchedule, error) {
	sch, err := b.scheduler()
	if err != nil {
		return nil, err
	}
	return sch.AIScheduleToggle(id, enabled)
}

// AIScheduleSetResult 由前端回写一次触发的执行结果。
func (b *Bindings) AIScheduleSetResult(id string, ok bool, note string) error {
	sch, err := b.scheduler()
	if err != nil {
		return err
	}
	return sch.AIScheduleSetResult(id, ok, note)
}
