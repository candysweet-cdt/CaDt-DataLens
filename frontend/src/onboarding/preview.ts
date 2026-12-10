// onboarding/preview.ts：绘制首次引导的工作区、会话和通知示意。
// 通知示意复用宿主注入的实际投递策略。
import {escapeHtml} from '../core/escape.ts';
import {iconSvg} from '../core/icons.ts';

export type Mode = 'code' | 'office' | 'lite';

export type PreviewOpts = {
    aiFloat?: 'dock' | 'fullscreen';
    aiSide?: 'left' | 'right';
    thinking?: boolean;
    suggestNext?: boolean;
    autoTitle?: boolean;
    sendKey?: 'Ctrl+Enter' | 'Enter';
    banner?: boolean;
    expand?: 'expand' | 'collapse';
    live?: boolean;
    treeGuides?: boolean;
};

/** 活动栏按钮 → core/icons 里的图标名。新增按钮时两处一起改。 */
const AB_ICON: Record<string, string> = {
    files: 'folder',
    git: 'git',
    structure: 'tree',
    'app-pages': 'apps',
    database: 'database',
    memo: 'memo',
    ai: 'sparkles',
    chats: 'sidechat',
    more: 'more',
    terminal: 'terminal',
    'git-graph': 'branch',
    settings: 'gear',
    about: 'info',
};

/** 各模式的活动栏子集：lite 最少，code 全量。底部固定是设置 / 关于。 */
const AB_TOP: Record<Mode, string[]> = {
    code: ['files', 'git', 'structure', 'app-pages', 'database', 'memo', 'ai', 'chats', 'more', 'terminal', 'git-graph'],
    office: ['files', 'app-pages', 'database', 'memo', 'ai', 'chats', 'more'],
    lite: ['files', 'database', 'memo'],
};
const AB_BOTTOM = ['settings', 'about'];

function abButton(id: string, active: boolean): string {
    const name = AB_ICON[id];
    const svg = name ? iconSvg(name, 12) : '';
    return `<span class="ob-ab-btn${active ? ' on' : ''}" data-tip="${escapeHtml(id)}">${svg}</span>`;
}

function renderActivityBar(mode: Mode): string {
    const top = AB_TOP[mode];
    return top.map((id) => abButton(id, id === 'files')).join('')
        + '<span class="ob-ab-fill"></span>'
        + AB_BOTTOM.map((id) => abButton(id, false)).join('');
}

function fileRow(name: string, selected: boolean, indent: boolean): string {
    const icon = iconSvg('file', 12);
    return `<div class="ob-row${selected ? ' sel' : ''}${indent ? ' ind' : ''}">${icon}<span class="ob-nm">${escapeHtml(name)}</span></div>`;
}

function dirRow(name: string): string {
    return `<div class="ob-row">${iconSvg('folder', 12)}<span class="ob-nm">${escapeHtml(name)}</span></div>`;
}

function sidebar(mode: Mode, o: PreviewOpts): string {
    if (mode === 'office') {
        const docs = ['周报 · 第 49 周.md', '预算 2026.csv', '会议纪要.md', '项目计划.md', '客户名单.csv'];
        return '<p class="ob-side-h">最近</p>' + docs.map((d, i) => fileRow(d, i === 0, false)).join('');
    }
    if (mode === 'lite') {
        const files = ['catalog.csv', 'regions.json', 'metrics.yaml'];
        return '<p class="ob-side-h">资源</p>' + dirRow('data')
            + (o.expand === 'collapse' ? '' : files.map((f, i) => fileRow(f, i === 0, true)).join(''))
            + fileRow('notes.md', false, false);
    }
    return '<p class="ob-side-h">资源</p>'
        + dirRow('src')
        + fileRow('main.ts', true, true)
        + fileRow('db.ts', false, true)
        + fileRow('utils.ts', false, true)
        + fileRow('package.json', false, false)
        + '<p class="ob-side-h git">提交</p>'
        + '<div class="ob-row"><i class="ob-dot warn"></i><span class="ob-nm">main.ts</span></div>'
        + '<div class="ob-row"><i class="ob-dot ok"></i><span class="ob-nm">db.ts</span></div>';
}

function tabs(names: string[]): string {
    return '<div class="ob-tabs">' + names.map((n, i) => `<span class="ob-tab${i === 0 ? ' on' : ''}">${escapeHtml(n)}</span>`).join('') + '</div>';
}

function codeBody(o: PreviewOpts): string {
    const lines = [
        '<span class="k">import</span> <span class="o">{</span> <span class="f">openDb</span> <span class="o">}</span> <span class="k">from</span> <span class="s">\'./db\'</span>;',
        '<span class="k">import</span> <span class="o">{</span> <span class="f">parseCsv</span> <span class="o">}</span> <span class="k">from</span> <span class="s">\'./csv\'</span>;',
        '<span class="k">import</span> <span class="o">{</span> <span class="f">logger</span> <span class="o">}</span> <span class="k">from</span> <span class="s">\'./log\'</span>;',
        '',
        '<span class="k">export async function</span> <span class="f">load</span><span class="o">(</span>path<span class="o">)</span> <span class="o">{</span>',
        '  <span class="k">const</span> db <span class="o">=</span> <span class="k">await</span> <span class="f">openDb</span><span class="o">(</span>path<span class="o">)</span>;',
        '  <span class="k">const</span> rows <span class="o">=</span> <span class="k">await</span> <span class="f">parseCsv</span><span class="o">(</span>db, <span class="o">{</span> header: <span class="k">true</span>, skipEmpty: <span class="k">true</span> <span class="o">}</span><span class="o">)</span>;',
        '  <span class="k">if</span> <span class="o">(</span>!rows.length<span class="o">)</span> <span class="k">return</span> [];   <span class="c">// 空文件直接返回</span>',
        '  <span class="k">const</span> invalid <span class="o">=</span> rows.<span class="f">filter</span><span class="o">(</span>(r) <span class="o">=&gt;</span> !r?.id<span class="o">)</span>;',
        '  <span class="k">if</span> <span class="o">(</span>invalid.length<span class="o">)</span> logger.<span class="f">warn</span><span class="o">(</span><span class="s">`${invalid.length} 行缺少 id`</span><span class="o">)</span>;',
        '  <span class="k">return</span> rows.<span class="f">map</span><span class="o">(</span>normalize<span class="o">)</span>.<span class="f">filter</span><span class="o">(</span>Boolean<span class="o">)</span>;',
        '<span class="o">}</span>',
        '',
        '<span class="k">function</span> <span class="f">normalize</span><span class="o">(</span>row<span class="o">)</span> <span class="o">{</span>',
        '  <span class="k">return</span> <span class="o">{</span>',
        '    id: <span class="f">Number</span><span class="o">(</span>row.id<span class="o">)</span>,',
        '    name: <span class="f">String</span><span class="o">(</span>row.name ?? <span class="s">\'\'</span><span class="o">)</span>,',
        '    ok: !!row.ok,',
        '  <span class="o">}</span>;',
        '<span class="o">}</span>',
        '',
        '<span class="c">// 共 1284 行 · 3 列存在空值</span>',
    ];
    let out = '';
    for (let i = 0; i < lines.length; i++) {
        const gutter = `<span class="ob-ln">${i + 1}</span>`;
        out += `<div class="ob-cd${i === 5 ? ' cur' : ''}">${gutter}${lines[i] ? `<span class="ob-in">${lines[i]}</span>` : ''}</div>`;
    }
    if (o.live) out += `<div class="ob-cd"><span class="ob-ln">${lines.length + 1}</span><span class="ob-in"><span class="ob-ghost">main.ts · 行内补全</span></span></div>`;
    return tabs(['main.ts', 'db.ts', 'utils.ts', 'package.json'])
        + `<div class="ob-code">${out}</div>`
        + '<div class="ob-term"><div class="tl"><span class="p">$</span>npm run dev</div><div class="tl dim">ready in 312 ms · watching</div></div>';
}

function docBody(): string {
    const blocks = [
        '<div class="ob-dh">周报 · 第 49 周</div>',
        '<div class="ob-dp">本周主要围绕数据面板与导入链路，完成初版实现，修复 3 个解析问题。</div>',
        '<div class="ob-dk">本周完成</div>',
        '<div class="ob-dl"><i></i>数据面板初版上线，支持 4 种视图</div>',
        '<div class="ob-dl"><i></i>修复 CSV 表头缺失、空行、编码不一致</div>',
        '<div class="ob-dl"><i></i>文档站点发布，附 12 篇使用说明</div>',
        '<div class="ob-dk">关键数据</div>',
        '<div class="ob-dp">首屏加载从 1.2s 降到 0.7s，导入成功率由 91% 提升到 99.4%。</div>',
        '<div class="ob-dl"><i></i>A/B 测试转化 +12%</div>',
        '<div class="ob-dl"><i></i>周活跃 1,284 → 1,706</div>',
        '<div class="ob-dk">下周计划</div>',
        '<div class="ob-dl"><i></i>补齐导出能力（CSV / Excel）</div>',
        '<div class="ob-dl"><i></i>接入定时刷新</div>',
        '<div class="ob-dl"><i></i>整理导入异常的处理文档</div>',
    ];
    return tabs(['周报 · 第 49 周.md', '预算 2026.csv', '会议纪要.md']) + `<div class="ob-doc">${blocks.join('')}</div>`;
}

const TABLE_ROWS: string[][] = [
    ['1', 'orders', 'table', '1284', '12-09', '1'],
    ['2', 'users', 'table', '362', '12-09', '1'],
    ['3', 'events', 'view', '9012', '12-08', '1'],
    ['4', 'products', 'table', '48', '12-07', '1'],
    ['5', 'regions', 'table', '12', '12-07', '1'],
    ['6', 'metrics', 'view', '720', '12-06', '1'],
    ['7', 'logs', 'table', '20481', '12-09', '1'],
    ['8', 'tags', 'table', '96', '12-05', '1'],
    ['9', 'plans', 'view', '6', '12-04', '0'],
    ['10', 'invoices', 'table', '318', '12-09', '1'],
    ['11', 'refunds', 'table', '27', '12-03', '0'],
    ['12', 'staff', 'table', '34', '12-02', '1'],
    ['13', 'cities', 'table', '208', '12-01', '1'],
    ['14', 'lines', 'view', '6420', '11-30', '1'],
    ['15', 'coupons', 'table', '88', '11-29', '0'],
    ['16', 'reviews', 'view', '512', '11-28', '1'],
    ['17', 'sessions', 'table', '9840', '12-09', '1'],
    ['18', 'exports', 'table', '142', '12-08', '1'],
];

function tableBody(o: PreviewOpts): string {
    const cells = ['id', 'name', 'type', 'rows', 'update', 'ok'];
    let html = '<div class="ob-tr h">'
        + cells.map((c, i) => `<span class="ob-td${i === 3 || i === 4 ? ' r' : ''}">${c}</span>`).join('') + '</div>';
    for (let i = 0; i < TABLE_ROWS.length; i++) {
        const r = TABLE_ROWS[i];
        html += '<div class="ob-tr">'
            + `<span class="ob-td">${r[0]}</span><span class="ob-td">${r[1]}</span><span class="ob-td">${r[2]}</span>`
            + `<span class="ob-td r">${r[3]}</span><span class="ob-td r">${r[4]}</span>`
            + `<span class="ob-td"><i class="${r[5] === '1' ? 'ob-ok' : 'ob-no'}"></i></span></div>`;
    }
    const banner = o.banner === false ? '' : '<div class="ob-banner">' + iconSvg('info', 12) + '文件较大，已启用虚拟滚动</div>';
    return banner + tabs(['catalog.csv', 'regions.json']) + `<div class="ob-tbl">${html}</div>`;
}

const AI_EXAMPLES = {
    code: {
        messages: ['解释 load 函数', '它读取 CSV，检查缺失的 ID，再返回整理后的记录。', '如何处理空文件？', '读取不到记录时，直接返回空数组。'],
        title: 'CSV 读取与空文件处理',
        prediction: '为 load 补充测试',
    },
    office: {
        messages: ['把第二段改简短些', '已改为「修复 3 个导入问题，首屏 0.7s」', '再加一条下周计划', '已添加「补齐导出能力」'],
        title: '整理本周周报',
        prediction: '给周报补一段总结',
    },
};

function chat(mode: keyof typeof AI_EXAMPLES, o: PreviewOpts): string {
    const q = AI_EXAMPLES[mode].messages;
    const think = o.thinking === false ? '' : '<div class="ob-think">思考 · 12s · 2 步</div>';
    return '<div class="ob-chat">'
        + `<div class="ob-bub me"><span>${escapeHtml(q[0])}</span></div>`
        + `<div class="ob-bub">${think}<span>${escapeHtml(q[1])}</span></div>`
        + `<div class="ob-bub me"><span>${escapeHtml(q[2])}</span></div>`
        + `<div class="ob-bub"><span>${escapeHtml(q[3])}</span></div>`
        + '</div>';
}

function inputArea(mode: keyof typeof AI_EXAMPLES, o: PreviewOpts): string {
    const suggestion = o.suggestNext === false ? '<span class="ob-input-placeholder">输入消息</span>'
        : `<span class="ob-input-prediction">${escapeHtml(AI_EXAMPLES[mode].prediction)}</span><kbd>Tab</kbd>`;
    return `<div class="ob-input">${suggestion}${iconSvg('http', 12)}</div>
        <div class="ob-input-meta">${o.sendKey ?? 'Enter'} 发送</div>`;
}

function renderWorkArea(mode: Mode, o: PreviewOpts): string {
    if (mode === 'lite') return `<div class="ob-main">${tableBody(o)}</div>`;
    const title = o.autoTitle === false ? '新会话' : AI_EXAMPLES[mode].title;
    const assistant = chat(mode, o) + inputArea(mode, o);
    if (o.aiFloat === 'fullscreen') {
        return `<div class="ob-main">${tabs([title])}${assistant}</div>`;
    }
    const content = mode === 'code' ? codeBody(o) : docBody();
    const main = `<div class="ob-main">${content}</div>`;
    const left = o.aiSide === 'left';
    const panel = `<div class="ob-ai${left ? ' left' : ''}"><div class="ob-ai-h">${iconSvg('sparkles', 12)}<span>${title}</span></div>${assistant}</div>`;
    return left ? panel + main : main + panel;
}

export function renderPreview(mode: Mode, o: PreviewOpts = {}): string {
    const filename = {code: 'main.ts', office: '周报 · 第 49 周.md', lite: 'catalog.csv'}[mode];
    const guides = mode === 'code' && o.treeGuides ? ' guides' : '';
    return `<div class="ob-xd" aria-hidden="true">
        <div class="ob-xd-tb"><span class="ob-logo"></span><span class="ob-tbn">CaDt-DataLens</span>
            <span class="ob-fill"></span><span class="ob-tbf">${filename}</span>
        </div>
        <div class="ob-xd-body">
            <div class="ob-ab">${renderActivityBar(mode)}</div>
            <div class="ob-side${guides}">${sidebar(mode, o)}</div>
            ${renderWorkArea(mode, o)}
        </div>
        <div class="ob-xd-sb"><span>${mode === 'code' ? 'main' : '预览'}</span><span class="ob-fill"></span><span>UTF-8</span></div>
    </div>`;
}

export type NotificationTargets = (input: {
    system: boolean;
    inApp: boolean;
    foreground: boolean;
    viewingOther: boolean;
    completion: boolean;
}) => {systemToast: boolean; inAppToast: boolean};

const NOTIFICATION_EXAMPLES = [
    {key: 'notifyApprove', label: '待审批', title: '需要你批准', body: '整理导入报告 · AI 正在等待你确认写入。'},
    {key: 'notifyAsk', label: 'AI 提问', title: 'AI 有一个问题', body: '整理导入报告 · 空白日期要保留还是忽略？'},
    {key: 'notifyError', label: '任务失败', title: 'AI 任务失败', body: '整理导入报告 · 读取源文件失败。'},
    {key: 'notifyFinish', label: '任务完成', title: 'AI 任务完成', body: '整理导入报告 · 报告和异常记录已整理完毕。'},
];
const NOTIFICATION_SCENARIOS = [
    {title: 'Windows 系统通知', context: '窗口在后台', key: 'notifySystem', target: 'systemToast', foreground: false},
    {title: '应用内弹出提醒', context: '正在查看其他会话', key: 'notifyInApp', target: 'inAppToast', foreground: true},
] as const;

export function renderNotificationPreview(values: Record<string, unknown>, targetsFor: NotificationTargets): string {
    const system = values.notifySystem === true;
    const inApp = values.notifyInApp === true;
    return `<div class="ob-notice-preview">${NOTIFICATION_SCENARIOS.map(({title, context, key, target, foreground}) => {
        const visible = NOTIFICATION_EXAMPLES.filter(({key: event}) => values[event] !== false && targetsFor({
            system, inApp, foreground, viewingOther: true, completion: event === 'notifyFinish',
        })[target]);
        const sample = visible[0];
        const status = values[key] !== true ? '此通知方式已关闭' : '当前没有会在这里弹出的事件';
        return `<section class="ob-notice-scene" data-ob-notice="${key}">
            <div class="ob-notice-head"><strong>${title}</strong><span>${context}</span></div>
            ${sample ? `<div class="ob-notice-card">
                ${foreground ? '' : '<div class="ob-notice-source"><span class="ob-logo"></span>CaDt-DataLens</div>'}
                <span class="ob-notice-icon" aria-hidden="true">${iconSvg('bell', 16)}</span>
                <div><strong>${sample.title}</strong><p>${sample.body}</p></div>
            </div>
            <ul class="ob-notice-events" aria-label="会在这里弹出的事件">
                ${visible.map(({label}) => `<li>${label}</li>`).join('')}
            </ul>` : `<p class="ob-notice-empty">${status}</p>`}
        </section>`;
    }).join('')}</div>`;
}
