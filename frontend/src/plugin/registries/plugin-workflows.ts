// plugin-workflows.js：插件注册的工作流（cadt.registerWorkflow）注册表——纯逻辑，无 DOM，可单测。
//
// 工作流 = 声明式多步骤流水线：插件声明步骤（每步一个执行函数）与依赖，宿主负责
// 调度（拓扑序）、进度展示与失败隔离。步骤执行体在插件侧，宿主不感知业务。
// 与 registerTaskProvider 的分工：TaskProvider 面向「长耗时分析/批处理」的单任务，
// Workflow 面向「多步骤、每步可审批」的流水线；两者互不依赖。

export const MAX_WORKFLOWS_PER_PLUGIN = 8;
export const MAX_WORKFLOWS_TOTAL = 32;
export const MAX_STEPS_TOTAL = 8;
const ID_RULE = /^[a-z0-9][a-z0-9-]{0,63}$/;

type WorkflowSpec = {
    id?: unknown;
    label?: unknown;
    description?: unknown;
    steps?: unknown;
    [key: string]: unknown;
};

type Rec = Record<string, any>;

const workflows: Map<string, Rec> = new Map();

function bad(message: string): never { throw new Error('[registerWorkflow] ' + message); }
function obj(v: unknown): boolean {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
}

/** 归一化一条工作流声明：结构校验失败抛错（plugins.js 包成插件名前缀）。 */
export function normalizeWorkflow(pluginId: string, pluginName: string, spec: WorkflowSpec): Rec {
    const owner = String(pluginId || '').trim();
    if (!owner) bad('缺少插件 id');
    if (!obj(spec)) bad('需要一个工作流对象');
    const id = String(spec.id || '').trim();
    if (!ID_RULE.test(id)) bad(`工作流 id 无效：${JSON.stringify(spec.id)}`);
    const steps = Array.isArray(spec.steps) ? spec.steps : [];
    if (!steps.length) bad(`工作流 ${id} 至少需要一个步骤`);
    if (steps.length > MAX_STEPS_TOTAL) bad(`工作流 ${id} 步骤数超过上限 ${MAX_STEPS_TOTAL}`);
    const normalizedSteps = steps.map((raw: unknown, index: number) => {
        if (!obj(raw)) bad(`工作流 ${id} 第 ${index + 1} 步不是对象`);
        const step = raw as Record<string, unknown>;
        const stepId = String(step.id || '').trim();
        if (!ID_RULE.test(stepId)) bad(`工作流 ${id} 第 ${index + 1} 步 id 无效：${JSON.stringify(step.id)}`);
        if (typeof step.run !== 'function') bad(`工作流 ${id} 第 ${index + 1} 步（${stepId}）缺少 run 函数`);
        const deps = Array.isArray(step.dependsOn) ? step.dependsOn.map(String) : [];
        for (const dep of deps) {
            if (!steps.some((s: unknown) => obj(s) && String((s as Record<string, unknown>).id || '') === dep)) {
                bad(`工作流 ${id} 第 ${index + 1} 步（${stepId}）依赖未知步骤：${dep}`);
            }
        }
        return {
            id: stepId,
            label: String(step.label == null ? stepId : step.label).trim().slice(0, 60) || stepId,
            dependsOn: deps,
            run: step.run,
        };
    });
    return {
        key: owner + ':' + id,
        pluginId: owner,
        pluginName: String(pluginName || owner),
        id,
        label: String(spec.label == null ? id : spec.label).trim().slice(0, 60) || id,
        description: String(spec.description == null ? '' : spec.description).trim().slice(0, 200),
        steps: normalizedSteps,
    };
}

/** 注册工作流，返回撤销函数。 */
export function registerWorkflow(pluginId: string, pluginName: string, spec: WorkflowSpec): () => void {
    const record = normalizeWorkflow(pluginId, pluginName, spec);
    if (workflows.has(record.key)) bad(`工作流 ${record.id} 已注册`);
    let owned = 0;
    for (const item of workflows.values()) if (item.pluginId === record.pluginId) owned += 1;
    if (owned >= MAX_WORKFLOWS_PER_PLUGIN) bad(`单插件工作流数超过上限 ${MAX_WORKFLOWS_PER_PLUGIN}`);
    if (workflows.size >= MAX_WORKFLOWS_TOTAL) bad(`工作流总数超过上限 ${MAX_WORKFLOWS_TOTAL}`);
    workflows.set(record.key, record);
    let disposed = false;
    return () => {
        if (disposed) return;
        disposed = true;
        if (workflows.get(record.key) === record) workflows.delete(record.key);
    };
}

/** 拓扑序步骤展开（纯函数，可单测）：依赖在前；环 / 缺失依赖抛错。 */
export function topoSteps(record: Rec): Array<Record<string, any>> {
    const steps = Array.isArray(record.steps) ? record.steps : [];
    const order: Array<Record<string, any>> = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visit = (step: Record<string, any>) => {
        const stepId = String(step.id || '');
        if (visited.has(stepId)) return;
        if (visiting.has(stepId)) bad(`工作流存在循环依赖：${stepId}`);
        visiting.add(stepId);
        for (const dep of (Array.isArray(step.dependsOn) ? step.dependsOn : []).map(String)) {
            const target = steps.find((s: Record<string, any>) => String(s.id || '') === dep);
            if (!target) bad(`步骤依赖缺失：${dep}`);
            visit(target);
        }
        visiting.delete(stepId);
        visited.add(stepId);
        order.push(step);
    };
    for (const step of steps) visit(step);
    return order;
}

export function clearWorkflows(): void { workflows.clear(); }

/** 按插件撤销（半插件失败时不留半个工作流）。 */
export function removeWorkflowsByOwner(pluginId: string): void {
    for (const [key, rec] of workflows) if (rec.pluginId === pluginId) workflows.delete(key);
}

export function getWorkflows(): Rec[] { return [...workflows.values()]; }
