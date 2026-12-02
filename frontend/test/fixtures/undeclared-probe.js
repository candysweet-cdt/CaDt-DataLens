// undeclared-probe.js —— check-undefined-idents 的自测夹具（故意写错，别改对）。
// 覆盖门要抓的三类：
//   ① 裸用从未声明的标识符        → TS2304
//   ② 从一个模块导入它没导出的名字 → TS2459
//   ③ 访问不存在的属性            → TS2339（本门不认，下面只用来确认噪音不被误判）
import {notExportedAnywhere} from '../../src/ai/panel/pure-format.ts';

export function probe() {
    return [notExportedAnywhere, neverDeclaredAnywhere];
}

export function quiet() {
    // 只是属性访问噪音：本门不该因此报红
    return {}.missingProp;
}
