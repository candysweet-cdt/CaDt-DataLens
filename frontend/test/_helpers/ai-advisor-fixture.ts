// ai-advisor-fixture.ts：从真实模型选择器进入顾问页，验证搜索、独立写入与关闭。
// 不创建第二个浮层，回合变化、会话变化和子视图都不能误写主会话。
import {createAIModelPicker} from '../../src/ai/settings/ai-model-picker.ts';
import {overlayStack} from '../../src/core/ui/overlay-stack.ts';

type Check = (truthy: unknown, label: string) => void;

function verifyEffortGeometry(check: Check) {
    const track = document.querySelector<HTMLElement>('.ai-model-picker-effort-track')!;
    const fill = document.querySelector<HTMLElement>('.ai-model-picker-effort-fill')!;
    const thumb = document.querySelector<HTMLElement>('.ai-model-picker-effort-thumb')!;
    const range = document.querySelector<HTMLInputElement>('.ai-model-picker-range')!;
    const ticks = Array.from(document.querySelectorAll<HTMLButtonElement>('.ai-model-picker-effort-tick'));
    const dots = Array.from(document.querySelectorAll<HTMLElement>('.ai-model-picker-effort-dots > span'));
    const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
    const center = (el: HTMLElement) => {
        const bounds = el.getBoundingClientRect();
        return bounds.left + bounds.width / 2;
    };
    check(ticks.length > 1 && track.getBoundingClientRect().width > 0, '实际渲染多档滑杆');
    const verifyDots = () => {
        check(dots.every((dot, i) => getComputedStyle(dot).visibility ===
            (i === 0 || i === dots.length - 1 ? 'hidden' : 'visible')),
            '两端不另画越过圆角的圆点，中间刻度仍可见');
    };
    verifyDots();
    fill.style.transition = thumb.style.transition = 'none';
    for (const i of [0, ticks.length - 1]) {
        ticks[i].click();
        const rail = track.getBoundingClientRect();
        const endpoint = i === 0 ? rail.left : rail.right;
        const width = i === 0 ? 0 : rail.width;
        check(near(fill.getBoundingClientRect().width, width), '落档后填充在最低档为空、最高档为满');
        verifyDots();
        check([thumb, dots[i], ticks[i]].every(el => near(center(el), endpoint)), '滑块、刻度、文字与轨道端点对齐');
    }
    range.value = String(Number(range.max) / 2);
    range.dispatchEvent(new Event('input', {bubbles: true}));
    const rail = track.getBoundingClientRect();
    check(near(fill.getBoundingClientRect().width, rail.width / 2) && near(center(thumb), rail.left + rail.width / 2),
        '拖动到中点时填充一半，滑块圆心在轨道中点');
}

export async function verifyAdvisorPicker(check: Check) {
    overlayStack.install(window);
    const chip = document.createElement('button');
    document.body.appendChild(chip);
    const main = {id: 'a1', name: '主账号', provider: 'openai', baseURL: 'https://main.invalid', apiKey: '',
        temperature: 0, proxy: 'direct', extraHeaders: {}, lastModelId: 'main', models: [{id: 'main', model: 'Fast'}]};
    const strong = {id: 'a2', name: '顾问账号', provider: 'anthropic', baseURL: 'https://advisor.invalid', apiKey: '',
        temperature: 0, proxy: 'direct', extraHeaders: {}, lastModelId: 'strong', models: [{id: 'strong', model: 'Strong Pro'}]};
    const config: any = {profiles: [main, strong], profileGroups: []};
    const mainEffort = {profileId: 'a1', modelId: 'main', level: 'low'};
    let session: any = {id: 's1', title: '', createdAt: 1, messages: [], advisorModelRef: '', reasoningOverride: mainEffort};
    let busy = false;
    const writes: string[] = [];
    const switches: string[] = [];
    const picker = createAIModelPicker({
        el: {modelChip: chip} as any, currentSession: () => session, getConfig: () => config,
        sessionModelRef: () => ({profile: main, entry: main.models[0]}) as any, entryOf: () => null,
        advisor: {isBusy: () => busy, persist: () => writes.push(session.advisorModelRef)},
        modelCatalog: {match: () => null} as any, usageQuota: () => ({peek: () => null}),
        switchModel: (account, entry) => switches.push(`${account}|${entry}`), switchGroupMember: () => switches.push('group'),
        applyCtxLimit: () => switches.push('ctx'), setReasoningLevelFor: () => switches.push('effort'), flash: () => {}, openSettings: () => {},
    });
    const tabs = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.ai-model-picker-filterrow [role="tab"]'));
    const row = (ref: string) => document.querySelector<HTMLButtonElement>(`.ai-model-picker-list button[data-ref="${ref}"]`);
    const search = () => document.querySelector<HTMLInputElement>('.ai-model-picker-search')!;
    const filter = (text: string) => {
        search().value = text;
        search().dispatchEvent(new Event('input', {bubbles: true}));
    };
    const enter = () => search().dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    picker.showModelPicker();
    check(tabs().map(b => b.textContent?.trim()).join('/') === '全部/收藏/最近使用/顾问', '顾问在最近使用右侧');
    const input = search();
    tabs()[3].click();
    check(search() === input && document.querySelectorAll('.ai-model-picker').length === 1, '复用搜索框和弹层');
    check(row('')?.getAttribute('aria-pressed') === 'true', '默认无顾问');
    check(row('a1|main')?.disabled, '当前主模型不能选作顾问');
    check(!document.querySelector('.ai-model-picker-slider, .ai-model-picker-limits > *'), '未选顾问时没有底部文案或主模型档位');
    check(document.querySelectorAll('.ai-model-picker-provider-head').length === 2, '顾问复用全部的可折叠账号标题');
    const strongRow = () => row('a2|strong')!;
    check(strongRow().querySelector('.ai-model-picker-main .ai-model-picker-namerow') &&
        strongRow().querySelector('.ai-model-picker-side .ai-model-picker-fav'), '顾问复用模型行、收藏和容量显示');
    check(strongRow().querySelector('span.ai-model-picker-ctx')?.textContent && !strongRow().querySelector('button.ai-model-picker-ctx'),
        '顾问行只读展示模型容量，不提供主模型上下文写口');
    const accountHead = () => document.querySelectorAll<HTMLButtonElement>('.ai-model-picker-provider-head')[1];
    accountHead().click();
    check(!strongRow() && accountHead().getAttribute('aria-expanded') === 'false', '折叠隐藏模型');
    accountHead().click();
    check(row('a2|strong')?.textContent?.includes('Strong Pro'), '显示目标模型名');
    row('a2|strong')!.click();
    check(session.advisorModelRef === 'a2|strong' && writes.length === 1 && !switches.length, '只写顾问选择');
    check(document.querySelector('.ai-model-picker-effort-tick'), '选中后直接显示顾问思考档位');
    picker.closeModelPicker();
    const style = document.createElement('style');
    style.textContent = '.ai-model-picker-list{height:100px;overflow:auto}.ai-model-picker-item{display:block;height:30px}';
    document.head.appendChild(style);
    const extra = Array.from({length: 12}, (_, i) => ({id: `m${i}`, model: `Model ${i}`}));
    config.profiles = [{...strong, id: 'before', models: extra}, main, {...strong, models: [...extra, ...strong.models]}];
    picker.showModelPicker();
    const visibleSelection = () => {
        const list = document.querySelector<HTMLElement>('.ai-model-picker-list')!;
        const bounds = list.getBoundingClientRect();
        const active = list.querySelector('.ai-model-picker-item.active')!.getBoundingClientRect();
        return list.scrollTop > 0 && active.top >= bounds.top && active.bottom <= bounds.bottom + 1;
    };
    check(visibleSelection(), '打开长列表定位主模型');
    check(tabs()[3].dataset.tip?.includes('Strong Pro'), '页签提示当前顾问');
    tabs()[3].click();
    check(row('a2|strong')?.getAttribute('aria-pressed') === 'true', '重新打开选中当前顾问');
    check(visibleSelection(), '切到顾问定位已选模型');
    style.remove();
    config.profiles = [main, strong];
    const high = () => document.querySelector<HTMLButtonElement>('.ai-model-picker-effort-tick[aria-label="思考强度 高"]')!;
    const reset = () => document.querySelector<HTMLButtonElement>('.ai-model-picker-effort-reset')!;
    check(high() && reset().hidden, '顾问页有独立思考档位，默认跟随模型');
    high().click();
    check(session.advisorReasoningLevel === 'high' && !reset().hidden && writes.length === 2, '改档即时保存并可重置');
    check(strongRow().querySelector('.ai-model-picker-effort')?.textContent === '高', '当前顾问行显示独立档位');
    tabs()[0].click();
    check(!document.querySelector('[data-key="a2|strong"] .ai-model-picker-effort')?.textContent?.includes('高'), '全部页不串顾问档位');
    tabs()[3].click();
    check(high().getAttribute('aria-pressed') === 'true', '切回顾问恢复档位');
    reset().click();
    check(session.advisorReasoningLevel === '' && reset().hidden, '重置后跟随顾问的模型设置');
    high().click();
    const staleReset = reset();
    busy = true;
    picker.refreshAdvisor();
    staleReset.click();
    check(!high() && session.advisorReasoningLevel === 'high', '忙碌中旧控件不可写入');
    busy = false;
    picker.refreshAdvisor();
    check(!switches.length && session.reasoningOverride === mainEffort, '未触发任何主模型写口');
    filter('顾问账号');
    check(row('a2|strong') && !row('a1|main'), '按账号过滤');
    filter('不存在');
    enter();
    check(session.advisorModelRef === 'a2|strong', '无匹配回车不能清空');
    filter('');
    row('')!.click();
    check(session.advisorModelRef === '' && session.advisorReasoningLevel === '' && writes.at(-1) === '', '选无同时清除顾问和档位');
    picker.showModelPicker();
    tabs()[3].click();
    filter('anthropic strong');
    enter();
    check(session.advisorModelRef === 'a2|strong', '搜索唯一可选模型时回车选择');
    picker.closeModelPicker();
    config.profiles = [main, {...strong, groupId: 'g'}, {...strong, groupId: 'g', id: 'a3'}];
    config.profileGroups = [{id: 'g', name: '组', models: strong.models, currentMemberId: 'a2'}];
    picker.showModelPicker();
    tabs()[3].click();
    document.querySelector<HTMLButtonElement>('.ai-model-picker-accountgroup-head')!.click();
    document.querySelectorAll<HTMLButtonElement>('button.ai-model-picker-memberrow')[1].click();
    check(row('a3|strong') && !switches.length && config.profileGroups[0].currentMemberId === 'a2' &&
        session.advisorModelRef === 'a2|strong', '顾问可以独立浏览组内成员');
    row('a3|strong')!.click();
    check(session.advisorModelRef === 'a3|strong' && !switches.length, '只选择该成员的顾问模型');
    verifyEffortGeometry(check);
    picker.closeModelPicker();
    config.profileGroups = [];
    config.profiles = [main];
    picker.showModelPicker();
    check(tabs()[3].dataset.tip?.includes('不可用'), '失效目标不静默换模型');
    tabs()[3].click();
    check(!row('a2|strong'), '失效的旧选项不出现');
    busy = true;
    picker.refreshAdvisor();
    check(row('')?.disabled, '生成期间不能更换或清除');
    busy = false;
    session.advisorModelRef = 'a1|main';
    picker.refreshAdvisor();
    check(tabs()[3].dataset.tip?.includes('主模型相同') && row('a1|main')?.disabled, '同模型需重选');
    tabs()[0].click();
    check(!row('') && !!document.querySelector('.ai-model-picker-ctx'), '切回全部恢复主模型参数');
    overlayStack.dispatchEscape(new KeyboardEvent('keydown', {key: 'Escape'}));
    check(!document.querySelector('.ai-model-picker'), 'Esc 经浮层栈关闭');
    picker.showModelPicker();
    tabs()[3].click();
    const stale = row('')!;
    const before = writes.length;
    session = {...session, id: 's2', sideOf: 'parent'};
    stale.click();
    check(writes.length === before && !document.querySelector('.ai-model-picker'), '旧列表不能误写新会话');
    picker.showModelPicker();
    check(tabs().length === 3, '支线不提供顾问入口');
    picker.closeModelPicker();
    session = {id: 'chat', mode: 'chat', advisorModelRef: 'a1|main', messages: []};
    for (const workTools of [false, true]) {
        session.workTools = workTools;
        picker.showModelPicker();
        check(tabs().map(b => b.textContent?.trim()).join('/') === '全部/收藏/最近使用', '聊天仅显示三项主模型筛选');
        picker.closeModelPicker();
    }
}
