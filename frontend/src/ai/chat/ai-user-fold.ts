// 用户超长消息的折叠（B48）：判定阈值、折叠 UI 与「手动展开/收起按 foldKey 记住」的窗口级记忆。
// ai-message-render 直接 import（原先经宿主端口转手：isLongUserMessage / attachUserFold /
// AI_USER_FOLD_PX 三个端口随之删除）。展开/收起状态是窗口级内存——重渲染不弹回，跨会话保留。
// 折叠 UI 直接使用公共入口 core/ui/public.ts 的 createShowMore（高度过渡 + 尾部渐隐 + aria-expanded）。
import {aiTextOf} from '../core/ai-constants.ts';
import {createShowMore} from '../../core/ui/public.ts';

export const AI_USER_FOLD_LINES = 12;
export const AI_USER_FOLD_CHARS = 800;
// 兜底：字符/行数没超阈值的消息，若实际渲染高度超过这个像素值也折叠
//（中文长段/窄面板下 400 字就能占十几行，只按字符判断会出现「视觉上已经很长的气泡」）。
export const AI_USER_FOLD_PX = 240;
// 折叠后露出的行数：对齐旧版 9em 的限高（气泡行高约 1.55，6 行 ≈ 9.3em）
export const AI_USER_FOLD_VIEW_LINES = 6;

// 手动展开/收起的状态按消息 key 记住（内存即可，重渲染不弹回）。
const userFoldExpanded = new Set();

export function isLongUserMessage(content: string): boolean {
    const text = aiTextOf(content);
    return text.split('\n').length > AI_USER_FOLD_LINES || text.length > AI_USER_FOLD_CHARS;
}

// 用户超长消息的折叠 UI：用公共 createShowMore 包裹正文（默认折叠 + 尾部渐隐 + 「展开全文 / 收起」按钮），
// 手动展开/收起按 foldKey 记住，重渲染不弹回。返回展开按钮（沿用旧契约，调用方不依赖）。
export function attachUserFold(bubble: HTMLElement, text: HTMLElement, foldKey: string): HTMLElement {
    const anchor = text.nextSibling;
    const show = createShowMore({
        content: text,
        lines: AI_USER_FOLD_VIEW_LINES,
        expanded: userFoldExpanded.has(foldKey),
        expandLabel: '展开全文',
        collapseLabel: '收起',
        onChange: (expanded: boolean) => {
            if (expanded) userFoldExpanded.add(foldKey);
            else userFoldExpanded.delete(foldKey);
        },
    });
    show.element.classList.add('ai-user-fold');
    // 保留旧类名：消息渲染测试与主题样式按它定位展开按钮
    show.button.classList.add('ai-user-fold-btn');
    if (anchor && anchor.parentNode === bubble) bubble.insertBefore(show.element, anchor);
    else bubble.appendChild(show.element);
    return show.button;
}
