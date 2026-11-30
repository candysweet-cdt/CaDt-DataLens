// @ts-check
// memo-model.js：快捷便签的纯数据层——结构常量、归一化与增删改移纯函数。
// 用户编辑（bridge-todo-view.js）与 AI 工具（ai-panel.js 经 store 转发）共用同一套
// 变更函数，保证两条路径走同一条上限校验与 id 生成。变更函数一律返回
// {ok, doc?, id?, error?}，不抛异常——工具路径要把失败原因原样回给模型。

// 便签字目形态（term：正文是命令，点运行按钮执行，输出内存态不落盘）。
type MemoItemKind = 'text' | 'md' | 'term';
// 便签条目。
type MemoItem = {
    id: string;
    title: string;
    text: string;
    kind: MemoItemKind;
    tags: string[];
    createdAt: number;
    updatedAt: number;
    images: string[];
};
// 便签分组块。
type MemoBlock = {
    id: string;
    title: string;
    collapsed: boolean;
    items: MemoItem[];
};
// 便签文档（version: 1；updatedAt 落盘时间戳，CAS 用）。
type MemoDoc = {
    version: number;
    updatedAt: number;
    blocks: MemoBlock[];
};
// 字体档位配置（MEMO_FONT_TIERS 的值；与 style.css 的 --memo-font-* 对应）。
type MemoFontTier = {
    fontSize: number;
    lineHeight: number;
    charsPerLine: number;
    family: string;
};
// findItem 的定位结果。
type MemoFindResult = { item: MemoItem; block: MemoBlock; itemIndex: number; blockIndex: number; };
// 变更函数统一返回（store.mutate 的 fn 契约即此形状）。
type MemoMutationResult = { ok: true; doc: MemoDoc; id?: string; blockId?: string; kind?: 'block' | 'item'; removedImages?: string[]; removedItems?: number; } | { ok: false; error: string; };
// 面板内跳转命中（number 为派生序号，仅显示用）。
type MemoJumpHit = {
    kind: 'block' | 'item';
    id: string;
    number?: string;
    blockIndex: number;
    itemIndex?: number;
    label: string;
    snippet: string;
};

// kind：text 普通文本 / md Markdown 渲染 / term 终端条目（正文是命令，点运行按钮执行，输出内存态不落盘）。

export const MEMO_KINDS: ReadonlyArray<MemoItemKind> = ['text', 'md', 'term'];
export const DEFAULT_BLOCK_TITLE = '便签';

export const MEMO_LIMITS = {
  blocks: 50,
  itemsPerBlock: 100,
  itemsTotal: 300,
  textMax: 100000, // 便签按长笔记用（报错栈/配置/长文），放宽到 10 万字符；保留兜底防极端超大内容
  blockTitleMax: 60,
  itemTitleMax: 60, // 条目标题，与块标题同口径
  imagesPerItem: 6,
  tagsPerItem: 4,
  tagMax: 12,
};

// 便签字体档位：字号 / 行高倍数 / 每行估算字数（折叠判据用）/ 字体族（写进 CSS 变量）。
// default 档刻意与旧常量一致（12.5×1.6=20px 行高、每行 60 字），保证老用户与既有单测行为不变。
// 与 style.css 的 --memo-font-size / --memo-font-family 对应：改档位两边一起改。

export const MEMO_FONT_TIERS: Record<'default' | 'large' | 'mono', MemoFontTier> = {
  default: {fontSize: 12.5, lineHeight: 1.6, charsPerLine: 60, family: ''},
  large: {fontSize: 16, lineHeight: 1.6, charsPerLine: 47, family: ''},
  mono: {fontSize: 13, lineHeight: 1.6, charsPerLine: 34, family: 'Consolas, "Cascadia Mono", "Microsoft YaHei", monospace'},
};
export const MEMO_FONT_TIER_IDS = Object.keys(MEMO_FONT_TIERS);
/** @param {unknown} v @returns {'default' | 'large' | 'mono'} */
export function normalizeMemoFontTier(v: unknown): 'default' | 'large' | 'mono' {
  return  (Object.prototype.hasOwnProperty.call(MEMO_FONT_TIERS,  (v) as (PropertyKey)) ? v : 'default') as ('default' | 'large' | 'mono');
}

// memoItemFoldHeight 估算条目文本的渲染高度（px）：按换行 + 每行字数折行累加。
// 纯函数、不依赖 DOM，便于单测；视图拿它和 memo-body 可视高度比对决定是否折叠。
// tier 传字体档位 id（default/large/mono），缺省 default——行高与每行字数随档位变化，
// 否则切到大字/等宽后折叠判据会偏（该折不折 / 提前折）。
/** @param {string | null | undefined} text @param {unknown} [tier] @returns {number} */
export function memoItemFoldHeight(text: string | null | undefined, tier?: unknown): number {
  const cfg = MEMO_FONT_TIERS[normalizeMemoFontTier(tier)];
  const lineHeight = cfg.fontSize * cfg.lineHeight;
  const lines = String(text == null ? '' : text).split('\n');
  let renderedLines = 0;
  for (const line of lines) {
    renderedLines += Math.max(1, Math.ceil(line.length / cfg.charsPerLine));
  }
  return renderedLines * lineHeight;
}

// shouldFoldMemoItem 超过 1 个视窗高度才折叠（viewportHeight 传 memo-body 的 clientHeight）。
/** @param {string | null | undefined} text @param {unknown} viewportHeight @param {unknown} [tier] @returns {boolean} */
export function shouldFoldMemoItem(text: string | null | undefined, viewportHeight: unknown, tier?: unknown): boolean {
  if (!text) return false;
  const vh = Number(viewportHeight) > 0 ? Number(viewportHeight) : 600;
  return memoItemFoldHeight(text, tier) > vh;
}

let idSeq = 0;

// memoId 纳秒时间戳 + 短自增，页面内重复调用也不会撞（前缀区分块/条目）。
/** @param {string} prefix @returns {string} */
export function memoId(prefix: string): string {
  idSeq = (idSeq + 1) & 0xffff;
  return prefix + '-' + Date.now().toString(36) + '-' + idSeq.toString(36);
}

/** @returns {MemoDoc} */
export function defaultMemoData(): MemoDoc {
  return {version: 1, updatedAt: 0, blocks: []};
}

/** @param {unknown} v @returns {boolean} */
export function isMemoKind(v: unknown): boolean {
  return ( (MEMO_KINDS) as (ReadonlyArray<string>)).includes( (v) as (string));
}

// normalizeMemoKind 任意输入收敛成合法 kind（旧数据/手改坏数据兜底）。
/** @param {unknown} v @returns {MemoItemKind} */
export function normalizeMemoKind(v: unknown): MemoItemKind {
  return isMemoKind(v) ?  (v) as (MemoItemKind) : 'text';
}

/** @param {unknown} v @param {number} max */
const clampStr = (v: unknown, max: number) => String(v == null ? '' : v).slice(0, max);

// normalizeTags 标签数组归一：截断/去空白/去重/限量（normalize 与 addItem 共用同一口径）。
/** @param {unknown} v @returns {string[]} */
export function normalizeTags(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((t) => clampStr(t, MEMO_LIMITS.tagMax).trim())
    .filter((t) => t)
    .filter((t, i, arr) => arr.indexOf(t) === i)
    .slice(0, MEMO_LIMITS.tagsPerItem);
}

// normalizeMemoData 把任意输入修成合法结构：缺字段补默认、超限截断、状态枚举纠正。
// 手改坏/旧版本的数据也能安全打开。
/** @param {unknown} raw @returns {MemoDoc} */
export function normalizeMemoData(raw: unknown): MemoDoc {
  const doc = defaultMemoData();
  // JSON.parse 产物按宽松形状收窄，逐字段运行时校验
  const src =  (raw) as ({ blocks?: unknown; updatedAt?: unknown; });
  if (!src || typeof src !== 'object' || !Array.isArray(src.blocks)) return doc;
  
  const blocks: MemoBlock[] = [];
  for (const rawBlock of ( (src.blocks) as (unknown[])).slice(0, MEMO_LIMITS.blocks)) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const rb =  (rawBlock) as (Record<string, unknown>);
    
    const block: MemoBlock = {
      id: typeof rb.id === 'string' && rb.id ? rb.id : memoId('blk'),
      title: clampStr(rb.title || DEFAULT_BLOCK_TITLE, MEMO_LIMITS.blockTitleMax) || DEFAULT_BLOCK_TITLE,
      collapsed: rb.collapsed === true,
      items: [],
    };
    for (const rawItem of (Array.isArray(rb.items) ? rb.items : []).slice(0, MEMO_LIMITS.itemsPerBlock)) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const ri =  (rawItem) as (Record<string, unknown>);
      
      const images: string[] = (Array.isArray(ri.images) ? ri.images : [])
        .filter((p) => typeof p === 'string' && p)
        .slice(0, MEMO_LIMITS.imagesPerItem);
      const tags = normalizeTags(ri.tags);
      block.items.push({
        id: typeof ri.id === 'string' && ri.id ? ri.id : memoId('it'),
        title: clampStr(ri.title, MEMO_LIMITS.itemTitleMax),
        text: clampStr(ri.text, MEMO_LIMITS.textMax),
        kind: normalizeMemoKind(ri.kind),
        tags,
        createdAt: Number(ri.createdAt) || 0,
        updatedAt: Number(ri.updatedAt) || 0,
        images,
      });
    }
    blocks.push(block);
  }
  doc.blocks = blocks;
  doc.updatedAt = Number(src.updatedAt) || 0;
  return doc;
}

// parseMemoDoc JSON 解析 + 归一化；解析失败返回默认结构（坏数据不影响面板打开）。
/** @param {unknown} text @returns {MemoDoc} */
export function parseMemoDoc(text: unknown): MemoDoc {
  
  let raw: unknown = null;
  try {
    raw = JSON.parse(String(text || ''));
  } catch (e) {
    return defaultMemoData();
  }
  return normalizeMemoData(raw);
}

// findItem 在 doc 里定位条目，返回 {item, block, itemIndex, blockIndex} 或 null。
/** @param {MemoDoc} doc @param {string} itemId @returns {MemoFindResult | null} */
export function findItem(doc: MemoDoc, itemId: string): MemoFindResult | null {
  for (let bi = 0; bi < doc.blocks.length; bi++) {
    const block = doc.blocks[bi];
    const ii = block.items.findIndex((it) => it.id === itemId);
    if (ii >= 0) return {item: block.items[ii], block, itemIndex: ii, blockIndex: bi};
  }
  return null;
}

/** @param {MemoDoc} doc @returns {MemoDoc} */
function cloneDoc(doc: MemoDoc): MemoDoc {
  return normalizeMemoData(JSON.parse(JSON.stringify(doc)));
}

/** @param {MemoDoc} doc */
function stamp(doc: MemoDoc) {
  doc.updatedAt = Date.now();
}

// memoDerivedNumbers 派生序号：运行时从文档顺序计算，不写进 JSON（跨窗口增删后序号
// 永远与当前顺序一致，落盘会失配且触发无谓 CAS）。返回 {blocks: Map<blockId,'1'>, items: Map<itemId,'1.2'>}。
// 纯函数、不依赖 DOM：面板渲染、AI 文本清单、Markdown/HTML 导出共用同一份算法。
/** @param {MemoDoc | null} doc @returns {{blocks: Map<string, string>, items: Map<string, string>}} */
export function memoDerivedNumbers(doc: MemoDoc | null): { blocks: Map<string, string>; items: Map<string, string>; } {
  
  const blocks: Map<string, string> = new Map();
  
  const items: Map<string, string> = new Map();
  if (!doc || !Array.isArray(doc.blocks)) return {blocks, items};
  doc.blocks.forEach((block, bi) => {
    // 与 normalizeMemoData 同口径：跳过 null / 非对象元素（纯函数被导出，异常输入也要安全）
    if (!block || typeof block !== 'object') return;
    const prefix = String(bi + 1);
    blocks.set(block.id, prefix);
    (Array.isArray(block.items) ? block.items : []).forEach((item, ii) => {
      if (!item || typeof item !== 'object') return;
      items.set(item.id, prefix + '.' + String(ii + 1));
    });
  });
  return {blocks, items};
}

// filterMemoForJump 面板内跳转搜索的纯过滤：块标题 / 条目标题 / 正文 / 标签做小写子串匹配。
// 直接读 doc.blocks[].items，不经过 DOM，因此折叠块里的条目同样能命中（修掉旧平铺菜单
// 「折叠块条目看不到」的缺陷）。返回扁平结果数组，按文档顺序；块自身命中时带出其全部条目。
// 序号取自 memoDerivedNumbers，与面板 / AI / 导出同源，仅作显示，定位一律用 id。
/** @param {MemoDoc | null} doc @param {unknown} query @returns {MemoJumpHit[]} */
export function filterMemoForJump(doc: MemoDoc | null, query: unknown): MemoJumpHit[] {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  
  const out: MemoJumpHit[] = [];
  if (!q || !doc || !Array.isArray(doc.blocks)) return out;
  const derived = memoDerivedNumbers(doc);
  /** @param {unknown} s */
  const hit = (s: unknown) => String(s == null ? '' : s).toLowerCase().indexOf(q) >= 0;
  /** @param {unknown} text */
  const excerpt = (text: unknown) => {
    const body = String(text == null ? '' : text).split('\n').join(' ').trim();
    return body.length > 40 ? body.slice(0, 40) + '…' : (body || '（空）');
  };
  doc.blocks.forEach((block, bi) => {
    if (!block || typeof block !== 'object') return;
    const blockHit = hit(block.title);
    const items = Array.isArray(block.items) ? block.items : [];
    if (blockHit) {
      out.push({
        kind: 'block', id: block.id, number: derived.blocks.get(block.id), blockIndex: bi,
        label: String(block.title || '（无标题分组）'), snippet: items.length + ' 项',
      });
    }
    items.forEach((item, ii) => {
      if (!item || typeof item !== 'object') return;
      const itemHit = hit(item.title) || hit(item.text) ||
        (Array.isArray(item.tags) && item.tags.some(hit));
      // 块自身命中时带出全部条目；否则只收条目自身命中的
      if (!blockHit && !itemHit) return;
      out.push({
        kind: 'item', id: item.id, number: derived.items.get(item.id),
        blockIndex: bi, itemIndex: ii,
        label: item.title ? String(item.title) : excerpt(item.text),
        snippet: item.title ? excerpt(item.text)
          : (Array.isArray(item.tags) && item.tags.length ? '{' + item.tags.join('/') + '}' : ''),
      });
    });
  });
  return out;
}

// totalsOf 汇总条目数（AI 反馈计数用）。
/** @param {MemoDoc} doc @returns {{blocks: number, items: number}} */
export function totalsOf(doc: MemoDoc): { blocks: number; items: number; } {
  let items = 0;
  for (const block of doc.blocks) items += block.items.length;
  return {blocks: doc.blocks.length, items};
}

// addBlock 新建分组小节；title 空则用「新建分组」。
/** @param {MemoDoc} doc @param {unknown} [title] @returns {MemoMutationResult} */
export function addBlock(doc: MemoDoc, title?: unknown): MemoMutationResult {
  if (doc.blocks.length >= MEMO_LIMITS.blocks) {
    return {ok: false, error: '块数已达上限 ' + MEMO_LIMITS.blocks};
  }
  const next = cloneDoc(doc);
  const block = {
    id: memoId('blk'),
    title: (clampStr(title, MEMO_LIMITS.blockTitleMax) || '新建分组'),
    collapsed: false,
    items: [],
  };
  next.blocks.push(block);
  stamp(next);
  return {ok: true, doc: next, id: block.id};
}

// addItem 加条目。blockId 为空取第一个块；没有任何块时自动建「便签」块兜底。
// opts: {tags, kind: 'text'|'md'|'term', position: 'top'|'bottom', afterId, allowEmpty}
// afterId：插到该条目之后（工具栏「正在编辑某条目时点新建」的智能插入）；优先于 position。
// allowEmpty 仅供 UI 的新建行（提交空则删行），AI 工具不走这条通路。
/** @param {MemoDoc} doc @param {string | null | undefined} blockId @param {unknown} text @param {{tags?: unknown, kind?: unknown, position?: string, afterId?: string, allowEmpty?: boolean, title?: unknown} | undefined} [opts] @returns {MemoMutationResult} */
export function addItem(doc: MemoDoc, blockId: string | null | undefined, text: unknown, opts?: { tags?: unknown; kind?: unknown; position?: string; afterId?: string; allowEmpty?: boolean; title?: unknown; } | undefined): MemoMutationResult {
  const value = clampStr(text, MEMO_LIMITS.textMax);
  if (!value.trim() && !(opts && opts.allowEmpty)) return {ok: false, error: '条目内容为空'};
  const kind = normalizeMemoKind(opts && opts.kind);
  const position = opts && opts.position === 'top' ? 'top' : 'bottom';
  const afterId = opts && typeof opts.afterId === 'string' ? opts.afterId : '';
  const next = cloneDoc(doc);
  
  let block: MemoBlock | null | undefined = blockId ? next.blocks.find((b) => b.id === blockId) : null;
  if (!block && blockId) return {ok: false, error: '找不到块 ' + blockId};
  if (!block) {
    if (next.blocks.length >= MEMO_LIMITS.blocks) {
      return {ok: false, error: '块数已达上限 ' + MEMO_LIMITS.blocks};
    }
    block = {id: memoId('blk'), title: DEFAULT_BLOCK_TITLE, collapsed: false, items: []};
    next.blocks.push(block);
  }
  if (block.items.length >= MEMO_LIMITS.itemsPerBlock) {
    return {ok: false, error: '该块已有 ' + MEMO_LIMITS.itemsPerBlock + ' 项，已达上限'};
  }
  // 往折叠块加条目时自动展开——否则新条目藏在折叠里，用户以为没加上。
  block.collapsed = false;
  const item = {
    id: memoId('it'),
    title: clampStr(opts && opts.title, MEMO_LIMITS.itemTitleMax),
    text: value,
    kind,
    tags: normalizeTags(opts && opts.tags),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    images: [],
  };
  const ai = afterId ? block.items.findIndex((it) => it.id === afterId) : -1;
  if (ai >= 0) block.items.splice(ai + 1, 0, item);
  else if (position === 'top') block.items.unshift(item);
  else block.items.push(item);
  stamp(next);
  return {ok: true, doc: next, id: item.id, blockId: block.id};
}

// updateById 单参数入口（AI 的 app_control update_memo 动作与 UI 的就地编辑共用）：
// id 命中条目 → text/tags/kind/index 作用于条目；命中块 → text 当作块标题、index 当块位置。
/** @param {MemoDoc} doc @param {string} id @param {Record<string, unknown>} patch @returns {MemoMutationResult} */
export function updateById(doc: MemoDoc, id: string, patch: Record<string, unknown>): MemoMutationResult {
  if (!id) return {ok: false, error: '缺少 id'};
  const next = cloneDoc(doc);
  const block = next.blocks.find((b) => b.id === id);
  if (block) {
    if (typeof patch.text === 'string') {
      if (!patch.text.trim()) return {ok: false, error: '块标题不能为空'};
      block.title = clampStr(patch.text, MEMO_LIMITS.blockTitleMax);
    }
    if (typeof patch.collapsed === 'boolean') block.collapsed = patch.collapsed;
    if (Number.isFinite(patch.index)) moveInArray(next.blocks, block,  (patch.index) as (number));
    stamp(next);
    return {ok: true, doc: next, kind: 'block'};
  }
  const found = findItem(next, id);
  if (!found) return {ok: false, error: '找不到条目或块 ' + id};
  if (typeof patch.title === 'string') {
    // 空串 = 清标题（与 text 的非空校验区分），超长截断
    found.item.title = clampStr(patch.title, MEMO_LIMITS.itemTitleMax);
    found.item.updatedAt = Date.now();
  }
  if (typeof patch.text === 'string') {
    if (!patch.text.trim()) return {ok: false, error: '条目内容不能为空'};
    found.item.text = clampStr(patch.text, MEMO_LIMITS.textMax);
    found.item.updatedAt = Date.now();
  }
  if (patch.kind != null) {
    if (!isMemoKind(patch.kind)) {
      return {ok: false, error: 'kind 只支持 text / md / term'};
    }
    found.item.kind =  (patch.kind) as (MemoItemKind);
    found.item.updatedAt = Date.now();
  }
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags)) {
      return {ok: false, error: 'tags 必须是字符串数组'};
    }
    const tags = normalizeTags(patch.tags);
    found.item.tags = tags;
    found.item.updatedAt = Date.now();
  }
  if (Number.isFinite(patch.index)) {
    moveInArray(found.block.items, found.item,  (patch.index) as (number));
  }
  stamp(next);
  return {ok: true, doc: next, kind: 'item'};
}

// removeById 按 id 删条目或块（块连带全部条目）。返回被删贴图引用，供调用方决定
// 是否清理（v1 不清理，孤儿图由存储清理页兜底）。
/** @param {MemoDoc} doc @param {string} id @returns {MemoMutationResult} */
export function removeById(doc: MemoDoc, id: string): MemoMutationResult {
  if (!id) return {ok: false, error: '缺少 id'};
  const next = cloneDoc(doc);
  const blockIndex = next.blocks.findIndex((b) => b.id === id);
  if (blockIndex >= 0) {
    const removed = next.blocks.splice(blockIndex, 1)[0];
    stamp(next);
    return {ok: true, doc: next, removedImages: removed.items.flatMap((it) => it.images), removedItems: removed.items.length};
  }
  for (const block of next.blocks) {
    const ii = block.items.findIndex((it) => it.id === id);
    if (ii >= 0) {
      const [removed] = block.items.splice(ii, 1);
      stamp(next);
      return {ok: true, doc: next, removedImages: removed.images.slice(), removedItems: 1};
    }
  }
  return {ok: false, error: '找不到条目或块 ' + id};
}

// moveItemToBlock 把条目挪到另一个块（UI「移到块」菜单用；AI 面不做跨块移动）。
/** @param {MemoDoc} doc @param {string} itemId @param {string} targetBlockId @returns {MemoMutationResult} */
export function moveItemToBlock(doc: MemoDoc, itemId: string, targetBlockId: string): MemoMutationResult {
  const found = findItem(doc, itemId);
  if (!found) return {ok: false, error: '找不到条目 ' + itemId};
  const target = doc.blocks.find((b) => b.id === targetBlockId);
  if (!target) return {ok: false, error: '找不到目标块 ' + targetBlockId};
  if (target.id === found.block.id) return {ok: true, doc};
  if (target.items.length >= MEMO_LIMITS.itemsPerBlock) {
    return {ok: false, error: '目标块已有 ' + MEMO_LIMITS.itemsPerBlock + ' 项，已达上限'};
  }
  const next = cloneDoc(doc);
  // 前面已在原 doc 上验证过 (itemId, targetBlockId) 存在，clone 结构一致，cast 免判空
  const src =  (findItem(next, itemId)) as (MemoFindResult);
  const dst =  (next.blocks.find((b) => b.id === targetBlockId)) as (MemoBlock);
  src.block.items.splice(src.itemIndex, 1);
  dst.items.push(src.item);
  dst.collapsed = false; // 移到折叠块同样展开，保证条目可见
  stamp(next);
  return {ok: true, doc: next};
}

// removeImageById 从条目上摘掉一张贴图引用；removedImages 回传给 store——保存成功后
// 按最新文档 GC（不再被引用才删文件进回收站，见 memo-store 的 gcImages）。
/** @param {MemoDoc} doc @param {string} itemId @param {string} rel @returns {MemoMutationResult} */
export function removeImageById(doc: MemoDoc, itemId: string, rel: string): MemoMutationResult {
  const found = findItem(doc, itemId);
  if (!found) return {ok: false, error: '找不到条目 ' + itemId};
  if (!found.item.images.includes(rel)) return {ok: false, error: '条目上没有贴图 ' + rel};
  const next = cloneDoc(doc);
  // 前面已验证条目存在，clone 结构一致，cast 免判空
  const item =  (findItem(next, itemId) as (MemoFindResult)).item;
  item.images = item.images.filter((p) => p !== rel);
  item.updatedAt = Date.now();
  stamp(next);
  return {ok: true, doc: next, removedImages: [rel]};
}

// attachImage 给条目追加贴图引用（落盘成功后调用）。ref 形如 img/xxx.png。
/** @param {MemoDoc} doc @param {string} itemId @param {unknown} ref @returns {MemoMutationResult} */
export function attachImage(doc: MemoDoc, itemId: string, ref: unknown): MemoMutationResult {
  const found = findItem(doc, itemId);
  if (!found) return {ok: false, error: '找不到条目 ' + itemId};
  if (found.item.images.length >= MEMO_LIMITS.imagesPerItem) {
    return {ok: false, error: '该条目贴图已达 ' + MEMO_LIMITS.imagesPerItem + ' 张上限'};
  }
  const next = cloneDoc(doc);
  const item =  (findItem(next, itemId) as (MemoFindResult)).item;
  item.images.push(String(ref));
  item.updatedAt = Date.now();
  stamp(next);
  return {ok: true, doc: next};
}

/**
 * 元素在数组内换位（越界钳制；from===to 或找不到时不动）。
 * @template {MemoBlock | MemoItem} T
 * @param {T[]} arr
 * @param {T} element
 * @param {number} index
 */
function moveInArray<T>(arr: T[], element: T, index: number) {
  const from = arr.indexOf(element);
  const to = Math.max(0, Math.min(arr.length - 1, Math.floor(index)));
  if (from === to || from < 0) return;
  arr.splice(from, 1);
  arr.splice(to, 0, element);
}

// formatMemoForAIStructured 面板内容转给模型的结构化结果：{text, images}。
// text 是紧凑文本清单（id 一并给出，供后续 update/remove）；images 是**命中条目**
// 引用的贴图相对路径（挂载缩略图 + 正文占位符），去重、顺序稳定，供调用方把图片
// 作为多模态附件注入本轮对话。images 只来自文本清单里出现的 hits——过滤口径与
// 文本完全一致（blockId / tag / q），不会把被过滤掉的条目的图片带进来。
// filter 可选：{blockId?, tag?, q?}——按分组 / 标签 / 文本包含过滤；首行永远汇报
// 全局面板计数（模型不丢全局视野），过滤时注明条件与本次命中数。
/** @param {MemoDoc} doc @param {string} scopeLabel @param {{blockId?: string, tag?: string, q?: string} | null} [filter] @returns {{text: string, images: string[]}} */
export function formatMemoForAIStructured(doc: MemoDoc, scopeLabel: string, filter?: { blockId?: string; tag?: string; q?: string; } | null): { text: string; images: string[]; } {
  const t = totalsOf(doc);
  if (!t.items && !t.blocks) {
    return {text: (scopeLabel || '面板') + ' 是空的：还没有任何分组或条目。', images: []};
  }
  const f =  (filter || {}) as ({ blockId?: string; tag?: string; q?: string; });
  const q = typeof f.q === 'string' ? f.q.trim().toLowerCase() : '';
  // 标题也纳入 q 过滤：面板能看到标题，模型按标题搜也必须命中（信息不差）。
  /** @param {unknown} text */
  const matchQ = (text: unknown) => !q || String(text || '').toLowerCase().indexOf(q) >= 0;
  const tag = typeof f.tag === 'string' ? f.tag.trim() : '';
  /** @param {unknown} tags */
  const tagOk = (tags: unknown) => !tag || (Array.isArray(tags) && tags.indexOf(tag) >= 0);
  let shown = 0;
  const lines = [(scopeLabel || '面板') + ' 共 ' + t.blocks + ' 块 ' + t.items + ' 项'];
  const filtersDesc = [
    f.blockId ? 'block=' + f.blockId : '',
    tag ? 'tag=' + tag : '',
    // 展示用原文（q 是小写化后的匹配串，回显不能变大小写）；q 非空时 f.q 必为 string
    q ? 'q=' + ( (f.q) as (string)).trim() : '',
  ].filter(Boolean);
  if (filtersDesc.length) lines.push('（本次按 ' + filtersDesc.join('，') + ' 过滤）');
  
  const images: string[] = [];
  
  const imageSet: Set<string> = new Set();
  /** @param {string} rel */
  const noteImage = (rel: string) => {
    const norm = String(rel || '').trim();
    if (norm && !imageSet.has(norm)) { imageSet.add(norm); images.push(norm); }
  };
  const derived = memoDerivedNumbers(doc); // 与面板序号同源（附录 A4）
  doc.blocks.forEach((block) => {
    if (f.blockId && block.id !== f.blockId) return;
    const hits = block.items.filter((item) => tagOk(item.tags) &&
      (matchQ(item.text) || matchQ(item.title) || item.images.some((rel) => matchQ(rel))));
    shown += hits.length;
    lines.push('# [' + block.id + '] ' + derived.blocks.get(block.id) + '. ' + block.title +
      (block.collapsed ? '（已折叠）' : '') + '：' +
      (filtersDesc.length ? hits.length + '/' + block.items.length + ' 项命中' : block.items.length + ' 项'));
    for (const item of hits) {
      const kindTag = item.kind === 'md' ? ' [md]' : item.kind === 'term' ? ' [终端]' : '';
      const tagStr = item.tags && item.tags.length ? ' {' + item.tags.join('/') + '}' : '';
      const titleStr = item.title ? '《' + item.title + '》' : '';
      const imgs = item.images.length ? '（贴图 ' + item.images.length + ' 张：' + item.images.join('、') + '）' : '';
      lines.push('  ' + derived.items.get(item.id) + ' ' + kindTag + ' [' + item.id + ']' + tagStr + ' ' + titleStr + item.text + imgs);
      // 与 collectImageRefs 同一口径：挂载缩略图 + 正文占位符，只收命中条目
      for (const rel of item.images) noteImage(rel);
      for (const m of String(item.text || '').matchAll(INLINE_IMAGE_RE)) noteImage(m[1]);
    }
  });
  if (filtersDesc.length) {
    lines.push(shown
      ? '以上 ' + shown + ' 项为过滤命中；其余 ' + (t.items - shown) + ' 项未显示。'
      : '没有匹配过滤条件的条目（面板总数不变：' + t.items + ' 项）。');
  }
  return {text: lines.join('\n'), images};
}

// formatMemoForAI 只取文本清单——保留既有调用方（含纯函数测试）的字符串契约。
/** @param {MemoDoc} doc @param {string} scopeLabel @param {{blockId?: string, tag?: string, q?: string} | null} [filter] @returns {string} */
export function formatMemoForAI(doc: MemoDoc, scopeLabel: string, filter?: { blockId?: string; tag?: string; q?: string; } | null): string {
  return formatMemoForAIStructured(doc, scopeLabel, filter).text;
}

// ===== 内联贴图与导出 =====

// INLINE_IMAGE_RE 正文里的贴图占位符：![文件名](img/xxx.png)。粘贴进编辑框时插入，
// text 条目轻量渲染成内联图、md 条目由共享渲染器出图，导出按标准 Markdown 携带——
// 图片位置由此记录在正文流里（渲染与导出的共同依据）。
export const INLINE_IMAGE_RE = /!\[[^\]\n]*\]\((img\/[^)\s]+)\)/g;

// collectImageRefs 文档里全部贴图引用：item.images（缩略图挂载）+ 正文占位符。
// 贴图 GC 与导出共用这一份口径——正文里删掉占位符同样会触发文件回收。
/** @param {MemoDoc} doc @returns {Set<string>} */
export function collectImageRefs(doc: MemoDoc): Set<string> {
  
  const refs: Set<string> = new Set();
  for (const block of doc.blocks) {
    for (const item of block.items) {
      for (const rel of item.images) refs.add(rel);
      for (const m of String(item.text || '').matchAll(INLINE_IMAGE_RE)) refs.add(m[1]);
    }
  }
  return refs;
}

// exportMemoMarkdown 便签导出为 Markdown：文本条目 = 任务清单（勾选框，多行续行缩进），
// md 条目原样嵌入，缩略图与正文占位符统一成标准图片语法（含挂载在 item.images 上的）。
// images 返回全部被引用的相对路径（导出方负责把文件复制到旁侧 img/）。
/** @param {MemoDoc} doc @param {string} scopeLabel @returns {{content: string, images: string[]}} */
export function exportMemoMarkdown(doc: MemoDoc, scopeLabel: string): { content: string; images: string[]; } {
  const now = new Date();
  /** @param {number} n */
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) +
    ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
  const lines = ['# 快捷便签 · ' + (scopeLabel || ''), '', '- 导出时间：' + stamp, ''];
  
  const images: string[] = [];
  /** @param {string} rel */
  const noteImage = (rel: string) => {
    if (rel && !images.includes(rel)) images.push(rel);
  };
  /** @param {MemoItem} item */
  const scanItem = (item: MemoItem) => {
    for (const rel of item.images) noteImage(rel);
    for (const m of String(item.text || '').matchAll(INLINE_IMAGE_RE)) noteImage(m[1]);
  };
  const derived = memoDerivedNumbers(doc); // 与面板 / AI 清单同一套序号
  doc.blocks.forEach((block) => {
    lines.push('', '## ' + derived.blocks.get(block.id) + '. ' + block.title, '');
    let hasList = false;
    for (const item of block.items) {
      if (item.kind === 'md') continue;
      scanItem(item);
      const body = String(item.text || '').split('\n').join('\n  ');
      const tags = item.tags && item.tags.length ? '{' + item.tags.join('/') + '} ' : '';
      const title = item.title ? '**' + item.title + '** ' : '';
      lines.push('- ' + derived.items.get(item.id) + ' ' + title + tags + (body || '（空）'));
      // 挂载在缩略图上、还没写进正文的贴图：以图片语法补进条目末尾
      for (const rel of item.images) {
        if (String(item.text || '').indexOf(rel) >= 0) continue;
        lines.push('  ![' + rel.split('/').pop() + '](' + rel + ')');
      }
      hasList = true;
    }
    for (const item of block.items) {
      if (item.kind !== 'md' || !item.text) continue;
      scanItem(item);
      if (hasList) lines.push('');
      lines.push(String(item.text), '');
    }
    if (!block.items.length) lines.push('（空）');
  });
  return {content: lines.join('\n') + '\n', images};
}
