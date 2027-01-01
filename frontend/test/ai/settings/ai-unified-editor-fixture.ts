import {installModalStack} from '../../../src/core/ui/public.ts';
import {createAIUnifiedEditor} from '../../../src/ai/settings/ai-unified-editor.ts';

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function runSmoke(check: (v: unknown, label: string) => void) {
    installModalStack(window);
    let config: any = {
        profiles: [
            {id: 'a1', name: '账号一', provider: 'openai', baseURL: 'https://x.test/v1', apiKey: 'sk-1', temperature: 0.7,
                models: [{id: 'm1', model: 'model-a', contextWindow: 128000, outputWindow: 8192, modalities: {text: true}}], lastModelId: 'm1'},
            {id: 'a2', name: '账号二', provider: 'openai', baseURL: 'https://y.test/v1', apiKey: '', temperature: 0.5,
                models: [{id: 'm2', model: 'model-b'}], lastModelId: 'm2', groupId: 'g1'},
            {id: 'a3', name: '散账号三', provider: 'openai', baseURL: 'https://z.test/v1', apiKey: 'sk-3', temperature: 0.7,
                models: [{id: 'm3', model: 'model-c'}], lastModelId: 'm3'},
        ],
        profileGroups: [{id: 'g1', name: '测试分组', rotation: true, currentMemberId: 'a2', models: [{id: 'gm1', model: 'group-model'}], lastModelId: 'gm1'}],
        activeProfileId: 'a1', activeModelId: 'm1', activeGroupId: '',
    };
    let saves = 0;
    const pulls: Array<(ids: string[]) => void> = [];
    const editor = createAIUnifiedEditor({
        getConfig: () => config,
        saveAIConfig: () => { saves++; },
        flash: () => {},
        modelCatalog: null,
        configForProfile: (p: any) => p,
        backend: {AITestConnection: async () => 'ok', AIListModels: () => new Promise<string[]>(resolve => pulls.push(resolve))},
        testUsageConfig: async () => ({state: 'ok', items: [{planName: '余额', remaining: 10, total: 20, unit: 'USD'}]}),
        onApplied: () => {},
    });

    // 1) 编辑散账号
    editor.openAccount('a1');
    await tick(20);
    const dlg = document.getElementById('ai-unified-editor') as HTMLElement;
    check(dlg && !dlg.classList.contains('hidden'), '打开编辑器');
    const body = dlg.querySelector<HTMLElement>('.ue-body')!;
    const pane = dlg.querySelector<HTMLElement>('.ue-pane')!;
    const detail = dlg.querySelector<HTMLElement>('.ue-detail')!;
    function checkSplit(tab: string) {
        const left = pane.getBoundingClientRect(), right = detail.getBoundingClientRect();
        check(left.width > 0 && right.width > 0 && left.top === right.top && left.right === right.left,
            `${tab}页账号列表和详情应左右紧邻`);
        check(getComputedStyle(body).maxHeight === 'none', `${tab}页内容区不受公共弹窗高度上限约束`);
    }
    checkSplit('账号');
    const segText = document.getElementById('ue-seg-host')?.textContent || '';
    check(segText.includes('账号') && segText.includes('模型列表') && segText.includes('用量'), '散账号三段：' + segText);
    check(!segText.includes('分组'), '散账号无分组段');
    const activeRow = document.querySelector('[data-account-id="a1"]') as HTMLElement;
    check(activeRow && activeRow.classList.contains('active'), '左侧当前账号高亮');
    const nameInput = document.getElementById('ue-name') as HTMLInputElement;
    check(nameInput.value === '账号一', '回填账号名');
    nameInput.value = '账号一改';
    nameInput.dispatchEvent(new Event('input', {bubbles: true}));
    (document.querySelector('#ue-seg-host [data-value="models"]') as HTMLElement).click();
    const pull = () => document.getElementById('ue-models-pull')!.click();
    const picker = () => document.getElementById('ue-picker-ok')?.closest<HTMLElement>('.modal-mask');
    pull();
    pulls[0](['first']);
    await tick();
    const first = picker()!;
    check(first && Number(getComputedStyle(first).zIndex) > Number(getComputedStyle(dlg).zIndex), '模型列表遮罩高于账号编辑器');
    pull();
    pull();
    pulls[2](['latest']);
    await tick();
    const latest = picker()!;
    check(!first.isConnected && document.querySelectorAll('#ue-picker-ok').length === 1, '替换时销毁旧列表及遮罩');
    pulls[1](['stale']);
    await tick();
    check(picker() === latest && latest.textContent?.includes('latest'), '迟到的旧请求不替换新列表');
    pull();
    document.getElementById('ue-cancel')!.click();
    pulls[3](['late']);
    await tick(10);
    check(!editor.isOpen() && !latest.isConnected && !picker(), '关闭账号编辑器销毁列表且迟到响应不再弹窗');
    check(config.profiles[0].name === '账号一', '取消不写盘');
    check(saves === 0, '取消不触发保存');

    // 2) 编辑并保存
    editor.openAccount('a1');
    await tick(10);
    const ws = document.getElementById('ue-prefer-websocket') as HTMLInputElement;
    check(ws && !ws.disabled && !ws.checked && ws.closest('.set-switch'), '普通 HTTPS Chat 可以手动开启，默认关闭');
    const provider = document.getElementById('ue-provider') as HTMLSelectElement;
    provider.value = 'responses';
    provider.dispatchEvent(new Event('change', {bubbles: true}));
    check(!ws.disabled && !ws.checked, '切 Responses 后可用但默认关闭');
    ws.click();
    const baseURL = document.getElementById('ue-baseurl') as HTMLInputElement;
    baseURL.value = 'https://new.test/v1';
    baseURL.dispatchEvent(new Event('input', {bubbles: true}));
    check(!ws.checked && !ws.disabled, '改为另一合规目标仍须重新开启');
    ws.click();
    const nameInput2 = document.getElementById('ue-name') as HTMLInputElement;
    nameInput2.value = '账号一改';
    nameInput2.dispatchEvent(new Event('input', {bubbles: true}));
    document.getElementById('ue-save')!.click();
    await tick(20);
    check(config.profiles[0].preferWebSocket === true, '保存写入 WebSocket 优先');
    check(config.profiles[0].name === '账号一改', '保存写入名称');
    check(saves === 1, '保存调用一次 saveAIConfig');
    check(dlg.classList.contains('hidden') || !dlg.isConnected, '保存后关窗');

    // 3) 模型列表互斥
    editor.openAccount('a1');
    await tick(10);
    check((document.getElementById('ue-prefer-websocket') as HTMLInputElement).checked, '重开账号回填偏好');
    const segModels = document.querySelector('#ue-seg-host [data-value="models"]') as HTMLElement;
    segModels.click();
    await tick(10);
    check(body.classList.contains('ue-models-mode'), '模型页隐藏账号列表');
    check(!pane.offsetWidth && detail.offsetWidth === body.clientWidth, '模型页详情独占整行');
    check(document.getElementById('ue-model-list')?.textContent?.includes('model-a'), '模型清单渲染');
    const grid = detail.querySelector('.ue-grid3')!;
    const context = grid.querySelector('select')!;
    check(context.value === '0' && context.options[0].text === '跟随窗口', '默认跟随模型窗口');
    const windowInput = grid.querySelector('input')!;
    windowInput.value = '1M';
    windowInput.dispatchEvent(new Event('change'));
    context.value = '524288';
    context.dispatchEvent(new Event('change'));
    const limits = grid.parentElement!.lastElementChild!;
    const inputs = limits.querySelectorAll('input');
    check(inputs.length === 2 && limits.textContent?.includes('轮次上限'), '最后一行显示频率与轮次');
    inputs[1].value = '100';
    inputs[1].dispatchEvent(new Event('change'));
    document.getElementById('ue-models-add')!.click();
    await tick(10);
    const modelInput = document.getElementById('ue-model-id') as HTMLInputElement;
    modelInput.value = 'model-new';
    modelInput.dispatchEvent(new Event('input', {bubbles: true}));
    document.getElementById('ue-save')!.click();
    await tick(20);
    check(config.profiles[0].models.some((m: any) => m.model === 'model-new'), '新增模型保存');

    const savedModel = config.profiles[0].models.find((m: any) => m.id === 'm1');
    check(savedModel.contextWindow === 1048576 && savedModel.defaultCtxLimit === 524288 &&
        savedModel.roundLimit === 100, '能力窗口、会话档位与轮次独立保存');

    // 4) 新建账号：左栏供应商列表，保存才写入
    const before = config.profiles.length;
    editor.openAccount(null);
    await tick(10);
    check((document.getElementById('ue-list')?.textContent || '').includes('空白账号'), '新建左栏含空白账号');
    check((document.getElementById('ue-list')?.textContent || '').includes('DeepSeek'), '新建左栏含供应商模板');
    const newWS = document.getElementById('ue-prefer-websocket') as HTMLInputElement;
    check(!newWS.checked && newWS.disabled, '空白账号默认关闭');
    (document.querySelector('[data-preset-id="opencode-go"]') as HTMLElement).click();
    check(!newWS.checked && !newWS.disabled, 'OpenCode Go 预设默认关闭且可选');
    newWS.click();
    (document.querySelector('[data-preset-id="opencode-go-responses"]') as HTMLElement).click();
    check(!newWS.checked && !newWS.disabled, '切兼容预设仍取消已选偏好');
    const preset = document.querySelector('[data-preset-id="deepseek"]') as HTMLElement;
    check(!!preset, '存在预设行');
    preset.click();
    await tick(10);
    const newName = document.getElementById('ue-name') as HTMLInputElement;
    check(newName.value.includes('DeepSeek'), '选择模板预填名称：' + newName.value);
    check(saves === 2, '新建选择模板不写盘');
    // 切模型页填模型 ID
    (document.querySelector('#ue-seg-host [data-value="models"]') as HTMLElement).click();
    await tick(10);
    const newModelInput = document.getElementById('ue-model-id') as HTMLInputElement;
    newModelInput.value = 'deepseek-v4';
    newModelInput.dispatchEvent(new Event('input', {bubbles: true}));
    document.getElementById('ue-save')!.click();
    await tick(20);
    check(config.profiles.length === before + 1, '新建保存后新增账号');
    check(config.profiles.some((p: any) => p.name.includes('DeepSeek') && p.models.some((m: any) => m.model === 'deepseek-v4')), '新建账号落盘');

    // 5) 编辑组内账号 / 分组四段与组模型编辑
    editor.openAccount('a2');
    await tick(10);
    const segText4 = document.getElementById('ue-seg-host')?.textContent || '';
    check(segText4.includes('分组') && segText4.includes('账号'), '组内账号四段：' + segText4);
    const gSeg = document.querySelector('#ue-seg-host [data-value="group"]') as HTMLElement;
    gSeg.click();
    await tick(10);
    const grpName = document.getElementById('ue-group-name') as HTMLInputElement;
    check(grpName.value === '测试分组', '分组名回填');
    grpName.value = '测试分组改';
    grpName.dispatchEvent(new Event('input', {bubbles: true}));
    // 模型页直接改组模型
    (document.querySelector('#ue-seg-host [data-value="models"]') as HTMLElement).click();
    await tick(10);
    const groupModelInput = document.getElementById('ue-model-id') as HTMLInputElement;
    check(groupModelInput.value === 'group-model', '组模型可编辑：' + groupModelInput.value);
    groupModelInput.value = 'group-model-2';
    groupModelInput.dispatchEvent(new Event('input', {bubbles: true}));
    // 用量页
    (document.querySelector('#ue-seg-host [data-value="usage"]') as HTMLElement).click();
    await tick(10);
    checkSplit('用量');
    check((document.querySelector('.ue-tpl-chips')?.textContent || '').includes('NewAPI'), '用量页模板胶囊');
    const savesBefore = saves;
    document.getElementById('ue-save')!.click();
    await tick(20);
    check(saves === savesBefore + 1, '分组保存调用 save');
    check(config.profileGroups[0].name === '测试分组改', '分组名保存');
    check(config.profileGroups[0].models.some((m: any) => m.model === 'group-model-2'), '组模型编辑保存');

    // 5.5) 用量配置：切模板 + 启用 → 保存后落盘（草稿只在保存时写入）
    editor.openAccount('a3');
    await tick(10);
    (document.querySelector('#ue-seg-host [data-value="usage"]') as HTMLElement).click();
    await tick(10);
    const usageSwitch = document.querySelector('input[aria-label="启用用量查询"]') as HTMLInputElement | null;
    check(!!usageSwitch, '用量页启用开关存在');
    usageSwitch!.checked = true;
    usageSwitch!.dispatchEvent(new Event('change', {bubbles: true}));
    await tick(10);
    const newapiChip = Array.from(document.querySelectorAll('.ue-tpl-chip')).find(el => (el.textContent || '').includes('NewAPI')) as HTMLElement | undefined;
    check(!!newapiChip, '用量页 NewAPI 模板胶囊存在');
    newapiChip!.click();
    await tick(10);
    const savesBeforeUsage = saves;
    document.getElementById('ue-save')!.click();
    await tick(20);
    check(saves === savesBeforeUsage + 1, '用量配置保存调用 save');
    const savedUsage = config.profiles.find((p: any) => p.id === 'a3')?.usage;
    check(savedUsage && savedUsage.enabled === true && savedUsage.template === 'newapi',
        '用量草稿随保存落盘：' + JSON.stringify(savedUsage));

    // 6) 直接编辑分组
    editor.openGroup('g1');
    await tick(10);
    check(document.getElementById('ue-title')?.textContent === '编辑账号分组', '分组标题');
    const segText6 = document.getElementById('ue-seg-host')?.textContent || '';
    check(segText6.includes('分组') && segText6.includes('用量'), '分组四段');
}
