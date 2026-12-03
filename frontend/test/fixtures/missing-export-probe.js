// missing-export-probe.js —— check-undefined-idents 的自测夹具（故意写错，别改对）。
//
// 为什么单独一份：undeclared-probe.js 里同时有 TS2304，旧门靠它就红了，
// 于是「导入一个对方根本没有的名字」这一类（TS2305）一直没被单独证明能抓到。
// 2026-12-03 的真实事故正是这一类：`import {dirTreeLines as X}` 而对方导出的是
// renderDirTreeText —— 四道门里只有 build 发现。
//
// 本文件只含 TS2305：一个模块完全不存在的导出名（连裸用都没有，避免掺进 TS2304）。
import {notExportedAnywhere} from '../../src/ai/panel/pure-format.ts';

export const probe = notExportedAnywhere;
