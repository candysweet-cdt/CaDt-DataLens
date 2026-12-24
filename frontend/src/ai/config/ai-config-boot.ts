// 配置的启动读取与热重读（B43）。
//
// 11 个持久化元数据（fallback / loaded / sealed / 三条基线 / 写链 / 世代）都在
// ai/config/ai-config-writer.ts；这里只剩「什么时候读、按什么顺序判定、读完通知谁」。
// 它原本在 ai-panel.js 闭包里，两条数据风险路径（密文解不开、文件损坏）只有一条用
// `new Function` 执行切片源码的竞态测试能碰——搬出来后每个分支都能直接跑。
//
// 两条不变量写在这里而不是散在调用点：
//   1. 比较-交换的 base 必须是**磁盘原文**，不能是归一化后的序列化（否则第一次写回就被判冲突）；
//   2. 密文解不开时要先按「去插件账号」的快照对齐基线再置标记——否则下一次自动保存会
//      「内容没变也备份覆写」，那正是 sealed 要防的事。
//
// config 值的所有权仍在宿主：这里只经 get / replace 端口读写，从不持有副本。

import type {AIConfigWriter} from './ai-config-writer.ts';
import {activeIdAfterConfigReload} from '../session/ai-session-scope.ts';

export type AIConfigBootDeps = {
    /** 写盘元数据与比较-交换（ai-config-writer.ts 的实例）。 */
    writer: AIConfigWriter;
    /** config 值本体：活引用读写，模块不持有副本。 */
    config: {
        get: () => any;
        replace: (next: any) => void;
        /** 归一化（已预绑 dev-mock 的 isMock / mockEmpty）。 */
        normalize: (raw: any) => any;
        /** 落盘形态：去掉插件虚拟账号后的快照（sealed 基线也用它，两处必须同口径）。 */
        snapshotForSave: () => any;
    };
    backend: {readConfig: () => Promise<string>};
    sessions: {
        listLoaded: () => boolean;
        isOpen: () => boolean;
        current: () => any;
        list: () => any[];
        activeId: () => string;
        lastRenderedId: () => string;
        workspaceKey: () => string;
        rememberActive: (config: any, workspaceKey: string, id: string) => void;
    };
    ui: {
        /** 配置换了之后刷新「读配置的视图」（设置页 / 模型下拉 / 输入区 / 提示词估算…）。 */
        applyLoaded: () => void;
        /** 工作区对齐：返回是否真的改了当前会话（改了才需要重绘）。 */
        adopt: () => boolean;
        refreshSessionUI: () => void;
        renderMessages: (keepScroll?: boolean) => void;
        composer: () => void;
        stickBottom: (on: boolean) => void;
        flash: (text: string, isError?: boolean) => void;
    };
};

export type AIConfigBoot = {
    /** 首次读盘（只跑一次，由 whenReady 兜住）。 */
    bootstrap: () => Promise<any>;
    whenReady: () => Promise<any>;
    /** 打开面板 / 窗口重聚焦时的热重读（4 道闸 + meta 比较）；force 绕过 2s 新鲜节流（跨窗同步事件用）。 */
    reload: (opts?: {force?: boolean}) => Promise<void>;
};

export function createAIConfigBoot(deps: AIConfigBootDeps): AIConfigBoot {
    let ready: Promise<any> | null = null;

    async function bootstrap(): Promise<any> {
        const writer = deps.writer;
        if (!writer.useDisk()) {
            writer.markLoaded();
            return deps.config.get();
        }
        try {
            const text = await deps.backend.readConfig();
            if (text && text.trim()) {
                let stored = null;
                try {
                    stored = JSON.parse(text);
                } catch (e) {
                    stored = null;
                }
                if (stored && typeof stored === 'object') {
                    deps.config.replace(deps.config.normalize(stored));
                    // noteLoaded 同时对齐三条基线：归一化序列化（去重）、磁盘原文（比较-交换的 base）、
                    // 合并快照（本窗口已知的磁盘状态）。base 必须是原文，不能是归一化后的序列化。
                    writer.noteLoaded(deps.config.get(), text);
                } else {
                    writer.markLoaded();
                    writer.notifyStoreError(new Error('ai-config.json 内容损坏，已使用本地缓存'));
                    // 基线对齐损坏原文：比较-交换只认「磁盘内容是否变过」，内容本身合法与否
                    // 由这里判定——不先把 base 对齐，修复写回会永远被判成冲突而写不进去。
                    writer.noteDamagedBaseline(text);
                    writer.save();
                }
            } else {
                // 首次升级：把 localStorage 的配置写成文件。
                writer.markLoaded();
                writer.save();
            }
            writer.markLoaded();
            writer.markLoadAt();
            deps.ui.applyLoaded();
            // 配置与会话是两条独立的启动链：会话先读完时，面板已经按 localStorage 镜像里的
            // activeSessionId 画过一次；磁盘配置才是真值，不一致就把视图切回真正的当前会话
            //（只在首次读盘这一个点做，后续 2s 节流的重读不碰视图）。
            // activeSessionId 是全局的（多窗口共享）：读完盘后必须按本窗口工作区再对齐一次，否则
            //「会话先就绪、配置后读完」这条链上 adoptWorkspaceSession 的结果会被这里覆盖。
            deps.ui.adopt();
            if (deps.sessions.listLoaded() && deps.sessions.isOpen()) {
                const viewing = deps.sessions.current();
                if (viewing && viewing.id !== deps.sessions.lastRenderedId()) {
                    deps.ui.stickBottom(true);
                    deps.ui.renderMessages(true);
                    deps.ui.composer();
                }
            }
        } catch (e: any) {
            const sealed = String((e && e.message) || e).indexOf('AI_CONFIG_SEALED') >= 0;
            if (sealed) {
                // 解不开的密文配置：内存退回镜像（可查看可导出），但写回前必须先留档
                //（saveAIConfig 的 configSealedBroken 分支负责改名备份）。
                writer.setSealedBroken(true);
                // 基线必须与 saveAIConfig 的 text 同一口径（含插件账号过滤），否则第一条
                // 消息触发的自动保存就会「内容没变也备份覆写」——这正是 sealed 要防的事。
                const forSaveBaseline = deps.config.snapshotForSave();
                writer.noteSealedBaseline(JSON.stringify(forSaveBaseline), forSaveBaseline);
            } else {
                writer.markFallback();
                writer.notifyStoreError(e);
            }
            writer.markLoaded();
            try {
                deps.ui.flash(sealed
                    ? 'AI 配置无法解密（可能来自其他电脑或 Windows 用户），已加载本地缓存；下次保存会先把原文件备份为 .sealed-*.bak'
                    : 'AI 配置磁盘存储不可用，已回退到本地缓存', true);
            } catch (e2) {}
        }
        return deps.config.get();
    }

    function whenReady(): Promise<any> {
        if (!ready) ready = bootstrap();
        return ready;
    }

    async function reload(opts?: {force?: boolean}): Promise<void> {
        const writer = deps.writer;
        const myReadSeq = writer.beginRead();
        await whenReady();
        if (!writer.isReadCurrent(myReadSeq)) return;
        if (!writer.useDisk()) return;
        if (!(opts && opts.force) && writer.isFresh(2000)) return;
        // 已有本地写盘时先等它排空，避免读到尚未落盘的新会话。等待期间又产生保存则
        // 整次重读放弃：下一次打开 / 聚焦会按最新内存再读，不能拿旧磁盘快照回滚。
        const mutationBeforeDrain = writer.mutationVersion();
        await writer.waitForWrites();
        if (!writer.isReadCurrent(myReadSeq) || mutationBeforeDrain !== writer.mutationVersion()) return;
        const mutationAtRead = writer.mutationVersion();
        try {
            const text = await deps.backend.readConfig();
            if (!text || !text.trim()) return;
            // 读取期间用户切了会话或改了设置：这次快照已经过期，绝不能整体替换 config。
            // 两个世代检查同时覆盖「旧读取后返回」与「并发读取乱序返回」。
            if (!writer.isReadCurrent(myReadSeq) || mutationAtRead !== writer.mutationVersion()) return;
            const stored = JSON.parse(text);
            // 热重读只换模型 / 设置，不换视图：config 整体替换会让 activeSessionId() 瞬间翻到磁盘值
            //——那是「别的窗口最后一次写入」的指向（往往是正在运行的会话），绕过 switchSeq /
            // pendingSwitch 全部守卫且不留痕。面板正在显示的会话仍存在时，一律把它写回本工作区
            // 条目（口径与写侧 mergeSessionMap 对 ownWorkspaceKey 的「只有本窗口有权写」保护对齐）；
            // 它已不存在才交给磁盘值走既有兜底。
            const activeId = deps.sessions.lastRenderedId() || deps.sessions.activeId();
            const exists = (id: string) => deps.sessions.list().some((session) => session.id === id);
            const viewedId = activeIdAfterConfigReload(activeId, exists);
            deps.config.replace(deps.config.normalize(stored));
            if (viewedId && deps.sessions.activeId() !== viewedId) {
                deps.sessions.rememberActive(deps.config.get(), deps.sessions.workspaceKey(), viewedId);
            }
            // 磁盘原文基线 + 合并快照：本窗口下次写盘拿它们做比较-交换与三方合并。
            writer.noteReloaded(deps.config.get(), text);
            // 读成功说明这份文件当前环境能解（用户可能手工换回了可用的配置）：解除留档待办。
            writer.setSealedBroken(false);
            deps.ui.applyLoaded();
            // 热重读不换视图（见上方 viewedId 保留逻辑）：adopt 只在「当前会话与窗口工作区
            // 失配」这类结构性错位时兜底（如磁盘值指向的会话已被删），换过才重绘。
            if (deps.ui.adopt()) deps.ui.refreshSessionUI();
        } catch (e: any) {
            // 热重读失败不能静默吞掉 sealed：不置标记的话，下一次自动保存会绕过
            //「先留档再写」直接覆盖那份解不开的密文（审查发现的漏网路径）。
            if (String((e && e.message) || e).indexOf('AI_CONFIG_SEALED') >= 0) {
                deps.writer.setSealedBroken(true);
            }
        }
    }

    return {bootstrap, whenReady, reload};
}
