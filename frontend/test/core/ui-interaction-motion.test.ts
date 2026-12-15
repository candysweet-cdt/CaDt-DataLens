// UI motion regression suite. The shared Chromium harness forbids image loads; inject decode
// completion explicitly to verify sequencing without network, credentials or user documents.
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const css = ['styles/base.css', 'styles/tokens.css', 'styles/app.css', 'styles/settings.css', 'core/ui/interaction-motion.css']
    .map(file => readFileSync(new URL('../../src/' + file, import.meta.url), 'utf8')).join('\n');
const modules = ['./src/core/ui/interaction-motion.ts', './src/core/ui/overlay-stack.ts', './src/core/theme/theme-model.ts'];

test('灯箱：从原处飞出、反向、Esc 退栈、重入、焦点、缩放及销毁', t => {
    inBrowser(t, modules, async (api, check) => {
        const {createFlightLightbox, overlayStack} = api;
        overlayStack.install(window);
        const trigger = document.createElement('button');
        const thumb = document.createElement('img');
        thumb.style.cssText = 'display:block;width:100px;height:65px;object-fit:cover';
        Object.defineProperties(thumb, {naturalWidth: {value: 300}, naturalHeight: {value: 150}});
        trigger.append(thumb);
        document.body.append(trigger);
        const images = [{src: 'about:blank#one', alt: '甲', thumbnail: thumb}, {src: 'about:blank#two', alt: '乙'}];
        const viewer = createFlightLightbox({images});
        trigger.focus();
        viewer.open(0, trigger);
        check(viewer.isOpen() && overlayStack.size() === 1, '打开只占一个栈位');
        const layer = viewer.element.querySelector('.ui-flight-layer');
        if (viewer.element.dataset.phase === 'opening') {
            check(!layer.hidden && thumb.hasAttribute('data-ui-flight-origin'), '飞行时原图只显示一次');
            check(layer.parentNode === viewer.element, '克隆层不经舞台裁剪');
            viewer.close();
            check(viewer.element.dataset.phase === 'closing', '开启动画可直接反向');
        }
        viewer.open(0, trigger);
        viewer.dispose();
        check(!viewer.element.isConnected && !thumb.hasAttribute('data-ui-flight-origin') && !overlayStack.size(), '销毁清除克隆和弹层');
        let closes = 0;
        const box = createFlightLightbox({images, reducedMotion: true, onClose: () => ++closes});
        const key = (key: string, shiftKey = false) => document.activeElement.dispatchEvent(
            new KeyboardEvent('keydown', {key, shiftKey, bubbles: true, cancelable: true}));
        box.open(0, trigger);
        const frame = box.element.querySelector('.ui-flight-stage');
        check(box.element.open && document.activeElement === frame, '初始焦点进入画面');
        key('Tab', true);
        check(document.activeElement.getAttribute('aria-label') === '关闭', '反向循环');
        key('Tab');
        check(document.activeElement === frame, '正向循环');
        key('+');
        check(box.element.querySelector('output').textContent === '150%', '放大');
        key('ArrowLeft');
        check(box.index === 1 && frame.querySelector('img').alt === '乙' &&
            box.element.querySelector('output').textContent === '100%', '切图重置缩放');
        key('Escape');
        check(!box.isOpen() && !overlayStack.size() && closes === 1 && document.activeElement === trigger, 'Esc 还原焦点且只关闭一次');
        box.open(1, trigger);
        await new Promise(resolve => setTimeout(resolve, 30));
        check(box.isOpen() && overlayStack.size() === 1, '前一次原生 close 事件不能关新图');
        box.dispose();
        box.open();
        check(!overlayStack.size() && !box.element.isConnected, '销毁后不能重新打开');
    }, css);
});

test('展开全文、文字渐显、标识带：多实例、输入安全、减弱动效、多主题', t => {
    inBrowser(t, modules, async (api, check) => {
        const {createShowMore, createTextReveal, createLogoMarquee, BUILTIN_UI_THEMES} = api;
        for (const theme of BUILTIN_UI_THEMES.filter(t => t.id === 'dark' || t.id === 'light')) {
            for (const [key, value] of Object.entries(theme.vars)) document.documentElement.style.setProperty(key, String(value));
            const text = '<script>原文</script>' + '海潮'.repeat(90);
            const more = createShowMore({content: text, lines: 2, reducedMotion: true});
            const short = createShowMore({content: '一行'});
            more.element.style.width = '160px';
            document.body.append(more.element, short.element);
            more.refresh(); short.refresh();
            check(!more.button.hidden && short.button.hidden, '短文本不出现展开钮');
            check(!more.element.querySelector('script') && more.button.getAttribute('aria-controls') !==
                short.button.getAttribute('aria-controls'), '文本安全且多实例 id 独立');
            const before = more.element.offsetHeight;
            more.button.click();
            check(more.element.offsetHeight > before && more.expanded, '展开可见内容');
            more.button.click();
            check(more.element.offsetHeight === before && !more.expanded, '反向折叠');
            more.setContent('已缩短');
            check(more.button.hidden, '复用时重新测量');
            const label = createTextReveal({text: 'A👩‍💻B', reducedMotion: true});
            document.body.append(label.element);
            const runs = label.element.querySelector('.ui-text-reveal-visual');
            check(runs.children.length === 3 && !runs.getAnimations({subtree: true}).length, '完整字素及静态模式');
            label.setText(['第', '二次']); label.replay();
            check(runs.children.length === 2 && runs.textContent === '第二次', '分段更新');
            const band = createLogoMarquee({items: ['a','b'], label: '标识', reducedMotion: true});
            document.body.append(band.element);
            check(getComputedStyle(band.frame).overflowX === 'auto' && getComputedStyle(band.button).display === 'none', '减弱动效改手动滚动');
            band.setItems(['c']); band.setPaused(true);
            check(band.paused && band.frame.querySelector('[aria-hidden]').textContent === 'c', '重复项不可重复朗读');
            for (const instance of [more, short, label, band]) { instance.dispose(); check(!instance.element.isConnected, '移除节点'); }
        }
    }, css);
});

test('渐进载图：旧图迟到、占位替换、解码失败和销毁中止', t => {
    inBrowser(t, modules, async (api, check) => {
        const pending = [];
        HTMLImageElement.prototype.decode = function() {
            return new Promise<void>((resolve, reject) => pending.push({resolve, reject}));
        };
        const output = [];
        const pic = api.createProgressiveImage({src: 'about:blank#a', alt: 'a', placeholder: 'about:blank#p',
            reducedMotion: true, onStateChange: state => output.push(state)});
        document.body.append(pic.element);
        check(!!pic.element.querySelector('.ui-progressive-low') && pic.state === 'loading', '加载占位');
        pic.setSource({src: 'about:blank#b', alt: 'b'});
        pending[1].resolve(); await Promise.resolve(); pending[0].resolve(); await Promise.resolve();
        check(pic.state === 'ready' && pic.element.querySelector('img').src.endsWith('#b') &&
            output.join() === 'loading,loading,ready', '只显示最新请求');
        pic.setSource({src: 'about:blank#bad', alt: '损坏'});
        pending[2].reject(); await Promise.resolve();
        check(pic.state === 'error' && pic.element.getAttribute('aria-busy') === 'false', '错误提示');
        pic.setSource({src: 'about:blank#late', alt: '迟到'});
        pic.dispose(); pending[3].resolve(); await Promise.resolve();
        check(output.at(-1) === 'loading' && !pic.element.children.length, '卸载后不写回');
    }, css);
});

test('刻度与筛选：跨零吸附、迟滞、键盘微调、重置和手势中止', t => {
    inBrowser(t, modules, async (api, check) => {
        const updates = [], commits = [];
        const s = api.createDetentSlider({label: '偏移', min: -50, max: 50, stops: [0, -10, 10], snap: 2, release: 4,
            onInput: v => updates.push(v), onChange: v => commits.push(v)});
        document.body.append(s.element);
        const input = (v: number) => { s.control.value = String(v); s.control.dispatchEvent(new Event('input')); };
        const ptr = (type: string) => new PointerEvent(type, {isPrimary: true, pointerId: 42, button: 0, bubbles: true});
        s.control.dispatchEvent(ptr('pointerdown'));
        input(-9); input(-7); input(-1); input(3); input(5);
        s.control.dispatchEvent(ptr('pointerup'));
        input(1);
        check(updates.join() === '-10,-10,0,0,5,1', '拖动有迟滞，键盘不吸附');
        s.setValue(35);
        check(!commits.length && updates.length === 6, '程序写入静默');
        s.element.querySelector('button').click();
        check(commits.join() === '-10' && s.value === -10, '点击刻度只提交一次');
        s.setDisabled(true);
        check(s.control.disabled && !s.element.querySelector('button:enabled'), '刻度按钮同步禁用');
        s.dispose();
        const fractional = api.createDetentSlider({label: '比率', min: 0, max: 1, stops: [0, .5, 1], value: .5});
        check(fractional.value === .5, '不丢失小数刻度初值');
        fractional.dispose();
        let finishes = 0;
        const nested = api.createSwipeDeck({items: [1, 2], render: String, reducedMotion: true,
            onDecision: (_, __, at) => { if (!at) nested.decide(false); }, onComplete: () => ++finishes});
        nested.decide(true);
        check(finishes === 1, '回调立即提交后续项时整轮只结算一次');
        nested.dispose();
        const completed = [], decisions = [];
        const deck = api.createSwipeDeck({items: [1, 2], render: v => String(v), reducedMotion: true,
            onDecision: (v, yes) => decisions.push([v, yes]), onComplete: kept => completed.push(kept)});
        document.body.append(deck.element);
        deck.card.focus();
        deck.card.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight'}));
        deck.decide(false); deck.decide(true);
        check(decisions.length === 2 && completed.length === 1 && completed[0].join() === '1', '只提交两个决定、完成一次');
        deck.reset([3]);
        check(!deck.index && !deck.kept.length && deck.card.textContent === '3', '复用同一实例');
        deck.dispose();
        const busy = api.createSwipeDeck({items: [1,2], render: String, onDecision: () => decisions.push('stale')});
        document.body.append(busy.element);
        busy.decide(false);
        const count = decisions.length;
        busy.reset([9]);
        await Promise.resolve();
        check(decisions.length === count && busy.index === 0, '重置时废弃未完成的动画');
        busy.dispose();
    }, css);
});
