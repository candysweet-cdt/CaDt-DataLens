package storage

// deps_contract_test.go：Deps 必需项的 fail-fast 契约。
//
// 背景（2026-12-01）：Location 为 nil 时 location() 恒返回空串，Clear 会一路「成功」
// 却一个字节都没删；调用方看不出异常，只有用户发现磁盘没腾出来。所以构造器直接 panic。
// RemoveToRecycleBin 例外：空表示没有删除能力，Clear 一律拒绝，是可见降级。

import "testing"

func TestNewPanicsWithoutLocation(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("Location 未注入时应 panic，实际正常返回")
		}
	}()
	New(Deps{})
}

func TestNewAllowsNilRecycleBin(t *testing.T) {
	svc := New(Deps{Location: func(string) string { return "" }})
	if svc == nil {
		t.Fatal("Nil RecycleBin 是允许的降级形态，构造不应失败")
	}
}
