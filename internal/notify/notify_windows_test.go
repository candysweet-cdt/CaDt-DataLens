//go:build windows

package notify

import (
	"context"
	"encoding/xml"
	"io"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows/registry"
)

func TestToastCommandKeepsContentOnStdin(t *testing.T) {
	for _, tc := range []struct {
		title, body, payload string
		silent               bool
		wantTitle            string
	}{
		{"  ", "普通消息", "", false, toastDisplayName},
		{"完成 & <成功>", "中文🙂 </text>\n'$(exit 1)'", "ai-session=a&b=\"x\"", true, "完成 & <成功>"},
	} {
		t.Run(tc.wantTitle, func(t *testing.T) {
			cmd, err := toastCommand(t.Context(), newToastDocument(tc.title, tc.body, tc.payload, tc.silent))
			if err != nil {
				t.Fatal(err)
			}
			if cmd.Args[len(cmd.Args)-1] != toastScript || strings.Contains(strings.Join(cmd.Args, " "), tc.body) {
				t.Fatal("通知内容混入了命令行")
			}
			data, err := io.ReadAll(cmd.Stdin)
			if err != nil {
				t.Fatal(err)
			}
			var got struct {
				Launch string   `xml:"launch,attr"`
				Text   []string `xml:"visual>binding>text"`
				Audio  struct {
					Silent string `xml:"silent,attr"`
				} `xml:"audio"`
			}
			if err := xml.Unmarshal(data, &got); err != nil {
				t.Fatal(err)
			}
			if got.Launch != tc.payload || len(got.Text) != 2 || got.Text[0] != tc.wantTitle ||
				got.Text[1] != tc.body || got.Audio.Silent != strconv.FormatBool(tc.silent) {
				t.Fatalf("通知数据损坏：%+v", got)
			}
		})
	}
}

// 仅手动开启。静默投递带唯一标签的测试卡片并从通知历史移除。
func TestToastWinRTIntegration(t *testing.T) {
	if os.Getenv("CADT_TEST_TOAST_WINRT") != "1" {
		t.Skip("需交互式 Windows 桌面")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd, err := toastCommand(ctx, newToastDocument("通知", "中文🙂 & <test>", "ai-session=test", true))
	if err != nil {
		t.Fatal(err)
	}
	const show = "$sender.Show($toast)"
	script := &cmd.Args[len(cmd.Args)-1]
	if strings.Count(*script, show) != 1 {
		t.Fatal("无法定位通知显示语句")
	}
	*script = strings.Replace(*script, show, `
if (!$sender -or !$toast) { exit 1 }
if ($toast.Content.DocumentElement.GetAttribute('launch') -ne 'ai-session=test') { exit 2 }
$toast.SuppressPopup = $true
$toast.Tag = [guid]::NewGuid().ToString('N').Substring(0,16)
$toast.Group = 'cadt-test'
$history = [Windows.UI.Notifications.ToastNotificationManager]::History
try {
    $sender.Show($toast)
    $found = $false
    for ($i = 0; $i -lt 20; $i++) {
        $cards = $history.GetHistory('`+toastAppID+`')
        if ($cards | Where-Object { $_.Tag -eq $toast.Tag -and $_.Group -eq $toast.Group }) {
            $found = $true
            break
        }
        Start-Sleep -Milliseconds 100
    }
    if (!$found) { throw 'Test notification missing from history' }
} finally {
    $history.Remove($toast.Tag, $toast.Group, '`+toastAppID+`')
}
[Console]::OpenStandardOutput().WriteByte(42)
`, 1)
	out, err := cmd.CombinedOutput()
	if err != nil || string(out) != "*" {
		t.Fatalf("通知子进程执行失败：%v %s", err, out)
	}

	// 让子进程加载无效 XML，确认 WinRT 错误会传回 Go 调用方。
	bad, err := toastCommand(ctx, newToastDocument("错误路径", "", "", true))
	if err != nil {
		t.Fatal(err)
	}
	bad.Stdin = strings.NewReader("<toast>")
	if err := bad.Run(); err == nil || ctx.Err() != nil || bad.ProcessState == nil {
		t.Fatalf("预期子进程返回非零退出码，得到 %v", err)
	}
}

const toastAppKeyPathForTest = `SOFTWARE\Classes\AppUserModelId\` + toastAppID

// 守住「应用标识必须真的写进注册表」这件事：未登记的 AppID 上 Windows 返回成功但静默丢弃通知，
// 这正是系统通知长期失效的根因，且没有任何运行时错误可以断言。
func TestEnsureToastAppIDRegisters(t *testing.T) {
	existing, existedErr := registry.OpenKey(registry.CURRENT_USER, toastAppKeyPathForTest, registry.QUERY_VALUE)
	preExisting := existedErr == nil
	if preExisting {
		existing.Close()
	}
	if err := ensureToastAppID(Deps{}); err != nil {
		t.Fatalf("ensureToastAppID(Deps{}) 失败：%v", err)
	}
	key, err := registry.OpenKey(registry.CURRENT_USER, toastAppKeyPathForTest, registry.QUERY_VALUE)
	if err != nil {
		t.Fatalf("登记后读不到键 %s：%v", toastAppKeyPathForTest, err)
	}
	defer key.Close()
	name, _, err := key.GetStringValue("DisplayName")
	if err != nil {
		t.Fatalf("DisplayName 缺失：%v", err)
	}
	if name != toastDisplayName {
		t.Fatalf("DisplayName = %q，期望 %q", name, toastDisplayName)
	}
	// IconUri 提供通知头部「应用名左边」的小图标，写成 exe 路径不生效，必须是真实图片文件。
	// 测试二进制没有 rsrc 图标资源（渲染必然失败、不写 IconUri），所以只在存在时校验它指向的文件。
	if uri, _, uriErr := key.GetStringValue("IconUri"); uriErr == nil {
		if uri == "" {
			t.Fatal("IconUri 存在但为空")
		}
		if _, statErr := os.Stat(uri); statErr != nil {
			t.Fatalf("IconUri 指向的文件不可用：%s（%v）", uri, statErr)
		}
	}
	// 测试自己建的键收尾删掉，别在开发机上留下痕迹（正式运行时启动会自动登记）。
	if !preExisting {
		key.Close()
		if err := registry.DeleteKey(registry.CURRENT_USER, toastAppKeyPathForTest); err != nil {
			t.Logf("清理测试键失败（不影响结论）：%v", err)
		}
	}
}

func TestToastAppIDIsReadable(t *testing.T) {
	// 通知卡片标题行显示的就是 AppID 原文（注册表里的 DisplayName 只用于系统设置列表），
	// 换成一个像 com.example.app 的标识用户会看不懂。
	if toastAppID == "" {
		t.Fatal("toastAppID 不能为空")
	}
	for _, ch := range toastAppID {
		if ch < 0x20 || ch == '\\' || ch == '/' {
			t.Fatalf("toastAppID 含非法字符：%q", toastAppID)
		}
	}
}
