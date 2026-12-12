// 一键重建脚本的打包入口、图标资源与 Shell 缓存刷新护栏。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const script = readFileSync(join(root, 'tools', 'rebuild-exe.ps1'), 'utf8');
const devCmd = readFileSync(join(root, 'tools', 'rebuild-exe-dev.cmd'), 'utf8');

test('rebuild-exe 校验 syso 非空，避免无图标资源静默构建', () => {
    assert.ok(script.includes('Test-Path -LiteralPath $syso'));
    assert.ok(script.includes('Length -lt 1024'));
    assert.ok(script.includes('wails3 generate syso 未生成有效资源文件'));
});

test('rebuild-exe 先移走旧文件，避免同名覆盖保留白页缓存', () => {
    const moveAt = script.indexOf('Move-Item -LiteralPath $target -Destination $aside -Force');
    const clearAt = script.indexOf('Clear-ShellIcon $target');
    const copyAt = script.indexOf('Copy-Item $binExe $target -Force');
    const updateAt = script.indexOf('Update-ShellIcon $target');
    assert.ok(moveAt > 0 && clearAt > moveAt && copyAt > clearAt && updateAt > copyAt);
});

test('rebuild-exe 通知 Shell 删除旧项并刷新新项图标缓存', () => {
    assert.ok(script.includes('function Notify-ShellFile([string]$Path, [int]$EventId)'));
    assert.ok(script.includes('SHChangeNotify($EventId, 0x00000005, $Path, $null)'));
    assert.ok(script.includes('Notify-ShellFile $Path 0x00000000'));
    assert.ok(script.includes('Notify-ShellFile $Path 0x00002000'));
    assert.ok(script.includes('Notify-ShellFile $Path 0x00000002'));
});

test('rebuild-exe-dev.cmd 是 -Devtools 构建的双击入口', () => {
    // devtools 标签决定 Wails 是否保留 WebView2 开发者工具；这个入口必须
    // 显式传 -Devtools，否则产物与普通 rebuild-exe.cmd 无异、按钮点了没反应。
    assert.ok(devCmd.includes('rebuild-exe.ps1" -Devtools'), 'dev 入口应调用 rebuild-exe.ps1 -Devtools');
    assert.ok(!devCmd.includes('rebuild-exe.ps1" %*'), 'dev 入口不应是无参数透传的普通入口');
});

test('rebuild-exe-diagnostic.cmd 使用独立的诊断版产物', () => {
    const diagnosticCmd = readFileSync(join(root, 'tools', 'rebuild-exe-diagnostic.cmd'), 'utf8');
    assert.match(diagnosticCmd, /rebuild-exe\.ps1" -Diagnostic %\*/);
    assert.match(script, /if \(\$Diagnostic\) \{\s+\$binExe = Join-Path \$root "build\\bin\\CaDt-DataLens-diagnostic\.exe"\s+\$target = \$binExe/);
    assert.match(script, /if \(-not \$Diagnostic\) \{ Update-PortableExe \}/);
    const preparation = script.split('function Build-AndReplace {')[1].split('    Push-Location $root')[0];
    const [diagnostic, portable] = preparation.split('} else {');
    assert.match(diagnostic, /if \(\$Diagnostic\) \{/);
    assert.doesNotMatch(diagnostic, /Stop-RunningInstances/);
    assert.match(portable, /if \(-not \$KeepRunning\) \{ Stop-RunningInstances \}/);
});

test('rebuild-exe 的测试步骤经 Invoke-Logged 归一化，不把 stderr 渲染成 NativeCommandError 噪声', () => {
    // PS 5.1 下 `& native 2>&1 | Tee-Object` 会把 stderr 每一行包成 ErrorRecord，控制台再按
    // 错误格式打印整块「所在位置 / CategoryInfo / FullyQualifiedErrorId」——npm 的「ℹ test/ 零诊断」
    // 这类提示明明只是信息却看着像报错。真源是 Invoke-Logged（逐条 [string] 还原成纯文本）。
    assert.ok(script.includes('function Invoke-Logged([string]$LogPath, [scriptblock]$Command)'));
    const bare = script.split(/\r?\n/).filter((line) => /2>&1\s*\|\s*Tee-Object/.test(line));
    assert.deepEqual(bare, [], '只有 Invoke-Logged 内部可以合并 2>&1 后 tee，步骤处不要裸接管道');
    for (const step of [
        'Invoke-Logged $testLog { & node scripts/gen-backend-types.mjs --check }',
        'Invoke-Logged $testLog { & go test ./... -timeout 4m }',
        'Invoke-Logged $testLog { & npm test }',
    ]) {
        assert.ok(script.includes(step), '测试步骤应走 Invoke-Logged：' + step);
    }
});
