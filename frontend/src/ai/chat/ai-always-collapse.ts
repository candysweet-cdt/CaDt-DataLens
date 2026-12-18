// AI 面板「始终折叠」模式的默认值判定（设置 aiAlwaysCollapse，默认关）。
//
// 只改「默认值」，不加新折叠层——turn-fold-redesign.md 两次回滚的红线是「整轮外壳吞用户消息」与「已答提问卡紧凑态」，
// 本模块不碰回合边界语义与 pending 接管区。已答提问卡并入过程流后随过程一起开合、默认收起（作者裁定：宁可点开看问答，
// 也不要长轮次一直铺开）。手动记忆（processFoldState / thinkFoldState）的语义照旧，这里只决定「没有手动记忆时」的默认开合。
//
// 抽成纯函数是因为它横跨 renderTurn / 两处思考块 / body 懒建四处，任何一处漏改都表现为「开关点了没反应」或
// 「点开折叠头看到空白」，只靠手测难发现。

/**
 * 轮级过程条的默认展开值。
 * 默认模式：流式中展开、结束后按「最终回答有无正文」决定；始终折叠模式恒收起。
 * 引用块样式（quoteStyle）不再单独强制收起——作者口径：整块默认展开，与默认模式同口径；
 * 「始终折叠」若显式开启仍以 alwaysCollapse 为准。
 * turnRunning 轮次是否进行中
 * finalHasBody 最终回答是否有正文（流式/出错/停止都算）
 * alwaysCollapse 是否开启始终折叠
 * quoteStyle 是否引用块样式（aiToolChainStyle='quote'，仅保留参数位，不再改变默认开合）
 * 默认是否展开
 */
export function turnProcessDefaultExpanded(turnRunning: boolean, finalHasBody: boolean, alwaysCollapse: boolean,
    quoteStyle?: boolean): boolean {
    if (alwaysCollapse) return false;
    return turnRunning ? true : !finalHasBody;
}

/**
 * 回答气泡内思考块的默认折叠值。
 * 思考中（stillThinking：流式中且尚未开始输出正文 / 工具）展开；思考结束（已开始作答
 * 或轮次已收尾）默认收起——2026-12-19 作者口径：思考链思考完就折起来，历史里不再
 * 一整片摊开占空间；始终折叠模式 / 引用块样式同样收起。
 * 手动记忆 storedThink 优先于本判定，留在调用处处理。
 * stillThinking 思考是否仍在进行（不是「消息是否在流式」：开始作答后流式还没结束，但思考已完）
 * alwaysCollapse 是否开启始终折叠
 * quoteStyle 是否引用块样式（aiToolChainStyle='quote'）
 * 默认是否折叠
 */
export function answerThinkingDefaultCollapsed(stillThinking: boolean, alwaysCollapse: boolean,
    quoteStyle?: boolean): boolean {
    // 引用块样式承诺「一行一步、点击行展开详情」：思考恒默认收成一行（流式中也是——
    // 单行里跑马灯滚动最新思考文本，点击该行才展开正文）。
    if (quoteStyle === true) return true;
    // 思考结束即收起；undefined/null 这类未知输入同样按已结束处理（宁收勿摊开）。
    if (stillThinking !== true) return true;
    return alwaysCollapse === true;
}

/**
 * 过程折叠体内思考块的默认折叠值。
 * 2026-12-19 作者口径：过程里的思考链同样「思考完就收起」——默认模式与始终折叠模式
 * 一律收起，只留折叠头（已深度思考 · 用时 · 字数），点开时才渲染正文（折叠态懒渲染）。
 * 手动记忆（thinkFoldState）优先于本判定，留在调用处处理——与回答气泡内思考块同构：
 * 用户手动展开过的思考块，即便切始终折叠也不该被强制收起。
 * alwaysCollapse 是否开启始终折叠（保留参数：调用处仍传设置，当前两种模式同口径收起）
 * quoteStyle 是否引用块样式（引用块同样恒收成一行）
 * 默认是否折叠
 */
export function processThinkingDefaultCollapsed(alwaysCollapse: boolean, quoteStyle?: boolean): boolean {
    return true;
}

/**
 * 流式过程中是否要预建折叠体 body（R1 护栏）。
 * 折叠只是 CSS display:none；始终折叠（或引用块样式被手动收起）时流式仍建 body，增量更新才找得到节点，
 * 用户中途点开折叠头也能看到「当前」内容而非空白或旧签名。
 * expanded 当前是否展开
 * turnRunning 轮次是否进行中
 * alwaysCollapse 是否开启始终折叠
 * quoteStyle 是否引用块样式（保留预建：流式中途用户可能手动收起再展开）
 * 是否调用 ensureBody
 */
export function shouldEnsureBody(expanded: boolean, turnRunning: boolean, alwaysCollapse: boolean,
    quoteStyle?: boolean): boolean {
    return expanded || ((alwaysCollapse === true || quoteStyle === true) && turnRunning === true);
}
