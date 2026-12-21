// ai-step-trace.ts：引用块只投影可见的活动类型和终态，绝不从思考正文推断标题。
// 收尾摘要按实际工具记录统计，不按 assistant.toolCalls 或 DOM 数量去猜。

type Step = {
    role?: string; name?: string; status?: string; interrupted?: boolean; activityStatus?: string;
    ask?: unknown; approval?: {state?: string}; envAsk?: {state?: string};
    agent?: {state?: string}; bg?: {state?: string; code?: string | number}; gen?: {status?: string};
};
type Outcome = {tone: 'done' | 'running' | 'attention' | 'error'; label: string};

export function quoteStepOutcome(m: Step, fallback: string): Outcome {
    const gate = m.approval?.state || m.envAsk?.state;
    const task = m.agent?.state || m.bg?.state || m.gen?.status;
    if (m.interrupted) return {tone: 'attention', label: '中断 · 结果未知'};
    if (gate === 'pending') return {tone: 'running', label: m.envAsk ? '等待确认' : '等待审批'};
    if (gate === 'denied' || m.activityStatus === 'denied') return {tone: 'attention', label: '已拒绝'};
    if (gate === 'cancelled' || m.status === 'cancelled') return {tone: 'attention', label: '已取消'};
    if (task === 'stopped' || m.status === 'stopped') return {tone: 'attention', label: '已停止'};
    if (m.bg?.state === 'exited' && m.bg.code != null && Number(m.bg.code) !== 0) {
        if (!/^-?\d{1,11}$/.test(String(m.bg.code))) return {tone: 'error', label: '异常退出'};
        return {tone: 'error', label: '退出码 ' + String(m.bg.code).slice(0, 12)};
    }
    if (gate === 'failed' || task === 'error' || task === 'failed' || m.status === 'error' || m.status === 'failed') {
        return {tone: 'error', label: '失败'};
    }
    if (task === 'running' || m.status === 'running' || m.status === 'pending') {
        return {tone: 'running', label: task === 'running' ? '运行中' : fallback};
    }
    return {tone: 'done', label: fallback};
}

function activity(name: string): string {
    switch (name) {
        case 'read_file': case 'code_outline': case 'list_dir': case 'read_image': case 'read_video': return '查看';
        case 'search_text': case 'glob': case 'web_search': return '搜索';
        case 'write_file': case 'edit_file': case 'delete_file': return '文件操作';
        case 'run_command': case 'background_command': return '命令';
        case 'web_fetch': case 'hidden_browser_read': return '网页';
        case 'spawn_agent': case 'wait_agent': case 'agent_send': return '子代理';
        default: return name.startsWith('browser_') ? '浏览器' : name.startsWith('desktop_') ? '桌面' : '工具';
    }
}

/** 只在收尾时生成，不扫描或解码 arguments、正文或输出；一个批次工具只算一次。
 *  文案沿用 ZCode 的摘要组写法（已查阅 N 项，已执行 N 命令，已修改 N 文件），
 *  用中文逗号分隔、不使用中点。 */
export function quoteStepSummary(items: Array<{message: Step}>): string {
    let explore = 0, run = 0, changed = 0, other = 0;
    let calls = 0, errors = 0, interrupted = 0, denied = 0;
    for (const {message} of items) {
        if (message.role !== 'tool' || message.ask) continue;
        const label = activity(String(message.name || ''));
        if (label === '查看' || label === '搜索' || label === '网页') explore++;
        else if (label === '命令') run++;
        else if (label === '文件操作') changed++;
        else other++;
        const outcome = quoteStepOutcome(message, '');
        if (outcome.tone === 'error') errors++;
        if (outcome.tone === 'attention') {
            if (outcome.label === '已拒绝') denied++;
            else interrupted++;
        }
        calls++;
    }
    if (!calls) return '';
    const parts: string[] = [];
    if (explore) parts.push('已查阅 ' + explore + ' 项');
    if (run) parts.push('已执行 ' + run + ' 命令');
    if (changed) parts.push('已修改 ' + changed + ' 文件');
    if (other) parts.push(calls === other ? calls + ' 次工具调用' : '其他操作 ' + other + ' 次');
    if (errors) parts.push(errors + ' 次失败');
    if (denied) parts.push(denied + ' 次拒绝');
    if (interrupted) parts.push(interrupted + ' 次未完成');
    return parts.join('，');
}

// 仅用于显示已执行命令。命中后整行省略，避免只遮住引号内的第一个词；不改变审批原文。
export function hasSensitiveStepArgs(value: string): boolean {
    return /(?:bearer\s+|(?:token|password|passwd|pwd|api[-_]?key|secret|authorization|credential|private[-_]?key|cookie)["']?(?:\s*[=:]|\s+\S)|https?:\/\/[^/\s]+@)/i.test(value);
}

// 引用块收起的命令摘要：白名单程序只显示「程序 + 公开子命令 / 参数」（前 3 个词里只有命中
// 白名单的才会被印出来，敏感值不会跟着露出来）；白名单外的程序显式短文本整条显示（作者
// 2026-12-19：藏起来只剩一行「终端」，看不出跑了什么），含疑似凭据时整段隐去。
const SAFE_COMMAND_PROGRAMS = new Set([
    // JS / TS
    'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'corepack', 'tsc', 'tsx',
    'vite', 'vitest', 'jest', 'eslint', 'prettier', 'esbuild', 'rollup', 'webpack', 'turbo', 'nx',
    // Go / Wails
    'go', 'gofmt', 'wails', 'wails3', 'cadt',
    // Python
    'python', 'python3', 'pip', 'pip3', 'pipx', 'uv', 'poetry', 'pytest', 'ruff', 'mypy',
    // JVM / .NET / C / C++ / Rust
    'java', 'javac', 'jar', 'mvn', 'gradle', 'gradlew', 'kotlin', 'dotnet', 'msbuild',
    'gcc', 'g++', 'clang', 'clang++', 'cmake', 'ninja', 'make', 'cargo', 'rustc', 'rustup',
    // Ruby / PHP
    'ruby', 'gem', 'bundle', 'rake', 'php', 'composer',
    // 版本控制 / 检索 / 文件
    'git', 'rg', 'fd', 'grep', 'find', 'findstr', 'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc',
    'diff', 'patch', 'tar', 'zip', 'unzip', '7z', 'cp', 'copy', 'mv', 'move', 'rm', 'del', 'mkdir', 'rmdir',
    // Shell / 系统 / 容器 / 网络
    'pwsh', 'powershell', 'bash', 'sh', 'zsh', 'cmd', 'where', 'which',
    'tasklist', 'taskkill', 'net', 'netstat', 'ipconfig', 'winget', 'choco', 'scoop', 'robocopy', 'xcopy',
    'docker', 'docker-compose', 'kubectl', 'podman', 'curl', 'wget',
]);

const SAFE_COMMAND_SUBCOMMANDS = new Set([
    // 包管理 / 构建 / 测试
    'run', 'test', 'build', 'check', 'typecheck', 'lint', 'fmt', 'format', 'dev', 'start', 'install',
    'add', 'remove', 'uninstall', 'ci', 'pack', 'publish', 'exec', 'dlx', 'create', 'init', 'new',
    'update', 'upgrade', 'outdated', 'audit', 'why', 'clean', 'serve', 'preview', 'watch', 'debug',
    'bench', 'coverage', 'info', 'compile', 'restore', 'ps',
    // npx / dlx 直接跟的工具名（否则「npx vitest run」只能显示到 npx）
    'vitest', 'jest', 'tsc', 'tsx', 'vite', 'eslint', 'prettier', 'esbuild', 'wails3', 'playwright', 'cypress',
    // git / 通用子命令
    'status', 'diff', 'show', 'log', 'list', 'ls', 'version', 'vet', 'commit', 'push', 'pull', 'fetch',
    'merge', 'rebase', 'stash', 'branch', 'tag', 'remote', 'clone', 'switch', 'reset', 'apply',
    'worktree', 'rev-parse', 'describe', 'blame', 'reflog', 'cherry-pick', 'revert', 'grep', 'compose',
    // 参数
    '--version', '--help', '-v', '-h',
]);

/** 使用现有显示名而非解析原始 arguments，限制敏感类型在自动展开的时间线里的内容。 */
export function quoteStepPrimary(name: string, display: string): string {
    if (name === 'run_command' || name === 'background_command') {
        const command = display.trim().replace(/\s+/g, ' ');
        if (!command) return '';
        const parts = command.split(' ', 3);
        const program = String(parts[0] || '')
            .replace(/^(?:\.\/|\.\\)/, '')
            .replace(/\.(?:exe|cmd|bat)$/i, '')
            .toLowerCase();
        const clip = (text: string) => (text.length > 64 ? text.slice(0, 64) + '…' : text);
        if (SAFE_COMMAND_PROGRAMS.has(program)) {
            // 已知程序：只印程序 + 公开子命令。后续词不在白名单即止（`git commit -m "x"` → `git commit`），
            // 所以没把整条命令过凭据门也不会把敏感值漏到行上。
            const safe = [parts[0]];
            for (const part of parts.slice(1)) {
                if (!SAFE_COMMAND_SUBCOMMANDS.has(part)) break;
                safe.push(part);
            }
            return clip(safe.join(' '));
        }
        // 白名单外的程序也显示（作者 2026-12-19）：藏起来只剩一行「终端」，看不出跑了什么。
        // 这里印的是原命令前 64 字，所以必须先过凭据门——含 token / password / 带凭据 URL 的
        // 整段不显示（正文卡里已有「…（参数已隐藏）」说明）。
        if (hasSensitiveStepArgs(command)) return '';
        return clip(command);
    }
    // 未识别工具通常把截断的原始参数当成主标题。引用块不复用它，也不复述输入、脚本、提示词。
    if (/^\s*[\[{]/.test(display)) return '';
    switch (name) {
        case 'web_fetch': case 'browser_navigate': case 'hidden_browser_read':
            try {return new URL(display).hostname;} catch {return '';}
        case 'read_file': case 'write_file': case 'edit_file': case 'delete_file': case 'list_dir':
        case 'code_outline': case 'read_image': case 'read_video': case 'ocr': case 'transcribe_audio':
        case 'search_text': case 'web_search': case 'glob':
        case 'spawn_agent': case 'wait_agent': case 'agent_send': case 'agent_stop':
        case 'skill_use': case 'browser_batch': case 'browser_resize': case 'plan_mode': case 'submit_plan':
        case 'app_control': case 'schedule_list': case 'timer_list': case 'memory_list':
            if (/^https?:\/\//i.test(display)) {
                try {return new URL(display).hostname;} catch {return '';}
            }
            if (hasSensitiveStepArgs(display)) return '';
            return display;
        default: return '';
    }
}
