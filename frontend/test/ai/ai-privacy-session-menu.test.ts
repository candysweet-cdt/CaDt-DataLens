import test from 'node:test';
import assert from 'node:assert/strict';
import {buildPrivacyMenuItem} from '../../src/ai/chat/ai-privacy-session-menu.ts';

function findRow(submenu: any[], prefix: string) {
    const row = submenu.find((r: any) => !r.sep && !r.heading && String(r.label || '').startsWith(prefix));
    assert.ok(row, `找不到菜单行：${prefix}`);
    return row;
}

test('隐私子菜单：默认跟随账号关时标签为「关」，继承行勾选，点击只回调不改原对象', () => {
    const session: any = {id: 's1', privacyMode: 'inherit', privacyLevel: 'l2'};
    const calls: any[] = [];
    let opened = false;
    const item = buildPrivacyMenuItem({session, accountPrivacy: {enabled: false, level: 'l2'}, onApply: p => calls.push(p), onOpenRules: () => { opened = true; }});
    assert.match(item.label, /^隐私保护 · 关$/);
    assert.equal(item.selected, false);
    assert.equal(item.icon, 'shield');
    assert.ok(!item.defaultSubKey, '不声明 defaultSubKey，点父行只展开子菜单');
    assert.deepEqual(calls, [], '纯构建无副作用');

    const sub = item.submenu;
    assert.equal(findRow(sub, '跟随账号').selected, true);
    assert.equal(findRow(sub, '开启保护').selected, false);
    assert.equal(findRow(sub, '关闭额外保护').selected, false);

    findRow(sub, '开启保护').action();
    findRow(sub, 'L3 严格保护').action();
    findRow(sub, '识别规则与本地试算').action();
    assert.deepEqual(calls, [{privacyMode: 'on'}, {privacyMode: 'on', privacyLevel: 'l3'}]);
    assert.equal(opened, true);
    assert.equal(session.privacyMode, 'inherit', '纯构建器不直接改 session 字段，由 onApply 宿主落地');
});

test('隐私子菜单：账号底线开启时会话选 off 仍显示保护中并标注账号来源，等级不被会话降级', () => {
    const item = buildPrivacyMenuItem({
        session: {privacyMode: 'off', privacyLevel: 'l1'},
        accountPrivacy: {enabled: true, level: 'l2'},
        onApply: () => {}, onOpenRules: () => {},
    });
    assert.equal(item.label, '隐私保护 · 开 L2（账号）');
    assert.equal(item.selected, true);
    assert.equal(findRow(item.submenu, '跟随账号').label, '跟随账号（当前：开 · L2）');
    assert.equal(findRow(item.submenu, '关闭额外保护').selected, true);
    assert.match(item.submenu[0].heading, /保护不低于账号设置/);
    assert.equal(findRow(item.submenu, 'L2 全面').selected, true, '有效等级取账号底线 L2 而非会话 L1');
});

test('隐私子菜单：会话开启 L1 时等级勾选 L1，三个模式行互斥勾选', () => {
    const item = buildPrivacyMenuItem({
        session: {privacyMode: 'on', privacyLevel: 'l1'},
        accountPrivacy: {enabled: false},
        onApply: () => {}, onOpenRules: () => {},
    });
    assert.equal(item.label, '隐私保护 · 开 L1');
    assert.equal(findRow(item.submenu, '跟随账号').selected, false);
    assert.equal(findRow(item.submenu, '开启保护').selected, true);
    assert.equal(findRow(item.submenu, '关闭额外保护').selected, false);
    assert.equal(findRow(item.submenu, 'L1 仅本次').selected, true);
    assert.equal(findRow(item.submenu, 'L2 全面').selected, false);
    assert.equal(findRow(item.submenu, 'L3 严格').selected, false);
});
