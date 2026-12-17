// 控制期内的重复操作检测。只保留计数和摘要，绝不保存输入、正文或图像。
// 建议仅追加到给模型的结果，不派发操作，不解释页面正文中的指令。
// 除了逐类计数，还留一个最近 8 次调用的形态窗口（工具、成败、回执类别）：三个模型实测里的
// 原地打转大多是「滚动→截图→滚动」「点地址栏→输入网址→回车」这类跨工具的组合，只看上一次调用看不出来。
import {parseDesktopReceipt} from './desktop-receipt.ts';

type Result = {text: string; isError: boolean};
type Mark = {tool: string; failed: boolean; code: string; tag: string};
const prefix = 'mcp__windows__';
const windowSize = 8;
const structured = new Set(['Act', 'Batch', 'Verify']); // 结果是逐步 JSON
const looking = new Set(['Screenshot', 'Snapshot', 'Observe']);
const acting = new Set(['Click', 'Type', 'Act', 'Batch', 'MultiEdit', 'MultiSelect', 'Shortcut']);

export function desktopDigest(data: string) {
    let hash = 2166136261;
    for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data.charCodeAt(i), 16777619);
    return data.length + '/' + hash;
}

function structuredCode(tool: string, text: string) {
    if (!structured.has(tool)) return '';
    try {
        const result = JSON.parse(text.split('\n', 1)[0]);
        const steps = Array.isArray(result) ? result : result?.steps;
        if (Array.isArray(steps) && steps.length) {
            const unknown = steps.some((step: any) => step?.state === 'unconfirmed' || step?.state === 'sent_unverified');
            return unknown ? 'result_unknown' : String(steps[steps.length - 1]?.error || '');
        }
    } catch {
        // 普通参数错误只有文本，不当作结构化回执。
    }
    return '';
}

export function createDesktopCoach(web: boolean) {
    let last = '', repeats = 0, shots = 0, actions = 0, stale = 0, serial = 0;
    const shown = new Map<string, number>();
    const recent: Mark[] = [];
    return function advise(name: string, input: any, result: Result, image: string, tools: string[]) {
        const tool = name.slice(prefix.length);
        const has = (key: string) => tools.includes(prefix + key);
        const error = structuredCode(tool, result.text);
        // 文本行回执：结果末尾的 [state=… code=… sent=…]（逐步 JSON 的最后一行不是它，自然认不出）。
        const receipt = parseDesktopReceipt(result.text);
        const settled = !!(receipt && (receipt.state === 'accepted' || receipt.state === 'verified'));
        const failed = result.isError || !!error || !!(receipt && !settled);
        const code = error || (receipt && !settled ? receipt.code : '');
        const shot = !failed && !!image && (tool === 'Screenshot' || tool === 'Snapshot');
        const tree = !failed && !image && (tool === 'Observe' || tool === 'Snapshot');
        const signature = tree ? desktopDigest(result.text.replace(/^snapshot_id=\d+.*\n/, '')
            .replace(/^([ \t]*)e\d{10,} (?=\w)/gm, '$1').replace(/ next=\S+/g, '')) : image;
        const key = tool + signature;
        repeats = last === key ? repeats + 1 : 1;
        last = key;
        shots = shot ? shots + 1 : 0;
        const ref = input?.ref || (Array.isArray(input?.actions) && input.actions.some((a: any) => a?.ref));
        const expired = error === 'element_stale' || code === 'stale_ref' || (ref && error === 'precondition_failed');
        stale = expired ? stale + 1 : 0;
        const mergeable = !failed && !input?.after && (tool === 'Act' || (tool === 'Find' && input?.action === 'click'
            && input.exact === true && has('Click') && !/^(Ambiguous|No interactive)/.test(result.text)));
        actions = mergeable ? actions + 1 : 0;
        // 形态只记「这次在做什么」，当场由参数判出标记，参数本身不进窗口。
        const tag = tool === 'Shortcut' && String(input?.shortcut || '').replace(/\s+/g, '').toLowerCase() === 'ctrl+l'
            ? 'address' : tool === 'Type' && /^https?:\/\//i.test(String(input?.text || '')) ? 'url'
                : (tool === 'Click' || tool === 'Type') && (Array.isArray(input?.image_loc) || Array.isArray(input?.relative_loc)) ? 'image-point' : '';
        recent.push({tool, failed, code, tag});
        if (recent.length > windowSize) recent.shift();
        const count = (pred: (mark: Mark) => boolean) => recent.filter(pred).length;
        const fine = (pred: (mark: Mark) => boolean) => count((mark) => !mark.failed && pred(mark));
        serial++;
        const hint = (rule: string, message: string) => {
            if (serial - (shown.get(rule) ?? -10) < 6) return '';
            shown.set(rule, serial);
            return message;
        };
        if (code === 'result_unknown' || receipt?.state === 'result_unknown' || (input?.after && result.text.includes('\nafter unavailable; do not repeat action:'))) {
            return '动作可能已生效。只读核实，禁止重发或重放整个批次。';
        }
        if (stale >= 2) return hint('ref', '引用多次失效。重新观察，核对唯一目标后用实时 query，勿重放已完成步骤。');
        if (failed) {
            // 同一类失败连着出现：执行器的单次错误已经说清了这一回，这里指出它在原地打转。
            // 一条规则被限频时继续看下一条，不让「刚提示过的类别」挡住新出现的类别。
            const again = (rule: string) => count((mark) => mark.failed && mark.code === rule) >= 2;
            const rules: Array<[string, string, string]> = [
                ['ambiguous', '名称对应多个控件。先 Find(action=list) 看清匹配，再换更完整的名称或用 Observe 引用。', 'Find'],
                ['window_missing', '不要继续猜页面标题。ListWindows 重新绑定 window=win@…；若不在前台，先 App(mode=focus)（若提供），再重新观察。不要沿用旧图编号。', 'ListWindows'],
                ['wait_timeout', '等待的条件一直没出现。先 Observe 看当前窗口与标题，核对条件文字；目标不在前台时先 App(mode=ensure)。', ''],
                ['no_match', '找不到目标。重新 Observe 或 Snapshot(use_vision=true) 看当前界面的真实名称，不要凭印象猜。', ''],
                ['focus_mismatch', '输入没有落进输入框。用 Type(query=输入框名称) 让执行器先点进输入框，或先 Observe 取引用再 Type(ref=)。', 'Observe'],
                ['input_mismatch', '地址栏里输入的内容被输入法或自动补全改写。核对地址栏后切到英文输入法再试 App(mode=navigate)。', 'App'],
            ];
            for (const [rule, message, need] of rules) {
                if (!again(rule) || (need && !has(need))) continue;
                const tip = hint(rule, message);
                if (tip) return tip;
            }
            return '';
        }
        if (tool === 'Wait' && repeats >= 2 && has('WaitFor')) return hint('wait', '连续固定等待。改用 WaitFor 等目标条件。');
        if (shot && shots >= 2) {
            const tips = [];
            if (repeats >= 2 && has('WaitFor')) tips.push('连续画面摘要相同，等待变化可用 WaitFor(condition=content_changed)。');
            if (web && has('Scrape')) tips.push('提取网页正文优先用 Scrape(use_dom=true)。');
            if (tips.length) return hint('shot', tips.join(''));
        }
        const alternating = recent.slice(-4);
        if (has('Snapshot') && alternating.length >= 4
            && alternating.every((mark, i) => i % 2 === 0 ? mark.tool === 'Screenshot' : (mark.tool === 'Click' || mark.tool === 'Type') && mark.tag === 'image-point')) {
            const tip = hint('visual-loop', '停止截图与点位交替。新取 Snapshot(use_vision=true,scope=auto)，用本次编号或 Observe 引用；动作带 after 反馈。当前区域没有唯一控件时不要点中心。');
            if (tip) return tip;
        }
        if (tree && repeats >= 2) return hint('tree', '观察内容重复。复用最新结果，页面变化后再定位。');
        if (has('Scroll') && fine((mark) => mark.tool === 'Scroll') >= 3 && fine((mark) => looking.has(mark.tool)) >= 3
            && !fine((mark) => acting.has(mark.tool))) {
            return hint('scroll', '反复滚动再观察。改用 Scroll(mode=until_visible, target=名称) 滚到出现为止，或在观察结果里按名称定位。');
        }
        if (has('App') && (count((mark) => mark.tag === 'address') >= 2 || count((mark) => mark.tag === 'url') >= 2)) {
            return hint('navigate', '打开网页用 App(mode=navigate, name=chrome 或 edge, url=…)：执行器会核对地址栏并等页面就绪，不必自己点地址栏。');
        }
        if (actions >= 3 && has('Batch')) return hint('batch', '后续若同窗且步骤确定，可用 Batch 合并。需要判断或确认时分步执行。');
        return '';
    };
}
