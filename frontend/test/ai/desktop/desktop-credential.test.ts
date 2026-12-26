// desktop-credential.test.ts：安全提供凭据——校验、通知文案与对话框流程（P24）。
// 钉住的是「明文只走 keepSecret 一条路」：通知、提示、清单里都只有引用与用途。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createDesktopCredential,
    credentialLabel,
    credentialNoticeText,
    credentialProblem,
} from '../../../src/ai/desktop/desktop-credential.ts';

// 轻量 DOM 桩：createInput 只用到 createElement 与节点属性 / 事件。
function fakeInput(tag) {
    const listeners: Record<string, Array<(event: any) => void>> = {};
    return {
        tag, value: '', type: '', className: '', placeholder: '', dataset: {}, attrs: {},
        setAttribute(key, value) { this.attrs[key] = String(value); },
        getAttribute(key) { return this.attrs[key]; },
        removeAttribute(key) { delete this.attrs[key]; },
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        key(key) { for (const fn of listeners.keydown || []) fn({key, preventDefault() {}}); },
        focus() { this.focused = true; },
        closest() { return null; },
    };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function harness() {
    const inputs = [];
    const calls = {set: [], notices: [], flashes: [], opened: null, closed: 0};
    (globalThis as any).document = {createElement: (tag) => { const node = fakeInput(tag); inputs.push(node); return node; }};
    const node = (tag, className = '', text = '') => {
        const element = {tag, className, text: String(text), children: [],
            append(...more) { this.children.push(...more); }, replaceChildren(...more) { this.children = more; }};
        return element;
    };
    const credential = createDesktopCredential({
        dialog: {
            node,
            button: (label, className, onClick) => ({label, className, onClick}),
            open: (title, rows, buttons) => { calls.opened = {title, rows, buttons}; },
            close: () => { calls.closed++; },
        } as any,
        keepSecret: async (owner, action, ref, label, value) => {
            calls.set.push({owner, action, ref, label, value});
            if (value === 'boom') throw new Error('请先进入桌面控制模式，再提供凭据');
            return action === 'clear' ? [] : ['cred_1(' + label + ')'];
        },
        flash: (text, isError) => calls.flashes.push([text, isError]),
    });
    return {credential, calls, inputs};
}

const buttonNamed = (calls, label) => calls.opened.buttons.find((button) => button.label === label);

test('用途与密码的校验：用途截到 40 字；密码不 trim，过长与空值拒绝', () => {
    assert.equal(credentialLabel('  登录密码  '), '登录密码');
    assert.equal(credentialLabel('长'.repeat(60)).length, 40);
    assert.equal(credentialProblem('   '), '密码不能为空', '全是空白按没填处理');
    assert.match(credentialProblem('密'.repeat(400)), /过长/);
    assert.equal(credentialProblem(' p@ss '), '', '首尾空格可能就是密码的一部分，原样保留');
});

test('通知文案只含引用与用途：保管与撤回两种，不带值也不让模型索要明文', () => {
    const stored = credentialNoticeText(['cred_1(登录密码)'], false);
    assert.match(stored, /用户已安全提供：cred_1\(登录密码\)/);
    assert.match(stored, /Type\(secret=引用\)/);
    assert.match(stored, /不要向用户索要明文/);
    const revoked = credentialNoticeText(['cred_2(支付密码)'], true);
    assert.match(revoked, /撤回/);
    assert.match(revoked, /仍可用：cred_2\(支付密码\)/);
    assert.match(credentialNoticeText([], true), /撤回了之前提供的凭据。需要时/);
});

test('对话框：密码框是 password 类型；保管时明文只交给 keepSecret，随后输入框清空', async () => {
    const {credential, calls, inputs} = harness();
    credential.open('go:1', (text) => calls.notices.push(text));
    const [label, secret] = inputs;
    assert.equal(calls.opened.title, '安全提供凭据');
    assert.equal(secret.type, 'password', '密码不能以明文显示');
    assert.equal(secret.autocomplete, 'off');
    assert.equal(secret.dataset.tabFillBound, undefined, '密码框不启用「空值 Tab 填 placeholder」');
    assert.equal(label.dataset.tabFillBound, undefined, '用途提示「例如：登录密码」也不能被 Tab 填成值');
    assert.equal(calls.opened.buttons.map((button) => button.label).join(','), '取消,保管', '还没保管过时不显示撤回');
    label.value = '  登录密码  ';
    secret.value = 'p@ss';
    buttonNamed(calls, '保管').onClick();
    await flush();
    assert.deepEqual(calls.set, [{owner: 'go:1', action: 'set', ref: '', label: '登录密码', value: 'p@ss'}]);
    assert.equal(calls.notices.length, 1);
    assert.doesNotMatch(calls.notices[0], /p@ss/, '通知里不能出现明文');
    assert.equal(label.value, '');
    assert.equal(secret.value, '', '提交后输入框即清空');
    assert.equal(calls.closed, 1);
    assert.deepEqual(credential.refsOf('go:1'), ['cred_1(登录密码)']);
    assert.deepEqual(calls.flashes, [['已保管 cred_1(登录密码)（退出控制模式后清除）', undefined]]);
});

test('空密码不提交；宿主拒绝时对话框留在原地，只把原因告诉用户', async () => {
    const {credential, calls, inputs} = harness();
    credential.open('go:1', (text) => calls.notices.push(text));
    inputs[1].value = '   ';
    buttonNamed(calls, '保管').onClick();
    await flush();
    assert.deepEqual(calls.set, [], '只有空白的密码不发往宿主');
    assert.match(calls.flashes[0][0], /密码不能为空/);
    inputs[1].value = 'boom';
    buttonNamed(calls, '保管').onClick();
    await flush();
    assert.equal(calls.set.length, 1);
    assert.equal(calls.closed, 0, '失败不关对话框');
    assert.match(calls.flashes[1][0], /没有交给桌面执行器：请先进入桌面控制模式/);
    assert.deepEqual(calls.notices, [], '没保管成功就不通知模型');
    assert.deepEqual(credential.refsOf('go:1'), []);
});

test('回车即提交；已保管过时列出清单并给出撤回；撤回后清单清空', async () => {
    const {credential, calls, inputs} = harness();
    credential.open('go:1', (text) => calls.notices.push(text));
    inputs[0].value = '登录密码';
    inputs[1].value = 'p@ss';
    inputs[1].key('Enter');
    await flush();
    assert.equal(calls.set.length, 1, '回车等同点「保管」');
    credential.open('go:1', (text) => calls.notices.push(text));
    const rows = calls.opened.rows.map((row) => row.text).join('\n');
    assert.match(rows, /已保管：cred_1\(登录密码\)/);
    const revoke = buttonNamed(calls, '撤回全部');
    assert.ok(revoke, '已保管过才显示撤回');
    revoke.onClick();
    await flush();
    assert.deepEqual(calls.set[1], {owner: 'go:1', action: 'clear', ref: '', label: '', value: ''});
    assert.match(calls.notices[1], /撤回/);
    assert.deepEqual(credential.refsOf('go:1'), []);
    credential.open('go:1');
    assert.equal(buttonNamed(calls, '撤回全部'), undefined);
    // forget：控制模式结束后宿主已清除凭据，这里同步忘掉
    credential.open('go:2');
    inputs.at(-1).value = 'p@ss';
    buttonNamed(calls, '保管').onClick();
    await flush();
    assert.deepEqual(credential.refsOf('go:2'), ['cred_1()'], '没填用途时只有引用');
    credential.forget('go:2');
    assert.deepEqual(credential.refsOf('go:2'), []);
});
