// ai-gen-tool.ts：生图 / 视频工具的执行体（generate_image / generate_video / check_gen）。
//
// v3：条目不再来自 genModels，而是能力槽（image / video）的有序后端列表。执行流程
// 与其它能力一致：model 点名起点 → 链级审批一次 → autoFallback 沿列表切换 →
// 同步后端拿 files / 异步后端拿 jobId（ai-gen-jobs 轮询并唤醒会话）。
import {aiTextOf, aiNormalizeImage, AI_IMAGE_MAX_BASE64} from '../core/ai-constants.ts';
import {externalErrorSwitchable} from '../tools/ai-external-tools.ts';
import {normalizeAppMessage} from '../security/ai-app-message.ts';
import type {AIAppConfig, AIPathFn} from '../core/ai-contract-types.ts';
import type {SessionLike} from '../session/ai-session-normalize.ts';

/** 生图 / 视频的类目人话（响应文案与审批卡共用）。 */
export function genKindLabel(kind: string) {
    return kind === 'video' ? '视频' : '图片';
}

type GenBackendLike = Record<string, any>;

export type AIGenToolDeps = {
    /** 会话根（产物保存位置 + 展示基准）。 */
    scopeRootOf: (session: SessionLike) => string;
    sessionById: (id: string) => SessionLike | null;
    /** 会话的模型条目（回传评审要看它的 modalities）。 */
    modelEntryOf: (session: SessionLike) => {modalities?: {image?: boolean}} | null;
    /** 能力槽可用后端与 autoFallback。 */
    capabilityChain: (capability: string) => {backends: GenBackendLike[]; autoFallback: boolean};
    /** 链级审批（空串 = 放行）。 */
    approveCapabilityChain: (capability: string, backends: GenBackendLike[], ctx: any) => Promise<string>;
    /** 生成任务提交 / 同步执行 / 查询。 */
    jobs: {
        runOrSubmit: (kind: string, workspace: string, sessionId: unknown, backend: GenBackendLike, params: GenBackendLike, toolMessage: unknown) => Promise<Record<string, any>>;
        check: (jobId: string) => Record<string, any> | null;
    };
    /** 把图片消息排到工具批次结束后再落盘。 */
    queueImage: (session: SessionLike, message: Record<string, unknown>) => void;
    /** 刷新工具卡。 */
    refreshTool: (session: SessionLike, toolMessage: unknown) => void;
    /** 读本地图片为 Data URL。 */
    readImageDataURL: (path: string) => Promise<string>;
    /** 本地图片读取的授权链。 */
    readPathWithApproval: (ctx: unknown, toolName: string, path: unknown) => Promise<{ok: boolean; path: string; message?: string}>;
    /** 活动留痕。 */
    logActivity: (route: string, name: string, data: Record<string, unknown>) => void;
    /** 根会话 id（子代理里查父会话的任务）。 */
    rootSessionIdOf: (session: SessionLike) => string;
    /** 随机种子（真实现 ai-gen-model 的 randomGenSeed 已删除，这里保留注入以便测试）。 */
    randomSeed?: () => number;
    /** 配置活引用（只用于路径规则匹配）。 */
    getConfig?: () => AIAppConfig;
    pathKey?: AIPathFn<'aiPathKey'>;
};

function dataURLBytes(dataURL: unknown) {
    const raw = String(dataURL || '');
    const idx = raw.indexOf('base64,');
    if (idx < 0) return 0;
    return Math.floor((raw.length - idx - 7) * 0.75);
}

export function createAIGenTool(deps: AIGenToolDeps) {
    function randomSeed() {
        return typeof deps.randomSeed === 'function' ? deps.randomSeed() : Math.floor(Math.random() * 0x7fffffff);
    }

    // review: true 时把首张生成图回传对话（仅多模态输入模型有意义）。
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

    // 参考图解析：URL 原样透传（由后端拉取），本地图走读授权链后传绝对路径（桥自己读文件）。
    // 只做存在性 / 大小 / 类型校验，不把图片内容搬进请求体。
    async function resolveReferences(ctx: any, raw: any) {
        const list = Array.isArray(raw) ? raw : (raw == null || raw === '' ? [] : [raw]);
        if (!list.length) return {ok: true, labels: [], values: []};
        if (list.length > 5) {
            return {ok: false, message: '参考图至多 5 张（当前 ' + list.length + ' 张）。请挑最关键的几张重试。'};
        }
        const labels: string[] = [];
        const values: string[] = [];
        for (const item of list) {
            const value = aiTextOf(item).trim();
            if (!value) continue;
            if (/^https?:\/\//i.test(value)) {
                labels.push(value);
                values.push(value);
                continue;
            }
            const resolved = await deps.readPathWithApproval(ctx, 'generate_image', value);
            if (!resolved.ok) return {ok: false, message: resolved.message};
            let dataURL = '';
            try {
                dataURL = await deps.readImageDataURL(resolved.path);
            } catch (e: any) {
                return {ok: false, message: '读取参考图失败：' + resolved.path + '（' + ((e && e.message) || e) + '）'};
            }
            const bytes = dataURLBytes(dataURL);
            if (bytes > 4 << 20) {
                return {ok: false, message: '参考图「' + resolved.path + '」约 ' + (bytes / (1 << 20)).toFixed(1) + 'MB，超过单张 4MB 上限'};
            }
            labels.push(resolved.path);
            values.push(resolved.path);
        }
        return {ok: true, labels, values};
    }

    /** generate_image / generate_video 的执行体。 */
    async function runGenerateTool(kind: string, input: any, ctx: any) {
        const toolName = kind === 'video' ? 'generate_video' : 'generate_image';
        const session = ctx && ctx.session;
        const workspace = deps.scopeRootOf(ctx && ctx.session);
        if (!workspace) throw new Error('当前没有工作区，无法保存生成产物');
        const chain = deps.capabilityChain(kind);
        const backends = chain.backends || [];
        if (!backends.length) {
            throw new Error('没有可用的' + genKindLabel(kind) + '后端（应用页面 → 外部工具）');
        }
        const modelRef = aiTextOf(input.model).trim();
        let start = 0;
        if (modelRef) {
            const index = backends.findIndex((backend) => backend.name === modelRef);
            if (index < 0) {
                throw new Error('未找到' + genKindLabel(kind) + '后端「' + modelRef + '」；可用：' + backends.map((b) => b.name).join('、'));
            }
            start = index;
        }
        const refList = (Array.isArray(input.reference) ? input.reference : (input.reference == null ? [] : [input.reference]))
            .filter((item: any) => aiTextOf(item).trim() !== '');
        let refs: any = {ok: true, labels: [], values: []};
        if (refList.length) {
            if (kind !== 'image') throw new Error('generate_video 不支持参考图');
            refs = await resolveReferences(ctx, refList);
            if (!refs.ok) throw new Error(refs.message);
        }
        const approval = await deps.approveCapabilityChain(kind, backends.slice(start), ctx);
        if (approval) return approval;
        const seedRaw = input.seed;
        const seed = seedRaw === undefined || seedRaw === null || seedRaw === '' ? randomSeed() : Number(seedRaw);
        const params: any = {
            prompt: aiTextOf(input.prompt),
            size: aiTextOf(input.size) || (kind === 'image' ? '1024x1024' : ''),
            n: Math.max(1, Math.round(Number(input.n) || 1)),
            seed: Number.isFinite(seed) ? Math.max(0, Math.floor(seed)) : randomSeed(),
            outputPath: aiTextOf(input.outputPath),
            reference: refs.values,
        };
        const failures: string[] = [];
        const notes: string[] = [];
        for (let i = start; i < backends.length; i++) {
            const backend = backends[i];
            try {
                deps.logActivity('ai', toolName, {
                    backend: backend.name,
                    promptLen: params.prompt.length,
                    size: params.size || '',
                    seed: params.seed,
                    refCount: refs.labels.length || undefined,
                    output: params.outputPath || '',
                });
                const outcome = await deps.jobs.runOrSubmit(kind, workspace, session && session.id, backend, params, ctx.toolMessage);
                if (!outcome || outcome.ok === false) {
                    if (outcome && outcome.denied) return outcome.message || '用户未允许生成';
                    throw new Error((outcome && outcome.message) || '生成失败');
                }
                if (outcome.jobId) {
                    return notes.join('') + '已提交' + genKindLabel(kind) + '生成任务（' + backend.name + '）。\n任务 id：' + outcome.jobId +
                        '\n完成后会自动通知本会话；期间可用 check_gen(jobId="' + outcome.jobId + '") 查询进度。';
                }
                const files = Array.isArray(outcome.files) ? outcome.files : [];
                if (!files.length) return notes.join('') + String(outcome.text || '已执行生成请求，但没有返回产物路径');
                if (ctx.toolMessage) {
                    ctx.toolMessage.gen = {
                        jobId: '', kind, entryName: backend.name, status: 'done',
                        progressText: '已完成', error: '', files,
                    };
                    const owner = deps.sessionById(session.id);
                    if (owner) deps.refreshTool(owner, ctx.toolMessage);
                }
                let reviewNote = '';
                if (input.review === true && kind === 'image') {
                    try {
                        reviewNote = await reviewImages(session, files);
                    } catch (e: any) {
                        reviewNote = '图片回传失败：' + ((e && e.message) || e);
                    }
                }
                const lines = files.map((file: any) => '- ' + file.path + '（' + file.mime + '，' + file.bytes + ' 字节）').join('\n');
                return notes.join('') + '已生成 ' + files.length + ' 个产物（' + backend.name +
                    (refs.labels.length ? ' · 参考图 ' + refs.labels.length + ' 张' : '') +
                    ' · seed=' + params.seed + '）：\n' + lines +
                    (reviewNote ? '\n' + reviewNote : '') +
                    '\n可在回复中用 Markdown 图片语法向用户展示产物。';
            } catch (e: any) {
                const message = String((e && e.message) || e);
                failures.push(backend.name + '：' + message);
                if (!chain.autoFallback || i === backends.length - 1 || !externalErrorSwitchable(message)) {
                    throw new Error(failures.length > 1 ? '所有后端均失败：\n- ' + failures.join('\n- ') : message);
                }
                notes.push('第 ' + (i + 1) + ' 个后端「' + backend.name + '」失败（' + message + '），已改用下一个\n\n');
            }
        }
        throw new Error('所有后端均失败：\n- ' + failures.join('\n- '));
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
