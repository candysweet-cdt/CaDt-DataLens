package main

// ai_schedule_app.go：AI 定时任务的 Wails 绑定面（根壳挂名转发）。
//
// 实现、状态与启停都在 internal/aischedule。App 用**非导出字段** scheduler 持有实例，
// 这样 Start/Shutdown 这类内部方法不会被 Wails 提升成前端可见绑定；前端要用的 6 个
// 方法在这里逐条转发，绑定名保持 main.App.AISchedule*（基线 47-52 行）。
//
// 2026-12-02 改造前 Scheduler 以匿名嵌入挂在 App 上，因此 Start/Close 只能是包级函数
// （注释原话「导出方法会被提升成绑定」）；改成具名字段后这个限制解除，启停回归实例方法。

import (
	"errors"

	"datalens/internal/aischedule"
)

func (a *App) aiScheduler() (*aischedule.Scheduler, error) {
	if a.scheduler == nil {
		return nil, errors.New("AI 定时任务调度器未初始化")
	}
	return a.scheduler, nil
}

func (a *App) AIScheduleList() ([]*aischedule.AISchedule, error) {
	sch, err := a.aiScheduler()
	if err != nil {
		return nil, err
	}
	return sch.AIScheduleList()
}

func (a *App) AIScheduleCreate(input aischedule.AIScheduleInput) (*aischedule.AISchedule, error) {
	sch, err := a.aiScheduler()
	if err != nil {
		return nil, err
	}
	return sch.AIScheduleCreate(input)
}

func (a *App) AIScheduleUpdate(id string, input aischedule.AIScheduleInput) (*aischedule.AISchedule, error) {
	sch, err := a.aiScheduler()
	if err != nil {
		return nil, err
	}
	return sch.AIScheduleUpdate(id, input)
}

func (a *App) AIScheduleDelete(id string) error {
	sch, err := a.aiScheduler()
	if err != nil {
		return err
	}
	return sch.AIScheduleDelete(id)
}

func (a *App) AIScheduleToggle(id string, enabled bool) (*aischedule.AISchedule, error) {
	sch, err := a.aiScheduler()
	if err != nil {
		return nil, err
	}
	return sch.AIScheduleToggle(id, enabled)
}

func (a *App) AIScheduleSetResult(id string, ok bool, note string) error {
	sch, err := a.aiScheduler()
	if err != nil {
		return err
	}
	return sch.AIScheduleSetResult(id, ok, note)
}
