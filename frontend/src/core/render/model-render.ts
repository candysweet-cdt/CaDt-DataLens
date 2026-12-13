// model-render.ts：```model 围栏的 SSR 渲染（ASCII STL / OBJ 文本 → 一帧 WebGL → 静态图）。
// 与 echarts / graph / wordcloud 同一条约定：产物是静态图，渲染器用完即 dispose，不持有活动实例。
// 围栏体只接受数据（STL / OBJ 文本），模型不写 three.js 代码——禁脚本边界不变。

import {parseModelText, MAX_FENCE_TRIANGLES} from './model-parse.ts';
import {ensureThree} from './three-loader.ts';
import {createLruCache} from './render-cache.ts';

const WIDTH = 640;
// 与卡片上限 VISUAL_BUDGET.svgMaxHeight 的 1080px 对齐：渲染分辨率即卡片内显示高度，
// 留在 420 时模型图只占卡片上部一截（卡片已放宽到 min(1080px,200vh)）。
const HEIGHT = 1080;
const cache = createLruCache(12);

// 渲染成 data URL 包进 SVG：卡片管线（Shadow DOM / 全屏灯箱）只认静态 SVG。
export async function renderModelToSvg(code: unknown, themeId: unknown): Promise<string> {
    const text = String(code == null ? '' : code);
    const key = String(themeId || '') + ':' + text;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const positions = parseModelText(text, MAX_FENCE_TRIANGLES);
    const THREE = await ensureThree();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    // 与文件视图同一条取景约定：平移到包围球中心为原点，再从 3/4 方向看。
    if (geometry.boundingSphere) {
        const sphereCenter = geometry.boundingSphere.center;
        geometry.translate(-sphereCenter.x, -sphereCenter.y, -sphereCenter.z);
        geometry.computeBoundingSphere();
    }
    const radius = geometry.boundingSphere ? Math.max(0.001, geometry.boundingSphere.radius) : 1;
    const material = new THREE.MeshStandardMaterial({
        color: 0x8fa4c8, metalness: 0.15, roughness: 0.75, flatShading: true,
        // 双面渲染：ASCII STL 常有不一致缠绕，单面剔除会让整面消失。
        side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    const scene = new THREE.Scene();
    scene.add(mesh);
    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.6);
    keyLight.position.set(radius, radius * 1.6, radius * 2);
    scene.add(keyLight);
    const fill = new THREE.DirectionalLight(0xffffff, 0.5);
    fill.position.set(-radius, -radius, -radius);
    scene.add(fill);
    const camera = new THREE.PerspectiveCamera(45, WIDTH / HEIGHT, radius / 100, radius * 100);
    const dist = radius / Math.sin((22.5 * Math.PI) / 180) * 1.15;
    camera.position.set(0.646 * dist, 0.388 * dist, 0.646 * dist);
    camera.lookAt(0, 0, 0);
    let renderer: any = null;
    let dataUrl = '';
    try {
        renderer = new THREE.WebGLRenderer({antialias: true, alpha: true, preserveDrawingBuffer: true});
        renderer.setPixelRatio(1);
        renderer.setSize(WIDTH, HEIGHT, false);
        renderer.render(scene, camera);
        dataUrl = renderer.domElement.toDataURL('image/png');
    } finally {
        try { geometry.dispose(); } catch (e) { /* 忽略原因：几何释放失败不影响围栏渲染结果。 */ }
        try { material.dispose(); } catch (e) { /* 忽略原因：材质释放失败不影响围栏渲染结果。 */ }
        if (renderer) {
            try { renderer.dispose(); } catch (e) { /* 忽略原因：渲染器释放失败不影响围栏渲染结果。 */ }
            try { renderer.forceContextLoss(); } catch (e) { /* 忽略原因：无扩展时没有上下文可丢。 */ }
        }
    }
    if (!dataUrl) throw new Error('3D 渲染没有产出图像');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + WIDTH + '" height="' + HEIGHT +
        '" viewBox="0 0 ' + WIDTH + ' ' + HEIGHT + '"><image width="' + WIDTH + '" height="' + HEIGHT +
        '" href="' + dataUrl + '"/></svg>';
    cache.set(key, svg);
    return svg;
}
