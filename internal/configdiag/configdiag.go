// Package configdiag：把「配置到底从哪来、谁盖了谁、哪一份坏了」摊成一个可诊断的信封。
//
// 动机（方案 cli-harness.md §6.2）：本仓库的配置散在应用数据目录、工作区、用户主目录三处，
// 坏一份的表现往往是「功能静默不生效」——排障时无从下手。这个包只做两件事：
//  1. 按命名空间算出每个来源**赢得**哪些键、**被谁盖掉**哪些键（优先级数值小者赢）；
//  2. 把「解析失败」当作一条来源的状态而不是整体错误——**一条坏配置不废其余**。
//
// 本包不读文件、不 import 任何域包（输入由组合根装配），因此可纯表驱动测试。
// **值一律不进输出**：contributes / wins_for_keys 只放键名与条目名，凭据与 env 值永不外泄；
// 路径是本机事实，只写到调用者自己的终端，不进任何上行通道。
package configdiag

import (
	"fmt"
	"sort"
	"strings"
)

// ProtocolVersion 是 `datalens agent --show-config` 的输出结构版本。
const ProtocolVersion = 1

// Type 是信封类型标记，方便调用方与 result 帧区分。
const Type = "config"

// Source 是一个配置来源的观测结果（读文件、数条目由调用方完成）。
type Source struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Path  string `json:"path"`
	rank  int    `json:"-"`
	// Namespace 是「同一批名字在不同来源之间会互相覆盖」的判定域（如 mcp-server / skill / model）。
	// 空 = 该来源独占这些键，不参与覆盖计算。
	Namespace string `json:"namespace,omitempty"`
	Exists    bool   `json:"exists"`
	Readable  bool   `json:"readable"`
	Bytes     int64  `json:"bytes"`
	// ParseError 非空 = 这份配置坏了；它仍会出现在报告里，其余来源照算。
	ParseError  string   `json:"parseError,omitempty"`
	Contributes []string `json:"contributes"`
	Encrypted   bool     `json:"encrypted,omitempty"`
	Notes       string   `json:"notes,omitempty"`
}

// MemoryFile 是记忆/约定类文件的落点观测。`outside_project` 是本次要治的隐形问题：
// 记忆放在应用数据目录时，它跟着人走而不是跟着仓库走，换仓库就读到上一家的记忆。
type MemoryFile struct {
	Path           string `json:"path"`
	Source         string `json:"source"`
	ScopePath      string `json:"scope_path"`
	Exists         bool   `json:"exists"`
	Entries        int    `json:"entries"`
	OutsideProject bool   `json:"outside_project"`
	Contributes    string `json:"contributes"`
}

// Input 是装配好的观测集合。Sources 的顺序即优先级顺序（越靠前越优先），
// 也可用 Rank 显式指定；两者都给时以 Rank 为准。
type Input struct {
	// RepoRoot 是工作区所在仓库的根（`.git` 所在层；不在仓库里时为空）。
	// 项目约定文件的分层发现以此为上界，报告里没有它就看不出「为什么父级 AGENTS.md 没生效」。
	RepoRoot    string
	AppVersion  string
	Workspace   string
	GeneratedAt string
	Sources     []Source
	MemoryFiles []MemoryFile
	Warnings    []string
}

// View 是带覆盖计算结果的来源。
type View struct {
	Source
	PrecedenceRank int      `json:"precedence_rank"`
	WinsFor        []string `json:"wins_for_keys"`
	ShadowedKeys   []string `json:"shadowed_keys"`
}

// Report 是最终信封。
type Report struct {
	Version     int          `json:"version"`
	RepoRoot    string       `json:"repo_root"`
	Type        string       `json:"type"`
	AppVersion  string       `json:"app_version"`
	Workspace   string       `json:"workspace"`
	GeneratedAt string       `json:"generated_at"`
	Sources     []View       `json:"sources"`
	MemoryFiles []MemoryFile `json:"memory_files"`
	Warnings    []string     `json:"warnings,omitempty"`
}

// Rank 设置来源优先级（数值小者优先）。
func (s *Source) Rank(n int) { s.rank = n }

// Effective 表示这份配置此刻真的能贡献取值：存在、可读、且解析成功。
func (s Source) Effective() bool { return s.Exists && s.Readable && s.ParseError == "" }

// Build 计算每个来源赢得与被盖掉的键，并按优先级排序输出。
func Build(in Input) Report {
	sources := append([]Source(nil), in.Sources...)
	for i := range sources {
		if sources[i].rank == 0 {
			// 没显式给排名就按给出顺序编 10/20/30…，让「调用方给的顺序」本身就是优先级。
			sources[i].rank = (i + 1) * 10
		}
		if sources[i].Contributes == nil {
			sources[i].Contributes = []string{}
		}
	}
	sort.SliceStable(sources, func(a, b int) bool { return sources[a].rank < sources[b].rank })

	views := make([]View, 0, len(sources))
	claimed := map[string]map[string]bool{} // namespace -> 已被更高优先级占用的键
	for _, src := range sources {
		view := View{Source: src, PrecedenceRank: src.rank, WinsFor: []string{}, ShadowedKeys: []string{}}
		// 坏 / 缺 / 读不了的来源**不认领键**：否则一份写坏的 mcp.json 会把下面能用的配置整片盖掉，
		// 而那正是本工具要能回答的问题（「我改了为什么没生效」）。
		if !src.Effective() {
			views = append(views, view)
			continue
		}
		taken := claimed[src.Namespace]
		for _, key := range src.Contributes {
			if taken[key] {
				view.ShadowedKeys = append(view.ShadowedKeys, key)
				continue
			}
			view.WinsFor = append(view.WinsFor, key)
		}
		if src.Namespace != "" {
			if claimed[src.Namespace] == nil {
				claimed[src.Namespace] = map[string]bool{}
			}
			for _, key := range src.Contributes {
				claimed[src.Namespace][key] = true
			}
		}
		views = append(views, view)
	}
	warnings := append([]string(nil), in.Warnings...)
	for _, src := range sources {
		if src.ParseError != "" {
			name := src.Label
			if name == "" {
				name = src.ID
			}
			warnings = append(warnings, name+" 解析失败，本来源的键不参与生效（其余来源照算）："+src.ParseError)
		}
	}
	return Report{
		Version: ProtocolVersion, Type: Type, RepoRoot: in.RepoRoot,
		AppVersion: in.AppVersion, Workspace: in.Workspace,
		GeneratedAt: in.GeneratedAt, Sources: views,
		MemoryFiles: append([]MemoryFile(nil), in.MemoryFiles...),
		Warnings:    warnings,
	}
}

// Text 是人读形态：一行一来源，坏配置与缺失配置就地标注。
// 与 JSON 同源，避免「终端看到的」和「脚本拿到的」是两套口径。
func Text(r Report) string {
	lines := []string{}
	lines = append(lines, "CaDt-DataLens "+r.AppVersion+" · 配置来源诊断")
	if r.Workspace != "" {
		lines = append(lines, "工作区："+r.Workspace)
	}
	if r.RepoRoot != "" {
		lines = append(lines, "仓库根："+r.RepoRoot+"（项目约定文件从这一层开始找）")
	} else {
		lines = append(lines, "仓库根：未命中（工作区不在任何 .git 仓库里，约定文件只看工作区根）")
	}
	for _, v := range r.Sources {
		state := "已生效"
		switch {
		case v.ParseError != "":
			state = "解析失败"
		case !v.Exists:
			state = "不存在"
		case !v.Readable:
			state = "读不了"
		}
		head := fmt.Sprintf("[%3d] %-18s %s · %s", v.PrecedenceRank, v.ID, state, v.Path)
		lines = append(lines, head)
		if v.Label != "" {
			lines = append(lines, "      说明："+v.Label)
		}
		if len(v.WinsFor) > 0 {
			lines = append(lines, "      生效键："+strings.Join(v.WinsFor, ", "))
		}
		if len(v.ShadowedKeys) > 0 {
			lines = append(lines, "      被更高优先级盖掉："+strings.Join(v.ShadowedKeys, ", "))
		}
		if v.Encrypted {
			lines = append(lines, "      值加密（DPAPI），本报告只列键名与条目数")
		}
		if v.ParseError != "" {
			lines = append(lines, "      错误："+v.ParseError)
		}
		if v.Notes != "" {
			lines = append(lines, "      备注："+v.Notes)
		}
	}
	for _, m := range r.MemoryFiles {
		flag := "仓库内"
		if m.OutsideProject {
			flag = "仓库外（换仓库仍读到同一份）"
		}
		missing := ""
		if !m.Exists {
			missing = " · 不存在"
		}
		lines = append(lines, fmt.Sprintf("记忆文件：%s · %s · %d 条 · %s%s", m.Source, m.Path, m.Entries, flag, missing))
	}
	for _, w := range r.Warnings {
		lines = append(lines, "警告："+w)
	}
	return strings.Join(lines, "\n")
}
