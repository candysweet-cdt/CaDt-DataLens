//go:build !windows

package clipboard

// clipboard_files_other.go：非 Windows 没有系统文件剪贴板。
//   - SetFiles 静默 no-op 并返回 nil（应用内内存剪贴板仍可用）；若报 ErrUnsupported，
//     前端会把「平台不支持」误报成「复制到系统剪贴板失败」的错误提示；
//   - Files 返回空列表，等同于「外部没有文件」，粘贴自然回退内存态。

// SetFiles 在非 Windows 上是空操作：返回 nil，让前端当作写入成功（实际无系统剪贴板），
// 粘贴时 ReadClipboardFiles 恒返回空列表，自动回退应用内内存态。
func SetFiles(paths []string, cut bool) error {
	return nil
}

// Files 在非 Windows 上恒为空列表。
func Files() (ClipboardFiles, error) {
	return ClipboardFiles{}, nil
}
