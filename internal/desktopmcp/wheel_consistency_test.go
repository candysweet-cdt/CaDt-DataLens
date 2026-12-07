package desktopmcp

// wheel_consistency_test.go：overlay 源文件、重打包产物、NOTICE 与 Go 常量必须指向同一份东西。
// 这几处靠人工同步（docs/mcp-desktop/NOTICE.md 的维护约定），漏一步都不会编译失败：
//   - 改了 overlay 没重打包 —— 内嵌的还是旧行为，而单测测的是 overlay，照样全绿；
//   - 版本号升了没删旧 wheel、go:embed 没跟着改 —— 悄悄内嵌上一版产物；
//   - NOTICE 的 sha256 没更新 —— 分发出去的内容无法核对。
// 这里把三种遗漏变成红灯。只读仓库文件，不起进程、不碰网络。

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// repoFile 读仓库根下的文本文件（go test 的 cwd 是包目录，所以从 ../.. 起算）。
func repoFile(t *testing.T, relative ...string) string {
	t.Helper()
	path := filepath.Join(append([]string{"..", ".."}, relative...)...)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读不到仓库文件 %s：%v（go test 必须在该包目录下运行）", filepath.Join(relative...), err)
	}
	return string(data)
}

func TestWheelMatchesOverlay(t *testing.T) {
	path := filepath.Join("..", "..", "docs", "mcp-desktop", WheelName)
	archive, err := zip.OpenReader(path)
	if err != nil {
		t.Fatalf("打不开内嵌 wheel %s：%v", WheelName, err)
	}
	defer archive.Close()

	entries := map[string]*zip.File{}
	for _, file := range archive.File {
		entries[file.Name] = file
	}

	distInfo := "windows_mcp-" + Version + ".dist-info"
	readEntry := func(name string) []byte {
		t.Helper()
		file, ok := entries[name]
		if !ok {
			t.Fatalf("wheel 里缺少 %s", name)
		}
		reader, err := file.Open()
		if err != nil {
			t.Fatalf("读不了 wheel 条目 %s：%v", name, err)
		}
		defer reader.Close()
		data := new(bytes.Buffer)
		if _, err := data.ReadFrom(reader); err != nil {
			t.Fatalf("读不了 wheel 条目 %s：%v", name, err)
		}
		return data.Bytes()
	}

	metadata := string(readEntry(distInfo + "/METADATA"))
	if !strings.Contains("\n"+metadata, "\nVersion: "+Version+"\n") {
		t.Errorf("wheel METADATA 的 Version 行不是 %q", Version)
	}
	for name := range entries {
		if strings.HasSuffix(name, "/METADATA") && strings.HasSuffix(name, ".dist-info/METADATA") &&
			!strings.HasPrefix(name, distInfo+"/") {
			t.Errorf("wheel 里有别的版本的 dist-info：%s", name)
		}
	}

	// RECORD 里每个 overlay 条目的 sha256 要对得上（重算过，不是手改的 wheel）。
	record := map[string]string{}
	for _, line := range strings.Split(string(readEntry(distInfo+"/RECORD")), "\n") {
		parts := strings.Split(line, ",")
		if len(parts) >= 3 {
			record[parts[0]] = parts[1]
		}
	}

	overlayDir := filepath.Join("..", "..", "docs", "mcp-desktop", "overlay")
	checked := 0
	err = filepath.WalkDir(overlayDir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(path, ".py") {
			return nil
		}
		checked++
		relative, err := filepath.Rel(overlayDir, path)
		if err != nil {
			return err
		}
		// overlay/ 下就是 wheel 内的目录结构（overlay/windows_mcp/…），相对路径即 wheel 内路径。
		name := filepath.ToSlash(relative)
		packed, ok := entries[name]
		if !ok {
			t.Errorf("%s 不在 wheel 里：改了 overlay 要重打包（tools/pack-desktop-wheel.py）", name)
			return nil
		}
		source, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		inWheel := readEntry(name)
		if !bytes.Equal(source, inWheel) {
			t.Errorf("wheel 里的 %s 与 overlay 源文件不一致：改了 overlay 要重打包（tools/pack-desktop-wheel.py）并更新 NOTICE 的 sha256", name)
		}
		sum := sha256.Sum256(inWheel)
		want := "sha256=" + base64.RawURLEncoding.EncodeToString(sum[:])
		if got := record[name]; got != want {
			t.Errorf("wheel RECORD 里 %s 的校验值是 %q，应为 %q", name, got, want)
		}
		if packed.UncompressedSize64 != uint64(len(inWheel)) {
			t.Errorf("wheel 条目 %s 的长度与内容不符", name)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("遍历 overlay 失败：%v", err)
	}
	if checked == 0 {
		t.Fatal("没找到 overlay 源文件")
	}
}

func TestWheelVersionWiredEverywhere(t *testing.T) {
	wheel, err := os.ReadFile(filepath.Join("..", "..", "docs", "mcp-desktop", WheelName))
	if err != nil {
		t.Fatalf("读不到内嵌 wheel %s：%v", WheelName, err)
	}
	sum := sha256.Sum256(wheel)
	sha := hex.EncodeToString(sum[:])

	notice := repoFile(t, "docs", "mcp-desktop", "NOTICE.md")
	for _, want := range []string{WheelName, sha, Version} {
		if !strings.Contains(notice, want) {
			t.Errorf("NOTICE.md 里找不到 %q：版本号与 sha256 要随重打包一起更新", want)
		}
	}

	// 目录里只能有一个发行产物：旧版本的 wheel 留着，go:embed 就可能悄悄内嵌上一版。
	wheels, err := filepath.Glob(filepath.Join("..", "..", "docs", "mcp-desktop", "*.whl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range wheels {
		if filepath.Base(path) != WheelName {
			t.Errorf("docs/mcp-desktop 下有旧版本的 wheel：%s（只留当前版本）", filepath.Base(path))
		}
	}

	pack := repoFile(t, "tools", "pack-desktop-wheel.py")
	if !strings.Contains(pack, `LOCAL_VERSION = "`+Version+`"`) {
		t.Errorf("tools/pack-desktop-wheel.py 的 LOCAL_VERSION 不是 %q", Version)
	}
	if !strings.Contains(pack, WheelName) {
		t.Errorf("tools/pack-desktop-wheel.py 的产物名不是 %q", WheelName)
	}

	embed := repoFile(t, "embed_assets.go")
	if !strings.Contains(embed, "//go:embed docs/mcp-desktop/"+WheelName+"\n") {
		t.Errorf("embed_assets.go 的 go:embed 路径没有指向 %s", WheelName)
	}
}
