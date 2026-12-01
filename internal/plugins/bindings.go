package plugins

// bindings.go：Wails 绑定承载类型（原根 plugins_app.go 的两个安装对话框 + 打开插件目录）。
//
// 不直接嵌 *Manager：Manager 的 InstallFromFolder / ImportZipPaths / EnsureDir… 是引擎
// 动作，全部提升会多出一批前端可调绑定。这里只开三条，前端 FQN 仍是 main.App.Plugin*
// 原名（OpenPluginsDir / AddPluginFromFolder / ImportPluginFromZip）。
//
// 对话框能力由宿主注入（引擎不碰 Wails）：两个选择框都要把调用窗口挂成 owner，
// 那需要 ctx 与窗口注册表，只有根壳知道。宿主注入见根 host.go 的 newPluginsBindings。

import "context"

// BindingsDeps 是宿主提供的对话框与定位能力。
type BindingsDeps struct {
	// OpenFolderDialog 选一个目录；用户取消返回空串。
	OpenFolderDialog func(ctx context.Context) (string, error)
	// OpenZipDialog 选一个或多个 .zip；用户取消返回空切片。
	OpenZipDialog func(ctx context.Context) ([]string, error)
	// ShowInFolder 在资源管理器中定位目录。
	ShowInFolder func(path string) error
}

// Bindings 是插件的绑定承载类型。manager 是引擎实例（三个入口都要它来干活），
// deps 只放对话框与定位这些宿主动作。
type Bindings struct {
	manager *Manager
	deps    BindingsDeps
}

// NewBindings 构造绑定承载类型。三个对话框/定位能力都是必需项（缺一个就是
// 一条前端可见的功能静默不工作），缺了直接 fail-fast。
func NewBindings(manager *Manager, deps BindingsDeps) *Bindings {
	switch {
	case deps.OpenFolderDialog == nil:
		panic("plugins: BindingsDeps.OpenFolderDialog 未注入")
	case deps.OpenZipDialog == nil:
		panic("plugins: BindingsDeps.OpenZipDialog 未注入")
	case deps.ShowInFolder == nil:
		panic("plugins: BindingsDeps.ShowInFolder 未注入")
	}
	return &Bindings{manager: manager, deps: deps}
}

// OpenPluginsDir 确保插件目录存在后在资源管理器中打开它。
func (b *Bindings) OpenPluginsDir() error {
	dir, err := b.manager.ensureDir()
	if err != nil {
		return err
	}
	return b.deps.ShowInFolder(dir)
}

// AddPluginFromFolder 选择本地插件文件夹并安装。
func (b *Bindings) AddPluginFromFolder(ctx context.Context) (*PluginInfo, error) {
	dir, err := b.deps.OpenFolderDialog(ctx)
	if err != nil || dir == "" {
		return nil, err // 取消：空结果 + nil 错误，与合并前一致
	}
	return b.manager.installFromFolder(dir)
}

// ImportPluginFromZip 选择插件包并逐个导入。
func (b *Bindings) ImportPluginFromZip(ctx context.Context) (*PluginInfo, error) {
	paths, err := b.deps.OpenZipDialog(ctx)
	if err != nil || len(paths) == 0 {
		return nil, err
	}
	return b.manager.importZipPaths(paths)
}
