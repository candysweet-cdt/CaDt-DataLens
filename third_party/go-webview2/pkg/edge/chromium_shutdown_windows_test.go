//go:build windows

package edge

import (
	"reflect"
	"testing"
)

func TestNormalShutdownClosesAndReleasesOnlyOnce(t *testing.T) {
	var got []string
	e := &Chromium{inited: 1}
	hit := func(name string) ComProc {
		return NewComProc(func(_ uintptr) uintptr {
			got = append(got, name)
			return 0
		})
	}
	ctrl := &_ICoreWebView2ControllerVtbl{}
	ctrl.Close = NewComProc(func(_ uintptr) uintptr {
		got = append(got, "close")
		// A native Close can dispatch synchronously on the owner thread.
		e.guardRuntimeCallback("closing", func() { got = append(got, "unexpected event") })
		e.ShuttingDown()
		return 0
	})
	ctrl.Release = hit("release controller")
	wv := &iCoreWebView2Vtbl{}
	wv.Release = hit("release view")
	env := &iCoreWebView2EnvironmentVtbl{}
	env.Release = hit("release environment")
	e.controller = &ICoreWebView2Controller{vtbl: ctrl}
	e.webview = &ICoreWebView2{vtbl: wv}
	e.environment = &ICoreWebView2Environment{vtbl: env}
	e.ShuttingDown()
	e.ShuttingDown()
	if want := []string{"close", "release view", "release controller", "release environment"}; !reflect.DeepEqual(want, got) {
		t.Fatalf("shutdown sequence = %v, want %v", got, want)
	}
	if e.controller != nil || e.webview != nil || e.environment != nil || e.inited != 0 || !e.shuttingDown {
		t.Fatal("a closed owner still exposes native state")
	}
}

func TestMarkShuttingDownLeavesEmbeddedOwnerInCharge(t *testing.T) {
	ctrl := &ICoreWebView2Controller{}
	e := &Chromium{controller: ctrl, inited: 1}
	e.MarkShuttingDown()
	e.guardRuntimeCallback("embedded", func() { t.Fatal("dispatch after quiescing") })
	if e.controller != ctrl || e.inited != 1 {
		t.Fatal("quiescing must not implicitly take over the embedded host's Close")
	}
}

func TestLateVisibilityAfterShutdownDoesNotTouchCOM(t *testing.T) {
	e := &Chromium{}
	if e.Show() == nil || e.Hide() == nil {
		t.Fatal("an uninitialized controller must not report visibility success")
	}
	e.ShuttingDown()
	if e.Show() != nil || e.Hide() != nil {
		t.Fatal("late visibility operations must be harmless after release")
	}
}
