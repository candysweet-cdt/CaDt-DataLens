// ai-mascot-rhythm.ts：以本地时间选问候，在等待间隙安排低频休息提醒。
// 活跃计数只在当前窗口内存里累积，多个窗口只共享已展示提示的冷却记录。
import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {AI_MASCOT_RHYTHM_KEY} from '../../core/storage-keys.ts';
import type {MascotCue} from './ai-mascot-phrases.ts';

const minute = 60_000;
type RecordOfHints = {hello: number; rest: number; count: number};
const localHints = {
    read: () => kvGetJson(AI_MASCOT_RHYTHM_KEY),
    write: (value: RecordOfHints) => kvSetJson(AI_MASCOT_RHYTHM_KEY, value),
};

function greeting(now: number): MascotCue {
    const hour = new Date(now).getHours();
    if (hour < 5 || hour >= 23) return 'night';
    if (hour < 11) return 'morning';
    if (hour < 14) return 'noon';
    return hour < 18 ? 'afternoon' : 'evening';
}

export function createMascotRhythm(store = localHints) {
    let last = 0;
    let active = 0;
    let opening = true;
    let paused = false;
    let memory: RecordOfHints = {hello: 0, rest: 0, count: 0};

    function activity(now: number) {
        const gap = now - last;
        if (last && gap >= 0 && gap < 1000) return;
        if (!last || gap < 0 || gap >= 10 * minute) active = 0;
        else if (!paused) active += Math.min(gap, 2 * minute);
        if (gap >= 45 * minute) opening = true;
        last = now;
        paused = false;
    }

    function history(now: number) {
        const saved = store.read();
        const valid = (t: unknown) => typeof t === 'number' && t > 0 && t <= now ? t : 0;
        const hello = Math.max(valid(saved?.hello), valid(memory.hello));
        const rest = Math.max(valid(saved?.rest), valid(memory.rest));
        const count = rest && new Date(rest).toDateString() === new Date(now).toDateString()
            ? Math.max(saved?.rest === rest && Number.isInteger(saved.count) ? saved.count : 0,
                memory.rest === rest ? memory.count : 0) : 0;
        return {hello, rest, count};
    }

    function hint(kind: 'open' | 'pause', now: number): MascotCue | undefined {
        if (!last || paused || now < last || now - last > minute) return;
        if (kind === 'open') {
            if (!opening) return;
            opening = false;
            const saved = history(now);
            if (now - saved.hello < 360 * minute || now - saved.rest < 90 * minute) return;
            memory = {...saved, hello: now};
            store.write(memory);
            return greeting(now);
        }
        if (active < 60 * minute) return;
        const saved = history(now);
        if (saved.count >= 2 || now - saved.rest < 90 * minute || now - saved.hello < 60 * minute) return;
        memory = {...saved, rest: now, count: saved.count + 1};
        store.write(memory);
        active = 0;
        return 'stretch';
    }

    // 只监听可信事件，不读取目标、按键或输入内容。失焦期间不计时。
    function listen(win: Window) {
        const record = (event: Event) => {
            if (event.isTrusted && !win.document.hidden && win.document.hasFocus()) activity(Date.now());
        };
        const pause = () => { paused = true; };
        const events = ['pointerdown', 'keydown', 'wheel'];
        for (const name of events) win.addEventListener(name, record, {capture: true, passive: true});
        win.addEventListener('blur', pause);
        return () => {
            for (const name of events) win.removeEventListener(name, record, true);
            win.removeEventListener('blur', pause);
        };
    }

    return {activity, hint, listen};
}
