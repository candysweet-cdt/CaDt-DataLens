// 大型子代理续跑快照按需读取。先写非活动槽，再原子切换 meta.json，
// 任一步失败都不破坏原快照。槽号只从当前会话的磁盘记录读取。
package sessionstore

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"datalens/internal/atomfile"
)

type runMeta struct {
	Slot *int            `json:"agentRunsSlot"`
	Runs json.RawMessage `json:"agentRuns"`
}

// 旧版本可能已把超限快照写入 meta。列表只返回轻量字段，首次保存再迁移。
func projectLegacyRunMeta(raw []byte) []byte {
	if len(raw) > aiSessionReadLimit {
		return nil
	}
	var meta map[string]json.RawMessage
	if json.Unmarshal(raw, &meta) != nil || !bytes.HasPrefix(meta["agentRuns"], []byte("[")) {
		return nil
	}
	delete(meta, "agentRuns")
	meta["agentRunsSlot"] = json.RawMessage("0")
	projected, err := marshalLine(meta)
	if err != nil || len(projected) > aiSessionMetaLimit {
		return nil
	}
	return projected
}

func readRunMeta(dir string) (runMeta, error) {
	var state runMeta
	raw, err := os.ReadFile(filepath.Join(dir, aiSessionMetaName))
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	if err := json.Unmarshal(raw, &state); err != nil {
		return state, err
	}
	if state.Slot != nil && *state.Slot != 0 && *state.Slot != 1 {
		return state, errors.New("子代理快照槽号无效")
	}
	return state, nil
}

func runSlotPath(dir string, slot int) string {
	return filepath.Join(dir, [2]string{"agent-runs.0.json", "agent-runs.1.json"}[slot])
}

func readAgentRuns(dir string) ([]byte, error) {
	state, err := readRunMeta(dir)
	if err != nil {
		return nil, err
	}
	if state.Slot == nil {
		if len(state.Runs) == 0 {
			return nil, errors.New("会话缺少子代理快照")
		}
		return state.Runs, nil
	}
	path := runSlotPath(dir, *state.Slot)
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > aiSessionReadLimit {
		return nil, errors.New("子代理快照文件无效或过大")
	}
	return os.ReadFile(path)
}

// runs 为空串表示仅更新列表字段，沿用锁内的最新快照，不能用旧窗口的槽号回滚。
func writeMetaWithRuns(dir string, data, runs string) ([]byte, int, error) {
	var meta map[string]json.RawMessage
	if len(data) > aiSessionMetaLimit || json.Unmarshal([]byte(data), &meta) != nil || meta == nil || meta["agentRuns"] != nil {
		return nil, 0, errors.New("会话元数据无效或超过 1 MiB")
	}
	state, err := readRunMeta(dir)
	if err != nil {
		return nil, 0, err
	}
	slot := 0
	if state.Slot != nil {
		slot = *state.Slot
		if runs != "" {
			slot = 1 - slot
		}
	} else if runs == "" {
		runs = string(state.Runs)
		if runs == "" {
			return nil, 0, errors.New("找不到已有的子代理快照，未覆盖原文件")
		}
	}
	meta["agentRunsSlot"] = json.RawMessage{byte('0' + slot)}
	raw, err := marshalLine(meta)
	if err != nil || len(raw) > aiSessionMetaLimit {
		return nil, 0, errors.New("会话元数据超过 1 MiB，未覆盖原文件")
	}
	if runs != "" {
		payload := []byte(runs)
		if len(payload) > aiSessionReadLimit || payload[0] != '[' || !json.Valid(payload) {
			return nil, 0, errors.New("子代理快照无效或过大")
		}
		if err := atomfile.WriteFileAtomic(runSlotPath(dir, slot), payload); err != nil {
			return nil, 0, err
		}
	}
	if err := atomfile.WriteFileAtomic(filepath.Join(dir, aiSessionMetaName), raw); err != nil {
		return nil, 0, err
	}
	if runs != "" && state.Slot != nil {
		// 提交后旧槽已无读者。清理失败时下次提交会原子替换它。
		_ = os.Remove(runSlotPath(dir, *state.Slot))
	}
	return raw, slot, nil
}
