param(
    [Parameter(Mandatory = $true)][string]$StatePath,
    [int]$MaxSeconds = 900
)

# fixture.ps1：内置桌面 MCP 验收台用的夹具窗口（tools/desktop-mcp-e2e/e2e.py 的对端）。
#
# 开两个 WinForms 窗口 A 与 B，窗口标题带 CDT-E2E-FIXTURE 字样，供 Snapshot(window=…) / Find(window=…)
# 按标题限定。按钮被点击时只往状态文件里记一行，不做任何别的事——模型点错了也不会有后果。
#
# 与 e2e.py 的两个接口（都是文件，避免进程间通信）：
#   · 状态文件 $StatePath：JSON，窗口句柄、A 的当前标题、输入框内容、点击记录、前台切换记录；
#   · 命令文件 "$StatePath.cmd"：每行一条 JSON，由定时器取走执行——
#       {"op":"reset"}                                              清空点击记录、输入框与标题
#       {"op":"setcounter","value":3}                               只改状态行显示的点击数（给读图用例用）
#       {"op":"activate","window":"A"}                              把 A（或 B）切到前台
#       {"op":"activate_after","window":"A","delay_ms":300}         delay 毫秒后把 A 切到前台
#       {"op":"activate_then","first":"A","then":"B","delay_ms":120} 先切 A，delay 毫秒后切 B（模拟被抢走）
#       {"op":"title","window":"A","text":"…"}                      改窗口标题
#       {"op":"stress","count":300}                               打开（count>0）或关闭（count=0）元素多的窗口 C
#       {"op":"close"}                                              关闭全部窗口并退出
#
# 关闭时把原因写进 "$StatePath.closed"（close-op / watchdog / closed-externally），供 e2e.py 判断
# 窗口是怎么没的。
#
# 窗口 C 按需打开：count 个名为 Stress-NNN 的按钮，用来量「元素多的窗口」建树在整次采集里的占比
# （方案第 3 节的补测）。它不参与任何点击场景，状态文件里的 hwndC 是它的句柄（没开时为 0）。
# 本文件必须保存为带 BOM 的 UTF-8（与 tools/check.ps1 相同）：Windows PowerShell 5.1 读无 BOM 的脚本
# 按 ANSI 解码，中文注释乱码后还会吞掉换行，直接报语法错误。
# 到点自动关闭（MaxSeconds），验收台异常退出时窗口不会一直留着。

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace E2E -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hWnd);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
'@

$script:TitleA = 'CDT-E2E-FIXTURE-A'
$script:TitleB = 'CDT-E2E-FIXTURE-B'
$script:TitleC = 'CDT-E2E-FIXTURE-C'
$script:formC = $null
$script:CommandPath = "$StatePath.cmd"
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
$script:clicks = New-Object System.Collections.ArrayList
$script:events = New-Object System.Collections.ArrayList
$script:cmdErrors = New-Object System.Collections.ArrayList
$script:cmdLine = 0
$script:counter = 0
$script:timers = New-Object System.Collections.ArrayList

function Get-NowMs {
    return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

function Get-Form([string]$name) {
    if ($name -eq 'A') { return $script:formA }
    return $script:formB
}

function Save-State {
    $state = [ordered]@{
        ready = $true
        hwndA = [int64]$script:formA.Handle
        hwndB = [int64]$script:formB.Handle
        hwndC = $(if ($script:formC) { [int64]$script:formC.Handle } else { 0 })
        titleA = $script:formA.Text
        text = $script:box.Text
        counter = $script:counter
        clicks = @($script:clicks)
        events = @($script:events)
        cmdErrors = @($script:cmdErrors)
    }
    $json = $state | ConvertTo-Json -Compress -Depth 6
    [System.IO.File]::WriteAllText($StatePath, $json, $script:Utf8)
}

function Set-Counter([int]$value) {
    $script:counter = $value
    $script:status.Text = "Status: clicked $value time(s)"
}

function Invoke-Activate([string]$name) {
    $form = Get-Form $name
    [void][E2E.Native]::SetForegroundWindow($form.Handle)
    $form.Activate()
    # 本进程不是前台进程时系统会拒绝切换，如实记下，验收台据此改走 MCP 的 App(switch) 重新拿前台。
    $ok = ([E2E.Native]::GetForegroundWindow() -eq $form.Handle)
    [void]$script:events.Add([ordered]@{ t = (Get-NowMs); op = 'activate'; window = $name; ok = $ok })
    # 定时器触发的切换不经过 Invoke-FixtureCommand，状态要在这里回写。
    Save-State
}

function Start-DelayedActivate([string]$name, [int]$delayMs) {
    # 每次一个新定时器，目标窗口挂在定时器自己的 Tag 上：两条延迟命令并存时互不覆盖。
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = [Math]::Max(1, $delayMs)
    $timer.Tag = $name
    $timer.Add_Tick({
            param($sender, $e)
            $target = [string]$sender.Tag
            $sender.Stop()
            $sender.Dispose()
            $script:timers.Remove($sender)
            Invoke-Activate $target
        })
    [void]$script:timers.Add($timer)
    $timer.Start()
}

function Invoke-FixtureCommand($command) {
    switch ($command.op) {
        'reset' {
            $script:clicks.Clear()
            $script:events.Clear()
            $script:cmdErrors.Clear()
            $script:box.Text = ''
            $script:formA.Text = $script:TitleA
            Set-Counter 0
        }
        'setcounter' { Set-Counter ([int]$command.value) }
        'activate' { Invoke-Activate ([string]$command.window) }
        'activate_after' { Start-DelayedActivate ([string]$command.window) ([int]$command.delay_ms) }
        'activate_then' {
            Invoke-Activate ([string]$command.first)
            Start-DelayedActivate ([string]$command.then) ([int]$command.delay_ms)
        }
        'title' { (Get-Form ([string]$command.window)).Text = [string]$command.text }
        'stress' {
            $count = [int]$command.count
            if ($count -gt 0) { Start-Stress $count } else { Stop-Stress }
        }
        'close' { Close-Fixture 'close-op' }
        default { throw "unknown op $($command.op)" }
    }
    Save-State
}

function Process-Commands {
    if (-not (Test-Path -LiteralPath $script:CommandPath)) { return }
    $lines = [System.IO.File]::ReadAllLines($script:CommandPath)
    while ($script:cmdLine -lt $lines.Length) {
        $line = $lines[$script:cmdLine]
        $script:cmdLine = $script:cmdLine + 1
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        try {
            Invoke-FixtureCommand ($line | ConvertFrom-Json)
        } catch {
            [void]$script:cmdErrors.Add("cmd: $_")
        }
    }
}

function Close-Fixture([string]$reason) {
    if ($script:closing) { return }
    $script:closing = $true
    # 关闭原因写到 "$StatePath.closed"：验收台据此区分「自己让关的」与「窗口被人从标题栏关掉」。
    # 只是诊断信息，写不出来也不该挡住关闭。
    try {
        $marker = @{ t = (Get-NowMs); reason = $reason } | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText("$StatePath.closed", $marker, $script:Utf8)
    } catch { }
    $script:pollTimer.Stop()
    $script:watchdog.Stop()
    Stop-Stress
    $script:formB.Close()
    $script:formA.Close()
}

function Stop-Stress {
    if (-not $script:formC) { return }
    $form = $script:formC
    $script:formC = $null
    $form.Close()
    $form.Dispose()
}

function Start-Stress([int]$count) {
    Stop-Stress
    $form = New-Object System.Windows.Forms.Form
    $form.Text = $script:TitleC
    $form.StartPosition = 'Manual'
    # 放在 A、B 的下方，不遮住它们。
    $form.Location = New-Object System.Drawing.Point(40, 330)
    $form.ClientSize = New-Object System.Drawing.Size(1000, 560)
    $form.TopMost = $true
    $form.FormBorderStyle = 'Sizable'
    $form.ShowInTaskbar = $false
    for ($i = 0; $i -lt $count; $i++) {
        $column = $i % 6
        $row = [Math]::Floor($i / 6)
        [void](New-Button $form ('Stress-{0:D3}' -f $i) (15 + $column * 165) (15 + $row * 40) "s$i" 'C')
    }
    # 被人从标题栏关掉时清掉引用，否则状态文件读句柄会抛异常、后面的命令全部失败。
    $form.Add_FormClosed({ $script:formC = $null; Save-State })
    $script:formC = $form
    $form.Show()
}

function New-Button($form, [string]$text, [int]$x, [int]$y, [string]$control, [string]$window) {
    $button = New-Object System.Windows.Forms.Button
    $button.Text = $text
    $button.Location = New-Object System.Drawing.Point($x, $y)
    $button.Size = New-Object System.Drawing.Size(150, 32)
    $button.Tag = "$window|$control"
    $button.Add_Click({
            param($sender, $e)
            $parts = $sender.Tag.Split('|')
            [void]$script:clicks.Add([ordered]@{
                    t = (Get-NowMs); window = $parts[0]; control = $parts[1]; text = $script:box.Text
                })
            Set-Counter ($script:counter + 1)
            Save-State
        })
    $form.Controls.Add($button)
    return $button
}

# ---- 窗口 A：唯一名称的按钮、三个同名按钮、一个输入框 ----
$script:formA = New-Object System.Windows.Forms.Form
$script:formA.Text = $script:TitleA
$script:formA.StartPosition = 'Manual'
$script:formA.Location = New-Object System.Drawing.Point(40, 40)
$script:formA.ClientSize = New-Object System.Drawing.Size(530, 190)
$script:formA.TopMost = $true
# 可缩放、可最大化：MCP 的窗口枚举只列「可最小化且可最大化」的窗口，夹具要像普通应用窗口一样被列进去。
$script:formA.FormBorderStyle = 'Sizable'
$script:formA.ShowInTaskbar = $false

$script:status = New-Object System.Windows.Forms.Label
$script:status.Location = New-Object System.Drawing.Point(15, 12)
$script:status.Size = New-Object System.Drawing.Size(500, 24)
$script:status.Text = 'Status: clicked 0 time(s)'
$script:formA.Controls.Add($script:status)

[void](New-Button $script:formA 'Unique-Alpha' 15 50 'alpha' 'A')
[void](New-Button $script:formA 'Unique-Beta' 185 50 'beta' 'A')
[void](New-Button $script:formA 'Duplicate' 355 50 'dup0' 'A')
[void](New-Button $script:formA 'Duplicate' 15 95 'dup1' 'A')
[void](New-Button $script:formA 'Duplicate' 185 95 'dup2' 'A')

$script:boxLabel = New-Object System.Windows.Forms.Label
$script:boxLabel.Location = New-Object System.Drawing.Point(15, 148)
$script:boxLabel.Size = New-Object System.Drawing.Size(120, 24)
# 标签文字不与输入框的无障碍名称相同：Find 按名称匹配，重名会让输入框变成「匹配不唯一」。
$script:boxLabel.Text = 'Alpha input:'
$script:formA.Controls.Add($script:boxLabel)

$script:box = New-Object System.Windows.Forms.TextBox
$script:box.Location = New-Object System.Drawing.Point(140, 144)
$script:box.Size = New-Object System.Drawing.Size(365, 26)
$script:box.AccessibleName = 'TextBox-Alpha'
$script:box.Add_TextChanged({ Save-State })
$script:formA.Controls.Add($script:box)

# ---- 窗口 B：也有一个同名按钮，用来验证 window= 的限定 ----
$script:formB = New-Object System.Windows.Forms.Form
$script:formB.Text = $script:TitleB
$script:formB.StartPosition = 'Manual'
$script:formB.Location = New-Object System.Drawing.Point(620, 40)
$script:formB.ClientSize = New-Object System.Drawing.Size(340, 95)
$script:formB.TopMost = $true
$script:formB.FormBorderStyle = 'Sizable'
$script:formB.ShowInTaskbar = $false
[void](New-Button $script:formB 'Duplicate' 15 20 'dupB' 'B')
[void](New-Button $script:formB 'Unique-Gamma' 185 20 'gamma' 'B')

# 走到这里时没有 closing 标记，说明窗口 A 不是自己关的（标题栏的 ×、Alt+F4 之类）。
$script:formA.Add_FormClosed({
    if (-not $script:closing) { Close-Fixture 'closed-externally' }
})
$script:closing = $false

$script:pollTimer = New-Object System.Windows.Forms.Timer
$script:pollTimer.Interval = 20
$script:pollTimer.Add_Tick({
        try { Process-Commands } catch { [void]$script:cmdErrors.Add("poll: $_") }
    })

$script:watchdog = New-Object System.Windows.Forms.Timer
$script:watchdog.Interval = [Math]::Max(1000, $MaxSeconds * 1000)
$script:watchdog.Add_Tick({ Close-Fixture 'watchdog' })

# 先把窗口画出来再写状态文件：句柄要到句柄创建之后才有效。
$script:formA.Add_Shown({
        $script:formB.Show()
        Save-State
        $script:pollTimer.Start()
        $script:watchdog.Start()
    })

[System.Windows.Forms.Application]::Run($script:formA)
