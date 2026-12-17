// ai-model-list-fixture.ts —— 模型列表多选弹层的真 DOM 夹具（供 ai-model-list-pop-dom.test.ts 用）。
//
// 为什么单独成文件：_helpers/ui-browser.ts 只把 `run` 回调的**函数体**序列化进浏览器
// （`run.toString()`），回调里引用的任何外部 helper 在页面里都是 undefined。所以桩环境
// （makeEnv）与断言必须一起搬进这个模块，由 esbuild 随 bundle 带进页面。
//
// 与 ai-settings-menus.test.ts 的 makeEnv 同形：桩只需行为等价，不逐个补齐 deps 全字段。
import {createAISettingsMenus} from '../../src/ai/settings/ai-settings-menus.ts';
import {overlayStack} from '../../src/core/ui/overlay-stack.ts';

// 严格模式是这条守卫的**关键前提**：inBrowser 的 esbuild IIFE 产物默认不带 "use strict"，
// 而 `listBox.children.length = 0`（给只读 getter 赋值）在非严格模式下**静默失败**——
// 夹具若在非严格上下文里调被测代码，2026-12-09 那个 bug 照样测不出来（实测：把那行加回去，
// 5 个用例全绿）。真 WebView2 里 ES 模块恒为严格模式，所以调用方一律传 inBrowser 的
// `{strict: true}`（产物前置 "use strict"），让赋值照真实环境抛 TypeError。

type Check = (truthy: unknown, label: string) => void;

function makeEnv(over: any = {}) {
    const calls = {saved: 0, pane: 0, list: 0, status: [] as Array<{text: string; tone: string}>};
    const handles = {listEl: null as HTMLElement | null, listHandle: null as any};
    const profile = {id: 'p1', name: '账号一', models: [] as any[]};
    const deps: any = {
        el: {}, panel: {}, settings: {}, opt: {},
        modelCatalog: {fill: (entry: any, id: string) => { entry.filled = id; }},
        showContextMenu: null,
        currentSession: () => null,
        getConfig: () => ({autoClassifier: false, localClassifierEnabled: false}),
        view: {isOpen: () => false, renderMessages: () => {}, saveSettings: () => {}, applyPanelSettings: () => {}},
        layout: {mode: () => 'dock', floatWindow: () => false, setMode: () => {}, toggleSide: () => {}},
        permission: {currentScope: () => 'read', setScope: () => {}, togglePlanMode: () => {}, isSessionBusy: () => false,
            availability: () => null, installed: () => false, activeOn: () => false, enabledOn: () => false, toggle: () => {}},
        worktree: {normalize: () => null, relPath: (name: string) => name, openChipDialog: () => {}, createForSession: () => null},
        sessionActions: {newSession: () => {}, rename: () => {}, remove: () => {}, exportSession: () => {},
            diagnostics: () => {}, notifyRunning: () => {}},
        cross: {groupHub: null, setPanelView: () => {}, openSideChat: () => {}, gitActions: () => [], runGitAction: () => {}},
        dialogs: {openSettings: () => {}, prompt: () => {}, memory: () => {}, skills: () => {}, openLogDir: () => {}},
        modelList: {
            anchor: () => document.body,
            fill: (entry: any, id: string) => { entry.filled = id; },
            save: () => { calls.saved += 1; },
            refreshPane: () => { calls.pane += 1; },
            renderList: () => { calls.list += 1; },
            status: (text: string, tone: string) => calls.status.push({text, tone}),
        },
        usage: {query: async () => null, refreshPill: () => {}},
        handles: {
            getUsageEl: () => null, setUsageEl: () => {},
            getUsageHandle: () => null, setUsageHandle: () => {},
            getModelListEl: () => handles.listEl,
            setModelListEl: (next: HTMLElement | null) => { handles.listEl = next; },
            getModelListHandle: () => handles.listHandle,
            setModelListHandle: (next: any) => { handles.listHandle = next; },
        },
    };
    // 一层浅合并：嵌套对象按键覆盖（与 ai-settings-menus.test.ts 同一口径）
    for (const [key, value] of Object.entries(over)) {
        deps[key] = (value && typeof value === 'object' && !Array.isArray(value))
            ? Object.assign({}, deps[key], value)
            : value;
    }
    return {deps, calls, profile, handles};
}

/** 弹层结构：>20 条时 search → listBox → foot，否则 listBox → foot。 */
const listBoxOf = (pop: HTMLElement) => pop.querySelector('.ai-model-list-pop-items')!;
const searchOf = (pop: HTMLElement) => pop.querySelector<HTMLInputElement>('.ai-model-list-pop-search input');
const itemsOf = (pop: HTMLElement) => [...listBoxOf(pop).querySelectorAll('label.ai-model-list-pop-item')];
const boxesOf = (pop: HTMLElement) => itemsOf(pop).map((label) => label.querySelector<HTMLInputElement>('input[type=checkbox]')!);
const addBtnOf = (pop: HTMLElement) => pop.querySelector<HTMLButtonElement>('.ai-model-list-pop-foot button.primary')!;
const countOf = (pop: HTMLElement) => pop.querySelector('.ai-model-list-pop-count')!.textContent;
const typeInto = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', {bubbles: true}));
};
const clickBox = (box: HTMLInputElement) => {
    box.click();
    box.dispatchEvent(new Event('change', {bubbles: true}));
};
const longList = () => Array.from({length: 25}, (_, i) => 'org/model-' + String(i).padStart(2, '0'));

/** 长列表搜索过滤：回归点是「清空 + 重渲染」在真 DOM 上曾抛 HTMLCollection.length 只读错误。 */
export async function verifyFilterRendering(check: Check) {
    const env = makeEnv();
    const mod = createAISettingsMenus(env.deps);
    mod.showModelListPicker(env.profile, longList());
    const pop = env.handles.listEl!;
    check(pop && pop.isConnected, '浮层要挂进 body');
    check(itemsOf(pop).length === 25, '未过滤时 25 条全渲染，实际 ' + itemsOf(pop).length);
    const search = searchOf(pop);
    check(search, '>20 条必须出搜索框');
    typeInto(search!, 'model-1');
    const hit = itemsOf(pop);
    check(hit.length === 10, 'model-10..19 命中 10 条，实际 ' + hit.length);
    check(hit.every((label) => (label.textContent || '').includes('model-1')), '只渲染匹配项');
    typeInto(search!, '');
    check(itemsOf(pop).length === 25, '清空搜索恢复全部渲染');
    check(env.handles.listHandle, '浮层必须注册进全局弹层栈');
    mod.closeModelListPicker();
}

/** 过滤切换不丢勾选：勾选状态在 Set 里，节点销毁后回填。 */
export async function verifyCheckSurvivesFilter(check: Check) {
    const env = makeEnv();
    const mod = createAISettingsMenus(env.deps);
    mod.showModelListPicker(env.profile, longList());
    const pop = env.handles.listEl!;
    clickBox(boxesOf(pop)[0]);
    check(countOf(pop) === '新增 1 个', '勾选后计数为「新增 1 个」，实际 ' + countOf(pop));
    typeInto(searchOf(pop)!, 'model-1');
    check(itemsOf(pop).length === 10, '过滤后只剩命中的 10 条');
    typeInto(searchOf(pop)!, '');
    const boxes = boxesOf(pop);
    check(boxes.length === 25 && boxes[0].checked, '过滤切换后勾选回填（状态在 Set 里）');
    addBtnOf(pop).click();
    const models = env.profile.models.map((entry: any) => entry.model).join(',');
    check(models === 'org/model-00', '添加取到被过滤掉的勾选项，实际 ' + models);
    check(env.profile.models[0].filled === 'org/model-00', '新增条目走 modelCatalog.fill');
    check(env.calls.saved === 1 && env.calls.pane === 1 && env.calls.list === 1, '落盘 + 三处刷新各一次');
    check(env.calls.status.length === 1 && env.calls.status[0].tone === 'ok', '状态提示一次');
    check(env.handles.listEl === null && env.handles.listHandle === null, '加完即关，句柄清空');
    check(!pop.isConnected, '浮层已从 body 移除');
}

/** 已添加项回显为勾选但不计入新增。 */
export async function verifyExistingEcho(check: Check) {
    const profile = {id: 'p1', name: '账号一', models: [{id: 'e1', model: 'm-a'}]};
    const env = makeEnv();
    const mod = createAISettingsMenus(env.deps);
    mod.showModelListPicker(profile, ['m-a', 'm-b']);
    const pop = env.handles.listEl!;
    const boxes = boxesOf(pop);
    check(boxes[0].checked && !boxes[1].checked, '已添加项默认勾选（回显）');
    check(itemsOf(pop)[0].textContent === 'm-a（已添加）', '已添加项带后缀，实际 ' + itemsOf(pop)[0].textContent);
    check(countOf(pop) === '已选中的都已添加', '只有回显时计数为「已选中的都已添加」');
    check(addBtnOf(pop).disabled === true, '没有新增时「添加选中」禁用');
    clickBox(boxes[1]);
    check(countOf(pop) === '新增 1 个' && addBtnOf(pop).disabled === false, '勾新项后计数与可点状态更新');
    mod.closeModelListPicker();
}

/** 分组落点写分组清单（真源），onAdded 回调收到新增数。 */
export async function verifyGroupTarget(check: Check) {
    const group = {id: 'g1', name: '池', models: [{id: 'e1', model: 'm-a'}] as any[]};
    const env = makeEnv({
        getConfig: () => ({autoClassifier: false, localClassifierEnabled: false, profileGroups: [group]}),
        modelList: {anchor: () => null},
    });
    const added: number[] = [];
    const mod = createAISettingsMenus(env.deps);
    mod.showModelListPicker({groupId: 'g1'}, ['m-a', 'm-b'],
        {anchor: document.body, onAdded: (count: number) => added.push(count)});
    const pop = env.handles.listEl!;
    check(pop, '参数给锚点时照样弹');
    clickBox(boxesOf(pop)[1]);
    addBtnOf(pop).click();
    check(group.models.map((entry) => entry.model).join(',') === 'm-a,m-b', '落点写分组清单（真源）');
    check(group.models[1].filled === 'm-b', '分组新增条目同样智能填充');
    check(added.length === 1 && added[0] === 1, 'onAdded 收到新增数');
}

/** Esc 走弹层栈关闭并收口句柄（栈监听装到 window，真实应用在 main.ts 启动时装）。 */
export async function verifyEscapeClose(check: Check) {
    overlayStack.install(window);
    const env = makeEnv();
    const mod = createAISettingsMenus(env.deps);
    mod.showModelListPicker(env.profile, ['m-a', 'm-b']);
    const pop = env.handles.listEl!;
    check(overlayStack.top() && overlayStack.top()!.id === 'ai-model-list-pop', '栈顶是本浮层');
    const handled = overlayStack.dispatchEscape(new KeyboardEvent('keydown', {key: 'Escape'}));
    check(handled === true, 'Esc 被栈消费');
    check(env.handles.listEl === null && env.handles.listHandle === null, '关闭路径收口到句柄清空');
    check(!pop.isConnected, '浮层已移除');
}
