package fsops

// 文件属性：属性对话框与 AI 路径校验用的只读元信息。

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
)

// ErrPathNotFound 表示路径确定不存在（区别于权限/IO/瞬时错误）。
// 调用方按 "path-not-found:" 前缀识别：隔离区登记自愈只允许在「明确不存在」时清空，
// 其它错误一律当「暂时读不到」，绝不当删除（2026-12-01 事故：一次 stat 失败把会话的
// 隔离区归属永久写没了，目录其实还好端端在）。
var ErrPathNotFound = errors.New("path-not-found: 路径不存在")

// PathInfo 是属性对话框与 AI 路径校验共用的只读元信息快照。
// Modified 用 Unix 毫秒（前端直接 new Date(ms)）；ReadOnly 由写位判断，不反映 ACL。
type PathInfo struct {
	Path     string `json:"path"`
	Name     string `json:"name"`
	IsDir    bool   `json:"isDir"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"`
	ReadOnly bool   `json:"readOnly"`
}

// GetPathInfo 返回文件属性对话框需要的信息；修改时间为 Unix 毫秒。
// 路径不存在时返回 ErrPathNotFound（可 errors.Is 判定），其它错误原样上抛。
func (f *FS) GetPathInfo(path string) (*PathInfo, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, fmt.Errorf("%w: 没有文件路径", ErrPathNotFound)
	}
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, fmt.Errorf("%w: %v", ErrPathNotFound, err)
		}
		return nil, err
	}
	return &PathInfo{
		Path:     path,
		Name:     info.Name(),
		IsDir:    info.IsDir(),
		Size:     info.Size(),
		Modified: info.ModTime().UnixMilli(),
		ReadOnly: info.Mode().Perm()&0o200 == 0,
	}, nil
}
