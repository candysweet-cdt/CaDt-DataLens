// toolbox-pane.ts：应用页面「工具箱」——时间戳 / Base64 / URL / Hex / Unicode / JWT /
// 正则 / Cron 轻量转换（docs/unfinished-plans/codec-toolbox.md + 路线图 §4.2）。
// 转换引擎全在 core/codec.js + core/humanize.js + core/regex-test.js，本文件只做编排与 DOM。
//
// 设计要点：
//   · 时间戳类转换器按**行**批量处理（日志场景整段粘贴，失败行不中断、行号对齐）；
//   · 其余转换器整段处理；
//   · JWT 只解码不验签，页面常驻「未验证签名」徽标明示；
//   · 正则测试器：用户正则放 Worker 执行（regex-worker.js），200ms 超时 terminate 重建，
//     主线程禁止同步跑用户正则（灾难性回溯会卡死页面）；
//   · 无持久化（无状态转换器，每次打开干净输入），无弹层，无全局快捷键。

import './devtools.css';
import {el} from '../core/dom.ts';
import {createSelect, createTextarea, createInput, createCheckbox} from '../core/form-controls.js';
import {createBadge} from '../core/badge.ts';
import {copyTextToClipboard} from '../core/clipboard.ts';
import {formatFullTime} from '../core/humanize.ts';
import {formats} from '../core/formats.js';
import {parseJson} from '../core/json-safe.ts';
import {parseCronSpec, cronNextTimes} from '../core/cron-next.ts';
import {REGEX_FLAGS, DEFAULT_MATCH_LIMIT} from '../core/regex-test.ts';
import {
    timestampLinesToFormats,
    dateTimeLinesToEpoch,
    base64EncodeUtf8,
    base64DecodeUtf8,
    urlEncode,
    urlDecode,
    textToHex,
    hexToText,
    unicodeEscape,
    unicodeUnescape,
    decodeJwt,
} from '../core/codec.ts';

// 转换器清单（顺序即下拉顺序）。lineMode = 逐行批量；options = 输出选项。
type Dict = Record<string, any>;
interface Converter {
    id: string; label: string; lineMode?: boolean; custom?: string; hint?: string;
    options?: Array<{value: string, label: string}>;
}
interface ToolboxDeps {flash?: (msg: string) => void}
interface ToolboxState {
    converter: Converter; option: string; timer: number; output: string;
    regexWorker: Worker | null; regexSeq: number; regexTimer: number;
    regexFlags: Set<string>; regexTruncated?: boolean;
}

const CONVERTERS: Converter[] = [
    {id: 'timestamp', label: '时间戳 → 时间', lineMode: true, options: [
        {value: 'local', label: '本地时间'},
        {value: 'iso', label: 'ISO 8601'},
        {value: 'rfc2822', label: 'RFC 2822 (UTC)'},
        {value: 'relative', label: '相对时间'},
    ], hint: '每行一个 epoch：10 位=秒、13 位=毫秒、16 位=微秒，自动识别'},
    {id: 'timestamp-reverse', label: '时间串 → epoch', lineMode: true, options: [
        {value: 's', label: '秒'},
        {value: 'ms', label: '毫秒'},
    ], hint: '每行一个 ISO 8601 或 YYYY-MM-DD HH:mm:ss（本地时区）'},
    {id: 'base64-encode', label: 'Base64 编码', hint: 'UTF-8 安全'},
    {id: 'base64-decode', label: 'Base64 解码', hint: '兼容 base64url（-_）与缺省 padding'},
    {id: 'url-encode', label: 'URL 编码', hint: 'encodeURIComponent 口径'},
    {id: 'url-decode', label: 'URL 解码', hint: 'decodeURIComponent 口径'},
    {id: 'hex-encode', label: 'Hex 编码', hint: 'UTF-8 字节序列，小写'},
    {id: 'hex-decode', label: 'Hex 解码', hint: '容错空白；非法 UTF-8 视为无效'},
    {id: 'unicode-encode', label: 'Unicode 转义', hint: '\\uXXXX；增补平面按代理对逐半输出'},
    {id: 'unicode-decode', label: 'Unicode 还原', hint: '支持 \\uXXXX 与 \\u{...} 两种读法'},
    {id: 'jwt', label: 'JWT 解码', hint: '只拆 header / payload，签名不验证'},
    {id: 'cron', label: 'Cron 下次执行', hint: '5 字段：分 时 日 月 周，支持 * , - /（与 AI 定时任务同语义；周 0/7=周日）'},
    {id: 'json-yaml', label: 'JSON → YAML', hint: '经 core/formats.js 的 yaml 驱动'},
    {id: 'yaml-json', label: 'YAML → JSON', hint: '美化输出（2 空格缩进）'},
    // 正则测试器（路线图 §4.2）：custom 头部（正则 + flags + 替换串），输入区当样例文本
    {id: 'regex', label: '正则测试', custom: 'regex', hint: 'Worker 隔离执行，200ms 超时防灾难性回溯'},
];

const DEBOUNCE_MS = 150;
const MAX_INPUT_CHARS = 1_000_000; // 1 MB 截断（工具箱场景够用，防大文本卡顿）
const REGEX_TIMEOUT_MS = 200;      // 单次执行超时：超时 terminate Worker 重建（路线图 §4.2）

// 工具箱页面工厂。deps：{flash} 可选（复制失败提示）。
export function createToolboxPane(deps: ToolboxDeps) {
    const state: ToolboxState = {
        converter: CONVERTERS[0], option: CONVERTERS[0].options?.[0]?.value ?? '',
        timer: 0, output: '',
        regexWorker: null, regexSeq: 0, regexTimer: 0, regexFlags: new Set(['g']),
    };
    const els: Dict = {};

    function mount(root: HTMLElement): () => void {
        root.classList.add('devtools-toolbox-root');
        const page = el('div', 'devtools-toolbox');
        root.append(page);
        els.page = page;
        buildHead(page);
        buildGrid(page);
        buildRegexHead(page);
        syncRegexHead();
        runConvert();
        return () => {
            if (state.timer) window.clearTimeout(state.timer);
            if (state.regexTimer) window.clearTimeout(state.regexTimer); // 挂起的正则超时随页面卸载（审查 P2）
            disposeRegexWorker(); // Worker 随页面卸载释放（守卫面：监听器/Worker/定时器全释放）
        };
    }

    function buildHead(page: HTMLElement): void {
        const head = el('div', 'devtools-toolbox-head');
        const converter = createSelect({options: CONVERTERS.map((c) => ({value: c.id, label: c.label}))});
        els.converter = converter.control;
        converter.control.addEventListener('change', () => {
            state.converter = CONVERTERS.find((c) => c.id === converter.control.value) || CONVERTERS[0];
            state.option = state.converter.options?.[0]?.value ?? '';
            // 切走正则转换器：作废在途作业（迟到的超时/回包由 seq + 转换器双守卫拦下，审查 P1）
            state.regexSeq++;
            state.regexTruncated = false;
            renderOptionSelect();
            els.hint.textContent = state.converter.hint || '';
            els.grid.classList.toggle('single', !state.converter.options);
            syncRegexHead();
            runConvert();
        });
        els.optionSel = createSelect({options: []});
        // 输出选项（本地时间 / ISO / 秒 / 毫秒…）切换要即时重算——审查发现此前漏挂监听，选项永远停在首项
        els.optionSel.control.addEventListener('change', () => {
            state.option = els.optionSel.control.value;
            runConvert();
        });
        renderOptionSelect();
        head.append(converter.element, els.optionSel.element);
        els.hint = el('span', 'devtools-toolbox-hint', state.converter.hint || '');
        head.append(els.hint);
        page.append(head);
        els.hint.textContent = state.converter.hint || '';
    }

    function renderOptionSelect(): void {
        els.optionSel.element.style.display = state.converter.options ? '' : 'none';
        els.optionSel.element.textContent = '';
        if (!state.converter.options) return;
        for (const opt of state.converter.options) {
            const item = el('option');
            (item as HTMLOptionElement).value = opt.value;
            item.textContent = opt.label;
            if (opt.value === state.option) (item as HTMLOptionElement).selected = true;
            els.optionSel.element.append(item);
        }
    }

    function buildGrid(page: HTMLElement): void {
        els.grid = el('div', 'devtools-toolbox-grid');
        const inCol = el('div', 'devtools-toolbox-col');
        inCol.append(el('div', 'devtools-toolbox-hint', '输入'));
        els.input = createTextarea({attrs: {placeholder: '粘贴要转换的内容…', spellcheck: 'false'}, rows: 12}).control;
        els.input.addEventListener('input', scheduleConvert);
        inCol.append(els.input);
        const outCol = el('div', 'devtools-toolbox-col');
        const outHead = el('div', 'devtools-toolbox-head');
        outHead.append(el('div', 'devtools-toolbox-hint', '输出'));
        els.jwtBadge = createBadge({text: '未验证签名', tone: 'warn'});
        els.jwtBadge.style.display = 'none';
        outHead.append(els.jwtBadge);
        const copyBtn = el('button', 'devtools-http-mini-btn', '复制全部');
        (copyBtn as HTMLButtonElement).type = 'button';
        copyBtn.addEventListener('click', () => {
            // 剪贴板 API 可能被拒（窗口非焦点）：失败走 flash 提示，不吞错
            copyTextToClipboard(state.output).catch(() => deps.flash?.('复制失败'));
        });
        outHead.append(copyBtn);
        outCol.append(outHead);
        els.output = el('div', 'devtools-toolbox-out');
        outCol.append(els.output);
        els.grid.append(inCol, outCol);
        page.append(els.grid);
    }

    // ── 正则测试器头部（路线图 §4.2）：正则 + flags 开关 + 替换串；输入区当样例文本 ──

    function buildRegexHead(page: HTMLElement): void {
        els.regexHead = el('div', 'devtools-toolbox-regex-head');
        els.regexPattern = createInput({attrs: {placeholder: '正则表达式，如 (\\w+)@(\\w+)\\.com', spellcheck: 'false'}}).control;
        els.regexPattern.addEventListener('input', scheduleConvert);
        els.regexHead.append(els.regexPattern);
        const flagGroup = el('div', 'devtools-toolbox-regex-flags');
        for (const item of REGEX_FLAGS) {
            const box = createCheckbox({label: item.flag + ' ' + item.label, checked: state.regexFlags.has(item.flag)});
            box.control.addEventListener('change', () => {
                if (box.control.checked) state.regexFlags.add(item.flag);
                else state.regexFlags.delete(item.flag);
                scheduleConvert();
            });
            flagGroup.append(box.element);
        }
        els.regexHead.append(flagGroup);
        els.regexReplace = createInput({attrs: {placeholder: '替换为…（$1 / $& / $<name>），空 = 不替换', spellcheck: 'false'}}).control;
        els.regexReplace.addEventListener('input', scheduleConvert);
        els.regexHead.append(els.regexReplace);
        page.append(els.regexHead);
    }

    /** 正则转换器与其他转换器共用输入/输出双栏，只切换专属头部的显隐与输入占位。 */
    function syncRegexHead(): void {
        if (!els.regexHead) return;
        const on = state.converter.custom === 'regex';
        els.regexHead.style.display = on ? '' : 'none';
        els.input.placeholder = on ? '粘贴样例文本…' : '粘贴要转换的内容…';
    }

    function ensureRegexWorker(): Worker {
        if (state.regexWorker) return state.regexWorker;
        state.regexWorker = new Worker(new URL('./regex-worker.ts', import.meta.url), {type: 'module'});
        return state.regexWorker;
    }

    function disposeRegexWorker(): void {
        if (!state.regexWorker) return;
        state.regexWorker.terminate(); // 超时 / 卸载路径都走这里，不留后台执行体
        state.regexWorker = null;
    }

    function runRegex(raw: string): void {
        if (state.regexTimer) window.clearTimeout(state.regexTimer);
        const pattern = els.regexPattern.value;
        if (!pattern.trim()) {
            // 空正则早退也要作废在途作业（审查 P2：删掉 pattern 后迟到的回包仍会渲染旧命中）
            state.regexSeq++;
            state.regexTimer = 0;
            renderRegexOutput(null);
            els.output.textContent = '— 输入正则表达式（flags 按需勾选）';
            return;
        }
        const id = ++state.regexSeq;
        const timer = window.setTimeout(() => {
            // 超时：terminate 防灾难性回溯拖死主线程；下一轮 runRegex 重建 Worker。
            // seq 校验保证被新一轮取代的旧定时器不再误杀当前作业；
            // 转换器校验保证 200ms 内切走别的转换器后，定时器不再把正则结果写进别人的输出区（审查 P1）
            if (id !== state.regexSeq || state.converter.custom !== 'regex') return;
            state.regexTimer = 0;
            disposeRegexWorker();
            renderRegexOutput({id, ok: false, error: '执行超时（' + REGEX_TIMEOUT_MS + 'ms）——正则可能存在灾难性回溯'});
        }, REGEX_TIMEOUT_MS);
        state.regexTimer = timer;
        try {
            const worker = ensureRegexWorker();
            worker.onmessage = (e) => {
                const data = e.data || {};
                if (data.id !== id || state.converter.custom !== 'regex') return; // 迟到回包不覆盖别的转换器（审查 P1）
                window.clearTimeout(timer);
                state.regexTimer = 0;
                renderRegexOutput(data);
            };
            worker.onerror = (e) => {
                window.clearTimeout(timer);
                state.regexTimer = 0;
                if (state.converter.custom !== 'regex') return; // 同上（审查 P1）
                renderRegexOutput({id, ok: false, error: 'Worker 执行失败：' + String((e as unknown as Error | null)?.message || e)});
            };
            worker.postMessage({
                id,
                pattern,
                flags: [...state.regexFlags].join(''),
                text: raw,
                replacement: els.regexReplace.value,
                limit: DEFAULT_MATCH_LIMIT,
            });
        } catch (e) {
            window.clearTimeout(timer);
            state.regexTimer = 0;
            renderRegexOutput({id, ok: false, error: 'Worker 创建失败：' + String((e as Error | null)?.message || e)});
        }
    }

    function renderRegexOutput(data: Dict | null): void {
        els.output.textContent = '';
        state.output = '';
        if (!data) return;
        if (!data.ok) {
            els.output.append(el('div', 'line-err', '— 无法执行：' + data.error));
            return;
        }
        const lines: string[] = [];
        const head = '命中 ' + data.count + ' 处' + (data.truncated ? '（仅显示前 ' + DEFAULT_MATCH_LIMIT + ' 条）' : '');
        els.output.append(el('div', 'devtools-toolbox-regex-count', head));
        lines.push(head);
        if (!data.count) {
            els.output.append(el('div', 'line-empty', '（无命中）'));
            lines.push('（无命中）');
        }
        data.matches.forEach((m: Dict, i: number) => {
            const bits = ['#' + i + ' @' + m.index + ' ' + JSON.stringify(m.text)];
            m.groups.forEach((g: Dict, gi: number) => {
                bits.push('$' + (gi + 1) + (g.present ? '=' + JSON.stringify(g.value) : '（未参与）'));
            });
            if (m.named) {
                for (const [k, v] of Object.entries(m.named)) bits.push('$<' + k + '>=' + JSON.stringify(v));
            }
            const row = el('div', undefined, bits.join('  '));
            els.output.append(row);
            lines.push(bits.join('  '));
        });
        if (data.replacementError) {
            const row = el('div', 'line-err', '— 替换预览失败：' + data.replacementError);
            els.output.append(row);
            lines.push(row.textContent);
        } else if (data.replacementText != null) {
            els.output.append(el('div', 'devtools-toolbox-regex-count', '替换预览'), el('div', undefined, data.replacementText));
            lines.push('替换预览', data.replacementText);
        }
        if (state.regexTruncated) {
            els.output.append(el('div', 'line-err', '⚠ 输入超过 1 MB，已截断处理'));
            lines.push('⚠ 输入超过 1 MB，已截断处理');
        }
        state.output = lines.join('\n');
    }

    function scheduleConvert(): void {
        if (state.timer) window.clearTimeout(state.timer);
        state.timer = window.setTimeout(() => {
            state.timer = 0;
            runConvert();
        }, DEBOUNCE_MS);
    }

    function runConvert(): void {
        const raw = els.input.value.slice(0, MAX_INPUT_CHARS);
        const truncated = els.input.value.length > MAX_INPUT_CHARS;
        state.output = '';
        els.output.textContent = '';
        els.jwtBadge.style.display = 'none';
        if (state.converter.id === 'jwt') {
            runJwt(raw);
            return;
        }
        if (state.converter.id === 'cron') {
            runCron(raw);
            return;
        }
        if (state.converter.custom === 'regex') {
            // 截断标记挂到 state：结果异步回包时由 renderRegexOutput 补在末尾（直接 append 会被回包渲染清掉）
            state.regexTruncated = truncated;
            runRegex(raw);
            return;
        }
        if (state.converter.lineMode) {
            const results = state.converter.id === 'timestamp'
                ? timestampLinesToFormats(raw, state.option as 'local' | 'iso' | 'rfc2822' | 'relative')
                : dateTimeLinesToEpoch(raw, state.option as 's' | 'ms');
            renderLineResults(results);
        } else {
            const value = wholeConvert(state.converter.id, raw);
            els.output.textContent = value ?? '— 无法转换（格式无效）';
            state.output = value ?? '';
        }
        if (truncated) els.output.append(el('div', 'line-err', '⚠ 输入超过 1 MB，已截断处理'));
    }

    function wholeConvert(id: string, text: string): string | null {
        switch (id) {
            case 'base64-encode': return base64EncodeUtf8(text);
            case 'base64-decode': return base64DecodeUtf8(text);
            case 'url-encode': return urlEncode(text);
            case 'url-decode': return urlDecode(text);
            case 'hex-encode': return textToHex(text);
            case 'hex-decode': return hexToText(text);
            case 'unicode-encode': return unicodeEscape(text);
            case 'unicode-decode': return unicodeUnescape(text);
            case 'json-yaml': {
                const value = parseJson(text, undefined);
                return value === undefined ? null : safeYamlDump(value);
            }
            case 'yaml-json': {
                const value = safeYamlLoad(text);
                return value == null ? null : JSON.stringify(value, null, 2);
            }
            default: return null;
        }
    }

    /** js-yaml 对非法输入抛异常——转换器约定「失败返回 null 不 throw」，这里收口。 */
    function safeYamlDump(value: unknown): string | null {
        try {
            return formats.yaml.stringify(value);
        } catch {
            return null;
        }
    }

    function safeYamlLoad(text: string): unknown {
        try {
            return formats.yaml.parse(text);
        } catch {
            return null;
        }
    }

    /** cron 下次执行预览（v2）：单条表达式 → 未来 5 个执行时刻（本地时区）。 */
    function runCron(raw: string): void {
        const spec = String(raw ?? '').trim().split(/\r?\n/).find((line) => line.trim() !== '');
        if (!spec) {
            els.output.textContent = '— 输入一条 cron 表达式（5 字段：分 时 日 月 周）';
            return;
        }
        const parsed = parseCronSpec(spec);
        if (!parsed.ok) {
            els.output.textContent = `— 无法解析：${parsed.error}`;
            return;
        }
        const times = cronNextTimes(spec, 5);
        els.output.textContent = '';
        if (!times.length) {
            els.output.textContent = '— 366 天内无匹配时刻（表达式过窄？）';
            return;
        }
        times.forEach((t, i) => {
            const row = el('div', undefined, `${i === 0 ? '下次' : `第 ${i + 1} 次`}  ${formatFullTime(t.getTime())}`);
            if (i === 0) row.style.color = 'var(--accent)';
            els.output.append(row);
        });
        state.output = times.map((t) => formatFullTime(t.getTime())).join('\n');
        return;
    }

    function renderLineResults(results: Dict[]): void {
        for (const line of results) {
            const row = el('div', line.ok ? (line.value === '' ? 'line-empty' : undefined) : 'line-err');
            row.textContent = line.value === '' ? '·' : line.value;
            els.output.append(row);
        }
        state.output = results.map((line: Dict) => line.value).join('\n');
    }

    function runJwt(raw: string): void {
        const result = decodeJwt(raw);
        if (!result.ok) {
            els.output.textContent = `— 无法解码：${result.error}`;
            return;
        }
        const parts = [
            `// header\n${JSON.stringify(result.header, null, 2)}`,
            `// payload\n${JSON.stringify(result.payload, null, 2)}`,
        ];
        if (result.signaturePresent) parts.push('// signature\n（不校验）');
        else parts.push('// signature\n（缺失）');
        els.output.textContent = parts.join('\n\n');
        state.output = els.output.textContent || '';
        els.jwtBadge.style.display = ''; // 常驻明示：解码 ≠ 验签
    }

    return {mount};
}
