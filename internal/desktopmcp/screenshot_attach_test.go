package desktopmcp

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"datalens/internal/mcp"
)

func TestImageToModel(t *testing.T) {
	// isOurConfig 看的是「--from 指向释放根下的 wheel」，释放根指到临时目录，不碰真实数据目录。
	dir := t.TempDir()
	prevRoot := testRootOverride
	testRootOverride = dir
	t.Cleanup(func() { testRootOverride = prevRoot })

	ours := mcp.MCPServerConfig{Command: "uvx", Args: []string{
		"--from", filepath.Join(dir, "builtin-desktop-mcp", Version, WheelName), "windows-mcp", "serve", "--no-control"}}
	pypi := mcp.MCPServerConfig{Command: "uvx", Args: []string{"--from", "windows-mcp", "windows-mcp", "serve"}}

	cases := []struct {
		name string
		cfg  mcp.MCPServerConfig
		tool string
		args string
		want bool
	}{
		{"内置 Screenshot 附图", ours, "Screenshot", `{}`, true},
		{"内置 Snapshot 附图", ours, "Snapshot", `{"window":"记事本"}`, true},
		{"带 save_path 是存文件，不附图", ours, "Screenshot", `{"save_path":"D:\\shots\\a.png"}`, false},
		{"save_path 空串等同没传", ours, "Snapshot", `{"save_path":""}`, true},
		{"save_path 只有空白等同没传", ours, "Snapshot", `{"save_path":"  "}`, true},
		{"Find 不是看画面", ours, "Find", `{"query":"确定"}`, false},
		{"用户自备的 windows-mcp 不附图", pypi, "Screenshot", `{}`, false},
		{"参数不是对象时按没传 save_path 处理", ours, "Screenshot", `[1,2]`, true},
		{"参数为空", ours, "Screenshot", ``, true},
	}
	for _, c := range cases {
		var args json.RawMessage
		if c.args != "" {
			args = json.RawMessage(c.args)
		}
		if got := ImageToModel(c.cfg, c.tool, args); got != c.want {
			t.Errorf("%s：ImageToModel = %v， want %v", c.name, got, c.want)
		}
	}
}
