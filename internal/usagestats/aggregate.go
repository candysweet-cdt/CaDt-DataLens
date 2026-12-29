// aggregate.go：事件 → 面板快照的纯函数聚合。日界按本机时区（与用户看到的日历一致），
// 连续天数口径对齐 ZCode：今天没有用量时当前连续天数为 0。
package usagestats

import (
	"sort"
	"strings"
	"time"
)

const (
	dayLayout = "2006-01-02"
	// 热力图最多回看 371 天（53 周）；更早的数据仍计入汇总指标，只是不画格子。
	heatmapMaxDays = 371
	// rangeKey24h 是滚动 24 小时范围键：小时桶 + 按事件 ts 过滤的窗口聚合（跨自然日）。
	rangeKey24h = "24h"
	// rangeHours24 是滚动 24 小时窗口的小时桶数（含当前整点小时，往前共 24 个整点）。
	rangeHours24 = 24
	// hourSlotLayout 本地整点键（"YYYY-MM-DD HH"）：窗口跨午夜时单靠 0–23 小时数分不开昨天与今天。
	hourSlotLayout = "2006-01-02 15"
)

// rangeWindow 一次快照查询的统计窗口：24h 为滚动小时窗口（跨自然日、按事件 ts 过滤），
// 7d/30d 按本地日界（含今天共 N 天）。
type rangeWindow struct {
	key      string    // 归一后的范围键：24h / 7d / 30d
	rolling  bool      // 滚动 24h：日汇总表给不出跨日的小时窗口，须回事实表按 ts 取窗内行
	days     int       // 日粒度窗口天数；rolling 时 = 窗口覆盖的自然日数（1–2）
	startDay time.Time // 日粒度窗口起始自然日 0 点；rolling 时 = 小时桶 0 所在自然日 0 点
	startMs  int64     // rolling 窗口起点 = 小时桶 0 的本地整点毫秒
	hour0    time.Time // rolling 小时桶 0 的本地整点（含）
}

// snapshotWindow 归一范围键并算出窗口：24h 取「含当前整点小时在内的最近 24 个整点小时」，
// 7d 取含今天的 7 个自然日，其余（含未知值）按 30 天兜底。
func snapshotWindow(rangeKey string, now time.Time) rangeWindow {
	loc := now.Location()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	if rangeKey == rangeKey24h {
		hour0 := time.Date(now.Year(), now.Month(), now.Day(), now.Hour()-(rangeHours24-1), 0, 0, 0, loc)
		startDay := time.Date(hour0.Year(), hour0.Month(), hour0.Day(), 0, 0, 0, 0, loc)
		return rangeWindow{
			key:      rangeKey24h,
			rolling:  true,
			days:     int(dayNumber(today)-dayNumber(startDay)) + 1,
			startDay: startDay,
			startMs:  hour0.UnixMilli(),
			hour0:    hour0,
		}
	}
	days, key := 30, "30d"
	if rangeKey == "7d" {
		days, key = 7, "7d"
	}
	return rangeWindow{key: key, days: days, startDay: today.AddDate(0, 0, -(days - 1))}
}

// contains 判断一条事实（ts 已按 now 收敛）是否落在窗口内。
func (w rangeWindow) contains(ts int64, day string) bool {
	if w.rolling {
		return ts >= w.startMs
	}
	return day >= w.startDay.Format(dayLayout)
}

// requestRangeStartMs 请求日志时间筛选的下界（本地日界，含当天；0 = 不限时间）。
func requestRangeStartMs(rangeKey string, now time.Time) int64 {
	var days int
	switch rangeKey {
	case "today":
		days = 1
	case "7d":
		days = 7
	case "30d":
		days = 30
	default:
		return 0
	}
	loc := now.Location()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	return today.AddDate(0, 0, -(days - 1)).UnixMilli()
}

// 辅助/常规用途的 call_kind 值（请求日志 Kind=other 表示这五类以外的全部行）。
const (
	kindPredict    = "predict"
	kindTitle      = "title"
	kindClassifier = "classifier"
	kindCompact    = "compact"
	kindAdvisor    = "advisor"
)

// callKindPurpose 把库里的 call_kind 映射为「按用途」聚合的键与展示名。
// 空 call_kind 为普通对话/子代理/群聊等常规轮次。
func callKindPurpose(callKind string) (string, string) {
	switch strings.TrimSpace(callKind) {
	case kindPredict:
		return "purpose:predict", "预测下一句"
	case kindTitle:
		return "purpose:title", "标题生成"
	case kindClassifier:
		return "purpose:classifier", "自动分类器"
	case kindCompact:
		return "purpose:compact", "上下文压缩"
	case kindAdvisor:
		return "purpose:advisor", "顾问咨询"
	default:
		return "purpose:other", "对话与其他"
	}
}

// snapshotAccum 汇总中间态：纯事件路径（buildSnapshot）与日汇总表路径（loadSnapshotDaily）共用。
// 全历史口径（addHistory）与窗口口径（addRange / addHourBucket）分开累加：
// 24h 滚动窗口跨自然日，日汇总表当不了窗口数据源，窗口部分要另从事实表灌进来。
type snapshotAccum struct {
	dayTokens      map[string]int64
	dayRequests    map[string]int
	dayModels      map[string]map[string]int64 // 仅窗口内的日 × 模型（DailyModelUsage 数据源）
	hourModels     map[string]map[string]int64 // 本地整点键（24h 滚动窗口小时桶）
	modelAgg       map[string]*ModelUsage
	accountAgg     map[string]*DimensionUsage
	purposeAgg     map[string]*DimensionUsage
	allModelTotals map[string]int64
	sessionSpan    map[string][2]int64
	total          int64
	requests       int
	longestTurn    int64
}

func newSnapshotAccum() *snapshotAccum {
	return &snapshotAccum{
		dayTokens:      make(map[string]int64),
		dayRequests:    make(map[string]int),
		dayModels:      make(map[string]map[string]int64),
		hourModels:     make(map[string]map[string]int64),
		modelAgg:       make(map[string]*ModelUsage),
		accountAgg:     make(map[string]*DimensionUsage),
		purposeAgg:     make(map[string]*DimensionUsage),
		allModelTotals: make(map[string]int64),
		sessionSpan:    make(map[string][2]int64),
	}
}

func normModel(model string) string {
	if model == "" {
		return unknownModelName
	}
	return model
}

// addHistory 累加全历史口径（与所选范围无关）：总量 / 每日 / 模型全集。
// requests 单事件时传 1，日汇总行时传桶内条数。
func (a *snapshotAccum) addHistory(day, model string, tokens int64, requests int) {
	model = normModel(model)
	a.total += tokens
	a.requests += requests
	a.dayTokens[day] += tokens
	a.dayRequests[day] += requests
	a.allModelTotals[model] += tokens
}

// addRange 累加窗口内口径：模型 / 账号 / 用途排行 + 逐日模型明细（DailyModelUsage）。
func (a *snapshotAccum) addRange(day, model, accountID, accountName, callKind string, tokens, input, output int64, requests int) {
	model = normModel(model)
	if a.dayModels[day] == nil {
		a.dayModels[day] = make(map[string]int64, 2)
	}
	a.dayModels[day][model] += tokens
	mAgg := a.modelAgg[model]
	if mAgg == nil {
		mAgg = &ModelUsage{Model: model}
		a.modelAgg[model] = mAgg
	}
	mAgg.Tokens += tokens
	mAgg.InputTokens += input
	mAgg.OutputTokens += output
	mAgg.Requests += requests

	e := Event{ModelAccount: accountName, AccountID: accountID}
	addDimensionCount(a.accountAgg, accountKeyOf(e), accountLabelOf(e), tokens, input, output, requests)

	pKey, pLabel := callKindPurpose(callKind)
	addDimensionCount(a.purposeAgg, pKey, pLabel, tokens, input, output, requests)
}

// buildSnapshot 把全部事实聚合成一次面板查询的结果（纯函数，供测试与口径对拍）。
func buildSnapshot(events []Event, rangeKey string, now time.Time) Snapshot {
	loc := now.Location()
	win := snapshotWindow(rangeKey, now)
	acc := newSnapshotAccum()
	nowMs := now.UnixMilli()
	for _, e := range events {
		ts := e.Ts
		if ts > nowMs {
			ts = nowMs // 时钟回拨/异常时间戳：归到当前时刻，保证汇总与热力图口径一致
		}
		tokens := effectiveTotal(e)
		day := dayKey(ts, loc)
		acc.addHistory(day, e.Model, tokens, 1)
		if win.contains(ts, day) {
			acc.addRange(day, e.Model, e.AccountID, e.ModelAccount, e.CallKind, tokens, e.PromptTokens, e.CompletionTokens, 1)
		}
		if win.rolling && ts >= win.startMs {
			acc.addHourBucket(ts, e.Model, tokens, loc)
		}
		if e.TurnMs > acc.longestTurn {
			acc.longestTurn = e.TurnMs
		}
		if e.SessionID != "" {
			span := acc.sessionSpan[e.SessionID]
			if span[0] == 0 || ts < span[0] {
				span[0] = ts
			}
			if ts > span[1] {
				span[1] = ts
			}
			acc.sessionSpan[e.SessionID] = span
		}
	}
	return assembleSnapshot(acc, win, now)
}

func assembleSnapshot(acc *snapshotAccum, win rangeWindow, now time.Time) Snapshot {
	loc := now.Location()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	summary := buildSummary(acc.dayTokens, acc.dayRequests, acc.sessionSpan, acc.total, acc.requests, acc.longestTurn, today, loc)
	hourly := make([]HourlyModel, 0)
	if win.rolling {
		hourly = buildHourlyUsage(acc.hourModels, win.hour0)
	}
	return Snapshot{
		GeneratedAt:     now.UnixMilli(),
		Range:           win.key,
		Summary:         summary,
		Heatmap:         buildHeatmap(acc.dayTokens, acc.dayRequests, summary.FirstDay, today, loc),
		DailyModelUsage: buildDailyModelUsage(acc.dayModels, win.startDay, win.days),
		HourlyUsage:     hourly,
		Models:          buildModelList(acc.modelAgg),
		Accounts:        buildDimensionList(acc.accountAgg),
		Purposes:        buildDimensionList(acc.purposeAgg),
		AllModels:       buildAllModels(acc.allModelTotals),
	}
}

// buildAllModels 全历史出现过的模型名（按累计 token 降序、同名按名称排序），
// 供请求日志的模型筛选下拉列出全部历史模型，不受当前统计范围截断。
func buildAllModels(totals map[string]int64) []string {
	models := make([]string, 0, len(totals))
	for model := range totals {
		models = append(models, model)
	}
	sort.Slice(models, func(i, j int) bool {
		if totals[models[i]] != totals[models[j]] {
			return totals[models[i]] > totals[models[j]]
		}
		return models[i] < models[j]
	})
	return models
}

// unknownDimensionLabel 是没有身份信息（历史数据 / 缺字段）时的展示名。
const unknownDimensionLabel = "未归属"

// accountKeyOf 账号维度的聚合键：优先唯一 id（profile.id），历史行没有 id 时退回账号名；
// 两者都没有归到「未归属」。名字只作兜底，绝不作为新数据的身份键——同名账号会被并成一条。
func accountKeyOf(e Event) string {
	if id := strings.TrimSpace(e.AccountID); id != "" {
		return "id:" + id
	}
	if name := strings.TrimSpace(e.ModelAccount); name != "" {
		return "name:" + name
	}
	return ""
}

func accountLabelOf(e Event) string {
	if name := strings.TrimSpace(e.ModelAccount); name != "" {
		return name
	}
	return unknownDimensionLabel
}

func addDimensionCount(agg map[string]*DimensionUsage, key, label string, tokens, input, output int64, requests int) {
	if key == "" {
		key = "unknown:" + label
	}
	row := agg[key]
	if row == nil {
		row = &DimensionUsage{Key: key, Label: label}
		agg[key] = row
	}
	row.Tokens += tokens
	row.InputTokens += input
	row.OutputTokens += output
	row.Requests += requests
}

// buildDimensionList 与模型排行同口径：按 token 降序、同名按 label 稳定排序，并算占比。
func buildDimensionList(agg map[string]*DimensionUsage) []DimensionUsage {
	var rangeTotal int64
	for _, row := range agg {
		rangeTotal += row.Tokens
	}
	out := make([]DimensionUsage, 0, len(agg))
	for _, row := range agg {
		if rangeTotal > 0 {
			row.Share = float64(row.Tokens) / float64(rangeTotal)
		}
		out = append(out, *row)
	}
	sort.Slice(out, func(a, b int) bool {
		if out[a].Tokens != out[b].Tokens {
			return out[a].Tokens > out[b].Tokens
		}
		return out[a].Label < out[b].Label
	})
	return out
}

// effectiveTotal 一条事实的 token 总量：优先 API 的 total，缺失时回退输入+输出。
func effectiveTotal(e Event) int64 {
	if e.TotalTokens > 0 {
		return e.TotalTokens
	}
	total := e.PromptTokens + e.CompletionTokens
	if total < 0 {
		return 0
	}
	return total
}

func dayKey(ts int64, loc *time.Location) string {
	return time.UnixMilli(ts).In(loc).Format(dayLayout)
}

// dayNumber 把日期映射成稳定的整数序号（按日历天，不受时区偏移影响）。
func dayNumber(t time.Time) int {
	y, mo, d := t.Date()
	return int(time.Date(y, mo, d, 0, 0, 0, 0, time.UTC).Unix() / 86400)
}

func buildSummary(dayTokens map[string]int64, dayRequests map[string]int, sessionSpan map[string][2]int64, total int64, requests int, longestTurn int64, today time.Time, loc *time.Location) Summary {
	todayKey := today.Format(dayLayout)
	summary := Summary{
		TotalTokens:   total,
		TotalRequests: requests,
		TotalSessions: len(sessionSpan),
		TodayTokens:   dayTokens[todayKey],
		TodayRequests: dayRequests[todayKey],
	}
	if longestTurn > 0 {
		summary.LongestSessionMs = longestTurn
	} else {
		// 老数据没有 turnMs：回退到会话首末消息跨度（含挂起时间，仅作兜底）。
		for _, span := range sessionSpan {
			if ms := span[1] - span[0]; ms > summary.LongestSessionMs {
				summary.LongestSessionMs = ms
			}
		}
	}
	// 活跃日 = 当天 token > 0（与 ZCode 一致：只有工具调用没有模型 token 的天不算）。
	dayNums := make([]int, 0, len(dayTokens))
	dayByNum := make(map[int]string, len(dayTokens))
	var peak int64
	for day, tokens := range dayTokens {
		if tokens <= 0 {
			continue
		}
		parsed, err := time.ParseInLocation(dayLayout, day, loc)
		if err != nil {
			continue
		}
		num := dayNumber(parsed)
		dayNums = append(dayNums, num)
		dayByNum[num] = day
		if tokens > peak || (tokens == peak && (summary.PeakDay == "" || day < summary.PeakDay)) {
			peak = tokens
			summary.PeakDay = day
		}
	}
	sort.Ints(dayNums)
	summary.ActiveDays = len(dayNums)
	summary.PeakDayTokens = peak
	if len(dayNums) > 0 {
		summary.FirstDay = dayByNum[dayNums[0]]
		summary.LastDay = dayByNum[dayNums[len(dayNums)-1]]
	}
	summary.LongestStreakDays = longestStreak(dayNums)
	summary.CurrentStreakDays = currentStreak(dayNums, dayNumber(today))
	return summary
}

// longestStreak 已排序日序号的最长连续段。
func longestStreak(sorted []int) int {
	longest, run := 0, 0
	for i, num := range sorted {
		if i > 0 && num == sorted[i-1]+1 {
			run++
		} else {
			run = 1
		}
		if run > longest {
			longest = run
		}
	}
	return longest
}

// currentStreak 从今天往前数连续活跃天数；今天没有用量则为 0（ZCode 口径）。
func currentStreak(sorted []int, todayNum int) int {
	if len(sorted) == 0 || sorted[len(sorted)-1] < todayNum {
		return 0
	}
	active := make(map[int]bool, len(sorted))
	for _, num := range sorted {
		active[num] = true
	}
	count := 0
	for num := todayNum; active[num]; num-- {
		count++
	}
	return count
}

// buildHeatmap 从最早活跃日（最多回看 371 天）到今天，每个自然日一格。
func buildHeatmap(dayTokens map[string]int64, dayRequests map[string]int, firstDay string, today time.Time, loc *time.Location) Heatmap {
	heatmap := Heatmap{EndDate: today.Format(dayLayout)}
	if firstDay == "" {
		return heatmap
	}
	start, err := time.ParseInLocation(dayLayout, firstDay, loc)
	if err != nil {
		return heatmap
	}
	earliest := today.AddDate(0, 0, -(heatmapMaxDays - 1))
	if start.Before(earliest) {
		start = earliest
	}
	heatmap.StartDate = start.Format(dayLayout)
	for d := start; !d.After(today); d = d.AddDate(0, 0, 1) {
		key := d.Format(dayLayout)
		tokens := dayTokens[key]
		if tokens > heatmap.MaxTokens {
			heatmap.MaxTokens = tokens
		}
		heatmap.Days = append(heatmap.Days, HeatmapDay{Date: key, Tokens: tokens, Requests: dayRequests[key]})
	}
	return heatmap
}

// buildDailyModelUsage 查询窗口内每天一行（缺失日期补空 models，前端直接当 x 轴用）。
func buildDailyModelUsage(dayModels map[string]map[string]int64, start time.Time, days int) []DailyModel {
	out := make([]DailyModel, 0, days)
	for i := 0; i < days; i++ {
		day := start.AddDate(0, 0, i)
		key := day.Format(dayLayout)
		models := make([]ModelTokens, 0, len(dayModels[key]))
		for model, tokens := range dayModels[key] {
			models = append(models, ModelTokens{Model: model, Tokens: tokens})
		}
		sort.Slice(models, func(a, b int) bool {
			if models[a].Tokens != models[b].Tokens {
				return models[a].Tokens > models[b].Tokens
			}
			return models[a].Model < models[b].Model
		})
		out = append(out, DailyModel{Date: key, Models: models})
	}
	return out
}

func (a *snapshotAccum) addHourBucket(ts int64, model string, tokens int64, loc *time.Location) {
	if loc == nil {
		loc = time.Local
	}
	model = normModel(model)
	key := time.UnixMilli(ts).In(loc).Format(hourSlotLayout)
	if a.hourModels[key] == nil {
		a.hourModels[key] = make(map[string]int64, 2)
	}
	a.hourModels[key][model] += tokens
}

// buildHourlyUsage 滚动 24 小时逐小时分模型桶：从 hour0 起连续 24 个本地整点小时（跨午夜滚动），
// 无数据小时补空 models（与 buildDailyModelUsage 同风格，前端按桶序直接当 x 轴用）。
func buildHourlyUsage(hourModels map[string]map[string]int64, hour0 time.Time) []HourlyModel {
	loc := hour0.Location()
	out := make([]HourlyModel, 0, rangeHours24)
	for i := 0; i < rangeHours24; i++ {
		slot := time.Date(hour0.Year(), hour0.Month(), hour0.Day(), hour0.Hour()+i, 0, 0, 0, loc)
		byModel := hourModels[slot.Format(hourSlotLayout)]
		models := make([]ModelTokens, 0, len(byModel))
		for model, tokens := range byModel {
			models = append(models, ModelTokens{Model: model, Tokens: tokens})
		}
		sort.Slice(models, func(a, b int) bool {
			if models[a].Tokens != models[b].Tokens {
				return models[a].Tokens > models[b].Tokens
			}
			return models[a].Model < models[b].Model
		})
		out = append(out, HourlyModel{Hour: slot.Hour(), Date: slot.Format(dayLayout), Models: models})
	}
	return out
}

// buildModelList 查询窗口内的模型排行与占比。
func buildModelList(modelAgg map[string]*ModelUsage) []ModelUsage {
	var rangeTotal int64
	for _, agg := range modelAgg {
		rangeTotal += agg.Tokens
	}
	out := make([]ModelUsage, 0, len(modelAgg))
	for _, agg := range modelAgg {
		if rangeTotal > 0 {
			agg.Share = float64(agg.Tokens) / float64(rangeTotal)
		}
		out = append(out, *agg)
	}
	sort.Slice(out, func(a, b int) bool {
		if out[a].Tokens != out[b].Tokens {
			return out[a].Tokens > out[b].Tokens
		}
		return out[a].Model < out[b].Model
	})
	return out
}
