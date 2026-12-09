// ai-file-probe.test.ts：可选读文件的三条分支（存在 / 缺失 / 其他错误）——此前只能靠调用方约定。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createFileProbe} from '../../../src/ai/session/ai-file-probe.ts';

function rig(readTextImpl: any, errTextImpl: any = (e: any) => String(e && e.message ? e.message : e)) {
    const calls: any[] = [];
    const probe = createFileProbe({
        readText: async (path: any, maxChars: any) => {
            calls.push({path, maxChars});
            return readTextImpl(path, maxChars);
        },
        errText: errTextImpl,
    });
    return {probe, calls};
}

test('文件存在：原样带出 text 与 data', async () => {
    const {probe, calls} = rig(async () => ({text: 'hello', data: {k: 1}}));
    const out = await probe.readOptionalText('/w/a.md');
    assert.deepEqual(out, {exists: true, text: 'hello', data: {k: 1}});
    assert.deepEqual(calls[0], {path: '/w/a.md', maxChars: null});
});

test('文案命中缺失类错误：返回 exists:false，不抛', async () => {
    for (const message of ['ENOENT: no such file or directory', '文件不存在', 'cannot find the path']) {
        const {probe} = rig(async () => { throw new Error(message); });
        const out = await probe.readOptionalText('/w/missing.md');
        assert.deepEqual(out, {exists: false, text: '', data: null});
    }
});

test('其他错误照原样抛给调用方（不能把权限错误当成「不存在」）', async () => {
    const {probe} = rig(async () => { throw new Error('EACCES: permission denied'); });
    await assert.rejects(() => probe.readOptionalText('/w/locked.md'), /EACCES/);
});
