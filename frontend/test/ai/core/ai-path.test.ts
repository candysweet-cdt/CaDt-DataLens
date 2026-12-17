// ai-path.test.ts —— AI 域路径纯函数（ai-path.ts）：长路径展示用的尾部保留省略。

import test from 'node:test';
import assert from 'node:assert/strict';
import {aiShortenPathForDisplay} from '../../../src/ai/core/ai-path.ts';

test('aiShortenPathForDisplay：长路径保留末尾 3 段，前缀折叠成 …', () => {
    assert.equal(
        aiShortenPathForDisplay('C:/Users/admin/AppData/Roaming/CandySweet/CaDt-DataLens/ai-logs'),
        '…/CandySweet/CaDt-DataLens/ai-logs',
    );
    // 分隔符风格跟随输入：反斜杠路径不改成正斜杠
    assert.equal(
        aiShortenPathForDisplay('C:\\Users\\admin\\AppData\\Roaming\\CandySweet\\CaDt-DataLens\\ai-logs'),
        '…\\CandySweet\\CaDt-DataLens\\ai-logs',
    );
});

test('aiShortenPathForDisplay：短路径 / 空值 / 自定义段数', () => {
    assert.equal(aiShortenPathForDisplay('D:/data/ai-logs'), 'D:/data/ai-logs');
    assert.equal(aiShortenPathForDisplay(''), '');
    assert.equal(aiShortenPathForDisplay(null), '');
    assert.equal(aiShortenPathForDisplay('C:/a/b/c/d', 2), '…/c/d');
    // 非法段数（0 / NaN）回落 3 段
    assert.equal(aiShortenPathForDisplay('C:/a/b/c/d', 0), '…/b/c/d');
    assert.equal(aiShortenPathForDisplay('C:/a/b/c/d', NaN), '…/b/c/d');
});
