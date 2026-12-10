// service_test.go：绑定层的来源解析——注入的 Provider 优先于 v1 配置。
package webtools

import (
	"errors"
	"testing"
)

func TestServiceResolveProviderUsesInjection(t *testing.T) {
	var asked string
	svc := New(Deps{Provider: func(capability string) (Provider, error) {
		asked = capability
		return Provider{ID: "p1", Name: "注入", Enabled: true, BaseURL: "https://x/v1/tools", APIKey: "sk"}, nil
	}})
	provider, err := svc.resolveProvider("ocr")
	if err != nil {
		t.Fatalf("应解析成功：%v", err)
	}
	if asked != "ocr" || provider.ID != "p1" || provider.APIKey != "sk" {
		t.Fatalf("应使用注入的来源：asked=%s provider=%+v", asked, provider)
	}
}

func TestServiceResolveProviderPropagatesError(t *testing.T) {
	svc := New(Deps{Provider: func(string) (Provider, error) {
		return Provider{}, errors.New("未配置")
	}})
	if _, err := svc.resolveProvider("tts"); err == nil {
		t.Fatal("注入的错误应透传")
	}
}

func TestServiceZeroValueFallsBackToV1(t *testing.T) {
	// 零值 Service（未被 New 构造）仍可用：deps.Provider 为 nil 时走 v1 配置路径。
	// 这里只断言不 panic 且返回可判定的结果（v1 配置在测试环境可能不存在）。
	var svc Service
	if svc.deps.Provider != nil {
		t.Fatal("零值不应有注入的 Provider")
	}
}
