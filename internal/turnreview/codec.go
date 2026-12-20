package turnreview

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
)

// Only opaque identifiers, counts, states and timestamps go in this index.
// Fixed-size records avoid repeatedly sorting thousands of JSON property names
// or re-emitting the same 64-character workspace key for each old receipt.
var statuses = []string{"", "ready", "partial", "uncertain", "metadata", "superseded", "expired", "quota", "cleared"}
var magic = []byte{'T', 'R', 'I', 1}

type writer struct {
	b   []byte
	bad bool
}

func (w *writer) u8(v byte)    { w.b = append(w.b, v) }
func (w *writer) u16(v uint16) { w.b = binary.LittleEndian.AppendUint16(w.b, v) }
func (w *writer) u32(v uint32) { w.b = binary.LittleEndian.AppendUint32(w.b, v) }
func (w *writer) u64(v uint64) { w.b = binary.LittleEndian.AppendUint64(w.b, v) }
func (w *writer) hash(h string) {
	if len(h) != 64 {
		w.bad = true
		return
	}
	n := len(w.b)
	w.b = append(w.b, make([]byte, 32)...)
	if _, e := hex.Decode(w.b[n:], []byte(h)); e != nil {
		w.bad = true
	}
}
func flag(b bool, v byte) byte {
	if b {
		return v
	}
	return 0
}
func statusByte(s string) byte {
	for k := 1; k < len(statuses); k++ {
		if statuses[k] == s {
			return byte(k)
		}
	}
	return 0
}

func encodeIndex(i *index) ([]byte, error) {
	if i.Version != 1 || len(i.Owners) > maxSessions || len(i.Entries) > maxEntries || len(i.Deleted) > maxSessions {
		return nil, ErrFull
	}
	w := writer{b: make([]byte, 0, 32+len(i.Owners)*90+len(i.Entries)*64+len(i.Deleted)*32)}
	w.b = append(w.b, magic...)
	w.u64(i.ClearEpoch)
	if i.Pending != "" {
		w.u8(1)
		w.hash(i.Pending)
	} else {
		w.u8(0)
	}
	w.u16(uint16(len(i.Deleted)))
	for k := range i.Deleted {
		w.hash(k)
	}
	owners := make(map[string]uint16, len(i.Owners))
	w.u16(uint16(len(i.Owners)))
	for k, o := range i.Owners {
		owners[k] = uint16(len(owners))
		w.hash(k)
		w.hash(o.SessionTag)
		w.u64(uint64(o.High))
		w.u64(o.ClearEpoch)
		w.u8(flag(o.Deleted, 1) | flag(o.Explicit, 2) | flag(o.Policy.History, 4))
		w.u16(uint16(min(500, max(0, o.Policy.MaxTurns))))
		w.u16(uint16(min(365, max(0, o.Policy.Days))))
	}
	w.u16(uint16(len(i.Entries)))
	for k, e := range i.Entries {
		idx, ok := owners[e.Owner]
		if !ok || e.Generation <= 0 || e.At <= 0 || e.Size < 0 || e.Size > maxTurn {
			return nil, ErrCorrupt
		}
		status := statusByte(e.Status)
		if status == 0 || live(e) && (e.Size == 0 || e.Digest == "") {
			return nil, ErrCorrupt
		}
		w.hash(k)
		w.u16(idx)
		w.u64(uint64(e.Generation))
		w.u64(uint64(e.At))
		w.u32(uint32(e.Size))
		w.u8(status)
		w.u8(flag(e.Pinned, 1) | flag(e.Digest != "", 2) | flag(e.Issuer != "", 4))
		if e.Digest != "" {
			w.hash(e.Digest)
		}
		if e.Issuer != "" {
			w.hash(e.Issuer)
		}
	}
	if w.bad {
		return nil, ErrCorrupt
	}
	if len(w.b) > maxIndex-sha256.Size {
		return nil, ErrFull
	}
	sum := sha256.Sum256(w.b)
	return append(w.b, sum[:]...), nil
}

type reader struct {
	b   []byte
	bad bool
}

func (r *reader) take(n int) []byte {
	if r.bad || n > len(r.b) {
		r.bad = true
		return nil
	}
	s := r.b[:n]
	r.b = r.b[n:]
	return s
}
func (r *reader) u8() byte {
	if b := r.take(1); b != nil {
		return b[0]
	}
	return 0
}
func (r *reader) u16() uint16 {
	if b := r.take(2); b != nil {
		return binary.LittleEndian.Uint16(b)
	}
	return 0
}
func (r *reader) u32() uint32 {
	if b := r.take(4); b != nil {
		return binary.LittleEndian.Uint32(b)
	}
	return 0
}
func (r *reader) u64() uint64 {
	if b := r.take(8); b != nil {
		return binary.LittleEndian.Uint64(b)
	}
	return 0
}
func (r *reader) hash() string {
	if b := r.take(32); b != nil {
		return hex.EncodeToString(b)
	}
	return ""
}
func decodeIndex(b []byte) (*index, error) {
	if len(b) > maxIndex || len(b) < len(magic)+sha256.Size {
		return nil, ErrCorrupt
	}
	raw := b[:len(b)-sha256.Size]
	sum := sha256.Sum256(raw)
	if !bytes.Equal(sum[:], b[len(raw):]) {
		return nil, ErrCorrupt
	}
	r := reader{b: raw}
	if !bytes.Equal(r.take(len(magic)), magic) {
		return nil, ErrCorrupt
	}
	i := &index{Version: 1, ClearEpoch: r.u64()}
	switch r.u8() {
	case 1:
		i.Pending = r.hash()
	case 0:
	default:
		return nil, ErrCorrupt
	}
	n := int(r.u16())
	if n > maxSessions || n*32 > len(r.b) {
		return nil, ErrCorrupt
	}
	i.Deleted = make(map[string]bool, n)
	for range n {
		k := r.hash()
		if i.Deleted[k] {
			return nil, ErrCorrupt
		}
		i.Deleted[k] = true
	}
	n = int(r.u16())
	if n > maxSessions || n*85 > len(r.b) {
		return nil, ErrCorrupt
	}
	i.Owners = make(map[string]owner, n)
	owners := make([]string, n)
	for idx := range n {
		k := r.hash()
		o := owner{SessionTag: r.hash(), High: int64(r.u64()), ClearEpoch: r.u64()}
		f := r.u8()
		o.Deleted = f&1 != 0
		o.Explicit = f&2 != 0
		o.Policy = Policy{History: f&4 != 0, MaxTurns: int(r.u16()), Days: int(r.u16())}
		if f&^byte(7) != 0 || o.High < 0 || o.Policy.MaxTurns > 500 || o.Policy.Days > 365 {
			return nil, ErrCorrupt
		}
		if _, dup := i.Owners[k]; dup {
			return nil, ErrCorrupt
		}
		owners[idx] = k
		i.Owners[k] = o
	}
	n = int(r.u16())
	if n > maxEntries || n*56 > len(r.b) {
		return nil, ErrCorrupt
	}
	i.Entries = make(map[string]entry, n)
	for range n {
		k := r.hash()
		idx := int(r.u16())
		if idx >= len(owners) {
			return nil, ErrCorrupt
		}
		e := entry{Owner: owners[idx], Generation: int64(r.u64()), At: int64(r.u64()), Size: int64(r.u32())}
		code := int(r.u8())
		if code < 1 || code >= len(statuses) {
			return nil, ErrCorrupt
		}
		e.Status = statuses[code]
		f := r.u8()
		e.Pinned = f&1 != 0
		if f&2 != 0 {
			e.Digest = r.hash()
		}
		if f&4 != 0 {
			e.Issuer = r.hash()
		}
		if f&^byte(7) != 0 || e.Generation <= 0 || e.At <= 0 || e.Size > maxTurn || live(e) && (e.Size == 0 || e.Digest == "") || e.Issuer != "" && e.Status != "uncertain" {
			return nil, ErrCorrupt
		}
		if _, dup := i.Entries[k]; dup {
			return nil, ErrCorrupt
		}
		i.Entries[k] = e
	}
	if r.bad || len(r.b) != 0 {
		return nil, ErrCorrupt
	}
	return i, nil
}
