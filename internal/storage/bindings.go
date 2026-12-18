package storage

// bindings.go：Wails 绑定承载类型（原根 storage_app.go 的壳）。
//
// 不直接嵌 *Service：Service 的 Scan / Clear / ApplyPending / CacheIDs… 里混着引擎
// 内部动作，全部提升会多出一批前端可调绑定（Scheduler.Start / Manager.EnsureDir
// 那类事故）。只开放存储页需要的 Storage* 绑定，前端 FQN 仍是 main.App.StorageXxx。
// 引擎实例与 Deps（宿主位置、回收站、清除前门闩）由根在 host_wiring.go 注入。

// Bindings 是设置页「存储与清理」的绑定承载类型。
type Bindings struct{ svc *Service }

// NewBindings 构造绑定承载类型。
func NewBindings(svc *Service) *Bindings { return &Bindings{svc: svc} }

// StorageScan 统计存储占用；workspaceRoot 传当前工作区根，空串时工作区条目按不存在处理。
func (b *Bindings) StorageScan(workspaceRoot string) (Report, error) {
	return b.svc.Scan(workspaceRoot), nil
}

// StorageClear 按条目 id 清除：缓存直删，数据送回收站，WebView2 两项排到下次启动前。
func (b *Bindings) StorageClear(ids []string, workspaceRoot string) (ClearReport, error) {
	return b.svc.Clear(ids, workspaceRoot), nil
}

// StorageScanPlanFiles 只读列出 <workspaceRoot>/.cadt/plan/ 下的文件（name / mtimeMs / size）。
// 「哪些该删」由前端按全局会话表分类（孤儿 / 临时会话 / 过期…），这里只给事实。
func (b *Bindings) StorageScanPlanFiles(workspaceRoot string) ([]PlanFileInfo, error) {
	return b.svc.ScanPlanFiles(workspaceRoot)
}

// StorageReadPlanFile previews the scanned regular plan file within its workspace.
func (b *Bindings) StorageReadPlanFile(workspaceRoot string, name string, mtimeMs int64) (string, error) {
	return b.svc.ReadPlanFile(workspaceRoot, name, mtimeMs)
}

// StorageClearPlanFiles 按**文件名**把计划文件送回收站（附录 B1：不接受调用方传路径）。
// Go 侧从工作区根自拼路径，并二次校验 mtime——扫描后被别的窗口写回的文件一律跳过。
func (b *Bindings) StorageClearPlanFiles(workspaceRoot string, items []PlanFileRef) ([]PlanClearResult, error) {
	return b.svc.ClearPlanFiles(workspaceRoot, items)
}
