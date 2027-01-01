// backend.d.ts：Wails 绑定面类型——**自动生成，不要手改**。
//
// 生成：node scripts/gen-backend-types.mjs（名单来自 testdata/app_bindings_baseline.txt，624 个方法）
// 名单由 app_bindings_guard_test.go 校验，前端 FQN 是 main.App.<Method>；
// 运行时经 Call.ByName 动态解析（frontend/src/core/wails-runtime.js 的 createBackendProxy）。
//
// 本次签名覆盖：精确 386 / 含 unknown 238 / 签名冲突 0 / 未找到 0
// 含 unknown 的行上方有 @go 注释，写明 Go 原始签名与待补的结构体名。
//
// 用法（阶梯 1 之后，jsconfig 仍保持 checkJs:false）：
//   /** @type {import('../types/backend').Backend} */
//   const backend = createBackendProxy(Call);

export interface GitOperationResult {
    success: boolean;
    output: string;
    branch?: string;
    path?: string;
    conflictFiles?: string[];
}
export interface PluginInfo {
    id: string;
    name: string;
    version?: string;
    author: string;
    description?: string;
    dir: string;
    entry?: string;
    extensions?: string[];
    homepage?: string;
    repository?: string;
    license?: string;
    keywords?: string[];
    minAppVersion?: string;
    iconData?: string;
    enabled: boolean;
    entryOk: boolean;
}
export interface AISchedule {
    id: string;
    name: string;
    kind: string;
    at?: string;
    intervalMinutes?: number;
    cron?: string;
    prompt: string;
    sessionId: string;
    scope: string;
    profileId?: string;
    modelId?: string;
    enabled: boolean;
    createdAt: number;
    lastRunAt: number;
    nextRunAt: number;
    runCount: number;
    maxRuns: number;
    lastResult: string;
}
export interface OnboardingState {
    /** 写入文件时的向导版本；与当前版本不符时 done 一律为 false（重走），mode 保留供预选。 */
    version: number;
    done: boolean;
    mode?: string;
    at?: string;
}
export interface CaptureRegion {
    found: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
}
export interface CaptureFinishResult {
    ok: boolean;
    canceled: boolean;
    copied: boolean;
    path: string;
    message: string;
}
export interface OCRBackend {
    name: string;
    label: string;
}
export interface CaptureSettingsView {
    supported: boolean;
    enabled: boolean;
    hotkey: string;
    hotkeyRegistered: boolean;
    saveDir: string;
    copyOnSave: boolean;
    defaultSaveDir: string;
    includeCursor: boolean;
    rememberSelection: boolean;
    ocrBackend: string;
    ocrChoice: string;
    ocrBackends: OCRBackend[];
}
export interface HotkeyView {
    enabled: boolean;
    supported: boolean;
    items: HotkeyItem[];
}
export interface HotkeyItem {
    id: string;
    label: string;
    desc?: string;
    defaultAccel: string;
    accel: string;
    registered: boolean;
    error?: string;
}
export interface Backend {
    AIAppDir(): Promise<string>;
    AIArtifactClear(sessionID: string): Promise<void>;
    AIArtifactClearAll(): Promise<void>;
    AIArtifactRead(sessionID: string, name: string): Promise<string>;
    AIArtifactWrite(sessionID: string, name: string, content: string): Promise<string>;
    AIBackingWorkspace(sessionID: string): Promise<string>;
    AIBuiltinSkillsDir(): Promise<string>;
    /** @go AICommandStart(command string, cwd string, shell string) → (*AICommandJobStart, error) // 待补: AICommandJobStart */
    AICommandStart(command: string, cwd: string, shell: string): Promise<unknown>;
    /** @go AICommandStartConfined(command string, cwd string, mode string, workspaceRoot string, shell string) → (*AICommandJobStart, error) // 待补: AICommandJobStart */
    AICommandStartConfined(command: string, cwd: string, mode: string, workspaceRoot: string, shell: string): Promise<unknown>;
    /** @go AICommandStatus(jobId string, since int64) → (*AICommandJobStatus, error) // 待补: AICommandJobStatus */
    AICommandStatus(jobId: string, since: number): Promise<unknown>;
    /** @go AICommandStop(jobId string) → (*AICommandJobStatus, error) // 待补: AICommandJobStatus */
    AICommandStop(jobId: string): Promise<unknown>;
    AIConfigBackupSealed(): Promise<string>;
    AIConfigRead(): Promise<string>;
    AIConfigWrite(data: string): Promise<void>;
    /** @go AIConfigWriteIfUnchanged(base string, data string) → (WriteResult, error) // 待补: WriteResult */
    AIConfigWriteIfUnchanged(base: string, data: string): Promise<unknown>;
    AIEnsureDir(dir: string): Promise<void>;
    AIExePath(): Promise<string>;
    /** @go AIGenHTTPRequest(specJSON string) → (HTTPResult) // 待补: HTTPResult */
    AIGenHTTPRequest(specJSON: string): Promise<unknown>;
    /** @go AIGenSaveProducts(specJSON string) → (SaveResult) // 待补: SaveResult */
    AIGenSaveProducts(specJSON: string): Promise<unknown>;
    AIGroupAppend(id: string, lines: string): Promise<void>;
    AIGroupDelete(id: string): Promise<void>;
    AIGroupDeleteAll(): Promise<void>;
    AIGroupList(): Promise<string[]>;
    AIGroupPrivateAppend(groupID: string, agentID: string, lines: string): Promise<void>;
    AIGroupPrivateRead(groupID: string, agentID: string): Promise<string>;
    AIGroupPrivateRewrite(groupID: string, agentID: string, content: string): Promise<void>;
    AIGroupRead(id: string): Promise<string>;
    AIGroupRewrite(id: string, content: string): Promise<void>;
    AIGroupWriteMeta(id: string, data: string): Promise<void>;
    AIHomeDir(): Promise<string>;
    /** @go AIImageLimits() → (ImageLimits) // 待补: ImageLimits */
    AIImageLimits(): Promise<unknown>;
    /** @go AIListModels(cfg aitransport.Config) → ([]string, error) // 待补: Config */
    AIListModels(cfg: unknown): Promise<string[]>;
    /** @go AIMemoryList(ctx context.Context, generation string) → (MemoryListResult, error) // 待补: MemoryListResult */
    AIMemoryList(generation: string): Promise<unknown>;
    /** @go AIMemoryRead(ctx context.Context, generation string, id string) → (MemoryReadResult, error) // 待补: MemoryReadResult */
    AIMemoryRead(generation: string, id: string): Promise<unknown>;
    AIMemoryWrite(dir: string, name: string, content: string): Promise<string>;
    /** @go AIModelCatalogCached() → (*Blob, error) // 待补: Blob */
    AIModelCatalogCached(): Promise<unknown>;
    /** @go AIModelCatalogCachedV2(rawURL string) → (*BlobV2, error) // 待补: BlobV2 */
    AIModelCatalogCachedV2(rawURL: string): Promise<unknown>;
    /** @go AIModelCatalogCommitV2(ticket string) → (*BlobV2, error) // 待补: BlobV2 */
    AIModelCatalogCommitV2(ticket: string): Promise<unknown>;
    /** @go AIModelCatalogFetchV2(rawURL string) → (*TicketV2, error) // 待补: TicketV2 */
    AIModelCatalogFetchV2(rawURL: string): Promise<unknown>;
    /** @go AIModelCatalogSync(rawURL string) → (*Blob, error) // 待补: Blob */
    AIModelCatalogSync(rawURL: string): Promise<unknown>;
    /** @go AIOAuthQuotaFetch(providerID string, accountID string, rawURL string) → (FetchResult) // 待补: FetchResult */
    AIOAuthQuotaFetch(providerID: string, accountID: string, rawURL: string): Promise<unknown>;
    /** @go AIOAuthQuotaLogin(providerID string, accountID string, username string, password string, remember bool) → (LoginResult) // 待补: LoginResult */
    AIOAuthQuotaLogin(providerID: string, accountID: string, username: string, password: string, remember: boolean): Promise<unknown>;
    AIOAuthQuotaLogout(providerID: string, accountID: string): Promise<string>;
    /** @go AIOAuthQuotaProviders() → ([]struct) // 待补: struct */
    AIOAuthQuotaProviders(): Promise<unknown[]>;
    AIOAuthQuotaSetProxy(providerID: string, accountID: string, useProxy: boolean): Promise<string>;
    /** @go AIOAuthQuotaStatus(providerID string, accountID string) → (StatusResult) // 待补: StatusResult */
    AIOAuthQuotaStatus(providerID: string, accountID: string): Promise<unknown>;
    /** @go AIProjectRulesRead(ctx context.Context, generation string) → (RulesReadResult, error) // 待补: RulesReadResult */
    AIProjectRulesRead(generation: string): Promise<unknown>;
    AIProjectRulesWrite(root: string, jsonText: string): Promise<string>;
    /** @go AIRunShellCommand(command string, cwd string, timeoutMs int, runId string, shell string) → (*AIShellCommandResult, error) // 待补: AIShellCommandResult */
    AIRunShellCommand(command: string, cwd: string, timeoutMs: number, runId: string, shell: string): Promise<unknown>;
    /** @go AIRunShellCommandConfined(command string, cwd string, timeoutMs int, runId string, mode string, workspaceRoot string, shell string) → (*AIShellCommandResult, error) // 待补: AIShellCommandResult */
    AIRunShellCommandConfined(command: string, cwd: string, timeoutMs: number, runId: string, mode: string, workspaceRoot: string, shell: string): Promise<unknown>;
    /** @go AIScheduleCreate(input AIScheduleInput) → (*AISchedule, error) // 待补: AIScheduleInput */
    AIScheduleCreate(input: unknown): Promise<AISchedule | null>;
    AIScheduleDelete(id: string): Promise<void>;
    AIScheduleList(): Promise<(AISchedule | null)[]>;
    AIScheduleSetResult(id: string, ok: boolean, note: string): Promise<void>;
    AIScheduleToggle(id: string, enabled: boolean): Promise<AISchedule | null>;
    /** @go AIScheduleUpdate(id string, input AIScheduleInput) → (*AISchedule, error) // 待补: AIScheduleInput */
    AIScheduleUpdate(id: string, input: unknown): Promise<AISchedule | null>;
    /** @go AISendChat(sessionId string, cfg aitransport.Config, messages []aitransport.Message, tools []aitransport.ToolDef, retryMax int) → (error) // 待补: Config, Message, ToolDef */
    AISendChat(sessionId: string, cfg: unknown, messages: unknown[], tools: unknown[], retryMax: number): Promise<void>;
    AISessionAppend(id: string, lines: string, allowCreate: boolean): Promise<void>;
    AISessionArchiveClear(id: string): Promise<void>;
    AISessionDelete(id: string): Promise<void>;
    AISessionDeleteAll(): Promise<void>;
    /** @go AISessionHistory(ctx context.Context, id string, generation string, offset int, limit int) → (HistoryPage, error) // 待补: HistoryPage */
    AISessionHistory(id: string, generation: string, offset: number, limit: number): Promise<unknown>;
    AISessionIndexPath(): Promise<string>;
    /** @go AISessionIndexStats() → (IndexStats, error) // 待补: IndexStats */
    AISessionIndexStats(): Promise<unknown>;
    /** @go AISessionLeaseAcquire(ctx context.Context, id string, purpose string, label string, timeoutMs int) → (LeaseStatus, error) // 待补: LeaseStatus */
    AISessionLeaseAcquire(id: string, purpose: string, label: string, timeoutMs: number): Promise<unknown>;
    AISessionLeaseRelease(id: string): Promise<void>;
    AISessionLeaseReleaseByOwner(owner: string): Promise<number>;
    /** @go AISessionLeaseStatus(id string) → (LeaseStatus, error) // 待补: LeaseStatus */
    AISessionLeaseStatus(id: string): Promise<unknown>;
    AISessionList(): Promise<string[]>;
    AISessionMarkPlanCleared(ids: string[]): Promise<number>;
    AISessionObserve(id: string): Promise<void>;
    AISessionPath(id: string): Promise<string>;
    AISessionPlanClearedAt(id: string): Promise<number>;
    AISessionRead(id: string): Promise<string>;
    /** @go AISessionReadArchive(id string, offset int, limit int) → (ArchivePage, error) // 待补: ArchivePage */
    AISessionReadArchive(id: string, offset: number, limit: number): Promise<unknown>;
    AISessionReadForce(id: string): Promise<string>;
    AISessionReadImage(id: string, name: string): Promise<string>;
    AISessionReadVideo(id: string, name: string): Promise<string>;
    AISessionReindex(): Promise<number>;
    AISessionRewrite(id: string, content: string): Promise<void>;
    AISessionSaveImage(id: string, name: string, dataURL: string, workspace: string): Promise<string>;
    AISessionSaveVideo(id: string, name: string, dataURL: string, workspace: string): Promise<string>;
    /** @go AISessionSearch(query string, limit int) → ([]SearchHit, error) // 待补: SearchHit */
    AISessionSearch(query: string, limit: number): Promise<unknown[]>;
    /** @go AISessionSearchScoped(query string, limit int, brief bool, workspace string) → (ScopedSearchResult, error) // 待补: ScopedSearchResult */
    AISessionSearchScoped(query: string, limit: number, brief: boolean, workspace: string): Promise<unknown>;
    /** @go AISessionStat(id string) → (LogStat, error) // 待补: LogStat */
    AISessionStat(id: string): Promise<unknown>;
    AISessionStoreRoot(): Promise<string>;
    AISessionUnwatch(id: string): Promise<void>;
    /** @go AISessionVacuum(ctx context.Context, id string, force bool) → (VacuumResult, error) // 待补: VacuumResult */
    AISessionVacuum(id: string, force: boolean): Promise<unknown>;
    AISessionWatch(id: string): Promise<void>;
    AISessionWriteMeta(id: string, data: string): Promise<void>;
    /** @go AISettingsClassifierStatus(ctx context.Context, generation string) → (SettingsClassifierStatus, error) // 待补: SettingsClassifierStatus */
    AISettingsClassifierStatus(generation: string): Promise<unknown>;
    /** @go AISideReviewRead(ctx context.Context, id string, turn string, workspace string) → (turnreview.Review, error) // 待补: Review */
    AISideReviewRead(id: string, turn: string, workspace: string): Promise<unknown>;
    AIStop(sessionId: string): Promise<void>;
    AIStopShellRun(id: string): Promise<void>;
    /** @go AITestConnection(cfg aitransport.Config) → (string, error) // 待补: Config */
    AITestConnection(cfg: unknown): Promise<string>;
    AITouchStream(sessionId: string): Promise<void>;
    AITurnReviewBegin(session: string, turn: string, workspace: string): Promise<string>;
    AITurnReviewClear(session: string, workspace: string): Promise<void>;
    AITurnReviewPin(session: string, turn: string, workspace: string, pin: boolean): Promise<void>;
    AITurnReviewPolicy(session: string, workspace: string, history: boolean, n: number, days: number): Promise<void>;
    /** @go AITurnReviewRead(ctx context.Context, session string, turn string, workspace string) → (turnreview.Review, error) // 待补: Review */
    AITurnReviewRead(session: string, turn: string, workspace: string): Promise<unknown>;
    /** @go AITurnReviewSave(ctx context.Context, session string, turn string, token string, opID string, rel string, content string, eol string, bom bool, encoding string, expected string, absent bool) → (ReviewSaveResult, error) // 待补: ReviewSaveResult */
    AITurnReviewSave(session: string, turn: string, token: string, opID: string, rel: string, content: string, eol: string, bom: boolean, encoding: string, expected: string, absent: boolean): Promise<unknown>;
    /** @go AITurnReviewSeal(ctx context.Context, session string, turn string, token string, partial bool, history bool, n int, days int) → (turnreview.Review, error) // 待补: Review */
    AITurnReviewSeal(session: string, turn: string, token: string, partial: boolean, history: boolean, n: number, days: number): Promise<unknown>;
    /** @go AIUsageHTTPRequest(specJSON string) → (aigen.HTTPResult) // 待补: HTTPResult */
    AIUsageHTTPRequest(specJSON: string): Promise<unknown>;
    /** @go AIUsageQuery(cfg aitransport.Config) → (AIUsageResult) // 待补: Config, AIUsageResult */
    AIUsageQuery(cfg: unknown): Promise<unknown>;
    AIUsageStatsRecord(payloadJSON: string): Promise<string>;
    /** @go AIUsageStatsRequests(offset int, limit int, filterJSON string) → (RequestPage) // 待补: RequestPage */
    AIUsageStatsRequests(offset: number, limit: number, filterJSON: string): Promise<unknown>;
    /** @go AIUsageStatsSnapshot(rangeKey string) → (Snapshot) // 待补: Snapshot */
    AIUsageStatsSnapshot(rangeKey: string): Promise<unknown>;
    AIUsageStatsSync(): Promise<string>;
    AIWorklogAppend(root: string, title: string, summary: string): Promise<string>;
    AbortHttpRequest(id: string): Promise<boolean>;
    ActivityAppend(entriesJSON: string): Promise<void>;
    ActivityClear(): Promise<void>;
    ActivityPath(): Promise<string>;
    ActivityRead(queryJSON: string): Promise<string>;
    AddPluginFromFolder(): Promise<PluginInfo | null>;
    AppGracefulQuitAck(round: string): Promise<void>;
    /** @go AppServiceList() → ([]appservices.Status) // 待补: Status */
    AppServiceList(): Promise<unknown[]>;
    AppServiceLogs(id: string): Promise<string[]>;
    AppServiceStart(id: string): Promise<void>;
    /** @go AppServiceStatus(id string) → (appservices.Status, error) // 待补: Status */
    AppServiceStatus(id: string): Promise<unknown>;
    AppServiceStop(id: string): Promise<void>;
    /** @go AppServiceSync(ctx context.Context, specs []appservices.Spec) → (error) // 待补: Spec */
    AppServiceSync(specs: unknown[]): Promise<void>;
    AppStartMarked(): Promise<boolean>;
    AppWindowActive(): Promise<boolean>;
    BridgeAck(id: string, status: string): Promise<void>;
    BridgeEnabled(): Promise<boolean>;
    BridgeOutbound(participant: string, content: string, replyTo: string, fromSession: string): Promise<void>;
    BridgeSetEnabled(enabled: boolean): Promise<void>;
    /** @go BridgeTake(ownedSessionIDs []string) → ([]bridgembox.Message, error) // 待补: Message */
    BridgeTake(ownedSessionIDs: string[]): Promise<unknown[]>;
    /** @go BrowserAction(ctx context.Context, id string, epoch string, opID string, request string, timeoutMs int) → (map[string]any, error) */
    BrowserAction(id: string, epoch: string, opID: string, request: string, timeoutMs: number): Promise<Record<string, unknown>>;
    BrowserCallCDP(id: string, method: string, paramsJSON: string): Promise<string>;
    BrowserCancelAction(id: string, opID: string): Promise<void>;
    BrowserCaptureScreenshot(id: string): Promise<string>;
    BrowserClose(id: string): Promise<void>;
    BrowserCloseByOwner(hwnd: number): Promise<number>;
    BrowserConfigureActions(id: string, batch: boolean, cursor: boolean): Promise<void>;
    BrowserEnsureZ(id: string): Promise<void>;
    BrowserEval(id: string, script: string): Promise<string>;
    BrowserFocus(id: string): Promise<void>;
    BrowserGoBack(id: string): Promise<void>;
    BrowserGoForward(id: string): Promise<void>;
    BrowserHiddenRelease(sessionID: string): Promise<void>;
    /** @go BrowserHiddenStatus(sessionID string) → (map[string]any, error) */
    BrowserHiddenStatus(sessionID: string): Promise<Record<string, unknown>>;
    BrowserHiddenStop(sessionID: string): Promise<void>;
    BrowserNavigate(id: string, url: string): Promise<void>;
    BrowserOpen(id: string, url: string, profileKey: string, persist: boolean): Promise<Record<string, string>>;
    /** @go BrowserReadHidden(ctx context.Context, sessionID string, url string, waitMs int, maxChars int) → (map[string]any, error) */
    BrowserReadHidden(sessionID: string, url: string, waitMs: number, maxChars: number): Promise<Record<string, unknown>>;
    BrowserReload(id: string): Promise<void>;
    BrowserSetBounds(id: string, x: number, y: number, w: number, h: number, viewportWidth: number, viewportHeight: number): Promise<void>;
    BrowserSetViewport(id: string, width: number, height: number): Promise<void>;
    BrowserSetVisible(id: string, visible: boolean): Promise<void>;
    BrowserSnapshot(id: string): Promise<string>;
    BrowserStartPick(id: string, script: string): Promise<void>;
    /** @go BrowserState(id string) → (map[string]interface{}, error) */
    BrowserState(id: string): Promise<Record<string, unknown>>;
    BrowserStop(id: string): Promise<void>;
    BrowserStopPick(id: string): Promise<void>;
    BrowserStow(id: string, viewportWidth: number, viewportHeight: number): Promise<void>;
    CaDtRuntimeDiagnostics(exe: string): Promise<boolean>;
    CancelPluginInstall(target: string): Promise<boolean>;
    CancelReadingSearch(requestID: string): Promise<void>;
    CancelSearch(requestID: string): Promise<boolean>;
    /** @go CancelUpdateDownload() → (UpdateDownloadState) // 待补: UpdateDownloadState */
    CancelUpdateDownload(): Promise<unknown>;
    CaptureAppScreenshot(): Promise<string>;
    CaptureAppScreenshotRegion(x: number, y: number, width: number, height: number): Promise<string>;
    CheckEncoding(content: string, enc: string): Promise<boolean>;
    /** @go CheckForUpdates() → (*UpdateInfo, error) // 待补: UpdateInfo */
    CheckForUpdates(): Promise<unknown>;
    CleanupRunTemp(dir: string): Promise<void>;
    CleanupRunTempStale(): Promise<number>;
    CognitionEdit(workspace: string, reqJSON: string): Promise<string>;
    CognitionRead(workspace: string, reqJSON: string): Promise<string>;
    CognitionStatus(workspace: string, verbose: boolean): Promise<string>;
    /** @go ComputeFileHash(path string, algorithms []string) → (*Result, error) // 待补: Result */
    ComputeFileHash(path: string, algorithms: string[]): Promise<unknown>;
    ConsumeStartupSettings(): Promise<string>;
    CopyEntry(src: string, destDir: string, newName: string): Promise<string>;
    CopyFileTo(srcPath: string, destPath: string): Promise<void>;
    CopyFilesToClipboard(paths: string[], cut: boolean): Promise<void>;
    CopyText(text: string): Promise<void>;
    CreateEntry(dir: string, name: string, isDir: boolean): Promise<string>;
    /** @go DBApplyChanges(id string, changes TableChanges) → (ApplyResult, error) // 待补: TableChanges, ApplyResult */
    DBApplyChanges(id: string, changes: unknown): Promise<unknown>;
    /** @go DBBrowse(id string, req BrowseRequest) → (sqlview.SQLResult, error) // 待补: BrowseRequest, SQLResult */
    DBBrowse(id: string, req: unknown): Promise<unknown>;
    DBCancel(id: string, queryID: string): Promise<void>;
    DBClose(id: string): Promise<void>;
    /** @go DBConnect(connectionID string) → (SessionInfo, error) // 待补: SessionInfo */
    DBConnect(connectionID: string): Promise<unknown>;
    DBCreateSQLite(path: string): Promise<void>;
    DBCredentialGet(key: string): Promise<string>;
    DBCredentialPut(key: string, plain: string): Promise<void>;
    DBDeleteConnection(id: string): Promise<void>;
    /** @go DBDescribe(id string, database string, table string, noCache bool) → (*DBTableMeta, error) // 待补: DBTableMeta */
    DBDescribe(id: string, database: string, table: string, noCache: boolean): Promise<unknown>;
    /** @go DBImportConnections(path string) → (ImportResult, error) // 待补: ImportResult */
    DBImportConnections(path: string): Promise<unknown>;
    /** @go DBListConnections() → ([]ConnectionConfig, error) // 待补: ConnectionConfig */
    DBListConnections(): Promise<unknown[]>;
    DBListDatabases(id: string): Promise<string[]>;
    /** @go DBListObjects(id string, database string) → ([]DBObject, error) // 待补: DBObject */
    DBListObjects(id: string, database: string): Promise<unknown[]>;
    /** @go DBListServerObjects(id string) → (*ServerObjects, error) // 待补: ServerObjects */
    DBListServerObjects(id: string): Promise<unknown>;
    /** @go DBOpen(path string, allowEdit bool) → (SessionInfo, error) // 待补: SessionInfo */
    DBOpen(path: string, allowEdit: boolean): Promise<unknown>;
    /** @go DBPreviewChanges(id string, changes TableChanges) → ([]ChangeStatement, error) // 待补: TableChanges, ChangeStatement */
    DBPreviewChanges(id: string, changes: unknown): Promise<unknown[]>;
    /** @go DBQuery(id string, queryID string, query string, confirmed bool, limit int) → (QueryOutcome, error) // 待补: QueryOutcome */
    DBQuery(id: string, queryID: string, query: string, confirmed: boolean, limit: number): Promise<unknown>;
    DBReadImportFile(path: string): Promise<string>;
    /** @go DBRedisApply(id string, ops []RedisOp) → (sqlview.SQLResult, error) // 待补: RedisOp, SQLResult */
    DBRedisApply(id: string, ops: unknown[]): Promise<unknown>;
    /** @go DBRedisDeleteByPrefix(id string, database string, prefix string) → (RedisPrefixDelete, error) // 待补: RedisPrefixDelete */
    DBRedisDeleteByPrefix(id: string, database: string, prefix: string): Promise<unknown>;
    /** @go DBRedisFetchValue(id string, database string, key string) → (RedisValue, error) // 待补: RedisValue */
    DBRedisFetchValue(id: string, database: string, key: string): Promise<unknown>;
    /** @go DBRedisScan(id string, database string, pattern string, cursor uint64, count int, typeFilter string) → (RedisScanResult, error) // 待补: RedisScanResult */
    DBRedisScan(id: string, database: string, pattern: string, cursor: number, count: number, typeFilter: string): Promise<unknown>;
    /** @go DBSaveConnection(cfg ConnectionConfig, password string) → (ConnectionConfig, error) // 待补: ConnectionConfig */
    DBSaveConnection(cfg: unknown, password: string): Promise<unknown>;
    /** @go DBTestConnection(cfg ConnectionConfig, password string) → (string, error) // 待补: ConnectionConfig */
    DBTestConnection(cfg: unknown, password: string): Promise<string>;
    /** @go DebugConsoleAppend(entries []DebugConsoleEntry) → (error) // 待补: DebugConsoleEntry */
    DebugConsoleAppend(entries: unknown[]): Promise<void>;
    /** @go DebugConsoleRead(offset int64) → (DebugConsoleChunk, error) // 待补: DebugConsoleChunk */
    DebugConsoleRead(offset: number): Promise<unknown>;
    DeleteEntry(path: string): Promise<void>;
    DeleteEntryPermanent(path: string): Promise<void>;
    DeleteEntryRecycle(path: string): Promise<void>;
    DeleteHttpCollection(id: string): Promise<string>;
    DeletePlugin(id: string): Promise<void>;
    /** @go DetectRunProject(path string) → (*RunProjectInfo, error) // 待补: RunProjectInfo */
    DetectRunProject(path: string): Promise<unknown>;
    /** @go DetectToolchain(kind string, override string) → (*ToolchainScan, error) // 待补: ToolchainScan */
    DetectToolchain(kind: string, override: string): Promise<unknown>;
    DirMtime(path: string): Promise<number>;
    /** @go DownloadUpdate() → (*UpdateDownloadState, error) // 待补: UpdateDownloadState */
    DownloadUpdate(): Promise<unknown>;
    ExportDebugConsoleLog(defaultName: string, content: string): Promise<string>;
    ExportStructureDir(dir: string): Promise<string>;
    ExportStructureText(defaultName: string, content: string): Promise<string>;
    /** @go ExternalASR(name string, path string, wavBase64 string, timeoutMs int) → (map[string]interface{}, error) */
    ExternalASR(name: string, path: string, wavBase64: string, timeoutMs: number): Promise<Record<string, unknown>>;
    /** @go ExternalASRRecording(baseURL string, wavBase64 string, timeoutMs int) → (map[string]interface{}, error) */
    ExternalASRRecording(baseURL: string, wavBase64: string, timeoutMs: number): Promise<Record<string, unknown>>;
    /** @go ExternalFetch(rawURL string, maxChars int, timeoutMs int) → (map[string]interface{}, error) */
    ExternalFetch(rawURL: string, maxChars: number, timeoutMs: number): Promise<Record<string, unknown>>;
    /** @go ExternalOCR(path string, purpose string, timeoutMs int) → (map[string]interface{}, error) */
    ExternalOCR(path: string, purpose: string, timeoutMs: number): Promise<Record<string, unknown>>;
    /** @go ExternalSearch(query string, maxResults int, timeoutMs int) → (map[string]interface{}, error) */
    ExternalSearch(query: string, maxResults: number, timeoutMs: number): Promise<Record<string, unknown>>;
    /** @go ExternalTTS(workspace string, text string, voice string, timeoutMs int) → (map[string]interface{}, error) */
    ExternalTTS(workspace: string, text: string, voice: string, timeoutMs: number): Promise<Record<string, unknown>>;
    /** @go ExtractDocumentText(path string) → (*ReadingDocumentText, error) // 待补: ReadingDocumentText */
    ExtractDocumentText(path: string): Promise<unknown>;
    /** @go FindFiles(root string, pattern string, maxResults int) → (*FindFilesResult, error) // 待补: FindFilesResult */
    FindFiles(root: string, pattern: string, maxResults: number): Promise<unknown>;
    FinishAgentRun(payload: string): Promise<void>;
    /** @go FinishConvert(payload string) → (err error) */
    FinishConvert(payload: string): Promise<unknown>;
    ForceClose(): Promise<void>;
    ForceQuitAll(): Promise<void>;
    GetAgentRequest(): Promise<string>;
    /** @go GetAgentSkillStatus() → (*AgentSkillStatus, error) // 待补: AgentSkillStatus */
    GetAgentSkillStatus(): Promise<unknown>;
    GetAppDataDir(): Promise<string>;
    GetAppVersion(): Promise<string>;
    /** @go GetAutoStartState() → (State, error) // 待补: State */
    GetAutoStartState(): Promise<unknown>;
    GetAuxWindowKind(): Promise<string>;
    GetClipboardImage(): Promise<string>;
    GetClipboardText(): Promise<string>;
    GetCloseAction(): Promise<string>;
    GetConvertRequest(): Promise<string>;
    GetDataSource(): Promise<string>;
    GetDeveloperMode(): Promise<boolean>;
    /** @go GetEnvVars() → (*EnvVarSnapshot, error) // 待补: EnvVarSnapshot */
    GetEnvVars(): Promise<unknown>;
    /** @go GetFileStat(path string) → (*FileStatInfo, error) // 待补: FileStatInfo */
    GetFileStat(path: string): Promise<unknown>;
    /** @go GetFileStatVersion(path string) → (*FileStatInfo, error) // 待补: FileStatInfo */
    GetFileStatVersion(path: string): Promise<unknown>;
    GetGlobalHotkeys(): Promise<HotkeyView | null>;
    /** @go GetIntegrationStatus() → (*IntegrationStatus, error) // 待补: IntegrationStatus */
    GetIntegrationStatus(): Promise<unknown>;
    GetLogPath(): Promise<string>;
    GetOnboarding(): Promise<OnboardingState>;
    GetOpenMode(): Promise<string>;
    /** @go GetPathInfo(path string) → (*PathInfo, error) // 待补: PathInfo */
    GetPathInfo(path: string): Promise<unknown>;
    /** @go GetPluginMarket() → ([]*MarketPlugin, error) // 待补: MarketPlugin */
    GetPluginMarket(): Promise<unknown[]>;
    /** @go GetPluginSources() → ([]PluginSource, error) // 待补: PluginSource */
    GetPluginSources(): Promise<unknown[]>;
    GetPlugins(): Promise<(PluginInfo | null)[]>;
    GetPluginsDir(): Promise<string>;
    GetPluginsPathMode(): Promise<string>;
    GetRunTempDir(): Promise<string>;
    GetScreenCaptureSettings(): Promise<CaptureSettingsView | null>;
    GetSettingsWindowRoute(): Promise<Record<string, string>>;
    GetSingleFileLaunchMode(): Promise<string>;
    GetStartupAISession(): Promise<string>;
    GetStartupDiff(): Promise<Record<string, string>>;
    GetStartupFiles(): Promise<string[]>;
    GetStartupLight(): Promise<Record<string, string>>;
    GetStartupMemo(): Promise<Record<string, string>>;
    GetStartupMemoLocator(): Promise<string>;
    GetStartupMonitorSession(): Promise<Record<string, string>>;
    GetStartupPreview(): Promise<Record<string, string>>;
    /** @go GetStartupTargets(ctx context.Context) → ([]launchargs.OpenTarget) // 待补: OpenTarget */
    GetStartupTargets(): Promise<unknown[]>;
    GetStartupTermID(): Promise<string>;
    GetSystemCursors(): Promise<Record<string, string>>;
    /** @go GetUpdateDownload() → (UpdateDownloadState) // 待补: UpdateDownloadState */
    GetUpdateDownload(): Promise<unknown>;
    GetWindowHarness(): Promise<boolean>;
    /** @go GitBranchesFor(dir string, includeRemote bool) → (*GitBranchesResult, error) // 待补: GitBranchesResult */
    GitBranchesFor(dir: string, includeRemote: boolean): Promise<unknown>;
    GitChangedPathsFor(dir: string): Promise<string[]>;
    GitCheckoutBranch(dir: string, name: string, remote: boolean): Promise<GitOperationResult | null>;
    GitCheckoutRefFor(dir: string, ref: string): Promise<GitOperationResult | null>;
    GitCloneRepository(url: string, target: string): Promise<GitOperationResult | null>;
    /** @go GitCommitAndPushToFor(ctx context.Context, token string, dir string, message string, paths []string, remote string, branch string) → (*gitinfo.GitRepoExecResult, error) // 待补: GitRepoExecResult */
    GitCommitAndPushToFor(token: string, dir: string, message: string, paths: string[], remote: string, branch: string): Promise<unknown>;
    /** @go GitCommitChanges(dir string, message string, paths []string, amend bool, push bool) → (*GitCommitResult, error) // 待补: GitCommitResult */
    GitCommitChanges(dir: string, message: string, paths: string[], amend: boolean, push: boolean): Promise<unknown>;
    /** @go GitCommitOnlyFor(ctx context.Context, token string, dir string, message string, paths []string) → (*gitinfo.GitRepoExecResult, error) // 待补: GitRepoExecResult */
    GitCommitOnlyFor(token: string, dir: string, message: string, paths: string[]): Promise<unknown>;
    GitCreateBranch(dir: string, name: string): Promise<GitOperationResult | null>;
    /** @go GitDiffFor(dir string, path string) → (*GitDiffResult, error) // 待补: GitDiffResult */
    GitDiffFor(dir: string, path: string): Promise<unknown>;
    GitFetchFor(dir: string): Promise<GitOperationResult | null>;
    GitFileHistoryFor(dir: string, path: string, limit: number): Promise<string>;
    GitGraphCheckout(dir: string, ref: string): Promise<GitOperationResult | null>;
    GitGraphCheckoutForce(dir: string, ref: string): Promise<GitOperationResult | null>;
    GitGraphCheckoutSmart(dir: string, ref: string): Promise<GitOperationResult | null>;
    GitGraphCherryPick(dir: string, sha: string): Promise<GitOperationResult | null>;
    GitGraphCommitBody(dir: string, sha: string): Promise<string>;
    /** @go GitGraphCommitFileDiff(dir string, sha string, path string, maxLines int) → (*GitDiffResult, error) // 待补: GitDiffResult */
    GitGraphCommitFileDiff(dir: string, sha: string, path: string, maxLines: number): Promise<unknown>;
    /** @go GitGraphCommitFiles(dir string, sha string) → ([]GitGraphFileChange, error) // 待补: GitGraphFileChange */
    GitGraphCommitFiles(dir: string, sha: string): Promise<unknown[]>;
    /** @go GitGraphCommits(dir string, ref string, limit int, skip int) → (*GitGraphPage, error) // 待补: GitGraphPage */
    GitGraphCommits(dir: string, ref: string, limit: number, skip: number): Promise<unknown>;
    GitGraphCreateBranch(dir: string, name: string, sha: string, checkout: boolean): Promise<GitOperationResult | null>;
    /** @go GitGraphRefs(dir string) → (*GitGraphRefsResult, error) // 待补: GitGraphRefsResult */
    GitGraphRefs(dir: string): Promise<unknown>;
    GitGraphReset(dir: string, sha: string, mode: string): Promise<GitOperationResult | null>;
    /** @go GitGuardCheck(cwd string, sessionRoot string, toolName string, command string) → (*Verdict, error) // 待补: Verdict */
    GitGuardCheck(cwd: string, sessionRoot: string, toolName: string, command: string): Promise<unknown>;
    /** @go GitLineMarksFor(dir string, path string, content string) → (*GitLineMarks, error) // 待补: GitLineMarks */
    GitLineMarksFor(dir: string, path: string, content: string): Promise<unknown>;
    GitPatchID(diffText: string): Promise<string>;
    /** @go GitPrepareRepoExec(ctx context.Context, grant gitinfo.RepoPlanGrant) → (string, error) // 待补: RepoPlanGrant */
    GitPrepareRepoExec(grant: unknown): Promise<string>;
    GitPullFor(dir: string): Promise<GitOperationResult | null>;
    GitPushFor(dir: string): Promise<GitOperationResult | null>;
    /** @go GitPushToFor(ctx context.Context, token string, dir string, remote string, branch string) → (*gitinfo.GitRepoExecResult, error) // 待补: GitRepoExecResult */
    GitPushToFor(token: string, dir: string, remote: string, branch: string): Promise<unknown>;
    GitRecentLogFor(dir: string, limit: number): Promise<string>;
    GitRemoteBranchHead(token: string, dir: string, remote: string, branch: string): Promise<string>;
    GitRepoRootFor(dir: string): Promise<string>;
    GitRollbackFor(dir: string, paths: string[], untracked: string[]): Promise<void>;
    /** @go GitStatusFor(dir string) → (*GitTreeStatus, error) // 待补: GitTreeStatus */
    GitStatusFor(dir: string): Promise<unknown>;
    /** @go GitWorktreeAdd(dir string, label string, sessionKey string, carry bool) → (*GitWorktreeAddResult, error) // 待补: GitWorktreeAddResult */
    GitWorktreeAdd(dir: string, label: string, sessionKey: string, carry: boolean): Promise<unknown>;
    GitWorktreeDiff(dir: string, name: string, baseSha: string): Promise<string>;
    GitWorktreeDiffSinceBase(dir: string, baseSha: string, path: string, maxLines: number): Promise<string>;
    /** @go GitWorktreeList(dir string) → (*GitWorktreeListResult, error) // 待补: GitWorktreeListResult */
    GitWorktreeList(dir: string): Promise<unknown>;
    /** @go GitWorktreeMergeApply(dir string, name string, baseSha string, paths []string, mode string) → (*GitWorktreeMergeApplyResult, error) // 待补: GitWorktreeMergeApplyResult */
    GitWorktreeMergeApply(dir: string, name: string, baseSha: string, paths: string[], mode: string): Promise<unknown>;
    /** @go GitWorktreeMergePreview(dir string, name string, baseSha string) → (*GitWorktreeMergePreviewResult, error) // 待补: GitWorktreeMergePreviewResult */
    GitWorktreeMergePreview(dir: string, name: string, baseSha: string): Promise<unknown>;
    GitWorktreePrune(dir: string): Promise<void>;
    GitWorktreeRemove(dir: string, name: string, deleteBranch: boolean): Promise<void>;
    GitWorktreeSnapshotPatch(dir: string, name: string, baseSha: string): Promise<string>;
    GitWorktreeStat(dir: string, name: string, baseSha: string): Promise<string>;
    /** @go GroupLeaseAcquire(ctx context.Context, id string, label string) → (GroupLeaseStatus, error) // 待补: GroupLeaseStatus */
    GroupLeaseAcquire(id: string, label: string): Promise<unknown>;
    GroupLeaseRelease(id: string): Promise<void>;
    GroupLeaseReleaseByOwner(owner: string): Promise<number>;
    /** @go GroupLeaseStatus(id string) → (GroupLeaseStatus, error) // 待补: GroupLeaseStatus */
    GroupLeaseStatus(id: string): Promise<unknown>;
    ImportPluginFromZip(): Promise<PluginInfo | null>;
    InstallPluginFromUrl(rawUrl: string): Promise<PluginInfo | null>;
    InstallUpdate(): Promise<void>;
    IsAIFloatWindow(): Promise<boolean>;
    IsDebugConsoleWindow(): Promise<boolean>;
    IsTerminalWindow(): Promise<boolean>;
    IsWorkspaceOpen(dir: string): Promise<boolean>;
    IsolationApply(dir: string, id: string, plan: string, paths: string[]): Promise<import('./wire/isolation').SnapshotResult>;
    IsolationArchive(dir: string, id: string): Promise<string>;
    IsolationCreate(dir: string, owner: string): Promise<import('./wire/isolation').SnapshotInfo>;
    IsolationDetail(dir: string, id: string, path: string): Promise<string>;
    IsolationList(dir: string): Promise<import('./wire/isolation').SnapshotInfo[]>;
    IsolationMode(dir: string): Promise<string>;
    IsolationPreview(dir: string, id: string): Promise<import('./wire/isolation').SnapshotPreview>;
    IsolationStatus(dir: string, id: string): Promise<import('./wire/isolation').SnapshotPreview>;
    /** @go LightEditor(ctx context.Context, command string, generation int, revision int, text string) → (*lightedit.Reply, error) // 待补: Reply */
    LightEditor(command: string, generation: number, revision: number, text: string): Promise<unknown>;
    ListHttpCollections(): Promise<string>;
    /** @go ListLangPackages(kind string, scope string, target string) → (*LangPackageList, error) // 待补: LangPackageList */
    ListLangPackages(kind: string, scope: string, target: string): Promise<unknown>;
    /** @go ListTimers() → ([]Info, error) // 待补: Info */
    ListTimers(): Promise<unknown[]>;
    LogFrontend(level: string, message: string): Promise<void>;
    /** @go MCPCallTool(publicName string, args string, timeoutMs int) → (CallResult, error) // 待补: CallResult */
    MCPCallTool(publicName: string, args: string, timeoutMs: number): Promise<unknown>;
    /** @go MCPDesktopApps(action string, data string) → (apppolicy.Rules, error) // 待补: Rules */
    MCPDesktopApps(action: string, data: string): Promise<unknown>;
    MCPDesktopControl(session: string, active: boolean): Promise<void>;
    MCPDesktopHeartbeat(owner: string): Promise<boolean>;
    /** @go MCPDesktopPlan() → (Plan) // 待补: Plan */
    MCPDesktopPlan(): Promise<unknown>;
    MCPDesktopSecret(owner: string, action: string, ref: string, label: string, value: string): Promise<string[]>;
    /** @go MCPDesktopWorker(action string) → (DesktopWorkerInfo, error) // 待补: DesktopWorkerInfo */
    MCPDesktopWorker(action: string): Promise<unknown>;
    /** @go MCPGetConfig() → (MCPConfig, error) // 待补: MCPConfig */
    MCPGetConfig(): Promise<unknown>;
    /** @go MCPInstallSample(id string) → (map[string]interface{}, error) */
    MCPInstallSample(id: string): Promise<Record<string, unknown>>;
    /** @go MCPListServerTools(name string) → ([]RemoteTool, error) // 待补: RemoteTool */
    MCPListServerTools(name: string): Promise<unknown[]>;
    /** @go MCPProbeServer(name string, cfg MCPServerConfig) → (ProbeResult, error) // 待补: MCPServerConfig, ProbeResult */
    MCPProbeServer(name: string, cfg: unknown): Promise<unknown>;
    MCPRecordingTools(): Promise<string[]>;
    /** @go MCPRegistrySearch(query string, limit int) → ([]mcpregistry.Candidate, error) // 待补: Candidate */
    MCPRegistrySearch(query: string, limit: number): Promise<unknown[]>;
    MCPRestartServer(name: string): Promise<void>;
    /** @go MCPSamplesList() → ([]MCPSampleInfo, error) // 待补: MCPSampleInfo */
    MCPSamplesList(): Promise<unknown[]>;
    MCPSetServerEnabled(name: string, enabled: boolean): Promise<void>;
    /** @go MCPSnapshot() → (Snapshot) // 待补: Snapshot */
    MCPSnapshot(): Promise<unknown>;
    MCPTranscribeRecording(publicName: string, wavBase64: string): Promise<string>;
    /** @go MCPWriteConfig(cfg MCPConfig) → (error) // 待补: MCPConfig */
    MCPWriteConfig(cfg: unknown): Promise<void>;
    /** @go ManageLightEditor(ctx context.Context, action string, windowID string, path string, line int, column int, expectedDocument int) → (*lightedit.Result, error) // 待补: Result */
    ManageLightEditor(action: string, windowID: string, path: string, line: number, column: number, expectedDocument: number): Promise<unknown>;
    /** @go MarkTimer(id string, note string) → (Info, error) // 待补: Info */
    MarkTimer(id: string, note: string): Promise<unknown>;
    MavenData(workspaceRoot: string, mvnPath: string, timeoutMs: number, kind: string, moduleRelPath: string): Promise<string>;
    /** @go MavenProjectInfo(root string) → (*ProjectInfo, error) // 待补: ProjectInfo */
    MavenProjectInfo(root: string): Promise<unknown>;
    MemoCloseVote(id: string, status: string): Promise<boolean>;
    /** @go MemoLeaseAcquire(ctx context.Context, scope string, workspace string, label string) → (LeaseStatus, error) // 待补: LeaseStatus */
    MemoLeaseAcquire(scope: string, workspace: string, label: string): Promise<unknown>;
    MemoLeaseRelease(scope: string, workspace: string): Promise<void>;
    /** @go MemoLeaseStatus(scope string, workspace string) → (LeaseStatus, error) // 待补: LeaseStatus */
    MemoLeaseStatus(scope: string, workspace: string): Promise<unknown>;
    MemoLoad(scope: string, workspace: string): Promise<string>;
    /** @go MemoSave(ctx context.Context, scope string, workspace string, doc string, baseMtimeMs int64) → (SaveResult) // 待补: SaveResult */
    MemoSave(scope: string, workspace: string, doc: string, baseMtimeMs: number): Promise<unknown>;
    MemoSaveImage(scope: string, workspace: string, dataURL: string): Promise<string>;
    MemoUnwatch(scope: string, workspace: string): Promise<void>;
    MemoWatch(scope: string, workspace: string): Promise<string>;
    MinimizeToTray(): Promise<boolean>;
    MoveEntry(src: string, destDir: string, newName: string): Promise<string>;
    NotifyAttention(beep: boolean): Promise<void>;
    NotifySystemToast(title: string, body: string, payload: string, silent: boolean): Promise<void>;
    OpenAIFloatWindow(root: string): Promise<void>;
    /** @go OpenCaDtDiagnosticSource(entry string, rel string, line int, scalar int, start int, end int, qstart int, qend int) → (*CaDtDiagnosticSource, error) // 待补: CaDtDiagnosticSource */
    OpenCaDtDiagnosticSource(entry: string, rel: string, line: number, scalar: number, start: number, end: number, qstart: number, qend: number): Promise<unknown>;
    OpenDebugConsoleWindow(): Promise<void>;
    OpenDevTools(): Promise<void>;
    OpenDiffWindow(pathA: string, pathB: string): Promise<void>;
    OpenDirInNewWindow(dir: string): Promise<void>;
    /** @go OpenFile(path string, enc string) → (*FileData, error) // 待补: FileData */
    OpenFile(path: string, enc: string): Promise<unknown>;
    OpenFilesDialog(): Promise<string[]>;
    OpenFolderDialog(defaultDir: string): Promise<string>;
    OpenHarnessWindow(): Promise<void>;
    OpenInNewWindows(paths: string[]): Promise<void>;
    OpenLightEditor(path: string): Promise<void>;
    OpenLightView(path: string): Promise<void>;
    OpenLivePreview(path: string): Promise<void>;
    OpenLogDir(): Promise<void>;
    OpenNewWindow(): Promise<void>;
    OpenPluginsDir(): Promise<void>;
    OpenSettingsInMainWindow(pane: string): Promise<void>;
    OpenSettingsOwnerPage(page: string): Promise<void>;
    OpenSettingsWindow(pane: string, row: string): Promise<void>;
    OpenWithDefaultApp(path: string): Promise<void>;
    OpenWorkspaceForConversation(dir: string, sessionID: string): Promise<void>;
    OrchestrationAbortStart(reqJSON: string): Promise<void>;
    /** @go OrchestrationAuthorizeWrite(token string, path string) → (WriteResult, error) // 待补: WriteResult */
    OrchestrationAuthorizeWrite(token: string, path: string): Promise<unknown>;
    /** @go OrchestrationClaimBatch(ctx context.Context, reqJSON string) → (ClaimResponse, error) // 待补: ClaimResponse */
    OrchestrationClaimBatch(reqJSON: string): Promise<unknown>;
    /** @go OrchestrationControl(ctx context.Context, reqJSON string) → (ControlResult, error) // 待补: ControlResult */
    OrchestrationControl(reqJSON: string): Promise<unknown>;
    /** @go OrchestrationCreate(ctx context.Context, reqJSON string) → (CreateResult, error) // 待补: CreateResult */
    OrchestrationCreate(reqJSON: string): Promise<unknown>;
    OrchestrationDelete(id: string): Promise<void>;
    /** @go OrchestrationGet(ctx context.Context, id string) → (*StatusView, error) // 待补: StatusView */
    OrchestrationGet(id: string): Promise<unknown>;
    /** @go OrchestrationList(ctx context.Context) → ([]Summary, error) // 待补: Summary */
    OrchestrationList(): Promise<unknown[]>;
    /** @go OrchestrationPlanPreview(ctx context.Context, reqJSON string) → (PlanPreview, error) // 待补: PlanPreview */
    OrchestrationPlanPreview(reqJSON: string): Promise<unknown>;
    /** @go OrchestrationReport(token string, payloadJSON string) → (ReportResult, error) // 待补: ReportResult */
    OrchestrationReport(token: string, payloadJSON: string): Promise<unknown>;
    OrchestrationReportArbiterUsage(id: string, sessionID: string, generation: number, used: number, window: number): Promise<void>;
    OrchestrationSetArbiter(id: string, sessionID: string, reason: string): Promise<void>;
    /** @go OrchestrationStartBatch(ctx context.Context, reqJSON string) → (StartResponse, error) // 待补: StartResponse */
    OrchestrationStartBatch(reqJSON: string): Promise<unknown>;
    OrchestrationTurnEvent(reqJSON: string): Promise<void>;
    /** @go OrchestrationUserControl(ctx context.Context, reqJSON string) → (ControlResult, error) // 待补: ControlResult */
    OrchestrationUserControl(reqJSON: string): Promise<unknown>;
    /** @go ParseReadingDocx(path string) → (*ReadingDocx, error) // 待补: ReadingDocx */
    ParseReadingDocx(path: string): Promise<unknown>;
    /** @go PatchApply(planID string, files []string, hunks map[string][]int, mode string) → (*PatchApplyResult, error) // 待补: PatchApplyResult */
    PatchApply(planID: string, files: string[], hunks: Record<string, number[]>, mode: string): Promise<unknown>;
    PatchDelete(id: string, root: string): Promise<void>;
    /** @go PatchList(root string, limit int) → ([]PatchMeta, error) // 待补: PatchMeta */
    PatchList(root: string, limit: number): Promise<unknown[]>;
    /** @go PatchParseText(text string) → (*PatchPreview, error) // 待补: PatchPreview */
    PatchParseText(text: string): Promise<unknown>;
    /** @go PatchPreviewFile(path string, root string) → (*PatchPreview, error) // 待补: PatchPreview */
    PatchPreviewFile(path: string, root: string): Promise<unknown>;
    /** @go PatchPreviewText(text string, root string) → (*PatchPreview, error) // 待补: PatchPreview */
    PatchPreviewText(text: string, root: string): Promise<unknown>;
    PatchReadText(path: string): Promise<string>;
    /** @go PatchRepreview(planID string, allowOffset bool, ignoreWhitespace bool) → (*PatchPreview, error) // 待补: PatchPreview */
    PatchRepreview(planID: string, allowOffset: boolean, ignoreWhitespace: boolean): Promise<unknown>;
    /** @go PatchRevert(patchID string, root string, onConflict string) → (*PatchRevertResult, error) // 待补: PatchRevertResult */
    PatchRevert(patchID: string, root: string, onConflict: string): Promise<unknown>;
    /** @go PatchSave(root string, summary string, text string) → (*PatchPreview, error) // 待补: PatchPreview */
    PatchSave(root: string, summary: string, text: string): Promise<unknown>;
    PatchStoreDir(root: string): Promise<string>;
    /** @go PeerRoomCreate(title string, names []string) → (Room, error) // 待补: Room */
    PeerRoomCreate(title: string, names: string[]): Promise<unknown>;
    /** @go PeerRooms() → ([]Room, error) // 待补: Room */
    PeerRooms(): Promise<unknown[]>;
    /** @go PeerSend(s Send) → (Receipt, error) // 待补: Send, Receipt */
    PeerSend(s: unknown): Promise<unknown>;
    /** @go PeerSnapshot(room string, after int64) → (Snapshot, error) // 待补: Snapshot */
    PeerSnapshot(room: string, after: number): Promise<unknown>;
    PeerStop(room: string, id: string): Promise<void>;
    PopOutMemo(scope: string, workspace: string): Promise<void>;
    PopOutSession(sessionID: string, kind: string, workspace: string): Promise<void>;
    PopOutTerminal(termID: string): Promise<void>;
    /** @go PrepareReadingEpub(path string) → (*ReadingEpubBook, error) // 待补: ReadingEpubBook */
    PrepareReadingEpub(path: string): Promise<unknown>;
    /** @go PrepareRun(spec RunSpec) → (*RunWorkspace, error) // 待补: RunSpec, RunWorkspace */
    PrepareRun(spec: unknown): Promise<unknown>;
    QuitApp(): Promise<void>;
    ReadAudioDataURL(path: string): Promise<string>;
    /** @go ReadClipboardFiles() → (ClipboardFiles, error) // 待补: ClipboardFiles */
    ReadClipboardFiles(): Promise<unknown>;
    /** @go ReadDir(path string, limit int) → (*DirListing, error) // 待补: DirListing */
    ReadDir(path: string, limit: number): Promise<unknown>;
    /** @go ReadDirTree(path string, depth int) → (*DirTreeListing, error) // 待补: DirTreeListing */
    ReadDirTree(path: string, depth: number): Promise<unknown>;
    ReadImageAsDataURL(path: string): Promise<string>;
    /** @go ReadImageInfo(path string) → (*Info, error) // 待补: Info */
    ReadImageInfo(path: string): Promise<unknown>;
    ReadPluginAsset(id: string, relPath: string): Promise<string>;
    ReadPreviewFileBase64(path: string): Promise<string>;
    /** @go ReadReadingEpubChapter(epubID string, index int) → (*ReadingEpubChapter, error) // 待补: ReadingEpubChapter */
    ReadReadingEpubChapter(epubID: string, index: number): Promise<unknown>;
    ReadVideoAsDataURL(path: string): Promise<string>;
    RegisterEventOwner(kind: string, id: string): Promise<void>;
    RegisterPreviewRoot(dir: string): Promise<string>;
    RenameEntry(path: string, newName: string): Promise<string>;
    ResetGlobalHotkeys(): Promise<HotkeyView | null>;
    /** @go ResolveRunShell(kind string) → (*RunShellInfo, error) // 待补: RunShellInfo */
    ResolveRunShell(kind: string): Promise<unknown>;
    ResolveSessionWorkspace(id: string): Promise<string>;
    RestoreEntry(path: string): Promise<void>;
    /** @go RunCommandSync(exe string, args []string, cwd string, timeoutMs int) → (*CommandResult, error) // 待补: CommandResult */
    RunCommandSync(exe: string, args: string[], cwd: string, timeoutMs: number): Promise<unknown>;
    RunEndInput(id: string): Promise<void>;
    RunExec(id: string, exe: string, args: string[], cwd: string, pathPrepend: string, timeoutMs: number): Promise<void>;
    RunInput(id: string, text: string): Promise<void>;
    RunStop(id: string): Promise<void>;
    RunningSessionCount(): Promise<number>;
    SQLClose(id: string): Promise<void>;
    /** @go SQLImport(path string, kind string, encoding string, text string, useText bool) → (SQLImportInfo, error) // 待补: SQLImportInfo */
    SQLImport(path: string, kind: string, encoding: string, text: string, useText: boolean): Promise<unknown>;
    /** @go SQLQuery(id string, query string, limit int) → (SQLResult, error) // 待补: SQLResult */
    SQLQuery(id: string, query: string, limit: number): Promise<unknown>;
    /** @go SandboxRevoke(root string) → (*GrantState, error) // 待补: GrantState */
    SandboxRevoke(root: string): Promise<unknown>;
    /** @go SandboxScan(root string) → (*GrantState, error) // 待补: GrantState */
    SandboxScan(root: string): Promise<unknown>;
    SaveDataURL(path: string, dataURL: string): Promise<void>;
    SaveFile(path: string, content: string, eol: string, hasBom: boolean, enc: string): Promise<void>;
    SaveFileAtomic(path: string, content: string, eol: string, hasBom: boolean, enc: string): Promise<void>;
    /** @go SaveFileChecked(path string, content string, eol string, hasBom bool, enc string, expectMtime string) → (*SaveFileResult, error) // 待补: SaveFileResult */
    SaveFileChecked(path: string, content: string, eol: string, hasBom: boolean, enc: string, expectMtime: string): Promise<unknown>;
    SaveFileDialog(defaultName: string): Promise<string>;
    SaveHttpCollection(payload: string): Promise<string>;
    SaveScreenCaptureSettings(saveDir: string, copyOnSave: boolean, includeCursor: boolean, rememberSelection: boolean, ocrChoice: string): Promise<CaptureSettingsView | null>;
    /** @go ScanReadingRoot(root string, opts ReadingScanOptions) → (*ReadingScan, error) // 待补: ReadingScanOptions, ReadingScan */
    ScanReadingRoot(root: string, opts: unknown): Promise<unknown>;
    ScreenCaptureClaim(): Promise<string>;
    ScreenCaptureDelay(seconds: number): Promise<void>;
    ScreenCaptureDismiss(): Promise<void>;
    ScreenCaptureFinish(dataURL: string, action: string, hint: string): Promise<CaptureFinishResult | null>;
    ScreenCaptureOCR(dataURL: string): Promise<void>;
    ScreenCaptureOCRText(token: string): Promise<string>;
    ScreenCaptureOpenInApp(dataURL: string): Promise<void>;
    ScreenCapturePin(dataURL: string, x: number, y: number, width: number, height: number): Promise<void>;
    ScreenCapturePinCopy(): Promise<void>;
    ScreenCapturePinReady(): Promise<void>;
    ScreenCapturePinSave(): Promise<CaptureFinishResult | null>;
    ScreenCapturePinZoom(factor: number): Promise<void>;
    ScreenCaptureProgress(stage: string): Promise<string>;
    ScreenCaptureRegionAt(x: number, y: number): Promise<CaptureRegion | null>;
    ScreenCaptureRelease(): Promise<void>;
    ScreenCaptureReleaseImage(token: string): Promise<void>;
    ScreenCaptureRememberSelection(x: number, y: number, width: number, height: number): Promise<void>;
    ScreenCaptureStart(): Promise<void>;
    ScreenCaptureToAI(dataURL: string): Promise<void>;
    /** @go SearchReadingBook(requestID string, root string, query string, opts ReadingSearchOptions) → (*ReadingSearchResult, error) // 待补: ReadingSearchOptions, ReadingSearchResult */
    SearchReadingBook(requestID: string, root: string, query: string, opts: unknown): Promise<unknown>;
    /** @go SearchWorkspace(root string, query string, caseSensitive bool, maxResults int) → (*SearchResult, error) // 待补: SearchResult */
    SearchWorkspace(root: string, query: string, caseSensitive: boolean, maxResults: number): Promise<unknown>;
    /** @go SearchWorkspaceAdvanced(root string, query string, opts SearchOptions) → (*SearchResult, error) // 待补: SearchOptions, SearchResult */
    SearchWorkspaceAdvanced(root: string, query: string, opts: unknown): Promise<unknown>;
    /** @go SearchWorkspaceFiltered(root string, query string, caseSensitive bool, maxResults int, pattern string) → (*SearchResult, error) // 待补: SearchResult */
    SearchWorkspaceFiltered(root: string, query: string, caseSensitive: boolean, maxResults: number, pattern: string): Promise<unknown>;
    /** @go SearchWorkspaceFuzzy(root string, query string, caseSensitive bool, maxResults int) → (*SearchResult, error) // 待补: SearchResult */
    SearchWorkspaceFuzzy(root: string, query: string, caseSensitive: boolean, maxResults: number): Promise<unknown>;
    SendHttpRequest(req: string): Promise<string>;
    SetAIRunning(running: boolean): Promise<void>;
    SetAgentSkill(enabled: boolean): Promise<void>;
    /** @go SetAutoStart(on bool) → (State, error) // 待补: State */
    SetAutoStart(on: boolean): Promise<unknown>;
    SetCloseAction(action: string): Promise<void>;
    SetContextMenu(enabled: boolean): Promise<void>;
    SetDataSource(source: string): Promise<void>;
    SetDeveloperMode(enabled: boolean): Promise<void>;
    SetDirty(dirty: boolean): Promise<void>;
    SetEnvVarEncrypted(on: boolean): Promise<void>;
    /** @go SetEnvVars(inputs []EnvVarInput) → (error) // 待补: EnvVarInput */
    SetEnvVars(inputs: unknown[]): Promise<void>;
    SetFileAssociation(enabled: boolean): Promise<void>;
    SetGlobalHotkey(action: string, accel: string): Promise<HotkeyView | null>;
    SetGlobalHotkeysEnabled(enabled: boolean): Promise<HotkeyView | null>;
    SetOnboarding(mode: string): Promise<void>;
    SetOpenMode(mode: string): Promise<void>;
    SetPathRegistered(enabled: boolean): Promise<void>;
    SetPluginEnabled(id: string, enabled: boolean): Promise<void>;
    SetPluginsPathMode(mode: string): Promise<void>;
    SetSingleFileLaunchMode(mode: string): Promise<void>;
    SetWindowBg(r: number, g: number, b: number): Promise<void>;
    SetWindowCollapsed(collapsed: boolean): Promise<void>;
    SettingsCloseLedger(generation: string, revision: number, present: boolean): Promise<boolean>;
    SettingsDirectoryReceipt(id: string, stage: string): Promise<boolean>;
    /** @go SettingsOwnerAction(ctx context.Context, action string, generation string, requestID string) → (SettingsOwnerActionResult, error) // 待补: SettingsOwnerActionResult */
    SettingsOwnerAction(action: string, generation: string, requestID: string): Promise<unknown>;
    /** @go SettingsOwnerActionClaim(ctx context.Context, ticket string, sessionID string, sessionRoot string) → (SettingsOwnerActionClaimResult, error) // 待补: SettingsOwnerActionClaimResult */
    SettingsOwnerActionClaim(ticket: string, sessionID: string, sessionRoot: string): Promise<unknown>;
    SettingsOwnerActionResult(ticket: string, status: string, message: string): Promise<boolean>;
    SettingsOwnerPageReceipt(id: string, status: string): Promise<boolean>;
    SettingsSaveVote(id: string, status: string): Promise<boolean>;
    SettingsWindowFirstPaint(): Promise<void>;
    ShowInFolder(path: string): Promise<void>;
    ShowOpenFileDialog(title: string, filter: string): Promise<string>;
    ShowSaveFileDialog(title: string, defaultName: string, filter: string): Promise<string>;
    StartCommand(id: string, exe: string, args: string[], cwd: string): Promise<void>;
    /** @go StartTimer(mode string, seconds int, label string) → (StartResult, error) // 待补: StartResult */
    StartTimer(mode: string, seconds: number, label: string): Promise<unknown>;
    StopCommand(id: string): Promise<void>;
    /** @go StopTimer(id string) → (StopResult, error) // 待补: StopResult */
    StopTimer(id: string): Promise<unknown>;
    /** @go StorageClear(ids []string, workspaceRoot string) → (ClearReport, error) // 待补: ClearReport */
    StorageClear(ids: string[], workspaceRoot: string): Promise<unknown>;
    /** @go StorageClearPlanFiles(workspaceRoot string, items []PlanFileRef) → ([]PlanClearResult, error) // 待补: PlanFileRef, PlanClearResult */
    StorageClearPlanFiles(workspaceRoot: string, items: unknown[]): Promise<unknown[]>;
    StorageReadPlanFile(workspaceRoot: string, name: string, mtimeMs: number): Promise<string>;
    /** @go StorageScan(workspaceRoot string) → (Report, error) // 待补: Report */
    StorageScan(workspaceRoot: string): Promise<unknown>;
    /** @go StorageScanPlanFiles(workspaceRoot string) → ([]PlanFileInfo, error) // 待补: PlanFileInfo */
    StorageScanPlanFiles(workspaceRoot: string): Promise<unknown[]>;
    StructureDir(dir: string): Promise<string>;
    SuggestCopyName(dir: string, name: string, isDir: boolean): Promise<string>;
    /** @go SuggestReadingBooks(workspace string, limit int) → ([]ReadingBookSuggestion) // 待补: ReadingBookSuggestion */
    SuggestReadingBooks(workspace: string, limit: number): Promise<unknown[]>;
    TermClose(id: string): Promise<void>;
    TermCreate(cols: number, rows: number, shell: string, cwd: string): Promise<Record<string, string>>;
    /** @go TermList() → ([]TermInfo) // 待补: TermInfo */
    TermList(): Promise<unknown[]>;
    /** @go TermRead(id string, maxChars int, since int) → (*TermReadResult, error) // 待补: TermReadResult */
    TermRead(id: string, maxChars: number, since: number): Promise<unknown>;
    TermResize(id: string, cols: number, rows: number): Promise<void>;
    TermShells(): Promise<Record<string, string>[]>;
    TermWrite(id: string, data: string): Promise<void>;
    /** @go ToolsConfigAddBridge(name string) → (map[string]interface{}, error) */
    ToolsConfigAddBridge(name: string): Promise<Record<string, unknown>>;
    /** @go ToolsConfigAddPreset(presetID string, apiKey string, slots []string) → (map[string]interface{}, error) */
    ToolsConfigAddPreset(presetID: string, apiKey: string, slots: string[]): Promise<Record<string, unknown>>;
    ToolsConfigClearSourceEnvSecret(sourceID: string, envKey: string): Promise<void>;
    ToolsConfigClearSourceToken(sourceID: string): Promise<void>;
    /** @go ToolsConfigGetV2() → (map[string]interface{}, error) */
    ToolsConfigGetV2(): Promise<Record<string, unknown>>;
    /** @go ToolsConfigOAuthBegin(sourceID string) → (map[string]interface{}, error) */
    ToolsConfigOAuthBegin(sourceID: string): Promise<Record<string, unknown>>;
    /** @go ToolsConfigOAuthFinish(sourceID string, flowID string) → (map[string]interface{}, error) */
    ToolsConfigOAuthFinish(sourceID: string, flowID: string): Promise<Record<string, unknown>>;
    /** @go ToolsConfigOAuthRefresh(sourceID string) → (map[string]interface{}, error) */
    ToolsConfigOAuthRefresh(sourceID: string): Promise<Record<string, unknown>>;
    /** @go ToolsConfigPatchV2(patchJSON string) → (map[string]interface{}, error) */
    ToolsConfigPatchV2(patchJSON: string): Promise<Record<string, unknown>>;
    /** @go ToolsConfigSaveBridge(sourceID string, content string) → (map[string]interface{}, error) */
    ToolsConfigSaveBridge(sourceID: string, content: string): Promise<Record<string, unknown>>;
    ToolsConfigSetSourceEnvSecret(sourceID: string, envKey: string, value: string): Promise<void>;
    ToolsConfigSetSourceToken(sourceID: string, token: string): Promise<void>;
    ToolsConfigValidateV2(configJSON: string): Promise<void>;
    /** @go ToolsPresetCatalogCached() → (*Blob, error) // 待补: Blob */
    ToolsPresetCatalogCached(): Promise<unknown>;
    ToolsPresetCatalogReset(): Promise<void>;
    /** @go ToolsPresetCatalogSync(rawURL string) → (*Blob, error) // 待补: Blob */
    ToolsPresetCatalogSync(rawURL: string): Promise<unknown>;
    UnregisterEventOwner(kind: string, id: string): Promise<void>;
    UnwatchAll(): Promise<void>;
    UnwatchWipeguardRoot(root: string): Promise<void>;
    UnwatchWorkspace(): Promise<void>;
    UnwatchWorkspaceFor(owner: string): Promise<void>;
    UpdatePluginFromUrl(id: string, rawUrl: string): Promise<PluginInfo | null>;
    WatchEditorDirectories(dirs: string[]): Promise<void>;
    WatchGitRoot(root: string): Promise<void>;
    WatchWipeguardRoot(root: string): Promise<void>;
    WatchWorkspace(root: string): Promise<void>;
    WatchWorkspaceFor(owner: string, root: string): Promise<void>;
    /** @go WebFetch(rawURL string, maxChars int, timeoutMs int) → (map[string]interface{}, error) */
    WebFetch(rawURL: string, maxChars: number, timeoutMs: number): Promise<Record<string, unknown>>;
    /** @go WebFetchImage(rawURL string, timeoutMs int) → (map[string]interface{}, error) */
    WebFetchImage(rawURL: string, timeoutMs: number): Promise<Record<string, unknown>>;
    /** @go WebMTTranslate(text string, targetLang string, sourceLang string, engine string) → (webmt.Result, error) // 待补: Result */
    WebMTTranslate(text: string, targetLang: string, sourceLang: string, engine: string): Promise<unknown>;
    /** @go WebSearch(query string, maxResults int, timeoutMs int, useSystemProxy bool) → (map[string]interface{}, error) */
    WebSearch(query: string, maxResults: number, timeoutMs: number, useSystemProxy: boolean): Promise<Record<string, unknown>>;
    WindowActivate(): Promise<void>;
    WindowFocusByName(name: string): Promise<boolean>;
    WindowList(): Promise<Record<string, string>[]>;
    WindowRegister(workspace: string, seq: number): Promise<void>;
    WindowReuseForSession(workspace: string, sessionID: string): Promise<string>;
    WindowReuseResult(reqID: string, status: string): Promise<void>;
    WindowRoutesReady(): Promise<void>;
    WipeGuardAlarm(level: string, reason: string, detail: string): Promise<void>;
    /** @go WipeGuardBackup(call BackupCall) → (BackupResult, error) // 待补: BackupCall, BackupResult */
    WipeGuardBackup(call: unknown): Promise<unknown>;
    WipeGuardClear(): Promise<void>;
    /** @go WipeGuardCompare(before Fingerprint, after Fingerprint) → (Verdict) // 待补: Fingerprint, Verdict */
    WipeGuardCompare(before: unknown, after: unknown): Promise<unknown>;
    /** @go WipeGuardConfigure(settings Settings) → () // 待补: Settings */
    WipeGuardConfigure(settings: unknown): Promise<void>;
    /** @go WipeGuardFingerprint(ws string) → (Fingerprint) // 待补: Fingerprint */
    WipeGuardFingerprint(ws: string): Promise<unknown>;
    /** @go WipeGuardList(ws string) → ([]IndexRow, error) // 待补: IndexRow */
    WipeGuardList(ws: string): Promise<unknown[]>;
    WipeGuardRestore(entryID: string, ws: string): Promise<string>;
    /** @go WipeGuardSnapshot(ws string) → (SnapshotResult, error) // 待补: SnapshotResult */
    WipeGuardSnapshot(ws: string): Promise<unknown>;
    /** @go WipeGuardSnapshotList(ws string) → ([]SnapshotEntry, error) // 待补: SnapshotEntry */
    WipeGuardSnapshotList(ws: string): Promise<unknown[]>;
    WipeGuardSnapshotRestore(ws: string, name: string): Promise<string>;
    /** @go WipeGuardStatus(ws string) → (ModeInfo) // 待补: ModeInfo */
    WipeGuardStatus(ws: string): Promise<unknown>;
    /** @go WorkspaceApplyDataMove(ctx context.Context, ticket string) → (workspaceprofile.Profile, error) // 待补: Profile */
    WorkspaceApplyDataMove(ticket: string): Promise<unknown>;
    /** @go WorkspaceApplyImport(ctx context.Context, ticket string) → (workspaceprofile.DataImportResult, error) // 待补: DataImportResult */
    WorkspaceApplyImport(ticket: string): Promise<unknown>;
    /** @go WorkspaceApplyRestoreData(ctx context.Context, ticket string, draft workspaceprofile.SaveRequest) → (workspaceprofile.DataImportResult, error) // 待补: SaveRequest, DataImportResult */
    WorkspaceApplyRestoreData(ticket: string, draft: unknown): Promise<unknown>;
    /** @go WorkspaceBrowseFolder(ctx context.Context, ref workspaceprofile.Reference, revision int, limit int) → (workspaceprofile.BrowsePage, error) // 待补: Reference, BrowsePage */
    WorkspaceBrowseFolder(ref: unknown, revision: number, limit: number): Promise<unknown>;
    WorkspaceCancelDataMove(ticket: string): Promise<void>;
    WorkspaceChooseDataMove(ticket: string, decision: string): Promise<void>;
    /** @go WorkspaceDataDelete(ctx context.Context, key string) → (workspaceprofile.DataDeleteResult, error) // 待补: DataDeleteResult */
    WorkspaceDataDelete(key: string): Promise<unknown>;
    /** @go WorkspaceDataOverview(ctx context.Context) → (workspaceprofile.WorkspaceDataOverview, error) // 待补: WorkspaceDataOverview */
    WorkspaceDataOverview(): Promise<unknown>;
    /** @go WorkspaceDataRoots(ctx context.Context, workspace string) → (workspaceprofile.DataRoots, error) // 待补: DataRoots */
    WorkspaceDataRoots(workspace: string): Promise<unknown>;
    /** @go WorkspaceDiscoverData(ctx context.Context, workspace string) → ([]workspaceprofile.RetiredDataCandidate, error) // 待补: RetiredDataCandidate */
    WorkspaceDiscoverData(workspace: string): Promise<unknown[]>;
    /** @go WorkspaceMap(ctx context.Context, req fileio.MapRequest) → (any, error) // 待补: MapRequest */
    WorkspaceMap(req: unknown): Promise<unknown>;
    WorkspaceMarkOpened(dir: string): Promise<boolean>;
    /** @go WorkspacePrepareDataMove(ctx context.Context, id string, revision int, location string) → (workspaceprofile.DataMovePreview, error) // 待补: DataMovePreview */
    WorkspacePrepareDataMove(id: string, revision: number, location: string): Promise<unknown>;
    /** @go WorkspacePrepareImport(ctx context.Context, targetID string, targetRevision int, sourceKind string, sourceID string) → (workspaceprofile.DataImportPreview, error) // 待补: DataImportPreview */
    WorkspacePrepareImport(targetID: string, targetRevision: number, sourceKind: string, sourceID: string): Promise<unknown>;
    /** @go WorkspacePrepareProfileDataMove(ctx context.Context, draft workspaceprofile.SaveRequest, location string) → (workspaceprofile.DataMovePreview, error) // 待补: SaveRequest, DataMovePreview */
    WorkspacePrepareProfileDataMove(draft: unknown, location: string): Promise<unknown>;
    /** @go WorkspacePrepareRestoreData(ctx context.Context, draft workspaceprofile.SaveRequest, sourceKind string, sourceID string, relink bool) → (workspaceprofile.DataImportPreview, error) // 待补: SaveRequest, DataImportPreview */
    WorkspacePrepareRestoreData(draft: unknown, sourceKind: string, sourceID: string, relink: boolean): Promise<unknown>;
    /** @go WorkspacePreviewFile(ctx context.Context, ref workspaceprofile.Reference, revision int, limit int) → (workspaceprofile.MemberText, error) // 待补: Reference, MemberText */
    WorkspacePreviewFile(ref: unknown, revision: number, limit: number): Promise<unknown>;
    /** @go WorkspaceProfiles(ctx context.Context) → ([]workspaceprofile.Profile, error) // 待补: Profile */
    WorkspaceProfiles(): Promise<unknown[]>;
    WorkspaceRemoveProfile(id: string, revision: number): Promise<void>;
    /** @go WorkspaceRepoOwnership(ctx context.Context, workspaceId string, revision int) → (workspaceprofile.RepoOwnershipReply, error) // 待补: RepoOwnershipReply */
    WorkspaceRepoOwnership(workspaceId: string, revision: number): Promise<unknown>;
    /** @go WorkspaceSaveProfile(ctx context.Context, draft workspaceprofile.SaveRequest) → (workspaceprofile.Profile, error) // 待补: SaveRequest, Profile */
    WorkspaceSaveProfile(draft: unknown): Promise<unknown>;
    /** @go WorkspaceSaveProfileWithDataMove(ctx context.Context, draft workspaceprofile.SaveRequest, ticket string) → (workspaceprofile.Profile, error) // 待补: SaveRequest, Profile */
    WorkspaceSaveProfileWithDataMove(draft: unknown, ticket: string): Promise<unknown>;
    /** @go WorkspaceSearchLiteral(ctx context.Context, request workspaceprofile.WorkspaceSearchRequest) → (workspaceprofile.WorkspaceSearchReply, error) // 待补: WorkspaceSearchRequest, WorkspaceSearchReply */
    WorkspaceSearchLiteral(request: unknown): Promise<unknown>;
    /** @go WorkspaceWatchMembers(ctx context.Context, epoch int, requests []workspaceprofile.WatchRequest) → ([]string) // 待补: WatchRequest */
    WorkspaceWatchMembers(epoch: number, requests: unknown[]): Promise<string[]>;
    WriteBoundaryCheck(rootsJSON: string, path: string): Promise<string>;
}

export type BackendMethod = keyof Backend;
