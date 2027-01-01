import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AI_MASCOT_PHRASES as lines, type MascotCue} from '../../../src/ai/core/ai-mascot-phrases.ts';
import {createMascotSelector} from '../../../src/ai/core/ai-mascot-selector.ts';
import {createMascotVoice} from '../../../src/ai/core/ai-mascot-state.ts';
import {createMascotRhythm} from '../../../src/ai/core/ai-mascot-rhythm.ts';
import {createMascotInteraction} from '../../../src/ai/core/ai-mascot-interaction.ts';
import {mascotFace} from '../../../src/ai/core/ai-mascot-faces.ts';

const minute = 60_000;
const morning = new Date(2027, 0, 5, 8).getTime();
function sharedStore() {
    let data: unknown;
    return {read: () => data, write: (v: unknown) => { data = v; return true; }};
}

test('问候按本地时段选择，仅首次或久别开场，跨窗冷却六小时', () => {
    for (const [hour, cue] of [[4, 'night'], [5, 'morning'], [11, 'noon'], [14, 'afternoon'], [18, 'evening'], [23, 'night']] as const) {
        const r = createMascotRhythm(sharedStore());
        const now = new Date(2027, 0, 5, hour).getTime();
        r.activity(now);
        assert.equal(r.hint('open', now), cue);
    }
    const store = sharedStore();
    const r = createMascotRhythm(store);
    r.activity(morning);
    assert.equal(r.hint('open', morning), 'morning');
    const other = createMascotRhythm(store);
    other.activity(morning + minute);
    assert.equal(other.hint('open', morning + minute), undefined);
    for (let i = 1; i <= 370; i++) r.activity(morning + i * minute);
    assert.equal(r.hint('open', morning + 370 * minute), undefined);
    r.activity(morning + 415 * minute);
    assert.equal(r.hint('open', morning + 415 * minute), 'afternoon');
});

test('休息提示只计活跃间隔，空闲重置，间隔九十分钟，每天最多两次', () => {
    const store = sharedStore();
    const r = createMascotRhythm(store);
    const work = (from: number, to: number) => {
        for (let i = from; i <= to; i++) r.activity(morning + i * minute);
    };
    work(0, 59);
    assert.equal(r.hint('pause', morning + 59 * minute), undefined);
    work(90, 149);
    assert.equal(r.hint('pause', morning + 149 * minute), undefined);
    work(150, 150);
    assert.equal(r.hint('pause', morning + 150 * minute), 'stretch');
    work(151, 239);
    assert.equal(r.hint('pause', morning + 239 * minute), undefined);
    work(240, 240);
    assert.equal(r.hint('pause', morning + 240 * minute), 'stretch');
    work(241, 360);
    assert.equal(r.hint('pause', morning + 360 * minute), undefined);
    work(1440, 1500);
    assert.equal(r.hint('pause', morning + 1500 * minute), 'stretch');
});

test('只在开场和普通等待第二个窗口插话，审批和错误期间不出现提醒', () => {
    const calls: string[] = [];
    const make = () => createMascotVoice(createMascotSelector(() => 0), () => 0, kind => {
        calls.push(kind);
        return kind === 'open' ? 'morning' : 'stretch';
    });
    const v = make();
    matches(v('wait', 0), 'morning');
    matches(v('wait', 10000), 'waiting');
    matches(v('wait', 20000), 'stretch');
    matches(v('approval', 20100), 'approval');
    for (const phase of ['retry', 'queue', 'ask', 'env', 'think', 'talk', 'tool'] as const) {
        const other = make();
        other(phase, 0, {status: 'error'});
        other(phase, 25000, {status: 'error'});
    }
    assert.deepEqual(calls, ['open', 'pause']);
});

const first = () => 0;
const voice = () => createMascotVoice(createMascotSelector(first), first);
function matches(line: {text: string}, cue: MascotCue) {
    assert.ok((lines[cue] as readonly string[]).includes(line.text), line.text + ' 应属于 ' + cue);
}

test('短句不重复，单行展示，候选用尽后避免立即重复', () => {
    const all = Object.values(lines).flat();
    assert.equal(new Set(all).size, all.length);
    for (const line of all) assert.ok(line.length <= 18 && !line.includes('\n'));
    const select = createMascotSelector(first);
    const order = Array.from(lines.wait, () => select('wait'));
    const seen = new Set(order);
    assert.equal(seen.size, lines.wait.length);
    assert.equal(select('wait'), order[0]);
    assert.equal(select('wait'), order[1]);
});

test('等待窗口有上限，后台恢复不补播，长等后回应', () => {
    const v = voice();
    const start = v('wait', 0);
    assert.equal(v('wait', 9999), start);
    matches(v('wait', 10000), 'waiting');
    matches(v('wait', 40000), 'comfort');
    const quiet = v('wait', 70000);
    matches(quiet, 'quiet');
    assert.equal(v('wait', 999999), quiet);
    matches(v('talk', 1000000), 'arrived');
    const background = voice();
    background('wait', 0);
    assert.equal(background('wait', 500000).revision, 2);
    assert.equal(background('wait', 500100).revision, 2);
});

test('随机窗口在进入时确定，跳过第一句后仍能安抚', () => {
    const v = createMascotVoice(createMascotSelector(first), () => 0.99);
    const start = v('wait', 0);
    assert.equal(v('wait', 18000), start);
    matches(v('wait', 35000), 'waiting');
    matches(v('wait', 60000), 'comfort');
    matches(v('think', 64000), 'resumed');
    matches(v('talk', 65000), 'arrived');
});

test('审批、提问与配置不轮播，决定只看真实状态', () => {
    for (const phase of ['approval', 'ask', 'env', 'queue', 'retry'] as const) {
        const v = voice();
        v('think', 0);
        const line = v(phase, 100);
        matches(line, phase);
        assert.equal(v(phase, 999999), line);
    }
    const v = voice();
    v('approval', 0);
    matches(v('tool', 1, {status: 'running', approval: {state: 'approved'}}), 'approved');
    v('approval', 2);
    matches(v('tool', 3, {status: 'done', approval: {state: 'denied'}}), 'denied');
});

test('工具识别、突发合并、文件名白名单', () => {
    for (const [name, cue] of [['read_file','read'], ['search_text','search'], ['edit_file','edit'], ['run_command','run']] as const) {
        matches(voice()('tool', 0, {name, status: 'running'}), cue);
    }
    const read = (path: string) => ({name: 'read_file', status: 'running', arguments: JSON.stringify({path})});
    for (const path of ['.env', '/tmp/main.go', 'key.txt', 'secret/README.md']) matches(voice()('tool', 0, read(path)), 'read');
    const v = voice();
    const start = v('tool', 0, read('main.go'));
    assert.match(start.text, /main\.go/);
    for (let i = 1; i < 8; i++) assert.equal(v('tool', i * 300, read('README')), start);
    matches(v('tool', 3100, read('README')), 'batch');
});

test('退出码不明确不能报成功，错误后进入分析', () => {
    const value = {kind: 'exit', code: 0, timedOut: false};
    const cmd = {name: 'run_command', status: 'done', compactEvidence: {value}};
    matches(voice()('tool', 0, cmd), 'success');
    matches(voice()('tool', 0, {...cmd, compactEvidence: undefined}), 'result');
    matches(voice()('tool', 0, {...cmd, compactEvidence: {value: {...value, code: 1}}}), 'result');
    matches(voice()('tool', 0, {...cmd, compactEvidence: {value: {...value, timedOut: true}}}), 'error');
    const v = voice();
    matches(v('tool', 0, {...cmd, status: 'error'}), 'error');
    matches(v('think', 3500), 'inspect');
});
test('任务按实际工具衔接，失败后重跑才报喜', () => {
    const v = voice();
    const run = (name: string, time: number) => v('tool', time, {name, status: 'running'});
    matches(run('search_text', 0), 'search');
    matches(run('read_file', 4000), 'trace');
    matches(run('edit_file', 8000), 'revise');
    matches(run('run_command', 12000), 'verify');
    matches(v('tool', 13000, {name: 'run_command', status: 'error'}), 'error');
    matches(run('run_command', 17000), 'rerun');
    matches(v('tool', 18000, {name: 'run_command', status: 'done',
        compactEvidence: {value: {kind: 'exit', code: 0, timedOut: false}}}), 'relief');
    for (const [name, cue] of [['browser_click','browser'], ['spawn_agent','agent'], ['check_command','background'],
        ['generate_image','image'], ['generate_video','video'], ['wait_agent','team']] as const) {
        matches(voice()('tool', 0, {name, status: 'running'}), cue);
    }
});

test('上轮事件十分钟后过期，活泼模式有不同开场', () => {
    const memory = {at: 0};
    const make = () => createMascotVoice(createMascotSelector(first), first, undefined, {memory});
    make()('tool', 5000, {status: 'error'});
    const second = make();
    matches(second('wait', 10000), 'recover');
    second('wait', 71000);
    matches(make()('wait', 72000), 'follow');
    matches(make()('wait', 800000), 'wait');
    matches(createMascotVoice(createMascotSelector(first), first, undefined, {lively: true})('wait', 0), 'playful');
});

test('状态栏头像只选用品牌图已有的表情，休息表情按当地时段切换', () => {
    const sprite = readFileSync(new URL('../../../public/brand/mascot-faces.svg', import.meta.url), 'utf8');
    const ids = [...sprite.matchAll(/<g id="([a-z]+)"/g)].map(m => m[1]);
    assert.equal(ids.length, 8);
    for (const id of ids) assert.equal(mascotFace(id, 12), `/brand/mascot-faces.svg#${id}`);
    for (const mood of ['slow', 'still']) {
        for (const hour of [23, 0, 4]) assert.equal(mascotFace(mood, hour), mascotFace('sleepy', hour));
        for (const hour of [5, 22]) assert.equal(mascotFace(mood, hour), mascotFace('rest', hour));
    }
    for (const mood of ['hello', 'unknown', 'constructor']) assert.equal(mascotFace(mood, 12), mascotFace('smile', 12));
});

test('八套表情、点击、连击、冷却、阶段打断与安静模式', () => {
    const faces = ['hello', 'think', 'work', 'curious', 'happy', 'oops', 'slow'].map(m => mascotFace(m, 12));
    assert.equal(new Set([...faces, mascotFace('slow', 23)]).size, 8);
    const a = createMascotInteraction(createMascotSelector(first));
    const show = (n: number, phase = 'wait', mode = 'natural') => a.display(n, phase, mode, {mood: 'work', text: '原文'});
    show(0);
    a.click(100, false, false);
    matches(show(101), 'poke');
    a.click(500, false, false);
    matches(show(501), 'again');
    assert.equal(show(3000).text, '原文');
    a.click(4000, false, false);
    assert.equal(show(4001).text, '原文');
    a.click(13000, true, false);
    matches(show(13001), 'patience');
    assert.equal(show(13002, 'approval').enabled, false);
    assert.equal(show(13003).text, '原文');
    assert.equal(show(14000, 'wait', 'quiet').text, '等待回复');
});

test('状态机：approval 拆成 approval/ask/env 三个独立分支，不再合并判定', () => {
    // AP-17f：阶段判定已下沉 chat/ai-stream-ticker.ts，断言照旧、只换读取文件
    const src = readFileSync(new URL('../../../src/ai/chat/ai-stream-ticker.ts', import.meta.url), 'utf8');
    // 三个待办各自独立判定，不合并成 || 链。提问（B21）只问存在性：在途请求归窗口服务，
    // 状态条不需要整张表。
    assert.match(src, /pendingHere\(deps\.pendingApprovals\(\)\)\) return 'approval'/);
    assert.match(src, /deps\.hasAsk\(sessionId\)\) return 'ask'/);
    assert.match(src, /pendingHere\(deps\.pendingEnvCreations\(\)\)\) return 'env'/);
    // 旧的合并判定不应再出现
    assert.doesNotMatch(src, /pendingHere\([^)]*Approvals[^)]*\) \|\| pendingHere/);
});
