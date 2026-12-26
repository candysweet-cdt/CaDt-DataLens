// capture-ocr.test.ts：截图文字识别结果页的纯函数——文件名、保存、结果 token 解析（node:test，鸭子类型的后端）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {ocrFileName, saveOcrText} from '../../src/capture/ocr/capture-ocr-result.ts';
import {ocrTokenFromSearch} from '../../src/capture/capture-frame.ts';

test('ocrFileName：截图文字-年月日-时分秒.txt，每一位都补零', () => {
    assert.equal(ocrFileName(new Date(2026, 11, 26, 3, 7, 9)), '截图文字-20261226-030709.txt');
    assert.equal(ocrFileName(new Date(2026, 0, 5, 23, 59, 59)), '截图文字-20260105-235959.txt');
});

test('ocrTokenFromSearch：只认 ocr<十六进制>（与 Go 侧 OCRTokenPrefix 一致），别的形状一律 null', () => {
    assert.equal(ocrTokenFromSearch('?t=ocr0123456789abcdef'), 'ocr0123456789abcdef');
    assert.equal(ocrTokenFromSearch('?t=pin0123456789abcdef'), null, '贴图的 token 不能拿来取识别结果');
    assert.equal(ocrTokenFromSearch('?t=ocrABC'), null, '只认小写十六进制');
    assert.equal(ocrTokenFromSearch('?t=ocr'), null);
    assert.equal(ocrTokenFromSearch('?t='), null);
    assert.equal(ocrTokenFromSearch(''), null);
    assert.equal(ocrTokenFromSearch('?t=ocr123&t=pin456'), 'ocr123');
});

test('saveOcrText：对话框取消不写文件；选了路径按 UTF-8、无 BOM、LF 写入，路径只来自对话框', async () => {
    const calls: Array<{path: string; content: string; eol: string; hasBom: boolean; enc: string}> = [];
    let picked = '';
    const backend = {
        async ShowSaveFileDialog(title: string, name: string, filter: string) {
            assert.deepEqual([title, filter], ['保存识别结果', '*.txt']);
            assert.match(name, /^截图文字-\d{8}-\d{6}\.txt$/);
            return picked;
        },
        async SaveFile(path: string, content: string, eol: string, hasBom: boolean, enc: string) {
            calls.push({path, content, eol, hasBom, enc});
        },
    } as unknown as import('../../src/types/backend.d.ts').Backend;
    assert.equal(await saveOcrText(backend, '识别结果', new Date()), false, '取消：返回 false');
    assert.deepEqual(calls, [], '取消时不写文件');
    picked = 'D:\\Notes\\识别.txt';
    assert.equal(await saveOcrText(backend, '第一行\r\n第二行\n', new Date()), true);
    assert.deepEqual(calls, [{path: 'D:\\Notes\\识别.txt', content: '第一行\r\n第二行\n', eol: 'LF', hasBom: false, enc: 'utf-8'}]);
});
