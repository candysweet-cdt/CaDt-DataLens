// Go 桌面控制的会话注入、任务示例和建议限频。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIDesktopControl} from '../../../src/ai/tools/ai-desktop-control.ts';
import {createAIToolDefs} from '../../../src/ai/tools/ai-tool-defs.ts';
import {desktopGuidance, desktopTaskProfile} from '../../../src/ai/tools/desktop-guidance.ts';
import {createDesktopCoach, desktopDigest} from '../../../src/ai/tools/desktop-coach.ts';

const prefix = 'mcp__windows__';
const tools = ['Wait','WaitFor','Observe','Click','Batch','Find','App','Type','Scrape','Verify','Screenshot','Act'].map(n => prefix+n);
const ok = {text:'ok', isError:false};

test('只读参数按可见工具给最小示例，避免默认填满互斥字段', () => {
    const profile = desktopTaskProfile('查看浏览器');
    const guide = desktopGuidance(profile, ['Observe','Find','AppRead'].map(n => prefix+n));
    assert.match(guide, /省略 window/);
    assert.match(guide, /cursor.*budget/);
    assert.match(guide, /Find\(query=.*list.*verify/);
    assert.match(guide, /AppRead\(window=.*capabilities/);
    assert.doesNotMatch(desktopGuidance(profile, [prefix+'AppRead']), /省略 window|cursor|Find\(/);
    assert.doesNotMatch(desktopGuidance(profile, [prefix+'Find']), /AppRead|cursor/);
});

test('按任务选择静态示例，限制数量与授权，忽略页面与自动附件', () => {
    for (const [task, expected] of [['打开应用','App'],['浏览器','Find'],['登录','Type'],['日志','Batch'],['文件','Find'],['失败','Observe']]) {
        const guide = desktopGuidance(desktopTaskProfile(task), tools);
        assert.ok(guide.includes(prefix + expected + ' {'), guide);
        assert.doesNotThrow(() => JSON.parse(guide.slice(guide.indexOf('{'))));
        if (expected === 'Batch') assert.ok(JSON.parse(guide.slice(guide.indexOf('{'))).window);
    }
    // 用户原文里的字样一个都不该出现在指引里；参数名（secret / ref）是固定文案，可以出现。
    const marker = '用户私有标记QZX';
    const p = desktopTaskProfile('打开浏览器', [{role:'user',content:'查日志 ' + marker}, {role:'tool',content:'登录'}, {role:'user',app:{},content:'文件'}]);
    const guide = desktopGuidance(p, tools);
    assert.equal(guide.split(prefix).length, 3);
    assert.doesNotMatch(guide, new RegExp(marker + '|示例用户|报告.txt'));
    assert.doesNotMatch(desktopGuidance(p,[prefix+'Observe']), /Batch|Scrape|Find|WaitFor/);
});

test('环境块不是任务：选示例前先剥掉用户消息开头的 <system-reminder>', () => {
    const wrapped = '<system-reminder>\n<task_todos>\n- [ ] 用浏览器查日志详情\n</task_todos>\n</system-reminder>\n帮我把这个函数改名';
    const profile = desktopTaskProfile('', [{role: 'user', content: wrapped}]);
    assert.equal(profile.web, false);
    assert.deepEqual(profile.examples, [], '清单里的「浏览器 / 日志」不是这次的任务');
    const bare = desktopTaskProfile('', [{role: 'user', content: '用浏览器查日志详情'}]);
    assert.equal(bare.web, true);
    assert.ok(bare.examples.length >= 2);
});

test('打开网址的示例走 App(mode=navigate)；指引写明回执、引用、按图指点位与凭据入口', () => {
    const guide = desktopGuidance(desktopTaskProfile('帮我打开这个网址'), tools);
    assert.ok(guide.includes(prefix + 'App {"mode":"navigate"'), guide);
    assert.match(guide, /\[state=… code=… sent=…\]/);
    assert.match(guide, /直接传 ref=/);
    assert.match(guide, /image_loc=\[x,y\], image_size=\[宽,高\]/);
    assert.match(guide, /relative_loc=\[x,y\],shot_ref=该值/);
    assert.match(guide, /检测到新活动就重新观察，不重放已发送操作/);
    assert.match(guide, /「安全提供凭据」/);
    // 实机反馈回写：回执的 verified 含义、不要拿原始尺寸换算、密码不走 loc / 坐标明文
    assert.match(guide, /verified 表示你要求的后置条件已确认/);
    assert.match(guide, /不要用结果第一行的原始尺寸自己换算/);
    assert.match(guide, /不要用 text 明文传密码（loc \/ 坐标也一样）/);
    // 对应能力没启用时一个字都不提
    const lean = desktopGuidance(desktopTaskProfile('x'), [prefix + 'Observe', prefix + 'WaitFor']);
    assert.doesNotMatch(lean, /image_loc|secret=|navigate/);
    // 行为准则（参考 dsh computer-use）：非 UI 路由优先、由轻到重、不可逆动作先确认、不点撤销/剪切、验证码交用户
    assert.match(guide, /先看有没有不用界面的做法/);
    assert.match(guide, /由轻到重/);
    assert.match(guide, /对外或不可逆动作前先向用户确认/);
    assert.match(guide, /不要用复制\/剪切\/撤销快捷键/);
    assert.match(guide, /验证码与系统\/授权提示由用户本人处理/);
    assert.match(lean, /先看有没有不用界面的做法/);
    assert.doesNotMatch(lean, /复制\/剪切\/撤销|验证码/);
});

test('凭据规则只在 edit 档：auto / full 档的指引不再要求走凭据通道', () => {
    for (const scope of ['auto', 'full']) {
        const guide = desktopGuidance(desktopTaskProfile('登录网站'), tools, scope);
        assert.doesNotMatch(guide, /安全提供凭据|secret=引用|不要用 text 明文传密码/, scope + ' 档不该有凭据规则');
        assert.match(guide, /protected=序号/, scope + ' 档仍提示密码框的定位方式');
    }
    const edit = desktopGuidance(desktopTaskProfile('登录网站'), tools, 'edit');
    assert.match(edit, /安全提供凭据/);
    assert.match(edit, /不要用 text 明文传密码/);
    // 宿主注入口按会话权限档切换
    const defs = tools.map(name => Object.freeze({name, mcpServer:'windows', description:'base'}));
    const mod = createAIDesktopControl({mcpToolDefs:()=>defs, onControlChange:()=>undefined});
    const names = defs.map(d => d.name);
    const editSession = {id:'e1', desktopEnabled:true, scope:'edit'};
    mod.enter(editSession, '登录', undefined, true);
    assert.match(mod.guideFor(editSession, names), /安全提供凭据/);
    mod.exit(editSession);
    for (const scope of ['auto', 'full']) {
        const session = {id:'s-' + scope, desktopEnabled:true, scope};
        mod.enter(session, '登录', undefined, true);
        const guide = mod.guideFor(session, names);
        assert.doesNotMatch(guide, /安全提供凭据/);
        assert.match(guide, /protected=序号/);
        mod.exit(session);
    }
});

test('控制期动态注入一次，不改快照，退出与重新进入互不影响，自备的桌面服务不注入', () => {
    const defs = tools.map(name => Object.freeze({name, mcpServer:'windows', description:'base'}));
    const mod = createAIDesktopControl({mcpToolDefs:()=>defs, onControlChange:()=>undefined});
    const s = {id:'a',desktopEnabled:true};
    const catalog = createAIToolDefs({appControlOn:()=>true,desktopInstalledOn:()=>true,desktopEnabledOn:mod.enabledOn,
        desktopDefsForSession:mod.defsForSession, desktopGuideFor:mod.guideFor});
    const guide = () => catalog.toolsForScope('edit',false,s).find(t=>t.name==='windows_control_mode')?.description || '';
    const base = guide();
    assert.ok(base);
    assert.doesNotMatch(base,/查看详情/);
    mod.enter(s,'网页日志',undefined,true);
    const active = mod.defsForSession(s);
    assert.deepEqual(active, defs);
    assert.deepEqual(active.map((d:any)=>d.name), tools);
    assert.deepEqual(mod.defsForSession(s), active);
    assert.deepEqual(mod.defsForSession({id:'b'}), []);
    assert.match(guide(),/查看详情/);
    const before = catalog.toolsForScope('edit',false,s);
    assert.equal(before.at(-1)?.name, 'windows_control_mode');
    assert.equal(before.filter(t=>t.name==='windows_control_mode').length,1);
    mod.enter(s,'填写登录表单',undefined,true);
    const after = catalog.toolsForScope('edit',false,s);
    assert.deepEqual(before.slice(0,-1),after.slice(0,-1));
    assert.notEqual(before.at(-1)?.description,after.at(-1)?.description);
    assert.deepEqual(after.filter(t=>t.mcpServer==='windows'),defs);
    assert.ok(!catalog.toolsForScope('edit',true,s).some(t=>t.name==='windows_control_mode'));
    assert.ok(!catalog.toolsForScope('read',false,s).some(t=>t.mcpServer==='windows'));
    mod.enter(s,'网页日志','core',true);
    assert.doesNotMatch(guide(),/Scrape/);
    const pending = mod.coachFor(s)!;
    mod.exit(s);
    assert.equal(guide(),base);
    assert.deepEqual(mod.defsForSession(s), []);
    mod.enter(s,'网页日志');
    assert.equal(guide(),base);
    assert.deepEqual(mod.defsForSession(s), defs);
    assert.equal(mod.coachFor(s), undefined);
    assert.equal(pending(prefix+'Act', {}, {text:'[{"error":"result_unknown"}]',isError:true}, ''), '');
});

test('重复模式、限频、恢复与截图摘要', () => {
    const coach = createDesktopCoach(true);
    const run = (n:string, text='ok', image='', input:any={}) => coach(prefix+n,input,{text,isError:false},image,tools);
    assert.equal(run('Wait'),'');
    assert.match(run('Wait'),/WaitFor/);
    assert.equal(run('Wait'),'');
    assert.equal(run('Observe','e1234567891 button "A"'),'');
    assert.match(run('Observe','e1234567892 button "A"'),/复用/);
    assert.equal(run('Screenshot','1',desktopDigest('img')),'');
    assert.match(run('Screenshot','2',desktopDigest('img')), /WaitFor.*Scrape/);
    assert.equal(run('Act'),'');
    assert.equal(run('Act'),'');
    assert.match(run('Act'),/Batch/);
    const stale = '[{"error":"element_stale"}]';
    assert.equal(run('Act',stale),'');
    assert.match(run('Act',stale),/query/);
    assert.match(run('Batch','[{"error":"result_unknown"}]'),/禁止重发/);
    assert.equal(run('Scrape','[{"error":"result_unknown"}]'),'');
    assert.match(run('Click','ok\nafter unavailable; do not repeat action: timeout','',{after:'controls'}),/禁止重发/);
    // 等待条件已满足、只是附带的观察没取到：引擎给的是旁注，不再提示「动作可能已生效」
    const coach2 = createDesktopCoach(true);
    const soft = {text:'Clicked\n已满足 content_changed：界面采样；用时 0.12s\nafter observe skipped: 界面观察未完成', isError:false};
    assert.equal(coach2(prefix+'Click', {after:{wait:'content_changed'}}, soft, '', tools), '');
});

test('不把变化的画面当作相同，不推荐未启用能力', () => {
    const advise = createDesktopCoach(false);
    for (const image of ['a','b','c']) assert.equal(advise(prefix+'Screenshot',{},ok,image,tools),'');
    for (let i=0;i<3;i++) assert.equal(advise(prefix+'Wait',{},ok,'',[]),'');
});

test('滑窗模式：滚动找目标、点地址栏开网页、同类失败连发（跨工具的组合才看得出来）', () => {
    const full = [...tools, prefix+'Scroll', prefix+'Shortcut'];
    const fail = (code: string) => ({text: 'x\n[state=not_sent code=' + code + ' sent=false]', isError: true});
    // 滚动 → 截图 交替三轮，中间没有任何动作：第三轮提示 until_visible，且只提示一次
    let coach = createDesktopCoach(false);
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
        seen.push(coach(prefix+'Scroll', {direction: 'down'}, ok, '', full));
        seen.push(coach(prefix+'Screenshot', {}, ok, 'img'+i, full));
        seen.push(coach(prefix+'Scroll', {direction: 'down'}, ok, '', full));
    }
    assert.deepEqual(seen.filter(Boolean), ['反复滚动再观察。改用 Scroll(mode=until_visible, target=名称) 滚到出现为止，或在观察结果里按名称定位。']);
    // 中间有过成功的动作：不算原地打转
    coach = createDesktopCoach(false);
    for (let i = 0; i < 4; i++) {
        assert.equal(coach(prefix+'Scroll', {}, ok, '', full), '');
        assert.equal(coach(prefix+'Screenshot', {}, ok, 'i'+i, full), '');
        assert.equal(coach(prefix+'Click', {}, ok, '', full), '');
    }
    // 点地址栏 → 输入网址 → 回车，两轮：提示交给 App(mode=navigate)
    coach = createDesktopCoach(false);
    const nav: string[] = [];
    for (let i = 0; i < 2; i++) {
        nav.push(coach(prefix+'Shortcut', {shortcut: 'Ctrl+L'}, ok, '', full));
        nav.push(coach(prefix+'Type', {text: 'https://example.com/'+i}, ok, '', full));
        nav.push(coach(prefix+'Shortcut', {shortcut: 'enter'}, ok, '', full));
    }
    assert.deepEqual(nav.filter(Boolean), ['打开网页用 App(mode=navigate, name=chrome 或 edge, url=…)：执行器会核对地址栏并等页面就绪，不必自己点地址栏。']);
    assert.equal(createDesktopCoach(false)(prefix+'Shortcut', {shortcut: 'ctrl+l'}, ok, '', [prefix+'Shortcut']), '', 'App 没启用时不提');
    // 同一类失败连着两次才提示，同一条提示 6 次内不重复
    coach = createDesktopCoach(false);
    assert.equal(coach(prefix+'Find', {query: '删除'}, fail('ambiguous'), '', full), '');
    assert.match(coach(prefix+'Find', {query: '删除'}, fail('ambiguous'), '', full), /Find\(action=list\)/);
    assert.equal(coach(prefix+'Find', {query: '删除'}, fail('ambiguous'), '', full), '');
    assert.equal(coach(prefix+'WaitFor', {text: 'x'}, fail('wait_timeout'), '', full), '');
    assert.match(coach(prefix+'WaitFor', {text: 'x'}, fail('wait_timeout'), '', full), /先 Observe/);
    assert.equal(coach(prefix+'Find', {query: '保存'}, fail('no_match'), '', full), '');
    assert.match(coach(prefix+'Find', {query: '保存'}, fail('no_match'), '', full), /不要凭印象猜/);
    // 文本行回执里的结果不明：与 Batch 一样立即提示
    assert.match(coach(prefix+'Click', {}, {text: 'x\n[state=result_unknown code=result_unknown sent=true]', isError: true}, '', full), /禁止重发/);
    // 窗口只留最近 8 次：早期的失败滚出窗口后不再累加
    coach = createDesktopCoach(false);
    coach(prefix+'Find', {query: 'a'}, fail('ambiguous'), '', full);
    for (let i = 0; i < 8; i++) coach(prefix+'Observe', {i}, {text: 'row'+i, isError: false}, '', full);
    assert.equal(coach(prefix+'Find', {query: 'a'}, fail('ambiguous'), '', full), '');
});

test('window-title churn and screenshot point loop prefer a verified scoped target', () => {
    const all = [...tools, prefix+'ListWindows', prefix+'Snapshot'];
    const coach = createDesktopCoach(true);
    const lost = {text:'missing\n[state=not_sent code=window_missing sent=false]', isError:true};
    assert.equal(coach(prefix+'Screenshot', {}, lost, '', all), '');
    assert.match(coach(prefix+'Scrape', {}, lost, '', all), /ListWindows.*win@.*focus/);
    const cycle = createDesktopCoach(true);
    for (let i=0;i<2;i++) {
        cycle(prefix+'Screenshot', {}, ok, String(i), all);
        const hint=cycle(prefix+'Click', {image_loc:[4,5]}, ok, '', all);
        if (i===1) assert.match(hint, /scope=auto.*不要点中心/);
    }
    assert.match(cycle(prefix+'Click', {}, {
        text:'connection closed\n[state=result_unknown code=focus_mismatch sent=true]', isError:true,
    }, '', all), /禁止重发/);
});

test('计算器只在有 Batch 和 Observe 时给出串行示例，并保留重新观察与审批边界', () => {
    const profile = desktopTaskProfile('用计算器计算 123+456');
    const guide = desktopGuidance(profile, [prefix+'Batch', prefix+'Observe', prefix+'Act']);
    assert.match(guide, /优先用一次串行 Batch；按钮优先 invoke/);
    assert.match(guide, /切窗或新审批时分开，重新观察再继续/);
    assert.match(guide, /失败即停，核对收据，不重放已发出的步骤/);
    const example = guide.split('\n').find(line => line.includes(prefix+'Batch '));
    assert.ok(example);
    const batch = JSON.parse(example.slice(example.indexOf('{')));
    assert.deepEqual(batch.actions.map(a => [a.action, a.query]), [
        ['invoke','一'], ['invoke','加'], ['invoke','二'], ['invoke','等于'],
    ]);
    assert.doesNotMatch(desktopGuidance(profile, [prefix+'Observe']), /计算器：|串行 Batch/);
});
