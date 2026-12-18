// db-connections.ts：连接编辑器——JetBrains「数据源和驱动程序」形态的分段式编辑面。
//
// 左列：搜索框 + 连接清单（全局连接 + 本工作区 SQLite 本地条目；类型色标 / 名称 / 副信息 /
// 工作区徽标）+ 底部「新建连接」虚线按钮；行尾垃圾桶删除（全局连接含凭据，本地条目仅移除）。
// 右列：身份行（类型色块 + 名称 + 副信息 + 测试连接）+「连接」分段 +「选项」分段 + URL 预览；
// SQLite 条目走同位置的「文件」分段（路径 + 允许编辑）。
// 底部：左侧状态消息（测试 / 保存成败），右侧 取消 / 应用 / 确定。
// 连接配置存全局（Go db-connections.json），工作区引用由 deps.syncWorkspaceRef 同步（db-ui.ts 提供）；
// 密码 DPAPI 加密、不回显、不进配置 JSON；表单控件走 core/form-controls.ts，弹层走 overlay-stack。

import {iconSvg} from '../../core/icons.ts';
import {createButton, createIconButton, createInput, createNumber, createSelect, createSwitch} from '../../core/ui/public.ts';
import {openDbDialog} from '../views/db-modal.ts';

type Dict = Record<string, any>;
interface ConnectionDeps {
    backend: Dict; flash(msg: unknown, isError?: boolean): void;
    syncWorkspaceRef(id: string, inWorkspace: boolean, name: string, protocol?: string): unknown;
    listWorkspaceRefs(): Dict[]; workspaceFolder?(): string;
    openConfirmDialog(msg: string, onOk: () => void, okLabel: string, title: string, tone: string): void;
    /** 本工作区 SQLite 条目（统一编辑器里可编辑名称 / 允许编辑；缺省 = 不展示本地文件组）。 */
    listSqliteEntries?(): Dict[];
    updateSqliteEntry?(id: string, patch: Dict): void;
    removeSqliteEntry?(id: string): void;
}

function suggestedName(draft: Dict): string {
    const host = draft.host || 'localhost';
    return (draft.user ? draft.user + '@' : '') + host + ':' + (draft.port || (draft.protocol === 'redis' ? 6379 : 3306));
}

function draftEquals(a: Dict, b: Dict): boolean {
    const strip = (d: Dict) => JSON.stringify({
        name: d.name, host: d.host, port: d.port, database: d.database,
        user: d.user, allowEdit: d.allowEdit, protocol: d.protocol,
    });
    return strip(a) === strip(b);
}

/** 左列表行的副信息：驱动标签 · 地址（与表单保持一致）。 */
function connRowSub(cfg: Dict, protocol: string): string {
    const label = protocol === 'redis' ? 'Redis' : (protocol === 'mariadb' ? 'MariaDB' : 'MySQL');
    const host = cfg.host || 'localhost';
    return label + ' · ' + host + ':' + (cfg.port || (protocol === 'redis' ? 6379 : 3306));
}

// 连接编辑器（JetBrains「数据源和驱动程序」对齐版）。
// deps: backend / flash / syncWorkspaceRef / listWorkspaceRefs（+ 可选 SQLite 条目回调）；
// opts.initialSelectId 为侧栏「属性…」直达时选中的连接或 SQLite 条目；
// opts.protocol 由「添加数据源」选择器传入（mysql / redis）→ 打开即进入新建草稿。
export function openConnectionsManager(deps: ConnectionDeps, opts: {initialSelectId?: string; protocol?: string} = {}): Promise<void> {
    return new Promise((resolve) => {
        let connections: Dict[] = [];
        let sqliteEntries: Dict[] = [];
        // 选中键：'' 无选择 | 'new' 新建草稿 | 'conn:<id>' 全局连接 | 'sqlite:<id>' 本地条目
        let selKey = '';
        let draft: Dict | null = null;        // 服务器连接草稿（含 protocol；新建草稿 id 为 ''）
        let sqliteDraft: Dict | null = null;  // SQLite 条目草稿
        let nameTouched = true;               // 选中已有连接时保持已存名称；新建草稿为 false 让名称自动跟随
        let listQuery = '';
        let settled = false;
        const settle = () => {
            if (!settled) {
                settled = true;
                resolve();
            }
        };

        // ---------- 左列：搜索 + 连接清单 + 新建 ----------
        const left = document.createElement('div');
        left.className = 'db-ds-left';
        const searchBox = document.createElement('div');
        searchBox.className = 'db-ds-search';
        const searchInput = createInput({value: '', placeholder: '搜索连接…'});
        searchInput.control.className = 'dlg-input db-ds-search-input';
        searchInput.control.addEventListener('input', () => {
            listQuery = searchInput.control.value || '';
            renderList();
        });
        searchBox.appendChild(searchInput.element);
        const listEl = document.createElement('div');
        listEl.className = 'db-ds-list';
        const newBtn = createButton({
            label: '新建连接', icon: 'plus', iconSize: 12, appearance: 'plain', className: 'db-ds-new',
            onClick: () => newDraft('mysql'),
        });
        left.append(searchBox, listEl, newBtn);

        // ---------- 右列：空引导 / 服务器连接表单 / SQLite 表单项 ----------
        const right = document.createElement('div');
        right.className = 'db-ds-right';
        const rightEmpty = document.createElement('div');
        rightEmpty.className = 'db-ds-right-empty';
        rightEmpty.textContent = '还没有连接。点左下角「新建连接」，或从左侧选择一个连接进行编辑。';

        // ---- 服务器连接表单 ----
        const form = document.createElement('div');
        form.className = 'db-ds-form db-ds-server';
        // 身份行：色块 + 名称 + 副信息 + 测试
        const ident = document.createElement('div');
        ident.className = 'db-ds-ident';
        const identIc = document.createElement('span');
        identIc.className = 'db-ds-ident-ic db-type-server';
        identIc.innerHTML = iconSvg('globe', 16);
        const identMain = document.createElement('div');
        identMain.className = 'db-ds-ident-main';
        const nameInput = createInput({value: '', placeholder: '连接名称', className: 'dlg-input db-ds-name'});
        const identSub = document.createElement('div');
        identSub.className = 'db-ds-ident-sub';
        identMain.append(nameInput.element, identSub);
        const testBtn = createButton({
            label: '测试连接', icon: 'zap', iconSize: 12, size: 'sm',
            onClick: () => { void runTest(); },
        });
        ident.append(identIc, identMain, testBtn);

        // 驱动下拉：MySQL 与 MariaDB 同引擎、Redis 独立 kind
        const protocolSelect = createSelect({
            options: [
                {value: 'mysql', label: 'MySQL', selected: true},
                {value: 'mariadb', label: 'MariaDB'},
                {value: 'redis', label: 'Redis'},
            ],
        });
        const hostInput = createInput({value: '', placeholder: '主机（IP 或域名）'});
        const portInput = createNumber({value: 3306, min: 1, max: 65535});
        const userInput = createInput({value: '', placeholder: '用户名'});
        const passInput = createInput({type: 'password', value: '', placeholder: '密码'});
        passInput.control.autocomplete = 'new-password';
        const dbInput = createInput({value: '', placeholder: '默认库（可留空，连接后也可在对象树切换）'});
        const editSwitch = createSwitch({checked: false});
        const wsSwitch = createSwitch({checked: false});

        function field(label: string, control: HTMLElement): {row: HTMLElement; labelEl: HTMLElement} {
            const row = document.createElement('div');
            row.className = 'db-ds-field';
            const lbl = document.createElement('span');
            lbl.className = 'db-ds-label';
            lbl.textContent = label;
            row.append(lbl, control);
            return {row, labelEl: lbl};
        }
        function secTitle(text: string): HTMLElement {
            const t = document.createElement('div');
            t.className = 'db-ds-sec-title';
            t.textContent = text;
            return t;
        }
        function toggleRow(title: string, desc: string, sw: { element: HTMLElement }): HTMLElement {
            const row = document.createElement('div');
            row.className = 'db-ds-toggle';
            const main = document.createElement('div');
            main.className = 'db-ds-toggle-main';
            const t = document.createElement('div');
            t.className = 'db-ds-toggle-t';
            t.textContent = title;
            const s = document.createElement('div');
            s.className = 'db-ds-toggle-s';
            s.textContent = desc;
            main.append(t, s);
            row.append(main, sw.element);
            return row;
        }

        const secConn = document.createElement('div');
        secConn.className = 'db-ds-sec';
        secConn.appendChild(secTitle('连接'));
        const driverField = field('驱动', protocolSelect.element);
        secConn.appendChild(driverField.row);
        const hostPortRow = document.createElement('div');
        hostPortRow.className = 'db-ds-field';
        const hostPortLbl = document.createElement('span');
        hostPortLbl.className = 'db-ds-label';
        hostPortLbl.textContent = '主机 / 端口';
        const hostPortWrap = document.createElement('div');
        hostPortWrap.className = 'db-ds-hostport';
        hostPortWrap.append(hostInput.element, portInput.element);
        hostPortRow.append(hostPortLbl, hostPortWrap);
        secConn.appendChild(hostPortRow);
        const userField = field('用户', userInput.element);
        const passField = field('密码', passInput.element);
        const dbField = field('数据库', dbInput.element);
        secConn.append(userField.row, passField.row, dbField.row);

        const secOpt = document.createElement('div');
        secOpt.className = 'db-ds-sec';
        secOpt.appendChild(secTitle('选项'));
        secOpt.append(
            toggleRow('允许编辑', '写操作仍需提交预览确认', editSwitch),
            toggleRow('加入当前工作区', '显示在侧栏，双击打开', wsSwitch),
        );

        const urlLine = document.createElement('div');
        urlLine.className = 'db-ds-url';
        const urlText = document.createElement('span');
        urlLine.appendChild(urlText);

        form.append(ident, secConn, secOpt, urlLine);

        // ---- SQLite 条目表单（本地文件：路径 + 允许编辑）----
        const sqliteForm = document.createElement('div');
        sqliteForm.className = 'db-ds-form db-ds-sqlite hidden';
        const sqIdent = document.createElement('div');
        sqIdent.className = 'db-ds-ident';
        const sqIc = document.createElement('span');
        sqIc.className = 'db-ds-ident-ic db-type-file';
        sqIc.innerHTML = iconSvg('database', 16);
        const sqIdentMain = document.createElement('div');
        sqIdentMain.className = 'db-ds-ident-main';
        const sqName = createInput({value: '', placeholder: '数据库名称', className: 'dlg-input db-ds-name'});
        const sqSub = document.createElement('div');
        sqSub.className = 'db-ds-ident-sub';
        sqIdentMain.append(sqName.element, sqSub);
        sqIdent.append(sqIc, sqIdentMain);
        const secFile = document.createElement('div');
        secFile.className = 'db-ds-sec';
        secFile.appendChild(secTitle('文件'));
        const sqPathField = document.createElement('div');
        sqPathField.className = 'db-ds-field db-ds-field-block';
        const sqPathLbl = document.createElement('span');
        sqPathLbl.className = 'db-ds-label';
        sqPathLbl.textContent = '路径';
        const sqPath = document.createElement('div');
        sqPath.className = 'db-ds-path';
        sqPathField.append(sqPathLbl, sqPath);
        secFile.appendChild(sqPathField);
        const secSqOpt = document.createElement('div');
        secSqOpt.className = 'db-ds-sec';
        secSqOpt.appendChild(secTitle('选项'));
        const sqEdit = createSwitch({checked: false});
        secSqOpt.append(toggleRow('允许编辑', '写操作仍需提交预览确认；断开重连后生效', sqEdit));
        sqliteForm.append(sqIdent, secFile, secSqOpt);

        right.append(rightEmpty, form, sqliteForm);

        const body = document.createElement('div');
        body.className = 'db-ds-body';
        body.append(left, right);

        // ---------- 底部：状态消息 + 取消 / 应用 / 确定 ----------
        const msgEl = document.createElement('div');
        msgEl.className = 'db-ds-msg';
        const cancelBtn = createButton({label: '取消', size: 'sm', onClick: () => close()});
        const applyBtn = createButton({label: '应用', size: 'sm', onClick: () => { void doApply(); }});
        const okBtn = createButton({label: '确定', size: 'sm', variant: 'primary', onClick: () => { void confirmOk(); }});
        function setMsg(text: unknown, kind?: string): void {
            msgEl.textContent = String(text || '');
            msgEl.className = 'db-ds-msg' + (kind ? ' ' + kind : '');
        }
        function clearMsg(): void {
            setMsg('', '');
        }

        const dlg = openDbDialog({
            id: 'db-connections-manager',
            title: '连接管理',
            cardClass: ['db-ds-dialog'],
            body: [body],
            showClose: true,
            onClose: () => { settle(); return true; },
        });
        const foot = dlg.foot;
        foot.classList.add('db-ds-foot');
        const fbtns = document.createElement('div');
        fbtns.className = 'db-ds-fbtns';
        fbtns.append(cancelBtn, applyBtn, okBtn);
        foot.append(msgEl, fbtns);
        const close = dlg.close;

        // ---------- 数据与渲染 ----------

        const defaultPort = (p: string): number => (p === 'redis' ? 6379 : 3306);

        function blankDraft(protocol?: string): Dict {
            const p = protocol === 'redis' ? 'redis' : 'mysql';
            return {
                id: '', kind: p === 'redis' ? 'redis' : 'mysql', name: '', host: '',
                port: defaultPort(p), database: '', user: '', allowEdit: false, protocol: p,
            };
        }

        function protocolOfConn(cfg: Dict): string {
            const refs = deps.listWorkspaceRefs() || [];
            const ref = refs.find((r: Dict) => r.connectionId === cfg.id);
            if (cfg.kind === 'redis' || (ref && ref.kind === 'redis')) return 'redis';
            if (ref && ref.kind === 'mariadb') return 'mariadb';
            return 'mysql';
        }

        async function loadLists(): Promise<void> {
            connections = await deps.backend.DBListConnections() || [];
            sqliteEntries = deps.listSqliteEntries ? (deps.listSqliteEntries() || []) : [];
        }

        function renderList(): void {
            const refs = deps.listWorkspaceRefs() || [];
            const wsSet = new Set(refs.map((r: Dict) => r.connectionId));
            const q = listQuery.trim().toLowerCase();
            const conns = connections.filter((cfg: Dict) => {
                if (!q) return true;
                const protocol = protocolOfConn(cfg);
                const hay = [cfg.name, cfg.host, cfg.port, cfg.database, connRowSub(cfg, protocol)].join(' ').toLowerCase();
                return hay.includes(q);
            });
            const locals = sqliteEntries.filter((e: Dict) => {
                if (!q) return true;
                return [e.name, e.path, 'sqlite', '本地文件'].join(' ').toLowerCase().includes(q);
            });
            listEl.textContent = '';
            if (!conns.length && !locals.length) {
                const hint = document.createElement('div');
                hint.className = 'db-tree-hint';
                hint.textContent = q ? '没有匹配的连接' : '还没有连接。点下方「新建连接」开始。';
                listEl.appendChild(hint);
                return;
            }
            const showGroups = conns.length > 0 && locals.length > 0;
            if (showGroups) {
                const g = document.createElement('div');
                g.className = 'db-ds-group';
                g.textContent = '全局连接';
                listEl.appendChild(g);
            }
            for (const cfg of conns) {
                listEl.appendChild(renderConnRow(cfg, wsSet));
            }
            if (showGroups) {
                const g = document.createElement('div');
                g.className = 'db-ds-group';
                g.textContent = '本地文件 · 当前工作区';
                listEl.appendChild(g);
            }
            for (const entry of locals) {
                listEl.appendChild(renderLocalRow(entry));
            }
        }

        function renderConnRow(cfg: Dict, wsSet: Set<string>): HTMLElement {
            const protocol = protocolOfConn(cfg);
            const row = document.createElement('div');
            row.className = 'db-ds-row' + (selKey === 'conn:' + cfg.id ? ' active' : '');
            const ic = document.createElement('span');
            ic.className = 'db-ds-row-ic ' + (protocol === 'redis' ? 'db-type-redis' : 'db-type-server');
            ic.innerHTML = iconSvg(protocol === 'redis' ? 'key' : 'globe', 14);
            const main = document.createElement('div');
            main.className = 'db-ds-row-main';
            const name = document.createElement('div');
            name.className = 'db-conn-name';
            name.textContent = cfg.name || '(未命名)';
            const sub = document.createElement('div');
            sub.className = 'db-conn-sub';
            sub.textContent = connRowSub(cfg, protocol);
            main.append(name, sub);
            row.append(ic, main);
            if (wsSet.has(cfg.id)) {
                const badge = document.createElement('span');
                badge.className = 'db-ds-ws';
                badge.textContent = '工作区';
                row.appendChild(badge);
            }
            const del = createIconButton({
                icon: 'trash', iconSize: 12, accessibleName: '删除连接 ' + (cfg.name || ''),
                tip: '删除连接（全局，含凭据）', appearance: 'plain', className: 'db-ds-row-del',
                onClick: (ev) => {
                    ev.stopPropagation();
                    askDeleteConn(cfg);
                },
            });
            row.appendChild(del);
            row.addEventListener('click', () => selectConn(cfg.id));
            return row;
        }

        function renderLocalRow(entry: Dict): HTMLElement {
            const row = document.createElement('div');
            row.className = 'db-ds-row' + (selKey === 'sqlite:' + entry.id ? ' active' : '');
            const ic = document.createElement('span');
            ic.className = 'db-ds-row-ic db-type-file';
            ic.innerHTML = iconSvg('database', 14);
            const main = document.createElement('div');
            main.className = 'db-ds-row-main';
            const name = document.createElement('div');
            name.className = 'db-conn-name';
            name.textContent = entry.name || entry.path || '数据库';
            const sub = document.createElement('div');
            sub.className = 'db-conn-sub';
            sub.textContent = '本地文件 · ' + (entry.allowEdit ? '可写' : '只读');
            main.append(name, sub);
            row.append(ic, main);
            const del = createIconButton({
                icon: 'trash', iconSize: 12, accessibleName: '移除本地文件 ' + (entry.name || entry.path || ''),
                tip: '从工作区移除（不删除文件）', appearance: 'plain', className: 'db-ds-row-del',
                onClick: (ev) => {
                    ev.stopPropagation();
                    removeLocal(entry);
                },
            });
            row.appendChild(del);
            row.addEventListener('click', () => selectSqlite(entry.id));
            return row;
        }

        function applyProtocolUI(p: string): void {
            const isRedis = p === 'redis';
            userField.labelEl.textContent = isRedis ? '用户名（可选）' : '用户';
            dbField.labelEl.textContent = isRedis ? '数据库编号' : '数据库';
            dbInput.control.placeholder = isRedis ? '0–15（留空 = db0）' : '默认库（可留空，连接后也可在对象树切换）';
            const cur = Number(portInput.control.value) || 0;
            if (cur === 0 || cur === 3306 || cur === 6379) {
                portInput.control.value = String(defaultPort(p));
            }
            identIc.className = 'db-ds-ident-ic ' + (isRedis ? 'db-type-redis' : 'db-type-server');
            identIc.innerHTML = iconSvg(isRedis ? 'key' : 'globe', 16);
            updateUrl();
        }
        protocolSelect.control.addEventListener('change', () => applyProtocolUI(protocolSelect.control.value));

        function updateUrl(): void {
            const d = collectDraft();
            const p = protocolSelect.control.value;
            const label = p === 'redis' ? 'Redis' : (p === 'mariadb' ? 'MariaDB' : 'MySQL');
            urlText.textContent = (p === 'redis' ? 'redis://' : 'mysql://')
                + (d.user ? d.user + '@' : '') + d.host + ':' + d.port
                + (d.database ? '/' + d.database : '');
            identSub.textContent = label + ' · ' + (d.host || '未填主机') + ':' + d.port + (d.database ? '/' + d.database : '');
        }

        function collectDraft(): Dict {
            const p = protocolSelect.control.value;
            return {
                id: draft!.id || '',
                name: nameInput.control.value.trim(),
                kind: p === 'redis' ? 'redis' : 'mysql',
                host: hostInput.control.value.trim(),
                port: Number(portInput.control.value) || defaultPort(p),
                database: dbInput.control.value.trim(),
                user: userInput.control.value.trim(),
                allowEdit: editSwitch.control.checked,
                updatedAt: draft!.updatedAt || 0,
            };
        }

        function renderRight(): void {
            const hasDraft = !!draft;
            const hasSqlite = !!sqliteDraft;
            form.classList.toggle('hidden', !hasDraft);
            sqliteForm.classList.toggle('hidden', !hasSqlite);
            rightEmpty.hidden = hasDraft || hasSqlite;
            applyBtn.disabled = !(hasDraft || hasSqlite);
            okBtn.disabled = !(hasDraft || hasSqlite);
        }

        function syncFormFromDraft(): void {
            if (!draft) return;
            nameInput.control.value = draft.name || '';
            protocolSelect.control.value = draft.protocol || 'mysql';
            hostInput.control.value = draft.host || '';
            portInput.control.value = String(draft.port || defaultPort(draft.protocol || 'mysql'));
            userInput.control.value = draft.user || '';
            dbInput.control.value = draft.database || '';
            passInput.control.value = '';
            passInput.control.placeholder = draft.id ? '已保存（留空保持不变）' : '密码';
            editSwitch.control.checked = !!draft.allowEdit;
            const refs = deps.listWorkspaceRefs() || [];
            wsSwitch.control.checked = draft.id ? refs.some((r: Dict) => r.connectionId === draft!.id) : true;
            applyProtocolUI(draft.protocol || 'mysql');
        }

        function syncSqliteForm(): void {
            if (!sqliteDraft) return;
            sqName.control.value = sqliteDraft.name || '';
            sqPath.textContent = sqliteDraft.path || '';
            sqPath.dataset.tip = sqliteDraft.path || '';
            sqEdit.control.checked = !!sqliteDraft.allowEdit;
            sqSub.textContent = '本地文件 · ' + (sqliteDraft.allowEdit ? '可写' : '只读');
        }

        function dropNewDraftGuard(): void {
            if (selKey === 'new' && draft && !draft.id && !draftEquals(draft, blankDraft(draft.protocol))) {
                deps.flash('未保存的新建草稿已丢弃');
            }
        }

        // applySel 按选中键装载草稿并刷新两列 + 右列表单（guard=true 时检查未保存草稿）
        function applySel(key: string, guard: boolean): void {
            if (guard) dropNewDraftGuard();
            selKey = key;
            clearMsg();
            if (key.startsWith('conn:')) {
                const cfg = connections.find((c: Dict) => c.id === key.slice(5)) || null;
                sqliteDraft = null;
                draft = cfg ? Object.assign({}, cfg, {protocol: protocolOfConn(cfg)}) : null;
                nameTouched = true;
                if (draft) syncFormFromDraft();
            } else if (key.startsWith('sqlite:')) {
                const entry = sqliteEntries.find((e: Dict) => e.id === key.slice(7)) || null;
                draft = null;
                sqliteDraft = entry ? Object.assign({}, entry) : null;
                if (sqliteDraft) syncSqliteForm();
            } else if (key === 'new') {
                sqliteDraft = null;
                nameTouched = false;
                if (!draft) draft = blankDraft('mysql');
                syncFormFromDraft();
            } else {
                draft = null;
                sqliteDraft = null;
            }
            renderList();
            renderRight();
        }

        function selectConn(id: string): void {
            applySel('conn:' + id, true);
        }
        function selectSqlite(id: string): void {
            applySel('sqlite:' + id, true);
        }
        function newDraft(protocol: string): void {
            dropNewDraftGuard();
            selKey = 'new';
            sqliteDraft = null;
            draft = blankDraft(protocol);
            nameTouched = false;
            clearMsg();
            syncFormFromDraft();
            renderList();
            renderRight();
            nameInput.control.focus();
        }

        async function reload(prefer?: string): Promise<void> {
            await loadLists();
            const valid = (k: string): boolean => {
                if (k.startsWith('conn:')) return connections.some((c: Dict) => c.id === k.slice(5));
                if (k.startsWith('sqlite:')) return sqliteEntries.some((e: Dict) => e.id === k.slice(7));
                return k === 'new';
            };
            let key = prefer !== undefined ? prefer : selKey;
            if (!valid(key)) {
                if (connections.length) key = 'conn:' + connections[0].id;
                else if (sqliteEntries.length) key = 'sqlite:' + sqliteEntries[0].id;
                else key = '';
            }
            if (key) applySel(key, false);
            else {
                selKey = '';
                draft = null;
                sqliteDraft = null;
                renderList();
                renderRight();
            }
        }

        // ---------- 动作 ----------

        async function applyDraft(): Promise<boolean> {
            if (!draft) return false;
            const d = collectDraft();
            if (!d.name) d.name = suggestedName(Object.assign({}, d, {protocol: protocolSelect.control.value}));
            try {
                const saved = await deps.backend.DBSaveConnection(d, passInput.control.value);
                let workspaceNote = '';
                try {
                    await deps.syncWorkspaceRef(saved.id, wsSwitch.control.checked, saved.name, protocolSelect.control.value);
                    workspaceNote = '（已' + (wsSwitch.control.checked ? '加入' : '移出') + '当前工作区）';
                } catch (syncErr) {
                    workspaceNote = '（加入工作区失败：' + String((syncErr as Error | null)?.message || syncErr) + '——连接本身已保存）';
                }
                await reload('conn:' + saved.id);
                setMsg('已保存：' + saved.name + workspaceNote, 'ok');
                return true;
            } catch (e) {
                setMsg('保存失败：' + String((e as Error | null)?.message || e), 'error');
                return false;
            }
        }

        async function applySqlite(): Promise<boolean> {
            if (!sqliteDraft || !sqliteDraft.id) return false;
            const prev = sqliteEntries.find((e: Dict) => e.id === sqliteDraft!.id);
            const prevEdit = !!(prev && prev.allowEdit);
            const name = String(sqliteDraft.name || '').trim() || sqliteDraft.path || '数据库';
            const nextEdit = !!sqliteDraft.allowEdit;
            try {
                deps.updateSqliteEntry?.(sqliteDraft.id, {name, allowEdit: nextEdit});
            } catch (e) {
                setMsg('保存失败：' + String((e as Error | null)?.message || e), 'error');
                return false;
            }
            await reload('sqlite:' + sqliteDraft.id);
            const note = prevEdit !== nextEdit ? '（断开重连后生效）' : '';
            setMsg('已保存：' + name + note, 'ok');
            return true;
        }

        async function doApply(): Promise<boolean> {
            if (selKey === 'new' || selKey.startsWith('conn:')) return applyDraft();
            if (selKey.startsWith('sqlite:')) return applySqlite();
            return false;
        }

        async function confirmOk(): Promise<void> {
            if (await doApply()) close(); // onClose 会 settle
        }

        async function runTest(): Promise<void> {
            if (!draft) return;
            testBtn.disabled = true;
            setMsg('测试中…', '');
            try {
                const version = await deps.backend.DBTestConnection(collectDraft(), passInput.control.value);
                setMsg('连接正常：' + version + (draft.id ? '' : '（测试通过 ≠ 已保存：点「应用」或「确定」后侧栏才能使用）'), 'ok');
            } catch (e) {
                setMsg('测试失败：' + String((e as Error | null)?.message || e), 'error');
            } finally {
                testBtn.disabled = false;
            }
        }

        function askDeleteConn(cfg: Dict): void {
            confirmDeleteConnection(deps, cfg, async () => {
                await deps.syncWorkspaceRef(cfg.id, false, cfg.name);
                await reload();
            });
        }

        function removeLocal(entry: Dict): void {
            deps.removeSqliteEntry?.(entry.id);
            deps.flash('已从工作区移除：' + (entry.name || entry.path || '数据库'));
            void reload();
        }

        nameInput.control.addEventListener('input', () => {
            nameTouched = true;
        });
        for (const input of [hostInput, portInput, userInput]) {
            input.control.addEventListener('input', () => {
                if (!nameTouched && draft) {
                    const d = collectDraft();
                    nameInput.control.value = suggestedName(Object.assign({}, d, {protocol: protocolSelect.control.value}));
                }
                updateUrl();
            });
        }
        dbInput.control.addEventListener('input', updateUrl);

        // SQLite 表单输入
        sqName.control.addEventListener('input', () => {
            if (sqliteDraft) sqliteDraft.name = sqName.control.value;
        });
        sqEdit.control.addEventListener('change', () => {
            if (!sqliteDraft) return;
            sqliteDraft.allowEdit = sqEdit.control.checked;
            syncSqliteForm();
        });

        // 初始态先渲染一次（右列引导态可见、表单与按钮按「未选中」处理），等数据回来再选中第一条
        renderList();
        renderRight();

        // 初始化：protocol → 直接进新建草稿；否则优先 initialSelectId / 第一条连接 / 第一条本地条目
        (async () => {
            await loadLists();
            if (opts.protocol) {
                newDraft(opts.protocol);
                return;
            }
            let first = '';
            if (opts.initialSelectId) {
                if (connections.some((c: Dict) => c.id === opts.initialSelectId)) first = 'conn:' + opts.initialSelectId;
                else if (sqliteEntries.some((e: Dict) => e.id === opts.initialSelectId)) first = 'sqlite:' + opts.initialSelectId;
            }
            if (!first && connections.length) first = 'conn:' + connections[0].id;
            if (!first && sqliteEntries.length) first = 'sqlite:' + sqliteEntries[0].id;
            if (first) applySel(first, false);
            else {
                renderList();
                renderRight();
            }
        })();
    });
}

// 删除连接确认（全局删除：配置 + 加密凭据一并清）；回调式，取消即什么都不发生。
export function confirmDeleteConnection(deps: Pick<ConnectionDeps, 'backend' | 'flash' | 'openConfirmDialog'>, cfg: Dict, onDone?: () => void): void {
    // 统一确认弹窗（writing-mode 的 openConfirmDialog）：与全应用的删除确认同一观感。
    // callback 式——取消即什么都不发生（不再自建 Promise，避免 Esc/取消路径悬挂）。
    deps.openConfirmDialog(
        '连接配置与保存的密码（加密凭据）一并删除；引用它的工作区清单条目同步移除；不影响数据库本身。',
        async () => {
            try {
                await deps.backend.DBDeleteConnection(cfg.id);
                deps.flash('连接已删除：' + cfg.name);
                if (onDone) onDone();
            } catch (e) {
                deps.flash('删除失败：' + String((e as Error | null)?.message || e), true);
            }
        },
        '删除',
        '删除连接「' + cfg.name + '」？',
        'danger',
    );
}
