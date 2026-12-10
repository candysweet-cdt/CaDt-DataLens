// model-parse.ts：3D 模型的纯解析（无 DOM、无 three 依赖）。
// STL（二进制 / ASCII）与 OBJ（顶点 + 三角面）统一输出扁平顶点坐标，每三角面 9 个数。
// 两个消费方：3D 文件视图（editor-model-view）与 ```model 围栏（render/model-render）。

export const MAX_MODEL_TRIANGLES = 2_000_000;
// 围栏是回答里的示意模型，限额比文件视图更紧，防止一份超大 STL 卡住会话。
export const MAX_FENCE_TRIANGLES = 100_000;

export function parseStl(buffer: ArrayBuffer, maxTriangles: number = MAX_MODEL_TRIANGLES): Float32Array {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const binarySizeOk = bytes.length >= 84 && 84 + view.getUint32(80, true) * 50 === bytes.length;
    if (binarySizeOk) {
        const count = view.getUint32(80, true);
        if (count > maxTriangles) throw new Error('模型三角面超过 ' + maxTriangles + '，已拒绝');
        const out = new Float32Array(count * 9);
        let offset = 84;
        for (let i = 0; i < count; i++) {
            offset += 12; // 法线跳过，交给 three 重算
            for (let j = 0; j < 9; j++) {
                out[i * 9 + j] = view.getFloat32(offset, true);
                offset += 4;
            }
            offset += 2; // 属性字节数
        }
        return out;
    }
    const text = new TextDecoder('utf-8').decode(bytes);
    return parseAsciiStl(text, maxTriangles);
}

export function parseAsciiStl(text: string, maxTriangles: number = MAX_MODEL_TRIANGLES): Float32Array {
    const values: number[] = [];
    const re = /vertex\s+(-?[\d.eE+]+)\s+(-?[\d.eE+]+)\s+(-?[\d.eE+]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        values.push(Number(m[1]), Number(m[2]), Number(m[3]));
        if (values.length > maxTriangles * 9) throw new Error('模型三角面超过 ' + maxTriangles + '，已拒绝');
    }
    if (!values.length) throw new Error('没有解析到 STL 三角面');
    return new Float32Array(values);
}

// OBJ：只取 v 与 f（f 支持 v、v/vt、v//vn、v/vt/vn，多边形按扇形三角化）。
export function parseObj(text: string, maxTriangles: number = MAX_MODEL_TRIANGLES): Float32Array {
    const verts: number[] = [];
    const out: number[] = [];
    const resolve = (token: string): number => {
        const raw = parseInt(token, 10);
        if (!Number.isFinite(raw) || raw === 0) throw new Error('OBJ 面引用了无效顶点：' + token);
        const idx = raw > 0 ? raw - 1 : verts.length / 3 + raw;
        if (idx < 0 || idx * 3 + 2 >= verts.length) throw new Error('OBJ 面引用了越界顶点：' + token);
        return idx;
    };
    for (const line of String(text || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('v ')) {
            const parts = trimmed.split(/\s+/);
            verts.push(Number(parts[1]) || 0, Number(parts[2]) || 0, Number(parts[3]) || 0);
        } else if (trimmed.startsWith('f ')) {
            const tokens = trimmed.split(/\s+/).slice(1);
            if (tokens.length < 3) continue;
            const first = resolve(tokens[0].split('/')[0]);
            for (let i = 1; i + 1 < tokens.length; i++) {
                const b = resolve(tokens[i].split('/')[0]);
                const c = resolve(tokens[i + 1].split('/')[0]);
                out.push(verts[first * 3], verts[first * 3 + 1], verts[first * 3 + 2]);
                out.push(verts[b * 3], verts[b * 3 + 1], verts[b * 3 + 2]);
                out.push(verts[c * 3], verts[c * 3 + 1], verts[c * 3 + 2]);
                if (out.length > maxTriangles * 9) throw new Error('模型三角面超过 ' + maxTriangles + '，已拒绝');
            }
        }
    }
    if (!out.length) throw new Error('没有解析到 OBJ 三角面');
    return new Float32Array(out);
}

// 围栏按内容嗅探：有 facet / solid 按 ASCII STL，有 v + f 行按 OBJ。
export function parseModelText(text: string, maxTriangles: number = MAX_FENCE_TRIANGLES): Float32Array {
    const body = String(text || '');
    if (/\bfacet\b|\bsolid\b/i.test(body)) return parseAsciiStl(body, maxTriangles);
    if (/^\s*v\s/m.test(body) && /^\s*f\s/m.test(body)) return parseObj(body, maxTriangles);
    throw new Error('无法识别模型格式（支持 ASCII STL / OBJ 文本）');
}
