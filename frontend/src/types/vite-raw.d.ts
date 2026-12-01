// Vite 的 ?raw 导入：把文件原文作为字符串导入（app-links / main 的 bundled 文档）。
declare module '*?raw' {
    const content: string;
    export default content;
}

// Vite 注入的 import.meta.env（main.js 用它判断 DEV 以决定是否加载 mock 后端）。
interface ImportMeta {
    readonly env?: {
        readonly DEV?: boolean;
        readonly PROD?: boolean;
        readonly MODE?: string;
        readonly [key: string]: unknown;
    };
}
