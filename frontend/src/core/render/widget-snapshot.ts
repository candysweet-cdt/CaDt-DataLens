// 仅接收宿主绘制的图，不修复用户输入。逐元素校验独立文档，禁止 HTML、样式表及外部引用。
const shapes = new Set(['svg','g','rect','text','tspan','path','line','polygon','polyline','circle','ellipse',
    'defs','clipPath','linearGradient','radialGradient','stop','title','desc','image']);
export function checkedSnapshot(xml: string, png = false) {
    const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
    const root = doc.documentElement;
    if (doc.doctype || doc.childNodes.length !== 1 || root.localName !== 'svg' ||
        !['width','height'].every(k => Number(root.getAttribute(k)) > 0 && Number.isFinite(Number(root.getAttribute(k))))) {
        throw new Error('快照格式或尺寸有误');
    }
    for (const el of doc.querySelectorAll('*')) {
        if (!shapes.has(el.localName) || el.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('快照包含不支持的元素');
        for (const attr of el.attributes) {
            const name = attr.localName, value = attr.value;
            if (attr.namespaceURI === 'http://www.w3.org/2000/xmlns/') continue;
            if (name === 'href') {
                if (png && el.localName === 'image' && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(value)) continue;
                throw new Error('快照包含非本地图片');
            }
            if (/^(?:on\w*|src|style|base)$/i.test(name) || /[\\]|@import|(?:https?|data|javascript):|var\s*\(/i.test(value) ||
                (/url\s*\(/i.test(value) && !/^url\(#[\w.-]+\)$/.test(value))) throw new Error('快照包含不安全的属性：' + name);
        }
    }
    return new XMLSerializer().serializeToString(root);
}
