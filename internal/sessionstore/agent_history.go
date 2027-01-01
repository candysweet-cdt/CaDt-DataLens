// 子代理执行记录独立于续跑快照，随根会话删除。每次只追加新事件，
// 小索引的原子替换是提交点；未提交的尾巴既不显示也不会在下一次写入时复活。
package sessionstore

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"datalens/internal/atomfile"
)

const (
	historyIndexSuffix = ".agent-history.json"
	historyLogSuffix   = ".agent-history.jsonl"
	agentPageBytes     = 1 << 20
)

type agentHistoryIndex struct {
	End   int64           `json:"end"`
	Batch string          `json:"batch"`
	Info  json.RawMessage `json:"info"`
}

func validHistoryAgent(id string) bool {
	return strings.HasPrefix(id, "sub-") && ValidSessionID(id)
}

func agentHistoryFile(path string) (int64, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return 0, err
	}
	if !st.Mode().IsRegular() {
		return 0, errors.New("子代理记录文件无效")
	}
	return st.Size(), nil
}

func agentIndex(dir, agent string) (agentHistoryIndex, error) {
	var index agentHistoryIndex
	if !validHistoryAgent(agent) {
		return index, errors.New("子代理标识无效")
	}
	path := filepath.Join(dir, agent+historyIndexSuffix)
	size, err := agentHistoryFile(path)
	if err != nil {
		return index, err
	}
	if size > aiSessionMetaLimit {
		return index, errors.New("子代理记录索引过大")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return index, err
	}
	if json.Unmarshal(raw, &index) != nil || index.End <= 0 || len(index.Info) == 0 || index.Batch == "" {
		return index, errors.New("子代理记录索引损坏")
	}
	return index, nil
}

// AISessionAppendAgentHistory 只接受一批 JSON。id 固定为根会话，子代理名不作路径。
func (s *Service) AISessionAppendAgentHistory(id string, agent string, payload string) error {
	store, err := s.store()
	if err != nil {
		return err
	}
	var batch struct {
		Key    string          `json:"key"`
		Info   json.RawMessage `json:"info"`
		Events json.RawMessage `json:"events"`
	}
	var info struct {
		ID   string `json:"id"`
		Root string `json:"rootSessionId"`
	}
	if !validHistoryAgent(agent) || len(payload) > aiSessionReadLimit || json.Unmarshal([]byte(payload), &batch) != nil ||
		!ValidSessionID(batch.Key) || json.Unmarshal(batch.Info, &info) != nil || info.ID != agent || info.Root != id ||
		!bytes.HasPrefix(batch.Events, []byte("[")) || bytes.ContainsAny(batch.Events, "\r\n") {
		return errors.New("子代理执行记录格式或归属无效")
	}
	return store.withSessionLock(id, "", false, func(dir string) error {
		return appendAgentPage(dir, agent, agentHistoryIndex{Batch: batch.Key, Info: batch.Info}, batch.Events)
	})
}

func appendAgentPage(dir, agent string, next agentHistoryIndex, events []byte) error {
	previous, err := agentIndex(dir, agent)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if previous.Batch == next.Batch {
		return nil // 回执丢失后重试
	}
	path := filepath.Join(dir, agent+historyLogSuffix)
	size, err := agentHistoryFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if size < previous.End {
		return errors.New("子代理执行记录不完整，未覆盖原文件")
	}
	next.End = previous.End + int64(len(events)) + 1
	raw, err := marshalLine(next)
	if err != nil || len(raw) > aiSessionMetaLimit {
		return errors.New("子代理记录索引过大")
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if size > previous.End {
		err = file.Truncate(previous.End)
	}
	if err == nil {
		_, err = file.WriteAt(append(events, '\n'), previous.End)
	}
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return atomfile.WriteFileAtomic(filepath.Join(dir, agent+historyIndexSuffix), raw)
}

// AISessionListAgentHistory 仅打开小索引，主会话的派单已被压缩时仍能找到嵌套子代理。
func (s *Service) AISessionListAgentHistory(id string) ([]string, error) {
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	dir, err := store.sessionDir(id)
	if err != nil {
		return nil, err
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, file := range files {
		agent, ok := strings.CutSuffix(file.Name(), historyIndexSuffix)
		if !ok || !validHistoryAgent(agent) {
			continue
		}
		if index, err := agentIndex(dir, agent); err == nil {
			out = append(out, string(index.Info))
		}
	}
	return out, nil
}

// AISessionReadAgentHistory 从末尾向前分页。before=0 为最新页，其余游标只认完整行边界。
func (s *Service) AISessionReadAgentHistory(id string, agent string, before int64) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	dir, err := store.sessionDir(id)
	if err != nil {
		return "", err
	}
	index, err := agentIndex(dir, agent)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if before < 0 || before > index.End {
		return "", errors.New("子代理记录分页位置无效")
	}
	if before == 0 {
		before = index.End
	}
	path := filepath.Join(dir, agent+historyLogSuffix)
	if _, err := agentHistoryFile(path); err != nil {
		return "", err
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	return readAgentPage(f, before)
}

// 至少返回一个完整批次。单次工具输出超过页大小时向前扩读，不截断正文。
func readAgentPage(f io.ReaderAt, end int64) (string, error) {
	for window := int64(agentPageBytes); ; window *= 2 {
		start := max(int64(0), end-window-1)
		buf := make([]byte, end-start)
		if _, err := f.ReadAt(buf, start); err != nil {
			return "", err
		}
		if buf[len(buf)-1] != '\n' {
			return "", errors.New("子代理记录分页未对齐")
		}
		buf = buf[:len(buf)-1]
		if start != 0 {
			i := bytes.IndexByte(buf, '\n')
			if i < 0 {
				if window >= aiSessionReadLimit {
					return "", errors.New("子代理单批记录过大")
				}
				continue
			}
			start += int64(i + 1)
			buf = buf[i+1:]
		}
		// 扩读只为补齐最后一个超大的批次，不顺带带入此前的记录。
		if window > agentPageBytes {
			i := bytes.LastIndexByte(buf, '\n') + 1
			start += int64(i)
			buf = buf[i:]
		}
		// 短消息也限制单页批数，避免一次渲染数千条。
		for i, n := len(buf)-1, 0; i >= 0; i-- {
			if buf[i] == '\n' {
				n++
				if n == 64 {
					start += int64(i + 1)
					buf = buf[i+1:]
					break
				}
			}
		}
		return fmt.Sprintf(`{"before":%d,"batches":[%s]}`, start, bytes.ReplaceAll(buf, []byte("\n"), []byte(","))), nil
	}
}

// AISessionClearAgentHistory 只在用户主动清空整段会话时使用。删除会话由整目录回收处理。
func (s *Service) AISessionClearAgentHistory(id string) error {
	store, err := s.store()
	if err != nil {
		return err
	}
	return store.withSessionLock(id, "", false, func(dir string) error {
		files, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		for _, file := range files {
			name := file.Name()
			agent := strings.TrimSuffix(strings.TrimSuffix(name, historyIndexSuffix), historyLogSuffix)
			if !file.Type().IsRegular() || (name != "agent-runs.0.json" && name != "agent-runs.1.json" &&
				(agent == name || !validHistoryAgent(agent))) {
				continue
			}
			if err := os.Remove(filepath.Join(dir, name)); err != nil {
				return err
			}
		}
		return nil
	})
}
