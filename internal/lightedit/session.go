package lightedit

import (
	"datalens/internal/atomfile"
	"datalens/internal/fileio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// Session contains no editor buffer. The window host serializes its transitions.
type Session struct {
	Encoding, EOL        string
	Dir, Owner, Path     string
	Generation, Revision int
	Version              string
	ReadOnly, Dirty      bool
	pending              *candidate
	sequence             int
}

type candidate struct {
	encoding, eol string
	path, version string
	readOnly      bool
	id            int
}

type Reply struct {
	Action     string           `json:"action,omitempty"`
	Line       int              `json:"line,omitempty"`
	Column     int              `json:"column,omitempty"`
	File       *fileio.FileData `json:"file,omitempty"`
	Generation int              `json:"generation"`
	Ticket     int              `json:"ticket,omitempty"`
	ReadOnly   string           `json:"readOnly,omitempty"`
	Image      string           `json:"image,omitempty"`
	Draft      *string          `json:"draft,omitempty"`
	Changed    bool             `json:"changed,omitempty"`
	Notice     string           `json:"notice,omitempty"`
}

var ErrStale = errors.New("轻量编辑窗口已切换，请重试")

// Prepare reads the candidate without giving up the active buffer or its draft.
// The one-use ticket is never a path supplied by a web page.
func (s *Session) Prepare(path string, reload bool) (*Reply, error) {
	s.pending = nil
	f, version, err := Open(path)
	if err != nil {
		return nil, err
	}
	reply := &Reply{File: f, ReadOnly: ReadOnlyReason(f), Generation: s.Generation}
	if f.Image || f.Binary || f.Large || f.Audio || f.Video || f.Pdf || f.Model || f.Document != "" {
		f.Content = ""
		if reply.ReadOnly == "" {
			reply.ReadOnly = "此格式请在完整界面打开"
		}
		if f.Image {
			image, e := (&fileio.Files{}).ReadImageAsDataURL(path)
			if e == nil {
				reply.Image = image
			} else {
				reply.ReadOnly = e.Error()
			}
		}
	}
	if !reload {
		content, baseline, ok, e := ReadDraft(s.Dir, s.Owner, path)
		if e != nil {
			return nil, fmt.Errorf("无法核实已有草稿，未改动文件：%w", e)
		}
		if ok {
			reply.Draft = &content
			reply.Changed = baseline != version
		}
	}
	s.sequence++
	s.pending = &candidate{encoding: f.Enc, eol: f.Eol, path: path, version: version, readOnly: reply.ReadOnly != "", id: s.sequence}
	reply.Ticket = s.sequence
	return reply, nil
}

func (s *Session) Target(ticket int) (string, error) {
	if s.pending == nil || s.pending.id != ticket {
		return "", ErrStale
	}
	return s.pending.path, nil
}

// Commit is entered only after the UI has staged the new editor, and decided
// whether to save/discard the old buffer. In particular a failed Prepare cannot
// silently remove recovery information for the current document.
func (s *Session) Commit(ticket int, discard bool) (*Reply, error) {
	if _, err := s.Target(ticket); err != nil {
		return nil, err
	}
	p := s.pending
	if s.Dirty && !discard {
		return nil, errors.New("未保存，请先确认")
	}
	if discard && s.Generation > 0 {
		if err := RemoveDraft(s.Dir, s.Owner, s.Path); err != nil {
			return nil, err
		}
	}
	s.pending = nil
	s.Generation++
	s.Path = p.path
	s.Encoding, s.EOL = p.encoding, p.eol
	s.ReadOnly = p.readOnly
	s.Version = p.version
	s.Dirty = false
	s.Revision = 0
	return &Reply{Generation: s.Generation}, nil
}

func (s *Session) Apply(command string, rev int, text string) (*Reply, error) {
	if s.Generation == 0 || s.Version == "" || rev < s.Revision {
		return nil, ErrStale
	}
	r := &Reply{Generation: s.Generation}
	switch command {
	case "check":
		changed, err := Changed(s.Path, s.Version)
		if err != nil {
			return nil, err
		}
		r.Changed = changed
	case "clear":
		if err := RemoveDraft(s.Dir, s.Owner, s.Path); err != nil {
			return nil, err
		}
		s.Dirty = false
	case "recover":
		content, v, ok, err := ReadDraft(s.Dir, s.Owner, s.Path)
		if err != nil {
			return nil, err
		}
		if !ok || text != content {
			return nil, ErrStale
		}
		r.Changed = s.Version != v
		s.Version = v
		s.Dirty = true
	case "edit", "draft", "save":
		if s.ReadOnly {
			return nil, errors.New("当前文件只读，不能保存")
		}
		switch command {
		case "edit":
			s.Dirty = true
		case "draft":
			if !s.Dirty && s.Revision == rev {
				return nil, ErrStale
			}
			if err := WriteDraft(s.Dir, s.Owner, s.Path, s.Version, text); err != nil {
				return nil, err
			}
			s.Dirty = true
		case "save":
			v, err := Save(s.Path, text, s.Version)
			if errors.Is(err, ErrConflict) {
				r.Changed = true
				return r, nil
			}
			if err != nil {
				return nil, err
			}
			s.Version = v
			s.Dirty = false
			if e := RemoveDraft(s.Dir, s.Owner, s.Path); e != nil {
				r.Notice = "已保存，但未能清理草稿：" + e.Error()
			}
		}
	default:
		return nil, errors.New("未知轻量编辑操作")
	}
	s.Revision = rev
	return r, nil
}

// SaveCopy is intentionally create-only even after a native save dialog.
func SaveCopy(name, text string) error {
	if !filepath.IsAbs(name) || len(text) > 32<<20 {
		return errors.New("副本路径或大小无效")
	}
	if _, err := Key(name); err != nil {
		return err
	}
	info, err := os.Stat(filepath.Dir(name))
	if err != nil || !info.IsDir() {
		return errors.New("副本目标目录不存在")
	}
	if err := atomfile.CreateFileAtomic(name, []byte(text)); err != nil {
		return fmt.Errorf("请选择新的文件名，未覆盖现有文件：%w", err)
	}
	return nil
}
