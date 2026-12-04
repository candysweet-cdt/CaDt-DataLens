// ai-gen-tool.ts：生图 / 视频工具的执行体（generate_image / generate_video / check_gen）。
//
// 2026-12-03 依赖倒置「按分节搬」第 4 例（原 ai-panel.js:7896-8111 与 check_gen 分支）。
// 搬的是**一段没有状态的流程**：参数归一 → 审批 → 提交/等待 → 回传。没有容器，只有接线，
// 所以这里的目标不是「状态自持」而是「把 200 行判定逻辑从闭包里拿出来，能单独测」。
//
// 边界（AGENTS.md 的插桩红线）：`executeToolInner` 的 switch 与插桩顺序**留在主文件**，
// 本模块只提供 `runGenerateTool` / `checkGen` 两个纯执行体，由宿主 case 转发。
//
// 安全语义（改动按「安全行为变化」评审批）：
//   · 审批按**写工具**档（`kind: 'write'`）：read / edit 弹卡、auto / full 直发；
//     项目规则 `Write(generate_image)` 可覆写；
//   · prompt 与参考图会**发往用户配置的外部服务商、可能产生费用**，参考图清单写进审批卡
//     （单行文本，本地图显示绝对路径、远程图显示 URL），让用户在批准那一刻看清外传了什么；
//   · 参考图任何一张失败 → 整单失败，绝不静默丢图。
import {
    classifyGenRef, dataURLBytes, GEN_REF_BYTES_LIMIT, GEN_REF_LIMIT, genModelByRef,
    isAsyncGenModel, normalizeGenSnapshot, randomGenSeed,
} from './ai-gen-model.ts';
import {aiTextOf, aiNormalizeImage, AI_IMAGE_MAX_BASE64} from '../core/ai-constants.ts';
import {normalizeAppMessage} from '../security/ai-app-message.ts';
import {decidePermission} from '../security/ai-permissions.ts';
import type {AIAppConfig, AIPathFn} from '../core/ai-contract-types.ts';
import type {SessionLike} from '../session/ai-session-normalize.ts';

/** decidePermission 输入里的规则表形状（真源 security/ai-permissions.ts，未导出，从函数签名推导）。 */
type PermissionRulesInput = NonNullable<Parameters<typeof decidePermission>[0]>['rules'];

/** 生图 / 视频的类目人话（响应文案与审批卡共用）。 */
export function genKindLabel(kind: string) {
    return kind === 'video' ? '视频' : '图片';
}

/** 生成条目与请求参数的动态字段（归一化函数返回 any，键集合随服务商配置漂移，索引签名兜底）。 */
type GenEntryLike = Record<string, any>;

export type AIGenToolDeps = {
    /** 实时读配置（只取 genModels）。 */
    getConfig: () => AIAppConfig;
    /** 会话根（产物保存位置 + 展示基准）。 */
    scopeRootOf: (session: SessionLike) => string;
    sessionById: (id: string) => SessionLike | null;
    /** 会话的模型条目（回传评审要看它的 modalities）。 */
    modelEntryOf: (session: SessionLike) => Record<string, any>;
    /** 项目权限规则（写入侧；形状即 decidePermission 的 rules 输入）。 */
    projectRules: (force?: boolean) => Promise<PermissionRulesInput>;
    scopeOf: (session: SessionLike) => string;
    /** 会话级命令授权规则（生成请求按 baseURL 匹配）。 */
    commandRulesFor: (session: SessionLike) => unknown;
    /** 匹配一条命令/请求授权规则（结果只做真值判定）。 */
    matchRule: (rules: unknown, subject: string, key: string) => unknown;
    /** 路径键归一（规则匹配用）。 */
    pathKey: AIPathFn<'aiPathKey'>;
    logPermission: (kind: string, subject: string, decision: string, source: string, rule: string) => void;
    /** 弹审批卡（真实现是 requestCommandApproval）。 */
    requestApproval: (session: SessionLike, toolMessage: unknown, info: {command: string; cwd: string; tool: string}) => Promise<{approved?: boolean; cancelled?: boolean} | null>;
    /** 生成任务的提交 / 同步执行 / 查询。 */
    jobs: {
        submit: (workspace: string, sessionId: string, entry: GenEntryLike, params: GenEntryLike, toolMessage: unknown) => Promise<string>;
        runSync: (workspace: string, entry: GenEntryLike, params: GenEntryLike) => Promise<unknown[]>;
        /** 查询结果 {job, snapshot}（形状由 gen-jows 的 checkJob 决定，索引签名兜底）。 */
        check: (jobId: string) => Record<string, any> | null;
    };
    /** 把图片消息排到工具批次结束后再落盘（见主文件的 pendingToolImages 说明）。 */
    queueImage: (session: SessionLike, message: Record<string, unknown>) => void;
    /** 刷新工具卡。 */
    refreshTool: (session: SessionLike, toolMessage: unknown) => void;
    /** 读本地图片为 Data URL（真实现是 backend.ReadImageAsDataURL）。 */
    readImageDataURL: (path: string) => Promise<string>;
    /** 本地图片读取的授权链（与 read_file 同一条）。 */
    readPathWithApproval: (ctx: unknown, toolName: string, path: unknown) => Promise<{ok: boolean; path: string; message?: string}>;
    /** 活动留痕（真实现是 activity.log）。 */
    logActivity: (route: string, name: string, data: Record<string, unknown>) => void;
    /** 根会话 id（子代理里查父会话的任务）。 */
    rootSessionIdOf: (session: SessionLike) => string;
};

export function createAIGenTool(deps: AIGenToolDeps) {
    // review: true 时把首张生成图回传对话（browser_screenshot 同款注入链；仅多模态输入模型有意义）。
    async function reviewImages(session: any, files: any[]) {
        const chatEntry = deps.modelEntryOf(session);
        if (!chatEntry || !chatEntry.modalities || chatEntry.modalities.image !== true) {
            return '当前聊天模型未启用图像输入，已跳过图片回传。';
        }
        const imageFile = (files || []).find((file) => file && file.mime && file.mime.startsWith('image/') && file.bytes <= 6 << 20);
        if (!imageFile) return '没有适合回传的图片（超过 6MB 或非图片产物）。';
        const dataURL = await deps.readImageDataURL(imageFile.path);
        if (!dataURL || dataURL.indexOf('base64,') < 0) throw new Error('读取生成图片失败');
        const b64 = dataURL.slice(dataURL.indexOf('base64,') + 7);
        // 图片过大：跳过回传（保护上下文预算），产物已正常保存——这是有意跳过，不是失败
        if (dataURLBytes(dataURL) > AI_IMAGE_MAX_BASE64) {
            return '生成图较大（约 ' + (dataURLBytes(dataURL) / (1 << 20)).toFixed(1) +
                'MB），已跳过图片回传；产物已正常保存，可用 read_image 查看。';
        }
        const normalized = aiNormalizeImage({mime: imageFile.mime, data: b64, name: '生成图'});
        if (!normalized) throw new Error('生成图片数据无法解析');
        deps.queueImage(session, {
            role: 'user',
            content: '[生成图片（generate_image review 自动附加）]',
            images: [normalized],
            app: normalizeAppMessage({kind: 'app', label: '生成图片', icon: 'image'}),
            ts: Date.now(),
        });
        return '';
    }

    // 参考图解析（图生图 / edits）：元素二选一——http(s) 图片 URL 原样透传（由服务商拉取），
    // 本地图片走 read_file 同一条授权链读成 Data URL。
    // labels = 审批卡与工具卡上给用户看的清单（本地图用绝对路径，重启后仍能现读缩略图）；
    // values = 真正塞进请求体的值（Data URL / URL）。任何一张失败整单失败（不静默丢图）。
    async function resolveReferences(ctx: any, raw: any) {
        const list = Array.isArray(raw) ? raw : (raw == null || raw === '' ? [] : [raw]);
        if (!list.length) return {ok: true, labels: [], values: []};
        if (list.length > GEN_REF_LIMIT) {
            return {ok: false, message: '参考图至多 ' + GEN_REF_LIMIT + ' 张（当前 ' + list.length + ' 张）。请挑最关键的几张重试。'};
        }
        if (typeof deps.readImageDataURL !== 'function') {
            return {ok: false, message: '当前版本不支持读取本地图片（请重新构建或更新应用）。'};
        }
        const labels: string[] = [];
        const values: string[] = [];
        for (const item of list) {
            const ref = classifyGenRef(item);
            if (ref.kind === 'empty') continue;
            if (ref.kind === 'invalid') {
                return {ok: false, message: '参考图只接受 http(s) 图片 URL 或本地图片路径：' + ref.value};
            }
            if (ref.kind === 'url') {
                labels.push(ref.value);
                values.push(ref.value);
                continue;
            }
            const resolved = await deps.readPathWithApproval(ctx, 'generate_image', ref.value);
            if (!resolved.ok) return {ok: false, message: resolved.message};
            let dataURL = '';
            try {
                dataURL = await deps.readImageDataURL(resolved.path);
            } catch (e: any) {
                return {ok: false, message: '读取参考图失败：' + resolved.path + '（' + ((e && e.message) || e) + '）'};
            }
            if (!dataURL || dataURL.indexOf('base64,') < 0) {
                return {ok: false, message: '读取参考图失败：' + resolved.path + '（不是可用的图片数据）'};
            }
            const bytes = dataURLBytes(dataURL);
            if (bytes > GEN_REF_BYTES_LIMIT) {
                return {
                    ok: false,
                    message: '参考图「' + resolved.path + '」约 ' + (bytes / (1 << 20)).toFixed(1) +
                        'MB，超过单张 4MB 上限。请先压缩再重试（不自动压缩，避免构图与画质被悄悄改掉）。',
                };
            }
            labels.push(resolved.path);
            values.push(dataURL);
        }
        return {ok: true, labels, values};
    }

    /** generate_image / generate_video 的执行体。 */
    async function runGenerateTool(kind: string, input: any, ctx: any) {
        const toolName = kind === 'video' ? 'generate_video' : 'generate_image';
        const session = ctx && ctx.session;
        const modelRef = aiTextOf(input.model);
        const config = deps.getConfig() || {};
        const entry = genModelByRef(config.genModels, kind, modelRef);
        if (!entry) {
            throw new Error('没有可用的' + genKindLabel(kind) + '条目' +
                (modelRef ? '：「' + modelRef + '」未找到或未启用' : '（请在 设置 → AI → 生图与视频模型 里配置）'));
        }
        const workspace = deps.scopeRootOf(ctx && ctx.session);
        if (!workspace) throw new Error('当前没有工作区，无法保存生成产物');
        // 参考图（图生图 / edits）：只有配了 editPath 的同步型生图条目能承载。
        // 空白元素先剔掉——否则 reference: "" 这种输入会误触发「未配编辑端点」。
        const refList = (Array.isArray(input.reference)
            ? input.reference
            : (input.reference == null ? [] : [input.reference]))
            .filter((item: any) => classifyGenRef(item).kind !== 'empty');
        let refs: any = {ok: true, labels: [], values: []};
        if (refList.length) {
            if (kind !== 'image') throw new Error('generate_video 暂不支持参考图（服务商形态各家差异大，另行评估）。');
            if (isAsyncGenModel(entry)) {
                throw new Error('该条目是异步型（配了提交/轮询端点），暂不支持参考图：已知的编辑端点均为同步型。');
            }
            if (!entry.editPath) {
                throw new Error('该条目未配置编辑端点（editPath），不支持参考图。' +
                    '请让用户在 设置 → AI → 生图与视频 → 编辑 里填写编辑端点，或换一个配了编辑端点的条目。');
            }
            // multipart 型编辑端点（Qwen-Image / OpenAI 官方 /v1/images/edits）的图片走独立的
            // image 文件字段，不经过请求体模板，所以不要求 {{images}} 占位符。
            if (entry.editFormat !== 'multipart' && !/\{\{\s*images\s*\}\}/.test(entry.bodyTemplate || '')) {
                throw new Error('该条目的请求体模板没有 {{images}} 占位符，参考图进不了请求体；请先补上 {{images}}。');
            }
            refs = await resolveReferences(ctx, refList);
            if (!refs.ok) throw new Error(refs.message);
        }
        // 审批卡 command 是单行文本（.ai-cmd-text 不保留换行）：参考图清单用括号内联，
        // 用户在批准这一刻能看清哪几张图会被外传（本地图显示绝对路径，远程图显示 URL）。
        const refNote = refs.labels.length
            ? '（参考图 ' + refs.labels.length + ' 张：' + refs.labels.join('、') + '）'
            : '';
        const rules = await deps.projectRules(false);
        const sessionRule = session
            ? deps.matchRule(deps.commandRulesFor(session), entry.baseURL, deps.pathKey('生成请求'))
            : null;
        const decision = decidePermission({
            scope: deps.scopeOf(session) as any,
            kind: 'write',
            rules,
            subject: toolName,
            sessionAllow: !!sessionRule,
        });
        deps.logPermission('write', toolName, String(decision.decision || ''), String(decision.source || ''), String(decision.rule || ''));
        if (decision.decision === 'deny') {
            throw new Error('项目权限规则禁止生成（规则 ' + decision.rule + '）');
        }
        if (decision.decision === 'ask') {
            if (!session || !ctx.toolMessage) throw new Error('生成工具缺少会话上下文');
            const brief = aiTextOf(input.prompt).slice(0, 120);
            const answer = await deps.requestApproval(session, ctx.toolMessage, {
                command: toolName + ' · ' + (entry.name || entry.id) + '：' + brief + refNote,
                cwd: '生成请求',
                tool: toolName,
            });
            if (!answer || !answer.approved) {
                return (answer && answer.cancelled)
                    ? '用户已停止生成，未执行。'
                    : '用户未允许' + genKindLabel(kind) + '生成：' + brief;
            }
        }
        // seed 未指定时随机生成并固化到 params：模板放 {{seed}} 就发出随机值，让相同提示词
        // 每次出图不同（不少服务缺省 seed 固定，如 Qwen-Image 会出完全一样的结果）；异步任务
        // submit/poll 共用同一 params，seed 固化后不会在轮询时二次随机。显式 seed 原样尊重。
        const seedRaw = input.seed;
        const seed = seedRaw === undefined || seedRaw === null || seedRaw === '' ? randomGenSeed() : Number(seedRaw);
        const params: any = {
            prompt: aiTextOf(input.prompt),
            // model 必须填服务商模型 id（entry.defaultModel），不是条目内部 id（entry.id）：
            // 请求体模板的 {{model}} 直接发给服务商，填内部 id 会得到 "model is not found"。
            // 条目未配 defaultModel（自定义条目）时回落 entry.id，保持旧行为。
            model: entry.defaultModel || entry.id,
            size: aiTextOf(input.size),
            n: input.n,
            seed: Number.isFinite(seed) ? Math.max(0, Math.floor(seed)) : randomGenSeed(),
            outputPath: aiTextOf(input.outputPath),
            // 参考图的值（Data URL / URL）只进请求体：不落日志、不进模型上下文
            references: refs.values,
        };
        // 留痕：只记条目名与参数摘要（prompt 记长度不记原文），产物计数
        deps.logActivity('ai', toolName, {
            entry: entry.name || entry.id,
            promptLen: params.prompt.length,
            size: params.size || entry.defaultSize || '',
            n: kind === 'image' ? Math.max(1, Math.round(Number(input.n) || entry.defaultN || 1)) : undefined,
            seed: params.seed,
            refCount: refs.labels.length || undefined,
            output: params.outputPath || '',
        });
        // 异步型：提交即返回，完成经信箱唤醒本会话（wakeSessionByGenDone）
        if (isAsyncGenModel(entry)) {
            const jobId = await deps.jobs.submit(workspace, session.id, entry, params, ctx.toolMessage);
            return '已提交' + genKindLabel(kind) + '生成任务（' + (entry.name || entry.id) + '）。\n任务 id：' + jobId +
                '\n完成后会自动通知本会话；期间可用 check_gen(jobId="' + jobId + '") 查询进度。';
        }
        // 同步型：等待完成（Go 侧超时保护），产物落盘后返回清单
        const files = await deps.jobs.runSync(workspace, entry, params);
        if (ctx.toolMessage) {
            ctx.toolMessage.gen = normalizeGenSnapshot({
                kind, entryName: entry.name || entry.id, status: 'done', files, references: refs.labels,
            });
            const owner = deps.sessionById(session.id);
            if (owner) deps.refreshTool(owner, ctx.toolMessage);
        }
        let reviewNote = '';
        if (input.review === true && kind === 'image' && files.length) {
            try {
                reviewNote = await reviewImages(session, files);
            } catch (e: any) {
                reviewNote = '图片回传失败：' + ((e && e.message) || e);
            }
        }
        const lines = files.map((file: any) => '- ' + file.path + '（' + file.mime + '，' + file.bytes + ' 字节）').join('\n');
        return '已生成 ' + files.length + ' 个产物（' + (entry.name || entry.id) +
            (refs.labels.length ? ' · 参考图 ' + refs.labels.length + ' 张（走编辑端点 ' + entry.editPath + '）' : '') +
            ' · seed=' + params.seed + '）：\n' + lines +
            (reviewNote ? '\n' + reviewNote : '') +
            '\n可在回复中用 Markdown 图片语法（![](' + '相对路径)）向用户展示产物。';
    }

    /** check_gen 的执行体：按会话隔离，别的会话的任务查不到。 */
    function checkGen(input: any, ctx: any) {
        const jobId = aiTextOf(input.jobId);
        const hit = deps.jobs.check(jobId);
        if (hit && ctx && ctx.session && hit.job.sessionId &&
            hit.job.sessionId !== ctx.session.id && hit.job.sessionId !== deps.rootSessionIdOf(ctx.session)) {
            return '生成任务 ' + jobId + ' 不属于当前会话，不可查询。';
        }
        if (!hit) {
            return '未找到任务：' + jobId + '（应用重启后任务不保留；请核对 id 或直接告知用户无法追踪）。';
        }
        const s = hit.snapshot;
        const statusText = ({running: '进行中', done: '已完成', failed: '已失败', stopped: '已停止'} as Record<string, string>)[s.status] || s.status;
        let text = '任务 ' + s.jobId + '（' + s.entryName + ' · ' + genKindLabel(s.kind) + '）：' + statusText;
        if (s.status === 'running') text += '\n进度：' + (s.progressText || '—');
        if (s.error) text += '\n失败原因：' + s.error;
        if (s.files && s.files.length) {
            text += '\n产物：\n' + s.files.map((file: any) => '- ' + file.path + '（' + file.mime + '，' + file.bytes + ' 字节）').join('\n');
        }
        if (s.status === 'running') text += '\n可稍后再次 check_gen 查询；完成后会自动通知本会话。';
        return text;
    }

    return {runGenerateTool, checkGen};
}
