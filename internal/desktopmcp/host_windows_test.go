//go:build windows && desktop_e2e

// 仅供 bench_model.py --host 使用的宿主测试。子进程运行同一测试二进制，
// 走产品的配置、工具路由、Worker 和附图链，所有文件限制在测试临时目录。
package desktopmcp

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"datalens/internal/mcp"
	"datalens/internal/toolsettings"
	"desktopprobe/engine"
)

func TestMain(m *testing.M) {
	if len(os.Args) == 2 && os.Args[1] == "--desktop-worker" {
		if err := engine.RunDesktopWorker(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(m.Run())
}

func TestDesktopStandbyCatalog(t *testing.T) {
	var names []string
	for _, tool := range workerCatalog() {
		names = append(names, tool.Name)
	}
	row, err := WorkerConfig(names)
	if err != nil {
		t.Fatal(err)
	}
	enabled := true
	row.Enabled = &enabled
	client := mcp.NewClient(mcp.Deps{DesktopSchema: engine.DesktopWorkerSchema, ReadSources: func() (mcp.MCPConfig, error) {
		return mcp.MCPConfig{DesktopGo: true, MCPServers: map[string]mcp.MCPServerConfig{ServerName: row}}, nil
	}})
	if err := mcp.InitClient(client, nil); err != nil {
		t.Fatal(err)
	}
	defer mcp.CloseClient(client)
	list, err := client.MCPListServerTools(ServerName)
	if err != nil || len(list) != len(names) {
		t.Fatal(len(list), err)
	}
	snap := client.MCPSnapshot()
	if len(snap.Servers) != 1 || snap.Servers[0].State != "standby" || snap.Servers[0].ToolCount != len(names) {
		t.Fatal(snap.Servers)
	}
}

func TestDesktopHost(t *testing.T) {
	variant := os.Getenv("CADT_E2E_DESKTOP")
	if variant != "go" && variant != "python" {
		t.Skip("由桌面验收台启动")
	}
	root := t.TempDir()
	previous := testRootOverride
	testRootOverride = root
	defer func() { testRootOverride = previous }()
	reader := toolsettings.RuntimeReader(toolsettings.New(toolsettings.Deps{Root: func() string { return root }, DesktopWorker: WorkerConfig}))
	var image []byte
	client := mcp.NewClient(mcp.Deps{DesktopSchema: engine.DesktopWorkerSchema, ReadSources: reader.MCPServers, WriteSources: reader.MCPServersSave, ImageToModel: ImageToModel,
		ImageSaver: func(mime string, data []byte) (string, error) {
			if mime != "image/png" {
				return "", fmt.Errorf("unexpected image type")
			}
			image = data
			return filepath.Join(root, "fixture.png"), nil
		}})
	if err := mcp.InitClient(client, nil); err != nil {
		t.Fatal(err)
	}
	defer mcp.CloseClient(client)
	if variant == "go" {
		if err := client.MCPWriteConfig(mcp.MCPConfig{DesktopEdit: "go"}); err != nil {
			t.Fatal(err)
		}
		cfg, err := client.MCPGetConfig()
		if err != nil {
			t.Fatal(err)
		}
		row := cfg.MCPServers[ServerName]
		enabled := true
		row.Enabled = &enabled
		row.EnabledTools = []string{"Observe", "Act", "Screenshot"}
		if os.Getenv("CADT_E2E_READONLY") == "1" {
			row.EnabledTools = []string{"Snapshot", "Find", "ControlStatus"}
		}
		cfg.MCPServers[ServerName] = row
		cfg.DesktopEdit = "update"
		if err = client.MCPWriteConfig(cfg); err != nil {
			t.Fatal(err)
		}
		if err = client.MCPDesktopControl("fixture", true); err != nil {
			t.Fatal(err)
		}
	} else {
		data, err := os.ReadFile(os.Getenv("CADT_E2E_WHEEL"))
		if err != nil {
			t.Fatal(err)
		}
		if err = os.MkdirAll(WheelDir(), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(WheelPath(), data, 0600); err != nil {
			t.Fatal(err)
		}
		row := ServerConfig(WheelPath())
		row.Args = append([]string{"--offline"}, row.Args...)
		row.Env["WINDOWS_MCP_SCREENSHOT_SCALE"] = "1.0"
		row.EnabledTools = []string{"Snapshot", "Find", "Screenshot"}
		if os.Getenv("CADT_E2E_READONLY") == "1" {
			row.EnabledTools = []string{"Snapshot", "Find", "ControlStatus"}
		}
		if err = client.MCPWriteConfig(mcp.MCPConfig{MCPServers: map[string]mcp.MCPServerConfig{ServerName: row}}); err != nil {
			t.Fatal(err)
		}
	}
	enc := json.NewEncoder(os.Stdout)
	deadline := time.Now().Add(45 * time.Second)
	for {
		snap := client.MCPSnapshot()
		if len(snap.Servers) == 1 && snap.Servers[0].State == "connected" {
			if snap.Servers[0].ToolCount != 3 {
				t.Fatal("unexpected tool count")
			}
			if err := enc.Encode(snap.Servers[0].Tools); err != nil {
				t.Fatal(err)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("desktop connection timeout", snap.Servers)
		}
		time.Sleep(100 * time.Millisecond)
	}
	scan := bufio.NewScanner(os.Stdin)
	for scan.Scan() {
		var req struct {
			Name string
			Args map[string]any
		}
		if err := json.Unmarshal(scan.Bytes(), &req); err != nil || req.Args == nil {
			t.Fatal("invalid request")
		}
		req.Args["__cadtDesktopSession"] = "fixture"
		raw, err := json.Marshal(req.Args)
		if err != nil {
			t.Fatal(err)
		}
		image = nil
		result, err := client.MCPCallTool(req.Name, string(raw))
		if err != nil {
			t.Fatal(err)
		}
		if result.Image == nil {
			image = nil
		}
		if err = enc.Encode(map[string]any{"text": result.Text, "isError": result.IsError, "png": image}); err != nil {
			t.Fatal(err)
		}
	}
	if err := scan.Err(); err != nil {
		t.Fatal(err)
	}
}
