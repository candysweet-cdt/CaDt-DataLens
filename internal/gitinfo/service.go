package gitinfo

import (
	"fmt"
	"strings"

	"datalens/internal/isolation"
)

// service.go：Wails 绑定承载类型（原根 gitinfo_app.go，37 条 Git 绑定）。
// App 匿名嵌入 *Service 后方法自动进 *App 方法集，前端 FQN 仍是 main.App.Git<x>。
// 工作树写静默钩子随 Deps 在构造期注入（不再是包级变量）。
// 状态缓存（在飞合并 / 上一份好结果）与 HEAD 文本缓存随 Service 构造，见 statuscache.go / headtext.go。

// Service 是 Git 浅集成的绑定承载类型。
type Service struct {
	snapshots *isolation.Manager
	deps      Deps
	status    *statusCache
	headText  *headTextCache
	// run 是执行 git 的入口（gitRunOut 形态）；测试替换它来断言「命中缓存时不再拉起 git 进程」。
	run func(dir string, args []string, timeoutMs int) (stdout, stderr string, code int, err error)
}

// New 构造绑定承载类型。
func New(deps Deps) *Service {
	return &Service{snapshots: isolation.New(isolation.Deps{DataContainer: deps.DataContainer, IgnoredFiles: snapshotIgnoredFiles}), deps: deps,
		status: newStatusCache(), headText: newHeadTextCache(), run: gitRunOut}
}

// 只把已通过目录检查的相对路径交给 Git。保留索引判断，已跟踪文件即使匹配忽略规则也纳入快照。
// Git 缺失、非仓库、超时或输出不完整时沿用完整扫描，不依据残缺清单跳过文件。
func snapshotIgnoredFiles(root string, paths []string) map[string]bool {
	if len(paths) == 0 {
		return nil
	}
	args := gitReadArgs("check-ignore", "--stdin", "-z")
	out, code, err := gitRunEnv(root, args, nil, strings.Join(paths, "\x00")+"\x00", 5000)
	if err != nil || code != 0 || !strings.HasSuffix(out, "\x00") {
		return nil
	}
	ignored := make(map[string]bool)
	for _, path := range strings.Split(strings.TrimSuffix(out, "\x00"), "\x00") {
		ignored[path] = true
	}
	return ignored
}

// dataContainer 解析工作区数据容器（追加 .cadt 即工作区数据根）。
// A 类落点（回滚备份 / 隔离区 / 导出报告 / 补丁快照）都经它解析。
// 宿主未注入时返回空串 = 项目内 .cadt（路径与改造前逐字一致）；
// 注入但解析失败时把错误抛给调用方——绝不在主目录里另开 .cadt 兜底。
func (s *Service) dataContainer(workspace string) (string, error) {
	if s.deps.DataContainer == nil {
		return "", nil
	}
	container, err := s.deps.DataContainer(workspace)
	if err != nil {
		return "", fmt.Errorf("工作区数据目录不可用：%w", err)
	}
	return strings.TrimSpace(container), nil
}

// touch 标记一次会改动仓库状态的操作：前后各让状态缓存失效一次。
//
//	前：之后到达的轮询 / 事件刷新不再并入动作前就在飞的那次；
//	后：动作期间才起跑的那次可能读到动作中途的状态，动作后的显式刷新不能并入它。
//
// 两次都不能省——少了后一次，「动作期间起跑的轮询」正好被「动作后的显式刷新」并入，
// 面板就会闪回动作之前的状态。
func (s *Service) touch(dir string) {
	s.status.invalidate(dir)
}

// GitStatusFor 经状态缓存返回：同一目录的在飞调用合并成一次，失败时换入上一份好结果。
func (s *Service) GitStatusFor(dir string) (*GitTreeStatus, error) {
	st := s.status.get(dir, func() *GitTreeStatus {
		out, _ := StatusFor(dir)
		return out
	})
	return st, nil
}

func (s *Service) GitBranchesFor(dir string, includeRemote bool) (*GitBranchesResult, error) {
	return BranchesFor(dir, includeRemote)
}

func (s *Service) GitCheckoutBranch(dir string, name string, remote bool) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return CheckoutBranch(dir, name, remote, s.deps.OnMutateWorktree)
}

func (s *Service) GitCreateBranch(dir string, name string) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return CreateBranch(dir, name, s.deps.OnMutateWorktree)
}

func (s *Service) GitCheckoutRefFor(dir string, ref string) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return CheckoutRef(dir, ref, s.deps.OnMutateWorktree)
}

func (s *Service) GitPullFor(dir string) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return Pull(dir, s.deps.OnMutateWorktree)
}

func (s *Service) GitPushFor(dir string) (*GitOperationResult, error) {
	return Push(dir)
}

func (s *Service) GitFetchFor(dir string) (*GitOperationResult, error) {
	return Fetch(dir)
}

func (s *Service) GitCloneRepository(url string, target string) (*GitOperationResult, error) {
	return CloneRepository(url, target)
}

func (s *Service) GitCommitChanges(dir string, message string, paths []string, amend bool, push bool) (*GitCommitResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return CommitChanges(dir, message, paths, amend, push)
}

// ===== 宿主受控执行 =====
//
// 生产绑定在根（app_field_bindings.go）：必须带调用窗口 ctx 与短期计划票据，
// 由宿主核实工作区档案 / 配置修订 / 仓库归属 / 实时分支与 HEAD / 提交文件集合 /
// 推送目标后再调用 repoexec.go 的显式目标引擎。这里不把无约束的
// GitCommitAndPushToFor 等暴露成 Service 方法，避免绕过宿主授权直接变成绑定。
func TouchStatus(s *Service, dir string) {
	if s != nil {
		s.touch(dir)
	}
}

func (s *Service) GitRollbackFor(dir string, paths []string, untracked []string) error {
	s.touch(dir)
	defer s.touch(dir)
	container, err := s.dataContainer(dir)
	if err != nil {
		return err
	}
	return RollbackForIn(dir, paths, untracked, s.deps.OnMutateWorktree, container)
}

func (s *Service) GitFileHistoryFor(dir string, path string, limit int) (string, error) {
	return FileHistoryFor(dir, path, limit)
}

func (s *Service) GitRecentLogFor(dir string, limit int) (string, error) {
	return RecentLogFor(dir, limit)
}

func (s *Service) GitDiffFor(dir string, path string) (*GitDiffResult, error) {
	return DiffFor(dir, path)
}

// ===== AI 隔离 worktree（引擎在 internal/gitinfo/worktree.go；回灌审批仍走 patch 壳与前端） =====

func (s *Service) GitWorktreeList(dir string) (*GitWorktreeListResult, error) {
	container, err := s.dataContainer(dir)
	if err != nil {
		return nil, err
	}
	return WorktreeListIn(dir, container)
}

func (s *Service) GitWorktreeAdd(dir, label, sessionKey string, carry bool) (*GitWorktreeAddResult, error) {
	container, err := s.dataContainer(dir)
	if err != nil {
		return nil, err
	}
	return WorktreeAddIn(dir, label, sessionKey, carry, s.deps.OnMutateWorktree, container)
}

func (s *Service) GitWorktreeRemove(dir, name string, deleteBranch bool) error {
	container, err := s.dataContainer(dir)
	if err != nil {
		return err
	}
	return WorktreeRemoveIn(dir, name, deleteBranch, container)
}

func (s *Service) GitWorktreePrune(dir string) error {
	return WorktreePrune(dir)
}

func (s *Service) GitWorktreeDiff(dir, name, baseSha string) (string, error) {
	container, err := s.dataContainer(dir)
	if err != nil {
		return "", err
	}
	return WorktreeDiffIn(dir, name, baseSha, container)
}

func (s *Service) GitWorktreeStat(dir, name, baseSha string) (string, error) {
	container, err := s.dataContainer(dir)
	if err != nil {
		return "", err
	}
	return WorktreeStatIn(dir, name, baseSha, container)
}

// GitWorktreeMergePreview export 的零副作用三方合并预检（L1 dry-run；快照/merge-tree/报告
// 落盘都在引擎内）。Supported=false 时前端降级走 PatchPreviewText/PatchSave 兜底链路。
func (s *Service) GitWorktreeMergePreview(dir, name, baseSha string) (*GitWorktreeMergePreviewResult, error) {
	container, err := s.dataContainer(dir)
	if err != nil {
		return nil, err
	}
	return WorktreeMergePreviewIn(dir, name, baseSha, container)
}

// GitPatchID diff 文本的稳定指纹（L0 已应用识别的第一层，stdin 喂给 git patch-id --stable）。
func (s *Service) GitPatchID(diffText string) (string, error) {
	return PatchID(diffText)
}

// GitWorktreeMergeApply 审批通过后的应用换轨（S2）：按三方合并结果把选中文件写回主根
// 工作区。与预检共用同一引擎（runMergeCore），应用瞬间重新跑合并保证一致性；不碰 index。
func (s *Service) GitWorktreeMergeApply(dir, name, baseSha string, paths []string, mode string) (*GitWorktreeMergeApplyResult, error) {
	container, err := s.dataContainer(dir)
	if err != nil {
		return nil, err
	}
	return WorktreeMergeApplyIn(dir, name, baseSha, paths, mode, container)
}

// GitWorktreeSnapshotPatch discard 保底快照（S3）：隔离区当前 diff 原样落盘 <数据根>/patches/，
// 绕开 PatchSave 的「不可应用即删」；无改动返回 ErrWorktreeNoChanges。
func (s *Service) GitWorktreeSnapshotPatch(dir, name, baseSha string) (string, error) {
	container, err := s.dataContainer(dir)
	if err != nil {
		return "", err
	}
	return WorktreeSnapshotPatchIn(dir, name, baseSha, container)
}

// GitWorktreeDiffSinceBase 主根相对基准的单文件 diff（S3 conflict_detail 按需通道，行数封顶）。
func (s *Service) GitWorktreeDiffSinceBase(dir, baseSha, path string, maxLines int) (string, error) {
	return WorktreeDiffSinceBase(dir, baseSha, path, maxLines)
}

// ===== Git 图谱（引擎在 internal/gitinfo/graph.go；泳道在 Go 侧算好，前端只渲染） =====

func (s *Service) GitGraphCommits(dir, ref string, limit, skip int) (*GitGraphPage, error) {
	return GraphCommits(dir, ref, limit, skip)
}

func (s *Service) GitGraphRefs(dir string) (*GitGraphRefsResult, error) {
	container, err := s.dataContainer(dir)
	if err != nil {
		return nil, err
	}
	return GraphRefsIn(dir, container)
}

func (s *Service) GitGraphCheckout(dir, ref string) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return GraphCheckout(dir, ref, s.deps.OnMutateWorktree)
}

func (s *Service) GitGraphReset(dir, sha, mode string) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return GraphReset(dir, sha, mode, s.deps.OnMutateWorktree)
}

func (s *Service) GitGraphCherryPick(dir, sha string) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return GraphCherryPick(dir, sha, s.deps.OnMutateWorktree)
}

func (s *Service) GitGraphCreateBranch(dir, name, sha string, checkout bool) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return GraphCreateBranch(dir, name, sha, checkout)
}

func (s *Service) GitGraphCheckoutForce(dir, ref string) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return GraphCheckoutForce(dir, ref, s.deps.OnMutateWorktree)
}

func (s *Service) GitGraphCheckoutSmart(dir, ref string) (*GitOperationResult, error) {
	s.touch(dir)
	defer s.touch(dir)
	return GraphCheckoutSmart(dir, ref, s.deps.OnMutateWorktree)
}

func (s *Service) GitGraphCommitFiles(dir, sha string) ([]GitGraphFileChange, error) {
	return GraphCommitFiles(dir, sha)
}

func (s *Service) GitGraphCommitBody(dir, sha string) (string, error) {
	return GraphCommitBody(dir, sha)
}

// GitGraphCommitFileDiff 返回一次提交中单个文件的 diff（图谱「本次变动」树点击文件用）。
func (s *Service) GitGraphCommitFileDiff(dir, sha, path string, maxLines int) (*GitDiffResult, error) {
	return GraphCommitFileDiff(dir, sha, path, maxLines)
}
