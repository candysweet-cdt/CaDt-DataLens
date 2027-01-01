import {iconSvg} from '../icons.ts';
import {overlayStack} from './overlay-stack.ts';
import {createLightboxFlight} from './image-lightbox-flight.ts';

// 容器内图片查看层：铺满宿主容器（不越出该面板），把图片放大到整个内容区。
// 关闭：Esc（全局弹层栈按层序退）/ 点击空白 / 右上角按钮；滚轮缩放、拖拽平移、双击在「适应区域」与 100% 间切换。
export function createImageLightbox(host: any, options: any = {}) {
    if (!host) throw new Error('createImageLightbox 需要宿主容器');
    const onContextMenu = typeof options.onContextMenu === 'function' ? options.onContextMenu : null;
    const MIN_SCALE = 0.05;
    const MAX_SCALE = 8;
    // 适应窗口时的放大上限（每次 open 可传 fitMaxScale 覆盖）：位图默认 1（放大只会糊）；
    // 矢量 SVG 全屏入口传 MAX_SCALE 放开，否则小图永远缩在框里、滚轮放大后点「适应窗口」
    // 又被打回原尺寸（实测围栏全屏）。宿主单例同时服务图片与 SVG，不能在创建时定死。
    let fitMaxScale = 1;

    let root: HTMLElement | null = null;
    let stage: HTMLElement | null = null;
    let canvas: HTMLElement | null = null;
    let img: HTMLImageElement | null = null;
    let titleNode: HTMLElement | null = null;
    let zoomNode: HTMLElement | null = null;
    let fitBtn: HTMLButtonElement | null = null;
    let zoomInBtn: HTMLButtonElement | null = null;
    let zoomOutBtn: HTMLButtonElement | null = null;
    let image: HTMLImageElement | null = null;
    let opened = false;
    let openSeq = 0;
    // 本实例的弹层栈条目（open/close 收口；同宿主重复 open 先拆旧的）
    let stackHandle: ReturnType<typeof overlayStack.open> | null = null;
    let naturalW = 0;
    let naturalH = 0;
    let fitScale = 1;
    let scale = 1;
    let drag: any = null;
    let dragMoved = false;
    let downTarget: EventTarget | null = null;
    // 原位展开 / 缩回飞行：来源缩略图在 open 时记下，关闭时飞回（仍连接且可见才播）
    let flight: ReturnType<typeof createLightboxFlight> | null = null;
    let flightOrigin: HTMLImageElement | null = null;
    let closing = false;

    function ensureBuilt() {
        // 宿主容器可能被整段重建（editor-groups 的 renderEditorLayout 会 textContent=''），
        // 那时灯箱 root 会脱离文档，单例仍持有旧引用：open 只在游离节点上摘 hidden，
        // 屏幕毫无反应。按 isConnected 判活，失联就丢掉旧引用重搭一套 DOM。
        if (root && root.isConnected) return;
        if (root) {
            root = null;
            stage = null;
            canvas = null;
            img = null;
            titleNode = null;
            zoomNode = null;
            fitBtn = null;
            zoomInBtn = null;
            zoomOutBtn = null;
        }
        if (flight) {
            flight.stop();
            flight = null;
        }
        root = document.createElement('div');
        root!.className = 'img-lightbox hidden';
        root!.setAttribute('role', 'dialog');
        root!.setAttribute('aria-modal', 'true');
        root!.setAttribute('aria-label', '图片查看');

        const head = document.createElement('div');
        head.className = 'img-lightbox-head';
        titleNode = document.createElement('span');
        titleNode!.className = 'img-lightbox-title';
        const hint = document.createElement('span');
        hint.className = 'img-lightbox-hint';
        hint.textContent = '滚轮缩放 · 拖动平移';
        hint.dataset.tip = '滚轮缩放 · 拖动平移 · 双击原始大小 · 右键复制 / 另存为';
        zoomNode = document.createElement('span');
        zoomNode!.className = 'img-lightbox-zoom';
        const makeBtn = (icon: string, label: string, className: string) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = className;
            button.setAttribute('aria-label', label);
            button.dataset.tip = label;
            button.innerHTML = iconSvg(icon, 14);
            return button;
        };
        zoomOutBtn = makeBtn('minus', '缩小', 'img-lightbox-btn');
        zoomInBtn = makeBtn('plus', '放大', 'img-lightbox-btn');
        fitBtn = makeBtn('expand-diagonal', '适应窗口', 'img-lightbox-btn');
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'img-lightbox-close';
        closeBtn.setAttribute('aria-label', '关闭');
        closeBtn.innerHTML = iconSvg('close', 14);
        head.append(titleNode, hint, zoomOutBtn, zoomNode, zoomInBtn, fitBtn, closeBtn);

        stage = document.createElement('div');
        stage!.className = 'img-lightbox-stage';
        canvas = document.createElement('div');
        canvas!.className = 'img-lightbox-canvas';
        img = document.createElement('img');
        img!.className = 'img-lightbox-img';
        img!.alt = '';
        img!.draggable = false;
        canvas!.appendChild(img);
        stage!.appendChild(canvas);
        root!.append(head, stage);
        host.appendChild(root);
        flight = createLightboxFlight(root!);

        closeBtn.addEventListener('click', close);
        zoomInBtn!.addEventListener('click', () => zoomAt(null, null, 1.18));
        zoomOutBtn!.addEventListener('click', () => zoomAt(null, null, 1 / 1.18));
        fitBtn!.addEventListener('click', () => {
            if (!opened || !naturalW || !naturalH) return;
            computeFit();
        });
        root!.addEventListener('click', (e) => {
            if (!opened) return;
            // 用 pointerdown 记下的原始目标判断「点空白」：指针捕获会把 click.target 重定向到
            // stage，直接看 e.target 会把「点图片」也误判成点空白。dragMoved 只吞拖动收尾那次
            // click，判断完即清，避免残留标志让后续单击永远关不掉。
            const blank = downTarget === root || downTarget === stage || downTarget === canvas;
            const wasDrag = dragMoved;
            downTarget = null;
            dragMoved = false;
            if (!wasDrag && blank) close();
        });
        root!.addEventListener('contextmenu', (e) => {
            if (!opened) return;
            e.preventDefault();
            e.stopPropagation();
            // 回调拿 image 对象（AI 面板传了）；宿主没传时退回当前的 <img>，
            // 否则调用方按 target.src 取图会拿到 null，菜单静默不弹。
            if (onContextMenu) onContextMenu(image || img, e.clientX, e.clientY);
        });
        stage!.addEventListener('wheel', (e) => {
            if (!opened || !naturalW || !naturalH || !e.deltaY) return;
            e.preventDefault();
            e.stopPropagation();
            zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.12 : 1 / 1.12);
        }, {passive: false});
        img!.addEventListener('dblclick', (e) => {
            if (!opened || !naturalW || !naturalH) return;
            e.preventDefault();
            e.stopPropagation();
            const target = Math.abs(scale - fitScale) < 0.01 ? 1 : fitScale;
            zoomAt(e.clientX, e.clientY, target / scale);
        });
        stage!.addEventListener('pointerdown', (e) => {
            if (!opened || e.button !== 0) return;
            if (e.target !== stage && e.target !== canvas && e.target !== img) return;
            // 记下这次按下的原始目标，click 阶段据此判断「点空白」（捕获会改写 click.target）。
            // 指针捕获延迟到真正拖动后才做：单击时不捕获，click.target 保持真实，关闭判定才准。
            downTarget = e.target;
            dragMoved = false;
            drag = {x: e.clientX, y: e.clientY, left: stage!.scrollLeft, top: stage!.scrollTop, captured: false, pointerId: e.pointerId};
        });
        stage!.addEventListener('pointermove', (e) => {
            if (!drag) return;
            const dx = e.clientX - drag.x;
            const dy = e.clientY - drag.y;
            if (!dragMoved && Math.abs(dx) + Math.abs(dy) > 2) {
                dragMoved = true;
                stage!.classList.add('dragging');
                if (!drag.captured && typeof stage!.setPointerCapture === "function") {
                    try { stage!.setPointerCapture(e.pointerId); drag.captured = true; } catch (err) { /* 指针已失效 */ }
                }
            }
            if (!dragMoved) return;
            stage!.scrollLeft = drag.left - dx;
            stage!.scrollTop = drag.top - dy;
        });
        const endDrag = (e: any) => {
            if (!drag) return;
            if (drag.captured && e.pointerId != null && stage!.hasPointerCapture && stage!.hasPointerCapture(e.pointerId)) {
                stage!.releasePointerCapture(e.pointerId);
            }
            drag = null;
            stage!.classList.remove('dragging');
            // 不清 dragMoved：留给紧随其后的 click 消费（拖动收尾那次 click 不该触发关闭），
            // click 处理里会清；若这次 pointerup 没有伴随 click（如指针移出），open 时也会重置。
        };
        stage!.addEventListener('pointerup', endDrag);
        stage!.addEventListener('pointercancel', endDrag);
        // 查看层的 Esc 已归全局弹层栈（open/close 注册）：栈按层序退，右键菜单等
        // 更晚打开的层自然排在栈顶，不再需要 defaultPrevented / DOM 反查让路特判。
    }

    // 只在灯箱打开时观察窗口与主题，关闭标签页后不保留宿主。
    // 宿主自身的尺寸变化另由 ResizeObserver 在 open 时绑定 stage，关闭即断开。
    function resizeToFit() {
        if (!opened || !naturalW || !naturalH || !root || !root.isConnected) return;
        if (Math.abs(scale - fitScale) < 0.01) computeFit();
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') resizeObserver = new ResizeObserver(resizeToFit);
    // 主题切换：查看层里的图是打开那一刻的快照（可视化卡片是静态 SVG data URL），
    // 不会随主题重渲染——继续开着就是「浅色遮罩上的深色图」。关掉让用户重开一次，
    // 比在查看层里复制一套 SSR 重渲染管线简单且不会与 widget 的主题逻辑漂移。
    const themeObserver=typeof MutationObserver==='undefined'?null:new MutationObserver(()=>{if(opened) close();});

    function applyScale() {
        if (!naturalW || !naturalH) return;
        img!.style.width = Math.max(1, Math.round(naturalW * scale)) + 'px';
        img!.style.height = Math.max(1, Math.round(naturalH * scale)) + 'px';
        if (zoomNode) zoomNode!.textContent = Math.round(scale * 100) + '%';
    }

    function computeFit() {
        const rect = stage!.getBoundingClientRect();
        const availW = Math.max(32, rect.width - 24);
        const availH = Math.max(32, rect.height - 24);
        fitScale = Math.min(availW / naturalW, availH / naturalH, fitMaxScale);
        if (!(fitScale > 0)) fitScale = 1;
        scale = fitScale;
        applyScale();
        stage!.scrollLeft = 0;
        stage!.scrollTop = 0;
    }

    function zoomAt(clientX: any, clientY: any, factor: any) {
        const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor));
        if (!(next > 0) || Math.abs(next - scale) < 1e-4) return;
        const rect = stage!.getBoundingClientRect();
        const ax = Math.min(Math.max(clientX == null ? rect.left + rect.width / 2 : clientX, rect.left), rect.right);
        const ay = Math.min(Math.max(clientY == null ? rect.top + rect.height / 2 : clientY, rect.top), rect.bottom);
        // 以图片当前实际渲染框为基准记锚点比例，而不是拿 stage 可视区硬算。canvas 是 flex 居中、
        // stage 还有 12px padding，旧公式在「小图放大」时漏算居中偏移，锚点会一路漂移、不跟鼠标。
        const before = img!.getBoundingClientRect();
        const relX = before.width > 0 ? (ax - before.left) / before.width : 0.5;
        const relY = before.height > 0 ? (ay - before.top) / before.height : 0.5;
        scale = next;
        applyScale();
        const after = img!.getBoundingClientRect();
        // 缩放后把锚点重新摆回指针下：图片因居中/尺寸变化产生的位移一并补进 scroll。
        stage!.scrollLeft += (after.left + relX * after.width) - ax;
        stage!.scrollTop += (after.top + relY * after.height) - ay;
    }

    function open(targetImage: any, src: any, title: any, openOptions: any = {}) {
        if (!src) return;
        ensureBuilt();
        if (closing) {
            closing = false;
            flight?.stop();
        }
        flightOrigin = openOptions && openOptions.origin instanceof HTMLImageElement ? openOptions.origin : null;
        flight?.stop();
        fitMaxScale = (typeof openOptions.fitMaxScale === 'number' && openOptions.fitMaxScale > 0)
            ? Math.min(openOptions.fitMaxScale, MAX_SCALE) : 1;
        image = targetImage || null;
        opened = true;
        window.addEventListener('resize',resizeToFit);
        themeObserver?.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
        const seq = ++openSeq;
        naturalW = 0;
        naturalH = 0;
        fitScale = 1;
        scale = 1;
        drag = null;
        dragMoved = false;
        downTarget = null;
        stage!.classList.remove('dragging');
        titleNode!.textContent = title || '';
        titleNode!.dataset.tip = title || '';
        zoomNode!.textContent = '';
        img!.alt = title || '';
        // 上一张图残留的内联尺寸会带进新图（解码慢时先看到旧尺寸），开局一律清掉。
        img!.style.width = '';
        img!.style.height = '';
        root!.classList.remove('hidden');
        if (stackHandle) stackHandle.dispose();
        stackHandle = overlayStack.open({
            id: 'img-lightbox', kind: 'lightbox', el: root!,
            onClose: () => { close(); return true; },
        });
        stage!.scrollLeft = 0;
        stage!.scrollTop = 0;
        if (resizeObserver) {
            resizeObserver.disconnect();
            resizeObserver.observe(stage!);
        }
        // load / error 两条都收：解码失败（坏 data URL、超限图）时不再停在
        // 「既没放大也没提示」的黑屏——缩放开局不可用，右上角明确写「无法显示」。
        // settled 保证成功后只结算一次：load 与 decode() 常常先后都到，重复结算会把用户
        // 已经滚轮放大的比例重置回「适应区域」。失败不锁定，留给迟到的 load 一次修正机会。
        let settled = false;
        const settle = () => {
            if (settled || seq !== openSeq || !opened) return;
            naturalW = img!.naturalWidth || 0;
            naturalH = img!.naturalHeight || 0;
            if (naturalW && naturalH) {
                settled = true;
                computeFit();
                startOpenFlight();
                return;
            }
            img!.style.width = '';
            img!.style.height = '';
            zoomNode!.textContent = '无法显示';
        };
        img!.addEventListener('load', settle, {once: true});
        img!.addEventListener('error', settle, {once: true});
        img!.src = src;
        if (img!.complete && img!.naturalWidth) {
            settle(); // 命中内存缓存：load 不会再排
        } else if (typeof img!.decode === 'function') {
            // 坏 data URL / 解码失败时 error 事件不保证派发（WebView2 实测只把 complete 置 true、
            // naturalWidth 留 0），decode() 的 reject 是更可靠的那一路。
            img!.decode().then(settle, settle);
        }
    }

    function startOpenFlight() {
        if (!flight || !flightOrigin || !img || !opened) return;
        flight.play({
            origin: flightOrigin,
            stageImg: img,
            src: img.src,
            out: false,
            onDone: () => {},
        });
    }

    function finalizeClose() {
        if (!opened) return;
        opened = false;
        window.removeEventListener('resize',resizeToFit);
        themeObserver?.disconnect();
        options.onClosed?.();
        openSeq++;
        image = null;
        drag = null;
        if (stackHandle) {
            stackHandle.dispose();
            stackHandle = null;
        }
        stage!.classList.remove('dragging');
        root!.classList.add('hidden');
        img!.removeAttribute('src');
        if (resizeObserver) resizeObserver.disconnect();
    }

    function close() {
        if (!opened || closing) return;
        const origin = flightOrigin;
        if (flight && img && origin && origin.isConnected && naturalW && naturalH && img.isConnected) {
            closing = true;
            flightOrigin = null;
            flight.play({
                origin,
                stageImg: img,
                src: img.src,
                out: true,
                onDone: () => {
                    closing = false;
                    flight?.stop();
                    finalizeClose();
                },
            });
            return;
        }
        flightOrigin = null;
        flight?.stop();
        finalizeClose();
    }

    return {open, close, dismiss:()=>{flight?.stop();closing=false;finalizeClose();}, isOpen: () => opened};
}
