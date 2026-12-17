// 语音入口与设置共用一份来源清单。provider 是旧设置的持久化键，
// 现在表示跟随「外部工具 → 语音识别」，不是某个厂商的直连 API。
export const VOICE_TRANSCRIPTION_OPTIONS = [
    {
        value: 'offline', label: '离线模型', icon: 'local', action: '查看离线插件',
        hint: '安装插件，在本机转写。',
        detail: '用本机的离线插件转写，录音不离开设备。',
    },
    {
        value: 'mcp', label: '指定 MCP 工具', icon: 'puzzle', action: '管理 MCP',
        hint: '连接扩展服务，指定一个转写工具。',
        detail: '固定使用下方选择的 MCP 工具，不跟随外部工具的排序。',
    },
    {
        value: 'provider', label: '跟随外部工具', icon: 'toolbox', action: '配置语音识别',
        hint: '使用「语音识别」的首个 MCP 工具。',
        detail: '录音交给「语音识别」中的首个 MCP 工具。使用远程服务可能产生费用。',
    },
] as const;
export type VoiceSource = typeof VOICE_TRANSCRIPTION_OPTIONS[number]['value'];
