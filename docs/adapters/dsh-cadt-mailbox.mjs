// DSH Desktop Cordis 插件，为当前 GUI 会话注册 /cadt-send 与 /cadt-ask。
import {randomUUID} from 'node:crypto';
import {createBridgeClient, validToken} from './bridge-client.mjs';
import {defaultCadtRoot, DSH_DESKTOP_PARTICIPANT, validDshParticipant, writeDshRoute} from './dsh-desktop-routes.mjs';

export const name = 'cadt-mailbox';
export const inject = ['commands'];

export function apply(ctx, config = {}) {
    const participant = config.participant ?? DSH_DESKTOP_PARTICIPANT;
    if (!validDshParticipant(participant)) throw new Error('CaDt 桥接参与者 ID 无效。');
    const box = createBridgeClient({root: config.root || defaultCadtRoot(), participant});
    const register = (name, description, auto) => ctx.effect(() => ctx.commands.register({
        name,
        description,
        input: {hint: 'CaDt 会话 ID 消息正文'},
        handler: ({agent, rawInput, signal}) => {
            const [, cadtSession, content] = /^(\S+)\s+([\s\S]+)$/.exec(rawInput.trim()) ?? [];
            const dshSession = agent?.id;
            if (!validToken(cadtSession) || !validToken(dshSession) || !content) {
                return {kind: 'error', text: `用法：/${name} CaDt会话ID 消息正文`};
            }
            if (Buffer.byteLength(content) > 32 * 1024) return {kind: 'error', text: '消息正文超过 32 KiB。'};
            const id = 'msg-dsh-request-' + (auto ? 'auto-' : '') + randomUUID().replaceAll('-', '');
            signal.throwIfAborted();
            writeDshRoute(box, id, {dshSession, cadtSession});
            box.writeInbound({id, to: cadtSession, content});
            const text = auto ? `已请求 CaDt 模型自动回信。消息 ID：${id}`
                : `已写入 CaDt 信箱。回信命令：/bridge-reply ${participant} ${id} 回复正文`;
            return {kind: 'success', text};
        },
    }), `cadt-mailbox: /${name}`);
    register('cadt-send', '向指定 CaDt 会话发送参考消息，支持手动回信', false);
    register('cadt-ask', '请指定 CaDt 会话的模型回答一次，自动回到当前 DSH 会话', true);
}
