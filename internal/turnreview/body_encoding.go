package turnreview

import (
	"bytes"
	"encoding/base64"

	"datalens/internal/dpapi"
)

// Windows bodies are bound to this user's OS credential service. Failure
// never downgrades to a plain file. Hashes in the manifest cover stored bytes.
// A private POSIX directory is the protection on other platforms; do not
// describe that as encryption, or promise protection from same-user software.
func encodeBody(plain []byte) ([]byte, error) {
	if !dpapi.Supported() {
		return append([]byte("TRP1"), plain...), nil
	}
	encrypted, e := dpapi.Protect(string(plain), "DataLens local turn review")
	if e != nil {
		return nil, e
	}
	data, e := base64.StdEncoding.DecodeString(encrypted)
	if e != nil || len(data) == 0 {
		return nil, ErrCorrupt
	}
	return append([]byte("TRW1"), data...), nil
}
func decodeBody(stored []byte) ([]byte, error) {
	if len(stored) < 5 {
		return nil, ErrCorrupt
	}
	if dpapi.Supported() {
		if !bytes.Equal(stored[:4], []byte("TRW1")) {
			return nil, ErrCorrupt
		}
		plain, e := dpapi.Unprotect(base64.StdEncoding.EncodeToString(stored[4:]))
		if e != nil || len(plain) > maxTurn {
			return nil, ErrCorrupt
		}
		return []byte(plain), nil
	}
	if !bytes.Equal(stored[:4], []byte("TRP1")) {
		return nil, ErrCorrupt
	}
	return stored[4:], nil
}
