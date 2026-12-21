package gitinfo

// repoauth.go：快捷 Git「宿主受控执行」的短期计划票据（纯内存引擎，不 import main/App）。
//
// 前端在选择界面与执行前确认表里冻结本次范围后，先向宿主申请一张短期计划票据；
// 宿主在签发时核实：调用窗口 / 工作区与配置修订、勾选的仓库都属于该工作区、
// 实时分支与 HEAD、显式推送目标、以及本次要提交的文件确实都在宿主持有的改动清单里。
// 执行绑定只认票据里的仓库 / 分支 / 远端 / 目标分支 / 路径集合：
//   - 未写入票据的仓库没有任何执行口可以操作；
//   - 每个仓库的「提交」最多消费一次；「推送」成功后不可重放（失败可按同一票据只重试推送）；
//   - 票据绑定窗口实例、会话、工作区、配置修订，带过期时间；窗口 / 工作区 / 配置变化即失效；
//   - 远端 / 分支必须与票据完全一致，禁止 force 推送由引擎另行保证。

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// ErrRepoPlanInvalid 表示执行票据无效、过期或与本次请求不匹配（一律 fail-closed）。
var ErrRepoPlanInvalid = errors.New("本次 Git 执行授权无效或已过期，请重新确认")

// RepoPlanGrantEntry 是一个仓库在票据里的冻结范围。
type RepoPlanGrantEntry struct {
	CandidateID  string   `json:"candidateId"`
	Name         string   `json:"name"`
	Root         string   `json:"root"`
	Branch       string   `json:"branch"`
	Remote       string   `json:"remote"`
	RemoteBranch string   `json:"remoteBranch"`
	Upstream     string   `json:"upstream"`
	ExpectedHead string   `json:"expectedHead"`
	CommitPaths  []string `json:"commitPaths"`
}

// RepoPlanGrant 是前端申请票据时提交的冻结计划（字段与前端 GitRepoPlan 对齐）。
type RepoPlanGrant struct {
	SessionID      string               `json:"sessionId"`
	WorkspaceID    string               `json:"workspaceId"`
	ConfigRevision int                  `json:"configRevision"`
	Action         string               `json:"action"`
	StyleRoot      string               `json:"styleRoot"`
	Entries        []RepoPlanGrantEntry `json:"entries"`
}

// 支持宿主受控执行的动作（pull 仍走原单仓库流程，不在票据范围内）。
const (
	RepoActionCommit     = "commit"
	RepoActionPush       = "push"
	RepoActionCommitPush = "commit-push"
)

type repoPlanEntryState struct {
	grant       RepoPlanGrantEntry
	commitTaken bool
	pushDone    bool
	commitSha   string
}

type repoGuardedPlan struct {
	windowKey string
	grant     RepoPlanGrant
	entries   map[string]*repoPlanEntryState // key: repoPathKey(root)
	expiresAt time.Time
}

// RepoPlanGuard 是进程内短期票据表：随 App 生命周期存在。
type RepoPlanGuard struct {
	mu    sync.Mutex
	ttl   time.Duration
	now   func() time.Time
	plans map[string]*repoGuardedPlan
}

// NewRepoPlanGuard 构造票据表；ttl<=0 时使用默认 5 分钟。
func NewRepoPlanGuard(ttl time.Duration) *RepoPlanGuard {
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	return &RepoPlanGuard{ttl: ttl, now: time.Now, plans: map[string]*repoGuardedPlan{}}
}

func repoPathKey(path string) string {
	text := filepath.Clean(strings.TrimSpace(path))
	if text == "." || text == "" {
		return ""
	}
	if runtime.GOOS == "windows" {
		return strings.ToLower(text)
	}
	return text
}

func sameRepoPath(a, b string) bool {
	ka := repoPathKey(a)
	return ka != "" && ka == repoPathKey(b)
}

func validRepoAction(action string) bool {
	return action == RepoActionCommit || action == RepoActionPush || action == RepoActionCommitPush
}

// NormalizeRepoCommitPaths 是提交路径规范化的导出入口（宿主签发前核验文件集合用）。
func NormalizeRepoCommitPaths(paths []string) ([]string, error) {
	return normalizeCommitPaths(paths)
}

// normalizeCommitPaths 规范化仓库相对路径：拒绝绝对路径、盘符与越界片段。
func normalizeCommitPaths(paths []string) ([]string, error) {
	out := make([]string, 0, len(paths))
	seen := map[string]bool{}
	for _, raw := range paths {
		p := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
		for strings.HasPrefix(p, "./") {
			p = p[2:]
		}
		if p == "" {
			continue
		}
		if strings.HasPrefix(p, "/") || strings.Contains(p, ":") {
			// 拒绝绝对路径与盘符（「:」在仓库相对路径里不应出现）
			return nil, fmt.Errorf("%w：提交路径必须是仓库相对路径（%q）", ErrRepoPlanInvalid, raw)
		}
		for _, part := range strings.Split(p, "/") {
			if part == ".." || part == "" || part == "." {
				return nil, fmt.Errorf("%w：提交路径越界或无效（%q）", ErrRepoPlanInvalid, raw)
			}
		}
		key := p
		if runtime.GOOS == "windows" {
			key = strings.ToLower(p)
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, p)
	}
	return out, nil
}

func repoPathListKey(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	if runtime.GOOS == "windows" {
		return strings.ToLower(p)
	}
	return p
}

func samePathSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	na, err1 := normalizeCommitPaths(a)
	nb, err2 := normalizeCommitPaths(b)
	if err1 != nil || err2 != nil || len(na) != len(nb) {
		return false
	}
	set := make(map[string]int, len(na))
	for _, p := range na {
		set[repoPathListKey(p)]++
	}
	for _, p := range nb {
		key := repoPathListKey(p)
		if set[key] == 0 {
			return false
		}
		set[key]--
	}
	return true
}

// Issue 校验计划基本形状并签发一次性票据（返回票据串）。仓库/分支/文件的事实核验由宿主
// 在调用前按工作区档案与实时 Git 状态完成。
func (g *RepoPlanGuard) Issue(windowKey string, grant RepoPlanGrant) (string, error) {
	windowKey = strings.TrimSpace(windowKey)
	if windowKey == "" {
		return "", fmt.Errorf("%w：缺少调用窗口", ErrRepoPlanInvalid)
	}
	if !validRepoAction(grant.Action) {
		return "", fmt.Errorf("%w：不支持的 Git 动作 %q", ErrRepoPlanInvalid, grant.Action)
	}
	if strings.TrimSpace(grant.WorkspaceID) == "" || grant.ConfigRevision < 1 || strings.TrimSpace(grant.SessionID) == "" {
		return "", fmt.Errorf("%w：计划缺少工作区 / 会话 / 配置修订", ErrRepoPlanInvalid)
	}
	if !filepath.IsAbs(strings.TrimSpace(grant.StyleRoot)) {
		return "", fmt.Errorf("%w：计划缺少有效工作区根", ErrRepoPlanInvalid)
	}
	if len(grant.Entries) == 0 || len(grant.Entries) > 64 {
		return "", fmt.Errorf("%w：计划仓库集合无效", ErrRepoPlanInvalid)
	}
	entries := make(map[string]*repoPlanEntryState, len(grant.Entries))
	ids := map[string]bool{}
	copyGrant := grant
	copyGrant.Entries = make([]RepoPlanGrantEntry, 0, len(grant.Entries))
	for _, raw := range grant.Entries {
		root := filepath.Clean(strings.TrimSpace(raw.Root))
		if root == "" || !filepath.IsAbs(root) {
			return "", fmt.Errorf("%w：仓库根无效", ErrRepoPlanInvalid)
		}
		if strings.TrimSpace(raw.CandidateID) == "" || strings.TrimSpace(raw.Branch) == "" {
			return "", fmt.Errorf("%w：仓库缺少候选标识或分支", ErrRepoPlanInvalid)
		}
		if strings.HasPrefix(strings.TrimSpace(raw.Branch), "-") {
			return "", fmt.Errorf("%w：分支名非法", ErrRepoPlanInvalid)
		}
		if ids[raw.CandidateID] {
			return "", fmt.Errorf("%w：候选重复", ErrRepoPlanInvalid)
		}
		ids[raw.CandidateID] = true
		key := repoPathKey(root)
		if key == "" || entries[key] != nil {
			return "", fmt.Errorf("%w：仓库重复或根无效", ErrRepoPlanInvalid)
		}
		paths, err := normalizeCommitPaths(raw.CommitPaths)
		if err != nil {
			return "", err
		}
		raw.Root = root
		raw.CommitPaths = paths
		if grant.Action == RepoActionPush || grant.Action == RepoActionCommitPush {
			if strings.TrimSpace(raw.Remote) == "" || strings.TrimSpace(raw.RemoteBranch) == "" {
				return "", fmt.Errorf("%w：推送目标未确认", ErrRepoPlanInvalid)
			}
			if strings.HasPrefix(strings.TrimSpace(raw.Remote), "-") || strings.HasPrefix(strings.TrimSpace(raw.RemoteBranch), "-") {
				return "", fmt.Errorf("%w：推送目标非法", ErrRepoPlanInvalid)
			}
		}
		copyGrant.Entries = append(copyGrant.Entries, raw)
		entries[key] = &repoPlanEntryState{grant: raw}
	}
	tokenBytes := make([]byte, 16)
	if _, err := rand.Read(tokenBytes); err != nil {
		return "", fmt.Errorf("%w：无法生成执行票据", ErrRepoPlanInvalid)
	}
	token := hex.EncodeToString(tokenBytes)
	now := g.now()
	g.mu.Lock()
	defer g.mu.Unlock()
	// 清理过期票据，避免表无限增长。
	for key, plan := range g.plans {
		if !now.Before(plan.expiresAt) {
			delete(g.plans, key)
		}
	}
	g.plans[token] = &repoGuardedPlan{
		windowKey: windowKey,
		grant:     copyGrant,
		entries:   entries,
		expiresAt: now.Add(g.ttl),
	}
	return token, nil
}

// getPlanLocked 在持有 g.mu 时取有效票据并校验收件窗口。
func (g *RepoPlanGuard) getPlanLocked(token, windowKey string) (*repoGuardedPlan, error) {
	token = strings.TrimSpace(token)
	windowKey = strings.TrimSpace(windowKey)
	if token == "" || windowKey == "" {
		return nil, fmt.Errorf("%w：缺少票据或窗口", ErrRepoPlanInvalid)
	}
	plan := g.plans[token]
	if plan == nil {
		return nil, fmt.Errorf("%w：票据不存在或已作废", ErrRepoPlanInvalid)
	}
	if !g.now().Before(plan.expiresAt) {
		delete(g.plans, token)
		return nil, fmt.Errorf("%w：票据已过期", ErrRepoPlanInvalid)
	}
	if plan.windowKey != windowKey {
		return nil, fmt.Errorf("%w：票据不属于当前窗口", ErrRepoPlanInvalid)
	}
	return plan, nil
}

func copyGrant(grant RepoPlanGrant) RepoPlanGrant {
	out := grant
	out.Entries = append([]RepoPlanGrantEntry(nil), grant.Entries...)
	for i := range out.Entries {
		out.Entries[i].CommitPaths = append([]string(nil), grant.Entries[i].CommitPaths...)
	}
	return out
}

// GrantOf 返回票据绑定的计划副本（执行前供宿主复核工作区档案与窗口状态）。
func (g *RepoPlanGuard) GrantOf(token, windowKey string) (RepoPlanGrant, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	plan, err := g.getPlanLocked(token, windowKey)
	if err != nil {
		return RepoPlanGrant{}, err
	}
	return copyGrant(plan.grant), nil
}

// Revoke 作废一张票据（窗口关闭 / 显式取消时调用）。
func (g *RepoPlanGuard) Revoke(token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.plans, strings.TrimSpace(token))
}

// RevokeWindow 作废某个窗口实例持有的全部票据（窗口关闭时调用）。
func (g *RepoPlanGuard) RevokeWindow(windowKey string) {
	windowKey = strings.TrimSpace(windowKey)
	if windowKey == "" {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for token, plan := range g.plans {
		if plan.windowKey == windowKey {
			delete(g.plans, token)
		}
	}
}

func (g *RepoPlanGuard) entryForRoot(plan *repoGuardedPlan, root string) (*repoPlanEntryState, error) {
	entry := plan.entries[repoPathKey(root)]
	if entry == nil {
		return nil, fmt.Errorf("%w：仓库不在本次确认的计划里", ErrRepoPlanInvalid)
	}
	return entry, nil
}

func checkPushTargetMatch(entry *repoPlanEntryState, remote, branch string) error {
	if strings.TrimSpace(remote) != strings.TrimSpace(entry.grant.Remote) ||
		strings.TrimSpace(branch) != strings.TrimSpace(entry.grant.RemoteBranch) {
		return fmt.Errorf("%w：推送目标与冻结计划不一致", ErrRepoPlanInvalid)
	}
	return nil
}

// AuthorizeCommit 校验「仅提交」请求并消费该仓库的提交权。
func (g *RepoPlanGuard) AuthorizeCommit(token, windowKey, root, message string, paths []string) (RepoPlanGrant, RepoPlanGrantEntry, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	plan, err := g.getPlanLocked(token, windowKey)
	if err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if plan.grant.Action != RepoActionCommit {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：当前计划不是仅提交动作", ErrRepoPlanInvalid)
	}
	if strings.TrimSpace(message) == "" {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：提交信息不能为空", ErrRepoPlanInvalid)
	}
	entry, err := g.entryForRoot(plan, root)
	if err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if entry.commitTaken {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：该仓库本次提交已经执行过", ErrRepoPlanInvalid)
	}
	if !samePathSet(paths, entry.grant.CommitPaths) {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：提交文件集合与冻结计划不一致", ErrRepoPlanInvalid)
	}
	entry.commitTaken = true
	return copyGrant(plan.grant), entry.grant, nil
}

// AuthorizeCommitAndPush 校验「提交并推送」请求并消费该仓库的提交权。
func (g *RepoPlanGuard) AuthorizeCommitAndPush(token, windowKey, root, message string, paths []string, remote, branch string) (RepoPlanGrant, RepoPlanGrantEntry, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	plan, err := g.getPlanLocked(token, windowKey)
	if err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if plan.grant.Action != RepoActionCommitPush {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：当前计划不是提交并推送动作", ErrRepoPlanInvalid)
	}
	if strings.TrimSpace(message) == "" {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：提交信息不能为空", ErrRepoPlanInvalid)
	}
	entry, err := g.entryForRoot(plan, root)
	if err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if entry.commitTaken {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：该仓库本次提交已经执行过", ErrRepoPlanInvalid)
	}
	if err := checkPushTargetMatch(entry, remote, branch); err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if !samePathSet(paths, entry.grant.CommitPaths) {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：提交文件集合与冻结计划不一致", ErrRepoPlanInvalid)
	}
	entry.commitTaken = true
	return copyGrant(plan.grant), entry.grant, nil
}

// AuthorizePush 校验推送请求（推送动作 / 提交并推送失败后的只重试推送）。
func (g *RepoPlanGuard) AuthorizePush(token, windowKey, root, remote, branch string) (RepoPlanGrant, RepoPlanGrantEntry, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	plan, err := g.getPlanLocked(token, windowKey)
	if err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if plan.grant.Action != RepoActionPush && plan.grant.Action != RepoActionCommitPush {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：当前计划不包含推送动作", ErrRepoPlanInvalid)
	}
	entry, err := g.entryForRoot(plan, root)
	if err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if entry.pushDone {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：该仓库本次推送已经成功，不能重复推送", ErrRepoPlanInvalid)
	}
	if plan.grant.Action == RepoActionCommitPush && !entry.commitTaken {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：提交并推送计划里必须先提交再推送", ErrRepoPlanInvalid)
	}
	if err := checkPushTargetMatch(entry, remote, branch); err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	return copyGrant(plan.grant), entry.grant, nil
}

// AuthorizeRemoteHead 校验只读远端核实请求（目标必须与票据条目一致）。
func (g *RepoPlanGuard) AuthorizeRemoteHead(token, windowKey, root, remote, branch string) (RepoPlanGrant, RepoPlanGrantEntry, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	plan, err := g.getPlanLocked(token, windowKey)
	if err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if plan.grant.Action != RepoActionPush && plan.grant.Action != RepoActionCommitPush {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, fmt.Errorf("%w：当前计划不包含推送动作", ErrRepoPlanInvalid)
	}
	entry, err := g.entryForRoot(plan, root)
	if err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	if err := checkPushTargetMatch(entry, remote, branch); err != nil {
		return RepoPlanGrant{}, RepoPlanGrantEntry{}, err
	}
	return copyGrant(plan.grant), entry.grant, nil
}

// RecordCommit 记录宿主自己执行得到的提交 SHA（供后续推送 / 重试核对 HEAD）。
func (g *RepoPlanGuard) RecordCommit(token, root, sha string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	plan := g.plans[strings.TrimSpace(token)]
	if plan == nil {
		return
	}
	entry := plan.entries[repoPathKey(root)]
	if entry == nil {
		return
	}
	if strings.TrimSpace(sha) != "" {
		entry.commitSha = strings.TrimSpace(sha)
	}
}

// RecordPush 记录推送结果：成功即消费本仓推送权；失败保留只重试推送的机会。
func (g *RepoPlanGuard) RecordPush(token, root string, ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	plan := g.plans[strings.TrimSpace(token)]
	if plan == nil {
		return
	}
	entry := plan.entries[repoPathKey(root)]
	if entry == nil {
		return
	}
	if ok {
		entry.pushDone = true
	}
}

// ExpectedHeadForPush 返回推送前应核对的本地 HEAD：本次已提交过就用宿主记录的提交 SHA，
// 否则用计划冻结的 HEAD（仅推送动作）。
func (g *RepoPlanGuard) ExpectedHeadForPush(token, windowKey, root string) (string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	plan, err := g.getPlanLocked(token, windowKey)
	if err != nil {
		return "", err
	}
	entry, err := g.entryForRoot(plan, root)
	if err != nil {
		return "", err
	}
	if entry.commitSha != "" {
		return entry.commitSha, nil
	}
	return entry.grant.ExpectedHead, nil
}
