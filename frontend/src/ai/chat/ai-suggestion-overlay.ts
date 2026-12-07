// ai-suggestion-overlay.ts：预测下一句的覆盖层视图（纯 DOM，不持业务状态）。
//
// 只做三件事：把一句建议写进 `#ai-suggestion` 的文字节点、显示 / 隐藏、并在显示期间把原生
// placeholder 屏蔽掉（`.ai-input-wrap.suggestion-shown`）。
//
// 为什么用样式屏蔽而不是「清空 placeholder 再还原」：`setStreamingUI` / 归档横幅 / 压缩态
// 会随时重写 `el.input.placeholder` 属性，还原式写法必然被写回来，两层字叠在一起（实测截图）。
// 属性照常存在、只是颜色透明，谁写都不影响。
//
// 谁该显示、什么时候清，全在 `ai/chat/ai-next-suggestion.ts` 的 `sync()`——这里不判任何状态。
export function createAISuggestionOverlay(root: any) {
    const box = root && root.suggestion ? root.suggestion : null;
    const wrap = box && box.parentElement ? box.parentElement : null;

    // 覆盖层里还挂着「Tab」胶囊，整块 textContent 会把它一起抹掉，所以只写文字节点。
    function textNode() {
        return box ? box.querySelector('.ai-suggestion-text') : null;
    }

    function show(text: any) {
        if (!box) return;
        const node = textNode();
        const value = String(text == null ? '' : text);
        if (node) node.textContent = value;
        else box.textContent = value;
        box.classList.remove('hidden');
        if (wrap) wrap.classList.add('suggestion-shown');
    }

    function clear() {
        if (!box) return;
        const node = textNode();
        if (node) node.textContent = '';
        else box.textContent = '';
        box.classList.add('hidden');
        if (wrap) wrap.classList.remove('suggestion-shown');
    }

    return {show, clear};
}
