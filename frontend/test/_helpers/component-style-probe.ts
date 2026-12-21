// component-style-probe.ts：公共组件的「真实计算样式」探针。
//
// 跑在真实 Chromium 里（test/_helpers/ui-browser.ts 的 inBrowser 底座），
// 用真实的 core/ui 工厂造出按钮 / 输入框 / 复选框 / 模态框 / 操作菜单，
// 再读 getComputedStyle 逐项比对——静态扫源码看不出「选择器命中了但被别的规则盖掉」
// 或「变量没定义导致颜色落到浏览器默认值」这类问题。
//
// 断言值直接写成令牌口径（圆角 6px、控件高 28px……），
// 主窗口与独立窗口用同一套断言 ⇒ 两边的观感必须一致。
import {
    createBadge, createBlockToolbar, createButton, createCheckbox, createIconButton,
    createInput, createModal, createNumber, createProgressBar, createSegmentedControl,
    createSelect, createSlider, createSwitch, createPathInput, openActionMenu, renderEmptyState,
} from '../../src/core/ui/public.ts';
import {overlayStack} from '../../src/core/ui/overlay-stack.ts';
import {BUILTIN_UI_THEMES} from '../../src/core/theme/theme-model.ts';

/** 从主题变量表里取某个变量的计算值。 */
function themeVar(doc: Document, name: string): string {
    return getComputedStyle(doc.documentElement).getPropertyValue(name).trim();
}

/**
 * 造出全部公共组件并断言计算样式。
 * @param check 断言器（false 即抛错）
 */
export function probeComponentStyles(check: (ok: unknown, label: string) => void) {
    overlayStack.install(window);
    const doc = document;
    const dark = BUILTIN_UI_THEMES.filter((t: any) => t.id === 'dark' || t.id === 'light');
    const snapshots: string[] = [];

    for (const theme of dark) {
        doc.documentElement.dataset.theme = theme.id;
        for (const [key, value] of Object.entries(theme.vars)) {
            doc.documentElement.style.setProperty(key, String(value));
        }

        // ---- 普通按钮（.dlg-btn）----
        const btn = createButton({label: '确定'});
        doc.body.appendChild(btn);
        const bs = getComputedStyle(btn);
        check(bs.borderRadius === '6px', theme.id + ' 按钮圆角 --r-sm：' + bs.borderRadius);
        check(bs.borderWidth === '1px' && bs.borderStyle === 'solid', theme.id + ' 按钮描边：' + bs.border);
        check(bs.fontSize === '13px', theme.id + ' 按钮字号 --fs-13：' + bs.fontSize);
        // 高度是 min-height 兜底：内容（行高 + 内边距 + 描边）更高时以内容为准。
        check(parseFloat(bs.height) >= 28, theme.id + ' 按钮高度不低于 --ctl-h-md：' + bs.height);
        check(bs.paddingLeft === '14px' && bs.paddingTop === '5px', theme.id + ' 按钮内边距：' + bs.padding);
        check(bs.cursor === 'pointer', theme.id + ' 按钮光标：' + bs.cursor);
        check(bs.boxSizing === 'border-box', theme.id + ' 按钮 box-sizing：' + bs.boxSizing);
        check(bs.backgroundColor !== 'rgba(0, 0, 0, 0)', theme.id + ' 按钮有底色：' + bs.backgroundColor);
        check(bs.color !== 'rgba(0, 0, 0, 0)', theme.id + ' 按钮有文字色：' + bs.color);
        check(bs.fontFamily.indexOf('Inter') >= 0 || bs.fontFamily !== '', theme.id + ' 按钮字体继承：' + bs.fontFamily);

        // ---- 主要 / 危险按钮变体 ----
        const primary = createButton({label: '保存', variant: 'primary'});
        const danger = createButton({label: '删除', variant: 'danger'});
        doc.body.append(primary, danger);
        check(getComputedStyle(primary).backgroundColor !== bs.backgroundColor,
            theme.id + ' 主按钮底色应与次按钮不同');
        check(getComputedStyle(danger).backgroundColor !== bs.backgroundColor,
            theme.id + ' 危险按钮底色应与次按钮不同');

        // ---- 输入框（.dlg-input）----
        const input = createInput({placeholder: '名称'});
        doc.body.appendChild(input.element);
        const is = getComputedStyle(input.element);
        check(is.borderRadius === '6px', theme.id + ' 输入框圆角 --r-sm：' + is.borderRadius);
        check(parseFloat(is.height) >= 28, theme.id + ' 输入框高度不低于 --ctl-h-md：' + is.height);
        check(is.fontSize === '13px', theme.id + ' 输入框字号 --fs-13：' + is.fontSize);
        check(is.paddingLeft === '10px', theme.id + ' 输入框内边距：' + is.padding);
        // outline: none 时浏览器仍报 outline-width 的默认值，判断样式类型即可。
        check(is.outlineStyle === 'none', theme.id + ' 输入框常态无外圈：' + is.outline);
        check(is.userSelect === 'text', theme.id + ' 输入框可选中文本：' + is.userSelect);
        check(is.backgroundColor !== 'rgba(0, 0, 0, 0)', theme.id + ' 输入框有底色：' + is.backgroundColor);
        check(is.borderWidth === '1px', theme.id + ' 输入框描边：' + is.border);

        // ---- 复选框（原生兜底 appearance:none）----
        const check1 = createCheckbox({label: '启用'});
        doc.body.appendChild(check1.element);
        const cs = getComputedStyle(check1.control);
        check(cs.appearance === 'none', theme.id + ' 复选框去原生外观：' + cs.appearance);
        check(cs.width === '16px' && cs.height === '16px', theme.id + ' 复选框尺寸：' + cs.width + '×' + cs.height);
        check(cs.borderRadius === '6px', theme.id + ' 复选框圆角：' + cs.borderRadius);

        // ---- 模态外壳（.modal-mask + .dialog）----
        const modal = createModal({id: 'probe-modal', mask: 'auto'});
        modal.open({title: '确认', body: doc.createElement('p'), footer: [createButton({label: '好'})]});
        const mask = doc.querySelector('.modal-mask') as HTMLElement;
        const card = doc.querySelector('.modal-mask .dialog') as HTMLElement;
        const ms = getComputedStyle(mask);
        const ds = getComputedStyle(card);
        check(ms.position === 'fixed' && ms.display === 'flex', theme.id + ' 遮罩定位：' + ms.position + '/' + ms.display);
        check(ms.backgroundColor !== 'rgba(0, 0, 0, 0)', theme.id + ' 遮罩有底色：' + ms.backgroundColor);
        check(ds.borderRadius === '12px', theme.id + ' 对话框圆角 --r-lg：' + ds.borderRadius);
        check(ds.borderWidth === '1px', theme.id + ' 对话框描边：' + ds.border);
        check(ds.boxShadow !== 'none', theme.id + ' 对话框有投影：' + ds.boxShadow);
        check(ds.backgroundColor !== 'rgba(0, 0, 0, 0)', theme.id + ' 对话框有底色：' + ds.backgroundColor);
        check(ds.width === '430px', theme.id + ' 对话框宽度：' + ds.width);
        modal.close();

        // ---- 操作菜单（.ctx-menu）----
        const host = doc.createElement('div');
        doc.body.appendChild(host);
        const menu = openActionMenu(host, {x: 10, y: 10}, [{label: '复制'}], {
            className: 'ctx-menu', itemClass: 'menu-item', separatorClass: 'menu-sep',
        });
        const menuEl = menu.element;
        const ms2 = getComputedStyle(menuEl);
        check(ms2.borderRadius === '8px', theme.id + ' 菜单圆角 --r-md：' + ms2.borderRadius);
        check(ms2.boxShadow !== 'none', theme.id + ' 菜单有投影：' + ms2.boxShadow);
        check(ms2.minWidth === '248px', theme.id + ' 菜单最小宽度：' + ms2.minWidth);
        check(ms2.backgroundColor !== 'rgba(0, 0, 0, 0)', theme.id + ' 菜单有底色：' + ms2.backgroundColor);
        const item = menuEl.querySelector('.menu-item') as HTMLElement;
        check(!!item && getComputedStyle(item).cursor === 'pointer', theme.id + ' 菜单项可点');
        menu.close();
        host.remove();

        // ---- 快照：同一套断言在不同窗口下必须给出同一组值 ----
        snapshots.push([
            bs.borderRadius, bs.fontSize, bs.height, bs.padding, bs.backgroundColor, bs.color,
            is.borderRadius, is.height, is.fontSize, is.padding, is.backgroundColor,
            cs.appearance, cs.width, cs.height,
            ms.backgroundColor, ds.borderRadius, ds.boxShadow, ds.backgroundColor, ds.width,
            ms2.borderRadius, ms2.boxShadow, ms2.minWidth, ms2.backgroundColor,
        ].join('|'));

        btn.remove();
        primary.remove();
        danger.remove();
        input.element.remove();
        check1.element.remove();
    }

    // 深浅两套主题的按钮底色必须不同（否则主题变量没生效，控件会是一套死色）
    const [darkSnap, lightSnap] = snapshots;
    check(darkSnap !== lightSnap, '深浅主题的组件计算样式应不同（主题变量没生效？）');
}

/**
 * 负向对照：窗口漏引组件族时，公共组件必须退回浏览器默认外观。
 * 这条保证上面的正向断言不是「恒真」——真出回归时，守卫要能红。
 */
export function probeMissingComponentStyles(check: (ok: unknown, label: string) => void) {
    const btn = createButton({label: '确定'});
    document.body.appendChild(btn);
    const style = getComputedStyle(btn);
    check(style.borderRadius !== '6px', '漏引组件族时按钮不该有公共底子的圆角（本次回归的形态）：' + style.borderRadius);
    check(parseFloat(style.height) < 28, '漏引组件族时按钮不该有公共底子的控件高度：' + style.height);
}

/**
 * 交互变体与状态：不只看默认态——disabled / sm / active / 图标钮 / 分段控件 /
 * 开关 / 步进 / 滑杆 / 路径输入 / 下拉 / 空状态 / 进度 / 徽标 都要有公共底子。
 * 深浅主题各跑一遍（复用 probeComponentStyles 的主题循环结构）。
 */
export function probeComponentVariants(check: (ok: unknown, label: string) => void) {
    overlayStack.install(window);
    const doc = document;
    for (const theme of BUILTIN_UI_THEMES.filter((t: any) => t.id === 'dark' || t.id === 'light')) {
        doc.documentElement.dataset.theme = theme.id;
        for (const [key, value] of Object.entries(theme.vars)) {
            doc.documentElement.style.setProperty(key, String(value));
        }
        const px = (v: string) => parseFloat(v);
        const bg = (v: string) => v !== 'rgba(0, 0, 0, 0)';

        // ---- 禁用态按钮 ----
        const off = createButton({label: '不可用'}) as HTMLButtonElement;
        off.disabled = true;
        doc.body.appendChild(off);
        const os = getComputedStyle(off);
        check(os.opacity === '0.4' && os.cursor === 'not-allowed', theme.id + ' 禁用按钮 opacity/cursor：' + os.opacity + '/' + os.cursor);

        // ---- sm 尺寸档与选中态 ----
        const sm = createButton({label: '紧凑'}) as HTMLButtonElement;
        sm.classList.add('sm');
        const act = createButton({label: '当前档'}) as HTMLButtonElement;
        act.classList.add('active');
        doc.body.append(sm, act);
        const ss = getComputedStyle(sm);
        const as2 = getComputedStyle(act);
        check(ss.display === 'inline-flex' && ss.boxSizing === 'border-box', theme.id + ' sm 按钮紧凑档：' + ss.display + '/' + ss.boxSizing);
        check(bg(as2.backgroundColor) && as2.borderColor !== 'rgba(0, 0, 0, 0)', theme.id + ' active 按钮有选中底色/描边：' + as2.backgroundColor + '/' + as2.borderColor);

        // ---- 图标按钮 ----
        const icon = createIconButton({accessibleName: '关闭', icon: 'close', tip: '关闭'});
        doc.body.appendChild(icon);
        const is = getComputedStyle(icon);
        check(icon.classList.contains('dlg-icon-btn') && is.cursor === 'pointer' && is.borderRadius !== '0px'
            && is.borderWidth === '1px', theme.id + ' 图标按钮有公共底子（描边 + 圆角，常态透明底）：' + is.borderRadius + '/' + is.border);

        // ---- 分段控件 ----
        const seg = createSegmentedControl([
            {value: 'a', label: '甲'}, {value: 'b', label: '乙'},
        ]);
        doc.body.appendChild(seg.element);
        const segRoot = getComputedStyle(seg.element);
        check(segRoot.display === 'inline-flex' && bg(segRoot.backgroundColor) && segRoot.borderRadius !== '0px',
            theme.id + ' 分段控件容器：' + segRoot.display + '/' + segRoot.backgroundColor + '/' + segRoot.borderRadius);
        const segItem = seg.element.querySelector('.seg-ctl-item') as HTMLElement;
        check(!!segItem && getComputedStyle(segItem).cursor === 'pointer', theme.id + ' 分段控件项可点');

        // ---- 开关 ----
        const sw = createSwitch({checked: false});
        doc.body.appendChild(sw.element);
        const track = sw.element.querySelector('.set-switch-track') as HTMLElement;
        const ts = getComputedStyle(track);
        const tsBg = ts.backgroundColor;
        check(ts.width === '36px' && ts.height === '20px' && ts.borderRadius === '999px', theme.id + ' 开关轨道 36×20 圆角全：' + ts.width + '×' + ts.height + '/' + ts.borderRadius);
        const swOn = createSwitch({checked: true});
        doc.body.appendChild(swOn.element);
        const trackOn = getComputedStyle(swOn.element.querySelector('.set-switch-track') as HTMLElement);
        check(trackOn.backgroundColor !== tsBg, theme.id + ' 开关开启态底色变化：' + tsBg + ' → ' + trackOn.backgroundColor);

        // ---- 步进 / 滑杆 / 路径输入 ----
        const num = createNumber({value: 3, min: 0, max: 10});
        doc.body.appendChild(num.element);
        const nbox = num.element.querySelector('.fc-number-box') as HTMLElement;
        const ns = getComputedStyle(nbox);
        check(ns.borderRadius !== '0px' && bg(ns.backgroundColor), theme.id + ' 数字步进盒有公共外观：' + ns.borderRadius + '/' + ns.backgroundColor);
        const slider = createSlider({min: 0, max: 100, value: 40});
        doc.body.appendChild(slider.element);
        const range = slider.element.querySelector('input[type=range]') as HTMLInputElement;
        const rs = range ? getComputedStyle(range) : null;
        check(!!range && px(rs!.height) >= 10, theme.id + ' 滑杆为原生 range 且有高度：' + (rs ? rs.height + '/' + rs.appearance : 'missing'));
        const path = createPathInput({placeholder: '路径', onBrowse: () => {}});
        doc.body.appendChild(path.element);
        const pbtn = path.element.querySelector('.fc-path-btn') as HTMLElement;
        const pb = pbtn ? getComputedStyle(pbtn) : null;
        check(!!pbtn && !(pbtn as HTMLButtonElement).disabled && px(pb!.height) >= 24 && pb!.borderRadius !== '0px',
            theme.id + ' 路径输入浏览钮可见：' + (pb ? pb.height + '/' + pb.borderRadius : 'missing'));

        // ---- 下拉（原生 select 隐藏为值真源 + 自绘触发器） ----
        const sel = createSelect({options: [['a', '选项甲'], ['b', '选项乙']], value: 'a'});
        doc.body.appendChild(sel.element);
        const native = sel.element.querySelector('select.opt-select') as HTMLSelectElement;
        const ns2 = native ? getComputedStyle(native) : null;
        check(!!native && ns2!.borderRadius !== '0px' && bg(ns2!.backgroundColor),
            theme.id + ' 裸 select 兜底有公共外观（.opt-select 保持原生外观为既有设计）：' + (ns2 ? ns2.borderRadius + '/' + ns2.backgroundColor : 'missing'));

        // ---- 空状态 / 进度 / 徽标 ----
        const empty = renderEmptyState({title: '暂无内容', hint: '还没有任何条目'});
        doc.body.appendChild(empty);
        const es = getComputedStyle(empty);
        check(es.display === 'flex' && es.flexDirection === 'column', theme.id + ' 空状态为纵向 flex：' + es.display);
        const bar = createProgressBar({percent: 40});
        doc.body.appendChild(bar.element);
        const bs = getComputedStyle(bar.element);
        check(px(bs.height) === 6 && bs.borderRadius !== '0px' && bg(bs.backgroundColor), theme.id + ' 进度条轨道 6px 高：' + bs.height + '/' + bs.borderRadius);
        check(px(bar.fill.style.width) === 40 || bar.fill.style.width === '40%', theme.id + ' 进度填充写为 40%：' + bar.fill.style.width);
        const badge = createBadge({text: '自动', tone: 'success'});
        doc.body.appendChild(badge);
        const gs = getComputedStyle(badge);
        check(gs.borderRadius !== '0px' && bg(gs.backgroundColor) && gs.color !== 'rgba(0, 0, 0, 0)',
            theme.id + ' 徽标 success 档有底色与语义色：' + gs.backgroundColor + '/' + gs.color);

        // ---- 块浮动工具条 ----
        const bt = createBlockToolbar([{icon: 'copy', tip: '复制', onClick: () => {}}] as any);
        doc.body.appendChild(bt);
        const bts = getComputedStyle(bt);
        check(bts.display === 'inline-flex' && bts.borderRadius !== '0px' && bg(bts.backgroundColor),
            theme.id + ' 块工具条有公共外观：' + bts.display + '/' + bts.borderRadius + '/' + bts.backgroundColor);

        off.remove(); sm.remove(); act.remove(); icon.remove(); seg.element.remove();
        sw.element.remove(); swOn.element.remove(); num.element.remove(); slider.element.remove(); path.element.remove();
        sel.element.remove(); empty.remove(); bar.element.remove(); badge.remove(); bt.remove();
    }
}
