// ai-mascot-interaction.ts：头像点击只临时覆盖本条流的展示，不触发对话或工具。
// 复用状态栏时钟，到期或阶段切换立即恢复，连续点击只回应一次。
import type {createMascotSelector} from './ai-mascot-selector.ts';
import {mascotFace} from './ai-mascot-faces.ts';

const plain: Record<string, string> = {
    wait: '等待回复', talk: '正在回复', think: '思考中', tool: '处理工具调用', approval: '等待确认',
    ask: '等待回答', env: '等待填写配置', retry: '等待重试', queue: '排队中', parallel: '子代理工作中',
};

export function createMascotInteraction(select: ReturnType<typeof createMascotSelector>) {
    let first = -Infinity;
    let until = 0;
    let repeated = false;
    let text = '';
    let stage = '';
    function click(now: number, longWait: boolean, lively: boolean) {
        if (now - first <= 1100 && !repeated && now < until) {
            repeated = true;
            text = select('again', '', lively);
        } else if (now - first >= (lively ? 6000 : 12000)) {
            first = now;
            repeated = false;
            text = select(longWait ? 'patience' : 'poke', '', lively);
        } else return;
        until = now + 2400;
    }
    function display(now: number, phase: string, mode: string, line: {text: string; mood: string}) {
        const enabled = mode !== 'quiet' && ['wait', 'talk', 'think', 'tool', 'parallel'].includes(phase)
            && !['still', 'oops'].includes(line.mood);
        if (!enabled || stage !== phase) until = 0;
        stage = phase;
        if (mode === 'quiet') return {text: plain[phase] || line.text, mood: 'smile', enabled};
        return now < until ? {text, mood: repeated ? 'happy' : 'curious', enabled} : {...line, enabled};
    }
    return {click, display};
}

export function paintMascotFace(bar: HTMLElement, mood: string, enabled: boolean) {
    const button = bar.querySelector<HTMLButtonElement>('.ai-mascot-button');
    if (!button) return;
    if (button.disabled === enabled) {
        button.disabled = !enabled;
        button.title = enabled ? '打个招呼' : '';
    }
    const img = button.querySelector('img');
    if (!img) return;
    const src = mascotFace(mood, new Date().getHours());
    if (img.getAttribute('src') !== src) img.src = src;
}
