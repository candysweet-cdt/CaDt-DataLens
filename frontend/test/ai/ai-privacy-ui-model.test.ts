import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluatePrivacyBannerView} from '../../src/ai/chat/ai-privacy-banner.ts';
import {buildPrivacyNoteViewModel} from '../../src/ai/chat/ai-privacy-note.ts';

const ACCOUNT_ON = {enabled: true, level: 'l2' as const};

test('提醒条视图模型：检出敏感信息时显示计数与预览提示，关闭 Switch 变警告态', () => {
    const on = evaluatePrivacyBannerView({
        text: '手机号 13838385438 和 key sk-ABCDEFGHIJKLMNOPQRSTUV123456', session: {id: 's1'},
        accountPrivacy: ACCOUNT_ON, switchChecked: true,
    });
    assert.equal(on.visible, true);
    assert.equal(on.warn, false);
    assert.equal(on.count, 2);
    assert.ok(on.text.includes('检测到 2 处敏感信息'));
    assert.equal(on.statusText, '本次脱敏');
    assert.ok(on.previewTip.includes('138****5438'));
    assert.ok(!on.previewTip.includes('sk-ABCDEFGHIJKLMNOPQRSTUV123456')); // tooltip 不打印完整密钥

    const off = evaluatePrivacyBannerView({
        text: '手机号 13838385438', session: {id: 's1'},
        accountPrivacy: ACCOUNT_ON, switchChecked: false,
    });
    assert.equal(off.warn, true);
    assert.equal(off.statusText, '原文发送');
    assert.ok(off.text.includes('本次将原文发送'));
});

test('提醒条视图模型：删光敏感词自动复位 Switch 并隐藏；未激活零显示；L1 明示输入脱敏', () => {
    const deleted = evaluatePrivacyBannerView({
        text: '普通问题', session: {id: 's1'}, accountPrivacy: ACCOUNT_ON, switchChecked: false,
    });
    assert.equal(deleted.visible, false);
    assert.equal(deleted.resetSwitchToOn, true);

    const inactive = evaluatePrivacyBannerView({
        text: '13838385438', session: {id: 's1', privacyMode: 'inherit'},
        accountPrivacy: {enabled: false, level: 'l2'}, switchChecked: true,
    });
    assert.equal(inactive.visible, false);

    const l1 = evaluatePrivacyBannerView({
        text: '13838385438', session: {id: 's1', privacyMode: 'on', privacyLevel: 'l1'},
        accountPrivacy: {enabled: false, level: 'l2'}, switchChecked: true,
    });
    assert.equal(l1.statusText, '本次输入脱敏');
});

test('提醒条运行中被动状态：输入无敏感词但工具/历史已脱敏 N 处时 Switch 禁用并收起语义清晰', () => {
    const vm = evaluatePrivacyBannerView({
        text: '', session: {id: 's1'}, accountPrivacy: ACCOUNT_ON, switchChecked: true,
        roundProgress: {count: 4, byKind: {phone: 4}, running: true},
    });
    assert.equal(vm.visible, true);
    assert.equal(vm.passive, true);
    assert.equal(vm.switchDisabled, true);
    assert.ok(vm.text.includes('本回合工具/历史出站已脱敏 4 处'));

    const idle = evaluatePrivacyBannerView({
        text: '', session: {id: 's1'}, accountPrivacy: ACCOUNT_ON, switchChecked: true,
        roundProgress: {count: 4, byKind: {phone: 4}, running: false},
    });
    assert.equal(idle.visible, false); // 回合结束后自动收起
});

test('提醒条媒体提示与账号强制保护提示', () => {
    const media = evaluatePrivacyBannerView({
        text: '13838385438', hasMedia: true, session: {id: 's1'}, accountPrivacy: ACCOUNT_ON, switchChecked: true,
    });
    assert.ok(media.text.includes('图片/视频未做文字识别'));

    const forced = evaluatePrivacyBannerView({
        text: '13838385438', session: {id: 's1', privacyMode: 'off'}, accountPrivacy: ACCOUNT_ON, switchChecked: true,
    });
    assert.ok(forced.tip.includes('账号底线'));
});

test('气泡脱敏提示视图模型：masked / raw / rotated / 仅省略媒体 / 正常文本', () => {
    assert.equal(buildPrivacyNoteViewModel({
        mode: 'masked', by: 'session', level: 'l2', count: 1, byKind: {phone: 1}, pairs: [],
    })!.text, '本条已脱敏发送 · 手机号 ×1');
    assert.equal(buildPrivacyNoteViewModel({
        mode: 'raw', by: 'session', level: 'l2', count: 0, byKind: {}, pairs: [],
    })!.warn, true);
    assert.ok(buildPrivacyNoteViewModel({
        mode: 'masked', by: 'account', level: 'l2', count: 1, byKind: {phone: 1}, pairs: [], rotated: true,
    })!.text.includes('切换账号后已改为脱敏发送'));
    assert.ok(buildPrivacyNoteViewModel({
        mode: 'masked', by: 'session', level: 'l3', count: 0, byKind: {}, pairs: [], omittedMedia: 2,
    })!.text.includes('已省略图片/视频'));
});
