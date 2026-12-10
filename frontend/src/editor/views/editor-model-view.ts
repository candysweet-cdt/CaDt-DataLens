// editor-model-view.ts：3D 模型只读视图（stl / obj）。three.js 懒加载自 /vendor/three（MIT），
// 几何解析自研（零额外依赖）：STL 二进制 / ASCII、OBJ 顶点与三角面。按需渲染（拖动/滚轮才重绘），
// 不跑常驻 rAF；关标签 releaseModel 释放几何与 WebGL 上下文。
// glTF / GLB 暂不支持（给出明确提示，可切二进制视图）。

import {parseStl, parseObj} from '../../core/render/model-parse.ts';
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

    function renderModel(doc: any) {
        const view = doc && doc.modelView;
        if (!view || !doc.modelRenderer) return;
        const THREE = view.THREE;
        const camera = doc.modelCamera;
        const mesh = doc.modelMesh;
        if (!camera || !mesh) return;
        mesh.rotation.y = doc.modelYaw || 0;
        mesh.rotation.x = doc.modelPitch || 0;
        const radius = doc.modelRadius || 1;
        const dist = radius / Math.sin(((camera.fov / 2) * Math.PI) / 180) * (doc.modelZoom || 1);
        camera.position.set(0, radius * 0.35, dist);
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
    }

    async function loadModelView(doc: any) {
        if (!doc || doc.modelRenderer || doc.modelLoading) return;
        doc.modelLoading = true;
        const seq = (doc._modelLoadSeq = (doc._modelLoadSeq || 0) + 1);
        if (doc.modelMeta) doc.modelMeta.textContent = '正在加载模型…';
        try {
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
            const THREE = await ensureThree();
            if (seq !== doc._modelLoadSeq || !doc.modelEl || !doc.modelStage) return;
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
            geometry.computeVertexNormals();
            geometry.computeBoundingSphere();
            const radius = geometry.boundingSphere ? Math.max(0.001, geometry.boundingSphere.radius) : 1;
            const material = new THREE.MeshStandardMaterial({color: 0x8fa4c8, metalness: 0.15, roughness: 0.75, flatShading: true});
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
            const renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
            renderer.setPixelRatio(window.devicePixelRatio || 1);
            const stage = doc.modelStage;
            const width = Math.max(1, stage.clientWidth);
            const height = Math.max(1, stage.clientHeight);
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
            doc.modelYaw = 0;
            doc.modelPitch = 0;
            doc.modelZoom = 1;
            doc.modelTriangles = Math.round(positions.length / 9);
            if (doc.modelMeta) {
                doc.modelMeta.textContent = doc.modelTriangles.toLocaleString() + ' 个三角面 · ' + (ext === 'obj' ? 'OBJ' : 'STL');
            }
            bindModelInteraction(doc);
            renderModel(doc);
        } catch (err: any) {
            if (seq !== doc._modelLoadSeq) return;
            if (doc.modelMeta) doc.modelMeta.textContent = '无法预览模型：' + ((err && err.message) || err);
        } finally {
            doc.modelLoading = false;
        }
    }

    function showModelView(doc: any) {
        if (!doc || !doc.model) return;
        createModelView(doc);
        if (doc.pane) doc.pane.classList.add('model-active');
        loadModelView(doc);
    }

    function hideModelView(doc: any) {
        if (!doc || !doc.pane) return;
        doc.pane.classList.remove('model-active');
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

    // 关标签：释放几何 / 材质 / 渲染器并主动丢弃 WebGL 上下文，再摘画布。
    function releaseModel(doc: any) {
        if (!doc) return;
        doc._modelLoadSeq = (doc._modelLoadSeq || 0) + 1;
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
        doc.modelTriangles = 0;
        if (doc.modelEl && typeof doc.modelEl.remove === 'function') doc.modelEl.remove();
        doc.modelEl = null;
        doc.modelStage = null;
        doc.modelMeta = null;
        doc.modelLoading = false;
    }

    return {createModelView, showModelView, hideModelView, enterModelView, releaseModel, renderModel};
}
