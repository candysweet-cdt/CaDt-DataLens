// menu-default-sub.test.ts —— 主从菜单默认子项纯函数：
// 父项声明 defaultSubKey + 子项 subId 后，点击主项直达「上次选过的子项」；
// 没选过时用声明的初始默认（defaultSub），再没有就用第一个可用子项。
// 存储经注入的 get/set 桩走，不碰真实 localStorage。

import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveDefaultSub, rememberDefaultSub} from '../../src/core/ui/contextmenu.ts';
import {menuDefaultSubKey} from '../../src/core/storage-keys.ts';

function memStore(initial: Record<string, string> = {}) {
    const data = {...initial};
    return {
        data,
        get: (key: string) => (key in data ? data[key] : null),
        set: (key: string, value: string) => { data[key] = value; },
    };
}

function sub(label: string, subId: string, extra: Record<string, unknown> = {}) {
    return {label, subId, action: () => label, ...extra};
}

const PARENT = {
    label: '复制',
    defaultSubKey: 'md-preview-copy',
    defaultSub: 'markdown',
    submenu: [
        sub('纯文本', 'plain'),
        sub('富文本', 'rich'),
        sub('markdown文本', 'markdown'),
    ],
};

test('没选过时用声明的初始默认子项', () => {
    const store = memStore();
    assert.equal(resolveDefaultSub(PARENT, store)?.label, 'markdown文本');
});

test('选过一次后以记住的为准（初始默认不覆盖用户选择）', () => {
    const store = memStore({[menuDefaultSubKey('md-preview-copy')]: 'plain'});
    assert.equal(resolveDefaultSub(PARENT, store)?.label, '纯文本');
});

test('记住的选择已失效（子项被删/改名）时回落初始默认', () => {
    const store = memStore({[menuDefaultSubKey('md-preview-copy')]: 'gone'});
    assert.equal(resolveDefaultSub(PARENT, store)?.label, 'markdown文本');
});

test('没声明初始默认时用第一个可用子项', () => {
    const parent = {...PARENT, defaultSub: undefined};
    assert.equal(resolveDefaultSub(parent, memStore())?.label, '纯文本');
});

test('没声明 defaultSubKey 时不读存储，只看初始默认/首项', () => {
    const parent = {label: '复制', defaultSub: 'rich', submenu: PARENT.submenu};
    const store = memStore({[menuDefaultSubKey('md-preview-copy')]: 'plain'});
    assert.equal(resolveDefaultSub(parent, store)?.label, '富文本');
});

test('禁用的子项不作默认（记住的已禁用则回落）', () => {
    const parent = {
        ...PARENT,
        submenu: [
            sub('纯文本', 'plain', {disabled: true}),
            sub('富文本', 'rich'),
            sub('markdown文本', 'markdown'),
        ],
    };
    const store = memStore({[menuDefaultSubKey('md-preview-copy')]: 'plain'});
    assert.equal(resolveDefaultSub(parent, store)?.label, 'markdown文本');
});

test('无可用子项（全禁用/无 action/只有分隔符）返回 null，点击退回展开', () => {
    const allDisabled = {...PARENT, submenu: [sub('纯文本', 'plain', {disabled: true})]};
    assert.equal(resolveDefaultSub(allDisabled, memStore()), null);
    assert.equal(resolveDefaultSub({label: 'x', submenu: [{sep: true}]}, memStore()), null);
    assert.equal(resolveDefaultSub({label: 'x'}, memStore()), null);
    assert.equal(resolveDefaultSub(null, memStore()), null);
});

test('rememberDefaultSub：选了哪项就按完整键存哪项', () => {
    const store = memStore();
    assert.equal(rememberDefaultSub(PARENT, PARENT.submenu[0], store), true);
    assert.equal(store.data[menuDefaultSubKey('md-preview-copy')], 'plain');
    // 之后解析就命中记住的
    assert.equal(resolveDefaultSub(PARENT, store)?.label, '纯文本');
});

test('rememberDefaultSub：父项没声明键或子项没标 subId 时不写', () => {
    const store = memStore();
    assert.equal(rememberDefaultSub({label: 'x'}, PARENT.submenu[0], store), false);
    assert.equal(rememberDefaultSub(PARENT, {label: '无 id', action: () => {}}, store), false);
    assert.deepEqual(store.data, {});
});

test('完整键带登记前缀且对菜单 id 做编码（带冒号的 id 不串台）', () => {
    assert.equal(menuDefaultSubKey('md-preview-copy'), 'cadt.menu.defaultSub.md-preview-copy');
    assert.equal(menuDefaultSubKey('a:b c'), 'cadt.menu.defaultSub.a%3Ab%20c');
    assert.equal(menuDefaultSubKey(''), 'cadt.menu.defaultSub.');
});
