// 新会话的数据形状（B40）。
//
// `createSessionData` 原先在 ai-panel.js 闭包里，但它只读配置与工作区事实、不写任何宿主状态，
// 却因为「在哪定义」而只能靠源码切片断言：会话沙盒是否只读、无工作区是否留空、多工作区下
// 是否刻意不猜根、桌面控制默认值是否被只读会话挡掉——这些规则一条都跑不起来。
//
// 两类会话（普通 / 无工作区）的差异只在这一处收口；模型继承也在这里，因为「新会话
// 用哪个账号哪个条目」与「空会话被复用时重新 pin」必须同一口径。

import {AI_SCOPES, aiTextOf, aiNowId} from '../core/ai-constants.ts';
import {modelEntryOf, newOpencodeSessionId} from '../core/ai-config-model.ts';
import {effectiveModelsOf} from '../config/ai-account-groups.ts';
import {normalizeDefaultScope} from '../security/ai-permissions.ts';
import {normalizeSessionGroup, normalizeSessionTags} from './ai-session-store.ts';
import {normalizeChatVisualMode} from './ai-session-visual-mode.ts';
import {normalizeSessionPrivacyMode} from '../../core/ai-settings/privacy-policy.ts';

export type AISessionNewDataDeps = {
    /** 当前配置（活引用，读，不写）。 */
    config: () => any;
    /** 当前会话实际在用的模型 ref；取不到时抛错或返回 null 都行，模块负责回落。 */
    sessionModelRef: () => any;
    /**
     * 当前活动会话 id 是否真的命中列表里的某条会话。缺省按 true（旧宿主 / 测试）。
     * 传 false 表示 activeSessionId 指向的会话已不存在（删除当前会话后的兜底新建就是
     * 这种时刻）：此时 sessionModelRef() 读到的只是 currentSession() 的「列表第一条」
     * 兜底（列表顺序 = os.ReadDir 字母序，可能是几个月前的旧会话），绝不能当继承源。
     */
    activeSessionBound?: () => boolean;
    /** 本窗口工作区路径（单工作区下的默认根）。 */
    workspace: () => string;
    /** 多工作区模式（此时**不猜根**）。 */
    multiWorkspace: () => boolean;
    /** 已安装的桌面控制 server 数（决定新会话的桌面默认值）。 */
    desktopInstalled: () => number;
    /** 新聊天会话的默认配图档位（设置 → AI → 聊天显示）。可缺省：缺省按「较多」。 */
    visualModeDefault?: () => unknown;
};

export type AISessionNewData = {
    inheritModelRef: () => {profileId: string; modelId: string; groupId: string};
    inheritModelTarget: () => {profile: any; entry: any};
    build: (title: string, sessionOpts?: any) => any;
};

export function createAISessionNewData(deps: AISessionNewDataDeps): AISessionNewData {
    // 新会话要继承的模型：优先「当前这个会话实际在用的」账号+条目，没有才回落窗口默认。只看 config.active*
    // （上次显式切换的结果）会与实际脱节——切到一个 pin 着别的模型的旧会话、或点开设置页里另一个账号的模型
    // 编辑器（openModelEditor 会把窗口默认改成该账号），config.active* 都能停在首条目上，于是新会话莫名回到第一个模型。
    function inheritModelRef(): {profileId: string; modelId: string; groupId: string} {
        const config = deps.config();
        // 活动会话已不在列表里（删除当前会话后的兜底新建）：currentSession() 会退化成
        // 「列表第一条」这条与用户无关的旧会话，它的模型不能当继承源——直接用窗口默认。
        const bound = typeof deps.activeSessionBound === 'function' ? deps.activeSessionBound() : true;
        let ref = null;
        if (bound) {
            try {
                ref = deps.sessionModelRef();
            } catch (e) {
                // 取不到当前会话的模型时，沿用窗口默认值。
                ref = null;
            }
        }
        return {
            profileId: aiTextOf(ref && ref.profile && ref.profile.id) || aiTextOf(config.activeProfileId),
            modelId: aiTextOf(ref && ref.entry && ref.entry.id) || aiTextOf(config.activeModelId),
            // 当前会话跟随的组（外部选中 = 组）；不跟随 / 散账号为空串
            groupId: aiTextOf(ref && ref.groupId),
        };
    }

    // 新会话要继承的模型对象（账号 + 条目）：复用空会话时要按它重新 pin。
    // 条目来自生效清单（组内看分组清单，散账号看自己的），与会话解析同一口径。
    function inheritModelTarget(): {profile: any; entry: any} {
        const config = deps.config();
        const ids = inheritModelRef();
        const profile = config.profiles.find((item: any) => item.id === ids.profileId) || null;
        return {profile, entry: profile ? modelEntryOf({models: effectiveModelsOf(config, profile)}, ids.modelId) : null};
    }

    function build(title: string, sessionOpts?: any): any {
        const config = deps.config();
        // 继承而不是留空等回落——留空会让 sessionModelRef 走「无 pin」分支，chip 直接吃到 models[0]。
        // 分支会话随后会被 forkSettings 覆盖成母会话的选择，不受此处影响。
        const inherited = inheritModelRef();
        // 无工作区会话（会话沙盒）：不绑工作区、默认只读，持久保留，标题正常生成。
        // opts 只在这里用，其余入口不传即普通会话。
        // 聊天会话（mode=chat）属于会话沙盒的一种：默认不绑工作区，但权限档取设置默认（不固定只读）。
        const chat = !!(sessionOpts && sessionOpts.mode === 'chat');
        const noWorkspace = chat || !!(sessionOpts && sessionOpts.noWorkspace === true);
        // app_control ai_new_session 的可选覆盖：scope/model/group 都由调用方（bridge）校验过，
        // 这里只落值。model 是 {account, entry}（与 subAgentModelPick 同款），没传走继承值。
        const modelTarget = sessionOpts && sessionOpts.model;
        const scopeOverride = sessionOpts && sessionOpts.scope;
        const groupOverride = sessionOpts && sessionOpts.group;
        return {
            id: aiNowId('session-'),
            title: title || '新会话',
            // 还没落过盘：打开面板时的 meta 对账据此区分「磁盘上没有」是新建还是别处删了
            _unsaved: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            pinned: false,
            unread: '',
            // 新会话取「设置 → AI → 权限 → 新会话默认读写权限」；缺省回退每次询问（edit）。旧「新建会话沙盒」
            // 入口（非聊天）固定只读；聊天会话同样取设置默认档（用户可在输入区切换）。
            // scopeOverride 由 ai_new_session 传入（已校验「不比调用方宽」），只在这里落值。
            scope: chat
                ? (AI_SCOPES.includes(scopeOverride) ? scopeOverride : normalizeDefaultScope(config.defaultScope))
                : noWorkspace ? 'read'
                    : (AI_SCOPES.includes(scopeOverride) ? scopeOverride : normalizeDefaultScope(config.defaultScope)),
            // 多工作区下**不猜根**：窗口绑定工作区此时为空，或退化成「活动文件所在目录」（那个文件可能属于别的仓库）。
            // 猜出来的根比空更难排查——工具根、记忆、AGENTS.md 全跟着错。真正的根由调用方补（newSession /
            // newSessionInWorkspace 都用 viewRoot）；兜底新建（删光会话后）保持无根，这与 noWorkspace 会话的合法状态一致。
            workspace: (noWorkspace || deps.multiWorkspace()) ? '' : deps.workspace(),
            // 无工作区会话标记（持久、不绑工作区；见 isNoWorkspaceSession）
            noWorkspace,
            // 会话模式（'chat' = 聊天模式；缺省 'work'）：列表归属与聊天提示词注入的唯一依据。
            // 与 noWorkspace 独立——旧会话沙盒入口建的是 work 模式。
            mode: chat ? 'chat' : 'work',
            // 聊天会话的工作工具开关：新会话一律从聊天面开始，work_tools 入口 / 计划获批时置位，随会话持久化。
            workTools: false,
            // 配图倾向：只有聊天会话有。调用方可经 sessionOpts.visualMode 指定，否则取设置里的默认档，再回落「较多」。
            visualMode: chat
                ? normalizeChatVisualMode(sessionOpts && sessionOpts.visualMode !== undefined
                    ? sessionOpts.visualMode
                    : (deps.visualModeDefault ? deps.visualModeDefault() : 'rich'))
                : '',
            profileId: modelTarget ? (modelTarget.account ? modelTarget.account.id : '') : inherited.profileId,
            modelId: modelTarget ? (modelTarget.entry ? modelTarget.entry.id : '') : inherited.modelId,
            advisorModelRef: '',
            // 新会话继承当前会话跟随的组（外部选中 = 组）；调用方显式指定模型时固定到该账号
            accountGroupId: modelTarget ? '' : inherited.groupId,
            ctxLimit: 0,
            systemPrompt: '',
            promptTemplateId: '',
            messages: [],
            summary: null,
            archived: [],
            archivedAt: 0,
            // 会话自定义分组（工作区内归类）：空 = 未分组
            group: normalizeSessionGroup(groupOverride),
            // 自定义标签默认空（恒为干净的 string[]；显式传 sessionOpts.tags 时按 D3 口径归一）
            tags: normalizeSessionTags(sessionOpts && sessionOpts.tags),
            privacyMode: normalizeSessionPrivacyMode(sessionOpts && sessionOpts.privacyMode),
            privacyLevel: 'l2',
            planMode: false,
            // 新会话的桌面控制默认值（设置 → AI → 权限 → 新会话）：默认关；只有用户在设置里开启且桌面服务器已安装时才置真。
            // AI 仍要 windows_control_mode 才动手。无工作区会话是只读会话：桌面控制一律从关开始（用户仍可自己点亮「桌面」）。
            desktopEnabled: !noWorkspace && config.defaultDesktopControl === true && deps.desktopInstalled() > 0,
            round: 0,
            todos: [],
            reminders: [],
            changes: [],
            approvedPaths: [],
            browserScriptAllow: [],
            // 新会话不继承任何浏览器后台授权：首次在 AI 自己标签页上操作时按档弹一次授权卡
            browserBackgroundGrant: false,
            readRoots: [],
            sideOf: '',
            // 编排归属（Worker / 审查者 / 仲裁者）；票据只存内存，不落盘。
            orchestration: null,
            _orchestrationToken: '',
            // OpenCode（Zen/Go）的稳定会话标识：整会话复用，用于 x-opencode-session 头。
            opencodeSessionId: newOpencodeSessionId(),
        };
    }

    return {inheritModelRef, inheritModelTarget, build};
}
