package steward

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"datalens/internal/aitransport"
)

// Pin the permission document alongside directory identity. A cached decision from
// another window is not the target's policy; changing the document invalidates the grant.
func readRules(d *os.Root) (json.RawMessage, error) {
	const name = ".cadt/permissions.json"
	f, err := d.Open(name)
	if errors.Is(err, fs.ErrNotExist) {
		return json.RawMessage("{}"), nil
	}
	if err != nil {
		return nil, errors.New("无法读取项目权限，未授权")
	}
	defer f.Close()
	if st, e := f.Stat(); e != nil || !st.Mode().IsRegular() {
		return nil, errors.New("项目权限不是普通文件")
	}
	raw, err := io.ReadAll(io.LimitReader(f, (256<<10)+1))
	raw = bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf})
	var rules map[string]any
	if err != nil || len(raw) > 256<<10 || json.Unmarshal(raw, &rules) != nil || rules == nil {
		return nil, errors.New("项目权限文件无效")
	}
	return raw, nil
}
func checkedPolicy(g grant, call aitransport.ToolCall) (json.RawMessage, error) {
	if isGlobalGrant(g) {
		return checkedGlobalPolicy(g, call)
	}
	d, err := os.OpenRoot(g.Root)
	if err != nil {
		return nil, errors.New("无法打开目标项目")
	}
	defer d.Close()
	root, err := d.Open(".")
	if err != nil {
		return nil, err
	}
	defer root.Close()
	id, err := directoryIdentity(root)
	if err != nil {
		return nil, err
	}
	raw, err := readRules(d)
	if err != nil || digest(g.Root, id, raw) != g.Version {
		return nil, errors.New("项目根或规则已变化，请重新确认目标")
	}
	var args map[string]any
	if json.Unmarshal([]byte(call.Arguments), &args) != nil {
		return nil, errors.New("无效工具参数")
	}
	if call.Name == "app_control" {
		params, _ := args["params"].(map[string]any)
		if target, ok := params["target"].(string); ok && target != "" {
			if err = checkPath(g.Root, d, target); err != nil {
				return nil, err
			}
		}
		args = params
	}
	for _, key := range []string{"path", "paths", "filePath", "file", "cwd", "workdir", "workspace", "root", "dir", "sourcePath", "targetPath", "destinationPath", "directory", "outputPath"} {
		switch value := args[key].(type) {
		case string:
			if err = checkPath(g.Root, d, value); err != nil {
				return nil, err
			}
		case []any:
			for _, v := range value {
				if p, ok := v.(string); ok {
					if err = checkPath(g.Root, d, p); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	return raw, nil
}
func checkPath(root string, d *os.Root, p string) error {
	if p == "" || strings.HasPrefix(p, "https://") || strings.HasPrefix(p, "http://") {
		return nil
	}
	if filepath.IsAbs(p) {
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return errors.New("路径不属于该项目")
		}
		p = rel
	}
	if !filepath.IsLocal(p) || strings.Contains(p, ":") {
		return errors.New("操作路径超出已选目标")
	}
	part := "."
	for _, s := range strings.Split(filepath.Clean(p), string(filepath.Separator)) {
		part = filepath.Join(part, s)
		st, err := d.Lstat(part)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil || st.Mode()&fs.ModeSymlink != 0 {
			return errors.New("操作路径不可用或通过链接跳转")
		}
		if part != "." && st.IsDir() {
			if _, e := d.Lstat(filepath.Join(part, ".git")); e == nil || !errors.Is(e, fs.ErrNotExist) {
				return errors.New("目标包含嵌套仓库，请单独授权")
			}
		}
	}
	return nil
}
