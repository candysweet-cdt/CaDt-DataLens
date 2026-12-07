// mcp_image_test.go：MCP 图像结果落地的三态（未注入 / 成功 / 失败）。
// 背景：桌面控制的 Screenshot / Snapshot(use_vision=True) 返回的是 image content，
// 模型只能收文本——必须落地成文件 + 给路径，模型才能用 read_image 真看到画面。
package mcp

import (
	"encoding/base64"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestFormatImageContent(t *testing.T) {
	// saver 随 Deps 注入，每个阶段换一个 client 实例（不再改包级变量）。
	withSaver := func(saver func(string, []byte) (string, error)) *mcpClient {
		return &mcpClient{deps: Deps{ImageSaver: saver}}
	}

	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))

	// ① saver 返回空路径（存不了）：退化为占位，但必须说清「看不到画面」
	got := withSaver(func(string, []byte) (string, error) { return "", nil }).
		formatImageContent("image/png", payload)
	if !strings.Contains(got, "image/png") || !strings.Contains(got, "无法查看画面") {
		t.Fatalf("未落地时应给出占位并说明无法查看，实际：%q", got)
	}

	// ② 落地成功：文本里必须有绝对路径 + read_image 指路
	got = withSaver(func(mime string, data []byte) (string, error) {
		if mime != "image/png" || string(data) != "fake-png-bytes" {
			t.Fatalf("saver 收到的参数不对：mime=%q data=%q", mime, data)
		}
		return `C://Temp//shot.png`, nil
	}).formatImageContent("image/png", payload)
	if !strings.Contains(got, `C://Temp//shot.png`) || !strings.Contains(got, "read_image") {
		t.Fatalf("成功落地时必须给出路径与 read_image 指路，实际：%q", got)
	}

	// ③ saver 报错：回退占位，不能把错误当成功
	got = withSaver(func(string, []byte) (string, error) { return "", errors.New("disk full") }).
		formatImageContent("image/png", payload)
	if strings.Contains(got, "read_image") || !strings.Contains(got, "无法查看画面") {
		t.Fatalf("落地失败时必须回退占位，实际：%q", got)
	}

	// ④ base64 坏 / 空内容
	bad := withSaver(func(string, []byte) (string, error) { return `C://x.png`, nil })
	if got := bad.formatImageContent("image/png", "!!!not-base64!!!"); strings.Contains(got, "read_image") {
		t.Fatalf("坏 base64 不该当成功，实际：%q", got)
	}
	if got := bad.formatImageContent("image/png", ""); !strings.Contains(got, "内容为空") {
		t.Fatalf("空内容应明确说明，实际：%q", got)
	}
}

func TestImageRefToModel(t *testing.T) {
	cases := []struct {
		name string
		ref  *ImageRef
		want bool
	}{
		{"没有图", nil, false},
		{"png", &ImageRef{Mime: "image/png", Bytes: 1024}, true},
		{"webp", &ImageRef{Mime: "image/webp", Bytes: 1024}, true},
		{"超过单图预算", &ImageRef{Mime: "image/png", Bytes: mcpImageToModelMaxBytes + 1}, false},
		{"预算边界", &ImageRef{Mime: "image/png", Bytes: mcpImageToModelMaxBytes}, true},
		{"音频不进对话", &ImageRef{Mime: "audio/wav", Bytes: 10}, false},
		{"mime 为空", &ImageRef{Bytes: 10}, false},
	}
	for _, c := range cases {
		if got := imageRefToModel(c.ref); got != c.want {
			t.Errorf("%s：imageRefToModel = %v，应为 %v", c.name, got, c.want)
		}
	}
}

func TestSaveImageContentRef(t *testing.T) {
	client := &mcpClient{deps: Deps{ImageSaver: func(string, []byte) (string, error) {
		return `C:\Temp\shot.png`, nil
	}}}
	text, ref := client.saveImageContent("image/png", base64.StdEncoding.EncodeToString([]byte("png")))
	// 落地成功：引用与文本提示说的是同一个文件，Note 就是文本里那一条的原文
	if ref == nil || ref.Path != `C:\Temp\shot.png` || ref.Mime != "image/png" || ref.Bytes != 3 {
		t.Fatalf("落地成功的引用不对：%+v", ref)
	}
	if ref.Note != text || !strings.Contains(text, ref.Path) {
		t.Fatalf("Note 应是文本里那条提示的原文：text=%q note=%q", text, ref.Note)
	}
	// 没落地成功（内容为空 / saver 报错）：只有占位文本，没有引用
	for _, payload := range []string{"", base64.StdEncoding.EncodeToString([]byte("x")) + "!!"} {
		if _, ref := client.saveImageContent("image/png", payload); ref != nil {
			t.Fatalf("没落地成功时不该有引用：%+v", ref)
		}
	}
	failing := &mcpClient{deps: Deps{ImageSaver: func(string, []byte) (string, error) {
		return "", errors.New("disk full")
	}}}
	if _, ref := failing.saveImageContent("image/png", base64.StdEncoding.EncodeToString([]byte("png"))); ref != nil {
		t.Fatalf("saver 报错时不该有引用：%+v", ref)
	}
}

func TestSaveMCPImageWritesFile(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMP", dir)
	t.Setenv("TEMP", dir)
	// os.TempDir 在 Windows 上读 TMP/TEMP；两处都设，避免平台差异让测试落到真临时目录
	path, err := DefaultImageSaver("image/png", []byte("png"))
	if err != nil {
		t.Fatalf("DefaultImageSaver 失败：%v", err)
	}
	defer os.Remove(path)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("回读失败：%v", err)
	}
	if string(data) != "png" {
		t.Fatalf("内容不符：%q", data)
	}
	if !strings.HasSuffix(path, ".png") {
		t.Fatalf("扩展名应来自 mime，实际：%q", path)
	}
	// 空内容直接报错（上游 save_path 同款语义：没有图就不写文件）
	if _, err := DefaultImageSaver("image/png", nil); err == nil {
		t.Fatal("空内容应返回错误")
	}
}
