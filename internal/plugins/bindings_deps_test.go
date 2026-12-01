package plugins

// bindings_deps_test.go：绑定承载类型三个宿主能力的 fail-fast 契约。
// 缺任何一个，对应的前端入口会「点了没反应」而不报错，所以在构造时就拦下。

import (
	"context"
	"testing"
)

func TestNewBindingsRequiresAllDeps(t *testing.T) {
	full := BindingsDeps{
		OpenFolderDialog: func(context.Context) (string, error) { return "", nil },
		OpenZipDialog:    func(context.Context) ([]string, error) { return nil, nil },
		ShowInFolder:     func(string) error { return nil },
	}
	if NewBindings(NewManager(Deps{}), full) == nil {
		t.Fatal("三个能力齐备时构造应成功")
	}
	cases := map[string]BindingsDeps{
		"缺 OpenFolderDialog": {OpenZipDialog: full.OpenZipDialog, ShowInFolder: full.ShowInFolder},
		"缺 OpenZipDialog":    {OpenFolderDialog: full.OpenFolderDialog, ShowInFolder: full.ShowInFolder},
		"缺 ShowInFolder":     {OpenFolderDialog: full.OpenFolderDialog, OpenZipDialog: full.OpenZipDialog},
	}
	for name, deps := range cases {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Fatalf("%s 时应 panic，实际正常返回", name)
				}
			}()
			NewBindings(NewManager(Deps{}), deps)
		})
	}
}
