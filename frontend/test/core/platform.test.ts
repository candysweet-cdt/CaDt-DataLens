// platform.test.ts：运行平台判定（core/platform/platform.ts）护栏。
// 目标：detectPlatform 把平台串 / UA 稳定归到四档；iOS / Android 不误判成桌面平台；
// Node 测试环境（没有 navigator）按非 mac 处理，保证 Windows 行为不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import {detectPlatform, PLATFORM, IS_MAC, IS_WINDOWS} from '../../src/core/platform/platform.ts';

test('detectPlatform：常见平台串 / UA 归到四档', () => {
    assert.equal(detectPlatform('Win32', ''), 'windows');
    assert.equal(detectPlatform('', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows');
    assert.equal(detectPlatform('MacIntel', ''), 'mac');
    assert.equal(detectPlatform('', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'), 'mac');
    assert.equal(detectPlatform('Linux x86_64', ''), 'linux');
    assert.equal(detectPlatform('', 'Mozilla/5.0 (X11; Linux x86_64)'), 'linux');
    assert.equal(detectPlatform('', ''), 'unknown');
    assert.equal(detectPlatform(null, undefined), 'unknown');
});

test('detectPlatform：iOS / Android 不误判为桌面 mac / linux', () => {
    assert.equal(detectPlatform('', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), 'unknown');
    assert.equal(detectPlatform('', 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)'), 'unknown');
    assert.equal(detectPlatform('', 'Mozilla/5.0 (Linux; Android 14; Pixel 8)'), 'unknown');
});

test('Node 测试环境按非 mac 处理（Windows 行为不变）', () => {
    assert.equal(IS_MAC, false);
    assert.equal(IS_WINDOWS, PLATFORM === 'windows');
    assert.ok(['windows', 'mac', 'linux', 'unknown'].includes(PLATFORM), 'PLATFORM 必须是四档之一');
});
