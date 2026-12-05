package update

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
// 方法名与迁移前根壳（原 update_app.go）一致，前端零改动。
// 版本号与下载落盘目录走构造函数注入，不再有包级 Version 变量。
//
// 绑定面只放「前端确实要调的」四个方法：检查、下载、读状态、启动安装程序。
// 下载状态机本体在 download.go，检查本体在 update.go。

// Service 是检查更新的绑定承载类型。
type Service struct {
	deps Deps
	// dl 是内置下载器的状态机（当前任务 / 取消句柄 / 是否在飞）。
	dl downloadState
}

// New 构造绑定承载类型。
func New(deps Deps) *Service {
	return &Service{deps: deps}
}

// CheckForUpdates 检查 Gitee Release 上是否有新版本。
func (s *Service) CheckForUpdates() (*UpdateInfo, error) {
	return s.check()
}

// DownloadUpdate 下载最新 Release 附带的安装包（异步，进度经 app-update-progress 事件推送）。
// 已有下载在飞时直接返回当前状态；此前已下好同一文件时复用本地副本。
func (s *Service) DownloadUpdate() (*UpdateDownloadState, error) {
	return s.downloadUpdate()
}

// GetUpdateDownload 读取下载状态（前端挂载更新面板时对齐用）。
func (s *Service) GetUpdateDownload() UpdateDownloadState {
	return s.snapshot()
}

// CancelUpdateDownload 取消进行中的下载。
func (s *Service) CancelUpdateDownload() UpdateDownloadState {
	return s.cancelUpdateDownload()
}

// InstallUpdate 启动已下载完成的安装程序。
func (s *Service) InstallUpdate() error {
	return s.installUpdate()
}
