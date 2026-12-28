package search

// stream.go：超大文件（> searchMaxFileSize）的流式行扫描。
//
// AI search_text 不再因为文件超过 4 MiB 就跳过正文：大文件走本文件的流式读取路径，
// 内存只与固定缓冲区、当前页命中数、检查点数相关，不随文件总字节数或总命中数增长。
//
// 处理策略：
//   - 逐行读取（bufio.Reader.ReadSlice + 自管累积缓冲，不用超大 Scanner token）。
//   - 行长 ≤ streamLineMax（4 MiB）时物化成 string，复用既有 matchWindow 的语义
//     （正则 / 全词 / 大小写 / 中文 / emoji / UTF-16 列号）。
//   - 超长单行（> 4 MiB，例如单行压缩 JSON）：
//   - 字面量：真正的跨块匹配 —— 维护尾窗（≥ 4×查询词字节 + 8）与已扫位置，
//     跨块、跨 UTF-8 rune 边界、wholeWord 左右边界都在流上判定，不把整行留在内存；
//   - 正则：无法在固定内存里可靠完成（^ $、\b、跨块匹配都会失真），超过
//     streamLineMax 的行跳过并计数（skippedLines），随后继续扫后续行，结果标记不完整。
//   - 计数阶段可记录稀疏检查点（每 1024 个命中一行，上限 64 个）：深页翻页时从
//     最近检查点续扫，避免从数百 MiB 文件开头重读。
//   - 只有当前页需要的命中才生成预览；上下文用「前文环形缓冲 + 后文延迟回填」，
//     与剥行序一致、不重复。

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"os"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	streamLineMax       = 4 << 20 // 单行物化上限：超过走超长行分块路径
	streamChunkBytes    = 64 << 10
	streamTailMinBytes  = 64
	searchMaxCheckpoint = 64   // 每文件检查点上限
	checkpointStride    = 1024 // 每 1024 个命中记一个检查点
)

// streamRequest 描述一次流式扫描的形态。
type streamRequest struct {
	page        bool  // true = 只产出当前页命中（含上下文）；false = 只计数（可记检查点）
	localSkip   int   // page：本文件内要跳过的命中数（相对 startHit）
	limit       int   // page：本文件最多收集的命中数
	context     int   // page：前后文行数 0..3
	startOffset int64 // 起始字节偏移（0 或检查点）
	startLine   int   // 起始行号（1-based；0 → 1）
	startHit    int   // startOffset 之前已经数过的命中数（检查点续扫用）
	checkpoints bool  // count：是否收集检查点
}

// streamSearchFile 流式扫描单个大文件。
func streamSearchFile(ctx context.Context, job searchFileJob, spec *searchSpec, req streamRequest, deadline time.Time) searchFileResult {
	var out searchFileResult
	f, err := os.Open(job.path)
	if err != nil {
		out.truncated = true
		return out
	}
	defer f.Close()
	// 二进制检测与根行 BOM 语义与 scanSearchFile 一致。
	head := make([]byte, 8192)
	n, herr := f.Read(head)
	if herr != nil && herr != io.EOF {
		out.truncated = true
		return out
	}
	if bytes.IndexByte(head[:n], 0) >= 0 {
		return out
	}
	if _, err := f.Seek(req.startOffset, io.SeekStart); err != nil {
		out.truncated = true
		return out
	}
	out.scanned = true

	st := &streamState{
		ctx: ctx, job: job, spec: spec, req: req, deadline: deadline, out: &out,
		lineNo: max(1, req.startLine), absPos: req.startOffset, checkEvery: 0,
		nextCheckpointAt: checkpointStride,
	}
	if st.lineNo == 1 {
		st.bomPending = true
	}
	st.lineStart = req.startOffset
	st.run(f)
	out.count = st.consumed
	return out
}

// streamState 是一次流式扫描的可变状态（单 goroutine 使用）。
type streamState struct {
	ctx      context.Context
	job      searchFileJob
	spec     *searchSpec
	req      streamRequest
	deadline time.Time
	out      *searchFileResult

	lineNo     int
	absPos     int64
	lineStart  int64
	bomPending bool
	checkEvery int

	consumed int // 已匹配计数（page 模式用于窗口定位；count 模式即总数）

	lineBuf []byte
	long    bool

	// page 模式的上下文：命中之前已读行的环（最多 context 条）+ 等待后文的命中索引。
	ring         []ContextLine
	pendingAfter []pendingCtx
	newPending   []pendingCtx

	// count 模式的检查点状态。
	nextCheckpointAt int
	// 最近最多 searchMaxContext 行的起点（偏移 / 行号 / 该行之前的命中数）：创建检查点时
	// 用它记录上下文恢复点，使带 context 的分页从检查点之前几行续扫也不会丢前文。
	hist []lineMark

	// 当前长行匹配器（仅 long 模式）。
	lm *longLineCounter
	// 当前行前 800 字节预览（长行的上下文行只保留限长头部）。
	lineHead string
}

type pendingCtx struct {
	idx       int
	remaining int
}

type lineMark struct {
	offset     int64
	line       int
	hitOrdinal int
}

func (st *streamState) run(f *os.File) {
	br := bufio.NewReaderSize(f, streamChunkBytes)
	for {
		if st.abortIfNeeded(true) {
			return
		}
		if !st.long && len(st.lineBuf) == 0 {
			st.lineStart = st.absPos
			st.beginLine()
		}
		frag, rerr := br.ReadSlice('\n')
		terminated := len(frag) > 0 && frag[len(frag)-1] == '\n'
		if len(frag) > 0 {
			chunk := frag
			if terminated {
				chunk = frag[:len(frag)-1]
			}
			st.absPos += int64(len(frag))
			st.consumeChunk(chunk, terminated)
		}
		if st.ctx != nil && st.ctx.Err() != nil {
			st.out.cancelled = true
			return
		}
		if st.pageDone() {
			return
		}
		if rerr != nil {
			if rerr == bufio.ErrBufferFull {
				continue
			}
			if rerr == io.EOF {
				if st.long {
					st.finishLongLine()
				} else if len(st.lineBuf) > 0 {
					st.finishNormalLine()
				}
				return
			}
			st.out.truncated = true
			return
		}
	}
}

// abortIfNeeded 周期性检查取消与软截止。func 返回 true 表示应停止扫描。
func (st *streamState) abortIfNeeded(checkTime bool) bool {
	if st.ctx != nil && st.ctx.Err() != nil {
		st.out.cancelled = true
		return true
	}
	st.checkEvery++
	if checkTime && st.checkEvery%256 == 0 && !st.deadline.IsZero() && time.Now().After(st.deadline) {
		st.out.overBudget = true
		return true
	}
	return false
}

// pageDone：page 模式已取满本文件所需命中且后文上下文也已收齐时可提前收工。
func (st *streamState) pageDone() bool {
	return st.req.page && st.req.limit > 0 && len(st.out.hits) >= st.req.limit && len(st.pendingAfter) == 0
}

func (st *streamState) consumeChunk(chunk []byte, terminated bool) {
	if !st.long {
		if len(st.lineBuf)+len(chunk) <= streamLineMax {
			st.lineBuf = append(st.lineBuf, chunk...)
			if terminated {
				st.finishNormalLine()
			}
			return
		}
		// 超过行上限：切到超长行分块匹配，先补喂已累积部分。
		st.beginLongLine()
		st.feedLong(st.lineBuf)
		st.lineBuf = nil
	}
	data := chunk
	if terminated && len(data) > 0 && data[len(data)-1] == '\r' {
		data = data[:len(data)-1]
	}
	st.feedLong(data)
	if terminated {
		st.finishLongLine()
	}
}

// dropCR 归一化行尾（\r\n 的 \r）与首行 BOM。
func (st *streamState) normalizeLine(raw []byte) string {
	line := string(raw)
	line = strings.TrimSuffix(line, "\r")
	if st.bomPending {
		line = strings.TrimPrefix(line, "\uFEFF")
		st.bomPending = false
	}
	return line
}

func (st *streamState) finishNormalLine() {
	line := st.normalizeLine(st.lineBuf)
	st.lineBuf = st.lineBuf[:0]
	st.handleNormalLine(line, st.lineNo)
	st.lineNo++
}

func (st *streamState) handleNormalLine(line string, lineNo int) {
	st.servicePendingContext(line)
	skip := 0
	limit := 0
	if st.req.page {
		skip = max(0, st.req.localSkip-st.consumed)
		limit = max(0, st.req.limit-len(st.out.hits))
	}
	if line != "" || st.spec.regex {
		if st.req.page {
			if limit > 0 {
				spans, n := st.spec.matchWindowCtx(st.ctx, line, skip, limit)
				st.consumed += n
				if st.ctx != nil && st.ctx.Err() != nil {
					st.out.cancelled = true
					return
				}
				for _, span := range spans {
					st.emitLineHit(line, lineNo, span[0], span[1])
					if len(st.out.hits) >= st.req.limit {
						break
					}
				}
			} else {
				_, n := st.spec.matchWindowCtx(st.ctx, line, skip, 0)
				st.consumed += n
				if st.ctx != nil && st.ctx.Err() != nil {
					st.out.cancelled = true
					return
				}
			}
		} else {
			_, n := st.spec.matchWindowCtx(st.ctx, line, 0, 0)
			st.consumed += n
			if st.ctx != nil && st.ctx.Err() != nil {
				st.out.cancelled = true
				return
			}
		}
	}
	if !st.req.page {
		st.out.count = st.consumed
	}
	st.afterLine(line, lineNo)
}

// afterLine：把当前行送入前文环，并把本行的新命中挂进「后文待回填」列表。
func (st *streamState) afterLine(preview string, lineNo int) {
	if !st.req.page || st.req.context <= 0 {
		return
	}
	st.ring = append(st.ring, ContextLine{Line: lineNo, Text: searchContextPreview(preview)})
	if len(st.ring) > st.req.context {
		st.ring = st.ring[len(st.ring)-st.req.context:]
	}
	// 新命中的后文等待列表合并进来
	st.pendingAfter = append(st.pendingAfter, st.newPending...)
	st.newPending = st.newPending[:0]
}

// servicePendingContext：用当前行回填此前命中的 After 上下文（当前行的命中还没生成）。
func (st *streamState) servicePendingContext(line string) {
	if !st.req.page || st.req.context <= 0 || len(st.pendingAfter) == 0 {
		return
	}
	text := searchContextPreview(line)
	kept := st.pendingAfter[:0]
	for _, p := range st.pendingAfter {
		st.out.hits[p.idx].After = append(st.out.hits[p.idx].After, ContextLine{Line: st.lineNo, Text: text})
		p.remaining--
		if p.remaining > 0 {
			kept = append(kept, p)
		}
	}
	st.pendingAfter = kept
}

// beginLine 在一行开始读取前调用：按命中数步长记录检查点（附带最多 3 行前文的恢复点），
// 并把该行起点压入历史环（供后续检查点回退上下文）。
func (st *streamState) beginLine() {
	if !st.req.checkpoints {
		return
	}
	if len(st.out.checkpoints) < searchMaxCheckpoint && st.consumed >= st.nextCheckpointAt {
		cp := fileCheckpoint{
			ByteOffset: st.lineStart,
			Line:       st.lineNo,
			HitOrdinal: st.consumed,
		}
		if len(st.hist) > 0 {
			oldest := st.hist[0]
			cp.CtxOffset, cp.CtxLine, cp.CtxHitOrdinal = oldest.offset, oldest.line, oldest.hitOrdinal
		} else {
			cp.CtxOffset, cp.CtxLine, cp.CtxHitOrdinal = st.lineStart, st.lineNo, st.consumed
		}
		st.out.checkpoints = append(st.out.checkpoints, cp)
		st.nextCheckpointAt += checkpointStride
	}
	st.hist = append(st.hist, lineMark{offset: st.lineStart, line: st.lineNo, hitOrdinal: st.consumed})
	if len(st.hist) > searchMaxContext {
		st.hist = st.hist[len(st.hist)-searchMaxContext:]
	}
}

// ---- 长行分块路径 ----

// lineHeadCap：超长行上下文预览缓冲上限。预留 utf8.UTFMax 字节「看清」被 800 字节
// 截断点处那个多字节字符是否完整，再按 UTF-8 边界裁到 ≤800 字节。
const lineHeadCap = 800 + utf8.UTFMax

func (st *streamState) beginLongLine() {
	st.long = true
	st.lm = newLongLineCounter(st.spec, st.ctx, func(win string, start, end, u16Base int) {
		st.onLongMatch(win, start, end, u16Base)
	})
	st.lineHead = ""
	st.newPending = st.newPending[:0]
}

func (st *streamState) feedLong(data []byte) {
	if len(data) == 0 {
		return
	}
	if st.bomPending && st.lineNo == 1 {
		if len(data) >= 3 && bytes.Equal(data[:3], []byte{0xEF, 0xBB, 0xBF}) {
			data = data[3:]
		}
		st.bomPending = false
	}
	if len(st.lineHead) < lineHeadCap {
		need := lineHeadCap - len(st.lineHead)
		st.lineHead += string(data[:min(len(data), need)])
	}
	st.lm.feed(string(data), false)
}

func (st *streamState) finishLongLine() {
	st.lm.feed("", true)
	st.out.skippedLongLines += st.lm.skippedLines
	if st.lm.aborted {
		st.out.cancelled = true
	}
	st.long = false
	st.lm = nil
	// 从缓冲源头按完整 UTF-8 字符边界裁到 ≤800 字节（不切断中文 / emoji）。
	st.lineHead = st.lineHead[:utf8PrefixLen(st.lineHead, 800)]
	st.servicePendingContext(st.lineHead)
	st.afterLine(st.lineHead, st.lineNo)
	st.lineNo++
}

// onLongMatch 是长行匹配回调：只在 page 模式且命中落在窗口内时生成 SearchHit。
func (st *streamState) onLongMatch(win string, start, end, u16Base int) {
	idx := st.consumed
	st.consumed++
	if !st.req.page || idx < st.req.localSkip || len(st.out.hits) >= st.req.limit {
		return
	}
	visibleEnd := end
	if end-start > 1024 {
		visibleEnd = start + searchPreviewBytes(win[start:end], 1024)
	}
	preview, mStart, mEnd := buildSearchPreview(win, start, visibleEnd-start)
	col := u16Base + utf16Len(win[:start]) + 1
	hit := st.makeHit(win[start:end], preview, mStart, mEnd, col, st.lineNo)
	st.appendPageHit(hit)
}

// emitLineHit：普通长度行的一个命中生成当前页 SearchHit。
func (st *streamState) emitLineHit(line string, lineNo, start, end int) {
	start = min(max(start, 0), len(line))
	end = min(max(end, start), len(line))
	visibleEnd := end
	if end-start > 1024 {
		visibleEnd = start + searchPreviewBytes(line[start:end], 1024)
	}
	preview, mStart, mEnd := buildSearchPreview(line, start, visibleEnd-start)
	hit := st.makeHit(line[start:end], preview, mStart, mEnd, utf16Len(line[:start])+1, lineNo)
	st.appendPageHit(hit)
}

func (st *streamState) makeHit(matchText, preview string, mStart, mEnd, col, lineNo int) SearchHit {
	return SearchHit{
		Path:       st.job.path,
		Name:       st.job.name,
		Dir:        st.job.relDir,
		Line:       lineNo,
		Column:     col,
		Length:     utf16Len(matchText),
		Preview:    preview,
		MatchStart: mStart,
		MatchEnd:   mEnd,
		nameHit:    nameHitOf(st.job.name, st.spec),
		tier:       st.job.tier,
		penalty:    st.job.penalty,
	}
}

func (st *streamState) appendPageHit(hit SearchHit) {
	if st.req.context > 0 && len(st.ring) > 0 {
		for _, ln := range st.ring {
			hit.Before = append(hit.Before, ln)
		}
	}
	idx := len(st.out.hits)
	st.out.hits = append(st.out.hits, hit)
	if st.req.context > 0 {
		st.newPending = append(st.newPending, pendingCtx{idx: idx, remaining: st.req.context})
	}
}

// ---- 超长行字面量流式匹配器 ----

// longLineCounter 在一条超长行上流式查找字面量命中（真正的跨块匹配）。
type longLineCounter struct {
	spec          *searchSpec
	needle        string
	caseSensitive bool
	needleASCII   bool
	wholeWord     bool
	onMatch       func(win string, start, end, u16Base int)
	tailBytes     int
	ctx           context.Context

	win      string
	u16AtWin int
	prevByte byte
	hasPrev  bool
	from     int
	count    int
	// aborted：命中循环中检测到取消（单条超长行内的密集匹配也响应取消）。
	aborted bool
	// skippedLines：正则模式遇到超长行时记 1（后续仍继续下一行）。
	skippedLines int
}

func newLongLineCounter(spec *searchSpec, ctx context.Context, onMatch func(win string, start, end, u16Base int)) *longLineCounter {
	m := &longLineCounter{spec: spec, ctx: ctx, onMatch: onMatch}
	if spec.regex {
		// 正则对超长行：无法在固定内存可靠完成，跳过该行并计数（调用方继续后续行）。
		m.skippedLines = 1
		return m
	}
	m.needle = spec.query
	if !spec.caseSensitive {
		if isASCIIString(spec.query) {
			m.needle = strings.ToLower(spec.query)
			m.needleASCII = true
		}
	}
	m.caseSensitive = spec.caseSensitive
	m.wholeWord = spec.wholeWord
	m.tailBytes = len(spec.query)*4 + 8
	if m.tailBytes < streamTailMinBytes {
		m.tailBytes = streamTailMinBytes
	}
	return m
}

func (m *longLineCounter) feed(data string, final bool) {
	if m.skippedLines > 0 {
		return // 正则超长行：整行跳过
	}
	if data != "" {
		m.win += data
	}
	iter := 0
	for {
		// 超长单行的密集匹配也要响应取消：每 4096 轮检查一次。
		iter++
		if iter%4096 == 0 && m.ctx != nil && m.ctx.Err() != nil {
			m.aborted = true
			return
		}
		s, e, ok := streamLocate(m.win, m.needle, m.caseSensitive, m.from)
		if !ok {
			break
		}
		if m.wholeWord {
			if leftWord(m.win, s, m.prevByte, m.hasPrev) {
				m.from = e
				continue
			}
			if e >= len(m.win) && !final {
				// 右边界字符还没读到：停在候选起点，等下一块再判定。
				m.dropPrefix(s)
				m.from = 0
				return
			}
			if e < len(m.win) && isWordByte(m.win[e]) {
				m.from = e
				continue
			}
		}
		m.count++
		if m.onMatch != nil {
			m.onMatch(m.win, s, e, m.u16AtWin)
		}
		m.from = e
	}
	if m.from > 0 {
		m.dropPrefix(m.from)
		m.from = 0
	}
	if len(m.win) > m.tailBytes {
		cut := len(m.win) - m.tailBytes
		for cut < len(m.win) && !utf8.RuneStart(m.win[cut]) {
			cut++
		}
		m.dropPrefix(cut)
	}
}

// dropPrefix 丢弃窗口前缀 n 字节，同时累计 UTF-16 长度与左边界字节。
func (m *longLineCounter) dropPrefix(n int) {
	if n <= 0 {
		return
	}
	if n > len(m.win) {
		n = len(m.win)
	}
	m.u16AtWin += utf16Len(m.win[:n])
	m.prevByte = m.win[n-1]
	m.hasPrev = true
	m.win = m.win[n:]
}

func leftWord(win string, s int, prevByte byte, hasPrev bool) bool {
	if s > 0 {
		return isWordByte(win[s-1])
	}
	return hasPrev && isWordByte(prevByte)
}

// streamLocate 在窗口里从 from 开始找下一个字面量匹配。
func streamLocate(win, needle string, caseSensitive bool, from int) (int, int, bool) {
	if needle == "" || from >= len(win) {
		return 0, 0, false
	}
	if caseSensitive {
		i := strings.Index(win[from:], needle)
		if i < 0 {
			return 0, 0, false
		}
		s := from + i
		return s, s + len(needle), true
	}
	if isASCIIString(needle) {
		// ASCII 折叠快路径：窗口里非 ASCII 字节原样比较（超大行常规路径）。
		i := indexFoldASCII(win[from:], needle)
		if i < 0 {
			return 0, 0, false
		}
		s := from + i
		return s, s + len(needle), true
	}
	return foldFindFrom(win, needle, from)
}
