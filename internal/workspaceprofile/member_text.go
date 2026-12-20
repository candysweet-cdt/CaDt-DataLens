package workspaceprofile

import "errors"

const memberReadMaxBytes = 1 << 20

var ErrMemberReadUnavailable = errors.New("当前平台暂不支持安全的工作区成员文本预览")

// MemberText never carries a native filesystem path or a write proof.
type MemberText struct {
	Reference
	Revision  int    `json:"revision"`
	Text      string `json:"text"`
	ByteCount int    `json:"byteCount"`
}
