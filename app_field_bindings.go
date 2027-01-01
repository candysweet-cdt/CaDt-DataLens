package main

// app_field_bindings.go：包装 App 已嵌入字段的绑定壳与生命周期接线。
//
// 由两个同族文件合并而来：
//   - appservices_app.go：插件后台服务（a.AppServices = *appservices.Registry）
//   - resource_watch_app.go：工作区/资源监听（a.Watcher = *watch.Watcher）
//
// 共同点：绑定方法都只是转发到 App 的嵌入字段，不新增独立引擎；因此不服务化
// （再套一层 Service 会把 Registry/Watcher 的 Start/Stop/Sync 提升成前端可调绑定，
// 正是 Scheduler.Start、Manager.EnsureDir 那类事故）。合并在一个文件里只是让
// 「包装 App 字段」这一类壳有明确归属，职责仍是两节分开的。

import (
	"context"
	"datalens/internal/fileio"
	"datalens/internal/sessionlock"
	"datalens/internal/workspaceprofile"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"datalens/internal/appdata"
	"datalens/internal/appservices"
	"datalens/internal/gitinfo"
	"datalens/internal/memo"
	"datalens/internal/sessionstore"
	"datalens/internal/turnreview"
	"datalens/internal/watch"
	"datalens/internal/windowreg"
)

// ==================== 插件后台服务（原 appservices_app.go）====================
// 引擎只负责声明服务的启停/健康/日志，声明本身由前端插件在加载完成后 Sync 推送。

// AppServiceSync 推送调用方窗口的插件服务声明：生效集合是所有窗口声明的并集，
// 因此第二个窗口的插件加载不会停掉第一个窗口在用的服务。插件每次 loadPlugins 后调用。
func (a *App) AppServiceSync(ctx context.Context, specs []appservices.Spec) error {
	return a.AppServices.Sync(watchOwnerName(ctx), specs)
}

// AppServiceStart 手动启动一个服务。
func (a *App) AppServiceStart(id string) error {
	return a.AppServices.Start(id)
}

// AppServiceStop 手动停止一个服务。
func (a *App) AppServiceStop(id string) error {
	return a.AppServices.Stop(id)
}

// AppServiceStatus 查询单个服务状态。
func (a *App) AppServiceStatus(id string) (appservices.Status, error) {
	st, ok := a.AppServices.Status(id)
	if !ok {
		return appservices.Status{}, nil
	}
	return st, nil
}

// AppServiceList 列出所有服务的状态。
func (a *App) AppServiceList() []appservices.Status {
	return a.AppServices.List()
}

// AppServiceLogs 返回服务日志行。
func (a *App) AppServiceLogs(id string) []string {
	return a.AppServices.Logs(id)
}

// ==================== 资源/工作区监听（原 resource_watch_app.go）====================
// 监听本身在 internal/watch；这里只做四件事：按业务 id 解析目录、把 ai-session
// 的变更异步标脏派生索引、暴露 Wails 绑定（一律带 ctx——监听槽位按调用方窗口
// 键控，v3 多窗口下后开窗口不顶掉先开窗口）、窗口关闭时按归属摘除。

// watchOwnerName 绑定调用方窗口名（watch / memo 的归属键）。空串 = 兼容测试与
// 非绑定路径（引擎回落旧格式单例语义）。
func watchOwnerName(ctx context.Context) string {
	return callerWindowName(ctx)
}

// WatchWorkspace 监听调用方窗口的工作区根（v3 多窗口：槽位按窗口键控，后开窗口
// 不再顶掉先开窗口的 workspace-changed）。
func (a *App) WatchWorkspace(ctx context.Context, root string) error {
	return a.Watcher.WatchWorkspaceFor(watchOwnerName(ctx), root)
}

// UnwatchWorkspace 停掉调用方窗口的工作区监听。
func (a *App) UnwatchWorkspace(ctx context.Context) error {
	a.Watcher.UnwatchWorkspaceFor(watchOwnerName(ctx))
	return nil
}

// MemoWatch 监听一个便签作用域目录（按调用方窗口键控；工作区作用域已有
// workspace-changed，前端只需对全局作用域调用）。独立入口下工作区作用域返回
// 本次注册代号，前端据此过滤迟到或错窗的目录事件。
func (a *App) MemoWatch(ctx context.Context, scope, workspace string) (string, error) {
	if scope == "workspace" && windowreg.UseStandaloneMemoEntry() {
		return a.watchStandaloneMemo(ctx, workspace)
	}
	root, err := memo.RootPath(a.memoDeps, scope, workspace)
	if err != nil {
		return "", err
	}
	return "", a.resources.Watch(watchOwnerName(ctx), "memo", scope, root)
}

// watchStandaloneMemo 只使用真实调用者当前登记的窗口与根；不接受任意监听的
// 路径参数，也不借用应用级资源广播。
func (a *App) watchStandaloneMemo(ctx context.Context, workspace string) (string, error) {
	w := callerWindow(ctx)
	if w == nil || !windowreg.UseStandaloneMemoEntry() {
		return "", fmt.Errorf("便签工作区监听没有独立窗口")
	}
	st := a.winReg.Get(w.Name())
	if st == nil || st.Window() != w || st.Startup().Mode != windowreg.ModeMemo {
		return "", fmt.Errorf("便签工作区监听缺少有效窗口")
	}
	root := st.Startup().Workspace
	if root == "" || !filepath.IsAbs(root) || !filepath.IsAbs(workspace) ||
		pathKeyForCompare(filepath.Clean(root)) != pathKeyForCompare(filepath.Clean(workspace)) {
		return "", fmt.Errorf("便签工作区与窗口不匹配")
	}
	dir, err := memo.RootPath(a.memoDeps, "workspace", root)
	if err != nil {
		return "", err
	}
	// 拒绝被重定向到绑定工作区之外的 .cadt/memo 路径。
	resolve := func() (string, error) {
		resolvedRoot, err := filepath.EvalSymlinks(root)
		if err != nil {
			return "", err
		}
		resolvedDir, err := filepath.EvalSymlinks(dir)
		if err != nil {
			return "", err
		}
		rel, err := filepath.Rel(resolvedRoot, resolvedDir)
		if err != nil || !strings.EqualFold(rel, filepath.Join(".cadt", "memo")) {
			return "", fmt.Errorf("便签目录不在已绑定工作区")
		}
		return resolvedDir, nil
	}
	resolvedDir, err := resolve()
	if err != nil {
		return "", err
	}
	live := func() bool {
		return a.winReg.Get(st.Name()) == st && !st.ForceClosed() && st.Window() == w &&
			pathKeyForCompare(st.Workspace()) == pathKeyForCompare(root)
	}
	epoch := strconv.FormatUint(windowreg.NextMemoWatchEpoch(), 10)
	err = a.resources.WatchMemoDirectory(st.Name(), resolvedDir, live, func(change watch.MemoDirectoryChange) {
		// 私有端点只发固定事件名，不含路径或正文。
		if current, err := resolve(); err == nil && pathKeyForCompare(current) == pathKeyForCompare(resolvedDir) {
			emitWindowEventTo(w, "memo-workspace-changed", map[string]any{
				"window": st.Name(), "epoch": epoch, "document": change.Document, "images": change.Images,
			})
		}
	})
	if err != nil {
		return "", err
	}
	return epoch, nil
}

// MemoUnwatch 停止调用方窗口的便签目录监听。
func (a *App) MemoUnwatch(ctx context.Context, scope, workspace string) error {
	if scope == "workspace" && windowreg.UseStandaloneMemoEntry() {
		if w := callerWindow(ctx); w != nil {
			st := a.winReg.Get(w.Name())
			if st != nil && st.Window() == w && st.Startup().Mode == windowreg.ModeMemo &&
				pathKeyForCompare(st.Workspace()) == pathKeyForCompare(workspace) {
				a.resources.Unwatch(st.Name(), "memo-workspace", "workspace")
			}
		}
		return nil
	}
	a.resources.Unwatch(watchOwnerName(ctx), "memo", scope)
	return nil
}

// AISessionWatch 监听当前打开的会话目录（按调用方窗口键控）；目录不存在（新会话）时返回错误，前端忽略。
func (a *App) AISessionWatch(ctx context.Context, id string) error {
	finish := sessionstore.BeginReviewSelection(a.Service, watchOwnerName(ctx), id)
	ok := false
	defer func() { finish(ok) }()
	if a.sessionStore == nil {
		return appdata.ErrNoRoot
	}
	dir, err := a.sessionStore.SessionDir(id)
	if err != nil {
		return err
	}
	err = a.resources.Watch(watchOwnerName(ctx), "ai-session", id, dir)
	ok = err == nil
	return err
}

// AISessionObserve 按窗口独立登记标签页。取消标签监听不能释放主面板的审阅选择。
func (a *App) AISessionObserve(ctx context.Context, id string, enabled bool) error {
	owner := watchOwnerName(ctx)
	if owner == "" || a.sessionStore == nil || a.resources == nil {
		return errors.New("会话窗口或记录不可用")
	}
	kind := "ai-session-tab"
	if strings.HasPrefix(id, "side-v1-") {
		// 侧聊审阅依赖原有的窗口登记，不改变授权条件。
		kind = "ai-session"
	}
	if !enabled {
		a.resources.Unwatch(owner, kind, id)
		return nil
	}
	dir, err := a.sessionStore.SessionDir(id)
	if err != nil {
		return err
	}
	return a.resources.Watch(owner, kind, id, dir)
}

func (a *App) AISideReviewRead(ctx context.Context, id, turn, workspace string) (turnreview.Review, error) {
	w := callerWindow(ctx)
	if w == nil || wailsApp == nil || a.resources == nil {
		return turnreview.Review{}, errors.New("请在所属窗口审阅")
	}
	live := a.resources.CurrentRegistration(watchOwnerName(ctx), "ai-session", id)
	return sessionstore.ReadSideReview(ctx, a.Service, id, turn, workspace, live, func(root string) bool {
		accepted := false
		d := wailsApp.Dialog.Question().AttachToWindow(w).SetTitle("审阅侧聊差异")
		d.SetMessage("允许此窗口读取本轮文件差异？\n" + root + "\n" + id + "\n" + turn)
		d.AddButton("取消").SetAsCancel().SetAsDefault()
		d.AddButton("仅本次查看").OnClick(func() { accepted = true })
		d.Show()
		return accepted
	})
}

// AISessionUnwatch 停止调用方窗口的会话目录监听。
func (a *App) AISessionUnwatch(ctx context.Context, id string) error {
	sessionstore.UnselectReviewSession(a.Service, watchOwnerName(ctx), id)
	a.resources.Unwatch(watchOwnerName(ctx), "ai-session", id)
	return nil
}

// ==================== wipe-guard 多根监听 ====================
// 同一根的监听由 internal/watch 按调用方窗口共享，沿用 workspace-changed 的 removed/present 分组。

// WatchWipeguardRoot 给调用方窗口追加一个 wipe-guard 监听根（多根并存）。
// 事件仍是 workspace-changed，前端按 payload.root 区分（root 是绝对路径原文）。
func (a *App) WatchWipeguardRoot(ctx context.Context, root string) error {
	return watch.WatchWipeguardRoot(a.Watcher, watchOwnerName(ctx), root)
}

// UnwatchWipeguardRoot 停掉调用方窗口对某个根的 wipe-guard 监听（只退自己那份）。
func (a *App) UnwatchWipeguardRoot(ctx context.Context, root string) error {
	watch.UnwatchWipeguardRoot(a.Watcher, watchOwnerName(ctx), root)
	return nil
}

// ==================== git 仓库根监听 ====================
// 工作区是仓库子目录时，窗口自己的 workspace-changed 看不到仓库根上的提交 / 切分支（gitdir 在
// 监听根之外）。前端拿到仓库根后登记这一槽；事件走独立的 git-changed，只供 git 状态刷新消费。

// WatchGitRoot 给调用方窗口登记 git 仓库根的监听（一窗一槽，重复调用换根；传空串 = 停掉）。
// 窗口的工作区监听恰好盯着同一个根时不重复开路；平台不支持目录监听时返回错误（调用方退回轮询）。
func (a *App) WatchGitRoot(ctx context.Context, root string) error {
	return watch.WatchGitRoot(a.Watcher, watchOwnerName(ctx), root)
}

// WatchEditorDirectories registers a bounded set of exact parent directories for this window.
func (a *App) WatchEditorDirectories(ctx context.Context, dirs []string) {
	owner := watchOwnerName(ctx)
	watch.SetEditorDirectories(a.Watcher, owner, dirs, func() bool {
		return ctx != nil && ctx.Err() == nil && a.winReg.Get(owner) != nil
	})
}

// releaseWindowOwnedState 窗口关闭时摘掉该窗口名下的一切监听与租约（工作区监听
// 槽 / 资源监听 / memo 写权租约）。浏览器实例的回收单独走 BrowserCloseByOwner
// （见 window_factory.go 的 WindowClosing 钩子）。
func (a *App) releaseWindowOwnedState(owner string) {
	if owner == "" {
		return
	}
	sessionstore.CloseReviewOwner(a.Service, owner)
	watch.ReleaseEditorDirectories(a.Watcher, owner)
	watch.ReleaseWorkspaceMemberDirectories(a.Watcher, owner)
	a.Watcher.UnwatchWorkspaceFor(owner)
	// git 仓库根监听同属这个窗口：工作区槽一撤它会补开一路，紧接着在这里一并摘掉
	watch.UnwatchGitRoot(a.Watcher, owner)
	// 插件后台服务声明按窗口分槽：窗口没了就撤掉自己那份，别的窗口还在声明的继续跑。
	if err := a.AppServices.DropOwner(owner); err != nil {
		writeAppLog("warn", "窗口关闭撤销后台服务声明失败：%s（%v）", owner, err)
	}
	if n := watch.ReleaseWipeguardRoots(a.Watcher, owner); n > 0 {
		writeAppLog("info", "窗口关闭摘除 wipe-guard 多根监听：%s ×%d", owner, n)
	}
	if a.bridgeBox != nil {
		a.bridgeBox.ReleaseOwner(owner)
	}
	if n := a.resources.UnwatchByOwner(owner); n > 0 {
		writeAppLog("info", "窗口关闭摘除资源监听：%s ×%d", owner, n)
	}
	memo.ReleaseLeaseByOwner(owner)
	// 回合租约：窗口带着运行中的回合关掉时释放，别的窗口可按交接协议接管
	if n := a.Service.AISessionLeaseReleaseByOwner(owner); n > 0 {
		writeAppLog("info", "窗口关闭释放回合租约：%s ×%d", owner, n)
	}
	// 群讨论租约：同批（multi-instance-sync P6 收尾）
	if n := a.GroupStore.GroupLeaseReleaseByOwner(owner); n > 0 {
		writeAppLog("info", "窗口关闭释放群讨论租约：%s ×%d", owner, n)
	}
}

// WorkspaceBrowseFolder lists a bounded attached directory without exposing raw paths.
func (a *App) WorkspaceBrowseFolder(ctx context.Context, ref workspaceprofile.Reference, revision, limit int) (workspaceprofile.BrowsePage, error) {
	s, err := a.profileStore(ctx)
	if err != nil {
		return workspaceprofile.BrowsePage{}, err
	}
	return s.Browse(ref, revision, limit)
}

// WorkspaceWatchMembers reconciles bounded exact-directory watches for one main UI's expanded secondary branches.
func (a *App) WorkspaceWatchMembers(ctx context.Context, epoch int, requests []workspaceprofile.WatchRequest) []string {
	s, err := a.profileStore(ctx)
	if err != nil || !watch.Supported() || epoch <= 0 || len(requests) > 12 {
		return []string{}
	}
	owner := watchOwnerName(ctx)
	var done []watch.MemberDirectory
	for _, p := range s.PrepareMemberWatches(requests) {
		done = append(done, watch.MemberDirectory{Directory: p.Directory, Identity: p.Identity, Token: p.Token})
	}
	accepted := watch.SetWorkspaceMemberDirectories(a.Watcher, owner, epoch, done, func() bool {
		return ctx != nil && ctx.Err() == nil && a.winReg.Get(owner) != nil
	})
	if accepted == nil {
		return []string{}
	}
	return accepted
}

// WorkspaceSearchLiteral answers one bounded human search in a real main
// window. No background service, AI tool or arbitrary path is exposed here.
func (a *App) WorkspaceSearchLiteral(ctx context.Context, request workspaceprofile.WorkspaceSearchRequest) (workspaceprofile.WorkspaceSearchReply, error) {
	s, err := a.profileStore(ctx)
	if err != nil {
		return workspaceprofile.WorkspaceSearchReply{}, err
	}
	return s.FindWorkspaceLiteral(ctx, request)
}

// WorkspacePreviewFile reads one explicit local selection for a desktop viewer.
func (a *App) WorkspacePreviewFile(ctx context.Context, ref workspaceprofile.Reference, revision, limit int) (workspaceprofile.MemberText, error) {
	s, err := a.profileStore(ctx)
	if err != nil {
		return workspaceprofile.MemberText{}, err
	}
	return s.ReadMemberText(ctx, ref, revision, limit)
}

// WorkspaceRepoOwnership reports only the layout of a registered profile
// currently open in the real calling main window. The frontend's manual click
// is a trigger, not an authority claim; no arbitrary path or ticket is accepted.
func (a *App) WorkspaceRepoOwnership(ctx context.Context, workspaceId string, revision int) (workspaceprofile.RepoOwnershipReply, error) {
	win := callerWindow(ctx)
	if win == nil || ctx.Err() != nil {
		return workspaceprofile.RepoOwnershipReply{}, workspaceprofile.ErrUnavailable
	}
	state := a.winReg.Get(win.Name())
	if state == nil || state.Window() != win || state.Startup().Mode != windowModeMain {
		return workspaceprofile.RepoOwnershipReply{}, workspaceprofile.ErrUnavailable
	}
	origin := state.Workspace()
	if !filepath.IsAbs(origin) {
		return workspaceprofile.RepoOwnershipReply{}, workspaceprofile.ErrUnavailable
	}
	origin = filepath.Clean(origin)
	// Fail closed on differing case on Windows: a case-sensitive directory
	// can contain both names. Store also checks physical volume and file IDs.
	store, err := a.profileStore(ctx)
	if err != nil {
		return workspaceprofile.RepoOwnershipReply{}, workspaceprofile.ErrUnavailable
	}
	return store.InspectRepoOwnership(ctx, workspaceId, revision, func(profile workspaceprofile.Profile) bool {
		if ctx.Err() != nil || a.winReg.Get(win.Name()) != state || state.Window() != win ||
			state.Startup().Mode != windowModeMain || filepath.Clean(state.Workspace()) != origin {
			return false
		}
		for _, root := range profile.Roots {
			if root.ID == profile.Major {
				return filepath.Clean(root.Path) == origin
			}
		}
		return false
	})
}

// WorkspaceProfiles lists local definitions without touching project trees.
func (a *App) WorkspaceProfiles(ctx context.Context) ([]workspaceprofile.Profile, error) {
	s, err := a.profileStore(ctx)
	if err != nil {
		return nil, err
	}
	return s.List()
}

// WorkspaceSaveProfile saves only organisation and display metadata.
func (a *App) WorkspaceSaveProfile(ctx context.Context, draft workspaceprofile.SaveRequest) (workspaceprofile.Profile, error) {
	s, err := a.profileStore(ctx)
	if err != nil {
		return workspaceprofile.Profile{}, err
	}
	return s.SaveProfile(draft)
}

// WorkspaceRemoveProfile removes a definition, not a directory or conversation.
func (a *App) WorkspaceRemoveProfile(ctx context.Context, id string, revision int) error {
	s, err := a.profileStore(ctx)
	if err != nil {
		return err
	}
	_, err = s.Remove(id, revision)
	return err
}

func (a *App) profileStoreForWrite() workspaceprofile.Store {
	return workspaceprofile.Store{Root: appDataRoot(), LockWriter: func(path string) (func(), error) {
		lock, err := sessionlock.LockFile(path, 2*time.Second)
		if err != nil {
			return nil, err
		}
		return lock.Release, nil
	}}
}

func (a *App) profileStore(ctx context.Context) (workspaceprofile.Store, error) {
	if callerWindowName(ctx) != "" {
		if state := a.winReg.Get(callerWindowName(ctx)); state != nil && state.Startup().Mode == windowModeMain {
			return a.profileStoreForWrite(), nil
		}
	}
	return workspaceprofile.Store{}, workspaceprofile.ErrUnavailable
}

// dataFileLease 用已经打开并校验过的锁文件句柄做跨进程互斥，不按路径重新打开。
func dataFileLease() workspaceprofile.DataFileLease {
	return func(file *os.File, exclusive bool) (func(), error) {
		lock, err := sessionlock.TryLockOpenFile(file, exclusive)
		if err != nil {
			if errors.Is(err, sessionlock.ErrLocked) {
				return nil, workspaceprofile.ErrDataBusy
			}
			return nil, err
		}
		return lock.Release, nil
	}
}

// dataMigrator 返回进程内唯一实例：预览票据只存在内存，新建实例会丢掉待确认票据。
func (a *App) dataMigrator() *workspaceprofile.DataMigrator {
	a.workspaceDataOnce.Do(func() {
		a.workspaceDataMigrator = workspaceprofile.NewDataMigrator(a.profileStoreForWrite(), a.quiesceWorkspaceData, dataFileLease())
	})
	return a.workspaceDataMigrator
}

// quiesceWorkspaceData 在迁移复制与配置 CAS 期间挡住所有新的工作区数据访问；
// 已开始的访问要么在清单核对前完成，要么会改变清单被 Apply 拒绝。
func (a *App) quiesceWorkspaceData(ctx context.Context, _ workspaceprofile.DataRoots) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !a.workspaceDataMu.TryLock() {
		return nil, workspaceprofile.ErrDataBusy
	}
	a.workspaceDataMigrating = true
	return func() {
		a.workspaceDataMigrating = false
		a.workspaceDataMu.Unlock()
	}, nil
}

// workspaceDataContainer 返回「追加 .cadt 即工作区数据根」的受控父目录：
// 项目内模式是项目根本身，外置模式是 <应用数据>/workspaces/<workspaceId>。
// 引擎据此拼接 .cadt/<子项>，不在项目里创建 .cadt，也不把应用数据路径交给 AI。
func (a *App) workspaceDataContainer(workspace string) (string, error) {
	workspace = strings.TrimSpace(workspace)
	if workspace == "" {
		return "", workspaceprofile.ErrInvalid
	}
	abs, err := filepath.Abs(workspace)
	if err != nil {
		return "", workspaceprofile.ErrInvalid
	}
	a.workspaceDataMu.RLock()
	defer a.workspaceDataMu.RUnlock()
	if a.workspaceDataMigrating {
		return "", workspaceprofile.ErrDataBusy
	}
	roots, err := a.profileStoreForRead().ResolveDataRoots(abs)
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(filepath.Base(roots.WorkspaceDataRoot), ".cadt") {
		return "", workspaceprofile.ErrUnavailable
	}
	return filepath.Dir(roots.WorkspaceDataRoot), nil
}

func (a *App) profileStoreForRead() workspaceprofile.Store {
	return workspaceprofile.Store{Root: appDataRoot()}
}

// WorkspaceMap resolves the actual caller and holds the migration barrier
// through the file operation. A member is always read-only and must match
// the workspace, root ID, alias and revision chosen by the caller.
func (a *App) WorkspaceMap(ctx context.Context, req fileio.MapRequest) (any, error) {
	state := stateForCaller(a.winReg, ctx)
	if state == nil || state.Startup().Mode != windowModeMain || !filepath.IsAbs(req.Workspace) || filepath.Clean(state.Workspace()) != filepath.Clean(req.Workspace) {
		return nil, workspaceprofile.ErrUnavailable
	}
	a.workspaceDataMu.RLock()
	defer a.workspaceDataMu.RUnlock()
	if a.workspaceDataMigrating {
		return nil, workspaceprofile.ErrDataBusy
	}
	store := a.profileStoreForRead()
	roots, err := store.ResolveDataRoots(filepath.Clean(req.Workspace))
	if err != nil {
		return nil, err
	}
	if roots.WorkspaceID != req.WorkspaceID || roots.WorkspaceDataRoot != req.Root || roots.Revision != req.Revision || roots.Detached || ctx.Err() != nil {
		return nil, workspaceprofile.ErrUnavailable
	}
	search := req.Action == "discover" || req.Action == "locate"
	if search && req.Alias == "main" {
		return fileio.MapDiscover(ctx, roots.ProjectRoot, req)
	}
	if req.Action == "rename" || req.Action == "recycle" {
		return fileio.ManageMapEntry(req.Root, req, a.FS.DeleteEntryRecycle)
	}
	if !search && req.Action != "excerpt" {
		return fileio.ManagedMap(req.Root, req)
	}
	if req.Alias == "main" {
		return fileio.MapExcerpt(roots.ProjectRoot, req)
	}
	profiles, err := store.List()
	if err != nil {
		return nil, err
	}
	for _, profile := range profiles {
		if profile.ID != roots.WorkspaceID || profile.Revision != req.Revision {
			continue
		}
		for _, member := range profile.Roots {
			if member.Alias != req.Alias || member.ID != req.RootID || member.ID == profile.Major {
				continue
			}
			ref := workspaceprofile.Reference{WorkspaceID: profile.ID, RootID: member.ID, RelativePath: req.Name}
			read := func(name string) (string, error) {
				if err := fileio.CheckMapSource(name); err != nil {
					return "", err
				}
				target := ref
				target.RelativePath = name
				data, err := store.ReadMemberText(ctx, target, req.Revision, 1<<20)
				if err != nil {
					return "", err
				}
				return data.Text, nil
			}
			if search {
				list := func(dir string) (fileio.MapDirectory, error) {
					target := ref
					target.RelativePath = dir
					page, err := store.Browse(target, req.Revision, 512)
					out := fileio.MapDirectory{Truncated: page.Truncated}
					for _, entry := range page.Entries {
						if entry.IsDir {
							out.Dirs = append(out.Dirs, entry.RelativePath)
						} else {
							out.Files = append(out.Files, entry.RelativePath)
						}
					}
					return out, err
				}
				result, err := fileio.MapSearchMember(ctx, req, list, read)
				fresh, check := store.ResolveDataRoots(filepath.Clean(req.Workspace))
				if check != nil || fresh.WorkspaceID != profile.ID || fresh.Revision != req.Revision || fresh.Detached || ctx.Err() != nil {
					return nil, workspaceprofile.ErrUnavailable
				}
				return result, err
			}
			data, err := read(req.Name)
			if err != nil {
				return nil, err
			}
			return fileio.MapLines(data, req)
		}
	}
	return nil, workspaceprofile.ErrUnavailable
}

// WorkspaceDataRoots reports the resolved storage roots for one workspace for
// local settings/UI; it does not grant file access and must not be sent to the model.
func (a *App) WorkspaceDataRoots(ctx context.Context, workspace string) (workspaceprofile.DataRoots, error) {
	workspace = strings.TrimSpace(workspace)
	if workspace == "" || !filepath.IsAbs(workspace) {
		return workspaceprofile.DataRoots{}, workspaceprofile.ErrInvalid
	}
	a.workspaceDataMu.RLock()
	defer a.workspaceDataMu.RUnlock()
	if a.workspaceDataMigrating {
		return workspaceprofile.DataRoots{}, workspaceprofile.ErrDataBusy
	}
	return a.profileStoreForRead().ResolveDataRoots(filepath.Clean(workspace))
}

// WorkspacePrepareDataMove validates the existing profile and reads both sides
// without writing; a ticket is not permission to execute the move.
func (a *App) WorkspacePrepareDataMove(ctx context.Context, id string, revision int, location string) (workspaceprofile.DataMovePreview, error) {
	owner := callerWindowName(ctx)
	if owner == "" {
		return workspaceprofile.DataMovePreview{}, workspaceprofile.ErrUnavailable
	}
	return a.dataMigrator().Prepare(ctx, owner, workspaceprofile.DataMoveRequest{ID: id, Revision: revision, Location: workspaceprofile.DataLocation(location)})
}

// WorkspacePrepareProfileDataMove prepares a data move for a workspace that
// does not exist yet. It writes nothing: no profile, no directory, no copy.
func (a *App) WorkspacePrepareProfileDataMove(ctx context.Context, draft workspaceprofile.SaveRequest, location string) (workspaceprofile.DataMovePreview, error) {
	owner := callerWindowName(ctx)
	if owner == "" {
		return workspaceprofile.DataMovePreview{}, workspaceprofile.ErrUnavailable
	}
	return a.dataMigrator().PrepareNew(ctx, owner, workspaceprofile.NewDataMoveRequest{
		Draft: draft, Location: workspaceprofile.DataLocation(location)})
}

func (a *App) WorkspaceCancelDataMove(ctx context.Context, ticket string) {
	migrator := a.dataMigrator()
	if name := callerWindowName(ctx); name != "" {
		migrator.Cancel(name, ticket)
	}
	if identity := callerWindowIdentity(ctx); identity != "" && identity != callerWindowName(ctx) {
		migrator.Cancel(identity, ticket)
	}
}

// WorkspaceChooseDataMove records which side the user explicitly selected for
// a retained-old-copy or modified-old-copy conflict before applying the move.
func (a *App) WorkspaceChooseDataMove(ctx context.Context, ticket, decision string) error {
	// 与 WorkspacePrepareDataMove 的票据 owner 口径保持一致（调用方窗口名）。
	owner := callerWindowName(ctx)
	if owner == "" {
		return workspaceprofile.ErrUnavailable
	}
	return a.dataMigrator().Choose(owner, ticket, decision)
}

func (a *App) workspaceLifecycleOwner(ctx context.Context) (string, error) {
	win := callerWindow(ctx)
	if win == nil {
		return "", workspaceprofile.ErrUnavailable
	}
	state := a.winReg.Get(win.Name())
	if state == nil || state.Window() != win {
		return "", workspaceprofile.ErrUnavailable
	}
	switch state.Startup().Mode {
	case windowModeMain:
		return callerWindowIdentity(ctx), nil
	case windowreg.ModeSettings:
		// The settings window is allowed to manage workspace data only while
		// its originating editor window is still a live main window.
		owner := a.winReg.Get(state.Startup().Origin)
		if owner == nil || owner.Startup().Mode != windowModeMain || owner.Window() == nil {
			return "", workspaceprofile.ErrUnavailable
		}
		if pinned := state.SettingsOwner(); pinned != nil && pinned != owner {
			return "", workspaceprofile.ErrUnavailable
		}
		return callerWindowIdentity(ctx), nil
	default:
		return "", workspaceprofile.ErrUnavailable
	}
}

// WorkspaceDiscoverData reports preserved external data for the exact project
// path, without touching disk or writing configuration.
func (a *App) WorkspaceDiscoverData(ctx context.Context, workspace string) ([]workspaceprofile.RetiredDataCandidate, error) {
	if _, err := a.workspaceLifecycleOwner(ctx); err != nil {
		return nil, err
	}
	return a.dataMigrator().DiscoverData(ctx, workspace)
}

// WorkspacePrepareImport inspects an import/restore into an existing active
// workspace and returns a proposal bound to source/target manifests.
func (a *App) WorkspacePrepareImport(ctx context.Context, targetID string, targetRevision int, sourceKind, sourceID string) (workspaceprofile.DataImportPreview, error) {
	owner, err := a.workspaceLifecycleOwner(ctx)
	if err != nil {
		return workspaceprofile.DataImportPreview{}, err
	}
	return a.dataMigrator().PrepareImport(ctx, owner, targetID, targetRevision, sourceKind, sourceID)
}

func (a *App) WorkspaceApplyImport(ctx context.Context, ticket string) (workspaceprofile.DataImportResult, error) {
	owner, err := a.workspaceLifecycleOwner(ctx)
	if err != nil {
		return workspaceprofile.DataImportResult{}, err
	}
	return a.dataMigrator().ApplyImport(ctx, owner, ticket)
}

// WorkspacePrepareRestoreData prepares restoring retired/backup data into a
// new workspace profile at the draft major directory.
func (a *App) WorkspacePrepareRestoreData(ctx context.Context, draft workspaceprofile.SaveRequest, sourceKind, sourceID string, relink bool) (workspaceprofile.DataImportPreview, error) {
	owner, err := a.workspaceLifecycleOwner(ctx)
	if err != nil {
		return workspaceprofile.DataImportPreview{}, err
	}
	return a.dataMigrator().PrepareRestoreNew(ctx, owner, workspaceprofile.RestoreNewRequest{
		Draft: draft, SourceKind: sourceKind, SourceID: sourceID, Relink: relink})
}

func (a *App) WorkspaceApplyRestoreData(ctx context.Context, ticket string, draft workspaceprofile.SaveRequest) (workspaceprofile.DataImportResult, error) {
	owner, err := a.workspaceLifecycleOwner(ctx)
	if err != nil {
		return workspaceprofile.DataImportResult{}, err
	}
	return a.dataMigrator().ApplyRestoreNew(ctx, owner, ticket, draft)
}

// WorkspaceDataOverview lists active/retired/backup/interrupted/unknown data
// areas on demand for the storage settings pane.
func (a *App) WorkspaceDataOverview(ctx context.Context) (workspaceprofile.WorkspaceDataOverview, error) {
	if _, err := a.workspaceLifecycleOwner(ctx); err != nil {
		return workspaceprofile.WorkspaceDataOverview{}, err
	}
	return a.dataMigrator().Overview(ctx)
}

// WorkspaceDataDelete removes one verified retired/backup/interrupted entry.
func (a *App) WorkspaceDataDelete(ctx context.Context, key string) (workspaceprofile.DataDeleteResult, error) {
	if _, err := a.workspaceLifecycleOwner(ctx); err != nil {
		return workspaceprofile.DataDeleteResult{}, err
	}
	return a.dataMigrator().DeleteData(ctx, key)
}

func (a *App) WorkspaceApplyDataMove(ctx context.Context, ticket string) (workspaceprofile.Profile, error) {
	return a.dataMigrator().Apply(ctx, callerWindowName(ctx), ticket)
}

// WorkspaceSaveProfileWithDataMove applies a prepared migration ticket and then
// saves the remaining draft metadata against the advanced revision. A metadata
// failure leaves the migrated location committed; retrying the save is safe.
//
// A ticket for a workspace that does not exist yet carries the reserved id and
// the original draft: the migrator publishes the data copy and writes the
// profile itself, so no intermediate configuration is left behind.
func (a *App) WorkspaceSaveProfileWithDataMove(ctx context.Context, draft workspaceprofile.SaveRequest, ticket string) (workspaceprofile.Profile, error) {
	store, err := a.profileStore(ctx)
	if err != nil {
		return workspaceprofile.Profile{}, err
	}
	owner := callerWindowName(ctx)
	migrator := a.dataMigrator()
	if migrator.IsNewProfileTicket(owner, ticket) {
		return migrator.ApplyNew(ctx, owner, ticket, draft)
	}
	moved, err := migrator.Apply(ctx, owner, ticket)
	if err != nil {
		return workspaceprofile.Profile{}, err
	}
	draft.ID = moved.ID
	draft.ExpectedRevision = moved.Revision
	draft.WorkspaceDataLocation = moved.WorkspaceDataLocation
	return store.SaveProfile(draft)
}

// ==================== 快捷 Git 宿主受控执行（绑定面） ====================
//
// 与 WorkspaceRepoOwnership 同一边界：只认真实调用主窗口 + 该窗口当前登记的工作区。
// 前端在用户确认后先取一张短期计划票据（GitPrepareRepoExec）；提交 / 推送 / 远端核实
// 绑定只认票据里的仓库、分支、推送目标与文件集合——模型、插件或任意 JS 参数都不能
// 扩大用户实际选中的范围。票据绑定窗口实例、会话、工作区与配置修订，并在每次执行
// 前复核窗口工作区与档案修订；仓库实时分支 / HEAD / 推送目标 / 文件清单在签发时核对。

func (a *App) gitExecPlanGuard() *gitinfo.RepoPlanGuard {
	a.gitExecPlanOnce.Do(func() {
		a.gitExecPlans = gitinfo.NewRepoPlanGuard(5 * time.Minute)
	})
	return a.gitExecPlans
}

func gitRepoHeadNorm(head string) string {
	text := strings.TrimSpace(head)
	if text == "(initial)" {
		return ""
	}
	return text
}

// gitRepoCaller 返回调用方主窗口实例键与当前登记的工作区根。
func (a *App) gitRepoCaller(ctx context.Context) (string, string, error) {
	win := callerWindow(ctx)
	if win == nil || ctx.Err() != nil {
		return "", "", fmt.Errorf("%w：缺少调用主窗口", gitinfo.ErrRepoPlanInvalid)
	}
	state := a.winReg.Get(win.Name())
	if state == nil || state.Window() != win || state.Startup().Mode != windowModeMain {
		return "", "", fmt.Errorf("%w：调用窗口不是有效主窗口", gitinfo.ErrRepoPlanInvalid)
	}
	origin := filepath.Clean(state.Workspace())
	if !filepath.IsAbs(origin) {
		return "", "", fmt.Errorf("%w：窗口未登记工作区", gitinfo.ErrRepoPlanInvalid)
	}
	return callerWindowIdentity(ctx), origin, nil
}

// findGitRepoProfile 按 ID 与修订取工作区档案，并要求主目录就是调用窗口的工作区。
func (a *App) findGitRepoProfile(workspaceID string, revision int, origin string) (workspaceprofile.Profile, error) {
	profiles, err := a.profileStoreForRead().List()
	if err != nil {
		return workspaceprofile.Profile{}, fmt.Errorf("%w：工作区档案不可读", gitinfo.ErrRepoPlanInvalid)
	}
	for _, profile := range profiles {
		if profile.ID != workspaceID {
			continue
		}
		if profile.Revision != revision {
			return workspaceprofile.Profile{}, fmt.Errorf("%w：工作区配置已变化（修订 %d → %d）", gitinfo.ErrRepoPlanInvalid, revision, profile.Revision)
		}
		for _, root := range profile.Roots {
			if root.ID == profile.Major && pathKeyForCompare(root.Path) == pathKeyForCompare(origin) {
				return profile, nil
			}
		}
		return workspaceprofile.Profile{}, fmt.Errorf("%w：当前窗口不是该工作区的主目录", gitinfo.ErrRepoPlanInvalid)
	}
	return workspaceprofile.Profile{}, fmt.Errorf("%w：工作区档案不存在", gitinfo.ErrRepoPlanInvalid)
}

func gitProfileHasRoot(profile workspaceprofile.Profile, root string) bool {
	key := pathKeyForCompare(root)
	for _, item := range profile.Roots {
		if key != "" && pathKeyForCompare(item.Path) == key {
			return true
		}
	}
	return false
}

func (a *App) verifyGitExecLiveState(dir, branch, expectedHead string) error {
	status, err := gitinfo.StatusFor(dir)
	if err != nil || status == nil || !status.Available {
		return fmt.Errorf("%w：无法核验仓库当前状态", gitinfo.ErrRepoPlanInvalid)
	}
	if pathKeyForCompare(status.Root) != pathKeyForCompare(dir) {
		return fmt.Errorf("%w：目录不是该仓库工作树顶层", gitinfo.ErrRepoPlanInvalid)
	}
	if strings.TrimSpace(status.Branch) != strings.TrimSpace(branch) {
		return fmt.Errorf("%w：当前分支已变化", gitinfo.ErrRepoPlanInvalid)
	}
	if gitRepoHeadNorm(status.Head) != strings.TrimSpace(expectedHead) {
		return fmt.Errorf("%w：HEAD 已变化", gitinfo.ErrRepoPlanInvalid)
	}
	return nil
}

// verifyGitExecGrant 复核票据仍然属于当前窗口的工作区、档案修订与登记目录。
func (a *App) verifyGitExecGrant(ctx context.Context, grant gitinfo.RepoPlanGrant, root string) error {
	_, origin, err := a.gitRepoCaller(ctx)
	if err != nil {
		return err
	}
	if pathKeyForCompare(origin) != pathKeyForCompare(grant.StyleRoot) {
		return fmt.Errorf("%w：当前窗口工作区已切换", gitinfo.ErrRepoPlanInvalid)
	}
	profile, err := a.findGitRepoProfile(grant.WorkspaceID, grant.ConfigRevision, origin)
	if err != nil {
		return err
	}
	if !gitProfileHasRoot(profile, root) {
		return fmt.Errorf("%w：仓库不属于该工作区", gitinfo.ErrRepoPlanInvalid)
	}
	// 签发时计划里的每个仓库现在都仍须属于档案（成员被移除即整张票据失效）。
	for _, entry := range grant.Entries {
		if !gitProfileHasRoot(profile, entry.Root) {
			return fmt.Errorf("%w：计划内仓库已被移出工作区", gitinfo.ErrRepoPlanInvalid)
		}
	}
	return nil
}

// GitPrepareRepoExec 校验冻结计划并签发短期执行票据。
func (a *App) GitPrepareRepoExec(ctx context.Context, grant gitinfo.RepoPlanGrant) (string, error) {
	windowKey, origin, err := a.gitRepoCaller(ctx)
	if err != nil {
		return "", err
	}
	if pathKeyForCompare(grant.StyleRoot) != pathKeyForCompare(origin) {
		return "", fmt.Errorf("%w：计划根与当前窗口工作区不一致", gitinfo.ErrRepoPlanInvalid)
	}
	profile, err := a.findGitRepoProfile(grant.WorkspaceID, grant.ConfigRevision, origin)
	if err != nil {
		return "", err
	}
	if len(grant.Entries) == 0 {
		return "", fmt.Errorf("%w：没有勾选任何仓库", gitinfo.ErrRepoPlanInvalid)
	}
	checked := make(map[string]bool, len(grant.Entries))
	for i := range grant.Entries {
		entry := &grant.Entries[i]
		entry.Root = filepath.Clean(strings.TrimSpace(entry.Root))
		rootKey := pathKeyForCompare(entry.Root)
		if rootKey == "" || checked[rootKey] {
			return "", fmt.Errorf("%w：仓库根重复或无效", gitinfo.ErrRepoPlanInvalid)
		}
		if !filepath.IsAbs(entry.Root) || !gitProfileHasRoot(profile, entry.Root) {
			return "", fmt.Errorf("%w：仓库不属于当前工作区", gitinfo.ErrRepoPlanInvalid)
		}
		checked[rootKey] = true
		if err := a.verifyGitExecLiveState(entry.Root, entry.Branch, entry.ExpectedHead); err != nil {
			return "", err
		}
		if grant.Action == gitinfo.RepoActionPush || grant.Action == gitinfo.RepoActionCommitPush {
			if err := gitinfo.CheckExplicitPushTarget(entry.Root, entry.Remote, entry.RemoteBranch); err != nil {
				return "", fmt.Errorf("%w：%v", gitinfo.ErrRepoPlanInvalid, err)
			}
		}
		if grant.Action == gitinfo.RepoActionCommit || grant.Action == gitinfo.RepoActionCommitPush {
			paths, err := gitinfo.NormalizeRepoCommitPaths(entry.CommitPaths)
			if err != nil {
				return "", err
			}
			entry.CommitPaths = paths
			changed, err := gitinfo.ChangedPaths(entry.Root)
			if err != nil {
				return "", fmt.Errorf("%w：无法列出待提交路径", gitinfo.ErrRepoPlanInvalid)
			}
			allowed := make(map[string]bool, len(changed))
			for _, p := range changed {
				allowed[pathKeyForCompare(p)] = true
			}
			for _, p := range paths {
				if !allowed[pathKeyForCompare(p)] {
					return "", fmt.Errorf("%w：提交路径不在宿主持有的改动清单里（%s）", gitinfo.ErrRepoPlanInvalid, p)
				}
			}
		} else if len(entry.CommitPaths) > 0 {
			return "", fmt.Errorf("%w：仅推送计划不应携带提交路径", gitinfo.ErrRepoPlanInvalid)
		}
	}
	return a.gitExecPlanGuard().Issue(windowKey, grant)
}

// GitCommitAndPushToFor 按票据提交并推送到显式目标。
func (a *App) GitCommitAndPushToFor(ctx context.Context, token, dir, message string, paths []string, remote, branch string) (*gitinfo.GitRepoExecResult, error) {
	windowKey, _, err := a.gitRepoCaller(ctx)
	if err != nil {
		return nil, err
	}
	guard := a.gitExecPlanGuard()
	grant, entry, err := guard.AuthorizeCommitAndPush(token, windowKey, dir, message, paths, remote, branch)
	if err != nil {
		return nil, err
	}
	if err := a.verifyGitExecGrant(ctx, grant, entry.Root); err != nil {
		return nil, err
	}
	if err := a.verifyGitExecLiveState(entry.Root, entry.Branch, entry.ExpectedHead); err != nil {
		return nil, err
	}
	gitinfo.TouchStatus(a.gitinfoService, entry.Root)
	res, err := gitinfo.CommitAndPushTo(entry.Root, message, paths, entry.Remote, entry.RemoteBranch)
	if res != nil {
		guard.RecordCommit(token, entry.Root, res.CommitSHA)
		guard.RecordPush(token, entry.Root, res.PushSucceeded)
	}
	gitinfo.TouchStatus(a.gitinfoService, entry.Root)
	return res, err
}

// GitCommitOnlyFor 按票据只提交（不推送）。
func (a *App) GitCommitOnlyFor(ctx context.Context, token, dir, message string, paths []string) (*gitinfo.GitRepoExecResult, error) {
	windowKey, _, err := a.gitRepoCaller(ctx)
	if err != nil {
		return nil, err
	}
	guard := a.gitExecPlanGuard()
	grant, entry, err := guard.AuthorizeCommit(token, windowKey, dir, message, paths)
	if err != nil {
		return nil, err
	}
	if err := a.verifyGitExecGrant(ctx, grant, entry.Root); err != nil {
		return nil, err
	}
	if err := a.verifyGitExecLiveState(entry.Root, entry.Branch, entry.ExpectedHead); err != nil {
		return nil, err
	}
	gitinfo.TouchStatus(a.gitinfoService, entry.Root)
	res, err := gitinfo.CommitOnly(entry.Root, message, paths)
	if res != nil {
		guard.RecordCommit(token, entry.Root, res.CommitSHA)
	}
	gitinfo.TouchStatus(a.gitinfoService, entry.Root)
	return res, err
}

// GitPushToFor 按票据只推送到显式远端 / 分支（含失败后的只重试推送）。
func (a *App) GitPushToFor(ctx context.Context, token, dir, remote, branch string) (*gitinfo.GitRepoExecResult, error) {
	windowKey, _, err := a.gitRepoCaller(ctx)
	if err != nil {
		return nil, err
	}
	guard := a.gitExecPlanGuard()
	grant, entry, err := guard.AuthorizePush(token, windowKey, dir, remote, branch)
	if err != nil {
		return nil, err
	}
	if err := a.verifyGitExecGrant(ctx, grant, entry.Root); err != nil {
		return nil, err
	}
	expectedHead, err := guard.ExpectedHeadForPush(token, windowKey, entry.Root)
	if err != nil {
		return nil, err
	}
	if err := a.verifyGitExecLiveState(entry.Root, entry.Branch, expectedHead); err != nil {
		return nil, err
	}
	gitinfo.TouchStatus(a.gitinfoService, entry.Root)
	res, err := gitinfo.PushTo(entry.Root, entry.Remote, entry.RemoteBranch)
	if res != nil {
		guard.RecordPush(token, entry.Root, res.PushSucceeded)
	}
	gitinfo.TouchStatus(a.gitinfoService, entry.Root)
	return res, err
}

// GitRemoteBranchHead 按票据只读核实远端目标分支 SHA（网络中断后决定是否重推）。
func (a *App) GitRemoteBranchHead(ctx context.Context, token, dir, remote, branch string) (string, error) {
	windowKey, _, err := a.gitRepoCaller(ctx)
	if err != nil {
		return "", err
	}
	guard := a.gitExecPlanGuard()
	grant, entry, err := guard.AuthorizeRemoteHead(token, windowKey, dir, remote, branch)
	if err != nil {
		return "", err
	}
	if err := a.verifyGitExecGrant(ctx, grant, entry.Root); err != nil {
		return "", err
	}
	return gitinfo.RemoteBranchHead(entry.Root, entry.Remote, entry.RemoteBranch)
}

// GitChangedPathsFor 列出工作区待提交路径（只读；宿主签发票据时会再按自己的清单复核）。
func (a *App) GitChangedPathsFor(dir string) ([]string, error) {
	return gitinfo.ChangedPaths(dir)
}
