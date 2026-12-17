import assert from 'node:assert/strict';
import {test} from 'node:test';
import {aiClampText} from '../../../src/ai/core/ai-text.ts';
import {normalizeActionApprovalSpec} from '../../../src/ai/security/ai-app-approval.ts';
import {normalizeSearchOptions} from '../../../src/ai/tools/ai-search-advanced.ts';

test('search limit zero keeps the default or explicit legacy maxResults', () => {
    assert.equal(normalizeSearchOptions({limit: 0}).limit, 50);
    assert.equal(normalizeSearchOptions({limit: 0, maxResults: 300}).limit, 300);
});

test('shared text cap preserves whitespace and existing slice semantics', () => {
    assert.equal(aiClampText('  A\n  B  ', 6), '  A\n  ');
    assert.equal(aiClampText('abc', -1), 'ab');
    assert.equal(aiClampText('abc', 0), '');
    assert.equal(aiClampText(null, 10), '');
    assert.equal(aiClampText(0, 10), '0');
});

test('approval only collapses display labels, not target or script text', () => {
    const text = '  A\n  B  ';
    const result = normalizeActionApprovalSpec({
        title: text, target: text, scriptHash: 'bs-1234abcd', scriptText: text,
    });
    assert.ok(result.ok);
    assert.equal(result.spec.title, 'A B');
    assert.equal(result.spec.target, 'A\n  B');
    assert.equal(result.spec.scriptText, text);
});
