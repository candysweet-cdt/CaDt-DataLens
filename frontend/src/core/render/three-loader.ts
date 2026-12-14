// three-loader.ts：three.js 的懒加载单例（3D 文件视图与 ```model 围栏共用）。
// vendor 构建文件放 /vendor/three/three.module.min.js（MIT；来源与打包命令见 licenses 旁记录）。
//
// 为什么不用 import()：three 是 public/ 下的 ES module，Vite 在 dev 模式下会把
// import('/vendor/three/…') 当成源码模块去解析，直接报
// 「This file is in /public and will be copied as-is during build … should not be imported
// from source code」（实测 3D 视图与 ```model 围栏在 npm run dev 下全部失败）。
// 改用 <script type="module"> 注入 + 全局变量：浏览器原生加载 ESM，Vite 不介入。
const THREE_URL = '/vendor/three/three.module.min.js';
const GLOBAL_KEY = '__CADT_THREE__';

let threePromise: Promise<any> | null = null;

export function ensureThree(): Promise<any> {
    if (threePromise) return threePromise;
    const existing = (window as any)[GLOBAL_KEY];
    if (existing) return Promise.resolve(existing);
    threePromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.type = 'module';
        // 模块脚本里把导出挂到全局：three 的 ESM 没有 UMD 版本可注入
        script.textContent = 'import * as THREE from ' + JSON.stringify(THREE_URL) + ';' +
            'window[' + JSON.stringify(GLOBAL_KEY) + '] = THREE;';
        document.head.appendChild(script);
        // 轮询全局变量：<script type="module"> 的 onload 在 Vite dev 下不可靠
        // （模块脚本执行时序与 onload 触发顺序不一致，实测 onload 不触发、全局却已就绪）。
        const deadline = Date.now() + 8000;
        const tick = () => {
            const lib = (window as any)[GLOBAL_KEY];
            if (lib) { resolve(lib); return; }
            if (Date.now() > deadline) { threePromise = null; reject(new Error('three 库加载超时')); return; }
            setTimeout(tick, 30);
        };
        tick();
    });
    return threePromise;
}
