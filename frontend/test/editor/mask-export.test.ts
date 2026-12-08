// mask-export.test.ts：数据脱敏导出纯函数层（editor/mask-export.js，data-mask-export.md §5）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {readAllStyles} from '../_helpers/css.ts';
import {
    MASK_RULES,
    applyMaskRule,
    fnv1aHex8,
    maskTable,
    maskPreview,
    ruleSlotFor,
    loadSavedRules,
    saveRules,
} from '../../src/editor/tools/mask-export.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '../..', rel), 'utf8');

// ── 规则集 ───────────────────────────────────────────────────────────────

test('MASK_RULES：方案 §3.1 的九条规则，id 稳定', () => {
    assert.deepEqual(MASK_RULES.map((r) => r.id),
        ['none', 'phone', 'idcard', 'email', 'name', 'ip', 'hash', 'blank', 'regex']);
});

// ── 单元格规则 ───────────────────────────────────────────────────────────

test('phone：11 位手机号前 3 后 4；非手机号形态原样（词边界防部分打码）', () => {
    assert.equal(applyMaskRule('phone', '13812345678'), '138****5678');
    assert.equal(applyMaskRule('phone', '座机 010-12345678 原样'), '座机 010-12345678 原样');
    // 文本内嵌手机号也命中（中文与数字之间是 ）
    assert.equal(applyMaskRule('phone', '联系 13812345678 或邮件'), '联系 138****5678 或邮件');
    // 审查回归：12/13 位长数字串整体原样（无词边界时会部分打码泄漏中间 3 位）
    assert.equal(applyMaskRule('phone', '138000000001'), '138000000001');
    assert.equal(applyMaskRule('phone', '1380000000012'), '1380000000012');
    assert.equal(applyMaskRule('phone', ''), '');
    assert.equal(applyMaskRule('phone', null), '');
});

test('idcard：18 位（含 X）与前 6 后 4 中间 8 星；15 位形态', () => {
    assert.equal(applyMaskRule('idcard', '110101199003074258'), '110101********4258');
    assert.equal(applyMaskRule('idcard', '11010119900307425X'), '110101********425X');
    assert.equal(applyMaskRule('idcard', '110101900307425'), '110101*****7425');
    // 审查回归：19 位整体原样（无尾  会留尾巴）
    assert.equal(applyMaskRule('idcard', '1101011990030742589'), '1101011990030742589');
    assert.equal(applyMaskRule('idcard', 'not-an-id'), 'not-an-id');
});

test('email：首字符 + *** + 域名', () => {
    assert.equal(applyMaskRule('email', 'zhangsan@example.com'), 'z***@example.com');
    assert.equal(applyMaskRule('email', 'a@b.cn'), 'a***@b.cn');
    assert.equal(applyMaskRule('email', '无邮箱文本'), '无邮箱文本');
});

test('name：整格 1–4 位汉字才按姓名口径；说明类文本原样', () => {
    assert.equal(applyMaskRule('name', '张三'), '张**');
    assert.equal(applyMaskRule('name', '欧阳雪梅'), '欧**'); // 方案口径：其余固定两星（复姓朴素语义，已 pin）
    assert.equal(applyMaskRule('name', 'Tom'), 'Tom');
    assert.equal(applyMaskRule('name', '王'), '*');
    // 审查回归：整格口径——内嵌中文块（说明/备注列）不再被撕碎
    assert.equal(applyMaskRule('name', '今天天气很好'), '今天天气很好');
    assert.equal(applyMaskRule('name', '备注：张三'), '备注：张三');
});

test('ip：IPv4 末段打码；IPv6 原样', () => {
    assert.equal(applyMaskRule('ip', '192.168.1.104'), '192.168.1.***');
    assert.equal(applyMaskRule('ip', '网关 10.0.0.1 与 8.8.8.8'), '网关 10.0.0.*** 与 8.8.8.***');
    assert.equal(applyMaskRule('ip', '2001:db8::1'), '2001:db8::1');
});

test('hash：同值同 8 位码，保持可连接性；不同值不同码', () => {
    const a1 = applyMaskRule('hash', '13812345678');
    const a2 = applyMaskRule('hash', '13812345678');
    const b = applyMaskRule('hash', '13900000000');
    assert.equal(a1, a2);
    assert.notEqual(a1, b);
    assert.match(a1, /^[0-9a-f]{8}$/);
});

test('blank：置空；none：原样；非字符串值转字符串', () => {
    assert.equal(applyMaskRule('blank', 'x'), '');
    assert.equal(applyMaskRule('none', 'keep'), 'keep');
    assert.equal(applyMaskRule('none', 42), '42');
});

test('regex：自定义替换生效；非法正则原样兜底（预览阶段标红拦截）', () => {
    assert.equal(applyMaskRule('regex', '订单 A-1 订单 A-2', {pattern: 'A-\\d', replacement: 'A-*'}),
        '订单 A-* 订单 A-*');
    assert.equal(applyMaskRule('regex', 'abc', {pattern: '([a', replacement: 'x'}), 'abc'); // 非法不 throw
    assert.equal(applyMaskRule('regex', 'abc', {}), 'abc'); // 空 pattern 原样
});

test('fnv1aHex8：确定性 + 8 位十六进制', () => {
    assert.equal(fnv1aHex8('hello'), fnv1aHex8('hello'));
    assert.match(fnv1aHex8('hello'), /^[0-9a-f]{8}$/);
    assert.notEqual(fnv1aHex8('hello'), fnv1aHex8('world'));
});

// ── 整表 / 预览 ──────────────────────────────────────────────────────────

test('maskTable：按列规则应用；未指定列原样且值转字符串', () => {
    const headers = ['姓名', '手机', '城市'];
    const rows = [['张三', '13812345678', 42], ['李四', '13900000000', '上海']];
    const out = maskTable(headers, rows, [{id: 'name'}, {id: 'phone'}, {id: 'none'}]);
    assert.deepEqual(out.headers, ['姓名', '手机', '城市']);
    assert.deepEqual(out.rows[0], ['张**', '138****5678', '42']);
    assert.deepEqual(out.rows[1], ['李**', '139****0000', '上海']);
});

test('maskPreview：抽样 n 行，前后对照 + active 标记；只脱敏前 n 行（审查 P1 性能口径）', () => {
    const headers = ['a', 'b'];
    const rows = [[1, 'x'], [2, 'y'], [3, 'z']];
    const view = maskPreview(headers, rows, [{id: 'blank'}, {id: 'none'}], 2);
    assert.equal(view.columns[0].active, true);
    assert.equal(view.columns[1].active, false);
    assert.equal(view.samples.length, 2);
    assert.deepEqual(view.samples[0][0], {raw: '1', masked: ''});
    assert.deepEqual(view.samples[0][1], {raw: 'x', masked: 'x'});
    // 第 n 行之后不进预览（等价于不参与本次脱敏计算）
    assert.equal(view.samples.every((row) => row[0].raw !== '3'), true);
});

test('maskTable：空表 / null 值安全', () => {
    assert.deepEqual(maskTable([], [], null), {headers: [], rows: []});
    const out = maskTable(['a'], [[null]], [{id: 'blank'}]);
    assert.deepEqual(out.rows, [['']]);
});

// ── 规则记忆 ─────────────────────────────────────────────────────────────

test('ruleSlotFor：扩展名 + 列名摘要分档；同结构同槽、异结构异槽', () => {
    const slotCsv = ruleSlotFor('users.csv', ['id', 'name']);
    const slotCsv2 = ruleSlotFor('orders.csv', ['id', 'name']);
    const slotOther = ruleSlotFor('users.csv', ['id', 'name', 'email']);
    const slotTsv = ruleSlotFor('users.tsv', ['id', 'name']);
    assert.equal(slotCsv, slotCsv2); // 同扩展名 + 同列名结构 → 同档
    assert.notEqual(slotCsv, slotOther);
    assert.notEqual(slotCsv, slotTsv);
    assert.match(slotCsv, /^csv-[0-9a-f]+$/);
});

// saveRules / loadSavedRules 依赖 localStorage（kv-store），node 环境没有——只做接口形状验证
test('loadSavedRules：无 localStorage 时安全返回 null（不 throw）', () => {
    assert.equal(loadSavedRules('anything'), null);
});

// ── 接线对账 ─────────────────────────────────────────────────────────────

test('接线：菜单项 + 对话框走 modal-shell + 工厂控件 + 副本红线', () => {
    const csv = read('src/editor/views/editor-csv-view.ts');
    assert.match(csv, /label: '脱敏导出…', icon: 'shield'/);
    assert.match(csv, /openCsvMaskDialog\(doc\)/);
    // 外壳走 core/ui/modal-shell（内部注册 overlay-stack）
    assert.match(csv, /createModal\(\{\s*id: 'csv-mask-dialog',\s*mask: 'none',/);
    // 控件一律走工厂（form-controls 硬规范）
    assert.match(csv, /createSelect\(\{\s*options: MASK_RULES\.map/);
    assert.match(csv, /createInput\(\{attrs: \{placeholder: '正则 pattern/);
    // 导出走 SaveFileDialog + SaveFile（副本），文件名带 -masked 后缀
    assert.match(csv, /SaveFileDialog\(stem \+ '-masked\.' \+ ext\)/);
    assert.match(csv, /SaveFile\(dest, bom \+ text, '', false, 'utf-8'\)/);
    // 预览是强制步骤（对话框常显抽样对照）
    assert.match(csv, /renderPreview\(\);/);
    // regex 非法标红不导出
    assert.match(csv, /exportBtn\.disabled = regexInvalid;/);
    // 无 localStorage 记忆不 throw（kv-store 层已兜）
    assert.match(csv, /loadSavedRules\(slot\)/);
    assert.match(csv, /saveRules\(slot, applied\)/);
    // storage-keys 已登记
    assert.match(read('src/core/storage-keys.ts'), /export const MASK_RULES_KEY = 'cadt\.mask\.rules\.v1';/);
});

test('样式已落 style.css', () => {
    assert.match(readAllStyles(), /\.csv-mask-dlg \{/);
});
