// 表格与代码等全屏预览共用的对话框骨架。宿主负责尺寸和关闭生命周期，
// 这里统一标题、可访问性和应用级回退的定位。
export function createPreviewLayer(host:HTMLElement, label:string, caption:string) {
    const layer = document.createElement('div');
    layer.className = 'ai-table-fullscreen' + (host === document.body ? ' ai-table-fullscreen-fixed' : '');
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-label', label);
    layer.setAttribute('aria-modal', 'true');
    const head = document.createElement('div');
    head.className = 'ai-table-fullscreen-head';
    const title = document.createElement('span');
    title.className = 'ai-table-fullscreen-title';
    title.textContent = caption;
    head.append(title);
    layer.append(head);
    return {layer, head};
}
