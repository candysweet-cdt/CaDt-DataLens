// 用户超长消息的折叠（B48）：判定阈值、折叠 UI 与「手动展开/收起按 foldKey 记住」的窗口级记忆。
// ai-message-render 直接 import（原先经宿主端口转手：isLongUserMessage / attachUserFold /
// AI_USER_FOLD_PX 三个端口随之删除）。展开/收起状态是窗口级内存——重渲染不弹回，跨会话保留。
import {aiTextOf} from '../core/ai-constants.ts';
import {iconSvg} from '../../core/icons.ts';

export const AI_USER_FOLD_LINES = 12;
export const AI_USER_FOLD_CHARS = 800;
// 兜底：字符/行数没超阈值的消息，若实际渲染高度超过这个像素值也折叠
//（中文长段/窄面板下 400 字就能占十几行，只按字符判断会出现「视觉上已经很长的气泡」）。
export const AI_USER_FOLD_PX = 240;

// 手动展开/收起的状态按消息 key 记住（内存即可，重渲染不弹回）。
const userFoldExpanded = new Set();

export function isLongUserMessage(content: string): boolean {
    const text = aiTextOf(content);
    return text.split('\n').length > AI_USER_FOLD_LINES || text.length > AI_USER_FOLD_CHARS;
}

// 用户超长消息的折叠 UI：加 foldable/folded（CSS 限高 + 尾部渐隐）+「展开全文 / 收起」按钮。
// 手动展开/收起按 foldKey 记住，重渲染不弹回。
export function attachUserFold(bubble: HTMLElement, text: HTMLElement, foldKey: string): HTMLElement {
    text.classList.add('foldable');
    text.classList.toggle('folded', !userFoldExpanded.has(foldKey));
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'ai-user-fold-btn';
    const syncToggle = () => {
        const folded = text.classList.contains('folded');
        toggle.innerHTML = iconSvg('chevron-down') + '<span>' + (folded ? '展开全文' : '收起') + '</span>';
        // 折叠态翻转箭头：transform 留在 svg 上，css 的 .15s 过渡才作用于它
        // iconSvg 产出的 <svg> 就是第一个子元素；折叠态翻转箭头：transform 留在 svg 上，css 的 .15s 过渡才作用于它
        (toggle.firstElementChild as HTMLElement).style.transform = 'rotate(' + (folded ? '0' : '180') + 'deg)';
    };
    syncToggle();
    toggle.addEventListener('click', () => {
        const nextFolded = text.classList.contains('folded');
        if (nextFolded) userFoldExpanded.add(foldKey);
        else userFoldExpanded.delete(foldKey);
        text.classList.toggle('folded', !nextFolded);
        syncToggle();
    });
    bubble.appendChild(toggle);
    return toggle;
}
