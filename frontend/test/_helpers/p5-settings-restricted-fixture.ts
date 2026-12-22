// p5-settings-restricted-fixture.ts: real-DOM fixture for restricted rules/memory reads.
import {installModalStack} from '../../src/core/ui/public.ts';
import {createStandaloneAIPagesHost} from '../../src/settings/runtime/ai-settings-pages.ts';

type Check = (value: unknown, label: string) => void;

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(res => { resolve = res; });
    return {promise, resolve};
}

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));
const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

function checkbox(id: string): string { return '<input type="checkbox" id="' + id + '">'; }
function select(id: string, options: string[]): string {
    return '<select id="' + id + '" class="opt-select">' + options.map(v => '<option value="' + v + '">' + v + '</option>').join('') + '</select>';
}
function button(id: string): string { return '<button type="button" id="' + id + '">x</button>'; }

function fillFixture() {
    document.body.innerHTML = ''
        + '<div id="settings-toast" class="hidden"></div>'
        + '<div class="settings-pane" data-pane="persona">'
        + '<input id="ai-persona-user-label"> <div id="ai-persona-name-hint"></div> <input id="ai-persona-name">'
        + select('ai-persona-style', ['default', 'tangerine', 'professional', 'friendly'])
        + '<span id="ai-persona-instructions-count"></span> <textarea id="ai-persona-instructions"></textarea>'
        + '<span id="ai-persona-text-count"></span> ' + button('ai-persona-text-load') + ' ' + button('ai-persona-text-clear')
        + '<textarea id="ai-persona-text"></textarea>'
        + '<div id="ai-persona-memory-mode"></div> ' + button('ai-persona-memory-open') + ' <pre id="ai-persona-memory-preview"></pre>'
        + ' ' + button('ai-persona-reset')
        + '</div>'
        + '<div class="settings-pane" data-pane="permissions">'
        + checkbox('ai-opt-auto-classifier') + select('ai-opt-classifier-model', [''])
        + select('ai-opt-default-scope', ['read', 'edit', 'auto', 'full']) + checkbox('ai-opt-default-desktop')
        + '<div id="ai-opt-perm-table"></div>'
        + select('ai-opt-perm-add-kind', ['command']) + select('ai-opt-perm-add-behavior', ['deny'])
        + '<input id="ai-opt-perm-add-pattern">' + button('ai-opt-perm-add-btn')
        + '<textarea id="ai-opt-perm-allow"></textarea><textarea id="ai-opt-perm-ask"></textarea><textarea id="ai-opt-perm-deny"></textarea>'
        + '<div id="ai-opt-perm-path"></div>' + button('ai-opt-perm-save') + button('ai-opt-perm-reload')
        + '<div id="ai-opt-sandbox-state"></div>' + button('ai-opt-sandbox-scan') + button('ai-opt-sandbox-revoke')
        + '<div id="ai-opt-approved"></div>' + button('ai-opt-approved-clear')
        + '<div id="turn-review-capture-slot"></div><div id="turn-review-history-slot"></div>'
        + '<div id="turn-review-max-slot"></div><div id="turn-review-days-slot"></div><div id="turn-review-clear-slot"></div>'
        + checkbox('ai-opt-worklog') + checkbox('ai-opt-app-control')
        + '<div id="ai-opt-perm-session"></div><fieldset disabled><button type="button" id="ai-opt-perm-session-clear">清除本会话授权</button></fieldset>'
        + '<div id="ai-opt-perm-log"></div>'
        + button('ai-opt-local-refresh') + select('ai-opt-local-linear', ['builtin', 'off'])
        + select('ai-opt-local-semantic', ['']) + select('ai-opt-local-strictness', ['loose', 'standard', 'strict'])
        + checkbox('ai-opt-local-personalize') + '<span id="ai-opt-local-status"></span>' + button('ai-opt-local-market')
        + '<input id="ai-opt-local-test"> <div id="ai-opt-local-test-result"></div>'
        + button('ai-opt-local-reset') + button('ai-opt-local-clear') + button('ai-opt-local-export')
        + '</div>';
}

export async function verifyAIPagesRestrictedReads(check: Check) {
    installModalStack(window);
    fillFixture();
    const flashes: Array<[string, boolean]> = [];
    let generation: string | undefined = '3';
    const calls: Array<[string, string]> = [];
    let rulesMode: 'ok' | 'missing' | 'error' = 'ok';
    let memoryMode: 'ok' | 'error' = 'ok';
    let readError = false;
    let readGate: ReturnType<typeof deferred<void>> | null = null;
    let ownerResult = false;
    const ownerCalls: string[] = [];
    const backend: any = {
        AIConfigRead: async () => '{}',
        AIConfigWriteIfUnchanged: async () => ({written: true, current: ''}),
        AIProjectRulesRead: async (gen: string) => {
            calls.push(['rules', gen]);
            if (rulesMode === 'error') throw Error('synthetic rules read denied');
            if (rulesMode === 'missing') return {exists: false, text: '', size: 0, displayPath: '.cadt/permissions.json'};
            const text = '{"version":1,"rules":[{"tool":"run_command","action":"ask"}]}';
            return {exists: true, text, size: text.length, displayPath: '.cadt/permissions.json'};
        },
        AIMemoryList: async (gen: string) => {
            calls.push(['memory-list', gen]);
            if (memoryMode === 'error') throw Error('synthetic memory list denied');
            return {
                scope: 'workspace',
                entries: [
                    {id: 'opaque-1', name: 'MEMORY.md', size: 12, modified: 1700000000000, tooLarge: false},
                    {id: 'opaque-big', name: 'big.md', size: 999999, modified: 1700000000000, tooLarge: true},
                ],
            };
        },
        AIMemoryRead: async (gen: string, id: string) => {
            calls.push(['memory-read', gen]);
            if (readGate) await readGate.promise;
            if (readError) throw Error('synthetic memory read denied');
            if (id !== 'opaque-1') throw Error('unknown entry');
            return {id, name: 'MEMORY.md', text: '# synthetic memory', size: 17, modified: 1700000000000};
        },
    };
    const host = createStandaloneAIPagesHost({
        backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        getSettings: () => ({}),
        applySettings: () => {},
        getGeneration: () => generation,
        openOwnerDestination: async (destination: string) => {
            ownerCalls.push(destination);
            return ownerResult;
        },
    });

    await host.open('persona');
    await tick(20);
    check(el('ai-persona-memory-mode').textContent === '工作区 .cadt/memory', 'memory scope label');
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('#ai-persona-memory-list button')];
    check(buttons.length === 2, 'two memory entries');
    check(buttons.some(b => b.dataset.memoryEntryName === 'MEMORY.md' && !b.disabled), 'normal entry enabled');
    const big = buttons.find(b => b.dataset.memoryEntryName === 'big.md');
    check(!!big && big.disabled, 'oversized entry disabled');
    check(calls.some(([kind, gen]) => kind === 'memory-list' && gen === '3'), 'list uses route generation');

    buttons.find(b => b.dataset.memoryEntryName === 'MEMORY.md')!.click();
    await tick(20);
    check(el('ai-persona-memory-preview').textContent === '# synthetic memory', 'preview content rendered');
    check(calls.some(([kind, gen]) => kind === 'memory-read' && gen === '3'), 'read uses route generation');

    // Stale read result after generation switch must not overwrite the new page.
    readGate = deferred<void>();
    buttons.find(b => b.dataset.memoryEntryName === 'MEMORY.md')!.click();
    generation = '4';
    memoryMode = 'error';
    await host.open('persona');
    await tick(20);
    check(el('ai-persona-memory-mode').textContent === '记忆目录读取失败', 'list error visible');
    memoryMode = 'ok';
    readGate.resolve();
    readGate = null;
    await tick(20);
    check(el('ai-persona-memory-preview').textContent.includes('读取记忆目录失败'), 'stale read ignored after reload');

    // Read failure is visible.
    generation = '4';
    await host.open('persona');
    await tick(20);
    readError = true;
    [...document.querySelectorAll<HTMLButtonElement>('#ai-persona-memory-list button')]
        .find(b => b.dataset.memoryEntryName === 'MEMORY.md')!.click();
    await tick(20);
    check(el('ai-persona-memory-preview').textContent.includes('预览失败'), 'read error visible');
    readError = false;

    // Memory manager delegation: reject keeps settings and reports; success reports.
    ownerResult = false;
    el<HTMLButtonElement>('ai-persona-memory-open').click();
    await tick(10);
    check(ownerCalls[0] === 'memory-manager' && flashes.some(([m, e]) => e && m.includes('未能打开记忆管理')), 'rejected manager open reported');
    check(!el<HTMLButtonElement>('ai-persona-memory-open').disabled, 'button restored after rejection');
    ownerResult = true;
    el<HTMLButtonElement>('ai-persona-memory-open').click();
    await tick(10);
    check(ownerCalls.length === 2 && flashes.some(([m, e]) => !e && m.includes('已在来源编辑窗口打开记忆管理')), 'manager open success reported');

    // Missing generation disables reads and shows explicit gap.
    generation = undefined;
    await host.open('persona');
    await tick(10);
    check(el('ai-persona-memory-mode').textContent.includes('缺少窗口来源代次'), 'missing generation gap visible');

    // Project rules restricted read-only preview + edit controls stay disabled.
    generation = '5';
    rulesMode = 'ok';
    await host.open('permissions');
    await tick(20);
    check(calls.some(([kind, gen]) => kind === 'rules' && gen === '5'), 'rules read uses route generation');
    check(el('ai-opt-perm-path').textContent.includes('.cadt/permissions.json'), 'rules path label');
    const preview = document.getElementById('ai-opt-perm-readonly-preview');
    check(!!preview && (preview.textContent || '').includes('run_command'), 'rules preview rendered');
    for (const id of ['ai-opt-perm-add-btn', 'ai-opt-perm-session-clear']) {
        const control = el<HTMLButtonElement>(id);
        check(control.disabled === true, 'write/session control stays disabled: ' + id);
    }
    for (const id of ['ai-opt-perm-save', 'ai-opt-perm-reload']) {
        const control = el<HTMLButtonElement>(id);
        check(control.disabled === false && (control.dataset.tip || '').includes('委托来源编辑窗口'), 'rules control delegates to owner editor: ' + id);
    }
    ownerResult = false;
    el<HTMLButtonElement>('ai-opt-perm-save').click();
    await tick(20);
    check(ownerCalls.includes('project-rules-editor'), 'save delegates to owner project-rules-editor destination');
    check(flashes.some(([m, e]) => e && m.includes('未能打开来源窗口项目规则编辑器')), 'failed owner receipt keeps settings window state visible');
    check(el<HTMLButtonElement>('ai-opt-perm-save').disabled === false, 'rules save re-enabled after failed delegation');
    ownerResult = true;
    el<HTMLButtonElement>('ai-opt-perm-reload').click();
    await tick(20);
    check(ownerCalls.filter(call => call === 'project-rules-editor').length === 2, 'reload delegates with the same fixed destination');
    check(flashes.some(([m, e]) => !e && m.includes('已在来源编辑窗口打开项目规则编辑器')), 'successful owner receipt is visible');
    ownerResult = false;
    rulesMode = 'missing';
    generation = '6';
    await host.open('permissions');
    await tick(20);
    check(el('ai-opt-perm-path').textContent.includes('尚未创建'), 'missing rules state');
    rulesMode = 'error';
    generation = '7';
    await host.open('permissions');
    await tick(20);
    check((document.getElementById('ai-opt-perm-table')?.textContent || '').includes('读取项目规则失败'), 'rules read error visible');
    host.dispose();
}
