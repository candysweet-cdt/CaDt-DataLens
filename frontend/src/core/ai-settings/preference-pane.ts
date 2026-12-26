// preference-pane.ts：AI 设置 → 偏好（偏好清单增删改、预设账号与系统提示词）的共享页面实现。
// 从 ai/settings/ai-settings-dialog.ts 域迁到 core/ai-settings（P5 Batch 3）：主 AI 设置页与
// 独立设置候选共用同一份逻辑；放进 core 是为了避免 ai→settings 分区边（R4 循环），
// 全部宿主能力经 deps 注入，只用 core 公共常量与 UI 工厂，不 import 任何业务域。
import {
    AI_PREF_LIMIT, AI_PREF_TEXT_LIMIT, aiNowId,
} from './shared.ts';
import {configureSelectSearch, createIconButton, setSelectOptions} from '../ui/public.ts';
import {providerIconSvg} from './provider-icons.ts';

type Dict = Record<string, any>;

export type AIPreferenceSettingsDeps = {
    /** 宿主界面重绘出口（只用到账号下拉重绘）。 */
    ui: {renderProfileSelect?: () => void};
    /** 路径去尾斜杠 + 转小写作 Map 键（长期指令去重）。 */
    aiPathKey: (path: unknown) => string;
    /** 窗口默认账号（「预设账号」一键加号时复制它）。 */
    defaultProfile: () => any | null;
    /** 状态条 / 提示出口（第二参 true = 错误态）。 */
    flash: (message: string, isError?: boolean) => void;
    /** AI 配置页视图（本模块读写 preferences / prompts / activePromptId；独立候选只暴露白名单字段）。 */
    getConfig: () => any;
    /** 设置页节点表。 */
    opt: any;
    /** 提示词模板按 id 查（找不到返回 null）。 */
    promptById: (id: string) => any | null;
    /** 落盘 AI 配置。 */
    saveAIConfig: () => void;
    /** 新建命名对话框；宿主未注入时为 null（调用方回落 window.prompt）。 */
    showNameDialog: ((options: {
        title: string;
        label: string;
        value?: string;
        okLabel?: string;
        multiline?: boolean;
        onSubmit: (name: string) => void;
    }) => void) | null;
};

export function createAIPreferenceSettings(ctx: AIPreferenceSettingsDeps, extras: Dict) {
    const opt = ctx.opt;
    const flash = ctx.flash;
    const saveAIConfig = ctx.saveAIConfig;
    const defaultProfile = ctx.defaultProfile;
    const promptById = ctx.promptById;
    const aiPathKey = ctx.aiPathKey;
    const getConfig = ctx.getConfig;
    const showNameDialog = ctx.showNameDialog;

    // 状态条（宿主）经 extras 注入；预设表由宿主注入（独立候选不暴露预设入口时为空表）。
    const setSettingsStatus = extras.setSettingsStatus;
    const presets: Dict[] = Array.isArray(extras.presets) ? extras.presets : [];

    function renderPreferenceSettings(): void {
        if (!opt.prefs) return;
        opt.prefs.innerHTML = '';
        const prefs = getConfig().preferences || [];
        const query = opt.prefFilter ? String(opt.prefFilter.value || '').trim().toLowerCase() : '';
        const shown = query ? prefs.filter((pref: Dict) => String(pref.text).toLowerCase().includes(query)) : prefs;
        if (!prefs.length) {
            const empty = document.createElement('div');
            empty.className = 'ai-pref-empty';
            empty.textContent = '（暂无偏好；例如「回答用中文，尽量简洁」）';
            opt.prefs.appendChild(empty);
        } else if (!shown.length) {
            const empty = document.createElement('div');
            empty.className = 'ai-pref-empty';
            empty.textContent = '没有匹配「' + query + '」的偏好';
            opt.prefs.appendChild(empty);
        } else {
            for (let i = 0; i < shown.length; i++) {
                const pref = shown[i];
                const row = document.createElement('div');
                row.className = 'ai-pref-row';
                const idx = document.createElement('span');
                idx.className = 'ai-pref-idx';
                idx.textContent = String(i + 1);
                const text = document.createElement('span');
                text.className = 'ai-pref-text';
                text.textContent = pref.text;
                text.dataset.tip = pref.text;
                const src = document.createElement('span');
                src.className = 'ai-pref-src' + (pref.source === 'ai' ? ' on' : '');
                src.textContent = pref.source === 'ai' ? 'AI' : '用户';
                const edit = createIconButton({
                    icon: 'rename', iconSize: 12, accessibleName: '编辑', className: 'ai-pref-btn',
                    onClick: () => editPreference(pref),
                });
                const remove = createIconButton({
                    icon: 'close', iconSize: 12, accessibleName: '删除', className: 'ai-pref-btn',
                    onClick: () => {
                        getConfig().preferences = getConfig().preferences.filter((item: Dict) => item.id !== pref.id);
                        saveAIConfig();
                        renderPreferenceSettings();
                        flash('已删除偏好：' + pref.text);
                    },
                });
                const actions = document.createElement('div');
                actions.className = 'ai-pref-actions';
                actions.append(edit, remove);
                row.append(idx, text, src, actions);
                opt.prefs.appendChild(row);
            }
        }
        if (opt.prefCount) {
            opt.prefCount.textContent = query
                ? shown.length + ' / ' + prefs.length + ' 条'
                : prefs.length + ' 条';
        }
        if (opt.prefAdd) opt.prefAdd.disabled = prefs.length >= AI_PREF_LIMIT;
    }

    function submitPreferenceText(title: string, value: string, okLabel: string,
        onSubmit: (text: string) => void): void {
        const validate = (raw: unknown): string => {
            const text = String(raw || '').trim();
            if (!text) throw new Error('偏好内容不能为空');
            if (text.length > AI_PREF_TEXT_LIMIT) throw new Error('偏好最多 ' + AI_PREF_TEXT_LIMIT + ' 字符');
            return text;
        };
        if (showNameDialog) {
            showNameDialog({title, label: '偏好内容', value: value || '', okLabel, multiline: true, onSubmit: (raw: string) => onSubmit(validate(raw))});
            return;
        }
        // 宿主未提供命名对话框时不回落 window.prompt（UI 守卫红线）：
        // 明确提示并放弃本次编辑，等宿主补上对话框后再操作。
        flash('当前宿主不支持命名对话框，无法编辑偏好。', true);
    }

    function editPreference(pref: Dict): void {
        submitPreferenceText('编辑偏好', pref.text, '保存', (text) => {
            pref.text = text;
            pref.updatedAt = Date.now();
            saveAIConfig();
            renderPreferenceSettings();
        });
    }

    function addPreference(): void {
        if ((getConfig().preferences || []).length >= AI_PREF_LIMIT) {
            flash('偏好数量已达上限（' + AI_PREF_LIMIT + ' 条）', true);
            return;
        }
        submitPreferenceText('添加偏好', '', '添加', (text) => {
            if (getConfig().preferences.some((pref: Dict) => pref.text === text)) throw new Error('已存在相同偏好');
            getConfig().preferences.push({
                id: aiNowId('pref-'),
                text,
                source: 'user',
                createdAt: Date.now(),
                updatedAt: Date.now(),
            });
            saveAIConfig();
            renderPreferenceSettings();
        });
    }

    function aiAddUnique(list: unknown, value: unknown): void {
        if (!Array.isArray(list) || !value) return;
        const key = aiPathKey(value);
        if (!list.some((item) => aiPathKey(item) === key)) list.push(value);
    }

    function renderPresetSelect(): void {
        if (!opt.preset) return;
        // 预设条目多（40+），打开下拉即显示搜索框；别名按 extended 档参与匹配，品牌图标按需注入渲染器。
        configureSelectSearch(opt.preset, {
            placeholder: '搜索预设…',
            scope: 'extended',
            brandIconRenderer: (key, size) => providerIconSvg(key, size),
        });
        setSelectOptions(opt.preset, presets.map((preset) => ({
            value: String(preset.id),
            label: String(preset.name),
            ...(preset.brandIcon ? {brandIcon: String(preset.brandIcon)} : {}),
            ...(preset.keywords ? {keywords: preset.keywords} : {}),
        })));
    }

    function refreshPromptSettings(): void {
        if (!opt.prompt) return;
        const previous = opt.prompt.value;
        const prompts = getConfig().prompts || [];
        setSelectOptions(opt.prompt, prompts.map((prompt: Dict) => ({
            value: String(prompt.id),
            label: prompt.name + (prompt.builtin ? '（内置）' : '') +
                (prompt.id === getConfig().activePromptId ? ' · 默认' : ''),
        })));
        if (previous && promptById(previous)) opt.prompt.value = previous;
        else opt.prompt.value = getConfig().activePromptId || (prompts[0] && prompts[0].id) || '';
        const selected = promptById(opt.prompt.value);
        if (opt.promptText) opt.promptText.value = selected ? selected.content : '';
        if (opt.promptDel) opt.promptDel.disabled = !selected || !!selected.builtin;
    }

    function addPresetProfile(): void {
        if (!opt.preset) return;
        const preset = presets.find((item) => item.id === opt.preset.value);
        if (!preset) return;
        const profile = defaultProfile();
        // 无默认账号可复制时直接退出（旧代码会拿到 null 再写 .name 崩掉）
        if (!profile) return;
        profile.name = preset.name;
        profile.provider = preset.provider;
        profile.baseURL = preset.baseURL;
        // 不再预置模型 ID：让用户填好 Key 后用「拉取模型列表」自己选。
        // 预置的 model 只是模板猜测值，常常与实际可用 ID 不符，反而要手动删。
        getConfig().profiles.push(profile);
        getConfig().activeProfileId = profile.id;
        saveAIConfig();
        ctx.ui.renderProfileSelect?.();
        extras.renderModelList?.();
        extras.openModelEditor?.(profile.id);
        extras.setSettingsStatus?.('预设已添加：' + preset.name + '，请填写 API Key 并拉取模型列表', 'ok');
    }

    return {
        addPreference,
        addPresetProfile,
        aiAddUnique,
        editPreference,
        refreshPromptSettings,
        renderPreferenceSettings,
        renderPresetSelect,
        submitPreferenceText,
    };
}
