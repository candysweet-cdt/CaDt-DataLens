// interaction-motion-geometry.ts：灯箱原图飞行时的视口坐标、裁剪及中途反向插值。
// 只计算图片本身的显示范围；object-fit 留白和滚动容器裁掉的部分不应突然显露。
type Rect = {left: number; top: number; width: number; height: number};
export type PhotoGeometry = {image: Rect; clip: Rect; radius: number};

function position(value: string, delta: number) {
    if (value === 'left' || value === 'top') return 0;
    if (value === 'right' || value === 'bottom') return delta;
    if (value.endsWith('%')) return delta * parseFloat(value) / 100;
    if (value.endsWith('px')) return parseFloat(value);
    return delta / 2;
}

const cut = /^(hidden|clip|auto|scroll|overlay)$/;
/** viewport 缺省为整个窗口；容器内灯箱传入宿主矩形，把裁剪限定在宿主范围内。 */
export function photoGeometry(img: HTMLImageElement, viewport?: Rect): PhotoGeometry | null {
    if (!img.isConnected || !img.getClientRects().length) return null;
    const bounds = img.getBoundingClientRect(), style = getComputedStyle(img);
    if (!bounds.width || !bounds.height || style.visibility !== 'visible') return null;
    const w = img.naturalWidth || bounds.width, h = img.naturalHeight || bounds.height;
    const fit = style.objectFit;
    const scale = fit === 'cover' ? Math.max(bounds.width / w, bounds.height / h) :
        fit === 'scale-down' ? Math.min(1, bounds.width / w, bounds.height / h) : Math.min(bounds.width / w, bounds.height / h);
    const width = fit === 'fill' ? bounds.width : fit === 'none' ? w : w * scale;
    const height = fit === 'fill' ? bounds.height : fit === 'none' ? h : h * scale;
    const [x, y] = style.objectPosition.split(/\s+/);
    const image = {left: bounds.left + position(x, bounds.width - width),
        top: bounds.top + position(y, bounds.height - height), width, height};
    const view = viewport || {left: 0, top: 0, width: innerWidth, height: innerHeight};
    let l = Math.max(view.left, bounds.left, image.left), r = Math.min(view.left + view.width, bounds.right, image.left + width);
    let t = Math.max(view.top, bounds.top, image.top), b = Math.min(view.top + view.height, bounds.bottom, image.top + height);
    let radius = parseFloat(style.borderTopLeftRadius) || 0;
    for (let node = img.parentElement; node; node = node.parentElement) {
        const s = getComputedStyle(node);
        if (s.opacity === '0') return null;
        if (cut.test(s.overflowX) || cut.test(s.overflowY)) {
            const p = node.getBoundingClientRect(), x = p.left + node.clientLeft, y = p.top + node.clientTop;
            if (cut.test(s.overflowX)) { l = Math.max(l, x); r = Math.min(r, x + node.clientWidth); }
            if (cut.test(s.overflowY)) { t = Math.max(t, y); b = Math.min(b, y + node.clientHeight); }
            radius = Math.max(radius, parseFloat(s.borderTopLeftRadius) || 0);
        }
    }
    if (r - l < 2 || b - t < 2) return null;
    return {image, clip: {left: l, top: t, width: r - l, height: b - t}, radius};
}

export function blendGeometry(a: PhotoGeometry, b: PhotoGeometry, t: number): PhotoGeometry {
    const mix = (v: number, w: number) => v + (w - v) * t;
    const tween = (x: Rect, y: Rect) => ({
        left: mix(x.left, y.left), top: mix(x.top, y.top),
        width: mix(x.width, y.width), height: mix(x.height, y.height),
    });
    return {image: tween(a.image, b.image), clip: tween(a.clip, b.clip), radius: mix(a.radius, b.radius)};
}

export function photoMask(g: PhotoGeometry, b: Rect) {
    const r = g.clip;
    return 'inset(' + (r.top - b.top) + 'px ' + (b.width - r.left + b.left - r.width) + 'px ' +
        (b.height - r.top + b.top - r.height) + 'px ' + (r.left - b.left) + 'px round ' + g.radius + 'px)';
}

export function photoTransform(g: PhotoGeometry, b: Rect, img: HTMLImageElement) {
    const r = g.image;
    return 'translate3d(' + (r.left - b.left) + 'px,' + (r.top - b.top) + 'px,0) scale(' +
        (r.width / img.offsetWidth) + ',' + (r.height / img.offsetHeight) + ')';
}
