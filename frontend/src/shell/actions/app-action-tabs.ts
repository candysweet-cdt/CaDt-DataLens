// shell/app-action-tabs.ts：app_control 文件/标签动作（main.js 拆分 MB7b）。
// open_file / open_folder / activate_tab / close_tab / reopen_closed_tab / move_tab /
// split_open / split_editor / move_tab_to_group / focus_editor_group / merge_editor_groups
// 十一个 case 的执行体，从 runAppAction 的 switch 迁入（查表直达）。
type AnyFn = (...args: any[]) => any;
type AppTabsDeps = {
    openPathsHere: AnyFn; findDocByPath: AnyFn; appActionDocInfo: AnyFn; openFolderWorkspace: AnyFn;
    appActionResolveDoc: AnyFn; activateTabRefOf: AnyFn; activateTabMissingText: AnyFn; activateDoc: AnyFn;
    closeDocsWithConfirm: AnyFn; requestCloseDoc: AnyFn; reopenClosedTab: AnyFn;
    groupOfDoc: AnyFn; moveTabInGroup: AnyFn; groupDocs: AnyFn; appActionWorkspacePath: AnyFn;
    workspaceFolder: () => string | null; docs: () => any[]; file: () => any;
    currentRoot: () => string; editorGroupsMod: () => any;
};

export function createAppTabActions(deps: AppTabsDeps): Record<string, (p: any, ctx: any) => any> {
    return {
        open_file: async (p) => {
            const target = String(p.path || '').trim();
            if (!target) throw new Error('open_file 需要 path');
            await deps.openPathsHere([target], {readOnly: !!p.readOnly});
            const doc = deps.findDocByPath(target);
            if (!doc) throw new Error('打开失败或文件不存在：' + target);
            return {opened: deps.appActionDocInfo(doc), tabs: deps.docs().length};
        },
        open_folder: (p) => {
            const dir = String(p.dir || '').trim();
            if (!dir) throw new Error('open_folder 需要 dir');
            deps.openFolderWorkspace(dir);
            return {workspace: deps.workspaceFolder() || dir};
        },
        activate_tab: async (p) => {
            const doc = deps.appActionResolveDoc(deps.activateTabRefOf(p)); // id > index > path，id 按 data-doc-id 精确 reveal
            if (!doc) throw new Error('找不到标签：' + deps.activateTabMissingText(p));
            await deps.activateDoc(doc); if (p.id != null && deps.editorGroupsMod().revealTabById) deps.editorGroupsMod().revealTabById(doc.id);
            return {active: deps.appActionDocInfo(deps.file())};
        },
        close_tab: (p) => {
            const target = p.target == null ? 'active' : p.target;
            if (target === 'all') {
                const targets = deps.docs().slice();
                const count = targets.length;
                const pendingConfirmation = targets.some(doc => doc.dirty);
                deps.closeDocsWithConfirm(targets, '关闭全部标签页？未保存的修改将丢弃。');
                return {closing: 'all', count, pendingConfirmation};
            }
            if (target === 'unmodified') {
                const list = deps.docs().filter((doc: any) => !doc.dirty);
                deps.closeDocsWithConfirm(list.slice(), '关闭全部未修改标签页？');
                return {closing: 'unmodified', count: list.length, pendingConfirmation: false};
            }
            const doc = deps.appActionResolveDoc(target);
            if (!doc) throw new Error('找不到标签：' + target);
            const info = deps.appActionDocInfo(doc);
            deps.requestCloseDoc(doc);
            // 空白草稿可能有 dirty 标记但会直接关闭，按请求后的实际状态报告。
            const pendingConfirmation = deps.docs().includes(doc);
            return {closing: info, pendingConfirmation, note: pendingConfirmation ? '该标签有未保存修改，已弹出确认框等待用户选择' : '已关闭'};
        },
        reopen_closed_tab: async () => {
            const requestedPath = await deps.reopenClosedTab();
            const reopened = requestedPath ? deps.findDocByPath(requestedPath) : null;
            return {active: deps.appActionDocInfo(deps.file()), requestedPath: requestedPath || null,
                reopened: reopened ? deps.appActionDocInfo(reopened) : null};
        },
        move_tab: (p) => {
            const src = deps.appActionResolveDoc(p.source);
            const dst = deps.appActionResolveDoc(p.target);
            if (!src || !dst) throw new Error('move_tab 需要 source 与 target（索引或路径）');
            if (src === dst) throw new Error('source 与 target 是同一标签');
            const group = deps.groupOfDoc(src.id);
            if (!group || !group.docIds.includes(dst.id)) throw new Error('两个标签不在同一分栏，无法移动');
            deps.moveTabInGroup(group.id, src.id, dst.id, p.before !== false);
            return {order: deps.groupDocs(group).map((doc: any) => doc.name)};
        },
        // —— 编辑器分组（完整分组操作）：索引 0 起或分组 id（g12）都能定位 ——
        split_open: async (p) => {
            // 两个文件左右（或上下）并排：先都开在当前组，再把右侧标签拆到新组
            const rawPaths = Array.isArray(p.paths) ? p.paths : [p.left, p.right];
            const paths = rawPaths.map((item: any) => deps.appActionWorkspacePath(item)).filter(Boolean);
            if (paths.length !== 2) throw new Error('split_open 需要 paths: [左文件, 右文件]（或 left / right）');
            if (paths[0].replace(/\\/g, '/').toLowerCase() === paths[1].replace(/\\/g, '/').toLowerCase()) {
                throw new Error('两个路径相同');
            }
            if (!deps.currentRoot()) throw new Error('没有打开工作区');
            await deps.openPathsHere(paths, {});
            const leftDoc = deps.findDocByPath(paths[0]);
            const rightDoc = deps.findDocByPath(paths[1]);
            if (!leftDoc || !rightDoc) {
                throw new Error('文件未全部打开（检查路径是否存在）：' + paths.filter((path: any) => !deps.findDocByPath(path)).join(' / '));
            }
            // 已经分属不同分组：无需再拆，直接报现状
            const leftGroup = deps.editorGroupsMod().groupOfDoc(leftDoc.id);
            const rightGroup = deps.editorGroupsMod().groupOfDoc(rightDoc.id);
            if (leftGroup && rightGroup && leftGroup.id !== rightGroup.id) {
                return {split: {ok: true, already: true}, groups: deps.editorGroupsMod().groupSnapshot()};
            }
            const result = deps.editorGroupsMod().splitDocToGroup(rightDoc.id, p.side || 'right');
            if (!result.ok) throw new Error(result.error || '拆分失败');
            return {split: result, groups: deps.editorGroupsMod().groupSnapshot()};
        },
        split_editor: (p) => {
            const doc = deps.appActionResolveDoc(p.target);
            if (!doc) throw new Error('找不到要拆分的标签：' + (p.target == null ? 'active' : p.target));
            const result = deps.editorGroupsMod().splitDocToGroup(doc.id, p.side || 'right');
            if (!result.ok) throw new Error(result.error || '拆分失败');
            return {split: result, groups: deps.editorGroupsMod().groupSnapshot()};
        },
        move_tab_to_group: (p) => {
            const doc = deps.appActionResolveDoc(p.target);
            if (!doc) throw new Error('找不到标签：' + (p.target == null ? 'active' : p.target));
            if (p.group == null || p.group === '') throw new Error('move_tab_to_group 需要 group（索引或分组 id，见 get_state 的 editorGroups）');
            const result = deps.editorGroupsMod().moveDocToGroup(doc.id, p.group);
            if (!result.ok) throw new Error(result.error || '移动失败');
            return {moved: result.group, groups: deps.editorGroupsMod().groupSnapshot()};
        },
        focus_editor_group: (p) => {
            if (p.group == null || p.group === '') throw new Error('focus_editor_group 需要 group（索引或分组 id）');
            const result = deps.editorGroupsMod().focusEditorGroup(p.group);
            if (!result.ok) throw new Error(result.error || '切换失败');
            return {focused: {index: result.index, id: result.id}, groups: deps.editorGroupsMod().groupSnapshot()};
        },
        merge_editor_groups: (p) => {
            const result = deps.editorGroupsMod().mergeEditorGroup(p.group, p.into);
            if (!result.ok) throw new Error(result.error || '合并失败');
            return {merged: result.group, groups: deps.editorGroupsMod().groupSnapshot()};
        },
    };
}
