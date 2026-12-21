package mcpbridge

// workspace_data_test.go：落盘产物的落点分类。
//
// A 类（.cadt/gen/ 下的工作区私有数据）跟随工作区数据根；B 类（saveTo 指向项目内
// 其它位置）留在主目录。容器必须落在应用数据根的 workspaces 之下，否则拒绝。

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"datalens/internal/aigen"
	"datalens/internal/appdata"
)

// appDataContainer 造一个合法的外置数据容器（<应用数据根>/workspaces/<id>）。
func appDataContainer(t *testing.T) string {
	t.Helper()
	t.Setenv("AppData", t.TempDir())
	return filepath.Join(appdata.Root(), "workspaces", "ws-0123456789abcdef0123456789abcdef")
}

// TestResolveSaveTargetModes 表驱动：项目内模式路径逐字不变，外置模式跟随数据根。
func TestResolveSaveTargetModes(t *testing.T) {
	container := appDataContainer(t)
	workspace := t.TempDir()
	month := time.Now().Format("2006-01")

	cases := []struct {
		name      string
		container string
		saveTo    string
		wantDir   string
		wantFile  string
		wantErr   bool
	}{
		{
			name: "项目内模式缺省目录", saveTo: "",
			wantDir: filepath.Join(workspace, ".cadt", "gen", "tts", month),
		},
		{
			name: "项目内模式模板目录", saveTo: "{{workspace}}/.cadt/gen/tts/",
			wantDir: filepath.Join(workspace, ".cadt", "gen", "tts"),
		},
		{
			name: "外置模式缺省目录", container: container, saveTo: "",
			wantDir: filepath.Join(container, ".cadt", "gen", "tts", month),
		},
		{
			name: "外置模式模板目录", container: container, saveTo: "{{workspace}}/.cadt/gen/tts/",
			wantDir: filepath.Join(container, ".cadt", "gen", "tts"),
		},
		{
			name: "外置模式 B 类路径留在主目录", container: container, saveTo: "{{workspace}}/out/x.bin",
			wantDir: filepath.Join(workspace, "out"), wantFile: "x.bin",
		},
		{
			name: "项目内模式 B 类路径留在主目录", saveTo: "{{workspace}}/out/x.bin",
			wantDir: filepath.Join(workspace, "out"), wantFile: "x.bin",
		},
		{
			name: "容器不在应用数据目录内", container: filepath.Join(workspace, "evil"), saveTo: "",
			wantErr: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := map[string]any{"workspace": workspace}
			if tc.container != "" {
				args[dataContainerArg] = tc.container
			}
			dir, file, err := resolveSaveTarget(args, tc.saveTo, "tts")
			if tc.wantErr {
				if err == nil {
					t.Fatalf("非法容器必须报错，得到 %q", dir)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if dir != tc.wantDir || file != tc.wantFile {
				t.Fatalf("落盘目标=%q/%q want %q/%q", dir, file, tc.wantDir, tc.wantFile)
			}
		})
	}
}

// TestSaveBinaryFollowsDataRoot binary 产物落进外置数据根，主目录里不产生 .cadt。
func TestSaveBinaryFollowsDataRoot(t *testing.T) {
	container := appDataContainer(t)
	workspace := t.TempDir()
	args := map[string]any{"workspace": workspace, dataContainerArg: container}
	tool := Tool{Kind: "tts", SaveTo: "{{workspace}}/.cadt/gen/tts/"}

	payload, err := saveBinary(tool, aigen.HTTPResult{Body: "audio", ContentType: "audio/mpeg"}, args)
	if err != nil {
		t.Fatal(err)
	}
	if len(payload.Files) != 1 {
		t.Fatalf("应落一个产物：%+v", payload)
	}
	got := payload.Files[0].Path
	if !strings.HasPrefix(got, filepath.Join(container, ".cadt", "gen", "tts")) {
		t.Fatalf("产物应落在外置数据根，实际 %q", got)
	}
	if _, err := os.Stat(got); err != nil {
		t.Fatalf("产物未落盘：%v", err)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("主目录里不该出现 .cadt（stat err=%v）", err)
	}
}

// TestSaveProductsFollowsDataRoot products 产物（缺省 outputPath）落进外置数据根。
func TestSaveProductsFollowsDataRoot(t *testing.T) {
	container := appDataContainer(t)
	workspace := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("v"))
	}))
	defer srv.Close()

	args := map[string]any{"workspace": workspace, dataContainerArg: container}
	tool := Tool{Kind: "video", ProductsPath: "results.videos", ProductURL: "url"}
	body := "{\"results\":{\"videos\":[{\"url\":\"" + srv.URL + "/file.mp4\"}]}}"

	payload, err := saveProducts(Config{}, tool, aigen.HTTPResult{Body: body}, args, srv.URL, nil, "test")
	if err != nil {
		t.Fatal(err)
	}
	if len(payload.Files) != 1 {
		t.Fatalf("应落一个产物：%+v", payload)
	}
	got := payload.Files[0].Path
	if !strings.HasPrefix(got, filepath.Join(container, ".cadt", "gen", "video")) {
		t.Fatalf("产物应落在外置数据根，实际 %q", got)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("主目录里不该出现 .cadt（stat err=%v）", err)
	}
}

// TestDataContainerOfRejectsOutside 非应用数据目录的容器一律拒绝（模型不能借它乱写）。
func TestDataContainerOfRejectsOutside(t *testing.T) {
	appDataContainer(t)
	cases := []struct {
		name      string
		container string
		wantErr   bool
	}{
		{"空容器（项目内模式）", "", false},
		{"应用数据目录之外", filepath.Join(t.TempDir(), "elsewhere"), true},
		{"应用数据根本身（不是 workspaces 之下）", appdata.Root(), true},
		{"相对路径", "relative/dir", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := map[string]any{}
			if tc.container != "" {
				args[dataContainerArg] = tc.container
			}
			_, err := dataContainerOf(args)
			if tc.wantErr && err == nil {
				t.Fatalf("容器 %q 必须被拒绝", tc.container)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("容器 %q 不该被拒：%v", tc.container, err)
			}
		})
	}
}
