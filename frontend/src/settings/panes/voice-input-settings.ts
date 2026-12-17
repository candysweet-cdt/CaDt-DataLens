// 设置 → AI 助手的语音输入。设置仍由窗口的 SettingsService 持久化和同步。
// 内置语音从文档属性读取窗口的实时偏好。
import {VOICE_TRANSCRIPTION_OPTIONS, type VoiceSource} from '../../core/voice-source.ts';
import {createButton, createSelect} from '../../core/ui/public.ts';
import {onAppEvent} from '../../core/app-events.ts';

export type VoiceInputPreferences = {
    enabled: boolean;
    source: VoiceSource;
    mcpTool: string;
    waveform: boolean;
    chinesePunctuation: boolean;
    holdToRecord: boolean;
};

export function voiceInputPreferences(value: unknown): VoiceInputPreferences {
    const stored = value && typeof value === 'object' ? value as Partial<VoiceInputPreferences> : {};
    return {
        enabled: stored.enabled !== false,
        source: stored.source === 'mcp' || stored.source === 'provider' ? stored.source : 'offline',
        mcpTool: typeof stored.mcpTool === 'string' ? stored.mcpTool.trim() : '',
        waveform: stored.waveform !== false,
        chinesePunctuation: stored.chinesePunctuation !== false,
        holdToRecord: stored.holdToRecord !== false,
    };
}

type VoiceInputSettingsDeps = {
    read: () => unknown;
    write: (prefs: VoiceInputPreferences) => void;
    listMcpTools: () => Promise<string[]>;
    openSource: (source: VoiceSource) => void;
    refreshSelect: (element: HTMLSelectElement) => void;
};

export function createVoiceInputSettings(deps: VoiceInputSettingsDeps) {
    const enabled = document.querySelector<HTMLInputElement>('#ai-opt-voice-enabled');
    const {element: sourceField, control: source} = createSelect({
        id: 'ai-opt-voice-source', options: VOICE_TRANSCRIPTION_OPTIONS, title: '转写方式',
        attrs: {'aria-describedby': 'ai-voice-source-detail'},
    });
    sourceField.querySelector('[role=combobox]')?.setAttribute('aria-describedby', 'ai-voice-source-detail');
    const openSource = createButton({
        label: VOICE_TRANSCRIPTION_OPTIONS[0].action,
        onClick: () => deps.openSource(voiceInputPreferences(deps.read()).source),
    });
    document.getElementById('ai-voice-source-controls')?.replaceChildren(sourceField, openSource);
    const waveform = document.querySelector<HTMLInputElement>('#ai-opt-voice-waveform');
    const punctuation = document.querySelector<HTMLInputElement>('#ai-opt-voice-punctuation');
    const holdToRecord = document.querySelector<HTMLInputElement>('#ai-opt-voice-hold');
    const {element: mcpField, control: mcpTool} = createSelect({
        id: 'ai-opt-voice-mcp-tool', title: 'MCP 转写工具', searchable: 'auto', popWiden: true,
        attrs: {'aria-describedby': 'ai-voice-mcp-status'},
    });
    mcpField.querySelector('[role=combobox]')?.setAttribute('aria-describedby', 'ai-voice-mcp-status');
    document.getElementById('ai-voice-mcp-controls')?.replaceChildren(mcpField);
    const mcpRow = document.getElementById('ai-voice-mcp-row');
    const mcpStatus = document.getElementById('ai-voice-mcp-status');
    const detail = document.getElementById('ai-voice-source-detail');
    let requested = 0;
    let tools: string[] = [];
    let mcpError = false;
    let mcpLoading = false;

    function render() {
        const prefs = voiceInputPreferences(deps.read());
        const useMcp = prefs.source === 'mcp';
        if (enabled) enabled.checked = prefs.enabled;
        const choice = VOICE_TRANSCRIPTION_OPTIONS.find(item => item.value === prefs.source) ?? VOICE_TRANSCRIPTION_OPTIONS[0];
        source.disabled = !prefs.enabled;
        source.value = prefs.source;
        deps.refreshSelect(source);
        if (detail) detail.textContent = choice.detail;
        openSource.textContent = choice.action;
        openSource.disabled = !prefs.enabled;
        if (waveform) {
            waveform.disabled = !prefs.enabled;
            waveform.checked = prefs.waveform;
        }
        if (punctuation) {
            punctuation.disabled = !prefs.enabled;
            punctuation.checked = prefs.chinesePunctuation;
        }
        if (holdToRecord) {
            holdToRecord.disabled = !prefs.enabled;
            holdToRecord.checked = prefs.holdToRecord;
        }
        mcpRow?.classList.toggle('hidden', !useMcp);
        const placeholder = prefs.mcpTool ? '所选工具当前不可用' : '请选择已启用的转写工具';
        mcpTool.replaceChildren(new Option(placeholder, ''));
        for (const name of tools) mcpTool.add(new Option(name, name));
        mcpTool.value = tools.includes(prefs.mcpTool) ? prefs.mcpTool : '';
        mcpTool.disabled = !prefs.enabled || !tools.length;
        deps.refreshSelect(mcpTool);
        if (mcpStatus) {
            mcpStatus.textContent = mcpLoading ? '正在读取 MCP 工具…' : mcpError ? '暂时无法读取 MCP 工具' :
                tools.length ? '录音以临时 WAV 交给所选服务器处理' : '请先在外部工具页启用语音识别 MCP 工具';
        }
    }

    function refresh() {
        const prefs = voiceInputPreferences(deps.read());
        const dataset = document.documentElement.dataset;
        const payload = JSON.stringify(prefs);
        dataset.voiceInputEnabled = String(prefs.enabled);
        if (dataset.voiceInputPreferences !== payload) {
            dataset.voiceInputPreferences = payload;
            window.dispatchEvent(new Event('cadt-voice-input-settings'));
        }
        render();
    }

    async function refreshTools() {
        if (voiceInputPreferences(deps.read()).source !== 'mcp') return;
        const seq = ++requested;
        mcpLoading = true;
        render();
        try {
            const names = await deps.listMcpTools();
            if (seq !== requested) return;
            tools = names || [];
            mcpError = false;
        } catch {
            if (seq !== requested) return;
            tools = [];
            mcpError = true;
        } finally {
            if (seq === requested) {
                mcpLoading = false;
                render();
            }
        }
    }

    function update(patch: Partial<VoiceInputPreferences>) {
        deps.write({...voiceInputPreferences(deps.read()), ...patch});
        refresh();
    }
    function selectSource(value: VoiceInputPreferences['source']) {
        update({source: value});
        void refreshTools();
    }
    enabled?.addEventListener('change', () => update({enabled: enabled.checked}));
    source.addEventListener('change', () => selectSource(voiceInputPreferences({source: source.value}).source));
    mcpTool.addEventListener('change', () => update({mcpTool: mcpTool.value}));
    waveform?.addEventListener('change', () => update({waveform: waveform.checked}));
    punctuation?.addEventListener('change', () => update({chinesePunctuation: punctuation.checked}));
    holdToRecord?.addEventListener('change', () => update({holdToRecord: holdToRecord.checked}));
    onAppEvent('mcp-tools-changed', refreshTools);
    return {refresh, refreshTools, selectSource};
}
