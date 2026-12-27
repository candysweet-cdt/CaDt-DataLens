// named-sessions.js：命名标签会话的恢复编排（方案 tab-session-save.md 阶段 1）。
// factory + 显式依赖注入，所有 deps 惰性求值。负责：
//   · saveNamedSession(name)：把当前现场编码成快照写进 store（不碰自动槽）
//   · openNamedSession(id)：确认后关当前现场 → 重建文件标签/分屏/虚拟标签 → 触发一次自动槽同步
//   · deleteNamedSession(id) / listNamedSessions()：透传 store
// 不自己 splice deps.docs / 不直接 remove pane：关闭一律走 deps.closeDocsWithConfirm → closeDocNow
// 的 tabUnmount 契约；虚拟标签重建一律走各域 openXxxTab 创建点。

import {defaultMediaMode} from '../../core/formats.ts';
import {
    isVirtualRestorable,
    serializeTextVirtual,
    serializeVirtual,
    sessionPathKey,
} from './tab-session-codec.ts';

let idSeq = 0;
function nextId() {
    idSeq += 1;
    return 's-' + Date.now().toString(36) + '-' + idSeq.toString(36);
}

export function createNamedSessions(depsInput: any) {
    // 传工厂函数时延迟求值（避开 bridgeUI 等下方声明的 TDZ）；Proxy 让下面 deps.xxx
    // 的写法零改动，每次访问都取最新上下文，不拍 let 快照。
    const deps = typeof depsInput === 'function'
        ? new Proxy({}, {get(_t: any, key: any) { return depsInput()[key]; }})
        : depsInput;
    /** @param {string} msg */
    const warn = (msg: string) => { if (typeof deps.logFrontend === 'function') deps.logFrontend('warn', msg); };
    /** @param {string} msg */
    const info = (msg: string) => { if (typeof deps.logFrontend === 'function') deps.logFrontend('info', msg); };
    /** @param {string} msg @param {boolean} [isErr] */
    const flash = (msg: string, isErr?: boolean) => { if (typeof deps.flash === 'function') deps.flash(msg, isErr); };

    // serializeSplitSession / deserializeSplitSession 口径与 session-restore.js 完全一致
    // （分屏节点存 group 索引，恢复时映射回 gid）。这里再带一份纯函数，避免跨模块耦合工厂私有函数。
    function serializeSplit(node: any, gidToIdx: any): any {
        if (typeof node === 'string') return gidToIdx.has(node) ? gidToIdx.get(node) : null;
        if (!node) return null;
        const a: any = serializeSplit(node && node.a, gidToIdx);
        const b: any = serializeSplit(node && node.b, gidToIdx);
        if (a == null) return b;
        if (b == null) return a;
        return {dir: node.dir, ratio: node.ratio, a, b};
    }
    function deserializeSplit(node: any, idxToGid: any): any {
        if (typeof node === 'number') return idxToGid.has(node) ? idxToGid.get(node) : null;
        if (!node || typeof node !== 'object') return null;
        const a: any = deserializeSplit(node.a, idxToGid);
        const b: any = deserializeSplit(node.b, idxToGid);
        if (a == null || b == null) return a ?? b;
        return {dir: node.dir === 'h' ? 'h' : 'v', ratio: Math.min(0.8, Math.max(0.2, Number(node.ratio) || 0.5)), a, b};
    }

    // snapshotFromState：把当前 docs / editorGroups / splitRoot / 虚拟标签编码成快照。
    // modes 用原始 path 作键、views 用 sessionPathKey 归一键（附录 A1：与 serializeSession 一致）。
    function snapshotFromState(name: any) {
        const docs = deps.docs || [];
        const groups: any[] = [];
        const gidToIdx = new Map();
        for (const g of (deps.editorGroups || [])) {
            const tabs = (deps.groupDocs(g) || []).filter((d:any) => !d.sideChatMeta?.ownerId ||
                !deps.aiPanel?.bridgeSideChatState(d.sideChat)?.draft);
            const entries = tabs.filter((d: any) => d.path);
            if (!entries.length && !tabs.some((d:any)=>d.sideChatMeta?.ownerId)) continue;
            gidToIdx.set(g.id, groups.length);
            groups.push({
                paths: entries.map((d: any) => d.path),
                virtuals: tabs.filter((d: any) => !d.path).map((d: any) => d.id),
                active: (docs.find((d: any) => d.id === g.activeId && d.path) || entries[0])?.path || '',
            });
        }
        const modes: Record<string, any> = {};
        const views: Record<string, any> = {};
        for (const d of docs) {
            if (!d.path) continue;
            if (d.mode) {
                modes[d.path] = defaultMediaMode(d) || (d.mode === 'sql' ? (d.sqlPrevMode || 'text') : d.mode);
            }
            if (typeof deps.rememberDocView === 'function') deps.rememberDocView(d);
            const view = deps.knownDocViews && deps.knownDocViews.get(sessionPathKey(d.path));
            if (view) views[sessionPathKey(d.path)] = view;
        }
        const virtuals: any[] = [];
        for (const d of docs) {
            if (d.path) continue;
            const textSpec = serializeTextVirtual(d);
            if (textSpec) { virtuals.push(textSpec); continue; }
            const spec = serializeVirtual(d, warn);
            if (spec?.kind === 'sidechat' && spec.ownerId) {
                const g = deps.groupOfDoc(d.id);
                if (!g || !gidToIdx.has(g.id) || deps.aiPanel?.bridgeSideChatState(d.sideChat)?.draft) continue;
                Object.assign(spec,{groupIndex:gidToIdx.get(g.id),slot:g.docIds.indexOf(d.id),selected:g.activeId===d.id});
            }
            if (spec) virtuals.push(spec);
        }
        const now = Date.now();
        return {
            version: 1,
            id: nextId(),
            name: String(name == null ? '' : name).trim() || ('会话 ' + new Date(now).toLocaleString()),
            createdAt: now,
            updatedAt: now,
            workspace: deps.workspaceFolder || '',
            groups,
            split: deps.splitRoot ? serializeSplit(deps.splitRoot, gidToIdx) : null,
            modes,
            views,
            virtuals,
        };
    }

    function saveNamedSession(name: any) {
        const snap = snapshotFromState(name);
        const ok = deps.store.upsert(snap);
        if (ok) flash('已保存命名会话：' + snap.name);
        else flash('保存命名会话失败（配额已满或快照过大）', true);
        return ok ? snap : null;
    }

    function listNamedSessions() { return deps.store.list(); }
    function deleteNamedSession(id: any) {
        const ok = deps.store.remove(id);
        if (ok) flash('已删除命名会话');
        else flash('删除命名会话失败', true);
        return ok;
    }

    async function readySides(snap:any) {
        const groups = new Map<number,any[]>();
        for (const spec of snap.virtuals || []) {
            if (spec.kind !== 'sidechat' || !spec.ownerId) continue;
            try {
                await deps.aiPanel?.bridgeLoadSide(spec.sessionId);
                const state = deps.aiPanel?.bridgeSideChatState(spec.sessionId);
                if (!state?.work || state.stub || state.draft || !state.inPlace || state.ownerId !== spec.ownerId) continue;
                const index = Number.isInteger(spec.groupIndex) ? spec.groupIndex : 0;
                const rows = groups.get(index) || [];
                rows.push(spec);
                groups.set(index,rows);
            } catch (e) { warn('侧聊恢复失败 ' + String(e)); }
        }
        return groups;
    }

    // rebuildVirtual：按 spec.kind 分派到各域创建点。单个失败只记日志，不阻断其余恢复。
    async function rebuildVirtual(spec: any) {
        if (!isVirtualRestorable(spec)) { warn('命名会话跳过不可恢复的虚拟标签：' + (spec && spec.kind)); return; }
        // tabOpeners 是 bridgeUI 的聚合引用（main.js 传 getter 延迟求值），避免逐个 getter 接线。
        const t = deps.tabOpeners || {};
        try {
            switch (spec.kind) {
                case 'text': {
                    if (typeof t.openVirtualDoc === 'function') {
                        // 超限文本只存了名字：给一段占位说明，别让用户看到空白文档还以为没丢内容。
                        const content = spec.truncated
                            ? '（原文超过 256 KiB，未纳入命名会话快照）'
                            : (spec.content || '');
                        t.openVirtualDoc(spec.name || '虚拟文档', content, {
                            viewKind: spec.viewKind || 'document',
                            readOnlyFixed: !!spec.readOnlyFixed || !!spec.truncated,
                        });
                        if (spec.truncated) warn('命名会话：文本型标签「' + (spec.name || '') + '」原文超限，已用占位说明');
                    }
                    break;
                }
                case 'browser':
                    if (typeof t.openBrowserTab === 'function') t.openBrowserTab(spec.browserUrl || 'about:blank', spec.browserProfile || '', {personal: false});
                    break;
                case 'memo':
                    if (typeof t.openMemoTab === 'function') t.openMemoTab();
                    break;
                case 'terminal':
                    if (typeof t.openBgTermTab === 'function') t.openBgTermTab({jobId: spec.jobId, command: spec.command});
                    break;
                case 'apppage':
                    if (typeof t.openAppPageTab === 'function') t.openAppPageTab(spec.appPage, spec.appPageWorkspace || undefined);
                    break;
                case 'agent':
                    if (typeof t.openAgentTab === 'function') {
                        // 透传父级 id（补读磁盘转录的必要条件）与展示元数据。
                        t.openAgentTab({subId: spec.subId, toolCallId: spec.toolCallId, sessionId: spec.sessionId,
                            name: spec.agentName, parentSessionId: spec.parentSessionId,
                            agentArtifactDir: spec.agentArtifactDir, parentLabel: spec.parentLabel,
                            depth: spec.depth, task: spec.task});
                    }
                    break;
                case 'team':
                    if (typeof t.openAgentTeamTab === 'function') t.openAgentTeamTab({sessionId: spec.sessionId, title: spec.title});
                    break;
                case 'sidechat':
                    if (typeof t.openSideChatTab === 'function') {
                        const doc = t.openSideChatTab({sessionId: spec.sessionId, title: spec.title,
                            ownerId:spec.ownerId, ownerTitle: spec.ownerTitle, snapAt: spec.snapAt});
                        await doc?.activation;
                        return doc;
                    }
                    break;
                case 'composerExpand':
                    if (typeof t.openComposerExpandTab === 'function') t.openComposerExpandTab({sessionId: spec.sessionId, title: spec.title});
                    break;
                case 'groupmember':
                    if (typeof t.openGroupMemberTab === 'function') t.openGroupMemberTab({groupId: spec.groupId,
                        agentId: spec.agentId, name: spec.name, groupTitle: spec.groupTitle});
                    break;
                case 'modelPreview':
                    if (typeof t.openModelPreviewTab === 'function') t.openModelPreviewTab(spec.modelText, spec.name);
                    break;
                case 'desktopOps':
                    if (typeof t.openDesktopOpsTab === 'function') t.openDesktopOpsTab({sessionId: spec.sessionId, title: spec.title});
                    break;
                case 'orchestration':
                    if (typeof t.openOrchestrationTab === 'function') t.openOrchestrationTab({id: spec.batchId, title: spec.title, workspace: spec.workspace});                    break;
                case 'dbTable':
                case 'dbConsole':
                case 'dbRedisKey': {
                    // 附录 A5：先按 entryId 从连接列表解析出 entry 对象再传创建点（第一个参数是
                    // entry 对象而非 entryId），解析不到跳过并记日志。不存连接口令/凭据。
                    let entry: any = null;
                    if (deps.backend && typeof deps.backend.DBListConnections === 'function') {
                        const list = await deps.backend.DBListConnections() || [];
                        entry = list.find((c: any) => c && c.id === spec.entryId) || null;
                    }
                    if (!entry) { warn('命名会话跳过数据库标签（连接条目不存在）：' + spec.entryId); break; }
                    if (spec.kind === 'dbTable' && typeof t.openDbTableTab === 'function') {
                        t.openDbTableTab(entry, spec.db || 'main', {name: spec.table, kind: spec.tableKind || 'table'});
                    } else if (spec.kind === 'dbConsole' && typeof t.openDbConsoleTab === 'function') {
                        t.openDbConsoleTab(entry);
                    } else if (spec.kind === 'dbRedisKey' && typeof t.openDbRedisKeyTab === 'function') {
                        t.openDbRedisKeyTab(entry, spec.db || '', spec.redisKey);
                    }
                    break;
                }
                default:
                    warn('命名会话未实现的虚拟标签类型：' + spec.kind);
            }
        } catch (e) {
            warn('命名会话重建虚拟标签失败：' + spec.kind + ' ' + ((e as Error)?.message || e));
        }
    }

    // doOpen：真正执行「关当前现场 → 按快照重建」。用户同意后才调用（附录 A4：确认链负责
    // 征得同意，closeDocNow / doc.tabUnmount 只负责卸载）。
    async function doOpen(snap: any) {
        try {
            // 工作区守卫必须在关标签之前：快照带 workspace 且当前没有工作区时，先确认
            // 该目录没被别的窗口占用、也没被用户关闭（隐藏），否则关了当前标签却恢复不了。
            if (snap.workspace && !deps.workspaceFolder) {
                const hidden = typeof deps.isWorkspaceHidden === 'function' && deps.isWorkspaceHidden(snap.workspace);
                if (hidden) {
                    flash('命名会话的工作区 ' + snap.workspace + ' 已关闭（隐藏），未打开', true);
                    return false;
                }
                if (deps.backend && typeof deps.backend.IsWorkspaceOpen === 'function') {
                    let occupied = false;
                    try { occupied = !!(await deps.backend.IsWorkspaceOpen(snap.workspace)); }
                    catch (e) { occupied = false; } // 判定失败按未占用兜底（与 restoreSession 一致）
                    if (occupied) {
                        flash('工作区 ' + snap.workspace + ' 已在另一个窗口打开，本窗口未打开命名会话', true);
                        return false;
                    }
                }
            }
            // 关当前全部标签：逐个走 closeDocNow（内部触发 doc.tabUnmount 契约，不直接 splice）。
            for (const doc of (deps.docs || []).slice()) {
                if (typeof deps.closeDocNow === 'function') deps.closeDocNow(doc, false);
            }
            // 工作区切换：守卫已过，按既有路径打开。
            if (snap.workspace && !deps.workspaceFolder && typeof deps.openFolderWorkspace === 'function') {
                deps.openFolderWorkspace(snap.workspace);
            }
            // 注入视图：必须在 openPathsHere 之前——activateDoc 在宏任务里读后即删 pending
            // 项，晚注入会让先打开的文件拿不到保存的光标/滚动（与 session-restore 同顺序）。
            if (deps.pendingDocViews && deps.knownDocViews) {
                deps.pendingDocViews.clear();
                deps.knownDocViews.clear();
                for (const [key, view] of Object.entries(snap.views || {})) {
                    if (!key || !view || typeof view !== 'object') continue;
                    deps.knownDocViews.set(sessionPathKey(key), view);
                    deps.pendingDocViews.set(sessionPathKey(key), view);
                }
            }
            // 重建文件标签 + 分组：与 restoreSession 同款 createGroup + openPathsHere + activateDoc。
            const idxToGid = new Map();
            const sides = await readySides(snap);
            const layout = snap.groups?.length ? snap.groups : (sides.has(0) ? [{paths:[]}] : []);
            for (const [index,gspec] of layout.entries()) {
                const rows = sides.get(index) || [];
                if (!gspec.paths?.length && !rows.length) continue;
                const g = deps.createGroup();
                deps.setFocusedGroupId(g.id);
                idxToGid.set(index, g.id);
                if (gspec.paths?.length) await deps.openPathsHere(gspec.paths);
                let activeDoc = gspec.active && deps.findDocByPath(gspec.active);
                for (const spec of rows.sort((a,b)=>a.slot-b.slot)) {
                    const doc = await rebuildVirtual(spec);
                    const from = doc && g.docIds.indexOf(doc.id);
                    if (!doc || from < 0) continue;
                    if (Number.isInteger(spec.slot) && spec.slot >= 0) {
                        g.docIds.splice(from,1);
                        g.docIds.splice(spec.slot,0,doc.id);
                    }
                    if (spec.selected) activeDoc = doc;
                }
                if (activeDoc && deps.groupOfDoc(activeDoc.id) === g && g.activeId !== activeDoc.id) {
                    await deps.activateDoc(activeDoc);
                }
            }
            if (snap.split != null && typeof deps.setSplitRoot === 'function') {
                deps.setSplitRoot(deserializeSplit(snap.split, idxToGid));
            }
            // 模式：用原始 path 查 modes（附录 A1）。
            const current = deps.file && deps.file.path ? deps.findDocByPath(deps.file.path) : null;
            if (current) {
                const mode = defaultMediaMode(current) || (snap.modes && snap.modes[current.path]);
                if (mode && mode !== deps.currentMode && typeof deps.switchMode === 'function') deps.switchMode(mode);
            }
            // 重建虚拟标签（单个失败只记日志）。
            for (const spec of (snap.virtuals || [])) {
                if (spec.kind !== 'sidechat' || !spec.ownerId) await rebuildVirtual(spec);
            }

            if (typeof deps.renderEditorLayout === 'function') deps.renderEditorLayout();
            // 过程同步：只让自动槽跟上新现场，不写命名快照。
            if (typeof deps.scheduleSessionSave === 'function') deps.scheduleSessionSave();
            flash('已打开命名会话：' + snap.name);
            info('命名会话恢复：' + snap.name + '（' + (snap.groups || []).length + ' 组）');
            return true;
        } catch (e) {
            warn('命名会话恢复失败：' + (((e as Error)?.stack) || e));
            flash('命名会话恢复失败：' + (((e as Error)?.message) || e), true);
            return false;
        }
    }

    // openNamedSession：显式打开 = 先确认，再关现场 + 重建。
    async function openNamedSession(id: any) {
        const snap = deps.store.get(id);
        if (!snap) { flash('找不到该命名会话', true); return false; }

        // 工作区校验：不一致时不跨工作区塞标签（与 restoreSession 同款判定）。
        if (snap.workspace && deps.workspaceFolder &&
            sessionPathKey(snap.workspace) !== sessionPathKey(deps.workspaceFolder)) {
            flash('该快照属于工作区 ' + snap.workspace + '，请先切换到该工作区再打开', true);
            return false;
        }

        const dirty = (deps.docs || []).some((d: any) => d.dirty);
        if (dirty) {
            // 有未保存修改必须先征得同意；缺确认能力时拒绝打开，绝不静默丢弃用户修改。
            if (typeof deps.openConfirmDialog !== 'function') {
                flash('当前有未保存的修改，且无法弹出确认框，已取消打开命名会话', true);
                return false;
            }
            deps.openConfirmDialog(
                '打开命名会话「' + snap.name + '」将关闭当前所有标签页，未保存的修改将丢弃。',
                () => doOpen(snap).catch((e: any) => warn('命名会话打开回调失败：' + e)),
                '丢弃并打开', '打开命名会话', 'danger');
            return true; // 已弹出确认，结果在回调里
        }
        // 无脏标签：直接执行（doOpen 内部已 try/catch，不会抛未处理 rejection）。
        return doOpen(snap);
    }

    return {saveNamedSession, openNamedSession, deleteNamedSession, listNamedSessions, snapshotFromState, rebuildVirtual};
}
