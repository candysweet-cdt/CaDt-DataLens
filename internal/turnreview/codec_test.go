package turnreview

import (
	"bytes"
	"crypto/sha256"
	"reflect"
	"testing"
)

func testIndex() *index {
	o, k, d := key("o"), key("k"), key("d")
	return &index{Version: 1, ClearEpoch: 7, Deleted: map[string]bool{key("dead"): true}, Owners: map[string]owner{o: {SessionTag: key("sid"), Explicit: true, Policy: Policy{History: true, MaxTurns: 33, Days: 17}, High: 9, ClearEpoch: 3}}, Entries: map[string]entry{
		k:                {Owner: o, Generation: 7, At: 87, Size: 33, Digest: d, Status: "ready", Pinned: true},
		key("old"):       {Owner: o, Generation: 4, At: 54, Size: 22, Digest: d, Status: "expired"},
		key("in-flight"): {Owner: o, Generation: 10, At: 93, Issuer: key("instance"), Status: "uncertain"},
	}, Pending: key("in-flight")}
}
func TestIndexIsBoundedAndDetectsCorruption(t *testing.T) {
	i := testIndex()
	b, e := encodeIndex(i)
	if e != nil {
		t.Fatal(e)
	}
	got, e := decodeIndex(b)
	if e != nil || !reflect.DeepEqual(got, i) {
		t.Fatalf("roundtrip %v %#v", e, got)
	}
	for n := 0; n < len(b); n++ {
		if _, e := decodeIndex(b[:n]); e == nil {
			t.Fatal("truncated index accepted")
		}
	}
	c := bytes.Clone(b)
	c[5] ^= 1
	if _, e := decodeIndex(c); e == nil {
		t.Fatal("corruption accepted")
	}
	// Well-checksummed input with an impossible collection count still fails
	// before it can allocate unbounded memory.
	malformed := []byte{'T', 'R', 'I', 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff}
	sum := sha256.Sum256(malformed)
	if _, e := decodeIndex(append(malformed, sum[:]...)); e == nil {
		t.Fatal("invalid length accepted")
	}
}
func FuzzIndexDecoder(f *testing.F) {
	seed, _ := encodeIndex(testIndex())
	f.Add(seed[:len(seed)-sha256.Size])
	f.Add([]byte{})
	f.Fuzz(func(t *testing.T, raw []byte) {
		if len(raw) > maxIndex-32 {
			return
		}
		sum := sha256.Sum256(raw)
		sample := append(bytes.Clone(raw), sum[:]...)
		if i, e := decodeIndex(sample); e == nil {
			if _, e := encodeIndex(i); e != nil {
				t.Fatal("decoded invalid structure", e)
			}
		}
	})
}
