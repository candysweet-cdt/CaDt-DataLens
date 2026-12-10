// DSH 发起的每条消息都绑定源 DSH 和目标 CaDt 会话，供回信时核验。
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {landNoReplace, validToken} from './bridge-client.mjs';

export const DSH_DESKTOP_PARTICIPANT = 'dsh-desktop';

export function defaultCadtRoot() {
    return process.env.CADT_BRIDGE_ROOT || join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'CandySweet', 'CaDt-DataLens');
}

export function validDshParticipant(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && value.toLowerCase() !== 'cadt';
}

export function isDshRequestId(id) {
    return typeof id === 'string' && /^msg-dsh-request-(?:auto-)?[0-9a-f]{32}$/.test(id);
}

export function writeDshRoute(box, id, route) {
    if (!isDshRequestId(id) || !validToken(route.dshSession) || !validToken(route.cadtSession)) {
        throw new Error('DSH 或 CaDt 会话 ID 无效。');
    }
    landNoReplace(join(box.box, '.dsh-desktop', box.participant, 'requests'), id + '.json', JSON.stringify(route));
}

export function readDshRoute(box, id) {
    if (!isDshRequestId(id)) return null;
    try {
        const route = JSON.parse(readFileSync(join(box.box, '.dsh-desktop', box.participant, 'requests', id + '.json'), 'utf8'));
        return validToken(route?.dshSession) && validToken(route.cadtSession) ? route : null;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}
