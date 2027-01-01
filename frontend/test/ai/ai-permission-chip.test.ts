// 权限胶囊图标外显护栏：菜单与 composer 胶囊共用同一套档位图标，胶囊上必须常显图标
// （用户要求：不管深色还是浅色主题都要看得见）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAllStyles} from '../_helpers/css.ts';
import {panelSource} from './_helpers/panel-source.ts';
import {BUILTIN_UI_THEMES} from '../../src/core/theme/theme-model.ts';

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
    assert.match(panel, /renderSessionPermissionChip\(nodes\.permission, session, deps\.dom\.el\)/);
    assert.match(panel, /permission\.replaceChildren\(icon, label, chev\)/);
});

test('权限图标有显式尺寸，主题只改颜色不改显示', () => {
    assert.match(css, /\.ai-permission-pill \.ai-permission-icon \{[^}]*flex:\s*none;/s);
    assert.match(css, /\.ai-permission-pill \.ai-permission-icon svg \{ width: 12px; height: 12px;/);
    assert.match(css, /\.ai-permission-pill \.ai-permission-label \{[^}]*text-overflow:\s*ellipsis;/s);
});

test('权限胶囊 hover 态走 --ai-pill-* 令牌；深浅两主题三档都有可见 hover 反馈', () => {
    // 浅色差异已令牌化（方案 §3.3 / §5.4）：规则只写一遍，主题差异落在 themes.json 的令牌值上。
    assert.match(css, /\.ai-pill:hover \{[^}]*background:\s*var\(--ai-pill-hover-bg\)/s);
    assert.match(css, /\.ai-pill\.active:hover \{[^}]*background:\s*var\(--ai-pill-active-hover-bg\)/s);
    assert.match(css, /\.ai-permission-pill\.ai-pill\.danger:hover \{[^}]*background:\s*var\(--ai-pill-danger-hover-bg\)/s);
    assert.match(css, /\.ai-permission-pill\.ai-pill\.danger:hover \{[^}]*color:\s*var\(--ai-pill-danger-hover-fg\)/s);

    for (const id of ['dark', 'light']) {
        const theme = BUILTIN_UI_THEMES.find((item) => item.id === id);
        assert.ok(theme, `缺少内置${id === 'dark' ? '深色' : '浅色'}主题`);
        // 普通态 / 点亮态 hover 底色必须真的可见：transparent 等于「hover 没反馈」。
        for (const token of ['--ai-pill-hover-bg', '--ai-pill-active-hover-bg']) {
            const value = String(theme.vars[token] || '').trim();
            assert.ok(value, `${id} 主题必须声明 ${token}`);
            assert.notEqual(value, 'transparent', `${id} ${token} 不得为 transparent（hover 会没反馈）`);
        }
        // 高危档两主题反馈方式不同但都必须可见：浅色泛红底，深色提亮红字
        // （红字压在浅红底上对比度会跌破 4.5:1，所以深色不叠底色）。
        const dangerBg = String(theme.vars['--ai-pill-danger-hover-bg'] || '').trim();
        const dangerFg = String(theme.vars['--ai-pill-danger-hover-fg'] || '').trim();
        assert.ok(dangerBg && dangerFg, `${id} 主题必须声明危险档 hover 前景与背景`);
        if (id === 'dark') {
            assert.equal(dangerBg, 'transparent');
            assert.notEqual(dangerFg, theme.vars['--ai-pill-danger-fg']);
        } else {
            assert.notEqual(dangerBg, 'transparent');
        }
    }
});

test('composer 底栏：常态无底色 / 无圆形边框（+ 与胶囊一致），发送/停止键不受影响', () => {
    const plus = css.match(/\.ai-plus-btn \{[^}]*\}/s);
    assert.ok(plus, '找不到 .ai-plus-btn 规则');
    assert.match(plus[0], /border:\s*1px solid transparent/);
    assert.match(plus[0], /background:\s*transparent/);
    assert.doesNotMatch(css, /html\[data-theme="dark"\] \.ai-composer-bottom > \.ai-plus-btn/);
    // 自动审批 / 完全权限 / 计划 / 隔离 的点亮态都不得有底色（两主题同口径）。
    for (const id of ['dark', 'light']) {
        const theme = BUILTIN_UI_THEMES.find((item) => item.id === id);
        assert.equal(theme?.vars['--ai-pill-active-bg'], 'transparent', `${id} 点亮态胶囊不得有底色`);
    }
    assert.match(css, /\.ai-send-btn \{[^}]*background:\s*var\(--ai-send-bg\)/s);
});
