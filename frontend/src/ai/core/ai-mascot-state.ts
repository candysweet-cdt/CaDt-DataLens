// ai-mascot-state.ts：单条流的陪伴节奏。只在事件变化和预定时间点选句，
// 不自行启动定时器。工具只看结构化状态，文件名仅允许常见公开项目文件。
import type {MascotCue} from './ai-mascot-phrases.ts';
import type {createMascotSelector} from './ai-mascot-selector.ts';

export type MascotTool = {
    role?: string; name?: string; status?: string; arguments?: unknown;
    compactEvidence?: {value?: {kind: string; code?: number; timedOut?: boolean; tests?: [string, string, string][]}};
    approval?: {state?: string}; activityStatus?: string;
};

const prompts = new Set(['approval', 'ask', 'env', 'retry', 'queue']);
const windows = [[10, 18], [20, 35], [40, 60], [70, 90]];
const moods: Partial<Record<MascotCue, string>> = {
    wait: 'hello', arrived: 'happy', success: 'happy', approved: 'happy',
    trace: 'curious', browser: 'curious', notes: 'curious', image: 'happy', relief: 'happy',
    playful: 'hello', follow: 'hello', recover: 'think', aside: 'slow', data: 'curious',
    morning: 'hello', noon: 'hello', afternoon: 'hello', evening: 'hello', night: 'slow', stretch: 'slow',
    think: 'think', ponder: 'think', inspect: 'think', resumed: 'think',
    read: 'curious', named: 'curious', search: 'curious',
    error: 'oops', retry: 'oops', denied: 'still', approval: 'still', ask: 'still', env: 'still',
    waiting: 'slow', comfort: 'slow', quiet: 'slow', queue: 'slow', running: 'slow',
};

function fileLabel(args: unknown): string {
    if (typeof args !== 'string' || args.length > 8192) return '';
    try {
        const path = JSON.parse(args)?.path;
        if (typeof path !== 'string') return '';
        if (/\.(csv|xlsx?|tsv|parquet)$/i.test(path)) return 'data';
        if (/^(?:main\.(?:go|ts|js|py)|README(?:\.md)?|package\.json|index\.(?:ts|js|html)|go\.mod)$/i.test(path)) return path;
        return /\.(go|tsx?|jsx?|py|java|rs|cpp|cs|vue|css|html)$/i.test(path) ? 'code' : '';
    } catch {
        return ''; // 参数仍在流入或不完整，退回通用读文件文案。
    }
}

function toolCue(tool: MascotTool): MascotCue {
    if (tool.approval?.state === 'denied' || tool.activityStatus === 'denied') return 'denied';
    if (tool.status === 'error' || tool.approval?.state === 'failed') return 'error';
    if (tool.status === 'done') {
        // 仅使用工具轮封存的退出状态，不根据命令文本、stdout 或 done 猜测成功。
        const exit = tool.compactEvidence?.value;
        if (tool.name === 'run_command' && !tool.activityStatus && exit?.kind === 'exit') {
            if (exit.timedOut || exit.tests?.some(test => test[2] === 'fail')) return 'error';
            if (exit.code === 0 && exit.timedOut === false) return 'success';
        }
        return 'result';
    }
    if (tool.status !== 'running') return 'tool';
    if (tool.name?.startsWith('browser_') || tool.name === 'hidden_browser_read' || tool.name === 'web_fetch') return 'browser';
    switch (tool.name) {
        case 'read_file': return fileLabel(tool.arguments) === 'data' ? 'data' : 'read';
        case 'read_image': case 'read_video': case 'read_reference': case 'code_outline': case 'ocr': return 'read';
        case 'list_dir': case 'search_text': case 'web_search': case 'glob': return 'search';
        case 'write_file': case 'edit_file': {
            const label = fileLabel(tool.arguments);
            return label === 'code' || /\.(go|ts|js|py|html)$/.test(label) ? 'code' : 'edit';
        }
        case 'apply_patch': return 'edit';
        case 'generate_image': return 'image';
        case 'generate_video': return 'video';
        case 'check_gen': return 'generation';
        case 'spawn_agent': return 'agent';
        case 'agent_tree': case 'agent_send': case 'wait_agent': return 'team';
        case 'background_command': return 'launch';
        case 'check_command': return 'background';
        case 'translate_text': return 'translate';
        case 'transcribe_audio': case 'text_to_speech': return 'audio';
        case 'memory_read': case 'session_read': case 'cognition_read': return 'notes';
        case 'run_command': return 'run';
        default: return 'tool';
    }
}

// 每个会话只留上轮的事件摘要和时间，不保留工具参数、消息或流对象。
export type MascotMemory = {at: number; failed?: boolean; long?: boolean};
type VoiceOptions = {lively?: boolean; memory?: MascotMemory};
export function createMascotVoice(
    select: ReturnType<typeof createMascotSelector>, random = Math.random,
    hint?: (kind: 'open' | 'pause', now: number) => MascotCue | undefined,
    options: VoiceOptions = {},
) {
    let phase = '';
    let since = 0;
    let shownAt = -Infinity;
    let due = Infinity;
    let step = 0;
    let cue: MascotCue = 'wait';
    let current = {text: '', mood: '', revision: 0};
    let lastTool: MascotTool | undefined;
    let namedTool: MascotTool | undefined;
    let lastToolAt = -Infinity;
    let burst = false;
    let wasWaiting = false;
    let trail: MascotCue | undefined;
    let failedRun = false;
    let started: number | undefined;
    const memory = options.memory;
    const prior = memory && {...memory};
    let observed: MascotTool | undefined;
    let observedStatus = '';
    let observedCue: MascotCue = 'tool';

    function say(next: MascotCue, now: number, file = '') {
        cue = next;
        shownAt = now;
        current = {text: select(next, file, options.lively), mood: moods[next] || 'work', revision: current.revision + 1};
        return current;
    }

    function schedule() {
        const interval = windows[step];
        due = !interval || prompts.has(phase) ? Infinity :
            since + (interval[0] + random() * (interval[1] - interval[0])) * 1000;
    }

    function followUp(now: number) {
        if (now < due) return current;
        // 后台标签页恢复时跳过错过的窗口，不能把积压的文案逐条补播。
        while (step + 1 < windows.length && now - since >= windows[step + 1][0] * 1000) step++;
        const index = step++;
        schedule();
        if (phase === 'talk' || phase === 'think') {
            due = Infinity;
            return say(phase === 'talk' ? 'writing' : 'ponder', now);
        }
        if (index === 0 && !options.lively && random() >= 0.65) return current;
        if (index >= 3) return say('quiet', now);
        if (index === 2) return say('comfort', now);
        if (phase === 'run' && index === 0) return say('running', now);
        // 只替换普通等待的第二个窗口，不加播，不插入审批、重试和工具执行。
        if (index === 1 && phase === 'wait') {
            const rest = hint?.('pause', now);
            if (rest) return say(rest, now);
            if (options.lively) return say('aside', now);
        }
        if (index === 1 && cue === 'waiting') return current;
        return say('waiting', now);
    }

    return (stage: MascotCue, now: number, tool?: MascotTool) => {
        if (tool && tool !== lastTool) {
            burst = now - lastToolAt < 3000;
            lastToolAt = now;
            lastTool = tool;
        }
        if (memory) {
            if (started === undefined) {
                started = now;
                memory.failed = false;
            }
            memory.at = now;
            memory.long = now - started >= 60000;
        }
        let next = stage;
        if (stage === 'tool' || (stage === 'wait' && tool)) {
            const status = [tool?.status, tool?.approval?.state, tool?.activityStatus, tool?.compactEvidence?.value?.code].join('/');
            if (observed !== tool || observedStatus !== status) {
                observed = tool;
                observedStatus = status;
                observedCue = tool ? toolCue(tool) : 'tool';
            }
            next = observedCue;
            if (memory && (next === 'error' || next === 'success')) memory.failed = next === 'error';
            if (burst && ['read', 'edit', 'search', 'tool'].includes(next)) next = 'batch';
        }
        if (next === phase && !(cue === 'named' && tool !== namedTool)) return followUp(now);
        const previous = phase;
        const important = prompts.has(next) || prompts.has(previous) ||
            ['error', 'denied', 'success', 'talk'].includes(next);
        // 短促的普通事件合并，只展示到期时仍然成立的状态。
        if (!important && now - shownAt < 3000) return current;
        if ((previous === 'wait' && now - since >= 10000) || previous === 'retry' || previous === 'queue') wasWaiting = true;
        phase = next;
        since = now;
        step = 0;
        schedule();
        if (prompts.has(next)) return say(next, now);
        if (next === 'talk') return say(wasWaiting ? 'arrived' : 'talk', now);
        if (next === 'think' && previous === 'error') return say('inspect', now);
        if (next === 'think' && wasWaiting) return say('resumed', now);
        wasWaiting = false;
        if (previous === 'approval' && tool?.approval?.state === 'approved' && tool.status === 'running') return say('approved', now);
        if (next === 'wait') {
            if (previous) return say('resumed', now);
            const hello = hint?.('open', now);
            if (hello) return say(hello, now);
            if (prior && now >= prior.at && now - prior.at < 10 * 60000) {
                if (prior.failed) return say('recover', now);
                if (prior.long) return say('follow', now);
            }
            return say(options.lively && random() < 0.55 ? 'playful' : 'wait', now);
        }
        // 工具之间常夹着 result / think；按实际步骤衔接，不按时间播放剧本。
        const before = trail;
        if (!['result', 'tool', 'think'].includes(next)) trail = next;
        if (next === 'error' && tool?.name === 'run_command') failedRun = true;
        if (next === 'success' && failedRun) {
            failedRun = false;
            return say('relief', now);
        }
        if (next === 'run' && failedRun) return say('rerun', now);
        if (next === 'read' && before === 'search') return say('trace', now);
        if ((next === 'edit' || next === 'code') && before === 'read') return say('revise', now);
        if (next === 'run' && (before === 'edit' || before === 'code')) return say('verify', now);
        if (next === 'read' && random() < 0.35) {
            const file = fileLabel(tool?.arguments);
            if (file === 'code' || file === 'data') return say(next, now);
            if (file) {
                namedTool = tool;
                return say('named', now, file);
            }
        }
        return say(next, now);
    };
}
