// model-parse.ts：3D 模型的纯解析（无 DOM、无 three 依赖）。
// STL（二进制 / ASCII）与 OBJ（顶点 + 三角面）统一输出扁平顶点坐标，每三角面 9 个数。
// 两个消费方：3D 文件视图（editor-model-view）与 ```model 围栏（render/model-render）。

export const MAX_MODEL_TRIANGLES = 2_000_000;
// 围栏是回答里的示意模型，限额比文件视图更紧，防止一份超大 STL 卡住会话。
export const MAX_FENCE_TRIANGLES = 100_000;

// 浮点字面量：允许符号与科学计数法（含负指数——1.5e-3 这类导出器写法，旧正则会整点漏掉）。
const FLOAT = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?';
const STL_VERTEX_SOURCE = 'vertex\\s+(' + FLOAT + ')\\s+(' + FLOAT + ')\\s+(' + FLOAT + ')';

export function parseStl(buffer: ArrayBuffer, maxTriangles: number = MAX_MODEL_TRIANGLES): Float32Array {
    const bytes = new Uint8Array(buffer);
    if (bytes.length >= 84) {
        const view = new DataView(buffer);
        const count = view.getUint32(80, true);
        const payload = bytes.length - 84;
        const exact = count > 0 && payload === count * 50;
        // 尾部多出的填充/换行不算错：声明的面数放得下、且头部不像 ASCII 时仍按二进制读。
        const slack = count > 0 && payload > count * 50 && payload - count * 50 < 2048;
        const head = new TextDecoder('utf-8').decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
        const looksAscii = /\bfacet\b|\bvertex\b/i.test(head) || /^\s*solid\b/i.test(head);
        if (exact || (slack && !looksAscii)) {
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
    }
    const text = new TextDecoder('utf-8').decode(bytes);
    return parseAsciiStl(text, maxTriangles);
}

export function parseAsciiStl(text: string, maxTriangles: number = MAX_MODEL_TRIANGLES): Float32Array {
    const values: number[] = [];
    const re = new RegExp(STL_VERTEX_SOURCE, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        const x = Number(m[1]);
        const y = Number(m[2]);
        const z = Number(m[3]);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            throw new Error('STL 顶点数值超出可表示范围：' + m[0]);
        }
        values.push(x, y, z);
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

// 围栏按内容嗅探：OBJ 优先（OBJ 注释里出现 solid / facet 很常见），其次才是 ASCII STL。
export function parseModelText(text: string, maxTriangles: number = MAX_FENCE_TRIANGLES): Float32Array {
    const body = String(text || '');
    const hasObj = /^\s*v\s+\S/m.test(body) && /^\s*f\s+\S/m.test(body);
    const hasStl = /\bfacet\b/i.test(body) && /\bvertex\b/i.test(body);
    if (hasObj) return parseObj(body, maxTriangles);
    if (hasStl) return parseAsciiStl(body, maxTriangles);
    throw new Error('无法识别模型格式（支持 ASCII STL / OBJ 文本）');
}
