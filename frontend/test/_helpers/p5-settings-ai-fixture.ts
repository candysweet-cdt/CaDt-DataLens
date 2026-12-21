// p5-ai-settings-fixture.ts：P5 Batch 3 独立设置 AI 偏好页真 DOM 夹具。
// 只用合成配置与内存后端；不连 Wails、不读写真实用户配置/密钥、不启动会话运行时。
import {installModalStack} from '../../src/core/ui/public.ts';
import {createStandaloneAIPreferencesHost} from '../../src/settings/runtime/ai-settings-standalone.ts';

type Check = (value: unknown, label: string) => void;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return {promise, resolve, reject};
}

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

function makeBackend(initialText: string) {
    let diskText = initialText;
    let writes = 0;
    let failNext = false;
    let gate: ReturnType<typeof deferred<void>> | null = null;
    const calls: Array<{base: string; data: string}> = [];
    const backend = {
        AIConfigRead: async () => diskText,
        AIConfigWrite: async (data: string) => { diskText = String(data || ''); writes++; },
        AIConfigWriteIfUnchanged: async (base: string, data: string) => {
            writes++;
            calls.push({base: String(base || ''), data: String(data || '')});
            if (gate) await gate.promise;
            if (failNext) throw Error('synthetic AI config write denied');
            if (diskText !== String(base == null ? '' : base)) return {written: false, current: diskText};
            diskText = String(data || '');
            return {written: true, current: ''};
        },
        AIConfigBackupSealed: async () => 'synthetic-sealed-backup',
    };
    return {
        backend,
        disk: () => diskText,
        writes: () => writes,
        calls,
        fail(value: boolean) { failNext = value; },
        setGate(next: ReturnType<typeof deferred<void>> | null) { gate = next; },
    };
}

function fillFixture() {
    document.body.innerHTML = ''
        + '<div id="settings-toast" class="hidden"></div>'
        + '<div class="settings-pane" data-pane="preferences">'
        + '<div class="set-card ai-pref-view">'
        + '<div class="ai-pref-toolbar">'
        + '<input id="ai-opt-pref-filter" type="text">'
        + '<span id="ai-opt-pref-count">0 条</span>'
        + '<button id="ai-opt-pref-add" type="button">添加偏好…</button>'
        + '</div>'
        + '<div id="ai-opt-prefs" class="ai-pref-list"></div>'
        + '</div></div>';
}

function clickAddAndSubmit(text: string) {
    const add = document.getElementById('ai-opt-pref-add') as HTMLButtonElement;
    add.click();
    const field = document.getElementById('ai-pref-name-dialog-input') as HTMLTextAreaElement | null;
    if (!field) throw Error('preference dialog input missing');
    field.value = text;
    const ok = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === '添加') as HTMLButtonElement | undefined;
    if (!ok) throw Error('preference dialog confirm button missing');
    ok.click();
}

export async function verifyAIPreferencesReadModifySaveReopen(check: Check) {
    installModalStack(window);
    fillFixture();
    const flashes: Array<[string, boolean]> = [];
    const seed = JSON.stringify({
        profiles: [{id: 'acct', name: '合成账号', apiKey: 'sk-synthetic-secret-0001', models: [], extraHeaders: {Authorization: 'Bearer synthetic'}}],
        preferences: [{id: 'seed-1', text: '回答用中文', source: 'user', createdAt: 1, updatedAt: 1}],
        unrelated: {keep: true},
    });
    const made = makeBackend(seed);
    const host1 = createStandaloneAIPreferencesHost({
        backend: made.backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        now: () => 1000,
        id: (() => { let n = 0; return (prefix: string) => prefix + (++n); })(),
    });
    await host1.open();
    await tick(5);
    const initialRows = [...document.querySelectorAll('#ai-opt-prefs .ai-pref-text')].map(el => el.textContent);
    check(initialRows.length === 1 && initialRows[0] === '回答用中文', '首次读取应显示磁盘里已有的偏好');
    check((document.getElementById('ai-opt-pref-count')?.textContent || '').includes('1'), '偏好计数应反映真实条目');
    const viewKeys = Object.keys(host1.store().getPageConfig());
    check(viewKeys.includes('preferences') && !viewKeys.includes('profiles') && !viewKeys.includes('apiKey'), '页面视图只暴露白名单字段（含 preferences、不含 profiles/apiKey）');
    check(!JSON.stringify(flashes).includes('sk-synthetic-secret'), '可见提示不得出现合成密钥');

    clickAddAndSubmit('合成偏好：回答先给结论');
    await tick(30);
    check(made.writes() === 1, '真正添加应经一次 CAS 写盘');
    const afterAdd = JSON.parse(made.disk());
    check(Array.isArray(afterAdd.preferences) && afterAdd.preferences.length === 2, '落盘配置应包含新增偏好');
    check(afterAdd.preferences[1].text === '合成偏好：回答先给结论', '落盘内容应是用户输入文本');
    check(afterAdd.profiles?.[0]?.apiKey === 'sk-synthetic-secret-0001', '写回应保留原有其他字段（不丢配置）');
    check(afterAdd.unrelated?.keep === true, '未知字段应原样保留');
    const mirrorOk = !JSON.stringify(flashes).includes('sk-synthetic-secret');
    check(mirrorOk, '提示不得泄露密钥');
    check((document.querySelectorAll('#ai-opt-prefs .ai-pref-text').length) === 2, '新增后页面行应刷新');

    host1.dispose();
    // 重开：同一磁盘内容、新宿主实例 → 读回已保存偏好（读改存重开闭环）。
    fillFixture();
    const host2 = createStandaloneAIPreferencesHost({
        backend: made.backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
    });
    await host2.open();
    await tick(5);
    const reopenRows = [...document.querySelectorAll('#ai-opt-prefs .ai-pref-text')].map(el => el.textContent);
    check(reopenRows.includes('合成偏好：回答先给结论'), '重开宿主应读回已保存的偏好');
    check(host2.store().isLoaded() && !host2.store().failed(), '重开后读取成功且无失败态');
    check(made.writes() === 1, '读取/重开不得触发写盘');
    host2.dispose();
}

export async function verifyAIPreferencesFailureRetryAndOrder(check: Check) {
    installModalStack(window);
    fillFixture();
    const flashes: Array<[string, boolean]> = [];
    const made = makeBackend(JSON.stringify({preferences: [], flags: {keep: 1}}));
    made.fail(true);
    const host = createStandaloneAIPreferencesHost({
        backend: made.backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
    });
    await host.open();
    await tick(5);
    check(host.store().isLoaded(), '读取成功后才能进入保存路径');

    clickAddAndSubmit('失败后仍保留的偏好');
    await tick(30);
    const banner = document.getElementById('ai-pref-save-status') as HTMLElement | null;
    check(!!banner && banner.hidden === false && banner.dataset.state === 'save-failed', '保存失败应显示明确可见的重试横幅');
    check((banner?.textContent || '').includes('重试保存'), '失败横幅应提供不改值也能重试的入口');
    check(host.store().failed(), '保存失败状态应可查询');
    check(JSON.parse(made.disk()).preferences.length === 0, '失败时不得假装已落盘');
    check([...document.querySelectorAll('#ai-opt-prefs .ai-pref-text')].some(el => el.textContent === '失败后仍保留的偏好'),
        '失败后保留用户修改在界面内存中，不丢稿');
    check(flashes.some(([message, error]) => error && message.includes('AI 配置保存失败')), '失败应有可见提示');
    check(!JSON.stringify(flashes).includes('sk-'), '提示不得包含密钥样式内容');

    const writesAtFail = made.writes();
    // 用户不改任何值，直接点重试按钮。
    made.fail(false);
    const retry = document.getElementById('ai-pref-retry') as HTMLButtonElement | null;
    check(!!retry && !retry.disabled, '失败后重试按钮应可用');
    retry!.click();
    await tick(30);
    check(made.writes() === writesAtFail + 1, '不改值时重试应恰好再写一次');
    check(JSON.parse(made.disk()).preferences[0].text === '失败后仍保留的偏好', '重试成功应落盘用户最后修改');
    check(!host.store().failed(), '重试成功后失败态应清除');
    check(!!banner && banner.hidden === true, '重试成功后横幅应隐藏');
    const writesAfterRetry = made.writes();
    await host.store().retry();
    check(made.writes() === writesAfterRetry, '成功后的空闲重试不应重复写盘');
    host.dispose();
}

export async function verifyAIPreferencesLoadFailureAndSecretRedaction(check: Check) {
    installModalStack(window);
    fillFixture();
    const flashes: Array<[string, boolean]> = [];
    const made = makeBackend('{not-json');
    const host = createStandaloneAIPreferencesHost({
        backend: made.backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
    });
    await host.open();
    await tick(10);
    check(!host.store().isLoaded() && host.store().loadError() !== '', '损坏配置读取失败应显式报告，不伪装空配置');
    const banner = document.getElementById('ai-pref-save-status') as HTMLElement | null;
    check(!!banner && banner.dataset.state === 'load-failed' && !banner.hidden, '读取失败应显示可重试提示');
    const saveResult = await host.store().save();
    check(saveResult === false, '未加载成功时保存必须失败且不写盘');
    check(made.writes() === 0, '读取失败时不得覆盖/写入配置');

    // 修复读取源后点重试读取：加载成功、横幅消失。
    made.backend.AIConfigRead = async () => JSON.stringify({
        profiles: [{id: 'acct', apiKey: 'sk-synthetic-secret-0002'}],
        preferences: [{id: 'p1', text: '种子偏好', source: 'user', createdAt: 1, updatedAt: 1}],
    });
    await host.store().retry();
    await tick(10);
    check(host.store().isLoaded() && host.store().loadError() === '', '修复后重试读取应成功');
    check(!!banner && banner.hidden === true, '读取恢复后横幅应隐藏');
    check([...document.querySelectorAll('#ai-opt-prefs .ai-pref-text')].some(el => el.textContent === '种子偏好'),
        '重试读取成功后应渲染真实偏好');
    const mirrorKey = Object.keys(localStorage).find(key => key.includes('datalens-ai-config'));
    if (mirrorKey) {
        const mirror = localStorage.getItem(mirrorKey) || '';
        check(!mirror.includes('sk-synthetic-secret-0002'), '镜像不得出现合成密钥明文');
    }
    check(!JSON.stringify(flashes).includes('sk-synthetic-secret-0002'), '提示不得出现合成密钥明文');
    host.dispose();
}

export async function verifyAttemptGuardLateSuccess(check: Check) {
    // 迟到成功不能清掉新失败：attempt 1 成功在 attempt 2 失败之后才回来。
    const {createAttemptGuard} = await import('../../src/core/ai-settings/attempt-guard.ts');
    const guard = createAttemptGuard();
    const first = guard.begin();
    const second = guard.begin();
    guard.settleFailure(second);
    check(guard.failed() === true, '新尝试失败应置失败态');
    guard.settleSuccess(first);
    check(guard.failed() === true, '旧尝试迟到的成功不得清掉新失败');
    const third = guard.begin();
    guard.settleSuccess(third);
    check(guard.failed() === false, '更新的成功尝试才可清除失败态');
    check(guard.pending() === 0, '全部结算后在途数为 0');
}
