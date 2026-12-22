// Regression: the standalone Settings entry must style the *same* preference list as the main shell.
// Use real entry stylesheet order, production markup/renderer, and synthetic settings; no Wails or real data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import {inBrowser} from '../_helpers/ui-browser.ts';

const root = new URL('../../', import.meta.url);
const markup = readFileSync(new URL('index.html', root), 'utf8');
const pane = markup.match(/<div class="settings-pane hidden" data-pane="preferences">([\s\S]*?)<div class="settings-pane hidden" data-pane=/)?.[1];
assert.ok(pane?.includes('id="ai-opt-prefs"'), 'use the production preferences markup');
const fixture = '<div class="settings-content" style="position:relative;display:block;width:100%;padding:0"><div class="settings-pane" data-pane="preferences">' + pane + '</div>';

for (const entry of ['src/shell/windows/entries/settings-window.ts', 'src/main.ts']) {
    test('preferences layout: ' + entry, t => {
        const entryPath = fileURLToPath(new URL(entry, root));
        const imports = [...readFileSync(entryPath, 'utf8').matchAll(/^\s*import\s+['"]([^'"]+\.css)['"]/gm)]
            .map(m => '@import ' + JSON.stringify(m[1]) + ';').join('\n');
        const css = buildSync({stdin: {contents: imports, loader: 'css', resolveDir: dirname(entryPath)},
            bundle: true, write: false, logLevel: 'silent', external: ['*.woff2', '*.woff', '*.ttf', '*.png', '*.svg']}).outputFiles[0].text;
        inBrowser(t, ['./src/core/ai-settings/preference-pane.ts'], async (api, check) => {
            const find = (s: string) => document.querySelector(s) as HTMLElement;
            const rect = (el: Element) => el.getBoundingClientRect();
            const view = find('.ai-pref-view');
            const table = find('.ai-pref-table');
            const filter = find('#ai-opt-pref-filter') as HTMLInputElement;
            const config = {preferences: Array.from({length: 32}, (_, i) => ({
                id: String(i), text: i === 1 ? '例'.repeat(500) : i === 2 ? 'X'.repeat(500) : '合成偏好 ' + i, source: i % 2 ? 'ai' : 'user',
            }))};
            let selected = '';
            const pref = api.createAIPreferenceSettings({opt: {prefs: find('#ai-opt-prefs'),
                prefFilter: filter, prefCount: find('#ai-opt-pref-count'), prefAdd: find('#ai-opt-pref-add')},
                getConfig: () => config, flash() {}, saveAIConfig() {}, showNameDialog: (v: {value: string}) => { selected = v.value; },
            }, {});
            pref.renderPreferenceSettings();
            for (const w of [1219, 960, 390, 320]) {
                // Width here is the actual preferences area (after the settings window's resizable sidebar).
                view.style.width = w + 'px';
                const row = find('.ai-pref-row');
                const header = find('.ai-pref-thead');
                const actions = find('.ai-pref-actions');
                check(getComputedStyle(row).display === 'grid', 'data row uses four aligned columns at ' + w);
                check(getComputedStyle(header).gridTemplateColumns === getComputedStyle(row).gridTemplateColumns, 'header and scrolled rows share tracks');
                check(table.scrollHeight > table.clientHeight && table.scrollWidth <= table.clientWidth + 1, 'list scrolls vertically only');
                check(view.scrollWidth <= view.clientWidth + 1, 'no horizontal overflow, including unbroken text');
                const [filterBox, countBox, addBox] = [filter, find('#ai-opt-pref-count'), find('#ai-opt-pref-add')].map(rect);
                const separate = (a: DOMRect,b: DOMRect) => a.right <= b.left + 1 || a.bottom <= b.top + 1 || b.right <= a.left + 1 || b.bottom <= a.top + 1;
                check(separate(filterBox, countBox) && separate(countBox, addBox) && separate(filterBox, addBox), 'toolbar controls do not collide');
                check(actions.children.length === 2 && rect(actions.children[0]).width >= 24, 'row actions are usable');
                check(rect(find('.ai-pref-text')).right <= rect(find('.ai-pref-src')).left + 1 &&
                    rect(find('.ai-pref-src')).right <= rect(actions).left + 1, 'source and buttons do not cover text');
                check(rect(actions.children[0]).right <= rect(actions.children[1]).left + 1, 'edit and delete are separate targets');
                const top = rect(header).top;
                table.scrollTop = 200;
                check(Math.abs(rect(header).top - top) <= 1, 'column labels remain visible while scrolling');
                table.scrollTop = 0;
            }
            const edit = find('.ai-pref-btn');
            edit.focus();
            check(document.activeElement === edit, 'edit is keyboard-focusable');
            edit.click();
            check(selected === '合成偏好 0', 'edit activates the correct row');
            filter.value = '不存在';
            pref.renderPreferenceSettings();
            check(!!document.querySelector('.ai-pref-empty') && !document.querySelector('.ai-pref-row'), 'no-match state remains visible');
        }, css, fixture, {strict: true});
    });
}
