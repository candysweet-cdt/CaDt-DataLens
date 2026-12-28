// ai/group/ai-group-wiring.ts：AI 群聊四件套的装配（运行时 / 侧栏 / 群视图 / 成员视图）。
//
// 从 main.ts 的 initAIPanel 中段搬出。这四段原本混在面板初始化里，
// 但它们只依赖「面板已建好」与几个宿主动作，和面板构造没有先后耦合。
//
// 装配顺序是语义的（别改）：
//   1. runtime.init() —— 其它三个都要读它的状态；
//   2. sidebar.bindSidebar() —— 绑 DOM 时才注册群列表刷新；
//   3. view / memberView —— 只做渲染，无副作用；
//   bootstrapSessionProjections 在 view 之后、memberView 之前调用（原顺序）。
//
// 面板 API 一律经 getAiPanel() 动态取：面板可能被重建，捕获快照会指向旧实例。
import {installPeerChat} from '../peerchat/view.ts';
import {createAIGroupRuntime} from './ai-group-runtime.ts';
import {createAIGroupSidebar} from './ai-group-sidebar.ts';
import {createAIGroupView} from './ai-group-view.ts';
import {createAIGroupMemberView} from './ai-group-member-view.ts';

export interface AIGroupWiringDeps {
    backend: any;
    getAiPanel: () => any;
    flash: (...args: any[]) => void;
    currentRoot: () => string;
    notifyFailure: (...args: any[]) => void;
    openConfirmDialog: (message: any, action: any, okLabel: any, title: any, variant: any, options: any) => any;
    openAppPageTab: (...args: any[]) => void;
    /** 成员详情视图：点成员 → 内容区标签页（hook 在 bridge 工厂后回填）。 */
    openMemberTab: (spec: any) => void;
    bootstrapSessionProjections: () => void;
}

export interface AIGroupWiring {
    runtime: any;
    sidebar: any;
    view: any;
    memberView: any;
}

export function createAIGroupWiring(deps: AIGroupWiringDeps): AIGroupWiring {
    /** 面板的群聊薄 API；面板未建或未提供时返回 null（调用方各自降级）。 */
    const panelApi = () => {
        const panel = deps.getAiPanel();
        return panel && panel.aiGroupApi ? panel.aiGroupApi : null;
    };

    // runtime 暂以 any 持有：createAIGroupSidebar 声明的 runtime 接口比工厂返回值窄
    // （缺 store.privateRead 等成员），这条不一致是既有问题，单独收口，不在这里改接口。
    const runtime: any = createAIGroupRuntime({
        backend: deps.backend,
        getAIConfig: () => (panelApi() ? panelApi().getConfig() : null),
        // modelRef → 请求配置（漏传则每次发言都报「模型不可用」——群聊 G2 接线事故修复）
        resolveModel: (ref: any) => (panelApi() ? panelApi().resolveModel(ref) : null),
        // G5 落地：群成员只读文件工具执行体（读取/搜索/格式化助手在面板闭包里，
        // 路径边界在面板侧钳到群工作区）。漏传则成员请求不下发工具，退回纯对话。
        execMemberTool: (name: any, argsJson: any, workspace: any, owner?: any) => (
            panelApi() ? panelApi().execMemberTool(name, argsJson, workspace, owner) : null
        ),
        flash: deps.flash,
        // 落盘 / 调度等后台失败：走消息中心 + toast + 节流（状态栏 flash 5s 就清，看不见）
        notifyFailure: deps.notifyFailure,
        // G6 面板化：点群聊行 / 创建群聊 → AI 面板切到群聊视图（不再开内容区标签页）
        openGroupView: (spec: any) => {
            const panel = deps.getAiPanel();
            if (panel && panel.bridgeShowGroupView) panel.bridgeShowGroupView(spec);
        },
        getWorkspace: () => (deps.currentRoot() || ''),
        // G4 纪要带回会话：走面板信箱（deliverToSessions）；会话 id 取面板当前会话
        deliverToSessions: panelApi()
            ? (...args: any[]) => (panelApi() ? panelApi().deliverToSessions(...args) : null)
            : null,
        getCurrentSessionId: () => {
            try {
                const panel = deps.getAiPanel();
                const state = panel && panel.bridgeGetState ? panel.bridgeGetState() : null;
                return state && state.session ? state.session.id : '';
            } catch (e) {
                return '';
            }
        },
    });
    runtime.init();

    const sidebar = createAIGroupSidebar({
        runtime,
        get backend() { return deps.backend; },
        getAIConfig: () => (panelApi() ? panelApi().getConfig() : null),
        saveConfig: () => {
            if (panelApi()) panelApi().saveConfig();
        },
        flash: deps.flash,
        confirm: deps.openConfirmDialog,
        // 新建群聊弹窗左下角的齿轮：直达 应用页面 → 智能体（成员管理）。
        openAppPageTab: deps.openAppPageTab,
        dialog: panelApi()
            ? {
                open: (...args: any[]) => panelApi().openDialog(...args),
                close: () => panelApi().closeDialog(),
                node: (...args: any[]) => panelApi().node(...args),
                button: (...args: any[]) => panelApi().button(...args),
            }
            : {},
    });
    sidebar.bindSidebar();
    installPeerChat(deps.backend);

    const view = createAIGroupView({
        runtime,
        getAIConfig: () => (panelApi() ? panelApi().getConfig() : null),
        renderMarkdown: panelApi() ? (text: any) => panelApi().renderMarkdown(text) : null,
        enhanceAnswerBody: panelApi() && panelApi().enhanceAnswerBody
            ? (root: any) => panelApi().enhanceAnswerBody(root)
            : null,
        flash: deps.flash,
        openMemberTab: deps.openMemberTab,
        // 顶部「返回会话」：AI 面板切回会话视图
        showSessions: () => {
            const panel = deps.getAiPanel();
            if (panel && panel.bridgeShowSessionView) panel.bridgeShowSessionView();
        },
        groupHub: {
            list: () => runtime.groupList(),
            open: (groupId: any, title: any) => {
                const panel = deps.getAiPanel();
                if (panel && panel.bridgeShowGroupView) panel.bridgeShowGroupView({groupId, title});
            },
            create: () => {
                if (sidebar && sidebar.openCreateDialog) sidebar.openCreateDialog();
            },
        },
        // ⋯ 菜单里的「群设置…」：复用侧栏的面板对话框实现
        openGroupSettings: (groupId: any) => {
            if (sidebar && sidebar.openGroupSettingsDialog) sidebar.openGroupSettingsDialog(groupId);
        },
    });

    deps.bootstrapSessionProjections();

    const memberView = createAIGroupMemberView({
        runtime,
        getAIConfig: () => (panelApi() ? panelApi().getConfig() : null),
        renderMarkdown: panelApi() ? (text: any) => panelApi().renderMarkdown(text) : null,
        enhanceAnswerBody: panelApi() && panelApi().enhanceAnswerBody
            ? (root: any) => panelApi().enhanceAnswerBody(root)
            : null,
        flash: deps.flash,
        // 成员详情页「打开群聊」：面板切回该群视图
        openGroupView: (spec: any) => {
            const panel = deps.getAiPanel();
            if (panel && panel.bridgeShowGroupView) panel.bridgeShowGroupView(spec);
        },
    });

    return {runtime, sidebar, view, memberView};
}
