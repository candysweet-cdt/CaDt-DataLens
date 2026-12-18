param(
    # 跳过整个门禁（仅维护者；必须同时给 -Reason，否则退出码 3）
    [switch]$Skip,
    # 跳过原因（≥8 字符、不得是占位词）；会打印成 gate-skip footer 供写进提交信息
    [string]$Reason = "",
    # 首个失败即停（只想确认第一步时用；默认五步全跑，一次给出全局红灯面）
    [switch]$FailFast
)

# check.ps1：提交前全量门禁（双击入口 tools\check.cmd；AI 用 powershell -NoProfile -File tools\check.ps1）。
# 契约的唯一真源是 docs/collaboration/gates.md（命令 / 退出码 / 输出格式 / 红灯四分类）——改本脚本必须同步
# 改那份文档，反之亦然。与 tools/rebuild-exe.ps1 的分工：本脚本答「这次改动能不能提交」（五步：类型生成 / 前端分层 / Go 测试 / 前端测试 / 交叉编译），
# rebuild-exe 答「能不能产出一个可运行的 exe」（三步 + 构建替换）；两者并列、互不调用。
# 只判定不修复：缺依赖只打印修复命令，绝不自动 install / build（否则门禁变成顺手构建器）。
# 不接管道（不把子进程输出 tee 到文件、不用 2>&1 管道、不把输出转成字符串对象再打印）：日志由 Start-Transcript 在宿主层
# 记录，不改子进程 stdout 的句柄类型 —— 本机 Node 22.23.x 的 stdout 帧解析缺陷经管道会显著抬高触发概率。
# 退出码：0 全绿 / 1 有步骤真失败 / 2 环境未自举 / 3 跳过参数不合法。

$ErrorActionPreference = "Continue"
# native 命令的 stderr 不能被 ErrorActionPreference=Stop 打断（pwsh 7.3+ 才认这个变量，5.1 下赋值无害）
$PSNativeCommandUseErrorActionPreference = $false
# 子进程输出按 UTF-8 解码：node / npm 输出是 UTF-8，GBK 控制台会把中文与 ✔ 解成乱码
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$root = Split-Path -Parent $PSScriptRoot
$frontend = Join-Path $root "frontend"
$logDir = Join-Path $root ".cadt\tmp"
$logPath = Join-Path $logDir ("check-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".log")
if (-not (Test-Path $logDir)) { $null = New-Item -ItemType Directory -Force -Path $logDir }

function Write-Title([string]$Text) { Write-Host ""; Write-Host $Text -ForegroundColor Cyan }
function Write-Bad([string]$Text) { Write-Host $Text -ForegroundColor Red }
function Write-Warn([string]$Text) { Write-Host $Text -ForegroundColor Yellow }
function Write-Note([string]$Text) { Write-Host $Text -ForegroundColor DarkGray }

# 跳过参数不合法一律退出码 3（与测试真失败的 1、未自举的 2 区分）
function Exit-BadSkip([string]$Message) {
    Write-Host ""
    Write-Bad "[跳过参数不合法] $Message"
    Write-Bad "退出码 3（跳过参数不合法）。本次既未跳过，也未运行任何步骤。"
    exit 3
}

$script:transcriptOn = $false
try {
    try { [void](Start-Transcript -Path $logPath -Force); $script:transcriptOn = $true } catch { $script:transcriptOn = $false }

    if ($Skip) {
        $why = ""
        if ($Reason) { $why = $Reason.Trim() }
        if (-not $why) { Exit-BadSkip '-Skip 必须同时给出 -Reason "<原因>"。' }
        if (@('test', 'skip', 'todo', 'fix', '稍后', '待补') -contains $why.ToLowerInvariant()) { Exit-BadSkip "-Reason 不能是占位词（$why）。" }
        if ($why.Length -lt 8) { Exit-BadSkip "-Reason 至少 8 个字符（当前 $($why.Length) 个）。" }

        $who = ""
        try { $who = (& git config user.name) } catch { $who = "" }
        if ($who) { $who = ([string]$who).Trim() } else { $who = "" }
        if ($who -ne "OraSkyC") {
            Exit-BadSkip "只有维护者（git config user.name = OraSkyC）可以跳过门禁；当前：$who。注意这是软约定，可伪造，不是安全边界。"
        }

        Write-Host ""
        Write-Warn "⚠ 你正在跳过硬门禁（tools/check.ps1）。跳过不产生绿灯，只产生一条留痕义务。"
        Write-Warn "确认后本脚本会打印可直接粘贴的 footer；提交信息里必须有以 gate-skip: 开头的行。"
        Write-Host "确认跳过请输入 skip（其他任意输入将中止）：" -ForegroundColor Yellow
        $confirm = $null
        try { $confirm = [System.Console]::In.ReadLine() } catch { $confirm = $null }
        if ([string]::IsNullOrWhiteSpace($confirm) -or $confirm.Trim() -ne "skip") {
            Exit-BadSkip "未输入 skip，已中止（既未跳过，也未运行任何步骤）。"
        }

        Write-Host ""
        Write-Warn "──────── 门禁已跳过（gate-skip）────────"
        Write-Host "请把下面两行放进本次提交信息："
        Write-Warn ("gate-skip: " + $why)
        Write-Warn ("gate-skip-who: " + $who)
        Write-Note "校验：git log -1 --format=%B 里必须有一行以 gate-skip: 开头。"
        Write-Host ""
        Write-Host "结果：SKIPPED   退出码：0"
        Write-Note "完整日志：$logPath"
        exit 0
    }

    # ---------- 第 0 步：前置自举检查（缺件退出码 2，不进入后续步骤）----------
    Write-Title "[0/5] 自举检查（缺件直接中止，退出码 2；这不是测试红灯）"
    $missing = New-Object System.Collections.ArrayList

    $nodeText = ""
    try { $nodeText = (& node -v) } catch { $nodeText = "" }
    if ($nodeText) { $nodeText = ([string]$nodeText).Trim() }
    $nodeOk = $false
    if ($nodeText -match '^v(\d+)\.(\d+)') {
        $nodeMajor = [int]$Matches[1]
        $nodeMinor = [int]$Matches[2]
        if ($nodeMajor -gt 22 -or ($nodeMajor -eq 22 -and $nodeMinor -ge 18)) { $nodeOk = $true }
    }
    if (-not $nodeOk) {
        $shown = "未找到"
        if ($nodeText) { $shown = $nodeText }
        $null = $missing.Add("[0/5] 缺少 Node.js ≥ 22.18（原生类型剥离，跑 .ts 测试所需）。当前：$shown")
        $null = $missing.Add("       修复：安装 Node.js 22.18+ 并加入 PATH")
    }

    $goText = ""
    try { $goText = (& go version) } catch { $goText = "" }
    if (-not $goText) {
        $null = $missing.Add("[0/5] 找不到 go。需要 Go 1.26+。")
        $null = $missing.Add("       修复：安装 Go 1.26+ 并加入 PATH")
    }

    if (-not (Test-Path (Join-Path $frontend "node_modules"))) {
        $null = $missing.Add("[0/5] 缺 frontend/node_modules（前端依赖未安装）。")
        $null = $missing.Add("       修复：cd frontend && npm install")
    }
    if (-not (Test-Path (Join-Path $frontend "dist\index.html"))) {
        $null = $missing.Add('[0/5] 缺 frontend/dist（被 .gitignore 排除，但 main.go:24 以 //go:embed all:frontend/dist 编入根包——缺它 go test 会以 "pattern all:frontend/dist: no matching files found" 失败，这不是测试红灯）。')
        $null = $missing.Add("       修复：cd frontend && npm run build")
    }

    if ($missing.Count -gt 0) {
        Write-Host ""
        foreach ($item in $missing) { Write-Bad $item }
        Write-Host ""
        Write-Bad "环境未自举：未进入任何测试步骤（不要把上面的编译错误当成测试红灯）。"
        Write-Host "结果：UNBOOTSTRAPPED   退出码：2   用时：0.0s"
        Write-Note "完整日志：$logPath"
        exit 2
    }
    Write-Note "自举 OK（node $nodeText · go OK · node_modules · dist）"

    # ---------- 第 1–5 步 ----------
    $steps = @(
        @{Index = 1; Label = "绑定类型"; CmdText = "node scripts/gen-backend-types.mjs --check"; Dir = $root },
        @{Index = 2; Label = "前端分层"; CmdText = "npm run -s test:arch"; Dir = $frontend },
        @{Index = 3; Label = "Go 测试"; CmdText = "go test ./... -timeout 300s"; Dir = $root },
        @{Index = 4; Label = "前端测试"; CmdText = "npm run -s test:runtime"; Dir = $frontend },
        # 交叉编译：Windows 上永远是绿的，只有它能把「平台无关文件引用了 *_windows.go 的符号」照出来
        # （2026-12 事故：appIconID 缺桩，三目标全红却带着四步全绿合入）。~6s。
        @{Index = 5; Label = "交叉编译"; CmdText = "tools/check-crossbuild.ps1（linux/darwin 三目标）"; Dir = $root }
    )

    # 步骤执行器：不返回值（native stdout 会落到函数输出流，返回值会被污染），退出码经 $script:stepCode 传出。
    # 所有子进程直接输出到控制台，不接管管道。
    function Invoke-GateStep {
        param([int]$Index, [string]$Label, [string]$CmdText, [string]$Dir)
        $script:stepCode = 1
        $watch = [System.Diagnostics.Stopwatch]::StartNew()
        Push-Location $Dir
        try {
            switch ($Index) {
                1 { & node scripts/gen-backend-types.mjs --check; $script:stepCode = $LASTEXITCODE }
                2 { & npm run -s test:arch; $script:stepCode = $LASTEXITCODE }
                3 {
                    & go test ./... -timeout 300s
                    $script:stepCode = $LASTEXITCODE
                    if ($script:stepCode -eq 0) {
                        & go -C tools/desktop-probe test ./... -timeout 120s
                        $script:stepCode = $LASTEXITCODE
                    }
                }
                4 { & npm run -s test:runtime; $script:stepCode = $LASTEXITCODE }
                # 子进程跑，避免交叉编译脚本里的 exit 影响本脚本作用域
                5 { & powershell -NoProfile -File (Join-Path $PSScriptRoot 'check-crossbuild.ps1'); $script:stepCode = $LASTEXITCODE }
            }
        } catch {
            Write-Bad ("[步骤异常] " + $_.Exception.Message)
            $script:stepCode = 1
        } finally {
            Pop-Location
        }
        $watch.Stop()
        $verdict = "PASS"
        if ($script:stepCode -ne 0) { $verdict = "FAIL" }
        $line = ("[{0}/5] {1,-8} {2,-46} ... {3} ({4}s)" -f $Index, $Label, $CmdText, $verdict, $watch.Elapsed.TotalSeconds.ToString("0.0"))
        if ($script:stepCode -ne 0) { Write-Bad $line } else { Write-Host $line -ForegroundColor Green }
    }

    Write-Title "门禁步骤（默认收集全部失败，不 fail-fast；-FailFast 可停在首个失败）"
    $failures = New-Object System.Collections.ArrayList
    $ranCount = 0
    $totalWatch = [System.Diagnostics.Stopwatch]::StartNew()
    foreach ($step in $steps) {
        Invoke-GateStep -Index $step.Index -Label $step.Label -CmdText $step.CmdText -Dir $step.Dir
        $ranCount = $ranCount + 1
        if ($script:stepCode -ne 0) {
            $null = $failures.Add($step)
            if ($FailFast) { Write-Warn "已按 -FailFast 停在 [$($step.Index)/5]。" ; break }
        }
    }
    $totalWatch.Stop()

    # 日志行号定位（transcript 可能尚未刷盘：拿不到就退回 grep 提示，绝不编造行号）
    $script:logLines = @()
    try { $script:logLines = @(Get-Content -Path $logPath -ErrorAction Stop) } catch { $script:logLines = @() }
    function Get-LogLineOf([string]$Pattern) {
        if (-not $script:logLines) { return 0 }
        for ($i = 0; $i -lt $script:logLines.Count; $i++) { if ($script:logLines[$i] -match $Pattern) { return $i + 1 } }
        return 0
    }

    $exitCode = 0; $verdictAll = "PASS"
    if ($failures.Count -gt 0) { $exitCode = 1; $verdictAll = "FAIL" }
    Write-Title "──────── 门禁汇总 ────────"
    $summary = ("结果：{0}   退出码：{1}   用时：{2}s" -f $verdictAll, $exitCode, $totalWatch.Elapsed.TotalSeconds.ToString("0.0"))
    if ($exitCode -eq 0) { Write-Host $summary -ForegroundColor Green } else { Write-Bad $summary }

    if ($failures.Count -eq 0) {
        Write-Host "五步全绿。" -ForegroundColor Green
    } else {
        $ids = @()
        foreach ($item in $failures) { $ids += [string]$item.Index }
        Write-Host ("失败步骤：" + ($ids -join " / "))
        foreach ($item in $failures) {
            $lineNo = Get-LogLineOf ("\[" + $item.Index + "/5\] ")
            $head = "  · [" + $item.Index + "/5] " + $item.Label + " → 日志：" + $logPath
            if ($lineNo -gt 0) { Write-Host ($head + "（第 " + $lineNo + " 行起）") }
            else { Write-Host ($head + '（定位：grep -n "\[' + $item.Index + '/5\]" ' + $logPath + "）") }
        }
        Write-Host ""
        Write-Host "分诊提示（S8，分类见 docs/collaboration/gates.md）："
        Write-Host '  · 若报 "no matching files found" / "cannot find package" → 环境未自举（退出码应为 2；若为 1 请检查 dist）'
        Write-Host '  · 若报 "新增 N 条" / "基线" → 基线漂移，按基线纪律处理，不要直接改数字'
        Write-Host '  · 若报 "Unable to deserialize cloned data" / 超时 → 可能为已知上游 bug，降并发只降概率'
        Write-Host "  · 其余 → 真失败，改代码"
    }
    if ($ranCount -lt $steps.Count) { Write-Warn "（-FailFast：剩余 $($steps.Count - $ranCount) 步未执行）" }
    Write-Note "完整日志：$logPath"

    exit $exitCode
} finally {
    if ($script:transcriptOn) { try { [void](Stop-Transcript) } catch { } }
}
