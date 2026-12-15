// editor-model-view.ts：3D 模型只读视图（stl / obj）。three.js 懒加载自 /vendor/three（MIT），
// 几何解析自研（零额外依赖）：STL 二进制 / ASCII、OBJ 顶点与三角面。按需渲染（拖动/滚轮才重绘），
// 不跑常驻 rAF。
// 资源纪律：WebGL 上下文只在「当前可见的 3D 视图」上存在——切标签 / 切视图模式时释放渲染器
// （dispose + forceContextLoss + 摘画布），回到视图时用缓存的顶点重建；顶点数超阈值的大模型
// 连缓存一起丢，回视图时重新读文件。关标签 releaseModel 走全量拆除。
// glTF / GLB 暂不支持（给出明确提示，可切二进制视图）。

import {parseStl, parseObj, parseModelText} from '../../core/render/model-parse.ts';
import {acquireModelLease, createModelScene} from '../../core/render/model-scene.ts';
import {ensureThree} from '../../core/render/three-loader.ts';

interface ModelViewDeps {
    backend: any;
    file?: any;
    flash: (msg: string, isError?: boolean) => void;
    currentMode: string;
    updateStatus: () => void;
    updateSearchState: () => void;
    showBanner: (doc: any, error: any) => void;
    switchMode: (mode: string) => void;
}

// 隐藏期间保留顶点缓存的上限：超过就丢缓存换内存（回视图时重读文件）。
const MODEL_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export function createEditorModelView(deps: ModelViewDeps) {
    function createModelView(doc: any) {
        if (doc.modelEl || !doc.pane) return;
        const wrap = document.createElement('div');
        wrap.className = 'model-view';
        const bar = document.createElement('div');
        bar.className = 'model-view-bar';
        const meta = document.createElement('span');
        meta.className = 'model-view-meta';
        const hint = document.createElement('span');
        hint.className = 'model-view-hint';
        hint.textContent = '拖动旋转 · 滚轮缩放 · 双击复位';
        bar.append(meta, hint);
        const stage = document.createElement('div');
        stage.className = 'model-view-stage';
        wrap.append(bar, stage);
        doc.pane.appendChild(wrap);
        doc.modelEl = wrap;
        doc.modelStage = stage;
        doc.modelMeta = meta;
    }

    // 虚拟标签页：AI 回答里 ```model 围栏的「预览」——可旋转缩放的只读 3D 视图。
    // 与文件视图共用渲染/释放逻辑，区别只是顶点来自围栏文本而不是磁盘文件。
    function createModelPreviewDoc(doc: any, host: HTMLElement | null) {
        if (!doc || doc.pane || !host) return;
        const pane = document.createElement('div');
        pane.className = 'jsoneditor-pane active';
        host.appendChild(pane);
        doc.pane = pane;
        doc.model = true;
        showModelView(doc);
        // 视图型虚拟标签页的统一卸载契约（closeDocNow 先调 releaseModel，再走这条，均幂等）
        doc.tabUnmount = () => releaseModel(doc);
    }

    function renderModel(doc: any) {
        if (!doc || !doc.modelView || !doc.modelRenderer) return;
        const stage = doc.modelStage;
        if (!doc.modelLease?.valid() || !stage || !doc.modelSceneCore) return;
        doc.modelSceneCore.draw(stage.clientWidth, stage.clientHeight, {
            yaw: doc.modelYaw || 0, pitch: doc.modelPitch || 0, zoom: doc.modelZoom || 1,
        });
        if (doc === deps.file) deps.updateStatus();
    }

    function bindModelInteraction(doc: any) {
        const canvas = doc.modelRenderer && doc.modelRenderer.domElement;
        if (!canvas || doc.modelBound) return;
        doc.modelBound = true;
        let dragging = false;
        let lastX = 0;
        let lastY = 0;
        canvas.addEventListener('pointerdown', (e: PointerEvent) => {
            dragging = true;
            lastX = e.clientX;
            lastY = e.clientY;
            try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 忽略原因：指针捕获失败只影响拖出画布后的连续性，交互仍可用。 */ }
        });
        canvas.addEventListener('pointermove', (e: PointerEvent) => {
            if (!dragging) return;
            doc.modelYaw = (doc.modelYaw || 0) + (e.clientX - lastX) * 0.01;
            doc.modelPitch = Math.max(-1.5, Math.min(1.5, (doc.modelPitch || 0) + (e.clientY - lastY) * 0.01));
            lastX = e.clientX;
            lastY = e.clientY;
            renderModel(doc);
        });
        const stop = () => { dragging = false; };
        canvas.addEventListener('pointerup', stop);
        canvas.addEventListener('pointercancel', stop);
        canvas.addEventListener('wheel', (e: WheelEvent) => {
            e.preventDefault();
            const next = (doc.modelZoom || 1) * (e.deltaY > 0 ? 1.1 : 1 / 1.1);
            doc.modelZoom = Math.max(0.2, Math.min(8, next));
            renderModel(doc);
        }, {passive: false});
        canvas.addEventListener('dblclick', () => {
            doc.modelYaw = 0;
            doc.modelPitch = 0;
            doc.modelZoom = 1;
            renderModel(doc);
        });
        canvas.addEventListener('lostpointercapture', stop);
        canvas.addEventListener('blur', stop);
    }

    // 画布被 CSS 拉满，尺寸变化必须同步渲染缓冲与相机宽高比，否则模型会被拉伸变形。
    function observeModelResize(doc: any) {
        if (doc.modelResizeObserver || typeof ResizeObserver !== 'function' || !doc.modelStage) return;
        doc.modelResizeObserver = new ResizeObserver(() => {
            if (doc.modelResizeRaf) return;
            doc.modelResizeRaf = requestAnimationFrame(() => {
                doc.modelResizeRaf = 0;
                if (!doc.modelRenderer && doc.modelStage?.clientWidth && doc.modelStage?.clientHeight && !doc.modelLoading) {
                    void rebuildModel(doc);
                    return;
                }
                renderModel(doc);
            });
        });
        doc.modelResizeObserver.observe(doc.modelStage);
    }

    // 只拆渲染侧（几何 / 材质 / 渲染器 / 上下文 / 画布），顶点缓存与视角留给下一次重建。
    function disposeRenderer(doc: any) {
        if (doc.modelResizeObserver) {
            try { doc.modelResizeObserver.disconnect(); } catch (e) { /* 忽略原因：节点已随视图摘除时 disconnect 失败不影响释放。 */ }
            doc.modelResizeObserver = null;
        }
        if (doc.modelResizeRaf) {
            cancelAnimationFrame(doc.modelResizeRaf);
            doc.modelResizeRaf = 0;
        }
        doc.modelSceneCore?.dispose();
        doc.modelSceneCore = null;
        doc.modelLease?.release();
        doc.modelLease = null;
        doc.modelRenderer = null;
        doc.modelBound = false;
    }

    // 超阈值的大模型连顶点缓存一起丢：72 MB 的 Float32Array 挂在后台标签上比上下文更贵。
    function dropOversizeCache(doc: any) {
        if (doc.modelPositions && doc.modelPositions.byteLength > MODEL_CACHE_MAX_BYTES) {
            doc.modelPositions = null;
        }
    }

    function setModelMeta(doc: any) {
        if (!doc.modelMeta || !doc.modelTriangles) return;
        doc.modelMeta.textContent = doc.modelTriangles.toLocaleString() + ' 个三角面 · ' + (doc.modelExt || 'STL');
    }

    async function buildRenderer(doc: any, seq: number) {
        const positions = doc.modelPositions;
        if (!positions || !doc.modelStage || doc.modelRenderer) return;
        const stage = doc.modelStage;
        const current = () => seq === doc._modelLoadSeq && !doc.modelPaused && !document.hidden &&
            doc.modelStage === stage && !!doc.modelEl && doc.pane?.classList.contains('model-active');
        if (!current()) return;
        observeModelResize(doc);
        if (!stage.clientWidth || !stage.clientHeight || !stage.isConnected) return;
        const THREE = await ensureThree();
        if (!current() || doc.modelRenderer || !stage.isConnected || !stage.clientWidth || !stage.clientHeight) return;
        const lease = acquireModelLease('editor', () => pauseModelInDoc(doc));
        if (!lease) return;
        doc.modelLease = lease;
        try {
            const scene = createModelScene(THREE, positions, () => {
                if (!lease.valid()) return;
                disposeRenderer(doc);
                if (doc.modelMeta) doc.modelMeta.textContent = '3D 上下文已释放，切回此标签可重试';
            });
            if (!current() || !lease.valid()) { scene.dispose(); lease.release(); return; }
            doc.modelSceneCore = scene;
            doc.modelRenderer = scene.renderer;
            doc.modelView = {THREE};
            stage.appendChild(scene.canvas);
            bindModelInteraction(doc);
            renderModel(doc);
            setModelMeta(doc);
        } catch (err) { disposeRenderer(doc); throw err; }
    }

    // 重建入口：切回视图时用缓存顶点起渲染器，失败只落到 meta 文案，不抛给宿主。
    function rebuildModel(doc: any) {
        const seq = (doc._modelLoadSeq = (doc._modelLoadSeq || 0) + 1);
        return buildRenderer(doc, seq).catch((err: any) => {
            if (seq !== doc._modelLoadSeq) return;
            if (doc.modelMeta) doc.modelMeta.textContent = '无法预览模型：' + ((err && err.message) || err);
        });
    }

    async function loadModelView(doc: any) {
        if (!doc || doc.modelRenderer || doc.modelLoading) return;
        if (doc.modelPositions) {
            await rebuildModel(doc);
            return;
        }
        doc.modelLoading = true;
        const seq = (doc._modelLoadSeq = (doc._modelLoadSeq || 0) + 1);
        if (doc.modelMeta) doc.modelMeta.textContent = '正在加载模型…';
        try {
            // 围栏预览：顶点来自 doc.modelText（ASCII STL / OBJ 文本），不读磁盘。
            if (doc.modelText) {
                const positions = parseModelText(String(doc.modelText));
                if (seq !== doc._modelLoadSeq || !doc.modelEl) return;
                doc.modelPositions = positions;
                doc.modelExt = '模型';
                doc.modelTriangles = Math.round(positions.length / 9);
                doc.modelLoadFailed = false;
                await buildRenderer(doc, seq);
                return;
            }
            const ext = (String(doc.name || '').split('.').pop() || '').toLowerCase();
            if (ext === 'gltf' || ext === 'glb') {
                throw new Error('glTF / GLB 暂不支持 3D 视图，可切到二进制视图或转成 STL / OBJ');
            }
            const load = deps.backend && deps.backend.ReadPreviewFileBase64
                ? deps.backend.ReadPreviewFileBase64(doc.path)
                : Promise.reject(new Error('当前后端不支持模型预览'));
            const encoded = await load;
            if (seq !== doc._modelLoadSeq || !doc.modelEl) return;
            const raw = atob(String(encoded || ''));
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
            const positions = ext === 'obj'
                ? parseObj(new TextDecoder('utf-8').decode(bytes))
                : parseStl(bytes.buffer);
            if (seq !== doc._modelLoadSeq || !doc.modelEl) return;
            doc.modelPositions = positions;
            doc.modelExt = ext === 'obj' ? 'OBJ' : 'STL';
            doc.modelTriangles = Math.round(positions.length / 9);
            doc.modelLoadFailed = false;
            await buildRenderer(doc, seq);
        } catch (err: any) {
            if (seq !== doc._modelLoadSeq) return;
            doc.modelLoadFailed = true;
            if (doc.modelMeta) doc.modelMeta.textContent = '无法预览模型：' + ((err && err.message) || err);
        } finally {
            if (seq === doc._modelLoadSeq) doc.modelLoading = false;
        }
    }

    function showModelView(doc: any) {
        if (!doc || !doc.model) return;
        createModelView(doc);
        doc.modelPaused = false;
        if (!doc.modelVisibility) {
            doc.modelVisibility = () => {
                if (doc.modelPaused) return;
                if (document.hidden) suspendModel(doc);
                else resumeModelInDoc(doc);
            };
            document.addEventListener('visibilitychange', doc.modelVisibility);
        }
        if (doc.pane) doc.pane.classList.add('model-active');
        if (doc.modelRenderer || doc.modelLoading) return;
        if (doc.modelPositions) void rebuildModel(doc);
        else void loadModelView(doc);
    }

    function hideModelView(doc: any) {
        if (!doc || !doc.pane) return;
        doc.pane.classList.remove('model-active');
        pauseModelInDoc(doc);
    }

    function suspendModel(doc: any) {
        doc.modelLoading = false;
        doc._modelLoadSeq = (doc._modelLoadSeq || 0) + 1;
        disposeRenderer(doc);
        dropOversizeCache(doc);
    }

    // 切标签时对「离开的那一个」调用：面板只是被隐藏，不会自动释放 WebGL 上下文。
    function pauseModelInDoc(doc: any) {
        if (!doc || !doc.model) return;
        doc.modelPaused = true;
        suspendModel(doc);
    }

    // 切回标签时对「进入的那一个」调用：只有确实停在 3D 视图且此前成功解析过才重建。
    function resumeModelInDoc(doc: any) {
        if (!doc || !doc.model || !doc.pane || !doc.pane.classList.contains('model-active')) return;
        doc.modelPaused = false;
        if (document.hidden) return;
        if (doc.modelRenderer || doc.modelLoading) return;
        if (doc.modelPositions) void rebuildModel(doc);
        else if (!doc.modelLoadFailed) void loadModelView(doc);
    }

    function enterModelView(doc: any) {
        if (!doc || !doc.model || !doc.editor) return;
        doc.loading = true;
        try {
            doc.editor.setMode('code');
            doc.mode = 'model';
            deps.currentMode = 'model';
            showModelView(doc);
            deps.showBanner(doc, doc.parseError);
            deps.updateStatus();
            deps.updateSearchState();
        } catch (e) {
            deps.flash('切换 3D 视图失败：' + ((e as Error).message || e), true);
        } finally {
            doc.loading = false;
        }
    }

    // 关标签：全量拆除——渲染器、顶点缓存与视图节点一起清掉。
    function releaseModel(doc: any) {
        if (!doc) return;
        if (doc.modelVisibility) document.removeEventListener('visibilitychange', doc.modelVisibility);
        doc.modelVisibility = null;
        doc.modelPaused = true;
        doc._modelLoadSeq = (doc._modelLoadSeq || 0) + 1;
        disposeRenderer(doc);
        doc.modelPositions = null;
        doc.modelExt = '';
        doc.modelTriangles = 0;
        doc.modelLoadFailed = false;
        doc.modelLoading = false;
        if (doc.modelEl && typeof doc.modelEl.remove === 'function') doc.modelEl.remove();
        doc.modelEl = null;
        doc.modelStage = null;
        doc.modelMeta = null;
    }

    return {
        createModelView,
        createModelPreviewDoc,
        showModelView,
        hideModelView,
        enterModelView,
        releaseModel,
        renderModel,
        loadModelView,
        pauseModelInDoc,
        resumeModelInDoc,
    };
}
