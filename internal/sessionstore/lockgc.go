package sessionstore

// lockgc.go：.locks/ 启动回收——死租约对与过期删除墓碑的清理。
//
// 此前没有任何回收路径：resourcelease 的设计约束是「不做 TTL、释放不删 owner
// 文件」（进程退出由内核释放文件锁，.owner 只是 UI 提示），墓碑则只写不删。
// 结果 .locks/ 只增不减（实测 2,244 个文件，其中 979 对租约的 PID 已死、272 个
// 墓碑对应的会话目录早已不存在）。
//
// 回收口径（与人工清理时用过的三档一致，保守化）：
//   - 租约对（<id>.turn.lease + .owner）：owner.PID 已死 **且** owner 文件年龄
//     超过 1 小时才删。年龄门槛防「刚 acquire 还没写完 owner」与「PID 刚被复用」
//     两类竞态；PID 已死保证没有活进程持有这把锁（内核锁早已随进程退出释放，
//     文件只是空壳）。
//   - 删除墓碑（<id>.deleted）：会话目录已不存在 **且** 同 id 的 owner PID 已死
//     （或无 owner 文件）**且** 墓碑年龄超过 24 小时才删。墓碑的作用是防其他
//     窗口拿着旧内存把已删会话「复活」（gone() 检查），年龄 + PID 双门槛保证
//     没有窗口还可能基于旧内存写回。
//
// 进程存活判定走 processAlive（OpenProcess + GetExitCodeProcess + 创建时间比对，
// 防 PID 复用误判），与 crashrecovery 同口径；测试可替换 processAliveFn。
// 回收是尽力而为：单文件删除失败只跳过，不挡启动。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// lockGCLeaseMinAge 死租约对的最小年龄：owner 文件比这年轻就不动（防竞态）。
const lockGCLeaseMinAge = time.Hour

// lockGCTombstoneMinAge 删除墓碑的最小年龄：比这年轻的墓碑保留（防误杀刚删的会话）。
const lockGCTombstoneMinAge = 24 * time.Hour

// processAliveFn 存活探针，测试可替换（与 crashrecovery 同款接缝）。
var processAliveFn = processAlive

// LockGCResult 一次回收的计数（诊断日志用）。
type LockGCResult struct {
	LeasePairs int // 删除的死租约对数（一对 = lease + owner 两文件）
	Tombstones int // 删除的过期墓碑数
	KeptAlive  int // 因 PID 存活而保留的条目数
	KeptFresh  int // 因年龄不够而保留的条目数
}

// ReapStaleLocks 启动时回收 .locks/ 里的死租约与过期墓碑（尽力而为，不返回错误）。
// 应在应用启动、任何会话写路径之前调用一次；多窗口各跑一次无害（删除幂等）。
func (s *Store) ReapStaleLocks() LockGCResult {
	return s.reapStaleLocksAt(time.Now())
}

func (s *Store) reapStaleLocksAt(now time.Time) LockGCResult {
	var res LockGCResult
	if s.Root == "" {
		return res
	}
	locksDir := filepath.Join(s.Root, sessionLockDirName)
	entries, err := os.ReadDir(locksDir)
	if err != nil {
		return res // 没有 .locks 目录：无事可做
	}
	// 会话目录存在性集合：桶化扫桶建集合（桶数 = 工作区数，个位/十位），
	// 平铺直接看根目录子项。墓碑回收要按它判断「会话是否真的没了」。
	existing := s.existingSessionIDs()
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		switch {
		case strings.HasSuffix(name, ".deleted"):
			id := strings.TrimSuffix(name, ".deleted")
			if s.reapTombstone(locksDir, id, existing, now) {
				res.Tombstones++
			} else {
				res.KeptFresh++
			}
		case strings.HasSuffix(name, sessionLeaseSuffix+".owner"):
			id := strings.TrimSuffix(name, sessionLeaseSuffix+".owner")
			outcome := s.reapLeasePair(locksDir, id, now)
			switch outcome {
			case reapDeleted:
				res.LeasePairs++
			case reapKeptAlive:
				res.KeptAlive++
			default:
				res.KeptFresh++
			}
		}
	}
	return res
}

// existingSessionIDs 收集当前磁盘上仍存在的会话 id 集合（桶化扫桶 / 平铺看根）。
func (s *Store) existingSessionIDs() map[string]bool {
	out := map[string]bool{}
	entries, err := os.ReadDir(s.Root)
	if err != nil {
		return out
	}
	if !s.bucketed {
		for _, e := range entries {
			if e.IsDir() && ValidSessionID(e.Name()) {
				out[e.Name()] = true
			}
		}
		return out
	}
	for _, e := range entries {
		if !e.IsDir() || !isBucketDirName(e.Name()) {
			continue
		}
		subs, err := os.ReadDir(filepath.Join(s.Root, e.Name()))
		if err != nil {
			continue
		}
		for _, sub := range subs {
			if sub.IsDir() && ValidSessionID(sub.Name()) {
				out[sub.Name()] = true
			}
		}
	}
	return out
}

type reapOutcome int

const (
	reapDeleted reapOutcome = iota
	reapKeptAlive
	reapKeptFresh
)

// reapLeasePair 判断并删除一对死租约（lease + owner）。owner 文件不存在或读不出
// PID 时按「不动」处理（宁可留残壳，不误删活锁的提示文件）。
func (s *Store) reapLeasePair(locksDir, id string, now time.Time) reapOutcome {
	ownerPath := filepath.Join(locksDir, id+sessionLeaseSuffix+".owner")
	raw, err := os.ReadFile(ownerPath)
	if err != nil {
		return reapKeptFresh
	}
	var owner struct {
		PID       int   `json:"pid"`
		StartedAt int64 `json:"startedAt"`
	}
	if json.Unmarshal(raw, &owner) != nil || owner.PID <= 0 {
		return reapKeptFresh
	}
	if processAliveFn(owner.PID, owner.StartedAt) {
		return reapKeptAlive
	}
	info, err := os.Stat(ownerPath)
	if err != nil || now.Sub(info.ModTime()) <= lockGCLeaseMinAge {
		return reapKeptFresh
	}
	// PID 已死 + 超过年龄门槛：lease 与 owner 一并删（内核锁早已随进程退出释放）。
	_ = os.Remove(filepath.Join(locksDir, id+sessionLeaseSuffix))
	_ = os.Remove(ownerPath)
	return reapDeleted
}

// reapTombstone 判断并删除一个过期墓碑。返回 true = 已删。
// 条件：会话目录已不存在、墓碑年龄超门槛、同 id 的 owner PID 已死（或无 owner）。
func (s *Store) reapTombstone(locksDir, id string, existing map[string]bool, now time.Time) bool {
	if existing[id] {
		return false // 会话还在：墓碑不该存在（异常态），但绝不删可能挡复活的标记
	}
	tombPath := filepath.Join(locksDir, id+".deleted")
	info, err := os.Stat(tombPath)
	if err != nil || now.Sub(info.ModTime()) <= lockGCTombstoneMinAge {
		return false
	}
	// 同 id 的租约 owner 若还活着，说明有窗口可能基于旧内存写回，墓碑必须留。
	ownerPath := filepath.Join(locksDir, id+sessionLeaseSuffix+".owner")
	if raw, err := os.ReadFile(ownerPath); err == nil {
		var owner struct {
			PID       int   `json:"pid"`
			StartedAt int64 `json:"startedAt"`
		}
		if json.Unmarshal(raw, &owner) == nil && owner.PID > 0 && processAliveFn(owner.PID, owner.StartedAt) {
			return false
		}
	}
	return os.Remove(tombPath) == nil
}
