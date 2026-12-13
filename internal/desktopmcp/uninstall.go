// 卸载仅清理应用释放的 wheel。uv、解释器、共享下载缓存由用户管理。
// 路径从宿主数据根推导，不接受前端提供的文件名。
package desktopmcp

import (
	"datalens/internal/mcp"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

func ManagedDesktopPython(command string, args []string) bool {
	if !strings.EqualFold(command, "uvx") && !strings.EqualFold(command, "uvx.exe") {
		return false
	}
	if len(args) < 3 || args[0] != "--from" || args[2] != "windows-mcp" {
		return false
	}
	return args[1] == "windows-mcp" || strings.HasPrefix(args[1], "windows-mcp==") || isOurConfig(mcp.MCPServerConfig{Args: args[:2]})
}

func RemoveDesktopPython(detach func() error) error {
	desktopInstall.mu.Lock()
	defer desktopInstall.mu.Unlock()
	if desktopInstall.running {
		return errors.New("请等待 Python 安装完成")
	}
	if rootDir() == "" {
		return errors.New("无法定位桌面组件目录")
	}
	if err := detach(); err != nil {
		return err
	}
	desktopInstall.done = false
	desktopInstall.failed = false
	desktopInstall.errText = ""
	desktopInstall.progress = Progress{}
	root, err := os.OpenRoot(rootDir())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	const dir = "builtin-desktop-mcp"
	entries, err := fs.ReadDir(root.FS(), dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		version := entry.Name()
		if !entry.IsDir() || version == "" || strings.Trim(version, "0123456789.+p") != "" {
			continue
		}
		file := filepath.Join(dir, version, "windows_mcp-"+version+"-py3-none-any.whl")
		info, e := root.Lstat(file)
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return e
		}
		if !info.Mode().IsRegular() {
			return errors.New("组件路径异常，已跳过删除")
		}
		if e = root.Remove(file); e != nil {
			return e
		}
	}
	return nil
}
