// 通过业务公共入口和真实浏览器 DOM 验证数据与手势组件。不打开已安装应用或用户配置。
// 测试事件不是系统输入；指针捕获借测试桩模拟，坐标与动画采用真实布局。
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const modules = ['./src/core/ui/public.ts', './src/core/theme/theme-model.ts'];
const css = ['styles/base', 'styles/tokens', 'styles/app', 'styles/overlay', 'core/ui/interaction-data']
    .map(name => readFileSync(new URL('../../src/' + name + '.css', import.meta.url), 'utf8')).join('\n');

test('拖拽排序：鼠标和触控共享几何；方向键可撤销；只有有效放下才提交', t => {
    inBrowser(t, modules, async (api, check) => {
        const items = ['甲', '乙', '丙', '丁'].map(label => ({id: label, label}));
        const changes = [];
        const order = api.createReorderList({label: '队列', items, onChange: (_, a, b) => changes.push([a, b])});
        document.body.append(order.element);
        const lines = () => Array.from(order.element.querySelectorAll('li') as NodeListOf<HTMLElement>);
        const ids = () => order.getItems().map(r => r.id).join('');
        const grip = lines()[0].querySelector('button');
        const key = (key: string) => grip.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));
        grip.focus();
        key(' '); key('ArrowDown');
        check(lines()[1].style.transform.includes('-'), '相邻项让位');
        key('Escape');
        check(ids() === '甲乙丙丁' && changes.length === 0, '撤销无提交');
        key('Enter'); key('End'); key(' ');
        check(ids() === '乙丙丁甲' && changes[0].join() === '0,3', '空格确认');
        check(document.activeElement === grip, '换位后焦点仍在原把手');
        lines()[3].querySelectorAll('button')[2].click();
        check(changes.length === 1, '末项不能下移');
        lines()[3].querySelectorAll('button')[1].click();
        check(ids() === '乙丙甲丁', '单键上移');
        let captured = -1;
        grip.setPointerCapture = id => { captured = id; };
        grip.hasPointerCapture = id => captured === id;
        grip.releasePointerCapture = () => { captured = -1; };
        const fire = (type: string, clientY: number, pointerId = 2) => grip.dispatchEvent(new PointerEvent(type,
            {clientY, pointerId, bubbles: true, pointerType: 'touch', button: 0, isPrimary: true, cancelable: true}));
        order.element.getAnimations({subtree: true}).forEach(a => a.finish());
        const y = grip.getBoundingClientRect().top + 6;
        fire('pointerdown', y); fire('pointermove', y - 200);
        check(captured === 2 && ids() === '乙丙甲丁', '预览阶段不变更原顺序');
        fire('pointerup', y - 200, 11);
        check(captured === 2 && changes.length === 2, '忽略另一指针');
        fire('pointercancel', y - 200);
        check(captured === -1 && ids() === '乙丙甲丁', '触摸中止');
        fire('pointerdown', y); fire('pointermove', y - 200); fire('pointerup', y - 200);
        check(ids() === '甲乙丙丁' && changes.length === 3, '指针放开仅提交一次');
        fire('pointerdown', y); fire('pointermove', y + 300);
        order.update([items[1]]);
        check(changes.length === 3 && captured === -1 && lines()[0].querySelector('button').disabled, '更新中止拖动，单项禁用');
        let rejected = false;
        try { order.update([items[1], items[1]]); } catch { rejected = true; }
        check(rejected && ids() === '乙' && items.map(item => item.id).join('') === '甲乙丙丁', '重复键拒绝，宿主数组不变');
        order.dispose();
        order.dispose();
        grip.click();
        check(!order.element.isConnected && !order.element.getAnimations({subtree: true}).length, '卸载后无残留');
    }, css);
});

test('长按按需取值，提前松开、拖离与卸载不触发；数值闪记取最后一次增量', t => {
    inBrowser(t, modules, async (api, check) => {
        const wait = (n: number) => new Promise<void>(resolve => setTimeout(resolve, n));
        let count = 0;
        const hold = api.createLongPressPreview({
            label: '预览', preview: () => String(++count) + '<b>', delayMs: 25,
        });
        const flash = api.createValueFlash({label: '速率', value: 100, durationMs: 35});
        document.body.append(hold.element, flash.element);
        const key = (type: string, key = ' ') =>
            hold.button.dispatchEvent(new KeyboardEvent(type, {key, bubbles: true, cancelable: true}));
        let active = -1;
        hold.button.setPointerCapture = id => { active = id; };
        hold.button.hasPointerCapture = id => active === id;
        hold.button.releasePointerCapture = () => { active = -1; };
        const fire = (type: string, x: number) => hold.button.dispatchEvent(new PointerEvent(type,
            {isPrimary: true, pointerId: 1, clientX: x, clientY: 2, button: 0}));
        key('keydown'); key('keyup');
        fire('pointerdown', 2); fire('pointermove', 20);
        check(active === -1, '指针在控件内移出容差后解除捕获');
        key('keydown'); key('keydown', 'Escape');
        key('keydown'); window.dispatchEvent(new Event('blur'));
        await wait(40);
        check(count === 0, '取消不取内容');
        key('keydown');
        await wait(40);
        key('keyup');
        check(count === 1 && hold.element.textContent.includes('1<b>') && !hold.element.querySelector('b'), '安全预览一次');
        fire('pointerdown', 2); await wait(40);
        check(count === 2 && active === -1, '长按时限到达，释放捕获');
        hold.update(() => String(++count));
        check(!hold.element.textContent.includes('1<b>'), '换数据不残留旧预览');
        fire('pointerdown', 2);
        hold.dispose();
        flash.update(120);
        await wait(20);
        flash.update(115);
        await wait(20);
        check(flash.element.dataset.trend === 'down' && flash.element.textContent.includes('−5'), '差值跟随最后一笔');
        await wait(30);
        check(!flash.element.dataset.trend && count === 2, '计时器回收');
        flash.update(NaN); flash.update(400);
        check(!flash.element.dataset.trend && flash.element.textContent.includes('400'), '缺失数据不伪造差值');
        flash.dispose();
        flash.update(500);
        check(!flash.element.textContent.includes('500'), '已释放实例不再刷新');
    }, css);
});

test('标记随行走，三态排序还原；筛选保留节点，键盘和按钮一致', t => {
    inBrowser(t, modules, async (api, check) => {
        const rows = [{id: 'A', v: 12}, {id: 'B', v: 2}, {id: 'C', v: 2}];
        const table = api.createSortableTable({
            label: '排序', rows, keyOf: row => row.id, labelOf: row => row.id,
            columns: [{label: '名称', value: row => row.id}, {label: '数量', value: row => row.v}],
        });
        const grid = api.createFilterGrid({
            label: '分组', items: rows, render: row => '<' + row.id + '>',
            filters: [{label: '全部', value: 'all', test: () => true}, {label: '小', value: 'small', test: row => row.v <= 2}],
        });
        document.body.append(table.element, grid.element);
        const names = () => Array.from(table.table.tBodies[0].rows as HTMLCollectionOf<HTMLTableRowElement>)
            .map(tr => tr.cells[1].textContent).join('');
        const sort = table.element.querySelectorAll('th button')[1];
        const marker = table.element.querySelector('tbody button');
        marker.click(); sort.click();
        check(names() === 'BCA' && marker === table.table.rows[3].querySelector('button') &&
            marker.getAttribute('aria-pressed') === 'true', '稳定升序，同值按输入顺序保留');
        sort.click();
        check(names() === 'ABC' && sort.parentElement.getAttribute('aria-sort') === 'descending', '降序');
        sort.click();
        check(names() === 'ABC' && !sort.parentElement.hasAttribute('aria-sort'), '还原');
        table.update([rows[2], rows[0]]);
        check(table.getMarked() === 'A' && names() === 'CA', '按键保留标记');
        table.update([]);
        check(!table.getMarked() && !names(), '删除标记行和空数据');
        const cards = grid.element.querySelectorAll('.ui-dx-card');
        const buttons = grid.element.querySelectorAll('[role=radio]');
        buttons[0].focus();
        buttons[0].dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true}));
        check(grid.getValue() === 'small' && cards[0].hidden && !cards[1].hidden, '键盘选择触发过滤');
        buttons[0].click();
        check(cards[0].isConnected && !cards[0].hidden && !cards[0].children.length, '原卡片恢复，字符串非 HTML');
        grid.select('small');
        grid.update(rows.slice(0, 1));
        check(!grid.element.querySelector('.ui-dx-card:not([hidden])'), '刷新沿用筛选条件');
        grid.dispose(); table.dispose();
        check(!grid.element.isConnected && !table.element.isConnected, '移除节点');
    }, css);
});

test('真实深浅令牌：仪表统一阈值，热图窄屏不挤压，末列和空集能恢复', t => {
    inBrowser(t, modules, async (api, check) => {
        for (const theme of api.BUILTIN_UI_THEMES) {
            for (const [name, value] of Object.entries(theme.vars)) document.documentElement.style.setProperty(name, String(value));
            const area = document.createElement('section');
            area.style.width = '230px';
            document.body.append(area);
            const ring = api.createQuotaRing({label: '容量', max: 200, value: 0});
            const meter = api.createSegmentMeter({label: '工时', max: 200, value: 0, segments: 10});
            const samples = Array.from({length: 118}, (_, i) => ({label: 'D' + i, count: i}));
            const heat = api.createHeatCells({label: '记录', cells: samples});
            area.append(ring.element, meter.element, heat.element);
            for (const c of [ring, meter]) {
                check(c.element.dataset.band === 'normal', '初始正常');
                c.update(140); check(c.element.dataset.band === 'warn', '提醒阈值');
                c.update(180); check(c.element.dataset.band === 'critical', '临界阈值');
                c.update(212);
                check(c.element.querySelector('[role=meter]').getAttribute('aria-valuenow') === '200' &&
                    c.element.textContent.includes('超出 12'), '越界图形钳制且如实显示超额');
            }
            check(meter.element.querySelectorAll('.is-on').length === 10, '分段填充');
            check(getComputedStyle(ring.element.querySelector('circle:last-child')).stroke !== 'none', '环形颜色生效');
            const buttons = heat.element.querySelectorAll('button');
            check(buttons[0].offsetWidth >= 16 && buttons[117].tabIndex === 0, '热图保持网格大小');
            const move = (key: string) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true}));
            buttons[117].focus();
            move('Home'); move('ArrowRight'); move('ArrowDown');
            check(document.activeElement === buttons[8], '跨周换天');
            move('End');
            check(document.activeElement === buttons[117], '末列不满也能跳转');
            check(area.scrollWidth <= area.clientWidth + 1, theme.id + ' 窄栏不外溢');
            heat.update([]); heat.update([samples[0]]);
            check(heat.element.querySelector('button').tabIndex === 0, '空集恢复');
            for (const c of [ring, meter, heat]) c.dispose();
            area.remove();
        }
    }, css);
});
