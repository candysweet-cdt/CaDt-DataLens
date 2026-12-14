//go:build windows

package engine

// main_test.go：测试进程一启动就封存输入。单元测试只碰内存与只读 UIA；
// 任何用例走到发送阶段都应当在这里失败，而不是把按键打到开发者眼前的窗口上。

import (
	"os"
	"testing"
)

func TestMain(m *testing.M) {
	sealInput()
	os.Exit(m.Run())
}

// 封存在测试进程里必须生效：键鼠输入、剪贴板写入、启动应用、切换前台都走 sealed()。
// 这里只断言判定本身，不真的去调发送函数。
func TestInputSealed(t *testing.T) {
	if err := sealed(); err != errSealed {
		t.Fatal("测试进程的输入没有封存")
	}
}
