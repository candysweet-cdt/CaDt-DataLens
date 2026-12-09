// 首次引导设置草稿回归测试。浏览器布局和原生焦点行为另行验证。
import assert from 'node:assert/strict';
import test from 'node:test';
import {desktopNotifyTargets} from '../../src/ai/core/ai-notify-policy.ts';
import {createOnboardingView, installOnboardingInputLock} from '../../src/onboarding/onboarding-view.ts';
import {createContentLayer} from '../../src/editor/engine/content-layer.ts';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function wizard(harness?: Parameters<typeof createOnboardingView>[0]['harness']) {
    let handleClick: EventListener;
    const root = {
        innerHTML: '',
        addEventListener: (_type: string, listener: EventListener) => { handleClick = listener; },
        querySelector: () => ({focus() {}, scrollTop: 0}),
    };
    const settings = {autoSave: false, theme: 'dark', writingFontSize: 16, showBanners: true, aiFloatMode: 'dock', aiPanelSide: 'right'};
    const committed: unknown[] = [];
    const harnessWrites: Array<Record<string, boolean>> = [];
    let harnessReads = 0;
    const done: unknown[] = [];
    const visibility: string[] = [];
    const font = {id: 'auto', name: '跟随设置', family: 'sans-serif'};
    const view = createOnboardingView({
        root: root as unknown as HTMLElement,
        getSettings: () => settings,
        commitSettings: (changes) => committed.push(changes),
        harness: {
            read: async () => {
                harnessReads++;
                return harness ? harness.read() : {suggestNext: true, notifySystem: true, autoTitle: true, notifyInApp: false};
            },
            write: async (changes) => {
                harnessWrites.push(changes);
                await harness?.write(changes);
            },
        },
        notificationTargets: desktopNotifyTargets,
        fonts: {ui: [font], cjk: [font]},
        markDone: (mode) => done.push(mode),
        setVisible: (open) => visibility.push(open ? 'guide-opened' : 'guide-closed'),
        openAIPanel: () => visibility.push('ai-opened'),
    });
    function click(dataset: Record<string, string>, options: {key?: string; pressed?: boolean} = {}) {
        const button = {
            dataset,
            id: 'clicked',
            closest: () => options.key ? {dataset: {obSetting: options.key}} : null,
            getAttribute: () => String(Boolean(options.pressed)),
        };
        handleClick({target: {closest: () => button}} as unknown as Event);
    }
    view.open();
    return {root, view, click, committed, done, visibility, harnessWrites, harnessReads: () => harnessReads};
}

test('首次设置默认选中编程模式，可继续配置或改选其他模式', () => {
    const {root, click} = wizard();
    assert.match(root.innerHTML, /首次设置/);
    assert.match(root.innerHTML, /main\.ts/);
    assert.match(root.innerHTML, /class="ob-ai".*CSV 读取与空文件处理/);
    assert.match(root.innerHTML, /解释 load 函数/);
    assert.match(root.innerHTML, /data-ob-mode="code" aria-pressed="true"/);
    assert.equal((root.innerHTML.match(/<li[ >]/g) ?? []).length, 6);
    assert.doesNotMatch(root.innerHTML, /data-ob-next disabled/);
    click({obMode: 'office'});
    assert.match(root.innerHTML, /<strong>办公模式<\/strong>/);
    assert.match(root.innerHTML, /class="ob-ai"/);
    assert.doesNotMatch(root.innerHTML, /data-ob-next disabled/);
    click({obMode: 'lite'});
    assert.doesNotMatch(root.innerHTML, /class="ob-ai"/);
    assert.doesNotMatch(root.innerHTML, /Agent Harness/);
    assert.equal((root.innerHTML.match(/<li[ >]/g) ?? []).length, 4);
});

test('AI 面板页预览预测与标题，完成时和任务提醒一并保存', async () => {
    const {root, click, done, visibility, committed, harnessWrites} = wizard();
    click({obNext: ''});
    assert.match(root.innerHTML, /解释 load 函数/);
    click({obNext: ''});
    assert.match(root.innerHTML, /正在读取 AI 偏好/);
    await flush();
    assert.match(root.innerHTML, /data-ob-enter="forward"/);
    assert.match(root.innerHTML, /class="ob-main"[\s\S]+class="ob-ai"/);
    assert.match(root.innerHTML, /id="ob-suggestNext"[^>]+aria-pressed="true"/);
    assert.match(root.innerHTML, /<span class="ob-input-prediction">为 load 补充测试<\/span><kbd>Tab<\/kbd>/);
    assert.doesNotMatch(root.innerHTML, /id="ob-notifySystem"/);
    click({obChoice: '0'}, {key: 'aiPanelSide'});
    assert.match(root.innerHTML, /class="ob-ai left"[\s\S]+class="ob-main"/);
    click({}, {key: 'suggestNext', pressed: true});
    click({}, {key: 'autoTitle', pressed: true});
    assert.doesNotMatch(root.innerHTML, /ob-input-prediction|CSV 读取与空文件处理/);
    assert.match(root.innerHTML, /新会话/);
    click({obNext: ''});
    assert.match(root.innerHTML, /Agent Harness · 任务提醒/);
    assert.doesNotMatch(root.innerHTML, /id="ob-(suggestNext|autoTitle)"/);
    click({}, {key: 'notifySystem', pressed: true});
    click({obNext: ''});
    click({obNext: ''});
    assert.match(root.innerHTML, /<dt>AI 面板停靠位置<\/dt><dd>左侧<\/dd>/);
    assert.match(root.innerHTML, /<dt>自动生成会话标题<\/dt><dd>关闭<\/dd>/);
    assert.match(root.innerHTML, /<dt>Windows 系统通知<\/dt><dd>关闭<\/dd>/);
    assert.deepEqual(visibility, ['guide-opened']);
    assert.deepEqual(harnessWrites, []);
    click({obNext: ''});
    assert.match(root.innerHTML, /正在保存/);
    await flush();
    assert.deepEqual(harnessWrites, [{suggestNext: false, autoTitle: false, notifySystem: false}]);
    assert.deepEqual(committed, [{aiPanelSide: 'left'}]);
    assert.deepEqual(done, ['code']);
    assert.deepEqual(visibility, ['guide-opened', 'guide-closed', 'ai-opened']);
});

test('通知预览随通道和事件开关变化，任务完成只预览系统弹窗', async () => {
    const {root, click} = wizard();
    click({obNext: ''});
    click({obNext: ''});
    await flush();
    click({obNext: ''});
    const scene = (key: string) => root.innerHTML.match(new RegExp(`data-ob-notice="${key}"[\\s\\S]+?</section>`))?.[0] ?? '';
    assert.match(scene('notifySystem'), /ob-notice-card/);
    assert.match(scene('notifySystem'), /<li>任务完成<\/li>/);
    assert.match(scene('notifyInApp'), /此通知方式已关闭/);
    click({}, {key: 'notifyInApp'});
    assert.match(scene('notifyInApp'), /ob-notice-card/);
    assert.doesNotMatch(scene('notifyInApp'), /<li>任务完成<\/li>/);
    click({}, {key: 'notifyApprove', pressed: true});
    assert.doesNotMatch(scene('notifySystem'), /<li>待审批<\/li>/);
    assert.doesNotMatch(scene('notifyInApp'), /<li>待审批<\/li>/);
    assert.match(scene('notifySystem'), /AI 有一个问题/);
    click({}, {key: 'notifySystem', pressed: true});
    assert.match(scene('notifySystem'), /此通知方式已关闭/);
    assert.match(scene('notifyInApp'), /ob-notice-card/);
});

test('办公模式仅在分栏时显示和保存停靠位置，返回分栏可继续编辑原草稿', async () => {
    const {root, click, committed, done, harnessWrites} = wizard();
    click({obMode: 'office'});
    click({obNext: ''});
    assert.match(root.innerHTML, /Markdown 双栏滚动同步/);
    click({obNext: ''});
    await flush();
    click({obChoice: '0'}, {key: 'aiPanelSide'});
    assert.match(root.innerHTML, /class="ob-ai left"/);
    click({obChoice: '1'}, {key: 'aiPanelSide'});
    assert.match(root.innerHTML, /class="ob-main"[\s\S]+class="ob-ai"/);
    click({obChoice: '0'}, {key: 'aiPanelSide'});
    click({obChoice: '1'}, {key: 'aiFloatMode'});
    assert.doesNotMatch(root.innerHTML, /data-ob-setting="aiPanelSide"|class="ob-ai"/);
    click({obChoice: '0'}, {key: 'aiFloatMode'});
    assert.match(root.innerHTML, /id="ob-aiPanelSide-0"[^>]+aria-pressed="true"/);
    click({obChoice: '1'}, {key: 'aiFloatMode'});
    click({obNext: ''});
    await flush();
    click({obNext: ''});
    click({obNext: ''});
    assert.doesNotMatch(root.innerHTML, /停靠位置/);
    click({obNext: ''});
    assert.deepEqual(committed, [{aiFloatMode: 'fullscreen'}]);
    assert.deepEqual(harnessWrites, []);
    assert.deepEqual(done, ['office']);
});

test('只有前进与返回触发步骤过渡', () => {
    const {root, click} = wizard();
    assert.doesNotMatch(root.innerHTML, /data-ob-enter/);
    click({obMode: 'code'});
    assert.doesNotMatch(root.innerHTML, /data-ob-enter/);
    click({obNext: ''});
    assert.match(root.innerHTML, /data-ob-enter="forward"/);
    click({}, {key: 'autoSave'});
    assert.doesNotMatch(root.innerHTML, /data-ob-enter/);
    click({obBack: ''});
    assert.match(root.innerHTML, /data-ob-enter="back"/);
});

test('向导可见时拦截应用键盘与拖放事件，保留原生按钮操作', () => {
    let hidden = false;
    const listeners = new Map<string, EventListener>();
    const root = {classList: {contains: () => hidden}} as unknown as HTMLElement;
    const target = {addEventListener(type: string, listener: EventListener, options: AddEventListenerOptions) {
        assert.equal(options.capture, true);
        listeners.set(type, listener);
    }} as unknown as Window;
    installOnboardingInputLock(root, target);
    function dispatch(type: string, props: Partial<KeyboardEvent> = {}) {
        const result = {blocked: false, prevented: false};
        listeners.get(type)!({
            ...props,
            stopImmediatePropagation: () => { result.blocked = true; },
            preventDefault: () => { result.prevented = true; },
        } as unknown as Event);
        return result;
    }
    assert.deepEqual(dispatch('keydown', {key: 'b', ctrlKey: true}), {blocked: true, prevented: true});
    assert.deepEqual(dispatch('keyup', {key: '9', altKey: true}), {blocked: true, prevented: true});
    assert.deepEqual(dispatch('keydown', {key: 'Enter'}), {blocked: true, prevented: false});
    assert.deepEqual(dispatch('keydown', {key: 'Tab', shiftKey: true}), {blocked: true, prevented: false});
    assert.deepEqual(dispatch('drop'), {blocked: true, prevented: true});
    hidden = true;
    assert.deepEqual(dispatch('keydown', {key: 'b', ctrlKey: true}), {blocked: false, prevented: false});
});

test('改选轻量模式后只提交最终流程里的改动', async () => {
    const {root, click, committed, done, visibility, harnessReads, harnessWrites} = wizard();
    click({obMode: 'code'});
    click({obNext: ''});
    click({}, {key: 'autoSave'});
    click({obNext: ''});
    await flush();
    click({}, {key: 'suggestNext', pressed: true});
    click({obBack: ''});
    click({obBack: ''});
    click({obMode: 'lite'});
    click({obNext: ''});
    click({}, {key: 'showBanners', pressed: true});
    click({obNext: ''});
    click({obChoice: '2'}, {key: 'writingFontSize'});
    click({obNext: ''});
    assert.match(root.innerHTML, /18 px/);
    assert.deepEqual(committed, []);
    click({obNext: ''});
    assert.deepEqual(committed, [{showBanners: false, writingFontSize: 18}]);
    assert.deepEqual(done, ['lite']);
    assert.deepEqual(visibility, ['guide-opened', 'guide-closed']);
    assert.equal(harnessReads(), 1);
    assert.deepEqual(harnessWrites, []);
});

test('轻量模式直接完成，不读取 AI 配置', () => {
    const {click, done, harnessReads} = wizard();
    click({obMode: 'lite'});
    for (let i = 0; i < 4; i++) click({obNext: ''});
    assert.deepEqual(done, ['lite']);
    assert.equal(harnessReads(), 0);
});

test('跳过不提交草稿，重开后重新读取设置', () => {
    const {root, view, click, committed, done, visibility} = wizard();
    click({obMode: 'code'});
    click({obNext: ''});
    click({}, {key: 'autoSave'});
    assert.match(root.innerHTML, /id="ob-autoSave"[^>]+aria-pressed="true"/);
    click({obSkip: ''});
    assert.deepEqual(committed, []);
    assert.deepEqual(done, [null]);
    assert.deepEqual(visibility, ['guide-opened', 'guide-closed']);
    view.open();
    click({obMode: 'code'});
    click({obNext: ''});
    assert.match(root.innerHTML, /id="ob-autoSave"[^>]+aria-pressed="false"/);
});

test('启动时恢复文档不会盖住向导，结束后露出恢复的内容', () => {
    function layer(hidden: boolean) {
        return {classList: {
            contains: () => hidden,
            toggle: (_token: string, value: boolean) => { hidden = value; },
        }} as unknown as HTMLElement;
    }
    const welcome = layer(false), tabs = layer(true), onboarding = layer(true), reading = layer(true);
    const content = createContentLayer({welcome, tabs, onboarding, reading});
    content.setOnboarding(true);
    assert.equal(content.set('tabs'), 'onboarding');
    assert.equal(onboarding.classList.contains('hidden'), false);
    assert.equal(tabs.classList.contains('hidden'), true);
    assert.equal(content.setOnboarding(false), 'tabs');
    content.set('reading');
    content.setOnboarding(true);
    assert.equal(content.setOnboarding(false), 'reading');
    assert.equal(content.set('restore'), 'tabs');
});
