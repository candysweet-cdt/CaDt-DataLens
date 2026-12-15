// 在真实 Chromium 中挂载通用组件；数据与滚动均在临时本地文档内，完全不访问后端。
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const modules = ['./src/core/ui/public.ts', './src/core/theme/theme-model.ts'];
const css = ['styles/tokens.css', 'styles/app.css', 'core/ui/interaction-navigation.css']
    .map(file => readFileSync(new URL('../../src/' + file, import.meta.url), 'utf8')).join('\n');

test('面板切换：单一回调、键盘跳过禁用、双实例 ID 独立、折叠回焦和释放', t => {
    inBrowser(t, modules, async (api, check) => {
        const changes: string[] = [];
        const field = document.createElement('input');
        const items = [
            {label: '甲', value: 'a', content: field},
            {label: '禁用', value: 'b', disabled: true, content: 'B'},
            {label: '丙', value: 'c', content: '<b>纯文本</b>'},
        ];
        const tabs = api.createTabs({items, onChange: (v: string) => changes.push(v)});
        const choice = api.createSegmentedChoice({items, onChange: (v: string) => changes.push(v)});
        const other = api.createTabs({items: [items[2]]});
        document.body.append(tabs.element, choice.element, other.element);
        const key = (node: HTMLElement, key: string) =>
            node.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));
        const buttons = tabs.element.querySelectorAll('[role=tab]');
        const panels = tabs.element.querySelectorAll('[role=tabpanel]');
        check(buttons[0].getAttribute('aria-controls') === panels[0].id && !panels[0].hidden, '内容已关联');
        check(other.element.querySelector('[role=tab]').id !== buttons[0].id, '多实例 ID 不碰撞');
        field.value = 'draft';
        key(buttons[0], 'ArrowRight');
        check(tabs.getValue() === 'c' && document.activeElement === buttons[2] && changes.join() === 'c', '选中及通知');
        check(!panels[2].hidden && !panels[2].querySelector('b') && panels[0].hidden, '安全显示文本');
        buttons[0].click();
        check(!panels[0].hidden && field.value === 'draft' && changes.join() === 'c,a', '草稿保留');
        key(choice.element.querySelector('[role=radio]'), 'End');
        check(choice.getValue() === 'c' && changes.join() === 'c,a,c', '分段回调');
        check(!choice.setValue('b') && !choice.setValue('missing'), '不可选择的值不生效');
        const nested = document.createElement('button');
        const accordion = api.createAccordion({items: [{...items[0], content: nested, expanded: true}, ...items.slice(1)]});
        document.body.append(accordion.element);
        const titles = accordion.element.querySelectorAll('h3 > button');
        const region = accordion.element.querySelector('[role=region]');
        nested.focus();
        check(accordion.setExpanded('a', false) && region.inert && document.activeElement === titles[0], '折叠自含焦点回标题');
        key(titles[0], 'ArrowDown');
        check(document.activeElement === titles[2], '方向键跳过禁用');
        titles[0].click();
        check(!region.inert && titles[0].getAttribute('aria-expanded') === 'true', '重新展开');
        for (const control of [other, choice, tabs, accordion]) {control.dispose(); control.dispose();}
        buttons[2].click();
        titles[0].click();
        check(tabs.getValue() === 'a' && !region.inert && changes.join() === 'c,a,c', '释放后无响应');
    }, css);
});

test('五种局部滚动、浮标：章节跳转、键盘复显、吸附边界、消息跟随及深浅对比', t => {
    inBrowser(t, modules, async (api, check) => {
        const matcher = window.matchMedia;
        window.matchMedia = query => matcher(query.includes('reduced-motion') ? 'all' : query);
        const scroller = document.createElement('div');
        scroller.style.cssText = 'height:120px;width:240px;overflow:auto;overflow-anchor:none';
        document.body.append(scroller);
        const header = document.createElement('header');
        const action = document.createElement('button');
        action.textContent = '操作';
        header.append(action);
        scroller.append(header);
        const sections = ['第一章', '第二章', '第三章'].map(label => {
            const target = document.createElement('section');
            target.style.height = '180px';
            target.textContent = label;
            scroller.append(target);
            return {label, target};
        });
        const sticky = api.attachStickyHeader({scroller, header});
        const spy = api.createScrollSpy({scroller, sections, offset: () => header.offsetHeight});
        const meter = api.createReadingProgress({scroller});
        document.body.append(spy.element, meter.element);
        check(getComputedStyle(header).position === 'sticky' && meter.getPercent() === 0, '初始定位');
        scroller.scrollTop = 80;
        sticky.refresh();
        check(header.classList.contains('ui-nav-compact'), '收缩页眉');
        spy.element.querySelectorAll('button')[1].click();
        spy.refresh();
        meter.refresh();
        check(spy.getIndex() === 1 && meter.getPercent() > 0 && meter.getPercent() < 100, '章节跳转和阅读进度');
        sticky.dispose();
        const hide = api.attachHideOnScroll({scroller, header});
        scroller.scrollTop = scroller.scrollHeight;
        hide.refresh(); meter.refresh(); spy.refresh();
        check(header.classList.contains('ui-nav-away') && spy.getIndex() === 2 && meter.getPercent() === 100, '到底收起');
        action.focus({preventScroll: true});
        check(!header.classList.contains('ui-nav-away'), '标题内控件聚焦自动恢复');
        const gallery = api.createSnapCarousel({slides: ['第一张', '第二张', '第三张']});
        gallery.element.style.width = '200px';
        document.body.append(gallery.element);
        gallery.reel.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight'}));
        gallery.refresh();
        check(gallery.getIndex() === 1 && getComputedStyle(gallery.reel).scrollSnapType.includes('mandatory'), '方向键切换吸附');
        gallery.goTo(2); gallery.refresh();
        check(gallery.element.querySelectorAll('button')[1].disabled, '最后一张禁用前进');
        const marker = api.createNewItemsPill({scroller});
        document.body.append(marker.element);
        scroller.scrollTop = 0;
        marker.append(['旧文继续读', '更多']);
        check(marker.getUnread() === 2 && !marker.button.hidden && scroller.scrollTop === 0, '阅读时不跳到底部');
        function luminance(color: string) {
            const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(v => {
                const c = Number(v) / 255;
                return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
            });
            return .2126 * r + .7152 * g + .0722 * b;
        }
        for (const theme of api.BUILTIN_UI_THEMES) {
            for (const [key, value] of Object.entries(theme.vars)) document.documentElement.style.setProperty(key, String(value));
            const style = getComputedStyle(marker.button);
            const a = luminance(style.color), b = luminance(style.backgroundColor);
            check((Math.max(a,b) + .05) / (Math.min(a,b) + .05) >= 4.5, theme.id + ' 浮标文字对比');
        }
        marker.button.click();
        check(marker.button.hidden && marker.getUnread() === 0 && document.activeElement === scroller, '阅读归位');
        marker.append([sections[0].target.cloneNode(true)]);
        check(marker.button.hidden && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1, '已读继续跟随');
        for (const control of [spy, meter, marker, hide, gallery]) control.dispose();
        check(!header.classList.contains('ui-nav-autohide') && header.isConnected, '归还外部标题');
        check(!marker.element.isConnected && !scroller.hasAttribute('tabindex'), '移除浮标并恢复原滚动容器');
    }, css + '\n*{transition:none!important}');
});

test('翻页：单飞；失败不自动重试；重置和卸载拒绝迟到的异步结果', t => {
    inBrowser(t, modules, async (api, check) => {
        const scroller = document.createElement('div');
        document.body.append(scroller);
        const requests: any[] = [];
        const control = api.createLoadMore({scroller, load: (r: any) => new Promise((resolve, reject) =>
            requests.push({...r, resolve, reject}))});
        document.body.append(control.element);
        const first = control.load();
        control.element.click();
        check(requests.length === 1 && scroller.getAttribute('aria-busy') === 'true', '同一时刻单次请求');
        requests[0].reject(new Error('offline'));
        await first;
        scroller.dispatchEvent(new Event('scroll'));
        check(control.getPhase() === 'error' && requests.length === 1, '出错后只手动重试');
        const retry = control.load();
        requests[1].resolve({nodes: ['A'], cursor: 'next'});
        await retry;
        scroller.dispatchEvent(new Event('scroll'));
        check(requests[2].cursor === 'next', '滚动发送后续游标');
        control.reset('fresh');
        requests[2].resolve({nodes: ['old'], cursor: 'stale'});
        await Promise.resolve();
        check(requests[2].signal.aborted && scroller.textContent === 'A', '重置拒绝过时响应');
        const last = control.load();
        requests[3].resolve({nodes: ['B'], cursor: null});
        await last;
        check(control.getPhase() === 'end' && !await control.load() && scroller.textContent === 'AB', '已到底不重发');
        control.reset();
        const abandoned = control.load();
        control.dispose(); control.dispose();
        requests[4].resolve({nodes: ['stale'], cursor: null});
        check(!await abandoned && requests[4].signal.aborted && scroller.textContent === 'AB', '释放后没有写回');
        check(!scroller.hasAttribute('aria-busy'), '宿主忙状态复原');
    }, css);
});

test('进度交接、骨架快慢路径、按字素续写与减弱动效', t => {
    inBrowser(t, modules, async (api, check) => {
        const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
        const progress = api.createProgressHandoff();
        const skeleton = api.createSkeletonSwap({content: '结果', delay: 40});
        const matcher = window.matchMedia;
        window.matchMedia = query => matcher(query.includes('reduced-motion') ? 'not all' : query);
        const completed: string[] = [];
        const stream = api.createStreamingText({text: '👩‍💻你', interval: 200, onComplete: (s: string) => completed.push(s)});
        document.body.append(progress.element, skeleton.element, stream.element);
        const track = progress.element.querySelector('[role=progressbar]');
        check(!track.hasAttribute('aria-valuenow'), '估算中不伪造数值');
        check(getComputedStyle(track).maskImage !== 'none', '进度条按段切分');
        progress.setPercent(0);
        check(track.getAttribute('aria-valuenow') === '0', '从未知到真实零进度');
        progress.setPercent(35); progress.setPaused(true);
        check(track.getAttribute('aria-valuenow') === '35' && track.getAttribute('aria-valuetext').includes('暂停'), '暂停保留百分比');
        progress.setPercent(null); progress.setPercent(35);
        check(track.getAttribute('aria-valuenow') === '35', '同值重新交接');
        check(stream.element.lastElementChild.textContent === '👩‍💻', '首个字素完整');
        stream.append('好'); stream.finish();
        check(completed.join() === '👩‍💻你好', '追加后一次性完成');
        const height = skeleton.element.offsetHeight;
        skeleton.setLoading(false);
        await wait(60);
        check(skeleton.element.dataset.phase === 'shown' && !skeleton.content.inert, '缓存命中取消骨架');
        skeleton.setLoading(true);
        await wait(60);
        check(skeleton.element.dataset.phase === 'skeleton' && skeleton.content.inert && skeleton.element.offsetHeight === height, '慢加载保留布局');
        window.matchMedia = query => matcher(query.includes('reduced-motion') ? 'all' : query);
        const reduced = api.createStreamingText({text: '直接呈现全文'});
        check(reduced.element.lastElementChild.textContent === '直接呈现全文', '减弱动效立即完成');
        stream.play('ab');
        for (const control of [progress, skeleton, stream, reduced]) control.dispose();
        await wait(240);
        check(completed.length === 1 && !skeleton.content.inert, '销毁后不回调');
    }, css);
});
