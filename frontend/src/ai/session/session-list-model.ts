// session-list-model.ts：会话列表的**决策层**——纯函数，零 DOM、零宿主依赖。
//
// 从 ai-session-list.ts 拆出。那个文件原本是两种能力缝在一起：
//   · 前 347 行：18 个纯函数（徽标聚合 / 排序 / 分组 / 过滤命中 / 菜单项构建 / 超限判定），
//     零 DOM、零注入依赖，却拿不到一份属于自己的契约与测试；
//   · 其余 996 行：UI 渲染器，44 处 document、53 个 ctx 键——这是渲染组件的固有形态。
//
// 拆开的理由不是「行数」，而是**两种东西的验证方式完全不同**：
// 决策层可以穷举（排序稳定性、分组边界、菜单项该不该出现），
// 渲染层只能集成测。混在一个文件里，决策逻辑只能靠「跑整个列表渲染」间接验证。
//
// 依赖方向：本文件只 import L0 纯函数模块，不认识 ai-panel、不认识 DOM。
// 由 test/core/packages-boundary.test.ts 强制。

import {iconSvg} from '../../core/icons.ts';
import {renderEmptyState} from '../../core/ui/empty-state.ts';
import {aiTextOf, aiFormatSessionTime, aiFormatBytes, describeAISchedule, AI_SESSION_READ_LIMIT} from '../core/ai-constants.ts';
import {sessionActivityTs} from './ai-session-store.ts';
import {planAwaitingUserReply} from '../core/ai-plan-file.ts';
import {isMultiWorkspace} from '../../core/root-scope.ts';
import {formatCount} from '../../core/humanize.ts';
import {isWorkspaceHidden} from './hidden-workspaces.ts';

// 活动栏「AI 会话」图标状态点的聚合（纯函数，env 注入判定，便于单测）：
// 只统计当前工作区的非归档会话，按 error > pending > done 取最高优先级的一个；
// running / '' 不产生点。当前工作区键为空时一律不显示（未打开工作区）。

// ===== 会话排序与徽章（aggregateSessionBadge / orderSessionsWithSides / orderSessionsWithOrchestration） =====
export function aggregateSessionBadge(sessions: any, env: any) {
    const list = Array.isArray(sessions) ? sessions : [];
    const statusOf = typeof env.sessionStatus === 'function' ? env.sessionStatus : () => '';
    const keyOf = typeof env.workspaceKeyOf === 'function' ? env.workspaceKeyOf : () => '';
    const currentKey = typeof env.currentWorkspaceKey === 'function' ? env.currentWorkspaceKey() : '';
    if (!currentKey) return '';
    let hasError = false;
    let hasPending = false;
    let hasDone = false;
    for (const session of list) {
        if (!session || session.archivedAt) continue;
        if (keyOf(session) !== currentKey) continue;
        const status = statusOf(session);
        if (status === 'error') hasError = true;
        else if (status === 'pending') hasPending = true;
        else if (status === 'done') hasDone = true;
    }
    if (hasError) return 'error';
    if (hasPending) return 'pending';
    if (hasDone) return 'done';
    return '';
}

// 计划待批准是否需要用户注意（会话列表 pending/info 角标的判定之一，纯函数便于单测）。
// AI 正在为这份计划工作时（用户点「继续规划」发来修订意见、新一轮在跑），流挂着就不算
// 「等用户动手」——列表应显示 running 而非 pending。与 planApprovalMessage 的 streamOf
// 前置判定同源：流在跑时审批卡也隐藏。用户已对计划发言（继续规划讨论中、审批卡已收起）
// 时同样不算——与「计划等待批准」横条的收起判定（planAwaitingUserReply）同源，不再反复
// 提示批准；计划重新提交（ts 更新）后角标自然回来。
export function planPendingNeedsAttention(session: any, hasStream: any) {
    return !!(session && session.planMode && session.activePlan &&
        session.activePlan.status === 'pending' && !hasStream &&
        planAwaitingUserReply(session));
}

// 支线紧跟母会话：按传入顺序（已按活跃度排序）铺平，再把每条支线插到它的母会话之后。
// 母会话已删除、或 sideOf 成环时按普通会话处理——渲染不能因为元数据坏了就少一条会话。
export function orderSessionsWithSides(list: any) {
    const source = Array.isArray(list) ? list : [];
    const byId = new Map(source.map((session: any) => [session.id, session]));
    const children = new Map();
    const roots: any[] = [];
    for (const session of source) {
        const parent = session && session.sideOf ? byId.get(session.sideOf) : null;
        if (parent && parent !== session) {
            if (!children.has(parent.id)) children.set(parent.id, []);
            children.get(parent.id).push(session);
        } else {
            roots.push(session);
        }
    }
    const out: any[] = [];
    const seen = new Set();
    const walk = (session: any) => {
        if (!session || seen.has(session.id)) return;
        seen.add(session.id);
        out.push(session);
        for (const child of children.get(session.id) || []) walk(child);
    };
    for (const session of roots) walk(session);
    for (const session of source) walk(session);
    return out;
}

// 编排批次会话紧跟发起会话（parentSessionId 永不变；仲裁者交接不影响这里）。
// 只按业务归属分组，不复用 sideOf——批次会话要独立打开，不是分叉快照。
export function orderSessionsWithOrchestration(list: any) {
    const source = Array.isArray(list) ? list : [];
    const byId = new Map(source.map((session: any) => [session.id, session]));
    const children = new Map();
    const roots: any[] = [];
    for (const session of source) {
        const orc = session && session.orchestration;
        const parentId = orc && orc.parentSessionId;
        const parent = parentId ? byId.get(parentId) : null;
        if (parent && parent !== session && (orc.role === 'work' || orc.role === 'review')) {
            if (!children.has(parent.id)) children.set(parent.id, []);
            children.get(parent.id).push(session);
        } else {
            roots.push(session);
        }
    }
    // 新批次带 plan 内顺序（work 下标 / review x.5 / 终审 1000+）；旧会话没有 order
    // 时保持原来的活跃度顺序（稳定排序不改变相对次序）。
    for (const list of children.values()) {
        list.sort((a: any, b: any) => (Number(a.orchestration && a.orchestration.order) || 0)
            - (Number(b.orchestration && b.orchestration.order) || 0));
    }
    const out: any[] = [];
    const seen = new Set();
    const walk = (session: any) => {
        if (!session || seen.has(session.id)) return;
        seen.add(session.id);
        out.push(session);
        for (const child of children.get(session.id) || []) walk(child);
    };
    for (const session of roots) walk(session);
    for (const session of source) walk(session);
    return out;
}

// ===== 过滤与分组（sessionFilterHit / buildWorkspaceSubgroups / subgroupPageKey） =====
// 会话过滤命中（纯函数，配 ai-session-list.test.ts）：按标题或会话 ID 子串匹配，
// 大小写不敏感、去首尾空白；空串 = 不过滤（全命中）。标题取列表里实际显示的文案
//（无标题会话显示「新会话」，输入「新」也要能命中它们）。
export function sessionFilterHit(session: any, text: any) {
    const needle = String(text || '').trim().toLowerCase();
    if (!needle) return true;
    const title = String((session && session.title) || '新会话').toLowerCase();
    const id = String((session && session.id) || '').toLowerCase();
    return title.includes(needle) || id.includes(needle);
}

// 工作区分组默认展开判定（纯函数，配 ai-session-list.test.ts）：
// - 用户手动切换过该分组（override 有布尔值）→ 尊重显式选择；
// - 否则默认只展开当前工作区，其余收起；
// - 未打开工作区（currentKey 为空）时展开第一个分组，避免所有会话都藏在收起的分组里。
// 分组默认是否展开。优先级：用户显式 override > 聚焦组 > 当前工作区组 > 第一组。
// 「聚焦组」与「当前工作区」是两件事，别合并（踩过坑）：
//   · 单工作区：聚焦组 == 当前工作区（group.current）
//   · 多工作区：窗口没有绑定工作区，但**当前会话**属于某个工作区——默认该展开它，
//     而不是按名字序展开第一组（那会让用户重启后看到"当前会话那组收着、别的组开着"）。
// override 恒优先：用户手动折叠/展开过的分组不被默认规则抢走。
export function workspaceGroupExpanded(key: any, group: any, env: any) {
    const override = env && env.override && typeof env.override.get === 'function'
        ? env.override.get(key) : undefined;
    if (typeof override === 'boolean') return override;
    const focusedKey = env && typeof env.focusedKey === 'function' ? env.focusedKey() : '';
    if (focusedKey) return key === focusedKey;
    const currentKey = typeof env.currentKey === 'function' ? env.currentKey() : (env && env.currentKey) || '';
    if (currentKey) return !!(group && group.current);
    return key === (env && env.firstKey);
}

// 工作区分组排序方式（纯函数，配 ai-session-list.test.ts）：
// - resolveWorkspaceSortMode(saved, multi)：用户选过（saved 为 'name'/'recent'/'custom'）以存储为准；
//   没选过（null/undefined/非法脏值）按窗口模式缺省——单工作区 'recent'、多工作区 'name'
//   （name 固定序不随操作跳位，避免「点组头 + 新建就置顶」；recent 跟最近活动走）。
//   缺省必须**现算**：窗口模式运行时可切换、面板也可能在探针就绪前构造，构造期冻结会让
//   缺省停在旧模式（实测教训，2026-12 分区头改版复审）。
// - compareWorkspaceGroups(a, b, mode, order)：未关联工作区恒置底（与排序方式无关），再按
//   mode 比：'name' 按路径名（zh-Hans-CN）、'recent' 按 latest 倒序——这两种自动排序下当前
//   工作区组恒优先；'custom' 按用户按住组头拖出来的顺序（order = 工作区归一 key 序列），
//   当前工作区**不**强制首位（锁死首位的话单工作区窗口里永远拖不到第一），不在表里的
//   工作区（新打开的）排在表内工作区之后、彼此按名称序。
export function resolveWorkspaceSortMode(saved: any, multi: any) {
    if (saved === 'name' || saved === 'recent' || saved === 'custom') return saved;
    return multi ? 'name' : 'recent';
}

export function compareWorkspaceGroups(a: any, b: any, mode: any, order?: readonly string[]) {
    if (!!a.key !== !!b.key) return a.key ? -1 : 1;
    if (mode === 'custom') {
        const rankOf = (key: any) => {
            const at = order ? order.indexOf(String(key || '')) : -1;
            return at < 0 ? Number.POSITIVE_INFINITY : at;
        };
        const rankA = rankOf(a.key);
        const rankB = rankOf(b.key);
        if (rankA !== rankB) return rankA < rankB ? -1 : 1;
        return String(a.path || '').localeCompare(String(b.path || ''), 'zh-Hans-CN');
    }
    if (!!a.current !== !!b.current) return a.current ? -1 : 1;
    if (mode === 'name') return String(a.path || '').localeCompare(String(b.path || ''), 'zh-Hans-CN');
    return (Number(b.latest) || 0) - (Number(a.latest) || 0);
}

// 结构键看不见的分组（纯函数，配 ai-session-list.test.ts）：渲染层会把「有工作区配置、但活动区
// 当前没有会话」的工作区画成空分组（刚添加还没建会话 / 会话全部归档或置顶），而结构键里的
// 分组头只从会话建组——空分组不在键里。只移动空分组的拖动（或切换排序方式）因此算出同一个
// 键、命中快路径、DOM 不重建，落点在界面上不生效，要等下一次无关重绘才冒出来。
// 调用方把这些键拼进结构键后缀：它们的位置由排序方式 + 顺序表决定，所以顺序相关的一切变化
// 都必须换键。入参是已排序会话的归一工作区键（'' = 未关联）与候选工作区键；返回其中没有
// 任何会话归属的那些，保持候选顺序（只用来判「变了没有」，不参与排序）。
export function emptyWorkspaceKeys(sessionKeys: readonly string[], candidateKeys: readonly string[]): string[] {
    const occupied = new Set(sessionKeys);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const key of candidateKeys) {
        if (!key || key === '' || occupied.has(key) || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

// 自定义顺序表的归一（纯函数，配 ai-session-list.test.ts）：只留非空字符串（去首尾空白）、
// 去重（保留首次出现的位置），其余类型整项丢弃——工作区 key 一定是字符串，数字 / 对象转成
// 文本只会留下永远匹配不上的脏键。落盘值坏了就当没有：排序是展示偏好，坏数据的表现应该
// 是回落到自动序，而不是列表画不出来。
export function normalizeWorkspaceOrder(raw: any): string[] {
    const out: string[] = [];
    if (!Array.isArray(raw)) return out;
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const key = item.trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

// 一次拖放的落点换算（纯函数，配 ai-session-list.test.ts）：把 draggedId 从 keys 里摘出来、
// 插到 targetId 之前 / 之后，返回新序列（不改入参）。拖动项不在 keys（列表在拖动中变了）、
// 目标不在 keys、目标就是自己——都返回等价的原序列：无效落点不该改写用户已有的顺序。
export function moveWorkspaceKey(keys: readonly string[], draggedId: string, targetId: string, before: boolean): string[] {
    const list: string[] = Array.isArray(keys) ? keys.filter(Boolean) : [];
    const from = list.indexOf(draggedId);
    if (from < 0 || !targetId || targetId === draggedId) return list;
    let to = list.indexOf(targetId);
    if (to < 0) return list;
    list.splice(from, 1);
    // 摘掉自己后，排在后面的目标下标前移一位
    if (from < to) to -= 1;
    if (!before) to += 1;
    list.splice(to, 0, draggedId);
    return list;
}

// 工作区内的自定义分组桶（纯函数，配 ai-session-list.test.ts）：
// 把某工作区的 sessions 按 session.group 切成子分组。空分组名归「未分组」并置底，
// 其余按组名排序（中文用 localeCompare 的 zh 排序），保证同一批会话的分组顺序稳定。
// 每个桶带 name（'' = 未分组）/ sessions / latest（桶内最近活动时间，供渲染排序用）。
export function buildWorkspaceSubgroups(sessions: any) {
    const list = Array.isArray(sessions) ? sessions : [];
    const byName = new Map();
    for (const session of list) {
        const name = String((session && session.group) || '').trim();
        let bucket = byName.get(name);
        if (!bucket) {
            bucket = {name, sessions: [], latest: 0};
            byName.set(name, bucket);
        }
        bucket.sessions.push(session);
        const ts = sessionActivityTs(session);
        if (ts > bucket.latest) bucket.latest = ts;
    }
    const buckets = [...byName.values()];
    buckets.sort((a: any, b: any) => {
        if (!!a.name !== !!b.name) return a.name ? -1 : 1; // 未分组置底
        if (!a.name) return 0;
        return a.name.localeCompare(b.name, 'zh');
    });
    return buckets;
}

// 子分组分页键（纯函数）：工作区分组内的每个子分组各自记可见条数，避免点 A 的「···」展开 B。
export function subgroupPageKey(archived: any, groupKey: any, subName: any) {
    return (archived ? 'archived:' : 'active:') + String(groupKey || '') + ':' + String(subName || '');
}

// 会话是否挂「超限」胶囊（纯函数，配 ai-session-list.test.ts）：判定线 = 新版读取上限
// 256 MB（严格超限，与 session-too-large: 的产出口径一致）。
// 三类可判定来源：① hydrate/打开时自动整理失败（_tidyFailed）；② live 段自身超限
// （_liveDominant，真空角落）；③ 已载入会话的 stat 体积越过 256 MB 线（运行中长出来的）。
// 懒加载占位（_stub）没有 stat，无法判定——打开时才会暴露，届时再亮胶囊。
export function sessionOverLimitOf(session: any) {
    if (!session) return false;
    if (session._liveDominant || session._tidyFailed) return true;
    const stat = session._logStat;
    return !session._stub && !!stat && stat.exists === true &&
        Number(stat.size) > AI_SESSION_READ_LIMIT;
}

// 胶囊悬浮说明（按来源分级给动作指引）。
export function sessionOverLimitTip(session: any) {
    const stat = session && session._logStat;
    const size = stat && stat.exists ? Number(stat.size) : 0;
    if (session && session._liveDominant) {
        return '正文 ' + (size ? aiFormatBytes(size) : '超过') + ' 256 MB：当前消息（live 段）本身超限，打开将提供「临时加载」；载入后 /compact 回归常态';
    }
    if (session && session._tidyFailed) {
        return '正文 ' + (size ? aiFormatBytes(size) : '超过') + ' 256 MB：打开时自动整理失败，可重试或查看会话数据诊断';
    }
    return '正文 ' + aiFormatBytes(size) + '，超过 256 MB 读取上限：下次打开自动整理归档';
}

// 会话右键菜单项组装（纯函数，配 ai-session-list.test.ts）：act 是符号动作键，
// showSessionMenu 负责映射成真实闭包。显隐规则——不适用的项直接不出现：
// 支线才有「提升为独立会话」、信箱有积压才有「清空信箱」、
// 磁盘存储才有「复制会话路径」（内存/legacy 模式没有磁盘路径可复制）、
// 磁盘存储 + 正文 ≥16 MB 才有「瘦身归档」（vacuum 提前回收空间，方案 §5.1 S1 触发方式 ②）。
// 低频项（导出 / 诊断 / 监控 / 重新生成标题）收进底部「更多」子菜单，主菜单只留高频动作。
export const AI_ARCHIVE_VACUUM_MIN_BYTES = 16 * 1024 * 1024;

// ===== 菜单构建（buildSessionMenuItems / buildWorkspaceMenuItems / buildSubgroupMenuItems） =====
export function buildSessionMenuItems(session: any, env: any) {
    const pending = Math.max(0, Number(env.pendingNoticeCount(session.id)) || 0);
    const archived = !!session.archivedAt;
    const items: any[] = [
        {label: session.mode === 'chat' ? '新建聊天' : '新建会话', icon: 'plus', act: 'new'},
        ...(session.mode === 'chat' || (session.sideOf && session.sideChatMode !== 'work') || archived ? [] : [{label: '新建侧聊', icon: 'sidechat', act: 'newSide'}]),
        {sep: true},
        {label: session.pinned ? '取消置顶' : '置顶会话', icon: 'pin', disabled: archived, act: 'togglePin'},
        {label: '重命名会话…', icon: 'rename', act: 'rename'},
        ...(session.mode === 'chat' ? [] : [{label: '设置分组…', icon: 'tag', act: 'setGroup'}]),
        {label: '编辑标签…', icon: 'bookmark', act: 'editTags'},
    ];
    if (env.canVacuumArchive &&
        Math.max(0, Number(typeof env.logSizeOf === 'function' ? env.logSizeOf(session) : 0) || 0) >= AI_ARCHIVE_VACUUM_MIN_BYTES) {
        items.push({label: '瘦身归档', icon: 'eraser', act: 'vacuumArchive'});
    }
    if (session.sideOf) items.push({label: '提升为独立会话', icon: 'new-window', act: 'promote'});
    if (pending > 0) items.push({label: '清空信箱（' + pending + ' 条）', icon: 'eraser', act: 'clearMailbox'});
    // 复制类与上面的编辑项同属「这个会话」的一组，不再单独起一条分隔线
    // （主菜单原本 4 条线，每 2–3 项就被切开，视觉上碎成一片）。
    items.push({label: '复制会话ID', icon: 'copy', act: 'copyId'});
    if (env.diskStorage) items.push({label: '复制会话路径', icon: 'folder', act: 'copyPath'});
    // 归档紧挨删除、放在它上面（对齐图 2 的底部布局：归档 → 永久删除）
    items.push({sep: true});
    items.push({label: archived ? '取消归档' : '归档会话', icon: archived ? 'unarchive' : 'archive', act: 'archive'});
    items.push({label: '删除会话', icon: 'trash', danger: true, act: 'remove'});
    // 「更多」：收纳低频操作（导出 / 诊断 / 监控 / 重新生成标题）。不声明 defaultSubKey——
    // 点主项只展开子菜单，绝不直达第一项（作者口径）。
    items.push({sep: true});
    items.push({
        label: '更多',
        icon: 'more',
        submenu: [
            {label: '导出会话…', icon: 'export', act: 'export'},
            {label: '会话数据诊断…', icon: 'chart', act: 'diagnostics'},
            // 监控窗（辅助窗第一批）：只读镜像，不改会话归属；绑定缺失（旧 mock）时灰置
            {label: '在独立窗口打开（监控）', icon: 'new-window', act: 'monitor', disabled: !env.canMonitor},
            // 显式重算标题：不受「随对话更新」开关与节流限制，手动改过名的会话也借此解钉
            {label: '重新生成标题', icon: 'refresh', act: 'regenerateTitle'},
        ],
    });
    return items;
}

// 工作区分组头「⋯」菜单组装（纯函数，配 ai-session-list.test.ts）：act 是符号动作键，
// showWorkspaceMenu 负责映射成真实闭包。分组口径（按作者反馈重排）：
//   ① 这个工作区 —— 新建会话 / 切到此工作区；
//   ② 路径 —— 资源管理器显示 / 复制路径；
//   ③ 列表显示 —— 「分组显示」子菜单（展开/折叠此分组与全部，原先 3 项平铺占三行）；
//   ④ 打开他处 —— 打开文件夹… / 最近打开（一级子菜单，act=openRecent + arg=path）；
//   ⑤ 「更多」—— 低频或会带动窗口的动作（在新窗口打开、关闭/取消隐藏）。
// 所有项都带 icon；不适用的项直接不出现（无 path 的分组没有路径组，也没有关闭项）。
// 关闭工作区对所有带 path 的分组出现（隐藏是全局语义，不只当前工作区）；已隐藏的分组
// （env.hidden）给「取消隐藏此工作区」。
export function buildWorkspaceMenuItems(group: any, env: any) {
    const path = group && group.path ? group.path : '';
    const isCurrent = !!(group && group.current && path);
    const recent = Array.isArray(env.recent) ? env.recent : [];
    const expanded = !!(env && env.expanded);
    const multiRoot = !!(env && env.multiRoot);
    const hidden = !!(env && env.hidden);
    const items: any[] = [];
    if (path) {
        items.push({label: '在此工作区新建会话', icon: 'plus', act: 'newSession'});
        // 「切换到此工作区」只对多工作区有意义：单工作区下换工作区＝开新窗口/换根，
        // 与「在新窗口打开」重复。多工作区下它把视图（树/面包屑/git）切到这个仓库。
        if (multiRoot) items.push({label: '切换到此工作区', icon: 'swap-side', act: 'switchHere'});
        items.push({sep: true});
        items.push({label: '在文件资源管理器中显示', icon: 'open-folder', act: 'reveal'});
        items.push({label: '复制工作区路径', icon: 'copy', act: 'copyPath'});
        items.push({sep: true});
    }
    // 展开 / 折叠：当前分组一个动作（按现状二选一），再加「全部」两个（分组多时省事）。
    // 三项都是「列表怎么显示」，收进子菜单，主菜单不再被它们占掉三行。
    items.push({
        label: '分组显示',
        icon: 'expand-all',
        submenu: [
            expanded
                ? {label: '折叠此分组', icon: 'chevron-up', act: 'collapseOne'}
                : {label: '展开此分组', icon: 'chevron-down', act: 'expandOne'},
            {label: '展开所有分组', icon: 'expand-all', act: 'expandAll'},
            {label: '折叠所有分组', icon: 'collapse-all', act: 'collapseAll'},
        ],
    });
    items.push({sep: true});
    items.push({label: '打开文件夹…', icon: 'folder', act: 'openFolder'});
    if (recent.length) {
        items.push({
            label: '最近打开的工作区',
            icon: 'history',
            submenu: recent.map((entry: any) => ({
                label: entry.name || env.baseName(entry.path) || entry.path,
                icon: 'folder',
                act: 'openRecent',
                arg: entry.path,
            })),
        });
    }
    if (path) {
        // 「更多」不另起分隔线：紧跟「最近打开」，作为这一段的收纳尾（点主项只展开、不直达子项）。
        items.push({
            label: '更多',
            icon: 'more',
            submenu: [
                {label: '在新窗口打开此工作区', icon: 'new-window', act: 'openNewWindow', disabled: isCurrent},
                // 「关闭此工作区」= 隐藏该工作区及其会话（单工作区下同时关掉文件夹，见宿主 closeWorkspace）。
                // 已隐藏时给「取消隐藏」——被隐藏的分组通常已从列表过滤掉，这项主要供未来「隐藏区管理」入口复用。
                hidden
                    ? {label: '取消隐藏此工作区', icon: 'eye', act: 'unhide'}
                    : {label: '关闭此工作区', icon: 'close', act: 'close'},
            ],
        });
    }
    return items;
}

// 自定义子分组头「⋯」菜单组装（纯函数，配 ai-session-list.test.ts）：act 是符号动作键，
// showSubgroupMenu 负责映射成真实闭包。命名分组才有「重命名 / 解散」；未分组只有新建；
// 归档区的桶不给「在此分组新建会话」（归档会话不该被新建出来）。解散把组内会话移入未分组。
// env.groupKey 为空（未关联工作区）时不给新建——那条桶没有工作区归属，新建会错绑当前工作区。
export function buildSubgroupMenuItems(sub: any, env: any) {
    const name = sub && sub.name ? String(sub.name) : '';
    const count = sub && Array.isArray(sub.sessions) ? sub.sessions.length : 0;
    const archived = !!(env && env.archived);
    const groupKey = env && env.groupKey ? String(env.groupKey) : '';
    const items: any[] = [];
    if (name) items.push({label: '重命名分组…', icon: 'rename', act: 'rename'});
    if (!archived && groupKey) items.push({label: '在此分组新建会话', icon: 'plus', act: 'newSession'});
    if (name) {
        if (items.length) items.push({sep: true});
        items.push({label: '解散分组（' + count + ' 条移入未分组）', icon: 'eraser', act: 'dissolve'});
    }
    return items;
}

// ===== 展示辅助（subgroupFolded / sessionMetaText / sessionScheduleTasksOf） =====
// 子分组折叠判定（纯函数，配 ai-session-list.test.ts）：默认展开；只有用户显式折叠过
//（folded.has(key)）才收起。过滤时渲染层强制展开，不经过这里。
export function subgroupFolded(key: any, env: any) {
    return !!(env && env.folded && typeof env.folded.has === 'function' && env.folded.has(key));
}

// 会话条目副标题文案（纯函数，配 ai-session-list.test.ts）：条数经 core/humanize 的 formatCount
// 加千分位，只作用于 UI 展示；给模型看的 session.messages 数字字段保持原值，不经这里。
export function sessionMetaText(count: any, archived: any, timeText: any) {
    return (archived ? '已归档 · ' : '') + formatCount(count) + ' 条消息 · ' + timeText;
}

// 会话的「定时」胶囊：只统计绑定该会话且仍启用的任务（与头部定时胶囊同源口径，
// 只是从「当前会话」换成「每条会话各自」）。停用的任务不显示——胶囊表达的是
// 「这个会话还会被定时唤醒」，停用即不再是。纯函数，配 ai-session-list.test.ts。
export function sessionScheduleTasksOf(tasks: any, sessionId: any) {
    const id = String(sessionId || '');
    if (!id || !Array.isArray(tasks)) return [];
    return tasks.filter((s: any) => s && s.enabled === true && s.sessionId === id);
}

// 定时胶囊的悬浮说明：逐条列任务名 + 排程描述（describeAISchedule 给「循环 · 每 N 分钟 · 下次 …」）。
// 条数多时截到前 3 条，其余折叠成「还有 N 个」，避免长提示撑破列表。
export function sessionScheduleTip(tasks: any) {
    const list = Array.isArray(tasks) ? tasks : [];
    if (!list.length) return '';
    const MAX = 3;
    const lines = list.slice(0, MAX).map((s: any) => (s.name || s.id || '任务') + '：' + describeAISchedule(s));
    if (list.length > MAX) lines.push('还有 ' + (list.length - MAX) + ' 个任务');
    return '本会话有 ' + list.length + ' 个启用中的定时任务\n' + lines.join('\n') + '\n点击打开该会话的定时任务';
}


// 列表的关注原因与停止能力独立：异步回答、待批准计划和独立后台命令都可能没有流。
export function sessionAttentionKind(session: any, live: boolean) {
    if (!session || session._stub) return '';
    let question = false;
    for (const message of session.messages || []) {
        if (message?.approval?.state === 'pending') return 'approval';
        if (message?.envAsk?.state === 'pending') return 'environment';
        if (message?.ask?.state === 'pending') question = true;
    }
    if (question) return 'question';
    return planPendingNeedsAttention(session, live) ? 'plan' : '';
}

export function sessionStopAction(stream: any, starting: boolean, compact: boolean, preparing: boolean) {
    if (stream) return stream.finished || stream.stopped ? '' : 'generate';
    if (starting) return 'starting';
    if (compact) return 'compact';
    return preparing ? 'preparing' : '';
}
