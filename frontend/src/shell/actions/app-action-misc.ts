// shell/app-action-misc.ts：app_control 杂项动作（main.js 拆分 MB7h）。
// flash / refresh_explorer / reveal_in_explorer / type_text / press_key / click / screenshot
// 七个 case 的执行体，从 runAppAction 的 switch 迁入。type_text / press_key / click 仅完全权限档
// （ctx.scope 判定），与迁移前逐字一致。
type AnyFn = (...args: any[]) => any;
type AppMiscDeps = {
    flash: AnyFn; currentRoot: () => string; appActionWorkspacePath: AnyFn; toggleSidebar: AnyFn;
    switchSidebarView: AnyFn; appActionEditableTarget: AnyFn; comboSpecFromText: AnyFn;
    appActionDispatchKey: AnyFn; appActionDispatchClick: AnyFn; appActionDescribeNode: AnyFn;
    explorer: () => any; file: () => any; settings: () => Record<string, any>; backend: () => any;
    APP_SCREENSHOT_AREAS: Record<string, any>;
};

export function createAppMiscActions(deps: AppMiscDeps): Record<string, (p: any, ctx: any) => any> {
    return {
        flash: (p, ctx) => {
            const message = String(p.message || '').trim();
            if (!message) throw new Error('flash 需要 message');
            deps.flash(message, !!p.isError);
            return {shown: true};
        },
        refresh_explorer: (p, ctx) => {
            if (deps.explorer() && deps.explorer().refresh) deps.explorer().refresh();
            return {refreshed: true};
        },
        reveal_in_explorer: async (p, ctx) => {
            // 在文件树里展开并选中指定路径（缺省当前活动文件）
            if (!deps.explorer() || typeof deps.explorer().revealPath !== 'function') throw new Error('文件树未初始化');
            const raw = String(p.path || '').trim() || (deps.file() && deps.file().path) || '';
            if (!raw) throw new Error('reveal_in_explorer 需要 path（当前没有活动文件）');
            if (!deps.currentRoot()) throw new Error('没有打开工作区');
            const target = deps.appActionWorkspacePath(raw);
            if (!deps.settings().showSidebar) deps.toggleSidebar(true);
            deps.switchSidebarView('files');
            if (typeof deps.explorer().setMode === 'function') deps.explorer().setMode('tree', false);
            // revealPath 自己会建树并对沿途逐层强制重读（新建的文件/目录也能找到），
            // 不再先全量 refresh —— 那会把用户已展开的目录全部折叠。
            const ok = await deps.explorer().revealPath(target);
            if (!ok) throw new Error('文件树展开失败：路径不在当前工作区或列表未加载：' + target);
            return {revealed: target};
        },
        type_text: (p, ctx) => {
            // 模拟键盘输入（仅完全权限档）：输入到焦点元素或 target 选择器匹配的输入框
            if (ctx.scope !== 'full') throw new Error('type_text 需要「完全权限」权限档');
            const text = String(p.text == null ? '' : p.text);
            if (!text) throw new Error('type_text 需要 text');
            const target = deps.appActionEditableTarget(p.target);
            if (!target) throw new Error('找不到可输入目标：先聚焦输入框，或用 target 传选择器');
            target.focus();
            let ok = false;
            try {
                ok = document.execCommand('insertText', false, text);
            } catch (e) {}
            if (!ok) {
                if (typeof target.selectionStart === 'number') {
                    target.setRangeText(text, target.selectionStart, target.selectionEnd, 'end');
                } else {
                    target.value += text;
                }
                target.dispatchEvent(new Event('input', {bubbles: true}));
            }
            return {typed: text.length, target: target.id || target.name || 'activeElement'};
        },
        press_key: (p, ctx) => {
            // 模拟按键 / 组合键（仅完全权限档）：派发 keydown/keyup 并冒泡，可触发全局快捷键、对话框确认、Esc 关闭等
            if (ctx.scope !== 'full') throw new Error('press_key 需要「完全权限」权限档');
            const rawKey = String(p.key || '').trim();
            if (!rawKey) throw new Error('press_key 需要 key（如 Enter / Escape / F3 / a / Ctrl+Shift+P）');
            const spec = deps.comboSpecFromText(rawKey);
            if (!spec.ok) throw new Error(spec.error + '；收到的组合串：' + rawKey);
            const target = deps.appActionEditableTarget(p.target, true) || document.activeElement || document.body;
            target.focus && target.focus();
            deps.appActionDispatchKey(target, spec);
            return {
                dispatched: spec.combo,
                key: spec.key,
                code: spec.code,
                modifiers: spec.modifiers,
                target: target.id || target.name || target.tagName || 'body',
            };
        },
        click: (p, ctx) => {
            // 合成一次界面单击（仅完全权限档）：DOM 事件不移动系统鼠标，不产生真实用户激活
            if (ctx.scope !== 'full') throw new Error('click 需要「完全权限」权限档');
            const viewport = {width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1};
            const selector = String(p.selector || '').trim();
            let el = null;
            let x = 0;
            let y = 0;
            if (selector) {
                try {
                    el = document.querySelector(selector);
                } catch (e) {
                    throw new Error('selector 无效：' + selector);
                }
                if (!el) throw new Error('找不到元素：' + selector);
                try {
                    el.scrollIntoView({block: 'center', inline: 'center'});
                } catch (e) {}
                const rect = el.getBoundingClientRect();
                if (!(rect.width > 0 && rect.height > 0)) throw new Error('元素当前不可见：' + selector);
                x = Math.round(Math.min(viewport.width - 1, Math.max(0, rect.left + rect.width / 2)));
                y = Math.round(Math.min(viewport.height - 1, Math.max(0, rect.top + rect.height / 2)));
            } else {
                x = Math.round(Number(p.x));
                y = Math.round(Number(p.y));
                if (!Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y))) {
                    throw new Error('click 需要数字坐标 x / y（CSS 像素，相对窗口可视区），或传 selector');
                }
                if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) {
                    throw new Error('坐标超出可视区：(' + x + ', ' + y + ')，当前可视区 ' +
                        viewport.width + '×' + viewport.height + ' CSS 像素（截图是物理像素，请除以 DPR=' + viewport.dpr + '）');
                }
                el = document.elementFromPoint(x, y);
                if (!el) throw new Error('该坐标没有可点击元素：(' + x + ', ' + y + ')');
            }
            deps.appActionDispatchClick(el, x, y);
            const target = deps.appActionDescribeNode(el);
            return {
                clicked: {x, y, target},
                viewport,
                note: '合成点击（isTrusted=false，不带用户激活）：依赖真实点击校验的行为可能无响应；结果用 screenshot 核对。' +
                    (target && target.tag === 'iframe' ? '目标是 iframe 容器，页面内部请用 browser_click 系列。' : ''),
            };
        },
        screenshot: async (p, ctx) => {
            // 截取应用主窗口或指定板块（含 WebView2 与内嵌浏览器）；由 ai-panel 转成图片消息附加给模型
            const area = String(p.area || 'full').trim().toLowerCase();
            const spec = deps.APP_SCREENSHOT_AREAS[area];
            if (!spec) throw new Error('未知截图区域「' + area + '」；可用：' + Object.keys(deps.APP_SCREENSHOT_AREAS).join(' / '));
            if (!spec.selector) {
                if (!deps.backend().CaptureAppScreenshot) throw new Error('截图通道不可用（请重新构建或更新应用）');
                const image = await deps.backend().CaptureAppScreenshot();
                if (!image || image.length < 50) throw new Error('截图数据为空');
                return {image, mime: 'image/png', name: '应用截图'};
            }
            const el = document.querySelector(spec.selector);
            if (!el) {
                let hint = '';
                if (area === 'ai') hint = '（AI 面板可能已弹出为独立窗口，先停靠回来）';
                if (area === 'patch') hint = '（先在顶部视图切换里进入补丁视图）';
                throw new Error('找不到板块：' + spec.label + hint);
            }
            const rect = el.getBoundingClientRect();
            if (!(rect.width > 0 && rect.height > 0)) throw new Error('板块当前不可见：' + spec.label);
            if (!deps.backend().CaptureAppScreenshotRegion) throw new Error('区域截图通道不可用（请重新构建或更新应用）');
            const dpr = window.devicePixelRatio || 1;
            const image = await deps.backend().CaptureAppScreenshotRegion(
                Math.round(rect.left * dpr),
                Math.round(rect.top * dpr),
                Math.max(1, Math.round(rect.width * dpr)),
                Math.max(1, Math.round(rect.height * dpr))
            );
            if (!image || image.length < 50) throw new Error('截图数据为空');
            return {image, mime: 'image/png', name: '应用截图 · ' + spec.label};
        },
    };
}
