// suggestion-behavior.ts：按场景汇总已成功发送的选择，跨窗口共享，只保存次数和衰减权重。
// 两个候选动作必须都出现在同一选择题中。模型只能看到静态动作名，永不发送学习原文。
import {kvGetJson, kvRemove, kvSetJson} from '../kv-store.ts';
import {AI_BEHAVIOR_SAMPLES_KEY as key} from '../storage-keys.ts';

type Choice = [string, RegExp];
type Scene = {id: string; title: string; match: RegExp; choices: [Choice, Choice]};
const scenes: Scene[] = [
    {id: 'change', title: '修改完成', match: /修复完成|改动完成|修改完成|已修复|已改好|重构完成|改完/,
        choices: [['跑回归测试', /回归|测试用例|跑测试/], ['查看代码差异', /差异|看补丁|改动清单|diff/i]]},
    {id: 'cause', title: '定位问题', match: /找到原因|根因|定位到|原因已确定|已定位/,
        choices: [['最小复现', /复现|重现/], ['对比修复方案', /修复方案|修法|修复路线|修复思路/]]},
    {id: 'options', title: '比较方案', match: /方案|候选|设计|实现/,
        choices: [['实测性能', /性能|基准|跑分|压测/], ['评估风险', /风险|隐患/]]},
    {id: 'data', title: '展示数据', match: /数据|统计|汇总|报表/,
        choices: [['绘制趋势图', /趋势图|曲线|折线图|画图/], ['整理成表格', /表格|明细表|列表/]]},
    {id: 'draft', title: '处理文稿', match: /初稿|草稿|文稿|文档/,
        choices: [['提炼摘要', /摘要|精简|概括/], ['补充示例', /示例|例子|举例|案例|实例/]]},
];

type Stats = {count: number; weights: [number, number]};
type Profile = Record<string, Stats>;
function read(): Profile {
    const raw = kvGetJson(key);
    const profile: Profile = {};
    for (const {id} of scenes) {
        const row = raw?.[id];
        if (Number.isSafeInteger(row?.count) && row.count > 0 && Array.isArray(row.weights)
            && row.weights.length === 2 && row.weights.every((x: number) => Number.isFinite(x) && x >= 0 && x <= 11)) {
            profile[id] = {count: row.count, weights: [row.weights[0], row.weights[1]]};
        }
    }
    return profile;
}

async function write(action: () => boolean) {
    try {
        const locks = globalThis.navigator?.locks;
        return locks ? await locks.request(key, action) : action();
    } catch {
        return false; // 调用方分别显示清除失败或写诊断。
    }
}

function question(reply: string) {
    const tail = reply.trim().slice(-500);
    const sentences = tail.split(/[。！!]/);
    const end = sentences.at(-1)?.trim() || '';
    if (!/还是|或是|或者|选哪|先做哪|倾向|二选一|[?？]/.test(end)) return;
    // “已看过差异并跑过回归。现在横屏还是竖屏？”不属于回归/差异二选一。
    const options = /^(?:你|您)?(?:选哪|先做哪|更倾向哪|更喜欢哪)/.test(end)
        ? sentences.slice(-2).join('。').slice(-180) : end.slice(-180);
    const matches = scenes.filter(s => s.match.test(tail) && s.choices.every(([, re]) => re.test(options)));
    if (matches.length === 1) return matches[0];
}

export async function learnSuggestionBehavior(reply: string, sent: string, direct: boolean) {
    if (!sent || sent.length > 100 || /[\n\r`?？]|不|取消|禁止|别|还是|或者|暂缓|跳过|无需|拒绝|放弃/.test(sent)) return;
    const scene = question(reply);
    if (!scene) return;
    const matches = scene.choices.map(([, re]) => re.test(sent));
    if (matches[0] === matches[1]) return;
    const index = matches[0] ? 0 : 1;
    const ok = await write(() => {
        const profile = read();
        const row = profile[scene.id] ?? {count: 0, weights: [0, 0]};
        row.count++;
        row.weights[0] *= 0.9;
        row.weights[1] *= 0.9;
        row.weights[index] += direct ? 0.5 : 1;
        profile[scene.id] = row;
        return kvSetJson(key, profile);
    });
    if (!ok) console.warn('[AI 预测] 行为统计保存失败');
}

export function suggestionBehaviorHint(user: string, reply: string) {
    const scene = question(reply);
    if (!scene || user.length > 160 || /必须|不要|不想|禁止|先发|先做|只|改为|需要|我想|希望|要求|指定|按原|收工|到此|别|暂不|明确/.test(user)
        || scene.choices.some(([, re]) => re.test(user))) return '';
    const row = read()[scene.id];
    if (!row || row.count < 5) return '';
    const [a, b] = row.weights;
    if (a + b < 2.5 || Math.max(a, b) / (a + b) < 0.7) return '';
    const action = scene.choices[a > b ? 0 : 1][0];
    return '\n仅当本轮未表达倾向、选项同样合适时，参考过去常选的「' + action + '」。当前要求优先，不因此延续已结束的任务。';
}

export function clearSuggestionBehavior() {
    return write(() => kvRemove(key));
}

export function behaviorProfileText() {
    const profile = read();
    return scenes.flatMap(({id, title, choices}) => {
        const row = profile[id];
        if (!row) return [];
        const [a, b] = row.weights;
        const share = Math.round(100 * a / (a + b || 1));
        return [title + '（' + row.count + ' 次） · ' + choices[0][0] + ' ' + share + '% / ' + choices[1][0] + ' ' + (100 - share) + '%'];
    });
}
