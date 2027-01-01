// 回合受控写入：权限归属只认会话租约，写入只认已审批的绝对路径和版本条件。
// 审阅可选，只观察原子保存的回执；没有任何重写、换路径或重新授权的分支。
package sessionstore

import (
	"context"
	"datalens/internal/fileio"
	"path/filepath"
)

type TurnFileWrite struct {
	Session  string `json:"session"`
	Stamp    string `json:"stamp"`
	OpID     string `json:"opId"`
	Path     string `json:"path"`
	Content  string `json:"content"`
	EOL      string `json:"eol"`
	BOM      bool   `json:"bom"`
	Encoding string `json:"encoding"`
	Expected string `json:"expected"`
	Absent   bool   `json:"absent"`
	// 仅用于审阅。不能从这里拼装或替换实际写入路径。
	Workspace string `json:"workspace"`
	Turn      string `json:"turn"`
	Rel       string `json:"rel"`
}

type TurnFileResult struct {
	Saved       *fileio.SaveFileResult `json:"saved,omitempty"`
	Rejected    string                 `json:"rejected,omitempty"`
	ReviewToken string                 `json:"reviewToken,omitempty"`
	Captured    bool                   `json:"captured,omitempty"`
}

func claimTurnWrite(w *TurnFileWrite, owner string) (*sessionLeaseEntry, string) {
	sessionLeaseMu.Lock()
	defer sessionLeaseMu.Unlock()
	lease := sessionLeases[w.Session]
	if owner == "" || lease == nil || lease.holders[owner] <= 0 || w.Stamp == "" || lease.writeStamp != w.Stamp {
		return nil, "会话写权已失效，未执行写入。"
	}
	if _, dup := lease.writeOps[w.OpID]; dup {
		return nil, "同一写入已提交，不重复执行。"
	}
	lease.writeOps[w.OpID] = struct{}{}
	lease.holders[owner]++
	return lease, ""
}

func ownsTurnLease(lease *sessionLeaseEntry, session, owner string) bool {
	sessionLeaseMu.Lock()
	defer sessionLeaseMu.Unlock()
	return sessionLeases[session] == lease && lease.holders[owner] > 0
}

// AISaveFileChecked 只在确定未进入文件写入时返回 rejected。调用异常一律不重试。
func (s *Service) AISaveFileChecked(ctx context.Context, w TurnFileWrite) (TurnFileResult, error) {
	if !filepath.IsAbs(w.Path) || !reviewTokenID(w.OpID) || w.Absent != (w.Expected == "") {
		return TurnFileResult{Rejected: "缺少目标路径、操作标识或磁盘版本，未执行写入。"}, nil
	}
	owner := s.owner(ctx)
	lease, denied := claimTurnWrite(&w, owner)
	if denied != "" {
		return TurnFileResult{Rejected: denied}, nil
	}
	defer releaseLeaseEntry(w.Session, owner, lease)
	valid := func() bool { return ctx.Err() == nil && ownsTurnLease(lease, w.Session, owner) }
	observer := s.observeTurnWrite(ctx, &w, lease)
	saved, receipt, err := fileio.SaveTurnText(fileio.CheckedTextWrite{
		Path: w.Path, Content: w.Content, EOL: w.EOL, BOM: w.BOM, Encoding: w.Encoding,
		Expected: w.Expected, Absent: w.Absent, Observe: observer != nil,
	}, valid)
	result := TurnFileResult{Saved: saved}
	if observer != nil {
		result.ReviewToken = observer.token
		result.Captured = s.recordTurnWrite(observer, &w, receipt)
	}
	return result, err
}
