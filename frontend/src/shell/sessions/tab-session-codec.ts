// tab-session-codec.js：命名标签会话的纯数据层（方案 tab-session-save.md 阶段 0）。
// 只依赖 core/tab-kinds.js（虚拟标签类型单一来源）与 core/storage-keys.js，不碰 DOM。
// 职责：把「当前标签现场」编码成可 JSON 化的快照、校验/归一化磁盘上的快照、把虚拟标签
// 按 kind 编成最小重建参数 VirtualSpec。任何运行时对象（pane/editor/tabUnmount/订阅句柄/
// DOM/凭据）都不得进快照——白名单字段 + 测试断言双重保证。

import {conversationScrollPosition} from '../../core/conversation/conversation-scroll.ts';
import {tabKindOf, tabKindByName} from '../../core/tab-kinds.ts';

export const NAMED_SESSION_VERSION = 1;
export const NAMED_SESSION_LIMIT = 20;
// 文本型虚拟标签单条内容上限：超限只存名字 + 占位说明，防 localStorage 配额爆。
export const VIRTUAL_TEXT_MAX = 256 * 1024;
// 全部命名快照总字节上限（近似 localStorage ~5MB 配额的一半，留余量给设置/会话索引）。
export const NAMED_SESSION_BYTES_MAX = 2 * 1024 * 1024;

// sessionPathKey 口径与 shell/session-restore.js 一致：反斜杠转正斜杠、去尾部斜杠、小写。
// 命名会话模块自己带一份纯函数（不 import session-restore 的工厂内私有函数）；main.js
// 注入的同名 getter 与它等价，恢复时用注入的那份以保持单一口径。
export function sessionPathKey(path: any) {
    return String(path == null ? '' : path).replace(/\\/g, '/').replace(/[\\/]+$/, '').toLowerCase();
}

// serializeVirtual：doc → VirtualSpec。未知类型返回 null 并调用可选 warn（不写运行时对象）。
// spec 只收方案 §3.3 允许的重建字段；HTMLElement / xterm / 订阅句柄 / 凭据一律不碰。
/**
 * @param {Record<string, any>} doc
 * @param {(msg: string) => void} [warn]
 * @returns {Record<string, any>|null}
 */
export function serializeVirtual(doc: Record<string, any>, warn?: (msg: string) => void): Record<string, any> | null {
    const kindInfo = tabKindOf(doc);
    if (!kindInfo) {
        if (typeof warn === 'function') warn('命名会话跳过未知虚拟标签：' + (doc && doc.name ? doc.name : '(无名)'));
        return null;
    }
    const kind = kindInfo.kind;
    const marker = kindInfo.marker;
    const spec: Record<string, any> = {kind, marker, key: doc[marker], id: doc.id, name: doc.name};
    switch (kind) {
        case 'browser':
            // 不存 WebView2 实例；个人浏览器按方案附录 A2 降级为普通未登录实例。
            spec.browserUrl = doc.browserUrl || '';
            spec.browserProfile = doc.browserProfile || '';
            spec.personal = false;
            break;
        case 'memo':
            // 便签真源在便签存储，标签只是入口；按当前 scope 打开（附录 A6）。
            break;
        case 'terminal': {
            // dock 只读终端标签（doc.bgTermSource === 'dock'）不进命名快照（附录 A3）。
            if (doc.bgTermSource === 'dock') {
                if (typeof warn === 'function') warn('命名会话跳过 dock 只读终端标签');
                return null;
            }
            spec.jobId = doc.bgTerm || '';
            spec.command = doc.bgTermCommand || '';
            break;
        }
        case 'apppage':
            spec.appPage = doc.appPage || '';
            spec.appPageWorkspace = doc.appPageWorkspace || '';
            break;
        case 'agent': {
            // agentViewSpec 的稳定身份 + 磁盘转录补读所需的父级 id（全为纯值，无运行时对象）。
            // parentSessionId / agentArtifactDir 漏掉任何一个，重启后子代理详情的「补读转录」
            // 就永远不会触发（见 bridge-agent-view.js 的注释）。
            const s = doc.agentViewSpec || {};
            spec.subId = s.subId || '';
            spec.toolCallId = s.toolCallId || '';
            spec.sessionId = s.sessionId || '';
            spec.agentName = s.name || doc.name || '';
            spec.parentSessionId = s.parentSessionId || '';
            spec.agentArtifactDir = s.agentArtifactDir || '';
            spec.parentLabel = s.parentLabel || '';
            spec.depth = Number(s.depth) || 0;
            spec.task = s.task || '';
            break;
        }
        case 'team': {
            const s = doc.agentTeamSpec || {};
            spec.sessionId = s.sessionId || '';
            spec.title = s.title || doc.name || '';
            break;
        }
        case 'sidechat': {
            // 真实字段名是 sideChatMeta（不是 sideChatSpec）；sessionId 在 doc.sideChat 去重键上。
            const s = doc.sideChatMeta || {};
            spec.sessionId = doc.sideChat || s.sessionId || '';
            spec.title = doc.name || '';
            if (s.ownerId) {
                spec.ownerId = s.ownerId;
                if (s.sourceOpen) spec.sourceOpen=true;
                const scroll=conversationScrollPosition(doc.sideChatBody,s.scroll);
                if (Number.isFinite(scroll)) spec.scroll=scroll;
            }
            spec.ownerTitle = s.ownerTitle || '';
            spec.snapAt = Number(s.snapAt) || 0;
            break;
        }
        case 'composerExpand': {
            // 展开编辑：正文真源在 composer 草稿层（文本已落 localStorage），快照只记会话 id + 标题，
            // 恢复时经 openComposerExpandTab 重建、内容由桥从当前会话输入区读回；附件不落盘同草稿口径。
            spec.sessionId = doc.composerExpand || '';
            spec.title = doc.name || '';
            break;
        }
        case 'groupmember': {
            // doc.groupMember 是 `${groupId}:${agentId}` 复合键，真正的 agentId 在 spec 里——
            // 存错字段会让恢复出的 key 变成 `gid:gid:aid`，成员视图整体失联。
            const s = doc.groupMemberSpec || {};
            spec.groupId = s.groupId || '';
            spec.agentId = s.agentId || '';
            spec.name = s.name || '';
            spec.groupTitle = s.groupTitle || '';
            break;
        }
        case 'dbTable':
            // 不存连接口令/凭据；只记 entryId + db + 表/视图名 + kind（附录 A5：恢复时先解析 entry 对象）。
            spec.entryId = doc.dbTableSpec && doc.dbTableSpec.entryId ? doc.dbTableSpec.entryId : '';
            spec.db = doc.dbTableSpec && doc.dbTableSpec.db ? doc.dbTableSpec.db : '';
            spec.table = doc.dbTableSpec && doc.dbTableSpec.table ? doc.dbTableSpec.table : '';
            // 注意：不能写进 spec.kind（那是虚拟类型 'dbTable'），用独立字段存 table/view。
            spec.tableKind = doc.dbTableSpec && doc.dbTableSpec.kind ? doc.dbTableSpec.kind : 'table';
            break;
        case 'dbConsole':
            spec.entryId = doc.dbConsoleSpec && doc.dbConsoleSpec.entryId ? doc.dbConsoleSpec.entryId : '';
            break;
        case 'dbRedisKey':
            spec.entryId = doc.dbRedisKeySpec && doc.dbRedisKeySpec.entryId ? doc.dbRedisKeySpec.entryId : '';
            spec.db = doc.dbRedisKeySpec && doc.dbRedisKeySpec.db ? doc.dbRedisKeySpec.db : '';
            spec.redisKey = doc.dbRedisKeySpec && doc.dbRedisKeySpec.key ? doc.dbRedisKeySpec.key : '';
            break;
        case 'modelPreview':
            // 围栏文本本身就是待渲染的数据（≤200 KB，纯值），随快照保存，恢复时按同一段文本重建。
            spec.modelText = String(doc.modelText || '');
            break;
        case 'desktopOps':
            // 桌面控制流水是会话消息的派生视图：只记会话 id，恢复时按同一会话重新聚合。
            spec.sessionId = String(doc.desktopOps || '');
            spec.title = doc.name || '';
            break;
        case 'dlmapStudio':
            if (typeof warn === 'function') warn('AI 建图草稿仅留在当前窗口，不写入会话快照');
            return null;
        case 'captureImage':
            // 截图只活在内存仓里（不落盘），进程一退就没了：不进命名快照，免得恢复出一个取不到图的空标签页。
            if (typeof warn === 'function') warn('命名会话跳过截图标签（图只在内存里，重启后恢复不出来）');
            return null;
        default:
            break;
    }
    return spec;
}

// serializeTextVirtual：文本型虚拟标签（path===null + viewKind）的重建参数；不是文本型返回 null。
/** @param {Record<string, any>} doc */
export function serializeTextVirtual(doc: Record<string, any>) {
    if (doc && doc.path === null && doc.viewKind) {
        const content = String(doc.content == null ? '' : doc.content);
        const truncated = content.length > VIRTUAL_TEXT_MAX;
        return {
            kind: 'text',
            viewKind: doc.viewKind,
            name: doc.name || '',
            content: truncated ? '' : content,
            readOnlyFixed: !!doc.readOnlyFixed,
            truncated,
        };
    }
    return null;
}

// validateSnapshot：结构校验，坏数据返回 false（不抛）。
/** @param {*} s */
export function validateSnapshot(s: any) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
    if (s.version !== NAMED_SESSION_VERSION) return false;
    if (typeof s.id !== 'string' || !s.id) return false;
    if (typeof s.name !== 'string') return false;
    if (!Array.isArray(s.groups)) return false;
    for (const g of s.groups) {
        if (!g || typeof g !== 'object' || !Array.isArray(g.paths)) return false;
        if (!g.paths.every((p: any) => typeof p === 'string')) return false;
    }
    if (!Array.isArray(s.virtuals)) return false;
    for (const v of s.virtuals) {
        if (!v || typeof v !== 'object' || typeof v.kind !== 'string') return false;
        // 注册表里已删除的类型：旧快照里的该条跳过（向前兼容），不算坏快照。
    }
    return true;
}

// normalizeSnapshots：从 localStorage 读到的原始数据 → 合法快照数组。损坏条目丢弃不抛。
/** @param {*} raw */
export function normalizeSnapshots(raw: any) {
    if (!Array.isArray(raw)) return [];
    return raw.filter(validateSnapshot).map((s: any) => ({
        version: s.version,
        id: s.id,
        name: s.name,
        createdAt: Number(s.createdAt) || 0,
        updatedAt: Number(s.updatedAt) || 0,
        workspace: typeof s.workspace === 'string' ? s.workspace : '',
        ...(s.maps && typeof s.maps==='object'?{maps:s.maps}:{}),
        groups: s.groups.map((g: any) => ({
            paths: g.paths.slice(),
            virtuals: Array.isArray(g.virtuals) ? g.virtuals.slice() : [],
            active: g.active || '',
        })),
        split: s.split || null,
        modes: s.modes && typeof s.modes === 'object' ? {...s.modes} : {},
        views: s.views && typeof s.views === 'object' ? {...s.views} : {},
        virtuals: s.virtuals.slice(),
    }));
}

// estimateBytes：写盘前估算总字节（JSON 序列化长度），超 NAMED_SESSION_BYTES_MAX 拒绝写入。
/** @param {Array<*>} snapshots */
export function estimateBytes(snapshots: any) {
    try {
        return JSON.stringify(snapshots || []).length;
    } catch (e) {
        return Infinity;
    }
}

// isVirtualRestorable：恢复时校验 kind 仍注册；注册表里删掉的类型跳过（向前兼容）。
/** @param {Record<string, any>} spec */
export function isVirtualRestorable(spec: Record<string, any>) {
    if (!spec || typeof spec.kind !== 'string') return false;
    if (spec.kind === 'text') return true;
    return !!tabKindByName(spec.kind);
}
