// window-component-style.test.ts —— 独立窗口的公共组件样式依赖守卫。
//
// 背景（2026-12-21 独立窗口样式回归修复）：窗口拆分后，公共组件的底子
// （.dlg-btn / .dlg-input / .dialog / .set-select* …）仍住在主窗口的业务 CSS
// （app.css / settings.css / overlay.css）里，而独立窗口只引自己的
// styles/windows/*.css —— 于是便签、终端等窗口里的 createButton / createInput /
// createModal 造出的控件落回浏览器原生外观，与主窗口不一致。
//
// 本文件把那条约定变成可机检的规则（口径与 scripts/window-style-guard.mjs 一致，
// 构建期守卫 scripts/window-entries.mjs 也用同一份）：
//   ① 组件底子单一来源：同一个类不得在组件目录与业务 CSS 里各有一份重叠属性的定义；
//   ② 窗口依赖：窗口用到的公共组件族必须真的加载；
//   ③ 清单与代码互锁：声明的族要有「文件 + 工厂调用」的证据，多声明也会红；
//   ④ 粒度：独立窗口不得拖进主窗口的大型业务样式（设置候选窗有显式豁免）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    BIG_BUSINESS_STYLES, BIG_STYLE_EXEMPTIONS, COMPONENT_FILES, FRONTEND_ROOT, SRC,
    WINDOW_STYLE_EXEMPTIONS, WINDOW_STYLE_REQUIREMENTS, checkWindowComponentStyles, checkWindowStyleRequirements,
    componentClassMap, duplicateComponentDefinitions,
} from '../../scripts/window-style-guard.mjs';

const here = dirname(fileURLToPath(import.meta.url));

test('组件底子单一来源：同一个类不得在组件目录与业务 CSS 里各有一份定义', () => {
    const duplicates = duplicateComponentDefinitions();
    assert.deepEqual(duplicates.map((d) => `${d.file} 的 .${d.cls} 与 ${d.component} 重复设置了 ${d.props.join('/')}`), [],
        '公共组件的底子出现了第二份真源——改一处只改到「输的那份」，静默不生效。\n'
        + '修法：把规则收回 styles/components/ 下对应族，或确认它只是不重叠的增量覆盖。');
});

test('组件族文件齐全，且各自的核心类确实有定义', () => {
    const map = componentClassMap();
    const expected: Record<string, string[]> = {
        'styles/components/buttons.css': ['dlg-btn', 'dlg-icon-btn', 'seg-ctl'],
        'styles/components/inputs.css': ['dlg-input', 'set-switch', 'fc-number'],
        'styles/components/select.css': ['set-select', 'set-select-btn', 'ss-opt'],
        'styles/components/dialogs.css': ['dialog', 'modal-mask'],
        'styles/components/overlays.css': ['ctx-menu', 'menu-item', 'app-tip'],
        'styles/components/feedback.css': ['app-progress', 'empty-state', 'mi-badge'],
    };
    for (const [rel, classes] of Object.entries(expected)) {
        assert.ok(map.has(rel), `组件族文件缺失：${rel}`);
        for (const cls of classes) {
            assert.ok(map.get(rel)!.has(cls), `${rel} 里没有 .${cls} 的基础定义`);
        }
    }
    assert.deepEqual([...map.keys()].sort(), [...COMPONENT_FILES].sort(),
        '组件族清单与实际文件不一致：新增或删除族要同时改 scripts/window-style-guard.mjs');
});

test('每个独立窗口都加载了它用到的公共组件族', () => {
    const failures: string[] = [];
    for (const requirement of WINDOW_STYLE_REQUIREMENTS) {
        const result = checkWindowStyleRequirements(requirement);
        if (result.missing.length) {
            failures.push(`${requirement.html} 缺：${result.missing.join(', ')}`);
        }
    }
    assert.deepEqual(failures, [],
        '独立窗口用了公共组件却没加载它的底子——控件会退回浏览器原生外观。');
});

test('组件族清单与代码互锁：每个声明都有「文件 + 工厂调用」的证据', () => {
    const failures: string[] = [];
    for (const requirement of WINDOW_STYLE_REQUIREMENTS) {
        const result = checkWindowStyleRequirements(requirement);
        for (const item of result.evidenceMissing) failures.push(`${requirement.html}：${item}`);
    }
    assert.deepEqual(failures, [],
        '声明的组件族没有代码依据（清单过期或证据写错）：');
});

test('粒度：独立窗口不多带组件族，也不拖主窗口的大型业务样式', () => {
    const failures: string[] = [];
    for (const requirement of WINDOW_STYLE_REQUIREMENTS) {
        const result = checkWindowStyleRequirements(requirement);
        if (result.extra.length) {
            failures.push(`${requirement.html} 多带了组件族：${result.extra.join(', ')}`);
        }
        if (result.bigStyles.length) {
            failures.push(`${requirement.html} 拖进了主窗口业务样式：${result.bigStyles.join(', ')}`);
        }
    }
    assert.deepEqual(failures, [],
        '独立窗口的样式面被撑大了——窗口拆分的意义就是按需加载。');
});

test('声明为「不用公共组件」的窗口，其模块图里不得出现组件工厂调用', () => {
    const exempt = new Set(WINDOW_STYLE_EXEMPTIONS.map((e) => e.html));
    for (const requirement of WINDOW_STYLE_REQUIREMENTS) {
        if (requirement.families.length) continue;
        if (exempt.has(requirement.html)) continue; // 有意保留自有视觉层的窗口
        const result = checkWindowComponentStyles(join(SRC, requirement.entry));
        assert.deepEqual(result.used, [],
            requirement.html + ' 声明不用公共组件，但代码里调用了 ' + result.used.join(', ')
            + '——要么补上组件族，要么确认这些调用确实走不到。');
    }
});

test('窗口级豁免写明理由，且只放行已登记的窗口', () => {
    for (const exemption of WINDOW_STYLE_EXEMPTIONS) {
        assert.ok(exemption.reason && exemption.reason.length > 16, '豁免必须写明理由');
        assert.ok(WINDOW_STYLE_REQUIREMENTS.some((r) => r.html === exemption.html),
            `豁免指向了不存在的窗口：${exemption.html}`);
    }
});

test('豁免清单本身可 review：每条都写明理由，且只放行已登记的窗口', () => {
    for (const exemption of BIG_STYLE_EXEMPTIONS) {
        assert.ok(exemption.reason && exemption.reason.length > 8, '豁免必须写明理由');
        assert.ok(WINDOW_STYLE_REQUIREMENTS.some((r) => r.html === exemption.html),
            `豁免指向了不存在的窗口：${exemption.html}`);
        for (const style of exemption.styles) {
            assert.ok(BIG_BUSINESS_STYLES.includes(style), `豁免里不是大型业务样式：${style}`);
        }
    }
});

test('主窗口与独立窗口共用同一份组件样式文件', () => {
    const main = readFileSync(join(SRC, 'main.ts'), 'utf8');
    for (const rel of COMPONENT_FILES) {
        const name = rel.split('/').pop()!;
        assert.ok(main.includes(name), `主窗口没有引入组件族 ${rel}`);
    }
    // 组件族文件只此一份：业务 CSS 里不允许再出现同名文件
    for (const requirement of WINDOW_STYLE_REQUIREMENTS) {
        const result = checkWindowStyleRequirements(requirement);
        for (const file of result.closure) {
            if (!file.startsWith('styles/components/')) continue;
            assert.ok(COMPONENT_FILES.includes(file), `${requirement.html} 引了未登记的组件族文件：${file}`);
        }
    }
});

test('窗口清单与实际 HTML 入口一一对应（漏登记即红）', () => {
    const htmls = WINDOW_STYLE_REQUIREMENTS.map((r) => r.html).sort();
    const declared = new Set(htmls);
    // vite.config.js 登记的多页入口（不含主窗与未接入 Go 的候选窗）
    const config = readFileSync(join(FRONTEND_ROOT, 'vite.config.js'), 'utf8');
    const built = [...config.matchAll(/new URL\('\.\/([a-z-]+\.html)'/g)].map((m) => m[1]);
    for (const file of built) {
        if (file === 'index.html' || file === 'settings.html') continue;
        assert.ok(declared.has(file), `多页入口 ${file} 没登记组件样式需求`);
    }
});
