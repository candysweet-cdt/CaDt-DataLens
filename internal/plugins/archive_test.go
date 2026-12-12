package plugins

// archive_test.go：安装取源两路的纯判定（归档直链换算 + 失败可否反向重试）。
//
// 这两条是「HTTP 与 git clone 互为兜底」的全部判据，出错只表现为
// 「明明能装却报错」或「404 还傻等三分钟」，集成测试很难覆盖，所以单测钉死。

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"testing"
)

func TestPluginArchiveURL(t *testing.T) {
	cases := []struct {
		name    string
		in      string
		want    string
		wantErr bool
	}{
		{
			name: "Gitee 仓库",
			in:   "https://gitee.com/cadt-datalens-plugins/git-flow",
			want: "https://gitee.com/cadt-datalens-plugins/git-flow/repository/archive/HEAD.zip",
		},
		{
			name: "Gitee 仓库带尾斜杠与 .git",
			in:   "https://gitee.com/cadt-datalens-plugins/git-flow.git/",
			want: "https://gitee.com/cadt-datalens-plugins/git-flow/repository/archive/HEAD.zip",
		},
		{
			// 2026-12-11 实测：codeload 与 <site>/archive/ 都不认 HEAD（均 404），
			// 手填地址没有分支信息 → 交回调用方走 git，不要先打一次注定失败的请求
			name:    "GitHub 手填地址无法换算（HEAD 不是合法 ref）",
			in:      "https://github.com/cadt-datalens-plugins/git-flow",
			wantErr: true,
		},
		{
			name:    "git@github 地址同样无法换算",
			in:      "git@github.com:cadt-datalens-plugins/git-flow.git",
			wantErr: true,
		},
		{
			name: "缺协议按 https 补齐",
			in:   "gitee.com/cadt-datalens-plugins/git-flow",
			want: "https://gitee.com/cadt-datalens-plugins/git-flow/repository/archive/HEAD.zip",
		},
		{
			name: "深一层路径只取 owner/repo（子目录不参与）",
			in:   "https://gitee.com/cadt-datalens-plugins/git-flow/tree/master/docs",
			want: "https://gitee.com/cadt-datalens-plugins/git-flow/repository/archive/HEAD.zip",
		},
		{
			name: "已经是归档直链（市场条目的 zipUrl）：原样返回",
			in:   "https://gitee.com/cadt-datalens-plugins/git-flow/repository/archive/master.zip",
			want: "https://gitee.com/cadt-datalens-plugins/git-flow/repository/archive/master.zip",
		},
		{
			name: "GitHub codeload 直链（不带 .zip 后缀）：原样返回",
			in:   "https://codeload.github.com/cadt-datalens-plugins/git-flow/zip/main",
			want: "https://codeload.github.com/cadt-datalens-plugins/git-flow/zip/main",
		},
		{
			name:    "不认识的域名：不猜，交给调用方走 git",
			in:      "https://gitlab.com/someone/plugin",
			wantErr: true,
		},
		{
			name:    "只有一段路径不是仓库",
			in:      "https://gitee.com/onlyowner",
			wantErr: true,
		},
		{
			name:    "空地址",
			in:      "",
			wantErr: true,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := pluginArchiveURL(c.in)
			if c.wantErr {
				if err == nil {
					t.Fatalf("期望报错，实际得到 %q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("意外报错：%v", err)
			}
			if got != c.want {
				t.Fatalf("归档直链不对：\n got  %s\n want %s", got, c.want)
			}
		})
	}
}

// timeoutErr 模拟 net.Error 的超时分支（http.Client 的底层错误就是这种形状）。
type timeoutErr struct{ timeout bool }

func (e timeoutErr) Error() string   { return "fake net error" }
func (e timeoutErr) Timeout() bool   { return e.timeout }
func (e timeoutErr) Temporary() bool { return e.timeout }

func TestIsTransientArchiveError(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{name: "nil 不算", err: nil, want: false},
		{name: "5xx 可重试", err: &archiveHTTPError{status: 503}, want: true},
		{name: "500 可重试", err: &archiveHTTPError{status: 500}, want: true},
		{name: "404 确定性失败", err: &archiveHTTPError{status: 404}, want: false},
		{name: "401 确定性失败", err: &archiveHTTPError{status: 401}, want: false},
		{name: "403 确定性失败", err: &archiveHTTPError{status: 403}, want: false},
		{name: "wrap 过的 5xx 仍可识别", err: fmt.Errorf("下载失败：%w", &archiveHTTPError{status: 502}), want: true},
		{name: "超时（wrap 过）可重试", err: fmt.Errorf("下载超时：%w", context.DeadlineExceeded), want: true},
		{name: "net 超时可重试", err: timeoutErr{timeout: true}, want: true},
		{name: "net 非超时不可重试", err: timeoutErr{timeout: false}, want: false},
		{name: "读到一半断流可重试", err: fmt.Errorf("下载中断：%w", io.ErrUnexpectedEOF), want: true},
		{name: "io.EOF 不算瞬时（更可能是响应体为空）", err: fmt.Errorf("下载中断：%w", io.EOF), want: false},
		{name: "解压失败等其它错误不重试", err: errors.New("压缩包里没有找到 plugin.json"), want: false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := isTransientArchiveError(c.err); got != c.want {
				t.Fatalf("isTransientArchiveError(%v) = %v，期望 %v", c.err, got, c.want)
			}
		})
	}
}

// 保证判断不靠字符串匹配：同一句话换个来源（net.Error vs 普通 error）结论要不同。
func TestIsTransientArchiveErrorRewardsTypedErrors(t *testing.T) {
	var netErr net.Error = timeoutErr{timeout: true}
	if !isTransientArchiveError(fmt.Errorf("下载失败：%w", netErr)) {
		t.Fatal("包了一层 net.Error 的超时应当判为可重试")
	}
	if isTransientArchiveError(errors.New("下载失败：i/o timeout")) {
		t.Fatal("纯文本 \"i/o timeout\" 不该被判为可重试——判定必须看错误类型，不能匹配字符串")
	}
}

func TestIsZipArchiveURL(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want bool
	}{
		{name: "Gitee 归档直链", in: "https://gitee.com/o/r/repository/archive/master.zip", want: true},
		{name: "GitHub codeload 直链", in: "https://codeload.github.com/o/r/zip/main", want: true},
		{name: "GitHub 站点归档", in: "https://github.com/o/r/archive/main.zip", want: true},
		{name: "明文 http 一律拒（防中间人换包）", in: "http://gitee.com/o/r/repository/archive/master.zip", want: false},
		{name: "非白名单域名拒", in: "https://evil.example.com/plugin.zip", want: false},
		{name: "白名单域名但不是归档路径", in: "https://gitee.com/o/r", want: false},
		{name: "不是 URL", in: "just-a-file.zip", want: false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := isZipArchiveURL(c.in); got != c.want {
				t.Fatalf("isZipArchiveURL(%q) = %v，期望 %v", c.in, got, c.want)
			}
		})
	}
}

// 归档直链反推仓库：git 兜底必须用仓库地址，拿 zip 地址去 clone 必然失败
// （市场路径曾经就是这样把「双向兜底」变成假的）。
func TestRepoURLFromArchive(t *testing.T) {
	cases := []struct {
		name    string
		in      string
		want    string
		wantErr bool
	}{
		{
			name: "Gitee 归档 → 仓库",
			in:   "https://gitee.com/cadt-datalens-plugins/git-flow/repository/archive/master.zip",
			want: "https://gitee.com/cadt-datalens-plugins/git-flow",
		},
		{
			name: "GitHub codeload → 仓库",
			in:   "https://codeload.github.com/cadt-datalens-plugins/git-flow/zip/main",
			want: "https://github.com/cadt-datalens-plugins/git-flow",
		},
		{
			name: "GitHub 站点归档 → 仓库",
			in:   "https://github.com/cadt-datalens-plugins/git-flow/archive/refs/heads/main.zip",
			want: "https://github.com/cadt-datalens-plugins/git-flow",
		},
		{name: "陌生域名不猜", in: "https://example.com/a.zip", wantErr: true},
		{name: "路径不足两段", in: "https://gitee.com/o/x.zip", wantErr: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := repoURLFromArchive(c.in)
			if c.wantErr {
				if err == nil {
					t.Fatalf("期望报错，实际得到 %q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("意外报错：%v", err)
			}
			if got != c.want {
				t.Fatalf("反推仓库地址不对：\n got  %s\n want %s", got, c.want)
			}
		})
	}
}

// 取消是这次唯一引入的「运行中可中断」路径：登记/取消/重复登记的行为都在这里钉住。
func TestCancelPluginInstall(t *testing.T) {
	pm := NewManager(Deps{})
	target := "https://gitee.com/cadt-datalens-plugins/git-flow"
	ctx, release, err := registerInstallCancel(target)
	if err != nil {
		t.Fatalf("首次登记失败：%v", err)
	}
	defer release()

	if !pm.CancelPluginInstall(target) {
		t.Fatal("登记过的 target 应能取消")
	}
	if ctx.Err() == nil {
		t.Fatal("取消后 ctx 必须已结束（否则下载/clone 不会被打断）")
	}
	if pm.CancelPluginInstall(target) {
		t.Fatal("同一个 target 不能取消两次（第二次应返回 false）")
	}
}

func TestRegisterInstallCancelRejectsDuplicate(t *testing.T) {
	target := "dup-target"
	_, release, err := registerInstallCancel(target)
	if err != nil {
		t.Fatalf("首次登记失败：%v", err)
	}
	defer release()
	if _, _, err := registerInstallCancel(target); err == nil {
		t.Fatal("同一 target 重复登记应报错（不让两条安装并行写同一插件目录）")
	}
}

func TestInstallFailureProgressSplitsCancel(t *testing.T) {
	if p := installFailureProgress("t", context.Canceled); p.Phase != "canceled" || p.Error != "" {
		t.Fatalf("取消应单独给 canceled 相位且不带错误文案，实际 %+v", p)
	}
	if p := installFailureProgress("t", fmt.Errorf("下载失败：%w", context.Canceled)); p.Phase != "canceled" {
		t.Fatalf("包了一层的取消也要判成 canceled，实际 %+v", p)
	}
	p := installFailureProgress("t", errors.New("boom"))
	if p.Phase != "error" || p.Error != "boom" {
		t.Fatalf("普通失败应给 error 相位与原始文案，实际 %+v", p)
	}
}
