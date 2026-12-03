// bridge-database-view.ts：内容区数据库虚拟标签页的创建点（「一切皆标签页」第一族——具体业务对象）。
//
// 侧栏会话树（db-session-tree.js）双击表 → openDbTableTab（每表一个标签，key = 条目|库|表）；
// 行菜单「打开查询控制台」→ openDbConsoleTab（每会话一个标签，key = 条目 id）。
// 视图本体在 db 域（db-tab-views.js），经 deps.dbTabMounter 注入——bridge/ 不 import db/（同级域互相不 import）。
import {createVirtualTabDoc} from '../../core/virtual-tab-doc.ts';

// 连接条目的最小面（来自 db 域工作区清单，这里只读 id/name/kind）。
interface DbEntryLike {
    id?: string;
    name?: string;
    [key: string]: unknown;
}

// 库对象的的最小面（侧栏双击表传入）。
interface DbObjectLike {
    name: string;
    kind?: string;
    [key: string]: unknown;
}

// 虚拟文档的最小面（createVirtualTabDoc 返回 Record<string, any>，这里按写入字段收窄）。
interface DbTabDoc {
    id: string;
    path: null;
    name: string;
    [key: string]: any;
}

// openDoc 的建文档参数。
interface OpenDocArgs {
    id: string;
    name: string;
    marker: string;
    key: string;
    decorate?: (doc: DbTabDoc) => void;
}

// deps 最小面：文档集合 + 激活/分组/挂载能力（同级域经注入，不 import）。
interface BridgeDatabaseViewDeps {
    docs: DbTabDoc[];
    activateDoc: (doc: DbTabDoc) => void;
    addDocToFocusedGroup: (doc: DbTabDoc) => void;
    els: {editor: HTMLElement};
    dbTabMounter: (doc: DbTabDoc) => HTMLElement;
}

export function createBridgeDatabaseView(deps: BridgeDatabaseViewDeps) {

function openDoc(args: OpenDocArgs): DbTabDoc {
    const {id, name, marker, key, decorate} = args;
    const existing = deps.docs.find((d) => d[marker] && d[marker] === key);
    if (existing) {
        deps.activateDoc(existing);
        return existing;
    }
    const doc = createVirtualTabDoc({
        id,
        name,
        format: {id: 'database', name, extensions: [], aceMode: 'text', rawOnly: true},
        mode: 'database',
        marker,
        key,
    }) as DbTabDoc;
    if (decorate) decorate(doc);
    deps.docs.push(doc);
    deps.addDocToFocusedGroup(doc);
    deps.activateDoc(doc);
    return doc;
}

// 数据表标签页：marker 字段 dbTable = 去重 key（createVirtualTabDoc 成对语义），
// 视图数据在 doc.dbTableSpec
function openDbTableTab(entry: DbEntryLike | null | undefined, db: string | undefined, obj: DbObjectLike | null | undefined): DbTabDoc | null {
    if (!entry || !entry.id || !obj) return null;
    const key = entry.id + '|' + (db || 'main') + '|' + obj.name;
    return openDoc({
        id: 'dbtable-' + key,
        name: obj.name,
        marker: 'dbTable',
        key,
        decorate(doc) {
            doc.dbTableSpec = {
                entryId: entry.id,
                entry,
                db: db || 'main',
                table: obj.name,
                kind: obj.kind || 'table',
            };
        },
    });
}

// 查询控制台标签页：每会话一个；标题带连接名便于多库区分
function openDbConsoleTab(entry: DbEntryLike | null | undefined): DbTabDoc | null {
    if (!entry || !entry.id) return null;
    return openDoc({
        id: 'dbconsole-' + entry.id,
        name: entry.name || '查询控制台',
        marker: 'dbConsole',
        key: entry.id,
        decorate(doc) {
            doc.dbConsoleSpec = {entryId: entry.id, entry, title: (entry.name || '数据库') + ' 控制台'};
        },
    });
}

// Redis 键查看器标签页（方案 §11.13）：每个键一个，key = 条目|库|键
function openDbRedisKeyTab(entry: DbEntryLike | null | undefined, db: string | undefined, key: unknown): DbTabDoc | null {
    if (!entry || !entry.id || !key) return null;
    const dedupe = entry.id + '|' + (db || '') + '|' + key;
    return openDoc({
        id: 'dbrediskey-' + dedupe,
        name: String(key),
        marker: 'dbRedisKey',
        key: dedupe,
        decorate(doc) {
            doc.dbRedisKeySpec = {entryId: entry.id, entry, db: db || '', key};
        },
    });
}

function createDatabaseTabView(doc: DbTabDoc): void {
    const pane = document.createElement('div');
    pane.className = 'jsoneditor-pane active db-tabview-pane';
    deps.els.editor.appendChild(pane);
    pane.appendChild(deps.dbTabMounter(doc));
    doc.pane = pane;
    // 统一卸载契约（closeDocNow 只调这一条）：关标签只关视图，不断会话（会话挂侧栏）
    doc.tabUnmount = () => {
        if (doc.dbTabUnmount) doc.dbTabUnmount();
        doc.tabUnmount = null;
        doc.dbTabUnmount = null;
    };
}

return {openDbTableTab, openDbConsoleTab, openDbRedisKeyTab, createDatabaseTabView};
}
