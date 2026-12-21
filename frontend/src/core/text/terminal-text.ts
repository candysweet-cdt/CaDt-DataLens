// 终端输出文本归一化：ANSI / OSC 控制序列清洗与回车重绘折叠；纯函数，供 AI 工具与
// 独立便签终端共用同一实现。
const ANSI_RE = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

export function stripAnsi(text: unknown): string {
    return String(text == null ? '' : text).replace(ANSI_RE, '');
}

export function normalizeTermText(text: unknown): string {
    const lines = stripAnsi(text).replace(/\r\n/g, '\n').split('\n');
    const out = [];
    for (const raw of lines) {
        const segments = raw.split('\r');
        let picked = '';
        for (let i = segments.length - 1; i >= 0; i--) {
            if (segments[i] !== '') {
                picked = segments[i];
                break;
            }
        }
        out.push(picked);
    }
    return out.join('\n').replace(/\n+$/, '');
}
