// 权限胶囊图标外显护栏：菜单与 composer 胶囊共用同一套档位图标，胶囊上必须常显图标
// （用户要求：不管深色还是浅色主题都要看得见）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAllStyles} from '../_helpers/css.ts';
import {panelSource} from './_helpers/panel-source.ts';
import {BUILTIN_UI_THEMES} from '../../src/core/theme-model.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
// 纯函数已随瘦身搬进 panel/pure-*：拼成一份断言（export 剥掉，锚点仍是 `function xxx(`）。
const panel = panelSource();
const css = readAllStyles();

test('权限图标映射单一来源，四档齐全', () => {
    // 已迁 panel/pure-misc.ts（TS 签名带类型注解）
    const fn = panel.match(/function scopeIcon\([\w\s:]+\) \{[\s\S]*?\n\}/);
    assert.ok(fn, 'scopeIcon 应存在');
    assert.match(fn[0], /scope === 'full'[\s\S]*?return 'warn'/);
    assert.match(fn[0], /scope === 'auto'[\s\S]*?return 'zap'/);
    assert.match(fn[0], /scope === 'edit'[\s\S]*?return 'shield'/);
    assert.match(fn[0], /return 'eye'/);
});

test('权限菜单与胶囊共用 scopeIcon，不再各写一套映射', () => {
    assert.match(panel, /icon: scopeIcon\(value\)/, '菜单必须使用 scopeIcon');
    assert.match(panel, /iconSvg\(scopeIcon\(scope\), 12\)/, '胶囊必须使用 scopeIcon');
    assert.doesNotMatch(panel, /el\.permission\.textContent = scopeLabel\(scope\)/, '胶囊不能只写文字');
});

test('胶囊插入图标 + 文字 + 箭头三件套', () => {
    assert.match(panel, /icon\.className = 'ai-permission-icon'/);
    assert.match(panel, /label\.className = 'ai-permission-label'/);
    // B38：渲染搬进 session/ai-session-permission-view.ts，节点表改从 deps 取（nodes.permission）
    assert.match(panel, /(?:el|nodes)\.permission\.replaceChildren\(icon, label, chev\)/);
});

test('权限图标有显式尺寸，主题只改颜色不改显示', () => {
    assert.match(css, /#ai-permission \.ai-permission-icon \{[^}]*flex:\s*none;/s);
    assert.match(css, /#ai-permission \.ai-permission-icon svg \{ width: 12px; height: 12px;/);
    assert.match(css, /#ai-permission \.ai-permission-label \{[^}]*text-overflow:\s*ellipsis;/s);
});

test('权限胶囊 hover 态走 --ai-pill-* 令牌；浅色三档 hover 底色都可见（danger 不再强制透明）', () => {
    // 浅色差异已令牌化（方案 §3.3 / §5.4）：规则只写一遍，主题差异落在 themes.json 的令牌值上。
    assert.match(css, /\.ai-pill:hover \{[^}]*background:\s*var\(--ai-pill-hover-bg\)/s);
    assert.match(css, /\.ai-pill\.active:hover \{[^}]*background:\s*var\(--ai-pill-active-hover-bg\)/s);
    assert.match(css, /#ai-permission\.ai-pill\.danger:hover \{[^}]*background:\s*var\(--ai-pill-danger-hover-bg\)/s);
    // 浅色下三档 hover 底色必须真的可见：transparent 等于「hover 没反馈」。
    const light = BUILTIN_UI_THEMES.find((theme) => theme.id === 'light');
    assert.ok(light, '缺少内置浅色主题');
    for (const token of ['--ai-pill-hover-bg', '--ai-pill-active-hover-bg', '--ai-pill-danger-hover-bg']) {
        const value = String(light.vars[token] || '').trim();
        assert.ok(value, `浅色主题必须声明 ${token}`);
        assert.notEqual(value, 'transparent', `浅色 ${token} 不得为 transparent（hover 会没反馈）`);
    }
});
