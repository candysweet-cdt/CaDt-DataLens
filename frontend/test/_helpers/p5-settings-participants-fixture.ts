// p5-settings-participants-fixture.ts：P5 设置保存参与者的真 DOM 夹具。
// 只跑合成数据；不连 Wails、不读写真实配置、不执行用户模板或系统集成命令。
import {createSettingsIntegration} from '../../src/settings/runtime/settings-integration.ts';
import {createSettingsPaneRun} from '../../src/settings/panes/settings-pane-run.ts';
import {createSettingsPaneEnvvars} from '../../src/settings/panes/settings-pane-envvars.ts';
import {bindSettingsControls} from '../../src/settings/runtime/settings-bindings.ts';
import {createTrackedBackendWrite} from '../../src/settings/runtime/settings-mode-sync.ts';
import {settleSettingsForClose} from '../../src/core/settings/close-settlement.ts';
import {installSettingsSaveReview} from '../../src/settings/runtime/settings-save-review.ts';

type Check = (value: unknown, label: string) => void;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return {promise, resolve, reject};
}

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function verifyIntegrationClose(check: Check) {
    const fileAssoc = document.createElement('input');
    fileAssoc.type = 'checkbox';
    const contextMenu = document.createElement('input');
    contextMenu.type = 'checkbox';
    const agentSkill = document.createElement('input');
    agentSkill.type = 'checkbox';
    const exePath = document.createElement('div');
    const skillDirs = document.createElement('div');
    const flashes: Array<[string, boolean]> = [];
    let state = {fileAssoc: false, contextMenu: false, executable: 'X:/probe.exe'};
    let gate: ReturnType<typeof deferred<void>> | null = null;
    let failNext = false;
    let writes = 0;
    const backend: any = {
        GetIntegrationStatus: async () => state,
        GetAgentSkillStatus: async () => ({home: '', targets: []}),
        SetFileAssociation: async (enabled: boolean) => {
            writes++;
            if (gate) await gate.promise;
            if (failNext) throw Error('synthetic denied');
            state = {...state, fileAssoc: enabled};
        },
    };
    const {applyIntegration} = createSettingsIntegration({
        backend: () => backend,
        els: () => ({fileAssoc, contextMenu, agentSkill, exePath, skillDirs}),
        flash: (msg: string, isError?: boolean) => flashes.push([msg, !!isError]),
    });

    check(await settleSettingsForClose() === true, '无编辑时退出预检应立即放行');
    check(writes === 0, '无编辑时不得写后端');

    gate = deferred<void>();
    failNext = true;
    fileAssoc.checked = true;
    const applying = applyIntegration('SetFileAssociation', fileAssoc, '文件关联');
    let settled = false;
    const closing = settleSettingsForClose().then(value => { settled = true; return value; });
    await tick(20);
    check(settled === false, '在途系统集成写必须被退出预检等待');
    gate.reject(new Error('synthetic denied'));
    check(await closing === false, '失败的系统集成写必须阻止退出静默放行');
    await applying;
    check(writes === 1, '一次用户操作只应写一次');
    check((fileAssoc as any).checked === false, '失败后控件应回到后端真实状态，保留重试入口');
    check(flashes.some(([message, error]) => error && message.includes('注册失败')), '失败应有可见提示');

    gate = deferred<void>();
    failNext = false;
    fileAssoc.checked = true;
    const retry = applyIntegration('SetFileAssociation', fileAssoc, '文件关联');
    const closing2 = settleSettingsForClose();
    gate.resolve(undefined);
    check(await closing2 === true, '重试成功应解除失败态并放行');
    await retry;
    check(writes === 2, '重试应再写恰好一次');
    check(state.fileAssoc === true, '后端应收到重试后的真实值');
    const before = writes;
    check(await settleSettingsForClose() === true, '成功后的空闲退出预检');
    check(writes === before, '重试成功后不得出现重复写');
}

export async function verifySingleFileLaunchAndDeveloperClose(check: Check) {
    const hostSlot = document.createElement('div');
    hostSlot.id = 'single-file-launch-control';
    const openMode = document.createElement('select');
    openMode.id = 'opt-open-mode';
    const developerMode = document.createElement('input');
    developerMode.type = 'checkbox';
    developerMode.id = 'opt-developer-mode';
    document.body.append(hostSlot, openMode, developerMode);
    const els = new Proxy<Record<string | symbol, any>>({}, {
        get(target, key) {
            if (!(key in target)) target[key] = {addEventListener() {}, checked: false, value: '', classList: {toggle() {}}};
            return target[key];
        },
    });
    els.openMode = openMode;
    els.developerMode = developerMode;

    let launchMode = 'full';
    let launchGate: ReturnType<typeof deferred<void>> | null = null;
    let launchFail = false;
    let launchWrites = 0;
    let devValue: boolean | null = null;
    let devGate: ReturnType<typeof deferred<void>> | null = null;
    let devFail = false;
    let devWrites = 0;
    const flashes: Array<[string, boolean]> = [];
    const backend: any = {
        GetSingleFileLaunchMode: async () => launchMode,
        SetSingleFileLaunchMode: async (mode: string) => {
            launchWrites++;
            if (launchGate) await launchGate.promise;
            if (launchFail) throw Error('launch denied');
            launchMode = mode;
        },
        SetDeveloperMode: async (value: boolean) => {
            devWrites++;
            if (devGate) await devGate.promise;
            if (devFail) throw Error('dev denied');
            devValue = value;
        },
    };
    const settings: any = {};
    bindSettingsControls({
        els,
        getSettings: () => settings,
        applySettings: () => {},
        renderMarkdownPreview: () => {},
        mdSyncScrollFromAce: () => {},
        updateStatus: () => {},
        showBanner: () => {},
        hideBanner: () => {},
        humanizeCounts: () => {},
        renderTabs: () => {},
        flash: (message: string, error?: boolean) => flashes.push([message, !!error]),
        syncDevConsoleVisibility: () => {},
        logFrontend: () => {},
        setDeveloperMode: () => {},
        backend,
        getExplorer: () => null,
        getFile: () => null,
        getCurrentMode: () => 'tree',
    } as any);
    await tick(10);
    const select = hostSlot.querySelector('select') as HTMLSelectElement | null;
    check(!!select, '真实单文件打开方式控件应已挂载');

    launchGate = deferred<void>();
    launchFail = true;
    select!.value = 'light';
    select!.dispatchEvent(new Event('change', {bubbles: true}));
    let launchSettled = false;
    const launchClosing = settleSettingsForClose().then(value => { launchSettled = true; return value; });
    await tick(20);
    check(launchSettled === false, '在途单文件打开方式写必须被等待');
    launchGate.reject(new Error('launch denied'));
    check(await launchClosing === false, '失败的单文件打开方式写必须阻止静默退出');
    await tick(0);
    check(launchWrites === 1, '单文件打开方式失败只写一次');
    check(select!.value === 'full', '失败后回到真实保存值并保留重试入口');
    check(flashes.some(([message, error]) => error && message.includes('未保存')), '单文件打开方式失败应可见');

    launchGate = deferred<void>();
    launchFail = false;
    select!.value = 'light';
    select!.dispatchEvent(new Event('change', {bubbles: true}));
    const launchRetry = settleSettingsForClose();
    launchGate.resolve(undefined);
    check(await launchRetry === true, '单文件打开方式重试成功后放行');
    await tick(0);
    check(launchMode === 'light' && launchWrites === 2, '重试写一次且推进保存值');

    devGate = deferred<void>();
    devFail = true;
    developerMode.checked = true;
    developerMode.dispatchEvent(new Event('change', {bubbles: true}));
    let devSettled = false;
    const devClosing = settleSettingsForClose().then(value => { devSettled = true; return value; });
    await tick(20);
    check(devSettled === false, '在途开发者模式写必须被等待');
    devGate.reject(new Error('dev denied'));
    check(await devClosing === false, '失败的开发者模式写必须阻止静默退出');
    await tick(0);
    check(devWrites === 1, '开发者模式失败只写一次');
    check(flashes.some(([message, error]) => error && message.includes('开发者模式失败')), '开发者模式失败应可见');

    devGate = deferred<void>();
    devFail = false;
    developerMode.checked = false;
    developerMode.dispatchEvent(new Event('change', {bubbles: true}));
    const devRetry = settleSettingsForClose();
    devGate.resolve(undefined);
    check(await devRetry === true, '开发者模式重试成功后放行');
    await tick(0);
    check(devValue === false && devWrites === 2, '开发者模式重试落盘真实值');
    const launchBefore = launchWrites, devBefore = devWrites;
    check(await settleSettingsForClose() === true, '空闲后退出预检立即通过');
    check(launchWrites === launchBefore && devWrites === devBefore, '空闲预检不得重复写');
}

export async function verifyEnvVarsClose(check: Check) {
    const sel = document.getElementById('envvar-encrypted') as HTMLSelectElement | null;
    check(!!sel, '环境变量存储方式真实控件应存在');
    let encrypted: any = false;
    let gate: ReturnType<typeof deferred<void>> | null = null;
    let failNext = false;
    let writes = 0;
    const flashes: Array<[string, boolean]> = [];
    const backend: any = {
        GetEnvVars: async () => ({encrypted, supported: true, vars: []}),
        SetEnvVars: async () => undefined,
        SetEnvVarEncrypted: async (next: boolean) => {
            writes++;
            if (gate) await gate.promise;
            if (failNext) throw Error('env denied');
            encrypted = next;
        },
    };
    createSettingsPaneEnvvars({
        backend,
        flash: (msg: string, error?: boolean) => flashes.push([msg, !!error]),
        openConfirmDialog: () => {},
    });
    check(await settleSettingsForClose() === true, '环境变量无编辑时预检立即通过');
    check(writes === 0, '无编辑时不得写环境变量');

    gate = deferred<void>();
    failNext = true;
    sel!.value = 'encrypted';
    sel!.dispatchEvent(new Event('change', {bubbles: true}));
    let settled = false;
    const closing = settleSettingsForClose().then(value => { settled = true; return value; });
    await tick(20);
    check(settled === false, '在途环境变量写必须被等待');
    gate.reject(new Error('env denied'));
    check(await closing === false, '失败的环境变量写必须阻止静默退出');
    await tick(10);
    check(writes === 1, '环境变量失败只写一次');
    check(flashes.some(([message, error]) => error && message.includes('切换存储方式失败')), '环境变量失败应可见');

    gate = deferred<void>();
    failNext = false;
    sel!.value = 'encrypted';
    sel!.dispatchEvent(new Event('change', {bubbles: true}));
    const retry = settleSettingsForClose();
    gate.resolve(undefined);
    check(await retry === true, '环境变量重试成功后放行');
    await tick(10);
    check(encrypted === true && writes === 2, '环境变量重试写入真实结果');
    check(await settleSettingsForClose() === true, '成功后的空闲预检');
    check(writes === 2, '成功后的空闲预检不得重复写');
}

export async function verifyRunTemplateClose(check: Check) {
    const select = document.getElementById('run-template-lang') as HTMLSelectElement | null;
    const input = document.getElementById('run-template-input') as HTMLInputElement | null;
    check(!!select && !!input, '运行模板真实控件应存在');
    const settings: any = {runConfigs: {}, runProfiles: [], runConfirmSeen: []};
    let writes = 0;
    let fail = false;
    const errors: string[] = [];
    const pane = createSettingsPaneRun({
        settings,
        backend: {},
        applySettings: () => { writes++; if (fail) throw Error('synthetic apply denied'); },
        flash: () => {},
        runController: {currentLang: () => '', selfTest: () => {} },
    });
    pane.renderRunPane();
    const lang = select!.options[0]?.value || select!.value;
    check(!!lang, '运行模板应至少有一种语言');
    select!.value = lang;
    select!.dispatchEvent(new Event('change', {bubbles: true}));

    input!.value = 'fixture --template $FILE';
    input!.dispatchEvent(new Event('input', {bubbles: true}));
    check(writes === 0, '防抖期间不应立刻写');
    check(await settleSettingsForClose() === true, '退出预检应立即冲刷模板防抖');
    check(writes === 1, '冲刷应恰好写一次');
    check(settings.runConfigs[lang] === 'fixture --template $FILE', '模板写入设置同一来源');
    check(input!.isConnected && input!.value === 'fixture --template $FILE', '冲刷后保留原页与输入');
    await tick(450);
    check(writes === 1, '冲刷后原定时器不得再写一次');

    fail = true;
    input!.value = 'fixture --retry $FILE';
    input!.dispatchEvent(new Event('input', {bubbles: true}));
    check(await settleSettingsForClose() === false, '模板保存失败必须阻止放行');
    check(writes === 2, '失败路径先尝试了一次');
    check(input!.isConnected && input!.value === 'fixture --retry $FILE', '失败后必须保留原页和修改');
    fail = false;
    check(await settleSettingsForClose() === true, '保留修改后重试应成功');
    check(writes === 3, '重试写一次');
    check(settings.runConfigs[lang] === 'fixture --retry $FILE', '重试后内存值是用户最后修改');
    await tick(450);
    check(writes === 3, '重试成功后不得重复写');
    check(errors.length === 0, '夹具无额外错误');
}


export async function verifyMemoVetoThawNoDuplicate(check: Check) {
    const fileAssoc = document.createElement('input');
    fileAssoc.type = 'checkbox';
    let state = {fileAssoc: false, contextMenu: false, executable: 'X:/probe.exe'};
    let writes = 0;
    let gate: ReturnType<typeof deferred<void>> = deferred<void>();
    const backend: any = {
        GetIntegrationStatus: async () => state,
        GetAgentSkillStatus: async () => ({home: '', targets: []}),
        SetFileAssociation: async (enabled: boolean) => {
            writes++;
            await gate.promise;
            state = {...state, fileAssoc: enabled};
        },
    };
    const {applyIntegration} = createSettingsIntegration({
        backend: () => backend,
        els: () => ({fileAssoc, contextMenu: null, agentSkill: null, exePath: null, skillDirs: null}),
        flash: () => {},
    });
    // 一次真正的异步设置写成功落盘；之后审查只结算本窗，不应重放或重复写。
    fileAssoc.checked = true;
    const apply = applyIntegration('SetFileAssociation', fileAssoc, '文件关联');
    gate.resolve(undefined);
    await apply;
    await tick(0);
    check(writes === 1 && state.fileAssoc === true, '合成写入成功落盘一次');

    const events = new Map<string, (payload: unknown) => unknown>();
    const freezes: boolean[] = [];
    const votes: Array<[string, string]> = [];
    const notices: string[] = [];
    const resumed: string[] = [];
    installSettingsSaveReview({
        events: {onWindow: (name: string, fn: (payload: unknown) => unknown) => { events.set(name, fn); return () => events.delete(name); }} as any,
        freeze: value => freezes.push(value),
        settle: () => settleSettingsForClose(),
        vote: async (id: string, status: 'saved' | 'failed') => { votes.push([id, status]); return true; },
        notify: text => notices.push(text),
        resumeGeneration: gen => resumed.push(gen),
    });
    await events.get('settings-save-review')!('31');
    check(votes.length === 1 && votes[0][0] === '31' && votes[0][1] === 'saved', '已保存票应报告 saved');
    check(writes === 1, '已成功写入的设置不得在审查中重复写');
    check(freezes.at(-1) === true, '审查等待期间设置窗冻结');
    events.get('settings-save-abort')!({id: '31', generation: '9', reason: 'canceled'});
    check(freezes.at(-1) === false, '便签否决（canceled）后必须解冻设置窗');
    check(notices.length === 0, '设置已保存、仅便签否决不得报设置失败');
    check(writes === 1, '便签否决解冻不得触发设置重复写');
    // 解冻后可继续改并再次退出：新一轮只结算一次，不重复写旧值。
    await events.get('settings-save-review')!('32');
    check(votes.at(-1)![1] === 'saved' && writes === 1, '下一轮审查不重放已保存设置');
    events.get('settings-save-abort')!({id: '32', generation: '9', reason: 'canceled'});
    check(freezes.at(-1) === false && notices.length === 0, '下一轮取消同样静默解冻');
}

// SetOpenMode / SetCloseAction：真实 <select> 控件 + settings-bindings 写回 + 可追踪后端写。
// 复现 settings-ui 的接线：控件 change → settings 字段 → applySettings → writer.sync。
export async function verifyOpenModeAndCloseActionClose(check: Check) {
    const openMode = document.getElementById('opt-open-mode') as HTMLSelectElement;
    const closeAction = document.getElementById('opt-close-action') as HTMLSelectElement;
    check(!!openMode && !!closeAction, '打开方式与关闭行为真实控件应存在');
    const els = new Proxy<Record<string | symbol, any>>({}, {
        get(target, key) {
            if (!(key in target)) target[key] = {addEventListener() {}, checked: false, value: '', classList: {toggle() {}}};
            return target[key];
        },
    });
    els.openMode = openMode;
    els.closeAction = closeAction;
    const settings: any = {openMode: 'tab', closeAction: 'exit'};
    const flashes: Array<[string, boolean]> = [];
    let persistedOpen = 'tab';
    let persistedClose = 'exit';
    let openGate: ReturnType<typeof deferred<void>> | null = null;
    let closeGate: ReturnType<typeof deferred<void>> | null = null;
    let openFail = false;
    let closeFail = false;
    let openWrites = 0;
    let closeWrites = 0;
    const backend: any = {
        SetOpenMode: async (mode: string) => {
            openWrites++;
            if (openGate) await openGate.promise;
            if (openFail) throw Error('open denied');
            persistedOpen = mode;
        },
        SetCloseAction: async (action: string) => {
            closeWrites++;
            if (closeGate) await closeGate.promise;
            if (closeFail) throw Error('close denied');
            persistedClose = action;
        },
    };
    const openModeWriter = createTrackedBackendWrite<string>({
        name: 'settings-open-mode',
        label: '打开方式设置',
        normalize: (value: string) => value,
        write: (value: string) => backend.SetOpenMode(value),
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
    });
    const closeActionWriter = createTrackedBackendWrite<'exit' | 'ask' | 'tray'>({
        name: 'settings-close-action',
        label: '关闭行为设置',
        normalize: (value: 'exit' | 'ask' | 'tray') => value,
        write: (value: 'exit' | 'ask' | 'tray') => backend.SetCloseAction(value),
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
    });
    // 与 settings-ui.applySettings 相同的同步出口：先写内存对象，再 sync 可追踪写。
    const applySettings = () => {
        openModeWriter.sync(settings.openMode);
        const raw = settings.closeAction;
        settings.closeAction = raw === 'tray' || raw === 'ask' ? raw : 'exit';
        closeActionWriter.sync(settings.closeAction);
    };
    bindSettingsControls({
        els,
        getSettings: () => settings,
        applySettings,
        renderMarkdownPreview: () => {},
        mdSyncScrollFromAce: () => {},
        updateStatus: () => {},
        showBanner: () => {},
        hideBanner: () => {},
        humanizeCounts: () => {},
        renderTabs: () => {},
        flash: (message: string, error?: boolean) => flashes.push([message, !!error]),
        syncDevConsoleVisibility: () => {},
        logFrontend: () => {},
        setDeveloperMode: () => {},
        backend,
        getExplorer: () => null,
        getFile: () => null,
        getCurrentMode: () => 'tree',
    } as any);
    // 启动首轮 applySettings：只建立基线，不写后端（与真实设置窗同语义）。
    applySettings();
    check(await settleSettingsForClose() === true, '空闲预检应立即通过');
    check(openWrites === 0 && closeWrites === 0, '空闲预检不得写后端');

    // 慢写：在途等待，成功后放行且只写一次
    openGate = deferred<void>();
    openMode.value = 'window';
    openMode.dispatchEvent(new Event('change', {bubbles: true}));
    let settled = false;
    const closing = settleSettingsForClose().then(value => { settled = true; return value; });
    await tick(20);
    check(settled === false, '在途打开方式写必须被退出预检等待');
    openGate.resolve(undefined);
    check(await closing === true, '打开方式写成功后放行');
    check(persistedOpen === 'window' && openWrites === 1, '打开方式写入真实值一次');
    check(openMode.value === 'window', '草稿保留在控件上');

    // 拒写：预检 false、可见错误、保留草稿；重试成功清失败态
    openFail = true;
    openMode.value = 'tab';
    openMode.dispatchEvent(new Event('change', {bubbles: true}));
    check(await settleSettingsForClose() === false, '拒写必须阻止退出静默放行');
    check(persistedOpen === 'window', '未持久化不得假装成功');
    check(flashes.some(([message, error]) => error && message.includes('打开方式设置未保存')), '拒写应有可见提示');
    openFail = false;
    const openRetryGate = deferred<void>();
    openGate = openRetryGate;
    const openRetry = settleSettingsForClose();
    openRetryGate.resolve(undefined);
    check(await openRetry === true, '打开方式重试成功后放行');
    check(persistedOpen === 'tab' && openWrites === 4, '重试写入真实值（成功 1 + 拒写 1 + 预检重试 1 + 本次重试 1）');

    // 连续改值 + 旧请求迟到失败：最终只落最后一次期望值
    const staleGate = deferred<void>();
    void staleGate.promise.catch(() => {}); // 旧请求的拒绝由写者吞掉；夹具不应留下未处理拒绝
    closeGate = staleGate;
    closeAction.value = 'tray';
    closeAction.dispatchEvent(new Event('change', {bubbles: true}));
    closeAction.value = 'ask';
    closeAction.dispatchEvent(new Event('change', {bubbles: true}));
    closeGate = null; // 新请求不再挂在旧闸门上
    staleGate.reject(new Error('close stale denied'));
    check(await settleSettingsForClose() === true, '旧请求失败后应追到最后期望值并成功');
    check(persistedClose === 'ask', '关闭行为应落最后一次期望值');
    check(closeWrites === 2, 'tray 一次 + ask 一次，不重复发旧值');
    check(!flashes.some(([message, error]) => error && message.includes('close stale denied')), '旧请求迟到失败不得报给用户');

    const beforeOpen = openWrites;
    const beforeClose = closeWrites;
    check(await settleSettingsForClose() === true, '全部成功后的空闲预检');
    check(openWrites === beforeOpen && closeWrites === beforeClose, '空闲预检不得重复写');
}
