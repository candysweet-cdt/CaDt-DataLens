// ai-gen-jobs.ts：生图/视频生成运行时（v3：能力槽后端）。
//
// 一次生成 = 调能力槽绑定的 MCP 后端（通常是 HTTP 工具桥）：
//   · 同步后端：结果里直接带 files，本次返回产物清单；
//   · 异步后端：提交返回 jobId，本模块按 10 s 轮询 <tool>__status，完成时唤醒会话；
// 后端返回的 JSON 文本形如 {ok, text, files, jobId, status}。桥与主程序都不保存任务
// 状态以外的现场；应用重启后运行中任务收敛为失败（与旧行为一致）。
import {aiNowId} from '../core/ai-constants.ts';

type Dict = Record<string, any>;

const GEN_MAX_JOBS = 16;
const GEN_MAX_PER_SESSION = 4;
const GEN_POLL_MS = 10000;
const GEN_MAX_WAIT_MS = 1800000;
const GEN_POLL_ERROR_BUDGET = 3;

export type AIGenJobsDeps = {
    /** 调一个后端（invokeBackend：rename/extra + MCP 调用；已做过链级审批）。 */
    callTool: (backend: any, input: any, ctx?: any) => Promise<any>;
    onJobDone: (job: Dict) => void;
    onJobUpdate: (job: Dict) => void;
};

function payloadOf(result: any): Dict | null {
    const raw = result && typeof result === 'object' && result.text !== undefined ? result.text : result;
    try {
        const parsed = JSON.parse(String(raw == null ? '' : raw));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) {
        return null;
    }
}

export function createAIGenJobs(ctx: AIGenJobsDeps) {
    const jobs = new Map<string, Dict>();

    function snapshotOf(job: Dict): Dict {
        return {
            jobId: job.id,
            kind: job.kind,
            entryName: job.backendName,
            status: job.status,
            progressText: job.progressText,
            error: job.error,
            files: job.files,
        };
    }

    function updateJob(job: Dict) {
        if (job.toolMessage) job.toolMessage.gen = snapshotOf(job);
        ctx.onJobUpdate(job);
    }

    function finishJob(job: Dict, status: string, error?: unknown) {
        if (job._timer) clearTimeout(job._timer);
        job._timer = 0;
        if (job.status === 'running') {
            job.status = status;
            if (error) job.error = String(error);
            job.finishedAt = Date.now();
        }
        updateJob(job);
        if (job.status === 'done' || job.status === 'failed') ctx.onJobDone(job);
    }

    function runningJobs(): Dict[] {
        return [...jobs.values()].filter((job) => job.status === 'running');
    }

    function assertJobSlots(sessionId: unknown) {
        const running = runningJobs();
        if (running.length >= GEN_MAX_JOBS) throw new Error('生成任务过多（全局上限 ' + GEN_MAX_JOBS + '），请稍后再试');
        const mine = running.filter((job) => job.sessionId === sessionId).length;
        if (mine >= GEN_MAX_PER_SESSION) throw new Error('本会话生成任务过多（上限 ' + GEN_MAX_PER_SESSION + '），等完成或 check_gen 查看进度');
    }

    function statusBackend(backend: Dict, suffix: string) {
        return {name: backend.name + suffix, source: backend.source, tool: backend.tool + suffix};
    }

    // 同步执行或提交异步任务。返回 {jobId} / {files,text}。
    async function runOrSubmit(kind: string, workspace: string, sessionId: unknown,
        backend: Dict, params: Dict, toolMessage: Dict | null): Promise<Dict> {
        assertJobSlots(sessionId);
        const result = await ctx.callTool(backend, {...params, workspace}, undefined);
        if (!result || result.ok === false) {
            if (result && result.denied) return {ok: false, denied: true, message: result.message || '调用被拒绝'};
            throw new Error((result && result.message) || '调用失败');
        }
        const payload = payloadOf(result) || {};
        if (payload.jobId) {
            const job: Dict = {
                id: aiNowId('genjob-'),
                kind,
                backendName: backend.name,
                backend,
                sessionId,
                workspace,
                status: 'running',
                stage: 'poll',
                progressText: '已提交，等待服务端处理…',
                error: '',
                files: [],
                pollErrors: 0,
                createdAt: Date.now(),
                finishedAt: 0,
                toolMessage: toolMessage || null,
                remoteJobId: String(payload.jobId),
                _timer: 0,
            };
            jobs.set(job.id, job);
            updateJob(job);
            schedulePoll(job);
            return {ok: true, jobId: job.id, remoteJobId: job.remoteJobId};
        }
        const files = Array.isArray(payload.files) ? payload.files : [];
        return {ok: true, files, text: String(payload.text || '')};
    }

    function schedulePoll(job: Dict) {
        if (job.status !== 'running') return;
        job._timer = setTimeout(() => {
            pollOnce(job).catch((e) => {
                job.pollErrors = (job.pollErrors || 0) + 1;
                if (job.pollErrors >= GEN_POLL_ERROR_BUDGET) {
                    finishJob(job, 'failed', '轮询失败：' + String((e && e.message) || e));
                } else {
                    schedulePoll(job);
                }
            });
        }, GEN_POLL_MS);
    }

    async function pollOnce(job: Dict) {
        if (job.status !== 'running') return;
        if (Date.now() - job.createdAt > GEN_MAX_WAIT_MS) {
            finishJob(job, 'failed', '等待超时（30 分钟），任务仍未完成');
            return;
        }
        const result = await ctx.callTool(statusBackend(job.backend, '__status'),
            {jobId: job.remoteJobId, workspace: job.workspace}, undefined);
        if (!result || result.ok === false) throw new Error((result && result.message) || '查询任务失败');
        const payload = payloadOf(result) || {};
        const status = String(payload.status || 'running');
        if (status === 'failed') {
            finishJob(job, 'failed', String(payload.error || payload.text || '服务端任务失败'));
            return;
        }
        if (status === 'succeeded' || status === 'done' || status === 'completed') {
            job.files = Array.isArray(payload.files) ? payload.files : [];
            job.progressText = String(payload.text || '已完成');
            finishJob(job, 'done');
            return;
        }
        job.pollErrors = 0;
        job.progressText = String(payload.text || ('服务端状态：' + status));
        updateJob(job);
        schedulePoll(job);
    }

    function checkJob(jobId: unknown): Dict | null {
        const job = jobs.get(String(jobId || '').trim());
        if (!job) return null;
        return {job, snapshot: snapshotOf(job)};
    }

    function stopJob(jobId: unknown): boolean {
        const job = jobs.get(String(jobId || '').trim());
        if (!job || job.status !== 'running') return false;
        // 远端取消是尽力而为：不阻塞 UI；本地状态先落停止，之后到达的结果忽略。
        void Promise.resolve(ctx.callTool(statusBackend(job.backend, '__cancel'),
            {jobId: job.remoteJobId, workspace: job.workspace}, undefined))
            // 忽略原因：远端取消失败，本地已置停止
            .catch(() => {});
        finishJob(job, 'stopped');
        return true;
    }

    function stopAll() {
        for (const job of runningJobs()) finishJob(job, 'stopped');
    }

    function jobsForSession(sessionId: unknown): Dict[] {
        return [...jobs.values()].filter((job) => job.sessionId === sessionId);
    }

    return {
        runOrSubmit,
        checkJob,
        stopJob,
        stopAll,
        jobsForSession,
        runningCount: () => runningJobs().length,
    };
}
