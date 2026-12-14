// 空会话「切走即删」与草稿按工作区接续的结构护栏。
//
// 场景：新建会话后没发消息就切去别的会话，它不该留在列表里占位——带着创建时间参与
// 排序会把刚用过的活跃会话一路挤下去。但用户可能已经在输入框里写了字、粘了图片，
// 这部分草稿不能跟着会话消失，要按工作区暂存，下次在该工作区新建会话时回填。
//
// 不变量写在 switchSession / newSession / 草稿存取里（依赖 DOM 与后端，无法直接单测），
// 按项目惯例用源码断言钉住：
//   E1 只有「正在看的会话被切走」才删（activeSessionId 尚未改）
//   E2 支线 / 运行中 / 压缩中的会话不静默删
//   E3 切会话与新建会话都要先存草稿再删
//   E4 槽键是归一化工作区路径，stash/take 对称
//   E5 只给空会话回填，已有历史的会话不被塞草稿
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');
const panel = stripTypes(readFileSync(join(SRC, 'ai', 'ai-panel.ts'), 'utf8'));
// 前台会话切换的实现搬进 session/ai-session-navigation.ts（唯一实现）
const navSrc = readFileSync(join(SRC, 'ai', 'session', 'ai-session-navigation.ts'), 'utf8');
// B3：五个 session 模块的**装配**搬进 compose/session-factory.ts——applyDraft /
// workspaceKeyOf 这些「宿主只提供能力」的接线现在在那里（按字面量扫主文件会静默失效，
// 见 .cadt/memory/guard-text-scan-vs-di.md）。
const sessionFactory = read('ai/compose/session-factory.ts');

test('空会话切走即删：只处理正在看的那个会话，且不碰支线/运行中/压缩中', () => {
    // B42：实现搬进 session/ai-session-virgin.ts；主文件不再自留转发，调用点直接
    // sessionVirgin.xxx（2026-12-12：为腾出多工作区空会话改绑的行数预算删掉三个薄转发）
    const virgin = read('ai/session/ai-session-virgin.ts');
    assert.doesNotMatch(panel, /function discardVirginOnLeave\(session\)/);
    assert.match(panel, /sessionVirgin\.discardIfVirgin\(/);
    // 身份守卫 + virgin 判定：不在内存表里的对象（磁盘重读已替换）一律不碰
    assert.match(virgin, /if \(!session \|\| !deps\.sessions\.list\(\)\.includes\(session\)\) return false;/);
    assert.match(virgin, /if \(!isVirgin\(session\)\) return false;/);
    // E1：activeSessionId 还没改，对不上就不是「离开」（工作区分桶后经 activeSessionId() 取本工作区条目）
    assert.match(virgin, /if \(session\.id !== deps\.sessions\.activeId\(\)\) return false;/);
    // E2：支线有独立标签页承载；有流 / 正在起轮 / 正在压缩的不能删。
    // 附加守卫会随并发修复增加（startingTurns / compactStartingSessionId），只锁住 isSessionBusy
    // 这个核心判据与「return false」，不再逐个枚举附加项，避免追移动靶。
    assert.match(virgin, /if \(aiTextOf\(session\.sideOf\)\) return false;/);
    assert.match(virgin, /if \(deps\.busy\.isBusy\(session\.id\)[^\n]*\) return false;/);
});

test('空会话切走即删：switchSession 与 newSession 都先存草稿再删', () => {
    // E3（切会话）：previous 块里 save 必须在 discard 之前。sameSession（同 id 重复切换）
    // 保持输入区现场、不走 save/discard——那是排队消息回流修复的一部分
    //（见 ai-draft-hygiene.test.ts），真实跨会话切换仍是「先存草稿再删空会话」。
    // 切换流程搬进 session/ai-session-navigation.ts（实现唯一），切片改指那里
    const nav = read(join('ai', 'session', 'ai-session-navigation.ts'));
    const switchBlock = nav.match(/const previous = deps\.sessions\.current\(\);[\s\S]*?const sameSession = !!\(previous && previous\.id === id\);\s*if \(previous && !sameSession\) \{[\s\S]*?\n        \}/);
    assert.ok(switchBlock, 'switchSession 里应有 previous 处理块（含 sameSession 守卫）');
    assert.match(switchBlock[0], /deps\.drafts\.save\(previous\.id\);/);
    assert.match(switchBlock[0], /deps\.drafts\.discardVirgin\(previous\);/);
    assert.ok(
        switchBlock[0].indexOf('deps.drafts.save(previous.id)') < switchBlock[0].indexOf('deps.drafts.discardVirgin(previous)'),
        '必须先保存草稿再删会话，否则输入框内容没进草稿槽',
    );

    // E3（新建）：新建分支也是「离开当前会话」，同样先存后删。
    // 建会话改用统一入口 makeSessionWithRoot()（多工作区下补视图根，见
    // ai-session-root-binding.test.ts）——形状变了，但「先存草稿 → 删空会话 → 再建」
    // 的顺序必须保持。
    const activation = read('ai/session/ai-session-activation.ts');
    const newBlock = activation.match(/drafts\.save\(current\.id\);\s*sessions\.discardVirgin\(current\);\s*const session = creation\.makeSessionWithRoot\(\)/);
    assert.match(panel, /creation: \{\s*makeSessionWithRoot, add: session => sessionRegistry\.add\(session\)/);
    assert.ok(newBlock, 'newSession 新建分支应先存草稿、删空会话，再建新会话（用 makeSessionWithRoot）');
});

test('空会话切走即删：磁盘删目录，legacy 重写全量快照', () => {
    const virgin = read('ai/session/ai-session-virgin.ts');
    const discard = virgin.match(/function discardIfVirgin\(session: any\)[\s\S]*?\n    \}/);
    assert.ok(discard);
    assert.match(discard[0], /deps\.store\.remove\(session\.id\)\.catch\(/);
    assert.match(discard[0], /deps\.persist\.sessions\(\);/);
});

test('草稿按工作区暂存：槽键统一为归一化工作区路径', () => {
    // 第二阶段切口：两张草稿表与读写规则搬进 session/ai-composer-drafts.ts，
    // 行为断言在同目录 ai-composer-drafts.test.ts（15 例）；这里只钉接线与键名来源。
    const mod = read('ai/session/ai-composer-drafts.ts');
    assert.match(mod, /const workspaceDrafts = workspaceDraftMap\(\);/);
    // 键名与构造器都在 core/storage-keys.ts（持久化键名的唯一登记处）：模块只转调，
    // 不再自己写字面量——两处各写一份时改名必然漏一边，读回来就成了「草稿没保存」。
    assert.match(mod, /import \{draftLSKey, wsDraftLSKey\} from '\.\.\/\.\.\/core\/storage-keys\.ts';/);
    // 归一化工作区 key 由宿主注入（workspaceKeyOf）；B3 起这条接线在 compose/session-factory.ts
    assert.match(sessionFactory, /workspaceKeyOf: \(session: any\) => aiWorkspaceKey\(ports\.workspace\.pathOf\(session\)\)/);

    const stash = mod.match(/function stashWorkspace\(session: SessionLike\) \{[\s\S]*?\n    \}/);
    assert.ok(stash, '缺少 stashWorkspace');
    assert.match(stash[0], /const key = deps\.workspaceKeyOf\(session\);/);
    assert.match(stash[0], /workspaceDrafts\.set\(key, \{text, attachments\}\);/);

    const take = mod.match(/function takeWorkspace\(session: SessionLike\) \{[\s\S]*?\n    \}/);
    assert.ok(take, '缺少 takeWorkspace');
    assert.match(take[0], /const key = deps\.workspaceKeyOf\(session\);/);
    // 取用即清空：同一份草稿不能一辈子反复塞给每个新会话
    assert.match(take[0], /workspaceDrafts\.delete\(key\);/);
});

test('草稿只回填给空会话，两个切换入口都要带上会话对象', () => {
    const mod = read('ai/session/ai-composer-drafts.ts');
    const load = mod.match(/function load\(sessionId: string, session: SessionLike\) \{[\s\S]*?\n    \}/);
    assert.ok(load, 'load 应接受会话对象');
    // E5：切到有历史的会话时不能把工作区草稿塞进它的输入框
    assert.match(load[0], /if \(!draft && session && deps\.isVirginSession\(session\)\) \{/);
    assert.match(load[0], /draft = takeWorkspace\(session\);/);

    // 两个切换入口都经模块的 load（宿主转发层统一）
    assert.match(panel, /const loadComposerDraft = \(\.\.\.args\) => composerDrafts\.load\(\.\.\.args\);/);
    // 切换和新建分别在导航与激活模块；两者共用唯一一份草稿。
    assert.match(navSrc, /deps\.drafts\.load\(id, target\);/);
    assert.match(read('ai/session/ai-session-activation.ts'), /drafts\.load\(session\.id, session\);/);
    assert.match(sessionFactory, /drafts: composerDrafts,/);
});

test('图片附件随草稿走：stash 复制附件，回填时恢复', () => {
    const mod = read('ai/session/ai-composer-drafts.ts');
    assert.match(mod, /const attachments = Array\.isArray\(draft\.attachments\) \? draft\.attachments\.slice\(\) : \[\];/);
    // 「灌回输入区」由宿主 applyDraft 实现（附件要 copy 一份，避免编辑区改动反写草稿）；
    // B3 起 applyDraft 的接线在 compose/session-factory.ts（ai-panel.ts 只剩一次性装配调用）
    assert.match(sessionFactory, /setAttachments\(draft \? draft\.attachments\.slice\(\) : \[\]\);/);
});

test('复用当前空会话时也接回工作区草稿，但不覆盖正在写的输入', () => {
    assert.match(sessionFactory, /typing: \(\) => [^\n]*el\.input\.value[^\n]*composer\(\)\.getAttachments\(\)\.length > 0/);
    const reuse = read('ai/session/ai-session-activation.ts').match(/if \(!view\.typing\(\) && sessions\.isVirgin\(current\)\) drafts\.load\(current\.id, current\);/);
    assert.ok(reuse, '复用分支应先判断输入框是否已有内容，再把工作区草稿接回来');
});
