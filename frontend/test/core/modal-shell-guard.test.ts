// modal-shell-guard.test.ts —— 模态外壳的存量守卫（方案 docs/unfinished-plans/modal-shell.md §五）。
//
// 三条口径都「按文件基线只减不增」：新增代码不许再手抄外壳 / 手写点遮罩，想变绿就走
// core/ui/modal-shell.ts；基线里的文件是迁移对象，迁完一条删一条，不许加。
//
// 口径与 .cadt/tmp/scan-modal-shell.mjs 一致（该脚本只读、用于复核基线数字）：
//   ① 手抄「标准 .dialog 外壳」：同一文件里既有 dialog-head 又有 dialog-body 的类名
//      （`className = '…'` 或 `el('div', '…')`；(?<![\w-]) 排除 devtools-dialog-head 这类前缀变体，
//       注释里提到不算）；② 自建非 .dialog 外壳：进 overlayStack.open + 自绘 -modal/-dialog/-preview
//      类名且不含 dialog-head；③ 点遮罩关闭：`.target === mask` 一类，以及 mask/overlay 上的
//      无条件 click/mousedown/pointerdown 关闭监听。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

/** 外壳自身就是「正确实现」，三条口径都把它排除。 */
const SINK = 'core/ui/modal-shell.ts';

function walk(dir, out = []) {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (/\.(ts|js)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
    }
    return out;
}

const files = walk(SRC)
    .map((abs) => relative(SRC, abs).split(sep).join('/'))
    .filter((rel) => rel !== SINK)
    .sort();
const srcOf = (rel) => readFileSync(join(SRC, rel), 'utf8');

const HEAD_A = /className\s*=\s*['"`][^'"`]*(?<![\w-])dialog-head\b/;
const HEAD_B = /el\(\s*['"]div['"]\s*,\s*['"`][^'"`]*(?<![\w-])dialog-head\b/;
const BODY_A = /className\s*=\s*['"`][^'"`]*(?<![\w-])dialog-body\b/;
const BODY_B = /el\(\s*['"]div['"]\s*,\s*['"`][^'"`]*(?<![\w-])dialog-body\b/;
const SELF_A = /className\s*=\s*['"`][^'"`]*(?:-modal\b|-dialog\b|-preview\b|dialog-mask\b)/;
const SELF_B = /el\(\s*['"]div['"]\s*,\s*['"`][^'"`]*(?:-modal\b|-dialog\b|-preview\b|dialog-mask\b)/;
const MASKISH = /\.target\s*===\s*(?:[A-Za-z_$][\w$]*\.)*(?:mask|maskEl|root|overlay|wrap|backdrop|gsMask|dialogMask|quickSwitchMask)\b/i;
const LISTENER = /(?:^|[^\w$.])((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\.addEventListener\(\s*['"](?:click|mousedown|pointerdown)['"]\s*,\s*(?!\()([A-Za-z_$][\w$]*)\s*\)/g;
const NAMEISH = /(?:mask|maskEl|Mask|overlay|Overlay|root)$/;
// 行内箭头 / 匿名函数写法（`mask.addEventListener('click', () => close())`）同算一处；
// 只认同一行内闭合的形态，跨行写法由上面的 `.target === 遮罩` 判据覆盖，避免一处数两次。
const LISTENER_INLINE = /(?:^|[^\w$.])((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\.addEventListener\(\s*['"](?:click|mousedown|pointerdown)['"]\s*,\s*(?:\([^)]*\)\s*=>|function\s*\([^)]*\))\s*\{?[^\n]{0,120}?(?:close|onClose|dismiss|hide)[\w]*\s*\(/g;

// ---- 基线（2026-12-08 落地后实测）：只减不增 ----
// ① 手抄 .dialog 外壳：A/B 组 8 处全部迁完，基线清空 —— 再有新增直接红
const HAND_ROLLED_BASELINE: string[] = [];
// ② 自建非 .dialog 外壳 1：只剩全屏检索面板（gs-mask 族）。其余四族（db-preview /
//    devtools-dialog / orch-dialog / lifecycle-modal）已迁到 modal-shell + 家族别名。
//    面板族（diff / js / jp）按方案 §十三 判「不迁」，见第三条的点遮罩登记。
const SELF_BUILT_BASELINE = [
    'explorer/global-search.ts',
];
// ③ 点遮罩关闭 6 处 / 6 文件：全是「面板 / 全屏搜索」族（diff / schema / json-query /
//    global-search / palette / quick-switch），按 §十三 结论不迁——它们不是三段式模态卡片。
const MASK_CLICK_BASELINE = {
    'editor/tools/diff-dialog.ts': 1,
    'editor/tools/json-query.ts': 1,
    'editor/tools/schema-panel.ts': 1,
    'explorer/global-search.ts': 1,
    'shell/palette/palette.ts': 1,
    'shell/palette/quick-switch.ts': 1,
};

test('手抄 .dialog 外壳的文件只许减少（新代码请用 core/ui/modal-shell）', () => {
    const actual = files.filter((rel) => {
        const src = srcOf(rel);
        const hasHead = HEAD_A.test(src) || HEAD_B.test(src);
        const hasBody = BODY_A.test(src) || BODY_B.test(src);
        return hasHead && hasBody;
    });
    const extra = actual.filter((rel) => !HAND_ROLLED_BASELINE.includes(rel));
    assert.deepEqual(extra, [],
        '以下文件新写了「dialog-head + dialog-body」手抄外壳（应改用 core/ui/modal-shell 的 openModal/createModal）：\n' +
        extra.join('\n'));
    const stale = HAND_ROLLED_BASELINE.filter((rel) => !actual.includes(rel));
    assert.deepEqual(stale, [],
        '这些文件已不再手抄外壳，请把基线条目删掉（基线只减不增）：\n' + stale.join('\n'));
});

test('自建非 .dialog 外壳的文件只许减少', () => {
    const actual = files.filter((rel) => {
        const src = srcOf(rel);
        if (!/overlayStack\.open\(/.test(src)) return false;
        // 已经走外壳的文件不算自建：它的类名由 cardClass 传进来，不再自己拼 DOM。
        // 已知缺口：一个文件若既用外壳、又给另一处手搓非 .dialog 外壳，会被这条整片免检；
        // 兜底靠第一条（手抄 .dialog 外壳基线 0）与人工 review——真出现时再收窄成按调用点判定。
        if (/createModal\(|openModal\(/.test(src)) return false;
        if (HEAD_A.test(src) || HEAD_B.test(src)) return false;
        return SELF_A.test(src) || SELF_B.test(src);
    });
    const extra = actual.filter((rel) => !SELF_BUILT_BASELINE.includes(rel));
    assert.deepEqual(extra, [],
        '以下文件新写了自己拼的遮罩/卡片外壳（应改用 core/ui/modal-shell）：\n' + extra.join('\n'));
    const stale = SELF_BUILT_BASELINE.filter((rel) => !actual.includes(rel));
    assert.deepEqual(stale, [],
        '这些文件已不再自建外壳，请把基线条目删掉：\n' + stale.join('\n'));
});

test('手写点遮罩关闭只许减少（两种写法都算）', () => {
    const actual = {};
    for (const rel of files) {
        const src = srcOf(rel);
        let hits = 0;
        src.split(/\r?\n/).forEach((line) => {
            if (/\.target\s*===\s*/.test(line) && MASKISH.test(line)) hits++;
            LISTENER.lastIndex = 0;
            let m;
            while ((m = LISTENER.exec(line)) !== null) {
                if (NAMEISH.test(m[1])) hits++;
            }
            LISTENER_INLINE.lastIndex = 0;
            while ((m = LISTENER_INLINE.exec(line)) !== null) {
                if (NAMEISH.test(m[1])) hits++;
            }
        });
        if (hits) actual[rel] = hits;
    }

    const extra = Object.keys(actual).filter((rel) => !(rel in MASK_CLICK_BASELINE));
    assert.deepEqual(extra, [],
        '以下文件新写了手写点遮罩关闭（应传 closeOnMaskClick 给 core/ui/modal-shell）：\n' + extra.join('\n'));

    const grown = Object.entries(actual)
        .filter(([rel, n]) => n > (MASK_CLICK_BASELINE[rel] || 0))
        .map(([rel, n]) => rel + ': ' + n + ' 处（基线 ' + (MASK_CLICK_BASELINE[rel] || 0) + '）');
    assert.deepEqual(grown, [], '以下文件的点遮罩关闭变多了（基线只减不增）：\n' + grown.join('\n'));

    const stale = Object.keys(MASK_CLICK_BASELINE).filter((rel) => !(rel in actual));
    assert.deepEqual(stale, [],
        '这些文件已没有手写点遮罩关闭，请把基线条目删掉：\n' + stale.join('\n'));
});
