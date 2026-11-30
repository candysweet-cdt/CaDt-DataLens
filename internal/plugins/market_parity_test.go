package plugins

// market_parity_test.go：市场数据源词表与 config.json schema 的一致性守卫。
//
// 2026-12-01 起 appconfig 不再 import plugins（读配置不该依赖插件市场），
// 取值与归一规则各写一份。两边一旦漂开，设置页存 "github" 而市场读成 "gitee"
// 这种错会非常难查——所以在这里做双向 parity 断言。
// 词表若真要改，这条测试会逼你同时改两处。

import (
	"testing"

	"datalens/internal/appconfig"
)

func TestMarketSourceParityWithAppconfig(t *testing.T) {
	if appconfig.MarketSourceGitee != marketSourceGitee {
		t.Fatalf("默认源漂了：appconfig=%q plugins=%q", appconfig.MarketSourceGitee, marketSourceGitee)
	}
	if appconfig.MarketSourceGithub != marketSourceGithub {
		t.Fatalf("镜像源漂了：appconfig=%q plugins=%q", appconfig.MarketSourceGithub, marketSourceGithub)
	}
	for _, in := range []string{"", "gitee", "GITEE", " Gitee ", "github", "GitHub", "github ", "ftp", "github.com"} {
		if got, want := appconfig.NormalizeMarketSource(in), normalizeMarketSource(in); got != want {
			t.Errorf("归一规则漂了：NormalizeMarketSource(%q) appconfig=%q plugins=%q", in, got, want)
		}
	}
}
