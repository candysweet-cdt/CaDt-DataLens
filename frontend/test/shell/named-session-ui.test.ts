// named-session-ui 接线守卫：三个入口（保存/打开/管理）、对话框进 overlay-stack、
// 关闭收口 dispose、不自挂 Esc/外点监听、图标走 iconSvg。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const ui = readFileSync(new URL('../../src/shell/sessions/named-session-ui.ts', import.meta.url), 'utf8');
const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');

test('named-session-ui：三个入口齐全，管理对话框走 modal-shell（内部注册 overlay-stack）', () => {
    assert.ok(/function promptSave\(/.test(ui), '保存入口');
    assert.ok(/function openManager\(/.test(ui), '打开/管理入口');
    // 外壳统一交给 core/ui/modal-shell（它自己注册 overlay-stack、收口关闭路径），
    // 本模块不再直接碰 overlayStack —— 契约由 modal-shell-guard 与 modal-shell.test 钉住。
    assert.ok(/createModal\(/.test(ui), '对话框走 modal-shell');
    assert.ok(!/overlayStack\.open\(/.test(ui), '不自己注册弹层栈');
    assert.ok(/id:\s*'named-sessions'/.test(ui));
    assert.ok(/closeOnOutsideClick:\s*true/.test(ui), '外点关闭走同一栈');
    assert.ok(/shell\.close\(\)/.test(ui), '关闭收口到外壳');
    assert.ok(!/document\.addEventListener\(\s*['"]keydown/.test(ui));
    assert.ok(!/document\.addEventListener\(\s*['"]pointerdown/.test(ui));
});

test('named-session-ui：图标走 iconSvg，重命名/删除接线', () => {
    assert.ok(/iconSvg\(/.test(ui));
    assert.ok(/openNameDialog\(/.test(ui), '命名/重命名复用现成对话框');
    assert.ok(/deleteNamedSession/.test(ui), '删除接线');
    assert.ok(/openNamedSession/.test(ui), '打开接线');
    // 阻断回归：重命名必须走模块内的 renameNamedSession（它调 deps.store.rename），
    // 不能写 deps.renameNamedSession——main.js 未注入该键，点了会 TypeError。
    assert.ok(/if \(!renameNamedSession\(snap\.id, value\)\)/.test(ui), '重命名走模块内函数');
    assert.ok(!/if\s*\(!deps\.renameNamedSession\(/.test(ui), '不应绕 deps.renameNamedSession（未注入）');
    assert.ok(/return deps\.store\.rename\(id, name\)/.test(ui), '模块内函数走 store.rename');
});

test('main.js：命名会话工厂接线 + 菜单两项入口（保存 / 打开与管理合并）', () => {
    const menuSrc = readFileSync(new URL('../../src/shell/titlebar/menu-items.ts', import.meta.url), 'utf8');
    assert.ok(/import \{createNamedSessionStore\}/.test(main));
    assert.ok(/import \{createNamedSessions\}/.test(main));
    assert.ok(/import \{createNamedSessionUI\}/.test(main));
    assert.ok(/createNamedSessionStore\(/.test(main));
    assert.ok(/createNamedSessions\(/.test(main));
    assert.ok(/createNamedSessionUI\(/.test(main));
    assert.ok(/保存标签页为命名会话/.test(menuSrc), '菜单：保存（shell/menu-items.ts）');
    assert.ok(/命名会话管理/.test(menuSrc), '菜单：打开 + 管理合并为一项（shell/menu-items.ts）');
    assert.ok(!/打开命名会话/.test(menuSrc), '打开与管理同调 openManager，不再并列两项');
    // 上下文工厂函数延迟求值（bridgeUI 在文件更下方，避开 TDZ），tabOpeners 聚合创建点
    assert.ok(/createNamedSessions\(\(\) => \(/.test(main));
    assert.ok(/createNamedSessionUI\(\(\) => \(/.test(main));
    assert.ok(/tabOpeners:/.test(main));
    assert.ok(/\bopenAgentTab,/.test(main));
    assert.ok(/\bopenDbTableTab,/.test(main));
});
