// Vite 的 ?raw 导入：把文件原文作为字符串导入（app-links / main 的 bundled 文档）。
declare module '*?raw' {
    const content: string;
    export default content;
}
