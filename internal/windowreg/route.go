// route.go：为第二实例收到的文件查找归属工作区窗口。
package windowreg

import (
	"os"
	"path/filepath"
)

// RouteWindowForPath 返回包含目标文件的最深工作区的主窗口名。
// 目录目标或没有匹配的工作区返回空串，由宿主投递给主窗口。
// 不存在的路径按文件处理，以便打开失败时也由归属窗口显示错误。
func (r *Registry[W]) RouteWindowForPath(path string) string {
	if info, err := os.Stat(path); err == nil && info.IsDir() {
		return ""
	}
	dir := PathKey(filepath.Dir(path))
	for dir != "" {
		if st := r.FindByWorkspace(dir, ""); st != nil {
			return st.Name()
		}
		parent := PathKey(filepath.Dir(dir))
		if parent == dir {
			return ""
		}
		dir = parent
	}
	return ""
}
