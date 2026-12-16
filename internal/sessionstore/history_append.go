package sessionstore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"path/filepath"
	"strings"
)

// A bounded fingerprint is not proof of an append. This receipt is written
// only by the same lock/commit path that owns session JSONL mutations. If
// any external writer changes the file, receipt.To stops matching (including
// same-size writes that restore mtime on filesystems with a change time).
const historyAppendFile = historyFile + ".append"
const historyMaxTail = 8 << 20
const historyProofLimit = 4096

type historyAppendProof struct {
	Version    int    `json:"v"`
	Base       string `json:"base"`     // main fingerprint when the index was published
	To         string `json:"to"`       // main fingerprint after the last controlled append
	Start      int64  `json:"start"`    // EOF when publishing index (definitely committed)
	End        int64  `json:"end"`      // EOF after appends (definitely committed)
	Instance   string `json:"instance"` // stable across appends, not across replacement
	Checkpoint string `json:"checkpoint"`
}

func openHistoryProof(dir string) *historyAppendProof {
	f, err := openHistoryFile(filepath.Join(dir, historyAppendFile))
	if err != nil {
		return nil
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, historyProofLimit+1))
	if err != nil || len(raw) > historyProofLimit {
		return nil
	}
	var proof historyAppendProof
	payload := historyVerified(raw)
	if len(payload) == 0 || json.Unmarshal(payload, &proof) != nil || proof.Version != historyVersion ||
		len(proof.Base) != 64 || len(proof.To) != 64 || proof.Start <= 0 || proof.End < proof.Start ||
		proof.End-proof.Start > historyMaxTail || len(proof.Checkpoint) != 64 || proof.Instance == "" {
		return nil
	}
	return &proof
}

func putHistoryProof(dir string, p *historyAppendProof) {
	payload, err := json.Marshal(p)
	if err == nil {
		_ = writeHistoryFile(filepath.Join(dir, historyAppendFile), historySigned(payload))
	}
}

func historyCheckpoint(source historySource, end int64) string {
	if source.file == nil || end <= 0 || end > source.info.Size() {
		return ""
	}
	// Hash the head and the old EOF window. This corroborates the receipt and
	// catches an invalid offset; it is not used alone to authorize reuse.
	var last [1]byte
	if _, err := source.file.ReadAt(last[:], end-1); err != nil || last[0] != '\n' {
		return ""
	}
	h := sha256.New()
	window := min(int64(4096), end)
	if _, err := io.CopyN(h, io.NewSectionReader(source.file, 0, window), window); err != nil {
		return ""
	}
	if _, err := io.CopyN(h, io.NewSectionReader(source.file, end-window, window), window); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func trustworthyHistorySource(source historySource) bool {
	return source.file != nil && source.instance != "" && source.change != ""
}

func bindHistoryProof(dir string, source historySource) {
	if !trustworthyHistorySource(source) {
		return
	}
	size := source.info.Size()
	checkpoint := historyCheckpoint(source, size)
	if checkpoint == "" {
		return
	}
	putHistoryProof(dir, &historyAppendProof{Version: historyVersion, Base: source.fingerprint, To: source.fingerprint,
		Start: size, End: size, Instance: source.instance, Checkpoint: checkpoint})
}

type historyAppendEvent struct {
	Version  json.RawMessage `json:"v"`
	Type     string          `json:"t"`
	Archived json.RawMessage `json:"a"`
	Message  struct {
		DedupeKey json.RawMessage `json:"dedupeKey"`
	} `json:"m"`
}

func safeHistoryAppendLine(line string) bool {
	if strings.TrimSpace(line) == "" {
		return true
	}
	var event historyAppendEvent
	if json.Unmarshal([]byte(line), &event) != nil || jsNumberGT(event.Version, AI_SESSION_SCHEMA_V) {
		return false
	}
	switch event.Type {
	case "meta", "turn", "approval", "tool", "agent":
		return true
	case "msg":
		// Adding or replacing a dedupe key can remove or reorder an older live
		// row. Archive marks also move rows before live. Neither may use this path.
		if jsTruthy(event.Archived) || len(event.Message.DedupeKey) != 0 &&
			string(event.Message.DedupeKey) != `""` && string(event.Message.DedupeKey) != "null" {
			return false
		}
		return true
	default:
		return false
	}
}

func prepareHistoryAppend(dir, logPath, payload string, before int64) *historyAppendProof {
	proof := openHistoryProof(dir)
	if proof == nil || proof.End != before || int64(len(payload))+proof.End-proof.Start > historyMaxTail {
		return nil
	}
	snapshot, err := openHistorySource(logPath)
	if err != nil {
		return nil
	}
	defer snapshot.close()
	if !trustworthyHistorySource(snapshot) || snapshot.fingerprint != proof.To || snapshot.instance != proof.Instance ||
		snapshot.info.Size() != before {
		return nil
	}
	for line := range strings.SplitSeq(payload, "\n") {
		if !safeHistoryAppendLine(line) {
			return nil
		}
	}
	return proof
}

func finishHistoryAppend(dir, logPath string, proof *historyAppendProof, written int) {
	if proof != nil {
		snapshot, err := openHistorySource(logPath)
		if err == nil && trustworthyHistorySource(snapshot) && snapshot.instance == proof.Instance &&
			snapshot.info.Size() == proof.End+int64(written) && snapshot.fingerprint != proof.To {
			proof.End = snapshot.info.Size()
			proof.To = snapshot.fingerprint
			putHistoryProof(dir, proof)
			snapshot.close()
			return
		}
		snapshot.close()
	}
	clearHistoryCache(dir)
}

func extendHistory(ctx context.Context, dir string, sources historySources) (*historyIndex, error) {
	proof := openHistoryProof(dir)
	if proof == nil || proof.Start >= proof.End {
		return nil, nil
	}
	main := sources.main
	if !trustworthyHistorySource(main) || proof.To != main.fingerprint ||
		proof.Instance != main.instance || proof.End != main.info.Size() ||
		historyCheckpoint(main, proof.Start) != proof.Checkpoint {
		return nil, nil
	}
	older := loadHistoryCache(filepath.Join(dir, historyFile), historyGeneration(proof.Base, sources.archive.fingerprint))
	if older == nil {
		return nil, nil
	}

	added := 0
	committed := proof.Start
	err := scanHistoryFrom(ctx, main, proof.Start, func(offset int64, line []byte) error {
		added++
		if older.Seen+added > historyMaxEvents {
			return errorHistoryLimit
		}
		committed = offset + int64(len(line))
		if len(bytes.TrimSpace(line)) == 0 {
			return nil
		}
		if !safeHistoryAppendLine(string(line)) {
			return errorHistoryChanged
		}
		var event historyEvent
		if err := json.Unmarshal(line, &event); err != nil {
			return err
		}
		if event.Type != "msg" {
			return nil
		}
		if !jsObjectLike(event.Message) {
			return errorHistoryChanged
		}
		row, ok := historyMessageRow(event.Mid, event.Message)
		if !ok {
			return errorHistoryChanged
		}
		row.Offset, row.Length, row.Segment = offset, len(line), 2
		older.Rows = append(older.Rows, row)
		return nil
	})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || committed != proof.End {
		return nil, nil
	}
	older.Generation = sources.generation()
	older.Seen += added
	return older, nil
}
