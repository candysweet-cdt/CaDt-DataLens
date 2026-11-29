// @ts-check
// ai-usage-render.js：用量渲染——composer 额度胶囊 + 用量弹层 body 的绘制（phase5 C1 自 ai-panel.js 拆出）。
// 纯绘制层：会话 / 账号 / 开关状态经 deps 注入（getter 活引用）；条目可视化与弹层 body 只吃参数，
// 直接 import 使用，不依赖面板生命周期。
import {iconSvg} from '../../core/icons.js';
import {usageItemText, usageTone, usageTightSummary, formatUsageCountdown} from './ai-usage-quota.js';
import {normalizeUsageConfig} from '../core/ai-config-model.js';

/**
 * @typedef {Object} UsageQuotaItem
 * @property {string} [unit] '%' = 百分比型条目
 * @property {number} [used]
 * @property {number} [remaining]
 * @property {number} [total]
 * @property {string} [label]
 * @property {string} [value]
 * @property {string} [planName]
 * @property {number} [resetAt] 重置时间戳（弹层倒计时用）
 * @property {string} [extra]
 * @property {boolean} [isValid] false = 已失效条目
 * @property {string} [invalidMessage]
 */
/**
 * @typedef {Object} UsageQuotaSnapshot
 * @property {string} [state] 'error' = 查询失败
 * @property {string} [error]
 * @property {UsageQuotaItem[]} [items]
 */
/**
 * @typedef {Object} AIUsageRenderDeps
 * @property {() => HTMLElement | null} pillEl composer 状态栏额度胶囊（getter）
 * @property {() => HTMLElement | null} pillTextEl 胶囊文案节点（getter）
 * @property {() => unknown} currentSession
 * @property {(session: unknown) => {profile: {id: string, usage?: unknown} | null}} sessionModelRef 永不返回 null（panel 契约：无钉选回落 activeProfile）
 * @property {() => {aiShowQuotaPill?: boolean}} getSettings
 * @property {() => {peek: (profileId: string) => UsageQuotaSnapshot | null}} usageQuota
 */

// 剩余额度紧凑显示：token 数按 K/M 缩写（弹层第二行里用）
/**
 * @param {number | string} value
 * @returns {string}
 */
export function formatCountCompact(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return n % 1 === 0 ? String(n) : n.toFixed(2);
}

// 单条目的「可视化」数据：是否画圆环 / 进度、百分比、tone、展示文案。
// 余额型（无 remaining/total 比例、无 unit=% 的 used）不画圆环，只显示金额。
// 百分比一律按「已用」画进度（与用户例子「5h 8%」一致）；tone 仍按剩余比例着色。
/**
 * @param {UsageQuotaItem | null} item
 * @returns {{tone: string, invalid: boolean, pct: number | null, text: string}}
 */
export function usageItemVisual(item) {
    const tone = usageTone(item);
    const invalid = !item || item.isValid === false;
    let pct = null; // null = 余额型，不画圆环
    if (!invalid && item.unit === '%' && Number.isFinite(item.used)) {
        // Number() 只是让 TS 看见 Number.isFinite 的运行时守卫（isFinite 非类型守卫），运行时恒等
        pct = Math.min(100, Math.max(0, Number(item.used)));
    } else if (!invalid && Number.isFinite(item.remaining) && Number.isFinite(item.total) && Number(item.total) > 0) {
        pct = Math.min(100, Math.max(0, (1 - Number(item.remaining) / Number(item.total)) * 100));
    }
    let text = (item && item.label && item.value) ? item.value : usageItemText(item);
    if (item && item.planName && text.indexOf(item.planName + ' ') === 0) {
        text = text.slice(item.planName.length + 1);
    }
    return {tone, invalid, pct, text};
}

// 把 snapshot 画进弹层 body（可重复调用：重新查询时原地刷新，不关弹层）。
// 官方引擎条目 label/value 已在 officialSnapshotFromResult 折成同形状。
/**
 * @param {HTMLElement} body
 * @param {UsageQuotaSnapshot | null} snapshot
 */
export function paintUsageBody(body, snapshot) {
    body.innerHTML = '';
    if (snapshot && snapshot.state === 'error') {
        const err = document.createElement('div');
        err.className = 'ai-usage-pop-error';
        err.innerHTML = iconSvg('info', 14);
        err.appendChild(document.createTextNode('查询失败：' + (snapshot.error || '未知错误')));
        body.appendChild(err);
        return;
    }
    const items = (snapshot && snapshot.items) || [];
    if (!items.length) {
        const note = document.createElement('div');
        note.className = 'ai-usage-pop-note';
        note.textContent = '该服务商暂不支持用量查询（已内置 DeepSeek / OpenRouter / SiliconFlow）；其他服务商可在「用量配置」里选脚本模板。';
        body.appendChild(note);
    }
    for (const item of items) {
        const visual = usageItemVisual(item);
        const itemBox = document.createElement('div');
        itemBox.className = 'ai-usage-pop-item' + (visual.invalid ? ' invalid' : '');
        // 左侧圆环：余额型（pct === null）画一个中性的图标块，不画进度环
        const ring = document.createElement('span');
        ring.className = 'ai-usage-pop-ring' + (visual.pct === null ? ' flat' : '') +
            (visual.tone === 'normal' ? '' : ' tone-' + visual.tone);
        if (visual.pct !== null) {
            ring.style.setProperty('--ring-pct', String(visual.pct));
            const inner = document.createElement('span');
            inner.className = 'ai-usage-pop-ring-inner';
            inner.textContent = Math.round(visual.pct) + '%';
            ring.appendChild(inner);
        } else {
            ring.innerHTML = iconSvg('database', 15);
        }
        const main = document.createElement('div');
        main.className = 'ai-usage-pop-main';
        const row = document.createElement('div');
        row.className = 'ai-usage-pop-row';
        const label = document.createElement('span');
        label.className = 'ai-usage-pop-label';
        label.textContent = item.planName || item.label || '—';
        const value = document.createElement('b');
        value.className = 'ai-usage-pop-value ai-usage-value' + (visual.tone === 'normal' ? '' : ' tone-' + visual.tone);
        value.textContent = visual.text;
        row.append(label, value);
        main.appendChild(row);
        // 进度条：只有百分比型才画
        if (visual.pct !== null) {
            const bar = document.createElement('div');
            bar.className = 'ai-usage-pop-bar';
            const fill = document.createElement('i');
            fill.className = 'tone-bg-' + visual.tone;
            fill.style.width = visual.pct + '%';
            bar.appendChild(fill);
            main.appendChild(bar);
        }
        // 明细行：倒计时 / 剩余额度 / extra / 失效原因
        const meta = [];
        const countdown = formatUsageCountdown(item.resetAt);
        if (countdown) meta.push(countdown + ' 后重置');
        if (item.unit === '%' && Number.isFinite(item.remaining)) {
            meta.push('剩余 ' + formatCountCompact(Number(item.remaining)));
        }
        if (item.extra) meta.push(item.extra);
        if (item.isValid === false) meta.unshift(item.invalidMessage || '已失效');
        if (meta.length) {
            const note = document.createElement('div');
            note.className = 'ai-usage-pop-note';
            note.textContent = meta.join(' · ');
            main.appendChild(note);
        }
        itemBox.append(ring, main);
        body.appendChild(itemBox);
    }
}

// composer 状态栏额度胶囊：全局开关（settings.aiShowQuotaPill）+ 当前会话绑定账号启用查询时显示。
// 无缓存 / 失败显示「待查询」（点击触发一次查询）；有缓存取「最紧」单值——
// 百分比型（label 非空）画圆环，余额型（label 空）画中性小点、不画进度。
// deps：pillEl/pillTextEl（胶囊 DOM，可空）、currentSession、sessionModelRef、getSettings、usageQuota。
/**
 * @param {AIUsageRenderDeps} deps
 */
export function createAIUsageRender(deps) {
    /**
     * @returns {void}
     */
    function renderQuotaPill() {
        const pill = deps.pillEl();
        const pillText = deps.pillTextEl();
        if (!pill) return;
        const session = deps.currentSession();
        const profile = session ? deps.sessionModelRef(session).profile : null;
        const usage = profile && normalizeUsageConfig(profile.usage);
        if (!deps.getSettings().aiShowQuotaPill || !profile || !usage || !usage.enabled) {
            pill.classList.add('hidden');
            pill.hidden = true;
            return;
        }
        pill.classList.remove('hidden');
        pill.hidden = false;
        pill.dataset.profileId = profile.id;
        const snapshot = deps.usageQuota().peek(profile.id);
        pill.classList.remove('flat', 'pending', 'tone-normal', 'tone-warning', 'tone-danger');
        if (!snapshot || snapshot.state === 'error' || !(snapshot.items || []).length) {
            pill.classList.add('pending');
            pill.style.setProperty('--quota-pct', '0');
            if (pillText) pillText.textContent = '待查询';
            return;
        }
        const tight = usageTightSummary(snapshot);
        if (!tight) {
            pill.classList.add('pending');
            if (pillText) pillText.textContent = '待查询';
            return;
        }
        const pct = Number.parseFloat(tight.value);
        const hasRing = !!tight.label && Number.isFinite(pct);
        if (!hasRing) pill.classList.add('flat');
        pill.style.setProperty('--quota-pct', String(hasRing ? Math.min(100, Math.max(0, pct)) : 0));
        if (tight.tone) pill.classList.add('tone-' + tight.tone);
        const toneColor = tight.tone === 'danger' ? 'var(--red)'
            : tight.tone === 'warning' ? 'var(--warn)'
                : tight.tone === 'normal' ? 'var(--green)' : 'var(--accent)';
        pill.style.setProperty('--quota-tone', toneColor);
        if (pillText) {
            const label = String(tight.label || '').trim();
            pillText.textContent = label ? label + ' ' + tight.value : tight.value;
        }
    }
    return {renderQuotaPill};
}
