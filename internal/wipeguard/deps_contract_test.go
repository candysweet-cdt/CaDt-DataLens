package wipeguard

// deps_contract_test.go：Deps 必需项的 fail-fast 契约。
// Root 为 nil 时备份根解析成空路径，快照会「成功」但落在无处——静默失效，
// 所以构造器直接 panic（2026-12-01 deps 契约）。

import "testing"

func TestNewPanicsWithoutRoot(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("Root 未注入时应 panic，实际正常返回")
		}
	}()
	New(Deps{})
}

func TestNewAcceptsNilLogf(t *testing.T) {
	svc := New(Deps{Root: func() string { return "" }})
	if svc == nil {
		t.Fatal("Logf 是可选钩子，构造不应失败")
	}
}
