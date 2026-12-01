// ai-config-writer.ts：AI 配置的落盘路径（S1 自 ai-panel.js 闭包迁出）。
//
// 只负责「把内存里的配置安全写到磁盘 / localStorage 镜像」，不负责启动编排：
// bootstrap 还要接管会话视图、热重读只换模型不换视图——那两件事依赖 sessions 与渲染，
// 留在宿主（见 S1b）。这里切出来的是**改坏就要丢数据**的那一段：
//
//   ① 比较-交换：写前比对磁盘原文，别人改过就先三方合并再重试一次（不无限重试，避免活锁）；
//   ② sealed 留档：磁盘配置是当前环境解不开的密文时，必须先把原文件改名备份再写，
//      绝不允许直接覆盖（否则那份「解不开但可能是唯一一份」的配置就没了）；
//   ③ 镜像去密钥：localStorage 永远留一份镜像给回退路径，但**绝不写密钥**——
//      磁盘那份是 DPAPI 密文，镜像再存明文等于绕过加密；
//   ④ 世代号：写入推进 mutationSeq，让在飞的读盘结果整份作废（2026-11-27 实测竞态）。
//
// 状态边界（arch-policy R7）：模块只持有自己的持久化元数据，不碰 DOM、不碰会话；
// 配置对象的读写经 getConfig / replaceConfig 注入，UI 刷新经 onReplaced 回调。

export type ConfigWriterDeps = {
    /** 后端绑定（AIConfigRead/Write/WriteIfUnchanged/BackupSealed）。 */
    backend: any;
    /** 存储模式键（legacy 表示不走磁盘）。 */
    readModeKey: (key: string) => any;
    /** 写 localStorage 镜像（未去密钥的原文由本模块先 redact）。 */
    writeMirror: (text: string) => void;
    /** 镜像去密钥（纯函数）。 */
    redactMirror: (text: string) => string;
    /** 把磁盘原文归一化成内存配置。 */
    normalize: (raw: any) => any;
    /** 三方合并（base / 本窗口 / 磁盘）。 */
    merge: (base: any, ours: any, theirs: any, opts: any) => {config: any; conflicts: string[]};
    /** 深拷贝（配置是纯 JSON）。 */
    clone: (value: any) => any;
    /** A 级提示（合并冲突等）。 */
    notifyFailure: (title: string, detail: string, meta: {key: string; kind?: string}) => void;
    /** 面板内联提示。 */
    flash: (text: string, isError?: boolean) => void;
    /** 当前内存配置。 */
    getConfig: () => any;
    /** 整体替换内存配置（写盘冲突合并 / 读盘成功后由调用方刷新 UI）。 */
    replaceConfig: (next: any) => void;
    /** 写盘形态：插件虚拟账号只在内存里，绝不落盘。 */
    snapshotForSave: () => any;
    /** 插件账号原位增删（合并后、替换前调用）。 */
    syncPluginAccounts: () => void;
    /** 配置被整体替换后的 UI 刷新（设置页 / 模型下拉 / 输入区）。 */
    onReplaced: () => void;
    /** 合并时用的本窗口工作区键。 */
    workspaceKey: () => any;
    /** 失败提示的冷却窗口。 */
    cooldownMs: number;
    /** 存储模式键名。 */
    legacyModeKey: string;
};

export function createAIConfigWriter(deps: ConfigWriterDeps) {
    const {backend} = deps;

    // 磁盘存储不可用（后端不支持 / 用户选了 legacy）：一切写盘动作短路，只用镜像。
    let fallback = false;
    // 磁盘配置已加载完。未加载完就写盘会用启动瞬间的 localStorage 旧值覆盖文件。
    let loaded = false;
    // 磁盘配置是密文但当前环境解不开（换 Windows 用户 / 换机器 / 文件损坏）。
    let sealedBroken = false;
    // 本进程内最后一次写入 / 读入的归一化序列化结果（仅用于内容去重）。
    let lastText = '';
    // 磁盘上的**原始明文**：比较-交换的 base 必须是它，不能是归一化后的序列化
    // （键序、默认值、插件账号过滤都不同，拿去当 base 会永远对不上）。
    let lastDiskText = '';
    // 上一次成功读 / 写后的配置快照（三方合并的 base）。写盘冲突时靠它算出本窗口改了哪些键。
    let snapshot: any = null;
    let loadAt = 0;
    let writeChain: Promise<any> = Promise.resolve();
    let storeErrorAt = 0;
    // 读世代 / 写世代：旧读请求不得覆盖新请求；AIConfigRead 在飞期间一旦发生本地保存，
    // 迟到快照整份丢弃。
    let readSeq = 0;
    let mutationSeq = 0;

    function useDisk(): boolean {
        if (fallback) return false;
        if (!backend.AIConfigRead || !backend.AIConfigWrite) return false;
        // 未存过（null）或存储不可用时按磁盘模式（原 catch 分支同样返回 true）
        return deps.readModeKey(deps.legacyModeKey) !== 'legacy';
    }

    function notifyStoreError(error: any) {
        const now = Date.now();
        if (now - storeErrorAt < deps.cooldownMs) return;
        storeErrorAt = now;
        try {
            if (typeof deps.flash === 'function') deps.flash('AI 配置保存失败：' + ((error && error.message) || error), true);
        } catch (e) {}
    }

    // 写盘冲突收尾（后端回传磁盘最新明文时调用）：三方合并 + 内存就地更新 + 基线对齐磁盘。
    // 返回 true 表示合并成功（调用方可以按磁盘最新值重试一次写入）。
    function applyConflict(diskText: string): boolean {
        let theirsRaw: any = null;
        try {
            theirsRaw = JSON.parse(diskText);
        } catch (e) {
            theirsRaw = null;
        }
        if (!theirsRaw || typeof theirsRaw !== 'object') {
            // 磁盘内容不是合法配置（被手工编辑 / 截断）：不猜内容，只把基线对齐磁盘，
            // 下一次保存按整份覆盖处理（与升级前的行为一致）。
            lastDiskText = diskText;
            return false;
        }
        const theirs = deps.normalize(theirsRaw);
        const merged = deps.merge(snapshot, deps.getConfig(), theirs, {
            ownWorkspaceKey: deps.workspaceKey(),
        });
        deps.replaceConfig(deps.normalize(merged.config));
        mutationSeq += 1;
        deps.syncPluginAccounts();
        // 内存配置变了：设置页 / 模型下拉 / 输入区状态一起刷新（与读盘成功后同一出口）。
        deps.onReplaced();
        snapshot = deps.clone(deps.snapshotForSave());
        lastDiskText = diskText;
        if (merged.conflicts.length) {
            deps.notifyFailure('AI 配置已在另一窗口修改',
                '已合并两边的改动（本窗口优先）：' + merged.conflicts.slice(0, 5).join('、'),
                {key: 'config-merge', kind: 'info'});
        }
        return true;
    }

    // 写盘（带比较-交换）。base = 磁盘原始明文：磁盘已变时先合并，再用磁盘最新值作基线
    // 重试一次；仍冲突就只留在内存，等下一次动作再写（不无限重试，避免活锁）。
    function writeWithCas(text: string, forSaveSnapshot: any) {
        const finish = (currentText: string, nextSnapshot: any) => {
            lastText = currentText;
            lastDiskText = currentText;
            snapshot = nextSnapshot;
        };
        if (!backend.AIConfigWriteIfUnchanged) {
            // 旧后端 / 未更新的 dev mock 没有比较-交换：退回整份覆盖（与升级前完全一致）。
            return backend.AIConfigWrite(text).then(() => finish(text, forSaveSnapshot));
        }
        return backend.AIConfigWriteIfUnchanged(lastDiskText, text).then((result: any) => {
            if (result && result.written) {
                finish(text, forSaveSnapshot);
                return undefined;
            }
            const diskText = String((result && result.current) || '');
            if (!applyConflict(diskText)) return undefined;
            const retrySnapshot = deps.clone(deps.snapshotForSave());
            let retryText = '';
            try {
                retryText = JSON.stringify(retrySnapshot);
            } catch (e) {
                return undefined;
            }
            return backend.AIConfigWriteIfUnchanged(diskText, retryText).then((again: any) => {
                if (again && again.written) finish(retryText, retrySnapshot);
            });
        });
    }

    function save() {
        // 磁盘配置还没加载完时先别写，避免用启动瞬间的 localStorage 旧值覆盖文件/镜像。
        if (useDisk() && !loaded) return;
        const forSave = deps.snapshotForSave();
        let text = '';
        try {
            text = JSON.stringify(forSave);
        } catch (e) {
            return;
        }
        // localStorage 永远保留一份镜像：旧版本回退、WebView2 重置、降级路径都靠它。
        // 但**不写密钥**：磁盘那份是 DPAPI 密文，镜像再存明文等于把加密绕过去。
        deps.writeMirror(deps.redactMirror(text)); // 写不进（配额满）只影响回退路径
        if (!useDisk()) return;
        // sealed 时同样按内容去重：基线在 bootstrap 的 sealed 分支里设好，配置没变就不写。
        // 去掉这条的话，发第一条消息触发的 persistSessions 就会把镜像覆写上去。
        if (!text || text === lastText) return;
        // 先使在飞的配置读取失效，再排队写盘。否则读取可能先拿到旧快照，却等本地写盘
        // 完成后才返回，把用户刚切到的新会话覆盖回老会话（2026-11-27 实测竞态）。
        mutationSeq += 1;
        if (sealedBroken) {
            // 旧文件是当前环境解不开的密文：先把原文件改名留档，再写新配置。
            // 只尝试一次——先清标记，失败再把标记恢复，等用户下一次动作。
            // 旧后端没有留档接口时**宁可一直不写**：没有备份就直接覆盖，等于把
            // 「解不开的原文件」毁掉，违反「绝不静默覆盖」的不变量。
            if (!backend.AIConfigBackupSealed) {
                notifyStoreError(new Error('当前版本不支持密文配置留档，本次修改未写入磁盘；请升级应用后重试。'));
                return;
            }
            sealedBroken = false;
            lastText = text;
            snapshot = deps.clone(forSave);
            writeChain = writeChain
                .then(() => (backend.AIConfigBackupSealed ? backend.AIConfigBackupSealed() : ''))
                .then(() => backend.AIConfigWrite(text))
                .catch((e: any) => {
                    sealedBroken = true;
                    mutationSeq += 1;
                    lastText = '';
                    notifyStoreError(e);
                });
            return;
        }
        writeChain = writeChain
            .then(() => writeWithCas(text, deps.clone(forSave)))
            .catch((e: any) => {
                // 写盘失败：清掉基线，下一次 save 会按当前内存内容重试。
                // 同时使正在等待写盘的热重读失效，避免随后读到旧快照把本地改动回滚。
                mutationSeq += 1;
                lastText = '';
                notifyStoreError(e);
            });
    }

    /** 磁盘内容损坏：只把比较-交换的 base 对齐原文，不动内存与去重基线。 */
    function noteDamagedBaseline(diskText: string) {
        lastDiskText = diskText;
    }

    /** 记录「磁盘已加载完」；读盘成功后由宿主调用，同时对齐三条基线。 */
    function noteLoaded(config: any, diskText: string) {
        lastText = JSON.stringify(config);
        lastDiskText = diskText;
        snapshot = deps.clone(deps.snapshotForSave());
        loaded = true;
        loadAt = Date.now();
    }

    /** 解不开的密文：基线按写盘形态对齐，避免第一条消息的自动保存「内容没变也覆写」。 */
    function noteSealedBaseline(text: string, sealedSnapshot: any) {
        lastText = text;
        snapshot = deps.clone(sealedSnapshot);
        loaded = true;
    }

    return {
        useDisk,
        notifyStoreError,
        save,
        noteLoaded,
        noteDamagedBaseline,
        noteSealedBaseline,
        /** 读世代：每次发起热重读先取号。 */
        beginRead: () => ++readSeq,
        /** 该读世代是否仍是最新（迟到结果整份丢弃）。 */
        isReadCurrent: (seq: number) => seq === readSeq,
        /** 写世代：热重读用它判断「等待期间是否发生了保存」。 */
        mutationVersion: () => mutationSeq,
        /** 等写盘队列排空（热重读前调用）。 */
        waitForWrites: () => writeChain,
        /** 热重读成功后刷新基线（diskText 是刚读到的原文）。 */
        noteReloaded: (config: any, diskText: string) => noteLoaded(config, diskText),
        isLoaded: () => loaded,
        markLoaded: () => { loaded = true; },
        markFallback: () => { fallback = true; },
        isFallback: () => fallback,
        markLoadAt: () => { loadAt = Date.now(); },
        isFresh: (windowMs: number) => Date.now() - loadAt < windowMs,
        setSealedBroken: (value: boolean) => { sealedBroken = value; },
        isSealedBroken: () => sealedBroken,
    };
}

export type AIConfigWriter = ReturnType<typeof createAIConfigWriter>;
