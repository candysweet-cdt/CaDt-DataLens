package sessionstore

// Service：AI 会话存储的 Wails 绑定层，main.App 以服务嵌入（方法名与原壳一致）。

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"datalens/internal/fileio"
	"datalens/internal/fsops"
)

// Service 的构造与依赖见 deps.go；这里只放绑定方法。
// 每个方法成功后通知 s.deps.Hooks 里的派生索引标脏回调。

func (s *Service) AISessionStoreRoot() (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	if err := store.EnsureRoot(); err != nil {
		return "", err
	}
	return store.Root, nil
}

// AISessionList 返回各会话 meta.json 的原始 JSON 字符串（列表页只需这些摘要）。
func (s *Service) AISessionList() ([]string, error) {
	store, err := s.store()
	if err != nil {
		return nil, err
	}
	return store.list(true)
}

// ResolveSessionWorkspace 解析会话归属工作区（meta.workspace 为真源）。CLI
// --ai-session 转发用（根包 secondInstancePlan）：把会话路由到归属工作区的窗口；
// 不是 AI 工具绑定，走非创建路径、绝不建目录。
func (s *Service) ResolveSessionWorkspace(id string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	return store.ResolveSessionWorkspace(id)
}

func (s *Service) AISessionRead(id string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	return store.Read(id)
}

// AISessionReadAgentRuns 与 meta 的原子切换互斥，旧版内联快照沿用相同读口。
func (s *Service) AISessionReadAgentRuns(id string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	var runs []byte
	err = store.withSessionLock(id, "", false, func(dir string) error {
		var readErr error
		runs, readErr = readAgentRuns(dir)
		return readErr
	})
	return string(runs), err
}

// AISessionReadForce 读取正文且不做体积检查：真空角落（live 段自身超限）的
// 「临时加载」专用，前端只在拒载卡片上显式提供该入口（方案 §5.4）。
func (s *Service) AISessionReadForce(id string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	return store.ReadForce(id)
}

// AISessionVacuum 数据整形：把归档态消息移入 sidecar（archive.v1.jsonl）并把主文件
// 重写为 header + meta + summary + live。force=false 时正文 ≤ 上限直接跳过（自动整理），
// force=true 无条件整理（右键「瘦身归档」/ 重写前出栈归档）。成功且确实重写后标脏索引。
// 回合租约空闲校验（方案 §5.1）：另一窗口正持有该会话回合租约时拒绝——同窗口允许
// （自动整理发生在持有者自己的回合/加载流程内）；跨进程由 withSessionLock 的文件锁挡。
func (s *Service) AISessionVacuum(ctx context.Context, id string, force bool) (VacuumResult, error) {
	store, err := s.store()
	if err != nil {
		return VacuumResult{}, err
	}
	if !ValidSessionID(id) {
		return VacuumResult{}, fmt.Errorf("非法会话 id：%q", id)
	}
	sessionLeaseMu.Lock()
	if entry := sessionLeases[id]; entry != nil {
		if _, held := entry.holders[s.leaseOwnerKey(ctx)]; !held {
			sessionLeaseMu.Unlock()
			return VacuumResult{}, fmt.Errorf("%w（另一窗口正在运行该会话，稍后再整理）", ErrSessionBusy)
		}
	}
	sessionLeaseMu.Unlock()
	result, err := store.Vacuum(id, force)
	if err != nil {
		return result, err
	}
	if result.Changed && s.deps.Hooks.BodyChanged != nil {
		s.deps.Hooks.BodyChanged(id)
	}
	return result, nil
}

// AISessionReadArchive 分页读归档 sidecar（offset/limit 按非空事件行计），
// 归档消费点（查看/导出/对话日志/搜索）的按需读回通道。
func (s *Service) AISessionReadArchive(id string, offset int, limit int) (ArchivePage, error) {
	store, err := s.store()
	if err != nil {
		return ArchivePage{}, err
	}
	return store.ReadArchive(id, offset, limit)
}

// AISessionArchiveClear 删除归档 sidecar（「清空会话」专用：reset 语义要求归档卡
// 不凭侧车探测复活）。删除成功后标脏索引（归档消息数变化）。
func (s *Service) AISessionArchiveClear(id string) error {
	store, err := s.store()
	if err != nil {
		return err
	}
	if err := store.ClearArchive(id); err != nil {
		return err
	}
	if s.deps.Hooks.BodyChanged != nil {
		s.deps.Hooks.BodyChanged(id)
	}
	return nil
}

// AISessionPath 返回会话正文 JSONL 的磁盘绝对路径（前端「复制会话路径」用）。
// 只读解析不落盘：找不到报 ErrSessionGone，由前端转成「会话尚未落盘」等人话。
func (s *Service) AISessionPath(id string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	return store.BodyPath(id)
}

func (s *Service) AISessionAppend(id string, lines string, allowCreate bool) error {
	store, err := s.store()
	if err != nil {
		return err
	}
	if err := store.AppendWithCreate(id, lines, allowCreate); err != nil {
		return err
	}
	if s.deps.Hooks.BodyChanged != nil {
		s.deps.Hooks.BodyChanged(id)
	}
	return nil
}

func (s *Service) AISessionRewrite(id string, content string) error {
	store, err := s.store()
	if err != nil {
		return err
	}
	if err := store.Rewrite(id, content); err != nil {
		return err
	}
	if s.deps.Hooks.BodyChanged != nil {
		s.deps.Hooks.BodyChanged(id)
	}
	return nil
}

func (s *Service) AISessionWriteMeta(id string, data string) error {
	store, err := s.store()
	if err != nil {
		return err
	}
	if err := store.WriteMeta(id, data); err != nil {
		return err
	}
	if s.deps.Hooks.MetaChanged != nil {
		s.deps.Hooks.MetaChanged(id, data)
	}
	return nil
}

// AISessionWriteMetaWithRuns 在同一会话锁内提交快照和列表元数据。
func (s *Service) AISessionWriteMetaWithRuns(id string, data string, runs string) (int, error) {
	store, err := s.store()
	if err != nil {
		return 0, err
	}
	var saved []byte
	var slot int
	err = store.withSessionLock(id, "", false, func(dir string) error {
		var writeErr error
		saved, slot, writeErr = writeMetaWithRuns(dir, data, runs)
		return writeErr
	})
	if err == nil && s.deps.Hooks.MetaChanged != nil {
		s.deps.Hooks.MetaChanged(id, string(saved))
	}
	return slot, err
}

// AISessionSaveImage 把会话图片写进 <id>/images/，返回相对路径 images/<name>。
// workspace 用于桶化布局下的首次建目录（新会话带附件时图片落盘先于正文 header，
// 归属只能由调用方传入）；目录已存在时按 id 扫桶定位，workspace 不参与。
// 路径解析必须在锁内：目录尚不存在时锁外扫桶会直接失败。
// 写盘走 withSessionLock：别的窗口正在跑这个会话时返回 ErrSessionBusy。
func (s *Service) AISessionSaveImage(id, name, dataURL, workspace string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	if !validSessionImageName(name) {
		return "", fmt.Errorf("非法图片名：%q", name)
	}
	if len(dataURL) > 16<<20 {
		return "", fmt.Errorf("图片数据过大（>16 MB）")
	}
	rel := ""
	err = store.withSessionLock(id, workspace, true, func(dir string) error {
		path := filepath.Join(dir, ImagesDir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		if err := (&fsops.FS{}).SaveDataURL(path, dataURL); err != nil {
			return err
		}
		rel = ImagesDir + "/" + name
		return nil
	})
	if err != nil {
		return "", err
	}
	return rel, nil
}

// AISessionReadImage 读取会话图片为 data URL；name 只允许单个文件名，拒绝路径穿越。
func (s *Service) AISessionReadImage(id, name string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	path, err := store.ImagePath(id, name)
	if err != nil {
		return "", err
	}
	return (&fileio.Files{}).ReadImageAsDataURL(path)
}

// AISessionSaveVideo 会话视频落盘（与图片同构，落 <id>/videos/）。视频单文件大，
// dataURL 上限放宽到 24 MB，与传输层 aiMaxVideoBase64 对齐；name 由前端 safeVideoName 生成（<id>.mp4）。
// workspace 与锁内路径解析的语义同 AISessionSaveImage。
func (s *Service) AISessionSaveVideo(id, name, dataURL, workspace string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	if !validSessionImageName(name) {
		return "", fmt.Errorf("非法视频名：%q", name)
	}
	if len(dataURL) > 24<<20 {
		return "", fmt.Errorf("视频数据过大（>24 MB）")
	}
	rel := ""
	err = store.withSessionLock(id, workspace, true, func(dir string) error {
		path := filepath.Join(dir, VideosDir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		if err := (&fsops.FS{}).SaveDataURL(path, dataURL); err != nil {
			return err
		}
		rel = VideosDir + "/" + name
		return nil
	})
	if err != nil {
		return "", err
	}
	return rel, nil
}

// AISessionReadVideo 读取会话视频为 data URL；name 只允许单个文件名，拒绝路径穿越。
func (s *Service) AISessionReadVideo(id, name string) (string, error) {
	store, err := s.store()
	if err != nil {
		return "", err
	}
	path, err := store.VideoPath(id, name)
	if err != nil {
		return "", err
	}
	return (&fileio.Files{}).ReadVideoAsDataURL(path)
}

func (s *Service) AISessionDelete(id string) error {
	store, err := s.store()
	if err != nil {
		return err
	}
	s.reviewLife.Lock()
	defer s.reviewLife.Unlock()
	if err := store.Remove(id); err != nil {
		return err
	}
	if s.deps.Hooks.Removed != nil {
		s.deps.Hooks.Removed(id)
	}
	return s.dropDeletedReview(id)
}

func (s *Service) AISessionDeleteAll() error {
	store, err := s.store()
	if err != nil {
		return err
	}
	s.reviewLife.Lock()
	defer s.reviewLife.Unlock()
	if err := store.RemoveAll(); err != nil {
		return err
	}
	if s.deps.Hooks.Cleared != nil {
		s.deps.Hooks.Cleared()
	}
	return s.dropDeletedReview("")
}

// AISessionPlanClearedAt 读该会话的计划「已清除」墓碑时间戳（毫秒；0 = 没有标记）。
// openPlan 的补写守卫用：标记不早于 activePlan.ts 时不再补写、也不预览（附录 B3 方案 1）。
// 会话目录已不在时同样返回 0——会话没了就没有会补写它的窗口。
func (s *Service) AISessionPlanClearedAt(id string) (int64, error) {
	store, err := s.store()
	if err != nil {
		return 0, err
	}
	return store.PlanClearedAt(strings.TrimSpace(id))
}

// AISessionMarkPlanCleared 批量给会话写计划「已清除」墓碑，返回写入的毫秒时间戳。
// 计划文件被清除后由前端调用：墓碑决定别的窗口还能不能把文件补写回来。
// 单个会话写失败只跳过（目录已删 / 磁盘错误），不因此让整批清理失败。
func (s *Service) AISessionMarkPlanCleared(ids []string) (int64, error) {
	store, err := s.store()
	if err != nil {
		return 0, err
	}
	return store.markPlansClearedChecked(ids, nowMillis())
}
