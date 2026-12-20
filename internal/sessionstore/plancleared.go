// plancleared.go：计划「已清除」墓碑（独立标记文件，附录 B3 方案 1）。
//
// 为什么不写进 meta.json：meta 是整份原子替换，而前端 persistSessions 是「读内存会话 →
// 整份序列化 → 整份写」。A 窗口写墓碑后，B 窗口（还持着旧内存态）一次 persist 就能把它抹掉，
// 墓碑失效 → 下一次 openPlan 把计划文件补写回来。独立标记文件不受整份覆盖影响。
//
// 标记内容是毫秒时间戳：openPlan 只在「标记时间不早于 activePlan.ts」时拒绝补写与预览，
// 所以用户之后重新提交的计划（ts 更新）不受影响——墓碑挡的是被清掉的那一份，不是这个会话。
package sessionstore

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"datalens/internal/atomfile"
)

// nowMillis 当前毫秒时间戳（墓碑与 activePlan.ts 同一单位）。
func nowMillis() int64 { return time.Now().UnixMilli() }

// PlanClearedFileName 墓碑文件名（放在会话目录里；会话目录被删时一并消失，符合「会话没了」语义）。
const PlanClearedFileName = ".plan-cleared"

// planClearedPath 墓碑路径；会话目录已不存在时返回 os.ErrNotExist（非创建路径，绝不 MkdirAll）。
func (s *Store) planClearedPath(id string) (string, error) {
	dir, err := s.sessionDir(id)
	if err != nil {
		return "", err
	}
	info, statErr := os.Stat(dir)
	if statErr != nil {
		return "", statErr
	}
	if !info.IsDir() {
		return "", os.ErrNotExist
	}
	return filepath.Join(dir, PlanClearedFileName), nil
}

// PlanClearedAt 读墓碑时间戳（毫秒）。没有标记（或会话目录不在）时返回 0。
func (s *Store) PlanClearedAt(id string) (int64, error) {
	path, err := s.planClearedPath(id)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, nil // 读不到就当没有标记：守卫放行由「计划文件还在」兜底，不因此阻断打开
	}
	at, convErr := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
	if convErr != nil || at < 0 {
		return 0, nil
	}
	return at, nil
}

// MarkPlanCleared 给单个会话写墓碑。会话目录不在时返回 0（没有目录就没有会补写它的窗口），
// 不报错——批量清理不该因为某个会话已删而整体失败。
func (s *Store) MarkPlanCleared(id string, at int64) int64 {
	path, err := s.planClearedPath(id)
	if err != nil {
		return 0
	}
	if at <= 0 {
		at = nowMillis()
	}
	if err := atomfile.WriteFileAtomic(path, []byte(strconv.FormatInt(at, 10))); err != nil {
		return 0
	}
	return at
}

// MarkPlansCleared 批量写同一时间戳，返回实际使用的时间戳。
func (s *Store) MarkPlansCleared(ids []string, at int64) int64 {
	value, _ := s.markPlansClearedChecked(ids, at)
	return value
}

// A receipt means every extant session has a durable marker; never ACK a partial write.
func (s *Store) markPlansClearedChecked(ids []string, at int64) (int64, error) {
	if at <= 0 {
		at = nowMillis()
	}
	var errs []error
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		path, err := s.planClearedPath(id)
		if os.IsNotExist(err) {
			continue
		} // A deleted session has no live marker to write; do not recreate it.
		if err == nil {
			err = atomfile.WriteFileAtomic(path, []byte(strconv.FormatInt(at, 10)))
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("写入会话 %q 的计划清除标记失败：%w", id, err))
		}
	}
	if len(errs) > 0 {
		return 0, errors.Join(errs...)
	}
	return at, nil
}
