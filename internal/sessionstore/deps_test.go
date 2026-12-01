package sessionstore

// deps_test.go：测试用的 Service 构造（替代原先「改包级 AppDataDir / 钩子」）。
//
// 迁移前每个用例都要存旧值、改全局、t.Cleanup 恢复；现在每个用例拿到自己的
// 临时目录与钩子，互不影响，也不需要清理全局。

import (
	"context"
	"path/filepath"
	"testing"
)

func newTestService(t *testing.T, hooks Hooks, owner func(context.Context) string) *Service {
	t.Helper()
	root := filepath.Join(t.TempDir(), SessionsDirName)
	return NewService(Deps{Store: NewBucketed(root), Hooks: hooks, Owner: owner})
}
