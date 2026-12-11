// editor-model-view.ts：3D 模型只读视图（stl / obj）。three.js 懒加载自 /vendor/three（MIT），
// 几何解析自研（零额外依赖）：STL 二进制 / ASCII、OBJ 顶点与三角面。按需渲染（拖动/滚轮才重绘），
// 不跑常驻 rAF。
// 资源纪律：WebGL 上下文只在「当前可见的 3D 视图」上存在——切标签 / 切视图模式时释放渲染器
// （dispose + forceContextLoss + 摘画布），回到视图时用缓存的顶点重建；顶点数超阈值的大模型
// 连缓存一起丢，回视图时重新读文件。关标签 releaseModel 走全量拆除。
// glTF / GLB 暂不支持（给出明确提示，可切二进制视图）。

import {parseStl, parseObj, parseModelText} from '../../core/render/model-parse.ts';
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
// 3/4 视角方向 normalize(1, 0.6, 1)：正对轴看立方体会退化成一块平面。
const MODEL_VIEW_DIR = [0.646, 0.388, 0.646];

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
        const camera = doc.modelCamera;
        const mesh = doc.modelMesh;
        if (!camera || !mesh) return;
        mesh.rotation.y = doc.modelYaw || 0;
        mesh.rotation.x = doc.modelPitch || 0;
        const radius = doc.modelRadius || 1;
        // 1.15 留边距：只按外接球贴边取景，模型会顶满画面。
        const dist = radius / Math.sin(((camera.fov / 2) * Math.PI) / 180) * 1.15 * (doc.modelZoom || 1);
        camera.position.set(MODEL_VIEW_DIR[0] * dist, MODEL_VIEW_DIR[1] * dist, MODEL_VIEW_DIR[2] * dist);
        camera.lookAt(0, 0, 0);
        doc.modelRenderer.render(doc.modelScene, camera);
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
        // 上下文被浏览器回收后 three 会自行重建状态，补一帧把画面画回来。
        canvas.addEventListener('webglcontextrestored', () => renderModel(doc));
    }

    // 画布被 CSS 拉满，尺寸变化必须同步渲染缓冲与相机宽高比，否则模型会被拉伸变形。
    function observeModelResize(doc: any) {
        if (doc.modelResizeObserver || typeof ResizeObserver !== 'function' || !doc.modelStage) return;
        doc.modelResizeObserver = new ResizeObserver(() => {
            if (doc.modelResizeRaf) return;
            doc.modelResizeRaf = requestAnimationFrame(() => {
                doc.modelResizeRaf = 0;
                const stage = doc.modelStage;
                if (!stage || !doc.modelRenderer || !doc.modelCamera) return;
                const width = Math.max(1, stage.clientWidth);
                const height = Math.max(1, stage.clientHeight);
                doc.modelRenderer.setSize(width, height, false);
                doc.modelCamera.aspect = width / height;
                doc.modelCamera.updateProjectionMatrix();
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
        try { if (doc.modelGeometry) doc.modelGeometry.dispose(); } catch (e) { /* 忽略原因：几何释放失败不影响节点清理。 */ }
        try { if (doc.modelMaterial) doc.modelMaterial.dispose(); } catch (e) { /* 忽略原因：材质释放失败不影响节点清理。 */ }
        if (doc.modelRenderer) {
            try { doc.modelRenderer.dispose(); } catch (e) { /* 忽略原因：渲染器已失效时 dispose 会抛错。 */ }
            try { doc.modelRenderer.forceContextLoss(); } catch (e) { /* 忽略原因：扩展不可用时无上下文可丢。 */ }
            const canvas = doc.modelRenderer.domElement;
            if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
        }
        doc.modelRenderer = null;
        doc.modelScene = null;
        doc.modelCamera = null;
        doc.modelMesh = null;
        doc.modelGeometry = null;
        doc.modelMaterial = null;
        doc.modelView = null;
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
        const THREE = await ensureThree();
        if (seq !== doc._modelLoadSeq || !doc.modelStage || !doc.modelEl || doc.modelRenderer) return;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.computeVertexNormals();
        geometry.computeBoundingSphere();
        // 平移到包围球中心为原点：取景与拖动旋转都以模型自身为中心，
        // 否则偏移模型（如 0..1 的立方体）会被推出画面，旋转还会绕世界原点甩。
        if (geometry.boundingSphere) {
            const sphereCenter = geometry.boundingSphere.center;
            geometry.translate(-sphereCenter.x, -sphereCenter.y, -sphereCenter.z);
            geometry.computeBoundingSphere();
        }
        const radius = geometry.boundingSphere ? Math.max(0.001, geometry.boundingSphere.radius) : 1;
        const material = new THREE.MeshStandardMaterial({
            color: 0x8fa4c8, metalness: 0.15, roughness: 0.75, flatShading: true,
            // 双面渲染：STL / OBJ 常见面缠绕不一致或开放面，单面剔除会让整面消失。
            side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(geometry, material);
        const scene = new THREE.Scene();
        scene.add(mesh);
        scene.add(new THREE.AmbientLight(0xffffff, 0.55));
        const key = new THREE.DirectionalLight(0xffffff, 1.6);
        key.position.set(radius, radius * 1.6, radius * 2);
        scene.add(key);
        const fill = new THREE.DirectionalLight(0xffffff, 0.5);
        fill.position.set(-radius, -radius, -radius);
        scene.add(fill);
        let renderer: any;
        try {
            renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
        } catch (err) {
            try { geometry.dispose(); } catch (e) { /* 忽略原因：创建上下文失败时几何尚未上传 GPU，释放失败无影响。 */ }
            try { material.dispose(); } catch (e) { /* 忽略原因：同上。 */ }
            throw err;
        }
        const stage = doc.modelStage;
        const width = Math.max(1, stage.clientWidth);
        const height = Math.max(1, stage.clientHeight);
        renderer.setPixelRatio(window.devicePixelRatio || 1);
        renderer.setSize(width, height, false);
        stage.appendChild(renderer.domElement);
        const camera = new THREE.PerspectiveCamera(45, width / height, radius / 100, radius * 100);
        doc.modelTHREE = THREE;
        doc.modelScene = scene;
        doc.modelCamera = camera;
        doc.modelMesh = mesh;
        doc.modelGeometry = geometry;
        doc.modelMaterial = material;
        doc.modelRenderer = renderer;
        doc.modelView = {THREE};
        doc.modelRadius = radius;
        doc.modelYaw = doc.modelYaw || 0;
        doc.modelPitch = doc.modelPitch || 0;
        doc.modelZoom = doc.modelZoom || 1;
        bindModelInteraction(doc);
        observeModelResize(doc);
        renderModel(doc);
        setModelMeta(doc);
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
            doc.modelLoading = false;
        }
    }

    function showModelView(doc: any) {
        if (!doc || !doc.model) return;
        createModelView(doc);
        if (doc.pane) doc.pane.classList.add('model-active');
        if (doc.modelRenderer || doc.modelLoading) return;
        if (doc.modelPositions) void rebuildModel(doc);
        else void loadModelView(doc);
    }

    function hideModelView(doc: any) {
        if (!doc || !doc.pane) return;
        doc.pane.classList.remove('model-active');
        doc._modelLoadSeq = (doc._modelLoadSeq || 0) + 1;
        disposeRenderer(doc);
        dropOversizeCache(doc);
    }

    // 切标签时对「离开的那一个」调用：面板只是被隐藏，不会自动释放 WebGL 上下文。
    function pauseModelInDoc(doc: any) {
        if (!doc || !doc.modelRenderer) return;
        doc._modelLoadSeq = (doc._modelLoadSeq || 0) + 1;
        disposeRenderer(doc);
        dropOversizeCache(doc);
    }

    // 切回标签时对「进入的那一个」调用：只有确实停在 3D 视图且此前成功解析过才重建。
    function resumeModelInDoc(doc: any) {
        if (!doc || !doc.model || !doc.pane || !doc.pane.classList.contains('model-active')) return;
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
