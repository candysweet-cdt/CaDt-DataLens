// ai-advisor-fixture.ts：会话顾问选择器的真 DOM 夹具（选型、清空、停用与 Esc）。
import {createAIAdvisorPicker} from '../../src/ai/settings/ai-advisor-picker.ts';
import {overlayStack} from '../../src/core/ui/overlay-stack.ts';

type Check = (truthy: unknown, label: string) => void;

export async function verifyAdvisorPicker(check: Check) {
    overlayStack.install(window);
    const chip = document.createElement('button');
    chip.className = 'ai-pill hidden';
    document.body.appendChild(chip);
    const main = {id: 'a1', name: '主账号', provider: 'openai', baseURL: 'https://main.invalid', apiKey: '',
        temperature: 0, proxy: 'direct', extraHeaders: {}, lastModelId: 'main', models: [{id: 'main', model: 'Fast'}]};
    const strong = {id: 'a2', name: '顾问账号', provider: 'anthropic', baseURL: 'https://advisor.invalid', apiKey: '',
        temperature: 0, proxy: 'direct', extraHeaders: {}, lastModelId: 'strong', models: [{id: 'strong', model: 'Strong Pro'}]};
    const config: any = {profiles: [main, strong], profileGroups: []};
    const session: any = {id: 's1', title: '', createdAt: 1, messages: [], advisorModelRef: ''};
    let busy = false;
    const writes: string[] = [];
    const picker = createAIAdvisorPicker({chip, currentSession: () => session, config: () => config,
        mainModel: () => ({profile: main, entry: main.models[0]}), isBusy: () => busy,
        persist: current => { writes.push(String(current.advisorModelRef || '')); }});
    picker.render();
    check(!chip.classList.contains('hidden'), '普通会话显示顾问入口');
    check(chip.textContent === '顾问', '默认显示未选择');
    chip.click();
    check(document.querySelectorAll('.ai-advisor-picker').length === 1, '点击只开一个菜单');
    check(chip.getAttribute('aria-expanded') === 'true', '展开状态');
    const same = document.querySelector<HTMLButtonElement>('.ai-advisor-list button[data-ref="a1|main"]');
    check(same?.disabled === true, '当前主模型不能选作顾问');
    const target = document.querySelector<HTMLButtonElement>('.ai-advisor-list button[data-ref="a2|strong"]');
    check(target && !target.disabled, '可选其他模型');
    check(target?.textContent?.includes('Strong Pro'), '显示目标模型名');
    target!.click();
    check(session.advisorModelRef === 'a2|strong', '写入会话选型');
    check(writes.at(-1) === 'a2|strong', '立即落盘');
    check(chip.textContent?.includes('Strong Pro'), '胶囊显示顾问模型');
    check(!document.querySelector('.ai-advisor-picker'), '选中后关闭');
    chip.click();
    const search = document.querySelector<HTMLInputElement>('.ai-advisor-picker input');
    check(!!search, '使用表单工厂的搜索框');
    search!.value = '顾问账号';
    search!.dispatchEvent(new Event('input', {bubbles: true}));
    check(!!document.querySelector('.ai-advisor-list button[data-ref="a2|strong"]'), '可按账号过滤');
    check(!document.querySelector('.ai-advisor-list button[data-ref="a1|main"]'), '过滤掉不匹配模型');
    const none = document.querySelector<HTMLButtonElement>('.ai-advisor-list button[data-ref=""]');
    none!.click();
    check(session.advisorModelRef === '' && writes.at(-1) === '', '可选无并显式清除');
    config.profiles = [main];
    session.advisorModelRef = 'a2|strong';
    picker.render();
    check(chip.textContent === '顾问不可用', '失效目标不静默换模型');
    check(chip.dataset.tip?.includes('重选或关闭') === true, '失效给出重选提示');
    busy = true;
    picker.render();
    check(chip.disabled === true, '生成期间不能切换');
    busy = false;
    session.advisorModelRef = 'a1|main';
    picker.render();
    check(chip.textContent === '顾问 · 请重选', '与主模型相同提示重选');
    chip.click();
    const currentRow = document.querySelector<HTMLButtonElement>('.ai-advisor-list button[data-ref="a1|main"]');
    check(!!document.querySelector('.ai-advisor-picker') && currentRow?.disabled === true, '同模型可打开菜单但该项禁用，允许重选');
    check(!document.querySelector('.ai-advisor-list button[data-ref="a2|strong"]'), '失效的旧选项不出现');
    overlayStack.dispatchEscape(new KeyboardEvent('keydown', {key: 'Escape'}));
    check(!document.querySelector('.ai-advisor-picker'), 'Esc 经浮层栈关闭');
    session.advisorModelRef = '';
    picker.render();
    session.sideOf = 'parent';
    picker.render();
    check(chip.classList.contains('hidden'), '支线不提供顾问入口');
    picker.dispose();
}
