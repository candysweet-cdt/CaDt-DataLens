import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {scanUi, regressions} from '../_helpers/ui-scan.ts';
import {baseRef, enforceUi} from '../../scripts/check-ui.ts';
import * as api from '../../src/core/ui/public.ts';
import * as form from '../../src/core/ui/form-controls.ts';

const file = 'src/demo/view.ts';
const scan = (text: string) => scanUi(file, text);
test('公共入口只显式导出，选择器来自业务控件，叶子禁止回引', () => {
    assert.equal(api.createSelect, form.createSelect);
    assert.equal(api.IconButton, api.createIconButton);
    assert.equal(api.Button, api.createButton);
    const entry = 'src/core/ui/public.ts';
    assert.deepEqual(scanUi(entry, readFileSync(new URL('../../' + entry, import.meta.url), 'utf8')), []);
    assert.equal(scanUi(entry, "export * from './container.ts';")[0].rule, 'public-boundary');
    assert.equal(scanUi(entry, "export {createContextMenu} from './contextmenu.ts';")[0].rule, 'public-boundary');
    assert.equal(scanUi('src/core/ui/leaf.ts', "import {Button} from './public.ts';")[0].rule, 'public-cycle');
    assert.equal(scanUi('src/core/ui/leaf.ts', "import {kvGet} from '../kv-store.ts';")[0].rule, 'public-boundary');
    assert.deepEqual(scanUi('src/core/ui/leaf.ts', "document.createElement('button')"), []);
});
test('控件 AST：裸建、工厂别名、转发、伪按钮、弹窗、深层导入均拒绝', () => {
    const samples = [
        "const b = document.createElement('button')",
        "document.createElement(ok ? 'button' : 'span')", "const tag='input'; x.innerHTML=`<${tag}/>`",
        "const make = document.createElement.bind(document); make('input')",
        "const {createElement: make} = document; make('select')",
        "import {el as make} from '../core/dom.ts'; const build = make; build('textarea')",
        "const kind = 'button'; function wrap(tag) {return document.createElement(tag)}; wrap(kind)",
        "n.setAttribute('role','button')", "n.role = 'button'", "window.confirm('ok')",
        "card.tabIndex = 0; card.addEventListener('click', act)", "box.classList.add('modal-mask')",
        "box.innerHTML = '<' + 'input' + '>'",
        "el('div','modal-mask')", "n.showModal()", "el('dialog')",
        "import {createInput} from '../core/ui/form-controls.ts'",
        "export {iconButton} from '../core/ui-kit.ts'", "import('../core/ui/modal-shell.ts')",
        "box.innerHTML = '<button title=\"x>y\">add</button>'",
        "box.insertAdjacentHTML('beforeend', `<input id=\"${id}\"><div role=button>pick</div>`)",
    ];
    for (const input of samples) assert.ok(scan(input).length, input);
    assert.deepEqual(scan("/* el('button') */ import {createButton} from '../core/ui/public.ts'; el('section'); createButton({label:'ok'});"), []);
    assert.deepEqual(scan("const shell = openModal(opts, args); shell.el.card.setAttribute('role', 'dialog');"), []);
    assert.deepEqual(scanUi('index.html', '<!-- <button> --><main><label>OK</label><script>"<input>"</script></main>'), []);
    assert.equal(scanUi('index.html', '<input checked><div role=button></div><dialog></dialog>').length, 3);
});
test('无总量抵扣：同节点格式变化保留；换路径、换符号、换节点或复制都拒绝', () => {
    const old = "function a(){ const one = el('button','old') }";
    const debt = scan(old);
    assert.equal(debt.length, 1);
    assert.deepEqual(regressions(debt, scan('function a() { /* comment */ const one=el( "button", "old" ); }')), []);
    for (const src of [old.replace('old', 'new'), old.replace('a()', 'b()'), old.replace('one','two')])
        assert.equal(regressions(debt, scan(src)).length, 1);
    const raw = "const b = document.createElement('button'); b.textContent = 'A';";
    assert.equal(regressions(scan(raw), scan(raw.replace("'A'", "'B'"))).length, 1);
    assert.equal(regressions(debt, scanUi('src/demo/b.ts', old)).length, 1);
    assert.equal(regressions(debt, scan(old + old)).length, 1);
    assert.deepEqual(regressions(debt, []), []);
    const permit = {...debt[0], count: 1, reason: 'fixture: native file bridge'};
    assert.deepEqual(regressions([], debt, [permit]), []);
    assert.equal(regressions([], scan(old + old), [permit]).length, 1);
    assert.equal(regressions([], scan(old.replace('a()', 'b()')), [permit]).length, 1);
    assert.throws(() => regressions([], debt, [{...permit, owner: '*'}]));
});
test('CI 不得以 HEAD 或本提交快照冒充目标基线', () => {
    assert.throws(() => baseRef({CI: '1'}), /UI_BASE_REF/);
    assert.equal(baseRef({CI: '1', GITHUB_BASE_REF: 'master'}), 'origin/master');
    assert.equal(baseRef({CI: '1', UI_BASE_REF: '123abc'}), '123abc');
});
test('真实项目：与 Git 基点逐项比较', () => enforceUi());
