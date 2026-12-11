// pdf.js 的 worker 入口：先补齐运行时 API 再加载 worker 主模块。
// ESM 按 import 语句顺序求值，所以 pdf-compat 一定先于 pdf.worker.min.mjs 执行；
// worker 是独立全局环境，主线程的补丁不会带进来，必须在这里再装一份。
import './pdf-compat.mjs';
import './pdf.worker.min.mjs';
