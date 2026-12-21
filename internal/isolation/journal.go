package isolation

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"datalens/internal/atomfile"
)

func isRecoveryName(name string) bool {
	suffix, ok := strings.CutPrefix(strings.ToLower(name), "cadt-recovery-")
	return ok && IsSnapshot("snap-"+suffix)
}

func samePinned(r *os.Root, name string, pin *os.File) bool {
	if pin == nil {
		return false
	}
	got, err := pin.Stat()
	if err != nil || unsafeEntry(got) || !got.Mode().IsRegular() {
		return false
	}
	fi, err := r.Lstat(name)
	return err == nil && !unsafeEntry(fi) && os.SameFile(got, fi)
}

// Pending, on independent private storage, records both before and after
// bytes and the exact draft checkpoint. Recovery never overwrites a third
// version, and never replays an edit that reached the target before a crash.
func (t *tree) recoverPending() error {
	p := t.state.Pending
	if p == nil {
		return nil
	}
	if !validRel(p.Path) || !validRel(p.Temporary) || path.Dir(p.Temporary) != path.Dir(p.Path) || p.Temporary == p.Path || !isRecoveryName(path.Base(p.Temporary)) {
		return errors.New("回灌恢复记录无效")
	}
	// An interrupted process has lost any existing deny-write handle.
	// Acquire a new pin before inspecting or retiring the recovery entry.
	pin, e := pinOriginal(t.main, p.Temporary)
	if e == nil {
		defer pin.Close()
	} else if !errors.Is(e, fs.ErrNotExist) {
		return fmt.Errorf("未能保护恢复前像 %s：%w", p.Temporary, e)
	}
	_, head, e := readVersion(t.main, p.Path, true)
	if e != nil {
		return e
	}
	_, moved, e := readVersion(t.main, p.Temporary, true)
	if e != nil {
		return e
	}
	if moved.Hash != "" && (moved != p.Before || !samePinned(t.main, p.Temporary, pin)) {
		return fmt.Errorf("回灌期间发现并发改动，已保留版本：%s", p.Temporary)
	}
	// A confirmed installation followed by an external delete must not
	// be mistaken for a crash between parking and publishing the file.
	if p.Published && head != p.After {
		return fmt.Errorf("已发布的文件随后被外部修改或删除，保留外部状态和回灌记录：%s", p.Path)
	}
	outcome := "not-applied"
	switch {
	case head.Hash == p.After.Hash:
		outcome = "applied"
		t.state.Applied[p.Path] = p.Draft
	case head.Hash == p.Before.Hash:
		// Failed before publication. Never replay it without fresh approval.
	case head.Hash == "" && moved.Hash != "" && p.After.Hash != "":
		e = t.io.at("restore")
		if e == nil {
			e = t.main.Link(p.Temporary, p.Path)
		}
		if e != nil {
			return fmt.Errorf("保留前像 %s，恢复失败：%w", p.Temporary, e)
		}
	default:
		return fmt.Errorf("主目录与回灌日志不一致，保留主目录和副本：%s", p.Path)
	}
	// A crash just after exclusive publication can leave both names for
	// one inode. Only unlink our same-directory stage when it is still
	// the same file as the published result, never a replacement object.
	if outcome == "applied" && p.After.Hash != "" {
		suffix := strings.TrimPrefix(path.Base(p.Temporary), "cadt-recovery-")
		stage := path.Join(path.Dir(p.Path), ".datalens-tmp-"+suffix)
		fi, statErr := t.main.Lstat(stage)
		if statErr == nil {
			dst, err := t.main.Lstat(p.Path)
			if err != nil || unsafeEntry(fi) || unsafeEntry(dst) || !os.SameFile(fi, dst) {
				return errors.New("发布暂存文件已被替换，未自动清理")
			}
			if err = t.main.Remove(stage); err != nil {
				return err
			}
		} else if !errors.Is(statErr, fs.ErrNotExist) {
			return statErr
		}
	}
	if e = t.io.at("receipt"); e != nil {
		return e
	}
	// Editors may have replaced the *name* even while the old inode was
	// shielded against writes. Do not claim a stale success or discard it.
	expect := p.Before
	if outcome == "applied" {
		expect = p.After
	}
	_, latest, e := readVersion(t.main, p.Path, true)
	if e != nil {
		return e
	}
	if latest != expect {
		return fmt.Errorf("回灌确认前外部版本已变化，保留文件和前像：%s", p.Path)
	}
	if e = t.receipt(p, outcome, ""); e != nil {
		return e
	}
	if moved.Hash != "" {
		if !samePinned(t.main, p.Temporary, pin) {
			return fmt.Errorf("恢复前像被另一个进程替换，未清理：%s", p.Temporary)
		}
		if e = t.main.Remove(p.Temporary); e != nil {
			return e
		}
	}
	next := t.state
	next.Pending = nil
	if e = t.io.at("checkpoint"); e != nil {
		return e
	}
	if e = save(t.data, &next); e != nil {
		return e
	}
	t.state = next
	return nil
}

// Each operation has a private, idempotent receipt. A crash may leave the
// intent without a receipt; reconciliation is based on bytes, never timestamps.
func (t *tree) receipt(p *intent, outcome, message string) error {
	record := struct {
		Snapshot, Owner, Outcome, Message string
		At                                time.Time
		Operation                         *intent
	}{t.state.ID, t.state.Owner, outcome, message, time.Now().UTC(), p}
	raw, e := json.Marshal(record)
	if e != nil {
		return e
	}
	dir, e := openSub(t.data, "receipts", true)
	if e != nil {
		return e
	}
	defer dir.Close()
	name := digest([]byte(p.PlanID+"\x00"+p.Path+"\x00"+outcome)) + ".json"
	if info, e := dir.Lstat(name); e == nil && (!info.Mode().IsRegular() || unsafeEntry(info)) {
		return errors.New("回执路径异常")
	} else if e != nil && !os.IsNotExist(e) {
		return e
	}
	return atomfile.WriteFileAtomicMode(filepath.Join(dir.Name(), name), raw, 0600)
}

// Before any name was moved we can cancel an outdated intent. Never
// proceed to the next path if clearing the journal itself fails.
func (t *tree) cancelUnmoved(reason string) error {
	if e := t.receipt(t.state.Pending, "not-applied", reason); e != nil {
		return e
	}
	next := t.state
	next.Pending = nil
	if e := save(t.data, &next); e != nil {
		return e
	}
	t.state = next
	return errors.New(reason)
}

func (t *tree) commit(c candidate, planID string) (err error) {
	defer func() {
		if err != nil && t.state.Pending != nil {
			if logErr := t.receipt(t.state.Pending, "interrupted", err.Error()); logErr != nil {
				err = errors.Join(err, logErr)
			}
		}
	}()
	r := t.main
	rel := c.file.Path
	rules, policyErr := projectRules(t.container)
	if policyErr != nil {
		return policyErr
	}
	if rules.blocked(t.state.Root, rel, c.file.Kind) {
		return errors.New("项目权限已变，未写入")
	}
	if e := guard(r, rel, true); e != nil {
		return e
	}
	if e := t.io.store(t.data, c.current, c.before); e != nil {
		return e
	}
	if e := t.io.store(t.data, c.edited, c.draft); e != nil {
		return e
	}
	if e := t.io.store(t.data, c.merged, c.after); e != nil {
		return e
	}
	id := nonce()
	temp := path.Join(path.Dir(rel), ".datalens-tmp-"+id)
	recovery := path.Join(path.Dir(rel), "cadt-recovery-"+id)
	if _, e := r.Lstat(recovery); !errors.Is(e, fs.ErrNotExist) {
		return errors.New("不能保留回灌前像")
	}
	if c.after.Hash != "" {
		if e := t.io.exclusive(r, temp, c.merged, c.after.Mode); e != nil {
			return e
		}
		staged, e := r.Lstat(temp)
		if e != nil {
			return e
		}
		defer func() {
			if fi, e := r.Lstat(temp); e == nil && os.SameFile(staged, fi) {
				_ = r.Remove(temp)
			}
		}()
	}
	if e := t.io.at("preflight"); e != nil {
		return e
	}
	var pin *os.File
	if c.before.Hash != "" {
		var err error
		pin, err = pinOriginal(r, rel)
		if err != nil {
			return err
		}
		defer pin.Close()
	}
	if e := t.io.at("intent"); e != nil {
		return e
	}
	t.state.Pending = &intent{Path: rel, PlanID: planID, Before: c.before, After: c.after, Draft: c.draft, Temporary: recovery}
	if e := save(t.data, &t.state); e != nil {
		return e
	}
	_, now, e := read(r, rel)
	if e != nil {
		return e
	}
	if now != c.before {
		return t.cancelUnmoved("写入前主目录发生变化，未覆盖")
	}
	if c.before.Hash != "" {
		if e = t.io.at("rename"); e != nil {
			return e
		}
		if !samePinned(r, rel, pin) {
			return t.cancelUnmoved("原件在写入前被替换，未覆盖：" + rel)
		}
		if e = r.Rename(rel, recovery); e != nil {
			return fmt.Errorf("无法保护原文件：%w", e)
		}
		_, actual, err := read(r, recovery)
		if err != nil || actual != c.before || !samePinned(r, recovery, pin) {
			// Do not discard external writes even in a read/rename race.
			if err == nil {
				_ = r.Link(recovery, rel)
			}
			return fmt.Errorf("检测到并发更改，原件保留在 %s", recovery)
		}
	}
	if c.after.Hash != "" {
		// New bytes are staged in the same directory. Link installs *only*
		// when the target is absent. No writable alias exists in another tree.
		e = t.io.at("publish")
		if e == nil {
			e = r.Link(temp, rel)
		}
		if e != nil {
			if err := t.recoverPending(); err != nil {
				return fmt.Errorf("安装失败：%v；%w", e, err)
			}
			return fmt.Errorf("未覆盖目标：%w", e)
		}
	}
	t.state.Pending.Published = true
	if e = t.io.at("publish-record"); e != nil {
		return e
	}
	if e = save(t.data, &t.state); e != nil {
		return e
	}
	if e = t.io.at("installed"); e != nil {
		return e
	}
	if e = t.recoverPending(); e != nil {
		return e
	}
	if t.state.Applied[rel] != c.draft {
		return fmt.Errorf("文件状态变化，回灌未确认：%s", rel)
	}
	return nil
}
