// ai-personalization-ui.ts：设置 → AI → 个性化（称呼 / 助手名 / 回复风格 / 人设 / 长期指令 / 记忆入口）。
// 自管本域 DOM 与事件绑定：不往 640 行的 bindSettingsPane 里塞新域逻辑，
// 首次 render 时幂等绑定一次，之后由 refreshSettingsPane / 导航点击驱动刷新。
// 纯逻辑（归一化 / 双语名字 / 段生成 / 转义）在 ai-persona.js，本文件只管界面与落盘。
import {ensureMascotControl} from '../../core/ai-settings/mascot-control.ts';
import {
    AI_PERSONA_NAME_DEFAULTS, AI_PERSONA_TANGERINE, PERSONA_INSTRUCTION_MAX, PERSONA_LABEL_MAX,
    PERSONA_NAME_MAX, PERSONA_TEXT_MAX, normalizePersona,
} from './ai-persona.ts';

// 摘要预览上限：与 <memory> 注入量级对齐（8 KiB），超出只显示开头。
const MEMORY_PREVIEW_MAX = 800;
const SAVE_DEBOUNCE_MS = 400;

// 输入控件的最小面（value 可读写）。
type InputEl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;

// persona 配置的最小面（真实形状由 ai-persona.js 的 normalizePersona 决定）。
interface PersonaCfg {
    userLabel?: string;
    assistantName: {custom?: string};
    replyStyle?: string;
    mascotMode?: string;
    customInstructions?: string;
    personaText?: string;
    [key: string]: unknown;
}

// AI 配置的最小面（本模块只读 outputLanguage / persona，其余透传给 saveAIConfig）。
// 导出供 AI 域 deps 契约统一引用（core/ai-contract-types.ts re-export）；字段保持最小面，
// 真实全量形状由 config/ai-config-normalize.ts 的 normalizeAIConfig 决定。
export interface AIConfig {
    outputLanguage?: string;
    persona?: PersonaCfg;
    [key: string]: unknown;
}

// 记忆目录解析结果。
interface MemoryDir {dir: string; mode?: string}

// 读文件结果。
interface ReadTextResult {text?: string}

// ctx 注入面（宿主经 getter 传，bridge/ai 域不反向 import）。
interface PersonalizationCtx {
    getConfig: () => AIConfig;
    saveAIConfig: () => void;
    readTextFile: (path: string, max: number) => Promise<ReadTextResult> | ReadTextResult;
    resolveMemoryDir: () => Promise<MemoryDir | null> | MemoryDir | null;
    showMemoryDialog?: (opts: {top: boolean}) => unknown;
    aiJoinPath?: (dir: string, name: string) => string;
    flash?: (msg: string) => void;
    askConfirm: (msg: string, onOk: () => void, okLabel: string, title: string) => void;
    currentSession?: () => {messages?: unknown[]} | null;
    renderMessages?: (force: boolean) => void;
    assistantName?: () => string;
    activity?: {log: (action: string, target: string, meta?: Record<string, unknown>) => void};
}

// extras 注入面。
interface PersonalizationExtras {
    setSettingsStatus?: (msg: string, kind: string) => void;
}

export function createAIPersonalizationSettings(ctx: PersonalizationCtx, extras: PersonalizationExtras) {

    const getConfig = ctx.getConfig;
    const saveAIConfig = ctx.saveAIConfig;
    const readTextFile = ctx.readTextFile;
    const resolveMemoryDir = ctx.resolveMemoryDir;
    const showMemoryDialog = ctx.showMemoryDialog;
    const aiJoinPath = ctx.aiJoinPath;
    const flash = ctx.flash;
    const askConfirm = ctx.askConfirm;
    const currentSession = ctx.currentSession;
    const renderMessages = ctx.renderMessages;
    const assistantName = typeof ctx.assistantName === 'function' ? ctx.assistantName : () => AI_PERSONA_NAME_DEFAULTS.zh;
    const activity = ctx.activity && typeof ctx.activity.log === 'function' ? ctx.activity : null;
    const setSettingsStatus = extras.setSettingsStatus;

    ensureMascotControl();
    const el: Record<string, InputEl> = {
        label: document.getElementById('ai-persona-user-label') as InputEl,
        name: document.getElementById('ai-persona-name') as InputEl,
        nameHint: document.getElementById('ai-persona-name-hint') as InputEl,
        style: document.getElementById('ai-persona-style') as InputEl,
        mascot: document.getElementById('ai-persona-mascot') as InputEl,
        instructions: document.getElementById('ai-persona-instructions') as InputEl,
        instructionsCount: document.getElementById('ai-persona-instructions-count') as InputEl,
        persona: document.getElementById('ai-persona-text') as InputEl,
        personaCount: document.getElementById('ai-persona-text-count') as InputEl,
        personaLoad: document.getElementById('ai-persona-text-load') as InputEl,
        personaClear: document.getElementById('ai-persona-text-clear') as InputEl,
        memoryMode: document.getElementById('ai-persona-memory-mode') as InputEl,
        memoryPreview: document.getElementById('ai-persona-memory-preview') as InputEl,
        memoryOpen: document.getElementById('ai-persona-memory-open') as InputEl,
        reset: document.getElementById('ai-persona-reset') as InputEl,
    };

    let bound = false;
    let saveTimer: ReturnType<typeof setTimeout> | 0 = 0;
    let memorySeq = 0;

    function personaOf(): PersonaCfg {
        const cfg = getConfig();
        if (!cfg.persona) cfg.persona = normalizePersona(null) as PersonaCfg;
        return cfg.persona;
    }

    // 留痕只记字段名：称呼 / 指令 / 人设正文属个人内容，绝不进日志
    function logChange(field: string): void {
        if (!activity) return;
        try { activity.log('persona.change', field, {}); } catch {}
    }

    function scheduleSave(): void {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = 0;
            saveAIConfig();
        }, SAVE_DEBOUNCE_MS);
    }

    function flushSave(): void {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = 0;
        }
        saveAIConfig();
    }

    // 空态副标题即时换名字；历史消息气泡保持渲染时的样子（不重绘历史）
    function refreshNameSurfaces(): void {
        const session = typeof currentSession === 'function' ? currentSession() : null;
        if (!session || !Array.isArray(session.messages) || !session.messages.length) {
            if (typeof renderMessages === 'function') {
                try { renderMessages(false); } catch {}
            }
        }
    }

    function countText(value: unknown, max: number): string {
        return String(value || '').length + ' / ' + max;
    }

    // 超长一律按上限截断，并把截断结果写回控件：用户看到的就是实际会生效的内容
    function clampInto(node: InputEl, max: number): string {
        const next = String((node && node.value) || '').slice(0, max);
        if (node && node.value !== next) node.value = next;
        return next;
    }

    // 文本行的取值统一入口，input / change 两条路径都走它。
    // 背景：AI 的 set_setting_row 写文本行时只设控件值 + 派发 change、不派发 input
    // （settings-tree.ts 的 applySettingsValue）。若取值只绑在 input 上，change 到来时
    // 配置仍是旧值，flushSave 反把旧值写回磁盘——控件显示新值、磁盘却没变（假成功）。
    function takeText(field: 'userLabel' | 'assistantName' | 'instructions' | 'persona'): void {
        const p = personaOf();
        if (field === 'userLabel') p.userLabel = clampInto(el.label, PERSONA_LABEL_MAX);
        else if (field === 'assistantName') p.assistantName.custom = clampInto(el.name, PERSONA_NAME_MAX);
        else if (field === 'instructions') p.customInstructions = clampInto(el.instructions, PERSONA_INSTRUCTION_MAX);
        else p.personaText = clampInto(el.persona, PERSONA_TEXT_MAX);
    }

    function updateCounts(): void {
        if (el.instructionsCount) el.instructionsCount.textContent = countText(el.instructions && el.instructions.value, PERSONA_INSTRUCTION_MAX);
        if (el.personaCount) el.personaCount.textContent = countText(el.persona && el.persona.value, PERSONA_TEXT_MAX);
    }

    function defaultNameHint(): string {
        const en = getConfig().outputLanguage === 'en';
        const d = AI_PERSONA_NAME_DEFAULTS;
        return en
            ? '留空即用默认名：' + d.en + '（中文名 ' + d.zh + ' / 自称 ' + d.nickname + '）'
            : '留空即用默认名：' + d.zh + '（自称 ' + d.nickname + '），英文输出时用 ' + d.en;
    }

    async function refreshMemoryPreview(): Promise<void> {
        if (!el.memoryPreview) return;
        const seq = ++memorySeq;
        el.memoryPreview.textContent = '读取中…';
        try {
            const mem = await resolveMemoryDir();
            if (seq !== memorySeq) return;
            if (!mem || !mem.dir) {
                // 无根（harness 未绑定会话 / 会话沙盒未就绪）：明确显示不可用，
                // 不再用空 dir 拼 '/MEMORY.md' 让预览恒为空态（独立审查 🟢）。
                if (el.memoryMode) el.memoryMode.textContent = '不可用（未绑定工作区）';
                el.memoryPreview.textContent = '当前会话未绑定工作区，记忆不可用。';
                return;
            }
            if (el.memoryMode) el.memoryMode.textContent = mem.mode === 'workspace' ? '工作区 .cadt/memory' : '应用数据';
            const path = aiJoinPath ? aiJoinPath(mem.dir, 'MEMORY.md') : mem.dir + '/MEMORY.md';
            let text = '';
            try {
                const read = await readTextFile(path, 8 << 10);
                text = String((read && read.text) || '').trim();
            } catch {
                // 文件不存在 / 读不到：显示空态，不静默吞错也不新建文件
                text = '';
            }
            if (seq !== memorySeq) return;
            if (!text) {
                el.memoryPreview.textContent = '（还没有记忆文件；点「打开记忆管理」添加，写入仍走 .cadt/memory）';
                return;
            }
            el.memoryPreview.textContent = text.length > MEMORY_PREVIEW_MAX
                ? text.slice(0, MEMORY_PREVIEW_MAX) + '\n…（仅预览前 ' + MEMORY_PREVIEW_MAX + ' 字符）'
                : text;
        } catch (e) {
            if (seq !== memorySeq) return;
            el.memoryPreview.textContent = '（记忆目录不可用：' + String((e as {message?: string} | null)?.message || e) + '）';
        }
    }

    // 记忆预览要读磁盘（两跳 IPC）：只在页面可见时读，切到本页时由导航点击 / refreshSettings 触发
    function paneVisible(): boolean {
        return !!(el.memoryPreview && el.memoryPreview.getClientRects().length);
    }

    function renderPersonalizationSettings(force?: boolean): void {
        const p = personaOf();
        if (el.label) el.label.value = p.userLabel || '';
        if (el.name) el.name.value = p.assistantName.custom || '';
        if (el.nameHint) el.nameHint.textContent = defaultNameHint();
        if (el.style) el.style.value = p.replyStyle || 'default';
        if (el.mascot) el.mascot.value = p.mascotMode || 'natural';
        if (el.instructions) el.instructions.value = p.customInstructions || '';
        if (el.persona) el.persona.value = p.personaText || '';
        updateCounts();
        if (force || paneVisible()) refreshMemoryPreview();
    }

    function bind(): void {
        if (bound) return;
        bound = true;

        if (el.label) {
            el.label.addEventListener('input', () => {
                takeText('userLabel');
                scheduleSave();
                logChange('userLabel');
            });
            el.label.addEventListener('change', () => {
                takeText('userLabel');
                flushSave();
            });
        }

        if (el.name) {
            el.name.addEventListener('input', () => {
                takeText('assistantName');
                scheduleSave();
                logChange('assistantName');
            });
            el.name.addEventListener('change', () => {
                takeText('assistantName');
                flushSave();
                refreshNameSurfaces();
                if (setSettingsStatus) setSettingsStatus('助手名已更新：' + assistantName() + '（下一条消息起生效）', 'ok');
            });
        }

        el.mascot?.addEventListener('change', () => {
            personaOf().mascotMode = el.mascot!.value;
            flushSave();
            logChange('mascotMode');
        });
        if (el.style) {
            el.style.addEventListener('change', () => {
                personaOf().replyStyle = String(el.style!.value || 'default');
                flushSave();
                logChange('replyStyle');
                // 甜澄风格会自动带内置人设；提示一句，免得以为只是换语气
                if (setSettingsStatus) {
                    setSettingsStatus(personaOf().replyStyle === 'tangerine'
                        ? '回复风格：甜澄（人设框为空时自动用内置甜澄人设）'
                        : '回复风格已更新（下一条消息起生效）', 'ok');
                }
            });
        }

        if (el.instructions) {
            el.instructions.addEventListener('input', () => {
                takeText('instructions');
                updateCounts();
                scheduleSave();
                logChange('customInstructions');
            });
            el.instructions.addEventListener('change', () => {
                takeText('instructions');
                updateCounts();
                flushSave();
            });
        }

        if (el.persona) {
            el.persona.addEventListener('input', () => {
                takeText('persona');
                updateCounts();
                scheduleSave();
                logChange('personaText');
            });
            el.persona.addEventListener('change', () => {
                takeText('persona');
                updateCounts();
                flushSave();
            });
        }

        if (el.personaLoad) el.personaLoad.addEventListener('click', () => {
            if (el.persona) el.persona.value = AI_PERSONA_TANGERINE;
            personaOf().personaText = AI_PERSONA_TANGERINE;
            flushSave();
            logChange('personaText');
            updateCounts();
            if (setSettingsStatus) setSettingsStatus('已载入甜澄人设（与回复风格无关，长期生效）', 'ok');
        });

        if (el.personaClear) el.personaClear.addEventListener('click', () => {
            if (el.persona) el.persona.value = '';
            personaOf().personaText = '';
            flushSave();
            logChange('personaText');
            updateCounts();
            if (setSettingsStatus) setSettingsStatus('已清空人设框', 'ok');
        });

        if (el.memoryOpen) el.memoryOpen.addEventListener('click', () => {
            // 从设置窗打开：挂到 body 顶层盖住设置窗（openAIDialog 的 options.top）
            Promise.resolve(showMemoryDialog && showMemoryDialog({top: true}))
                .then(() => refreshMemoryPreview())
                .catch(() => {});
        });

        if (el.reset) el.reset.addEventListener('click', () => {
            askConfirm('恢复个性化默认设定？\n\n助手名回到「甜澄」、回复风格回到「默认」，并清空人设框与长期指令。\n长期记忆与用户偏好不受影响。', () => {
                getConfig().persona = normalizePersona(null) as PersonaCfg;
                flushSave();
                logChange('reset');
                renderPersonalizationSettings();
                refreshNameSurfaces();
                if (setSettingsStatus) setSettingsStatus('已恢复默认个性化设定', 'ok');
                else if (flash) flash('已恢复默认个性化设定');
            }, '恢复默认', '恢复个性化默认设定');
        });

        // 导航切到本页时重绘：外部（主窗口另一处 / 导入配置）改过也能看到最新值
        const navBtn = document.querySelector('.snav-item[data-pane="persona"]');
        if (navBtn) navBtn.addEventListener('click', () => renderPersonalizationSettings());
    }

    // 首次渲染即完成绑定（由 refreshSettingsPane 在设置页初始化时调用）
    function ensureReady(): void {
        bind();
        renderPersonalizationSettings();
    }

    return {
        renderPersonalizationSettings,
        refreshPersonalizationPane: ensureReady,
    };
}
