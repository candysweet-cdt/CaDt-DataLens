//go:build !windows

package clipboard

// clipboard_files_other.go：非 Windows 没有系统文件剪贴板。
//   - SetFiles 明确报不支持（前端据此静默回退纯内存态，与改前行为一致）；
//   - Files 返回空列表，等同于「外部没有文件」。

// SetFiles 在非 Windows 上不支持：返回 ErrUnsupported。
func SetFiles(paths []string, cut bool) error {
	return ErrUnsupported
}

// Files 在非 Windows 上恒为空列表。
func Files() (ClipboardFiles, error) {
	return ClipboardFiles{}, nil
}
