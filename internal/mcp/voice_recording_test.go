package mcp

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestRecordingTools(t *testing.T) {
	testTools := []mcpPublicToolDef{
		{PublicName: "mcp__z__asr", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}`)},
		{PublicName: "mcp__a__asr", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"}}}`)},
		{PublicName: "requires_model", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"}},"required":["path","model"]}`)},
		{PublicName: "text_only", InputSchema: json.RawMessage(`{"type":"object","properties":{"text":{"type":"string"}}}`)},
		{PublicName: "bad_path_type", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"array"}}}`)},
	}
	snapshot := Snapshot{Enabled: true, Servers: []SnapshotServer{{Tools: testTools}}}
	if got, want := recordingTools(snapshot), []string{"mcp__a__asr", "mcp__z__asr"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("recordingTools = %v, want %v", got, want)
	}
}

func makeTestRecording() []byte {
	wav := make([]byte, 46)
	copy(wav, "RIFF")
	copy(wav[8:], "WAVEfmt ")
	copy(wav[36:], "data")
	for offset, value := range map[int]uint32{4: 38, 16: 16, 20: 0x00010001, 24: 16000, 28: 32000, 32: 0x00100002, 40: 2} {
		binary.LittleEndian.PutUint32(wav[offset:], value)
	}
	return wav
}

func TestDecodeRecording(t *testing.T) {
	wav := makeTestRecording()
	badRate := bytes.Clone(wav)
	binary.LittleEndian.PutUint32(badRate[24:], 44100)
	tooLarge := make([]byte, recordingMaxWAVBytes+2)
	for _, tc := range []struct {
		name string
		in   []byte
		ok   bool
	}{{"valid", wav, true}, {"wrong sample rate", badRate, false}, {"truncated", wav[:42], false}, {"oversized", tooLarge, false}} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := decodeRecording(base64.StdEncoding.EncodeToString(tc.in))
			if (err == nil) != tc.ok || (tc.ok && !bytes.Equal(got, tc.in)) {
				t.Fatalf("decodeRecording: len = %d, err = %v, want ok = %v", len(got), err, tc.ok)
			}
		})
	}
}

func TestTranscribeRecordingRemovesTemporaryWAV(t *testing.T) {
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	t.Setenv("TMP", temp)
	t.Setenv("TEMP", temp)
	wav := makeTestRecording()
	for _, tc := range []struct {
		name   string
		result CallResult
		err    error
		want   string
	}{
		{"text", CallResult{Text: " 测试 "}, nil, "测试"},
		{"json text", CallResult{Text: `{"ok":true,"text":"What's the problem?"}`}, nil, "What's the problem?"},
		{"tool error", CallResult{IsError: true}, nil, ""},
		{"transport error", CallResult{}, errors.New("disconnected"), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var path string
			text, err := transcribeRecording(wav, func(args json.RawMessage) (CallResult, error) {
				var input struct {
					Path string `json:"path"`
				}
				if err := json.Unmarshal(args, &input); err != nil {
					t.Fatal(err)
				}
				path = input.Path
				data, err := os.ReadFile(path)
				if err != nil || !bytes.Equal(data, wav) {
					t.Fatalf("MCP 未收到可读的 WAV: %v", err)
				}
				return tc.result, tc.err
			})
			failed := tc.result.IsError || tc.err != nil
			if (err != nil) != failed || (!failed && text != tc.want) {
				t.Fatalf("transcribeRecording = %q, %v, want %q", text, err, tc.want)
			}
			if _, e := os.Stat(path); !errors.Is(e, os.ErrNotExist) {
				t.Fatalf("录音临时文件未清理: %v", e)
			}
		})
	}
}

func TestTranscriptionText(t *testing.T) {
	for _, tc := range []struct {
		name    string
		raw     string
		want    string
		wantErr string
	}{
		{"plain", "测试转写", "测试转写", ""},
		{"json compact", `{"ok":true,"text":"What's the problem?"}`, "What's the problem?", ""},
		{"json spaced", `{"ok": true, "text": "你好啊。 "}`, "你好啊。", ""},
		{"json no ok", `{"text":"仅有文本"}`, "仅有文本", ""},
		{"json transcript key", `{"transcript":"英文转写"}`, "英文转写", ""},
		{"json empty text", `{"ok":true,"text":""}`, "", ""},
		{"json failure", `{"ok":false,"error":"quota exceeded"}`, "", "quota exceeded"},
		{"concatenated objects", "{\"ok\":true,\"text\":\"第一段\"}\n{\"ok\": true, \"text\": \"第二段\"}", "第一段\n第二段", ""},
		{"json without text", `{"segments":[{"start":0}]}`, `{"segments":[{"start":0}]}`, ""},
		{"broken json", `{not json`, `{not json`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := transcriptionText(tc.raw)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("transcriptionText = %q, %v, want error containing %q", got, err, tc.wantErr)
				}
				return
			}
			if err != nil || got != tc.want {
				t.Fatalf("transcriptionText = %q, %v, want %q", got, err, tc.want)
			}
		})
	}
}
