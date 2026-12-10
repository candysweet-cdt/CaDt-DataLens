// three-loader.ts：three.js 的懒加载单例（3D 文件视图与 ```model 围栏共用）。
// vendor 构建文件放 /vendor/three/three.module.min.js（MIT；来源与打包命令见 licenses 旁记录）。
const THREE_URL = '/vendor/three/three.module.min.js';

let threePromise: Promise<any> | null = null;

export function ensureThree(): Promise<any> {
    if (!threePromise) {
        threePromise = import(/* @vite-ignore */ THREE_URL).catch((err: any) => {
            threePromise = null;
            throw err;
        });
    }
    return threePromise;
}
