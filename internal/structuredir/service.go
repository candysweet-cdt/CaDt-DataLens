package structuredir

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
// 方法名与迁移前根壳（原 structuredir_app.go）逐字一致，前端零改动。
//
// 遍历与渲染在包内；保存对话框与写盘是宿主动作，经 New(Deps) 注入（根 host.go
// 接到 wailsApp 的对话框与 fileio 的写盘）。
//
// 为什么不再是包级 `var deps` + SetDeps：包级注入单例是「宿主漏注入 → 功能静默残废」
// 温床，而且 arch-policy 的钩子守卫只看得见**导出**的包级变量，SetDeps 形态恰好隐身
// （全量审查实测）。构造函数注入让「没装配」变成编译期/构造期问题。

import (
	"errors"
	"strings"
)

// Deps 是宿主动作注入：保存对话框与文本写盘。
type Deps struct {
	SaveFileDialog func(title, defaultName, filter string) (string, error)
	WriteText      func(path, text string) error
	DataContainer  func(workspace string) (string, error)
}

// Service 是目录结构导出的绑定承载类型。
type Service struct {
	deps Deps
}

// New 构造绑定承载实例。缺宿主动作不再静默降级：导出类方法会返回明确错误，
// 但 Render 这类不需要宿主能力的路径照常可用（所以这里不 panic）。
func New(d Deps) *Service { return &Service{deps: d} }

// StructureDir 只生成结构树文本，不落盘。
func (s *Service) containerFor(dir string) (string, error) {
	if s.deps.DataContainer == nil {
		return "", nil
	}
	return s.deps.DataContainer(dir)
}

func (s *Service) StructureDir(dir string) (string, error) {
	container, err := s.containerFor(dir)
	if err != nil {
		return "", err
	}
	return RenderWithContainer(dir, container)
}

// ExportStructureDir 先弹出系统保存对话框选择导出路径，再生成并写入；
// 用户取消时返回空路径且不写文件。
func (s *Service) ExportStructureDir(dir string) (string, error) {
	if s.deps.SaveFileDialog == nil || s.deps.WriteText == nil {
		return "", errors.New("目录结构导出：宿主动作未注入")
	}
	clean, rootName, err := ResolveRoot(dir)
	if err != nil {
		return "", err
	}
	path, err := s.deps.SaveFileDialog("导出结构化目录", rootName+"-目录结构.txt", "txt")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(path) == "" {
		return "", nil
	}
	container, err := s.containerFor(clean)
	if err != nil {
		return "", err
	}
	text, err := RenderWithContainer(clean, container)
	if err != nil {
		return "", err
	}
	if err := s.deps.WriteText(path, text); err != nil {
		return "", err
	}
	return path, nil
}

// ExportStructureText 先弹出系统保存对话框选择导出路径，再写入调用方给定的文本；
// 用户取消时返回空路径且不写文件。结构面板的结构树导出复用此通道。
func (s *Service) ExportStructureText(defaultName string, content string) (string, error) {
	if s.deps.SaveFileDialog == nil || s.deps.WriteText == nil {
		return "", errors.New("结构导出：宿主动作未注入")
	}
	name := strings.TrimSpace(defaultName)
	if name == "" {
		name = "结构.txt"
	}
	filter := "txt"
	if strings.HasSuffix(strings.ToLower(name), ".mmd") {
		filter = "mmd"
	}
	path, err := s.deps.SaveFileDialog("导出结构", name, filter)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(path) == "" {
		return "", nil
	}
	if err := s.deps.WriteText(path, content); err != nil {
		return "", err
	}
	return path, nil
}
