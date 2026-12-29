// 权限菜单（完全权限弹层）里的「隐私保护」二级菜单项纯构建器。
// 直接复用 core/ui/contextmenu.ts 的原生 item / submenu / heading / sep / description / selected 契约，
// 不自绘弹层、不用裸 select，样式与「计划模式 / 桌面控制 / 权限档」完全一致。

import {
    normalizeAccountPrivacy, normalizeSessionPrivacyMode, normalizePrivacyLevel,
    resolvePrivacyDecision,
    type PrivacyLevel,
} from '../../core/ai-settings/privacy-policy.ts';

export type PrivacyMenuPatch = {
    privacyMode?: 'inherit' | 'on' | 'off';
    privacyLevel?: PrivacyLevel;
};

export type PrivacyMenuItemOptions = {
    session: any;
    accountPrivacy?: unknown;
    onApply: (patch: PrivacyMenuPatch) => void;
    onOpenRules: () => void;
};

/** 构建插在「桌面控制」正下方的隐私保护菜单项（点击父行只展开子菜单，不直接切换开关）。 */
export function buildPrivacyMenuItem(opts: PrivacyMenuItemOptions): Record<string, any> {
    const session = opts.session || {};
    const account = normalizeAccountPrivacy(opts.accountPrivacy);
    const mode = normalizeSessionPrivacyMode(session.privacyMode);
    const policy = resolvePrivacyDecision({
        sessionMode: mode,
        sessionLevel: session.privacyLevel,
        accountPrivacy: account,
    });
    const levelLabel = policy.level.toUpperCase();
    const shortState = policy.active
        ? (policy.accountForced ? `开 ${levelLabel}（账号）` : `开 ${levelLabel}`)
        : '关';
    const parentDesc = policy.active
        ? '发给模型的内容脱敏，本地保留原文'
        : '开启后，发给模型的内容脱敏，本地保留原文';

    return {
        label: `隐私保护 · ${shortState}`,
        description: parentDesc,
        icon: 'shield',
        selected: policy.active,
        submenu: [
            {heading: '本会话（保护不低于账号设置）'},
            {
                label: `跟随账号（当前：${account.enabled ? '开 · ' + account.level.toUpperCase() : '关'}）`,
                selected: mode === 'inherit',
                action: () => opts.onApply({privacyMode: 'inherit'}),
            },
            {
                label: '开启保护',
                selected: mode === 'on',
                action: () => opts.onApply({privacyMode: 'on'}),
            },
            {
                label: '关闭额外保护',
                selected: mode === 'off',
                action: () => opts.onApply({privacyMode: 'off'}),
            },
            {sep: true},
            {heading: '保护等级（选择即开启）'},
            {
                label: 'L1 仅本次输入',
                description: '不含历史和工具结果',
                selected: policy.active && policy.level === 'l1',
                action: () => opts.onApply({privacyMode: 'on', privacyLevel: 'l1'}),
            },
            {
                label: 'L2 全面脱敏（推荐）',
                description: '含历史、工具调用和辅助模型请求',
                selected: policy.active && policy.level === 'l2',
                action: () => opts.onApply({privacyMode: 'on', privacyLevel: 'l2'}),
            },
            {
                label: 'L3 严格保护',
                description: '在 L2 基础上拦截敏感文件，默认省略图片和视频',
                selected: policy.active && policy.level === 'l3',
                action: () => opts.onApply({privacyMode: 'on', privacyLevel: 'l3'}),
            },
            {sep: true},
            {label: '识别规则与本地试算…', action: () => opts.onOpenRules()},
        ],
    };
}
