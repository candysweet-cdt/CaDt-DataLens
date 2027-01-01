// db-ui.ts：侧栏「数据库」面板——入口（头部工具条 / 启用门 / 空态 / 添加数据源选择器）+ 行菜单；
// 清单与会话树（连接 → 库 → 表/视图/服务器对象）的展示归 views/db-session-tree.ts（方案 §11.8）。
//
// 工作区清单存 settings.dbWorkspaceDatabases（平铺数组，条目带 workspace 字段，
// 与 lifecycleHooks 的「本机设置、按工作区生效」同款模式；settings-changed 跨窗同步）：
//   {id, workspace, kind, name, path?|connectionId?|config?, allowEdit?, addedAt}
// kind 三族：sqlite（存路径 + 条目级 allowEdit）、mysql|mariadb（引用全局连接 id，
// 配置与凭据在 Go 侧，多工作区共享；mariadb 与 mysql 同引擎、只差分组标签）、
// `plugin:<插件id>:<驱动id>`（插件驱动，config 存声明字段、密文字段走 dpapi 凭据库）。
//
// 总开关 settings.dbToolsEnabled（默认关）：未启用时面板只显示启用门。
// 入口形态：面板头部工具条（+ / 连接管理 / 收起）+ 空态快捷入口卡；添加走「添加数据源」选择器。

import {iconSvg} from '../core/icons.ts';
import {openDbDialog} from './views/db-modal.ts';
import {createButton, createIconButton, createInput} from '../core/ui/public.ts';
import {getPluginDbDrivers} from '../plugin/registries/plugin-db-drivers.ts';
import {openConnectionsManager, confirmDeleteConnection} from './model/db-connections.ts';
import {createDbDropHandler} from './query/db-drop.ts';
import {isPluginDbKind, openPluginSession, pluginDbDriverOf, savePluginSecrets} from './model/db-plugin.ts';
import {createDbSessionTree} from './views/db-session-tree.ts';
import {disconnectSession, getSessionState} from './model/db-sessions.ts';
// 清单键的唯一来源在 db-registry.ts（该模块还提供增删改语义）。
// 这里曾自己硬编码一份同样的字符串——两处各写一份，改一处漏一处就会读到空清单。
import {DB_REGISTRY_KEY} from './model/db-registry.ts';
import {legacyPathKey} from '../core/path-key.ts';
import {dbEntryMatches} from './model/db-model.ts';

const REGISTRY_KEY = DB_REGISTRY_KEY;

function formRow(form: any, label: any, control: any) {
    const row = document.createElement('label');
    row.className = 'db-conn-rowline';
    const text = document.createElement('span');
    text.className = 'db-conn-label';
    text.textContent = label;
    row.append(text, control);
    form.appendChild(row);
    return row;
}

function basenameOf(p: any) {
    return String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
}

type DbUiBackend = { [key: string]: (...args: any[]) => Promise<any> };
type DbUiCtxMenu = { open: (items: unknown[], x: number, y: number, opts?: unknown) => void };
type DbUiDeps = {
    backend: DbUiBackend;
    settings: Record<string, unknown>;
    workspaceFolder: string;
    persistSettingsLight: () => void;
    flash: (msg: string, error?: boolean) => void;
    logActivity: (kind: string, key: string, detail?: Record<string, unknown>) => void;
    copyText: (text: string) => void;
    ctxMenu: DbUiCtxMenu;
    openConfirmDialog: (msg: string, action: () => void, okLabel?: string, title?: string, variant?: string) => void;
    openDbConsoleTab: (entry: unknown) => void;
    openDbRedisKeyTab: (entry: unknown, db: unknown, key: unknown) => void;
    openDbTableTab: (entry: unknown, db: unknown, table: unknown) => void;
    openSettings: (pane?: string, keyword?: string) => void;
};
export function createDbUi(deps: DbUiDeps) {

// 折叠状态（内存即可：重启回默认全展开）
function getSettings() {
    return deps.settings || {};
}

function currentWorkspace() {
    // deps.workspaceFolder 是字符串（main.ts 的 getter 每次返回当前值），不是函数
    return deps.workspaceFolder || '';
}

function listAll() {
    const v = getSettings()[REGISTRY_KEY];
    return Array.isArray(v) ? v : [];
}

function listForWorkspace() {
    const ws = currentWorkspace();
    return listAll().filter((e: any) => e.workspace === ws);
}

function persist() {
    deps.persistSettingsLight();
}

function addEntry(entry: any) {
    const all = listAll();
    all.push(entry);
    getSettings()[REGISTRY_KEY] = all;
    persist();
}

function removeEntry(id: any) {
    getSettings()[REGISTRY_KEY] = listAll().filter((e: any) => e.id !== id);
    persist();
}

function updateEntry(id: any, patch: any) {
    getSettings()[REGISTRY_KEY] = listAll().map((e: any) => (e.id === id ? Object.assign({}, e, patch) : e));
    persist();
}

async function globalConnections() {
    try {
        return await deps.backend.DBListConnections() || [];
    } catch (e) {
        return [];
    }
}

// 全局连接配置缓存（侧栏条目副信息 host:port 用）：异步刷新，变化后重绘树；
// 读取失败保留旧缓存（不把副信息退化成「连接配置缺失」）。
let connInfo: Record<string, any> = {};
let connInfoSeq = 0;
async function refreshConnInfo() {
    const seq = ++connInfoSeq;
    const list = await deps.backend.DBListConnections().catch(() => null);
    if (seq !== connInfoSeq || !Array.isArray(list)) return;
    const next: Record<string, any> = {};
    for (const c of list) {
        if (c && c.id) next[c.id] = c;
    }
    if (JSON.stringify(next) === JSON.stringify(connInfo)) return;
    connInfo = next;
    if (getSettings().dbToolsEnabled) {
        try { tree.render(); } catch (e) { /* 忽略：树组件尚未创建（首帧前） */ }
    }
}

// ---------- 添加入口 ----------

// samePathKey 路径比较键：Windows 下大小写不敏感、反斜杠归一。
// trim 是本函数**自己的**要求（用户填的路径可能带首尾空格），不属于 legacyPathKey 的契约
// ——统一实现刻意不 trim，见 core/path-key.ts 的注释。
function samePathKey(path: any) {
    return legacyPathKey(String(path || '').trim());
}

// findSqliteEntry 当前工作区清单里指向同一库文件的 sqlite 条目（拖放去重用）。
function findSqliteEntry(path: any): any {
    const key = samePathKey(path);
    if (!key) return null;
    return listForWorkspace().find((e: any) => e.kind === 'sqlite' && e.path && samePathKey(e.path) === key) || null;
}

// addSqliteEntry sqlite 条目的唯一建法（对话框 / 拖放共用）：默认只读，写权限由行菜单显式开启。
function addSqliteEntry(path: any, opts: any) {
    const target = String(path || '').trim();
    if (!target) return null;
    const entry = {
        id: newEntryId(),
        workspace: currentWorkspace(),
        kind: 'sqlite',
        path: target,
        name: basenameOf(target),
        allowEdit: !!(opts && opts.allowEdit === true),
        addedAt: Date.now(),
    };
    addEntry(entry);
    renderSidebar();
    return entry;
}

// ensureConnectionEntry 把一条全局连接挂进当前工作区清单（已有则直接返回），供导入后「并打开」用。
function ensureConnectionEntry(cfg: any) {
    if (!cfg || !cfg.id) return null;
    const existing = listForWorkspace().find((e: any) => (e.kind === 'mysql' || e.kind === 'mariadb' || e.kind === 'redis')
        && e.connectionId === cfg.id);
    if (existing) return existing;
    const entry = {
        id: newEntryId(),
        workspace: currentWorkspace(),
        kind: cfg.kind === 'redis' ? 'redis' : 'mysql',
        connectionId: cfg.id,
        name: cfg.name || '',
        addedAt: Date.now(),
    };
    addEntry(entry);
    return entry;
}

async function addSqlite() {
    const pick = await deps.backend.ShowOpenFileDialog('选择 SQLite 数据库',
        'SQLite 数据库 (*.db;*.sqlite;*.sqlite3)|*.db;*.sqlite;*.sqlite3|所有文件 (*.*)|*.*');
    const path = String(pick || '');
    if (!path) return;
    const dup = findSqliteEntry(path);
    if (dup) {
        deps.flash('已在工作区清单里：' + dup.name);
        return;
    }
    const entry = addSqliteEntry(path, {allowEdit: false});
    if (entry) deps.flash('已添加数据库：' + entry.name);
}

// 新建空库文件（方案 §11.9）：保存对话框选路径 → Go 建库（存在即报错，绝不覆盖）
// → 默认允许编辑加入工作区（建库就是为了写，行菜单可改）。
async function addSqliteNew() {
    const pick = await deps.backend.ShowSaveFileDialog('新建 SQLite 数据库', '新数据库.db', '*.db');
    const path = String(pick || '');
    if (!path) return;
    try {
        await deps.backend.DBCreateSQLite(path);
    } catch (e) {
        deps.flash((e as Error)?.message || String(e), true);
        return;
    }
    addEntry({
        id: newEntryId(),
        workspace: currentWorkspace(),
        kind: 'sqlite',
        path,
        name: basenameOf(path),
        allowEdit: true,
        addedAt: Date.now(),
    });
    deps.flash('已创建数据库：' + basenameOf(path) + '（展开后用「表」旁的 + 新建表）');
    renderSidebar();
}

// 连接编辑器 deps：同步全局连接与工作区清单的双向关系，并把本工作区 SQLite 条目带进统一编辑器。
function dsDeps() {
    return {
        get backend() { return deps.backend; },
        get flash() { return deps.flash; },
        get openConfirmDialog() { return deps.openConfirmDialog; },
        workspaceFolder: () => currentWorkspace(),
        listWorkspaceRefs: () => listForWorkspace()
            .filter((e: any) => e.kind === 'mysql' || e.kind === 'mariadb' || e.kind === 'redis')
            .map((e: any) => ({connectionId: e.connectionId, kind: e.kind})),
        syncWorkspaceRef: (connectionId: any, inWorkspace: any, name: any, protocol: any) => {
            const kind = protocol === 'redis' ? 'redis' : (protocol === 'mariadb' ? 'mariadb' : 'mysql');
            const kept = listAll().filter((e: any) => !((e.kind === 'mysql' || e.kind === 'mariadb' || e.kind === 'redis') && e.connectionId === connectionId && e.workspace === currentWorkspace()));
            if (inWorkspace) {
                kept.push({
                    id: 'wsdb-' + Date.now() + '-' + Math.floor(Math.random() * 1e6),
                    workspace: currentWorkspace(),
                    kind,
                    connectionId,
                    name: name || '',
                    addedAt: Date.now(),
                });
            }
            getSettings()[REGISTRY_KEY] = kept;
            persist();
        },
        listSqliteEntries: () => listForWorkspace()
            .filter((e: any) => e.kind === 'sqlite')
            .map((e: any) => ({id: e.id, name: e.name || '', path: e.path || '', allowEdit: !!e.allowEdit})),
        updateSqliteEntry: (id: any, patch: any) => {
            updateEntry(id, patch);
            renderSidebar();
        },
        removeSqliteEntry: (id: any) => {
            disconnectSession(id);
            tree.resetEntry(id);
            removeEntry(id);
            renderSidebar();
        },
    };
}

// 打开连接编辑器（协议 → 直接进入新建草稿；无协议 → 选第一条已有连接）
async function openManage(protocol?: string) {
    await openConnectionsManager(dsDeps(), protocol ? {protocol} : {});
    renderSidebar();
    void refreshConnInfo();
}

async function openManageFor(id: string) {
    await openConnectionsManager(dsDeps(), {initialSelectId: id});
    renderSidebar();
    void refreshConnInfo();
}

// ---------- 添加数据源选择器 ----------

// openAddSourceDialog：卡片式类型选择器（本地文件 / 服务器 / 插件驱动），
// 替代旧的扁平文字菜单；每项带图标色标 + 一句话说明 + 去向，底部给插件市场入口。
function openAddSourceDialog() {
    const wrap = document.createElement('div');
    wrap.className = 'db-add-body';
    const drivers = getPluginDbDrivers();

    const dlg = openDbDialog({
        id: 'db-add-source',
        title: '添加数据源',
        cardClass: ['db-add-dialog'],
        body: [wrap],
        showClose: true,
    });
    const close = dlg.close;

    function addGroup(label: string) {
        const h = document.createElement('div');
        h.className = 'db-add-group';
        h.textContent = label;
        wrap.appendChild(h);
    }
    function addOpt(opts: { icon: string; tone: string; title: string; desc: string; run: () => void }) {
        const btn = createButton({
            label: opts.title,
            appearance: 'plain',
            className: 'db-add-opt',
            onClick: () => {
                close();
                opts.run();
            },
        });
        btn.textContent = '';
        const ic = document.createElement('span');
        ic.className = 'db-add-ic db-type-' + opts.tone;
        ic.innerHTML = iconSvg(opts.icon, 16);
        const main = document.createElement('span');
        main.className = 'db-add-main';
        const title = document.createElement('span');
        title.className = 'db-add-title';
        title.textContent = opts.title;
        const desc = document.createElement('span');
        desc.className = 'db-add-desc';
        desc.textContent = opts.desc;
        main.append(title, desc);
        const chev = document.createElement('span');
        chev.className = 'db-add-chev';
        chev.innerHTML = iconSvg('chevron-right', 12);
        btn.append(ic, main, chev);
        wrap.appendChild(btn);
    }

    addGroup('本地文件');
    addOpt({
        icon: 'database', tone: 'file', title: 'SQLite 文件',
        desc: '打开已有的 .db / .sqlite 文件，默认只读',
        run: () => { void addSqlite(); },
    });
    addOpt({
        icon: 'plus', tone: 'file', title: '新建 SQLite 数据库',
        desc: '选择保存位置，创建一个空库并加入工作区',
        run: () => { void addSqliteNew(); },
    });

    addGroup('服务器');
    addOpt({
        icon: 'globe', tone: 'server', title: 'MySQL / MariaDB',
        desc: '主机、端口、账号密码，可测试连接后保存',
        run: () => { void openManage('mysql'); },
    });
    addOpt({
        icon: 'key', tone: 'redis', title: 'Redis',
        desc: '键空间浏览、查看与编辑（独立会话）',
        run: () => { void openManage('redis'); },
    });

    if (drivers.length) {
        addGroup('插件驱动');
        for (const d of drivers) {
            addOpt({
                icon: 'puzzle', tone: 'plugin',
                title: d.label + (d.pluginName ? '（' + d.pluginName + '）' : ''),
                desc: '字段由驱动声明，密文字段走加密存储',
                run: () => { void openPluginEntryDialog(d, null).then(() => renderSidebar()); },
            });
        }
    }

    const note = document.createElement('span');
    note.className = 'db-add-note';
    note.textContent = '找不到需要的？';
    const market = createButton({
        label: '浏览插件市场：数据库驱动',
        size: 'sm',
        className: 'db-add-market',
        onClick: () => {
            close();
            deps.openSettings('plugins', 'dataset');
        },
    });
    dlg.foot.classList.add('db-add-foot');
    dlg.foot.append(note, market);
}

// ---------- Redis 危险操作确认（方案 §5.4：批量删 Type-to-Confirm） ----------

// redisDeleteKeyConfirm 单键删除：普通确认（键名在弹层里可见，破坏面只有一键）
function redisDeleteKeyConfirm(deps: DbUiDeps, entry: any, db: any, key: any) {
    deps.openConfirmDialog(
        '键「' + key + '」将被 DEL 删除，此操作不可撤销。',
        async () => {
            try {
                const snap = getSessionState(entry.id);
                if (!snap || !snap.info) throw new Error('会话已断开');
                await deps.backend.DBRedisApply(snap.info.id, [{kind: 'delKey', key}]);
                deps.flash('已删除键：' + key);
                tree.resetEntry(entry.id);
                renderSidebar();
            } catch (e) {
                deps.flash('删除失败：' + ((e as Error)?.message || e), true);
            }
        },
        '删除',
        '删除 Redis 键？',
        'danger',
    );
}

// redisDeleteByPrefixConfirm 前缀批量删除：Type-to-Confirm（输入完整前缀才可确认，§5.4）
function redisDeleteByPrefixConfirm(deps: DbUiDeps, entry: any, db: any, prefix: any) {
    const msg = document.createElement('p');
    msg.textContent = '将扫描并删除前缀「' + prefix + '*」下的全部键（SCAN + UNLINK），不可撤销。输入 ' + prefix + ' 以确认：';
    const wordInput = createInput({value: '', placeholder: '输入 ' + prefix + ' 确认'});
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'dlg-btn sm';
    cancelBtn.textContent = '取消';
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'dlg-btn sm danger';
    delBtn.textContent = '删除';
    delBtn.disabled = true;
    // 外壳（遮罩 / 栈 / Esc / 点遮罩 / 拆除）走 modal-shell，db-preview 视觉由 openDbDialog 叠
    const dlg = openDbDialog({
        id: 'db-redis-delete-prefix',
        title: '批量删除键（Type-to-Confirm）',
        cardClass: ['db-redis-confirm'],
        bodyClass: ['db-redis-confirm-body'],
        body: [msg, wordInput.element],
    });
    const foot = dlg.foot;
    const close = dlg.close;
    foot.append(cancelBtn, delBtn);
    const syncBtn = () => {
        delBtn.disabled = wordInput.control.value !== prefix;
    };
    wordInput.control.addEventListener('input', syncBtn);
    wordInput.control.focus();
    cancelBtn.addEventListener('click', close);
    delBtn.addEventListener('click', async () => {
        if (delBtn.disabled) return;
        close();
        try {
            const snap = getSessionState(entry.id);
            if (!snap || !snap.info) throw new Error('会话已断开');
            const out = await deps.backend.DBRedisDeleteByPrefix(snap.info.id, db, prefix);
            deps.flash('已删除前缀 ' + prefix + '* 下 ' + (out && out.deleted || 0) + ' 个键');
            if (deps.logActivity) deps.logActivity('db.redis.deletePrefix', entry.name, {kind: 'redis', prefix, deleted: out && out.deleted || 0});
            tree.resetEntry(entry.id);
            renderSidebar();
        } catch (e) {
            deps.flash('批量删除失败：' + ((e as Error)?.message || e), true);
        }
    });
}

// ---------- 插件驱动（cadt.registerDbDriver）添加 / 编辑 ----------

function newEntryId() {
    return 'wsdb-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
}

// 插件驱动的动态连接表单：字段由驱动声明（fields），密文字段存 dpapi 凭据库。
// existing = 编辑已有条目；返回 Promise<void>（保存成功后自刷新）。
function openPluginEntryDialog(driver: any, existing: any) {
    return new Promise((resolve: any) => {
        const values = Object.assign({}, (existing && existing.config) || {});
        const form = document.createElement('div');
        form.className = 'db-conn-form';
        const nameInput = createInput({
            value: existing ? existing.name : driver.label,
            placeholder: driver.label,
        });
        formRow(form, '名称', nameInput.element);
        const inputs: Record<string, any> = {};
        for (const field of driver.fields) {
            const isSecret = field.secret && existing; // 编辑时密文留空 = 保持不变
            const input = createInput({
                type: field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text',
                value: field.type === 'password' ? '' : String(values[field.key] != null ? values[field.key] : field.default || ''),
                placeholder: isSecret ? '已保存（留空保持不变）' : (field.default ? String(field.default) : ''),
            });
            if (field.type === 'password') input.control.autocomplete = 'new-password';
            inputs[field.key] = input;
            formRow(form, field.label + (field.secret ? '（加密存储）' : '') + (field.required ? ' *' : ''), input.element);
            // 字段级说明（驱动用 hint 声明）：解释语义，避免「库名填什么」这类猜测
            if (field.hint) {
                const hint = document.createElement('div');
                hint.className = 'db-conn-hint';
                hint.textContent = field.hint;
                form.appendChild(hint);
            }
        }
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'dlg-btn sm';
        cancelBtn.textContent = '取消';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'dlg-btn sm primary';
        saveBtn.textContent = '保存';
        const msgEl = document.createElement('div');
        msgEl.className = 'db-ds-msg';
        const setMsg = (text: any, kind: any) => {
            msgEl.textContent = String(text || '');
            msgEl.className = 'db-ds-msg' + (kind ? ' ' + kind : '');
        };

        let settled = false;
        const settle = () => {
            if (!settled) {
                settled = true;
                resolve();
            }
        };
        // 连接表单是长表单（地址/账号/口令/库名），刻意不绑「点遮罩关闭」：误触会丢已填内容。
        // 关闭只走「取消」、关闭按钮与 Esc。head 里补一行插件来源小字（标题行保持短）。
        const dlg = openDbDialog({
            id: 'db-plugin-entry',
            title: (existing ? '编辑连接' : '新建连接') + ' · ' + driver.label,
            cardClass: ['db-conn-dialog', 'db-plugin-entry'],
            body: [form, msgEl],
            onClose: () => { settle(); return true; },
        });
        const sub = document.createElement('div');
        sub.className = 'db-conn-sub';
        sub.textContent = '插件驱动 · ' + driver.pluginName;
        dlg.modal.el.head!.appendChild(sub);
        const foot = dlg.foot;
        const close = dlg.close;
        foot.append(cancelBtn, saveBtn);
        cancelBtn.addEventListener('click', () => {
            settle();
            close();
        });
        saveBtn.addEventListener('click', async () => {
            saveBtn.disabled = true;
            // required 校验跳过密文字段：编辑时留空 = 保持不变（与占位文案一致）
            const missing = driver.fields.find((f: any) => f.required && !f.secret && !String(inputs[f.key].control.value).trim());
            if (missing) {
                saveBtn.disabled = false;
                setMsg('必填项不能为空：' + missing.label, 'error');
                return;
            }
            const badNum = driver.fields.find((f: any) => f.type === 'number'
                && String(inputs[f.key].control.value).trim() !== ''
                && Number.isNaN(Number(inputs[f.key].control.value)));
            if (badNum) {
                saveBtn.disabled = false;
                setMsg('数字字段格式不对：' + badNum.label, 'error');
                return;
            }
            const config: Record<string, any> = {};
            for (const field of driver.fields) {
                if (field.secret) continue; // 密文走凭据库，不进清单
                const v = inputs[field.key].control.value;
                config[field.key] = field.type === 'number' ? (Number(v) || 0) : v;
            }
            const entryId = existing ? existing.id : newEntryId();
            try {
                const secretValues: Record<string, any> = {};
                for (const field of driver.fields) {
                    if (field.secret) secretValues[field.key] = inputs[field.key].control.value;
                }
                await savePluginSecrets(deps.backend, entryId, driver, secretValues);
            } catch (e) {
                saveBtn.disabled = false;
                setMsg('密文保存失败：' + ((e as Error)?.message || e), 'error');
                return;
            }
            const name = nameInput.control.value.trim() || driver.label;
            if (existing) {
                updateEntry(entryId, {name, config});
            } else {
                addEntry({
                    id: entryId,
                    workspace: currentWorkspace(),
                    kind: driver.kind,
                    name,
                    config,
                    addedAt: Date.now(),
                });
            }
            close(); // cleanup 会 settle
            renderSidebar();
        });
        nameInput.control.focus();
    });
}

// ---------- 行菜单 ----------

// 行菜单（JetBrains 对齐）：浏览入口已移到树节点（双击表开标签页），这里只留连接级操作。
function rowMenu(entry: any, anchorRect: any) {
    const snap = getSessionState(entry.id);
    const globalConnection = entry.kind === 'mysql' || entry.kind === 'mariadb' || entry.kind === 'redis';
    const items: any[] = [];
    items.push({
        label: '打开查询控制台',
        icon: 'terminal',
        action: () => deps.openDbConsoleTab(entry),
    });
    if (snap && (snap.status === 'connected' || snap.status === 'connecting')) {
        items.push({
            label: '断开连接',
            icon: 'close',
            action: () => {
                tree.resetEntry(entry.id);
                disconnectSession(entry.id);
            },
        });
    }
    if (entry.kind === 'sqlite') {
        items.push({sep: true});
        items.push({
            label: '属性…',
            icon: 'gear',
            action: async () => {
                await openManageFor(entry.id);
            },
        });
        items.push({
            label: '允许编辑',
            title: '断开重连后生效',
            checked: !!entry.allowEdit,
            icon: 'unlock',
            action: () => {
                updateEntry(entry.id, {allowEdit: !entry.allowEdit});
                deps.flash(entry.allowEdit ? '已关闭允许编辑，断开重连后生效' : '已开启允许编辑，断开重连后生效');
                renderSidebar();
            },
        });
    }
    if (globalConnection) {
        items.push({sep: true});
        items.push({
            label: '测试连接',
            icon: 'zap',
            action: async () => {
                const cfg = (await globalConnections()).find((c: any) => c.id === entry.connectionId);
                if (!cfg) {
                    deps.flash('连接配置不存在（可能已被删除）', true);
                    return;
                }
                try {
                    const version = await deps.backend.DBTestConnection(cfg, '');
                    deps.flash('连接正常：' + version);
                } catch (e) {
                    deps.flash('测试失败：' + ((e as Error)?.message || e), true);
                }
            },
        });
        items.push({
            label: '连接属性…',
            title: '在连接管理中编辑',
            icon: 'gear',
            action: async () => {
                await openManageFor(entry.connectionId);
            },
        });
    }
    if (isPluginDbKind(entry.kind)) {
        items.push({sep: true});
        items.push({
            label: '测试连接',
            title: '临时连接后立即断开',
            icon: 'zap',
            action: async () => {
                const driver = pluginDbDriverOf(entry.kind);
                if (!driver) {
                    deps.flash('驱动未注册（插件已禁用或卸载）', true);
                    return;
                }
                try {
                    const opened = await openPluginSession(deps.backend, entry, driver);
                    await opened.api.DBClose();
                    deps.flash('连接正常：' + driver.label);
                } catch (e) {
                    deps.flash('测试失败：' + ((e as Error)?.message || e), true);
                }
            },
        });
        items.push({
            label: '编辑连接…',
            icon: 'gear',
            action: async () => {
                const driver = pluginDbDriverOf(entry.kind);
                if (!driver) {
                    deps.flash('驱动未注册（插件已禁用或卸载）', true);
                    return;
                }
                await openPluginEntryDialog(driver, entry);
                renderSidebar();
            },
        });
    }
    items.push({sep: true});
    items.push({
        label: '从工作区移除',
        icon: 'minus',
        danger: true,
        title: globalConnection ? '保留全局连接配置和凭据' : undefined,
        action: () => {
            disconnectSession(entry.id);
            tree.resetEntry(entry.id);
            removeEntry(entry.id);
            deps.flash('已从工作区移除：' + entry.name + (entry.kind === 'mysql' ? '（连接配置保留，可重新添加）' : ''));
            renderSidebar();
        },
    });
    if (globalConnection) {
        items.push({
            label: '删除全局连接…',
            title: '删除连接配置、凭据及所有工作区中的引用',
            icon: 'trash',
            danger: true,
            action: async () => {
                const cfg = (await globalConnections()).find((c: any) => c.id === entry.connectionId);
                if (!cfg) return;
                confirmDeleteConnection(deps, cfg, () => {
                    disconnectSession(entry.id);
                    tree.resetEntry(entry.id);
                    getSettings()[REGISTRY_KEY] = listAll().filter((e: any) => e.connectionId !== cfg.id);
                    persist();
                    renderSidebar();
                });
            },
        });
    }
    deps.ctxMenu.open(items, anchorRect.left, anchorRect.bottom + 2, {variant: 'command'});
}

// ---------- 面板渲染 ----------

// 侧栏筛选：按名称 / 类型 / 路径 / 主机 / 端口模糊匹配（关键词来自头部过滤行）
// 头部 + / 管理按钮与过滤框由 ensureHeadControls 动态创建（公共控件工厂，index.html 不新增裸控件）。
type DbHeadEls = { addBtn: HTMLButtonElement; manageBtn: HTMLButtonElement; filterRow: HTMLElement; filterInput: HTMLInputElement; };
let headEls: DbHeadEls | null = null;
let headTried = false;
function filterInput(): HTMLInputElement | null {
    return headEls ? headEls.filterInput : null;
}
function currentFilter(): string {
    const el = filterInput();
    return el ? String(el.value || '') : '';
}
function filteredEntries(): any[] {
    const q = currentFilter();
    if (!q.trim()) return listForWorkspace();
    return listForWorkspace().filter((e: any) => dbEntryMatches(e, e.connectionId ? connInfo[e.connectionId] : null, q));
}

// 会话树：清单渲染（单一连接列表）、连接生命周期展示、双击表开标签页都归它
const tree = createDbSessionTree({
    get backend() { return deps.backend; },
    getEntries: () => filteredEntries(),
    connectionInfo: (id: string) => connInfo[id] || null,
    getFilter: () => currentFilter(),
    openTable: (entry: any, db: any, obj: any) => deps.openDbTableTab(entry, db, obj),
    openRedisKey: (entry: any, db: any, key: any) => deps.openDbRedisKeyTab(entry, db, key),
    onEntryMenu: (entry: any, rect: any) => rowMenu(entry, rect),
    get logActivity() { return deps.logActivity; },
    get flash() { return deps.flash; },
    get ctxMenu() { return deps.ctxMenu; },
    openConsole: (entry: any) => deps.openDbConsoleTab(entry),
    get copyText() { return deps.copyText; },
    deleteKeyConfirm: (entry: any, db: any, key: any) => redisDeleteKeyConfirm(deps, entry, db, key),
    deleteByPrefixConfirm: (entry: any, db: any, prefix: any) => redisDeleteByPrefixConfirm(deps, entry, db, prefix),
});

// 外部拖放落点（shell/file-drop-router.ts 分派进来）：SQLite 库文件 → 只读加入并展开；
// 连接配置文件 → Go 侧导入后挂进工作区并展开。清单读写与 id 生成留在本文件，db-drop 只管顺序与提示。
const dropHandler = createDbDropHandler({
    isEnabled: () => !!getSettings().dbToolsEnabled,
    baseNameOf: basenameOf,
    findSqliteEntry,
    addSqliteEntry: (path: string) => addSqliteEntry(path, {allowEdit: false})!,
    removeEntry: (id) => {
        removeEntry(id);
        renderSidebar();
    },
    ensureConnectionEntry,
    expandEntry: (entry) => tree.expandEntry(entry),
    importConnections: (path) => deps.backend.DBImportConnections(path),
    flash: (message: any, isError: any) => deps.flash(message, isError),
});

// 启用门：图标 + 标题 + 说明 + 三条安全要点 + 主按钮（替代旧的开关）
function renderGate(host: HTMLElement) {
    const wrap = document.createElement('div');
    wrap.className = 'db-gate db-gate-side';
    const icon = document.createElement('div');
    icon.className = 'db-gate-icon';
    icon.innerHTML = iconSvg('database', 20);
    const title = document.createElement('div');
    title.className = 'db-gate-title';
    title.textContent = '启用数据库工具';
    const desc = document.createElement('div');
    desc.className = 'db-gate-desc';
    desc.textContent = '浏览本地 SQLite 与远程 MySQL / Redis，在标签页里看表、查数据。';
    const points = document.createElement('div');
    points.className = 'db-gate-points';
    for (const text of ['默认只读，写入需显式开启', '写操作逐次预览确认', '密码 DPAPI 加密，不回显']) {
        const p = document.createElement('div');
        p.className = 'db-gate-point';
        const ic = document.createElement('span');
        ic.className = 'db-gate-check';
        ic.innerHTML = iconSvg('check', 12);
        const t = document.createElement('span');
        t.textContent = text;
        p.append(ic, t);
        points.appendChild(p);
    }
    const btn = createButton({
        label: '启用数据库工具',
        variant: 'primary',
        size: 'sm',
        className: 'db-gate-btn',
        onClick: () => {
            getSettings().dbToolsEnabled = true;
            persist();
            renderSidebar();
        },
    });
    wrap.append(icon, title, desc, points, btn);
    host.appendChild(wrap);
}

// 空态：引导卡片 + 三张快捷入口卡 + 拖放提示
function renderEmpty(host: HTMLElement) {
    const wrap = document.createElement('div');
    wrap.className = 'db-empty';
    const card = document.createElement('div');
    card.className = 'db-empty-card';
    const ic = document.createElement('div');
    ic.className = 'db-empty-ic';
    ic.innerHTML = iconSvg('database', 16);
    const h = document.createElement('div');
    h.className = 'db-empty-title';
    h.textContent = '还没有数据源';
    const p = document.createElement('div');
    p.className = 'db-empty-desc';
    p.textContent = '选一个类型开始，或点右上角 + 查看全部';
    card.append(ic, h, p);

    const quick = document.createElement('div');
    quick.className = 'db-quick';
    const mkQuick = (tone: string, icon: string, title: string, desc: string, run: () => void) => {
        const b = createButton({label: title, appearance: 'plain', className: 'db-quick-row', onClick: run});
        b.textContent = '';
        const mic = document.createElement('span');
        mic.className = 'db-quick-ic db-type-' + tone;
        mic.innerHTML = iconSvg(icon, 14);
        const main = document.createElement('span');
        main.className = 'db-quick-main';
        const t = document.createElement('span');
        t.className = 'db-quick-title';
        t.textContent = title;
        const s = document.createElement('span');
        s.className = 'db-quick-desc';
        s.textContent = desc;
        main.append(t, s);
        const chev = document.createElement('span');
        chev.className = 'db-quick-chev';
        chev.innerHTML = iconSvg('chevron-right', 12);
        b.append(mic, main, chev);
        return b;
    };
    quick.append(
        mkQuick('file', 'database', '打开 SQLite 文件', '选择一个 .db / .sqlite 文件', () => { void addSqlite(); }),
        mkQuick('file', 'plus', '新建 SQLite 数据库', '选择位置，创建一个空库', () => { void addSqliteNew(); }),
        mkQuick('server', 'globe', '连接服务器', 'MySQL / MariaDB / Redis', () => openAddSourceDialog()),
    );

    const hint = document.createElement('div');
    hint.className = 'db-empty-hint';
    hint.textContent = '或把 .db / .sqlite 文件拖到此面板';
    wrap.append(card, quick, hint);
    host.appendChild(wrap);
}

// 面板头部工具条：首次渲染时把「+ / 连接管理」图标按钮与筛选框插入面板（懒建一次）。
function ensureHeadControls(): DbHeadEls | null {
    if (headEls || headTried) return headEls;
    const panel = document.getElementById('database-panel');
    if (!panel) return null;
    headTried = true;
    const tools = panel.querySelector('.sb-head .sb-tools');
    const collapseBtn = tools ? tools.querySelector('.sb-collapse') : null;
    const addBtn = createIconButton({
        icon: 'plus', accessibleName: '添加数据源', tip: '添加数据源', appearance: 'plain', className: 'sb-tool', iconSize: 14,
        onClick: () => openAddSourceDialog(),
    });
    const manageBtn = createIconButton({
        icon: 'gear', accessibleName: '连接管理', tip: '连接管理', appearance: 'plain', className: 'sb-tool', iconSize: 14,
        onClick: () => { void openManage(); },
    });
    if (tools) {
        tools.insertBefore(addBtn, collapseBtn);
        tools.insertBefore(manageBtn, collapseBtn);
    }
    const filterRow = document.createElement('div');
    filterRow.id = 'db-filter-row';
    filterRow.className = 'sb-filter-row hidden';
    const input = createInput({value: '', placeholder: '搜索连接…'});
    input.control.className = 'sb-filter-input';
    input.control.setAttribute('aria-label', '搜索数据库连接');
    input.control.addEventListener('input', () => renderSidebar());
    filterRow.appendChild(input.element);
    const nav = document.getElementById('database-nav');
    if (nav && nav.parentElement) nav.parentElement.insertBefore(filterRow, nav);
    headEls = {addBtn, manageBtn, filterRow, filterInput: input.control};
    return headEls;
}

function renderSidebar() {
    const host = document.getElementById('database-nav');
    if (!host) return;
    const head = ensureHeadControls();
    const enabled = !!getSettings().dbToolsEnabled;
    const all = listForWorkspace();
    if (head) {
        head.addBtn.classList.toggle('hidden', !enabled);
        head.manageBtn.classList.toggle('hidden', !enabled);
        head.filterRow.classList.toggle('hidden', !(enabled && all.length > 0));
    }
    host.textContent = '';
    if (!enabled) {
        renderGate(host);
        return;
    }
    void refreshConnInfo();
    if (!all.length) {
        if (head) head.filterInput.value = '';
        renderEmpty(host);
        return;
    }
    host.appendChild(tree.el);
    tree.render();
}

return {
    renderSidebar,
    /** 外部拖放处理器（main.ts 经 shell/file-drop-router.ts 调用：handle(paths)） */
    dropHandler,
    handleDropPaths: (paths: any) => dropHandler.handle(paths),
    /** 暴露给右键测试 / 后续入口复用 */
    openDbTableTab: (entry: any, db: any, obj: any) => deps.openDbTableTab(entry, db, obj),
};
}
