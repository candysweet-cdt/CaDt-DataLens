package aipermissions

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。

import "context"

// Deps injects the host resolver for the workspace data container and the
// settings-window route used by the restricted read channel.
type Deps struct {
	DataContainer   func(workspace string) (string, error)
	ResolveSettings func(ctx context.Context, generation string) (string, error)
}

// Service 是权限规则读写通道的绑定承载类型。
type Service struct{ deps Deps }

// New 构造权限规则读写通道。
func New(deps Deps) *Service { return &Service{deps: deps} }

// AIProjectRulesWrite 权限规则的后端写通道：锁 + 原子替换，返回落盘绝对路径。
// root 是工作区根绝对路径；jsonText 必须是合法 JSON 对象（坏 JSON 直接报错，不落盘）。
func (s *Service) AIProjectRulesWrite(root string, jsonText string) (string, error) {
	container := ""
	if s.deps.DataContainer != nil {
		resolved, err := s.deps.DataContainer(root)
		if err != nil {
			return "", err
		}
		container = resolved
	}
	return WriteInContainer(root, jsonText, container)
}
