// ai-account-platform-fixture.ts：独立设置窗账号编辑「模型平台」下拉的真 DOM 夹具。
// 只用内存配置与合成后端，不连 Wails、不读写真实用户配置 / 密钥。
import {installModalStack} from '../../../src/core/ui/public.ts';
import {createAIPageConfigStore} from '../../../src/core/ai-settings/page-config-store.ts';
import {createAIAccountEditor} from '../../../src/settings/runtime/ai-account-editor.ts';

type Check = (value: unknown, label: string) => void;

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

function memoryStore() {
    let mirror = '';
    return {
        readKey: () => null as string | null,
        readMirror: () => mirror,
        writeMirror: (text: string) => { mirror = String(text); },
        redactMirror: (text: string) => String(text).replace(/"apiKey":"[^"]*"/g, '"apiKey":""'),
    };
}

export async function verifyStandalonePlatformField(check: Check) {
    installModalStack(window);
    let disk = JSON.stringify({
        profiles: [
            {id: 'acct1', name: '旧账号', provider: 'openai', baseURL: 'https://x.test/v1', apiKey: '',
                models: [{id: 'm1', model: 'model-a'}], lastModelId: 'm1'},
            {id: 'acct2', name: '旧平台账号', provider: 'openai', baseURL: '', apiKey: '', catalogPlatform: 'legacy-platform',
                models: [{id: 'm2', model: 'model-b'}], lastModelId: 'm2'},
        ],
        profileGroups: [],
    });
    const backend = {
        AIConfigRead: async () => disk,
        AIConfigWrite: async () => { throw new Error('should use CAS'); },
        AIConfigWriteIfUnchanged: async (base: string, data: string) => {
            if (disk !== String(base == null ? '' : base)) return {written: false, current: disk};
            disk = String(data || '');
            return {written: true, current: ''};
        },
        AIConfigBackupSealed: async () => 'bak',
    };
    const store = createAIPageConfigStore({
        backend,
        store: memoryStore(),
        flash: () => {},
        id: (() => { let n = 0; return (prefix: string) => prefix + String(++n); })(),
    });
    check(await store.load(), '配置读取成功');
    const editor = createAIAccountEditor({
        store,
        flash: () => {},
        catalogPlatforms: () => ['alpha', 'beta'],
    });
    const openAccountTab = () => {
        const btn = document.querySelector('#ai-model-view-seg-host [data-value="account"]') as HTMLElement | null;
        btn?.click();
    };

    // 1) 旧账号无平台值：字段可见、默认通用、选项只列当前表键 + 通用
    await editor.open('acct1');
    openAccountTab();
    const field = document.getElementById('ai-opt-catalog-platform-field');
    const select = document.getElementById('ai-opt-catalog-platform') as HTMLSelectElement | null;
    check(!!field && !field.hidden && !field.classList.contains('hidden'), '账号标签页显示模型平台字段');
    check(!!select, '平台下拉已创建');
    const values = [...select!.options].map(o => o.value);
    check(JSON.stringify(values) === JSON.stringify(['', 'alpha', 'beta']),
        '只列当前表提供的键 + 通用，实际 ' + values.join(','));
    check(select!.value === '', '旧账号无值默认「通用」，实际 ' + select!.value);

    const ws = document.getElementById('ai-opt-prefer-websocket') as HTMLInputElement;
    check(ws && !ws.disabled && !ws.checked && ws.closest('.set-switch'), '普通 HTTPS Chat 可以手动开启，默认关闭');
    const baseURL = document.getElementById('ai-opt-baseurl') as HTMLInputElement;
    baseURL.value = 'https://opencode.ai/zen/go/v1';
    baseURL.dispatchEvent(new Event('input', {bubbles: true}));
    check(!ws.disabled && !ws.checked, 'OpenCode Go 标准地址可用且默认关闭');
    ws.click();
    const fullUrl = document.getElementById('ai-opt-fullurl') as HTMLInputElement;
    fullUrl.click();
    check(ws.disabled && !ws.checked, '完整 URL 状态不允许 Chat 账号开启');
    fullUrl.click();
    check(!ws.disabled && !ws.checked, '改回标准地址不自动开启');
    ws.click();

    // 2) 选平台保存：落盘 + 重读回视图
    select!.value = 'beta';
    select!.dispatchEvent(new Event('change', {bubbles: true}));
    document.getElementById('ai-model-editor-save')!.click();
    await tick(40);
    const saved = JSON.parse(disk).profiles.find((p: any) => p.id === 'acct1');
    check(saved && saved.catalogPlatform === 'beta',
        '平台键随保存落盘，实际 ' + JSON.stringify(saved && saved.catalogPlatform));
    check(store.accountForEdit('acct1')?.catalogPlatform === 'beta', '重读视图拿到新平台键');

    check(saved.preferWebSocket === true && store.accountForEdit('acct1')?.preferWebSocket === true, 'WebSocket 优先保存后重读');
    await editor.open('acct1');
    openAccountTab();
    check(ws.checked && !ws.disabled, '重开回填 WebSocket 优先');
    baseURL.value = 'https://opencode.ai/inference/go/openai/v1';
    baseURL.dispatchEvent(new Event('input', {bubbles: true}));
    check(!ws.checked && !ws.disabled, '切换合规地址需重新开启');
    document.getElementById('ai-model-editor-save')!.click();
    await tick(40);
    check(store.accountForEdit('acct1')?.preferWebSocket === false, '改目标后的关闭状态落盘');

    // 3) 旧值不在表内：保留原值并提示
    await editor.open('acct2');
    openAccountTab();
    const legacySelect = document.getElementById('ai-opt-catalog-platform') as HTMLSelectElement;
    const legacyValues = [...legacySelect.options].map(o => o.value);
    check(JSON.stringify(legacyValues) === JSON.stringify(['', 'alpha', 'beta', 'legacy-platform']),
        '旧值作为选项保留，实际 ' + legacyValues.join(','));
    check(legacySelect.value === 'legacy-platform', '旧值保持选中，实际 ' + legacySelect.value);
    const legacyOption = [...legacySelect.options].find(o => o.value === 'legacy-platform');
    check(!!legacyOption && (legacyOption.textContent || '').includes('当前表未收录'), '旧值选项标「当前表未收录」');
    const hint = document.getElementById('ai-opt-catalog-platform-hint');
    check(!!hint && hint.textContent === '当前值不在配置表内，已保留原值',
        '旧值保留提示可见，实际 ' + (hint && hint.textContent));
    check(JSON.parse(disk).profiles.find((p: any) => p.id === 'acct2').catalogPlatform === 'legacy-platform',
        '旧值只展示不改写持久值');
    document.getElementById('ai-model-editor-cancel')!.click();
    await tick(10);

    // 4) 新建账号：平台默认通用
    await editor.open(null);
    const newSelect = document.getElementById('ai-opt-catalog-platform') as HTMLSelectElement;
    check(!!newSelect && newSelect.value === '', '新建账号平台默认通用');
    const newValues = [...newSelect.options].map(o => o.value);
    check(JSON.stringify(newValues) === JSON.stringify(['', 'alpha', 'beta']), '新建账号同样只列当前表键 + 通用');
    document.getElementById('ai-model-editor-cancel')!.click();
    await tick(10);
}

// 账号「系统提示词注入」文本框：打开回填、输入随保存落盘、清空保存即清掉。
export async function verifyStandaloneSystemInjectField(check: Check) {
    installModalStack(window);
    let disk = JSON.stringify({
        profiles: [
            {id: 'acct1', name: '旧账号', provider: 'openai', baseURL: 'https://x.test/v1', apiKey: '',
                models: [{id: 'm1', model: 'model-a'}], lastModelId: 'm1', systemPromptInject: '原有注入'},
        ],
        profileGroups: [],
    });
    const backend = {
        AIConfigRead: async () => disk,
        AIConfigWrite: async () => { throw new Error('should use CAS'); },
        AIConfigWriteIfUnchanged: async (base: string, data: string) => {
            if (disk !== String(base == null ? '' : base)) return {written: false, current: disk};
            disk = String(data || '');
            return {written: true, current: ''};
        },
        AIConfigBackupSealed: async () => 'bak',
    };
    const store = createAIPageConfigStore({
        backend,
        store: memoryStore(),
        flash: () => {},
        id: (() => { let n = 0; return (prefix: string) => prefix + String(++n); })(),
    });
    check(await store.load(), '配置读取成功');
    const editor = createAIAccountEditor({store, flash: () => {}, catalogPlatforms: () => ['alpha']});
    const openAccountTab = () => {
        const btn = document.querySelector('#ai-model-view-seg-host [data-value="account"]') as HTMLElement | null;
        btn?.click();
    };
    const INJECT = "You are Claude Code, Anthropic's official CLI for Claude.";

    await editor.open('acct1');
    openAccountTab();
    const field = document.getElementById('ai-opt-sysinject') as HTMLTextAreaElement | null;
    check(!!field, '系统提示词注入输入框存在');
    check(field!.value === '原有注入', '打开账号回填已保存的注入文本，实际 ' + field!.value);
    field!.value = INJECT;
    field!.dispatchEvent(new Event('input', {bubbles: true}));
    document.getElementById('ai-model-editor-save')!.click();
    await tick(40);
    const saved = JSON.parse(disk).profiles.find((p: any) => p.id === 'acct1');
    check(saved && saved.systemPromptInject === INJECT, '注入文本随保存落盘，实际 ' + JSON.stringify(saved && saved.systemPromptInject));

    await editor.open('acct1');
    openAccountTab();
    const field2 = document.getElementById('ai-opt-sysinject') as HTMLTextAreaElement;
    check(field2.value === INJECT, '重新打开回填刚保存的值，实际 ' + field2.value);
    field2.value = '';
    field2.dispatchEvent(new Event('input', {bubbles: true}));
    document.getElementById('ai-model-editor-save')!.click();
    await tick(40);
    check(JSON.parse(disk).profiles.find((p: any) => p.id === 'acct1').systemPromptInject === '', '清空保存后注入被清掉');
}
