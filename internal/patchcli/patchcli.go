package patchcli

// 补丁命令行：不启动 WebView、不需要 AI，直接检查 / 应用 / 撤销。
//
//	CaDt-DataLens.exe --check-patch  x.patch [--dir D:\repo] [--json]
//	CaDt-DataLens.exe --apply-patch  x.patch [--dir D:\repo] [--partial] --yes
//	CaDt-DataLens.exe --revert-patch <id> [--dir D:\repo] --yes
//
// 退出码：0 成功；1 有文件未应用；2 参数/路径错误；3 内部错误；4 缺少 --yes；5 回滚失败。

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"datalens/internal/patch"
)

// ===== Options 与参数解析（Options / ParseArgs） =====
type Options struct {
	// Deps 是补丁引擎的宿主依赖（日志 + 写前备份）。由根 main 在 CLI 分支构造并注入：
	// CLI 不建 App，但补丁写入仍应留可恢复备份（与图形界面同一条路径）。
	Deps        patch.Deps
	Action      string // check | apply | revert
	PatchPath   string
	Dir         string
	Only        []string
	Partial     bool
	Yes         bool
	JSON        bool
	IgnoreWS    bool
	AllowOffset bool
	OnConflict  string
	RevertID    string
}

func patchAction(arg string) string {
	switch arg {
	case "--check-patch":
		return "check"
	case "--apply-patch":
		return "apply"
	case "--revert-patch":
		return "revert"
	}
	return ""
}

func ParseArgs(args []string) (*Options, bool, error) {
	action := ""
	for _, arg := range args {
		if a := patchAction(arg); a != "" {
			if action != "" {
				return nil, true, fmt.Errorf("只能指定一个补丁操作")
			}
			action = a
		}
	}
	if action == "" {
		return nil, false, nil
	}
	opts := &Options{Action: action, OnConflict: "abort"}
	var positional []string
	modeSeen, conflictSeen := false, false
	for i := 0; i < len(args); i++ {
		a := args[i]
		next := func() (string, error) {
			if i+1 >= len(args) || strings.HasPrefix(args[i+1], "-") || strings.TrimSpace(args[i+1]) == "" {
				return "", fmt.Errorf("%s 缺少参数", a)
			}
			i++
			return args[i], nil
		}
		switch {
		case a == "--check-patch" || a == "--apply-patch" || a == "--revert-patch":
			// 已识别
		case a == "--dir" || a == "-d":
			v, err := next()
			if err != nil {
				return nil, true, err
			}
			if opts.Dir != "" {
				return nil, true, fmt.Errorf("--dir 不能重复指定")
			}
			opts.Dir = v
		case a == "--only":
			v, err := next()
			if err != nil {
				return nil, true, err
			}
			if action != "apply" {
				return nil, true, fmt.Errorf("--only 只适用于应用补丁")
			}
			for _, part := range strings.Split(v, ",") {
				p := strings.TrimSpace(part)
				if p == "" {
					return nil, true, fmt.Errorf("--only 每项都必须是非空的文件路径")
				}
				opts.Only = append(opts.Only, p)
			}
		case a == "--on-conflict":
			v, err := next()
			if err != nil {
				return nil, true, err
			}
			if action != "revert" || conflictSeen || (v != "abort" && v != "stash") {
				return nil, true, fmt.Errorf("--on-conflict 仅适用于撤销，取值为 abort 或 stash，不可重复")
			}
			conflictSeen = true
			opts.OnConflict = v
		case a == "--json":
			opts.JSON = true
		case a == "--partial" || a == "--atomic":
			if modeSeen || action != "apply" {
				return nil, true, fmt.Errorf("--partial 与 --atomic 二选一，仅适用于应用补丁")
			}
			modeSeen = true
			opts.Partial = a == "--partial"
		case a == "--yes" || a == "-y":
			opts.Yes = true
		case a == "--ignore-whitespace":
			opts.IgnoreWS = true
		case a == "--allow-offset":
			opts.AllowOffset = true
		case strings.HasPrefix(a, "-"):
			return nil, true, fmt.Errorf("未知参数：%s", a)
		default:
			positional = append(positional, a)
		}
	}
	if len(positional) != 1 || strings.TrimSpace(positional[0]) == "" {
		return nil, true, fmt.Errorf("请指定且仅指定一个补丁文件或撤销 ID")
	}
	if action == "revert" && (opts.IgnoreWS || opts.AllowOffset) {
		return nil, true, fmt.Errorf("撤销不支持空白或偏移匹配选项")
	}
	opts.PatchPath = positional[0]
	if action == "revert" {
		if filepath.Base(opts.PatchPath) != opts.PatchPath || strings.ContainsAny(opts.PatchPath, "/\\:") {
			return nil, true, fmt.Errorf("撤销需要补丁 ID，不能使用路径")
		}
		opts.RevertID = opts.PatchPath
		if strings.HasSuffix(strings.ToLower(opts.RevertID), ".patch") {
			opts.RevertID = strings.TrimSuffix(opts.RevertID, filepath.Ext(opts.RevertID))
		}
		if strings.Trim(opts.RevertID, ". ") == "" {
			return nil, true, fmt.Errorf("撤销 ID 不能为空")
		}
	}
	return opts, true, nil
}

// Usage 是补丁命令行的帮助文本（main.go 顶层 --help 拼接打印；行为细节见文件头注释）。
const Usage = `补丁命令行（不启动窗口、不依赖 AI，处理完直接退出）：
  CaDt-DataLens.exe --check-patch  x.patch [--dir/-d D:\repo] [--json]
  CaDt-DataLens.exe --apply-patch  x.patch [--dir/-d D:\repo] [--partial|--atomic] [--only 文件,文件] [--ignore-whitespace] [--allow-offset] [--json] --yes/-y
  CaDt-DataLens.exe --revert-patch <补丁id> [--dir/-d D:\repo] [--on-conflict abort|stash] [--json] --yes/-y
  检查和应用默认使用补丁所在目录；撤销默认使用当前目录。建议显式指定 --dir。

退出码：0 成功；1 有文件未应用；2 参数/路径错误；3 内部错误；4 缺少 --yes；5 回滚失败。`

// ===== 杂项（patchWriter / pout / Run / boolToCode / patchCLIExit / statusLabel / patchHintFor） =====
// patchWriter 选一个真正能写的输出：GUI 子系统下 stdout 有时是坏句柄，
// 这时退回 stderr，保证命令行不会"静默无输出"。
func patchWriter() io.Writer {
	if patch.PatchStdoutUsable() {
		return os.Stdout
	}
	return os.Stderr
}

func pout(format string, a ...any) {
	fmt.Fprintf(patchWriter(), format, a...)
}

func Run(opts *Options) int {
	switch opts.Action {
	case "check", "apply":
		return patchCLIApply(opts)
	case "revert":
		return patchCLIRevert(opts)
	}
	return 2
}

type patchCLIReport struct {
	Status     string            `json:"status"`
	ExitCode   int               `json:"exit_code"`
	RevertID   string            `json:"revert_id,omitempty"`
	Mode       string            `json:"mode"`
	Action     string            `json:"action"`
	Root       string            `json:"root"`
	Patch      string            `json:"patch"`
	Added      int               `json:"added"`
	Removed    int               `json:"removed"`
	Applicable int               `json:"applicable"`
	Total      int               `json:"total"`
	Files      []patchCLIFileOut `json:"files"`
	Applied    int               `json:"applied"`
	Skipped    int               `json:"skipped,omitempty"`
	Code       string            `json:"code,omitempty"`
	Message    string            `json:"message,omitempty"`
}

type patchCLIFileOut struct {
	Path    string `json:"path"`
	Status  string `json:"status"`
	Reason  string `json:"reason,omitempty"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
	Hint    string `json:"hint,omitempty"`
}

// ===== patch 应用 / 回滚 / 报告（patchCLIApply / patchCLIRevert / printPatchReport / printPatchResult / patchErrorText） =====
func patchCLIApply(opts *Options) int {
	root := strings.TrimSpace(opts.Dir)
	if root == "" {
		root = filepath.Dir(opts.PatchPath)
	}
	report := patchCLIReport{Action: opts.Action, Root: root, Patch: opts.PatchPath}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return patchErrorExit(opts.JSON, report, 2, "无法解析目录："+err.Error())
	}
	report.Root = absRoot
	if info, err := os.Stat(absRoot); err != nil || !info.IsDir() {
		return patchErrorExit(opts.JSON, report, 2, "补丁目标目录不可用："+absRoot)
	}
	text, err := patch.ReadFileText(opts.PatchPath, patch.PatchMaxTextBytes)
	if err != nil {
		return patchErrorExit(opts.JSON, report, 2, patchErrorText(err))
	}
	doc, err := patch.ParsePatchText(text)
	if err != nil {
		return patchErrorExit(opts.JSON, report, 2, patchErrorText(err))
	}
	optsPlan := patch.PatchPlanOptions{
		AllowOffset:      opts.AllowOffset,
		IgnoreWhitespace: opts.IgnoreWS,
		StripLevel:       -1,
		External:         true,
	}
	if sc := patch.LoadSidecar(patch.PatchStoreRoot(absRoot), patch.SHA256Hex([]byte(text))); sc != nil {
		optsPlan.BaseHashes = sc.Files
	}
	plan, perr := patch.BuildPatchPlan(doc, absRoot, patch.NewPatchRunID(""), filepath.Base(opts.PatchPath), opts.PatchPath, optsPlan)
	if perr != nil {
		return patchErrorExit(opts.JSON, report, 2, patchErrorText(perr))
	}
	if len(plan.Files) == 0 {
		return patchErrorExit(opts.JSON, report, 2, "补丁没有可检查的文件")
	}
	if len(opts.Only) > 0 {
		available := make(map[string]bool, len(plan.Files))
		for _, f := range plan.Files {
			available[strings.ToLower(filepath.ToSlash(f.RelPath))] = true
		}
		for _, file := range opts.Only {
			if !available[strings.ToLower(filepath.ToSlash(file))] {
				return patchErrorExit(opts.JSON, report, 2, "--only 指定的文件不在补丁中："+file)
			}
		}
	}
	patch.PutPatchPlan(plan)
	mode := "atomic"
	if opts.Partial {
		mode = "partial"
	}
	report.Mode, report.Added, report.Removed, report.Total = mode, doc.Added, doc.Removed, len(plan.Files)
	for _, f := range plan.Files {
		fo := patchCLIFileOut{Path: f.RelPath, Status: f.Status, Reason: f.Reason, Added: f.Added, Removed: f.Removed}
		if f.Status == "ok" {
			report.Applicable++
		}
		fo.Hint = patchHintFor(f.Status, f.Reason)
		report.Files = append(report.Files, fo)
	}

	if opts.Action == "check" || !opts.Yes {
		code := boolToCode(report.Applicable == report.Total)
		if opts.Action == "apply" {
			code = 4
			report.Message = "未写入任何文件。确认无误后加 --yes 真正应用。"
		}
		if opts.JSON {
			return patchCLIExit(report, code)
		}
		printPatchReport(report, !opts.Yes)
		if code == 4 {
			pout("\n%s\n", report.Message)
		}
		return code
	}

	res, err := patch.ApplyPatchPlan(plan, opts.Only, nil, mode, opts.Deps)
	if err != nil {
		if opts.JSON {
			report.Code = patch.PatchErrBackend
			report.Message = patchErrorText(err)
			return patchCLIExit(report, 3)
		}
		fmt.Fprintf(os.Stderr, "%s\n", patchErrorText(err))
		return 3
	}
	if res.Code != "" {
		report.Code = res.Code
	}
	if res.Message != "" {
		report.Message = res.Message
	}
	report.RevertID = res.RevertID
	report.Applied = res.Applied
	report.Skipped = res.Skipped
	report.Added = res.Added
	report.Removed = res.Removed
	// 用应用结果覆盖文件状态
	statusByPath := map[string]patch.PatchFileResult{}
	for _, f := range res.Files {
		statusByPath[strings.ToLower(f.RelPath)] = f
	}
	for i := range report.Files {
		if r, ok := statusByPath[strings.ToLower(report.Files[i].Path)]; ok {
			report.Files[i].Status = r.Status
			if r.Reason != "" {
				report.Files[i].Reason = r.Reason
			}
			report.Files[i].Hint = patchHintFor(r.Status, r.Reason)
		}
	}
	code := 0
	if res.Code == patch.PatchErrRollback {
		code = 5
	} else if !res.OK || res.Code != "" || res.Applied == 0 || res.Skipped > 0 {
		code = 1
	}
	if opts.JSON {
		return patchCLIExit(report, code)
	}
	printPatchResult(report, res)
	return code
}

func boolToCode(ok bool) int {
	if ok {
		return 0
	}
	return 1
}

func statusFor(action string, code int) string {
	if code == 4 {
		return "confirmation_required"
	}
	if code == 2 {
		return "invalid_args"
	}
	if code != 0 {
		return "failed"
	}
	switch action {
	case "check":
		return "checked"
	case "apply":
		return "applied"
	case "revert":
		return "reverted"
	}
	return "failed"
}

// ReportParseError 在进入补丁引擎前就遵守调用方的输出格式。
func ReportParseError(args []string, err error) int {
	var r patchCLIReport
	jsonOut := false
	for _, arg := range args {
		if arg == "--json" {
			jsonOut = true
		}
		if a := patchAction(arg); a != "" && r.Action == "" {
			r.Action = a
		}
	}
	return patchErrorExit(jsonOut, r, 2, err.Error())
}

func patchErrorExit(jsonOut bool, r patchCLIReport, code int, msg string) int {
	fmt.Fprintln(os.Stderr, msg)
	if jsonOut {
		r.Message = msg
		return patchCLIExit(r, code)
	}
	return code
}

func writeReport(value any, code int) int {
	if err := json.NewEncoder(patchWriter()).Encode(value); err != nil {
		fmt.Fprintln(os.Stderr, "补丁报告写出失败：", err)
		return 3
	}
	return code
}

func patchCLIExit(report patchCLIReport, code int) int {
	report.ExitCode = code
	report.Status = statusFor(report.Action, code)
	return writeReport(report, code)
}

func patchCLIRevert(opts *Options) int {
	root := strings.TrimSpace(opts.Dir)
	if root == "" {
		root = "."
	}
	r := patchCLIReport{Action: "revert", Root: root, RevertID: opts.RevertID}
	if !opts.Yes {
		return patchErrorExit(opts.JSON, r, 4, "撤销会还原该补丁应用前的文件内容。确认后加 --yes。")
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return patchErrorExit(opts.JSON, r, 2, "无法解析目录："+err.Error())
	}
	r.Root = absRoot
	if info, err := os.Stat(absRoot); err != nil || !info.IsDir() {
		return patchErrorExit(opts.JSON, r, 2, "补丁目标目录不可用："+absRoot)
	}
	res, err := patch.RevertPatchByID(absRoot, opts.RevertID, opts.OnConflict)
	if err != nil {
		return patchErrorExit(opts.JSON, r, 3, patchErrorText(err))
	}
	code := 0
	if !res.OK {
		switch res.Code {
		case patch.PatchErrConcurrent:
			code = 1
		case patch.PatchErrRollback:
			code = 5
		default:
			code = 3
		}
	}
	if opts.JSON {
		// 保留撤销响应原有的 ok、files、code、message 字段。
		return writeReport(struct {
			*patch.PatchRevertResult
			Action   string `json:"action"`
			Status   string `json:"status"`
			ExitCode int    `json:"exit_code"`
			Root     string `json:"root"`
		}{res, "revert", statusFor("revert", code), code, absRoot}, code)
	}
	if res.OK {
		pout("已撤销补丁 %s，恢复 %d 个文件：\n", opts.RevertID, len(res.Files))
		for _, f := range res.Files {
			pout("  %s\n", f)
		}
	} else {
		fmt.Fprintln(os.Stderr, res.Message)
	}
	return code
}

func printPatchReport(r patchCLIReport, preview bool) {
	pout("补丁：%s\n目标目录：%s\n模式：%s\n", r.Patch, r.Root, r.Mode)
	pout("文件 %d 个，可应用 %d 个（+%d −%d）\n\n", r.Total, r.Applicable, r.Added, r.Removed)
	for _, f := range r.Files {
		mark := "✓"
		if f.Status != "ok" {
			mark = "✗"
		}
		pout("%s %-40s %s", mark, f.Path, statusLabel(f.Status))
		if f.Reason != "" {
			pout(" — %s", f.Reason)
		}
		pout("\n")
		if f.Hint != "" && f.Status != "ok" {
			pout("    → %s\n", f.Hint)
		}
	}
	if preview {
		pout("\n")
	}
}

func printPatchResult(r patchCLIReport, res *patch.PatchApplyResult) {
	if res.Applied > 0 {
		pout("已应用 %d 个文件（+%d −%d）\n", res.Applied, res.Added, res.Removed)
	}
	if res.Skipped > 0 {
		pout("跳过 %d 个文件\n", res.Skipped)
	}
	if res.Applied == 0 && res.Skipped == 0 {
		pout("未应用任何文件：磁盘未发生变更\n")
	}
	for _, f := range res.Files {
		mark := map[string]string{"applied": "✓", "skipped": "⚠", "failed": "✗", "notapplied": "·"}[f.Status]
		if mark == "" {
			mark = "·"
		}
		pout("%s %-40s %s", mark, f.RelPath, statusLabel(f.Status))
		if f.Reason != "" {
			pout(" — %s", f.Reason)
		}
		pout("\n")
	}
	if res.RevertID != "" && res.Applied > 0 {
		pout("\n撤销：CaDt-DataLens.exe --revert-patch %s --dir \"%s\" --yes\n", res.RevertID, r.Root)
	}
	if res.Code == patch.PatchErrRollback {
		pout("\n⚠ 有文件未能恢复，请用备份手工覆盖：")
		if res.BackupDir != "" {
			pout("  备份目录：%s\n", res.BackupDir)
		}
		for _, p := range res.Unrestored {
			pout("  - %s\n", p)
		}
	}
	if res.Message != "" {
		pout("\n%s\n", res.Message)
	}
}

func statusLabel(s string) string {
	switch s {
	case "ok":
		return "可应用"
	case "conflict":
		return "冲突"
	case "blocked":
		return "不可用"
	case "missing":
		return "文件缺失"
	case "unsupported":
		return "不支持"
	case "applied":
		return "已应用"
	case "skipped":
		return "已跳过"
	case "failed":
		return "失败"
	case "notapplied":
		return "未执行"
	}
	return s
}

// patchHintFor 把失败状态翻成一句可执行建议（UI 与 CLI 共用）。
func patchHintFor(status, reason string) string {
	switch status {
	case "conflict":
		return "打开目标文件核对上下文后重新生成该 hunk；或改用 --partial 跳过它"
	case "blocked":
		if strings.Contains(reason, "生成后被修改") {
			return "重新生成补丁，或先手工合并该文件的改动"
		}
		if strings.Contains(reason, "已存在") {
			return "比较两者内容后决定保留哪个（不会自动覆盖）"
		}
		return "按提示修正路径或权限后重试"
	case "unsupported":
		return "拆成「删除旧文件 + 新建文件」两个纯文本操作"
	case "skipped":
		return "修好该文件后单独重新应用，其余已写入的保持不动"
	}
	return ""
}

func patchErrorText(err error) string {
	if err == nil {
		return ""
	}
	pe := patch.PatchErrorOf(err)
	if pe.Detail != "" {
		return fmt.Sprintf("%s：%s\n  %s", pe.Code, pe.Msg, pe.Detail)
	}
	return fmt.Sprintf("%s：%s", pe.Code, pe.Msg)
}
