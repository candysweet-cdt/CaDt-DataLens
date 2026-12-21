package patch

// service.go：Wails 绑定承载类型（原根 patch_app.go 的壳）。
//
// App 匿名嵌入 *Service 后，Patch* 方法进 *App 方法集，前端 FQN 仍是
// main.App.PatchXxx（v3 无生成绑定，前端经 Call.ByName 动态解析）。
// 方法体只做参数整理、根目录解析与副作用分发，真正的解析/匹配/写入在包内自由函数里，
// CLI 与界面共用同一套实现。宿主注入（appdata 兜底目录 / 诊断日志）在根的
// host_wiring.go（本包不 import main）。

import (
	"path/filepath"
	"strings"
)

// Service 是补丁能力的绑定承载类型（审阅解析 + 保存/应用/撤销/列表）。
type Service struct {
	deps Deps
}

// New 构造绑定承载类型。
func New(deps Deps) *Service { return &Service{deps: deps} }

func (s *Service) containerFor(root string) (string, error) {
	if s.deps.DataContainer == nil {
		return "", nil
	}
	return s.deps.DataContainer(root)
}

// PatchParseText 解析补丁文本供只读审阅展示，不生成任何可应用的计划。
func (s *Service) PatchParseText(text string) (*PatchPreview, error) {
	return ParseReviewText(text)
}

// PatchSave 落盘补丁并返回首次预览。
func (s *Service) PatchSave(root, summary, text string) (*PatchPreview, error) {
	container, err := s.containerFor(root)
	if err != nil {
		return nil, err
	}
	return SavePatchWithContainer(root, container, summary, text)
}

// PatchPreviewFile 打开任意 .patch（外部补丁）：自动解析路径层级、带基线校验。
func (s *Service) PatchPreviewFile(path, root string) (*PatchPreview, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, NewPatchError(PatchErrBackend, "缺少补丁文件路径")
	}
	text, err := ReadFileText(path, PatchMaxTextBytes)
	if err != nil {
		return nil, err
	}
	doc, err := ParsePatchText(text)
	if err != nil {
		return nil, err
	}
	container, err := s.containerFor(root)
	if err != nil {
		return nil, err
	}
	store := PatchStoreRootIn(root, container)
	sha := SHA256Hex([]byte(text))
	var opts PatchPlanOptions
	opts.External = true
	opts.DataContainer = container
	summary := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	if sc := LoadSidecar(store, sha); sc != nil {
		opts.BaseHashes = sc.Files
		if sc.Summary != "" {
			summary = sc.Summary
		}
	}
	opts.StripLevel = -1
	plan, perr := BuildPatchPlan(doc, root, "", summary, path, opts)
	if perr != nil {
		return nil, perr
	}
	// 若是本应用生成、后来被重新打开的补丁：按索引把 id 找回来，撤销才能用
	absPath, _ := filepath.Abs(path)
	for _, meta := range CollectPatchMetas(store) {
		if meta.PatchPath == "" {
			continue
		}
		if cmp, _ := filepath.Abs(meta.PatchPath); strings.EqualFold(cmp, absPath) {
			plan.PatchID = meta.ID
			if meta.Summary != "" {
				plan.Summary = meta.Summary
			}
			break
		}
	}
	plan.External = plan.PatchID == ""
	PutPatchPlan(plan)
	return plan.ToPreview(), nil
}

// PatchPreviewText 直接从补丁文本预览，用于虚拟 diff 文档（AI 审阅拼接 / Git 差异拼接）：
// 这类文档 path 为空、内容即补丁文本，没有盘上的补丁文件，不落盘、不写索引；
// 计划标记 External，与文件路径预览共用同一套预检/应用流（重预检走计划内的 rawText）。
func (s *Service) PatchPreviewText(text, root string) (*PatchPreview, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, NewPatchError(PatchErrEmpty, "补丁内容为空")
	}
	if len(text) > PatchMaxTextBytes {
		return nil, NewPatchError(PatchErrLimit, "补丁超过 2 MB，请拆分成多个补丁")
	}
	doc, err := ParsePatchText(text)
	if err != nil {
		return nil, err
	}
	container, err := s.containerFor(root)
	if err != nil {
		return nil, err
	}
	// 与 PatchPreviewFile 同款：拼接文本的 a/ 前缀层级未知，走自动探测
	plan, perr := BuildPatchPlan(doc, root, "", "审阅", "", PatchPlanOptions{External: true, StripLevel: -1, DataContainer: container})
	if perr != nil {
		return nil, perr
	}
	plan.RawText = text
	PutPatchPlan(plan)
	return plan.ToPreview(), nil
}

// PatchRepreview 用同一份补丁按新选项重新预检（勾选变化 / 允许位移 / 忽略空白）。
func (s *Service) PatchRepreview(planID string, allowOffset, ignoreWhitespace bool) (*PatchPreview, error) {
	old := GetPatchPlan(planID)
	if old == nil {
		return nil, NewPatchError(PatchErrBackend, "预览已过期，请重新打开补丁")
	}
	// 文本补丁（虚拟 diff 文档）没有盘上文件，直接用计划里缓存的原文
	text, err := func() (string, error) {
		if old.RawText != "" {
			return old.RawText, nil
		}
		return ReadFileText(old.PatchPath, PatchMaxTextBytes)
	}()
	if err != nil {
		return nil, err
	}
	doc, err := ParsePatchText(text)
	if err != nil {
		return nil, err
	}
	store := PatchStoreRootIn(old.Root, old.DataContainer)
	opts := PatchPlanOptions{AllowOffset: allowOffset, IgnoreWhitespace: ignoreWhitespace, External: old.External, DataContainer: old.DataContainer}
	if sc := LoadSidecar(store, SHA256Hex([]byte(text))); sc != nil {
		opts.BaseHashes = sc.Files
	}
	plan, perr := BuildPatchPlan(doc, old.Root, old.PatchID, old.Summary, old.PatchPath, opts)
	if perr != nil {
		return nil, perr
	}
	plan.External = old.External
	PutPatchPlan(plan)
	if old.PlanID != "" {
		DeletePatchPlan(old.PlanID)
	}
	return plan.ToPreview(), nil
}

// PatchApply 提交预览（必须带 planId）。
func (s *Service) PatchApply(planID string, files []string, hunks map[string][]int, mode string) (*PatchApplyResult, error) {
	plan := GetPatchPlan(planID)
	if plan == nil {
		return &PatchApplyResult{Code: PatchErrBackend, Message: "预览已过期，请重新预览后再应用"}, nil
	}
	res, err := ApplyPatchPlan(plan, files, hunks, mode, s.deps)
	if err != nil {
		return nil, err
	}
	return res, nil
}

// PatchRevert 从备份还原整份补丁。
func (s *Service) PatchRevert(patchID, root, onConflict string) (*PatchRevertResult, error) {
	patchID = strings.TrimSpace(patchID)
	if patchID == "" {
		return &PatchRevertResult{Code: PatchErrBackend, Message: "缺少补丁 id"}, nil
	}
	container, err := s.containerFor(root)
	if err != nil {
		return nil, err
	}
	return RevertPatchByIDWithContainer(root, container, patchID, onConflict)
}

// PatchList 最近补丁列表（按时间倒序）。顺带做一次自愈：上次应用中途被打断、
// 只留下 applying 没有终态的补丁会被收敛成 failed，列表不再永远显示「应用中」。
func (s *Service) PatchList(root string, limit int) ([]PatchMeta, error) {
	container, err := s.containerFor(root)
	if err != nil {
		return nil, err
	}
	ReconcilePatchStoreIn(root, container, s.deps)
	store := PatchStoreRootIn(root, container)
	list := CollectPatchMetas(store)
	if limit > 0 && len(list) > limit {
		list = list[:limit]
	}
	return list, nil
}

// PatchDelete 删除补丁记录（文件、备份、manifest、meta 一并送回收站）。
func (s *Service) PatchDelete(id, root string) error {
	container, err := s.containerFor(root)
	if err != nil {
		return err
	}
	return DeletePatchWithContainer(root, container, id, s.deps)
}

// PatchReadText 给补丁视图取正文（大文件时避免一次性塞进 Wails 调用参数）。
func (s *Service) PatchReadText(path string) (string, error) {
	return ReadFileText(path, PatchMaxTextBytes)
}

// PatchStoreDir 给前端一个兜底：没开工作区时用应用数据目录存放补丁。
func (s *Service) PatchStoreDir(root string) string {
	container, err := s.containerFor(root)
	if err != nil {
		return ""
	}
	return PatchStoreRootIn(root, container)
}
