package bridgembox

import (
	"errors"
	"fmt"
)

// MailboxSettings 仅访问单个开关。实现方负责与同一配置文件的其他写入者串行读改写。
type MailboxSettings interface {
	BridgeEnabled() (bool, error)
	BridgeSetEnabled(bool) error
}

// RestoreOwner 仅按持久开关恢复新窗口，不改配置；不因另一窗口持有监听而推断开关。
func (s *Service) RestoreOwner(owner string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if owner == "" {
		return nil
	}
	if s.cfg.Settings == nil {
		return errors.New("信箱配置未初始化")
	}
	enabled, err := s.cfg.Settings.BridgeEnabled()
	if err != nil || !enabled {
		return err
	}
	return s.changeLocked(true, owner, false)
}

// Toggle 串行协调配置、窗口监听和轮询状态；关闭只释放当前调用窗口。
func (s *Service) Toggle(owner string, enabled bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cfg.Settings == nil {
		return errors.New("信箱配置未初始化")
	}
	previous, err := s.cfg.Settings.BridgeEnabled()
	if err != nil {
		return err
	}
	return s.changeLocked(enabled, owner, previous != enabled)
}

// SetEnabled 只切换运行态，不落盘。
func (s *Service) SetEnabled(enabled bool, owner string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.changeLocked(enabled, owner, false)
}

func (s *Service) prepareWatch(owner string) error {
	if err := s.ensureDirs(); err != nil {
		return err
	}
	if s.cfg.Watcher == nil {
		return nil
	}
	if err := s.cfg.Watcher.Watch(owner, Kind, inboxDirName, s.inboxDir()); err != nil {
		s.cfg.Watcher.Unwatch(owner, Kind, inboxDirName)
		return fmt.Errorf("注册信箱监听: %w", err)
	}
	return nil
}

func (s *Service) changeLocked(enabled bool, owner string, save bool) error {
	// 关闭钩子走 ReleaseOwner，不依赖还存在窗口。迟到的用户调用不能重启监听或改偏好。
	if s.closed || (owner != "" && s.cfg.OwnerAlive != nil && !s.cfg.OwnerAlive(owner)) {
		return ErrDisabled
	}
	_, held := s.owners[owner]
	newWatch := enabled && !held
	// 先准备监听，注册失败不碰配置，保存失败只撤回本次新增的监听。
	// 运行态开关与轮询须等两步都成功后才能发布。
	if newWatch {
		if err := s.prepareWatch(owner); err != nil {
			return err
		}
	}
	if save {
		if err := s.cfg.Settings.BridgeSetEnabled(enabled); err != nil {
			if newWatch && s.cfg.Watcher != nil {
				s.cfg.Watcher.Unwatch(owner, Kind, inboxDirName)
			}
			return err
		}
	}
	if enabled {
		s.owners[owner] = struct{}{}
		s.enabled.Store(true)
		s.startSweepLocked()
	} else {
		s.releaseLocked(owner)
	}
	return nil
}

// ReleaseOwner 关闭窗口不改变下次冷启动的偏好。
func (s *Service) ReleaseOwner(owner string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.releaseLocked(owner)
}

func (s *Service) releaseLocked(owner string) {
	if _, held := s.owners[owner]; !held {
		return
	}
	delete(s.owners, owner)
	if len(s.owners) == 0 {
		s.enabled.Store(false)
		s.stopSweepLocked()
	}
	if s.cfg.Watcher != nil {
		s.cfg.Watcher.Unwatch(owner, Kind, inboxDirName)
	}
}

// Close 进程退出时的兜底。窗口关闭钩子可能未全部触发或晚于此调用。
func (s *Service) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	for owner := range s.owners {
		s.releaseLocked(owner)
	}
}
