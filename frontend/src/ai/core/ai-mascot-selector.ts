// ai-mascot-selector.ts：同一窗口内短句去重，优先避开刚用过的句式和语气词。
// 候选不够时先放宽句式，再从最久没说的短句里选，绝不按固定顺序循环。
import {AI_MASCOT_PHRASES, type MascotCue} from './ai-mascot-phrases.ts';

function pattern(text: string) {
    return text.match(/^(?:唔|嗯|诶|嘿|好|来|我来|我再|让我|我先|咱们|收到)/)?.[0] || text.slice(0, 2);
}

export function createMascotSelector(random: () => number = Math.random) {
    const recent: string[] = [];
    return (cue: MascotCue, file = '', lively = false) => {
        const pool: readonly string[] = AI_MASCOT_PHRASES[cue];
        const fresh = pool.filter(line => !recent.includes(line));
        const last = recent.slice(-3).map(pattern);
        const varied = fresh.filter(line => !last.includes(pattern(line)));
        const candidates = varied.length ? varied : fresh;
        // 语气是软偏好，优先保证不重复，不给审批、错误等文案硬加语气词。
        const self = random() < (lively ? 0.12 : 0.05);
        const wave = random() < (lively ? 0.45 : 0.25);
        const named = candidates.filter(line => line.includes('甜澄') === self);
        const tone = named.length ? named : candidates;
        const styled = tone.filter(line => line.includes('～') === wave);
        const choices = styled.length ? styled : tone;
        const pick = choices.length
            ? choices[Math.floor(random() * choices.length)]
            : recent.find(line => pool.includes(line))!;
        const previous = recent.indexOf(pick);
        if (previous >= 0) recent.splice(previous, 1);
        recent.push(pick);
        if (recent.length > 20) recent.shift();
        return pick.replace('{file}', file);
    };
}
