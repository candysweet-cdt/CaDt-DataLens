package mcp

// 录音转写桥：仅使用已启用的、接受 path 参数的 MCP 工具。
// 临时 WAV 只在本次转写期间存在，不进入工作区、附件或聊天记录。

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
)

const recordingMaxWAVBytes = 44 + 60*16000*2

func recordingTools(snapshot Snapshot) []string {
	names := make([]string, 0)
	for _, server := range snapshot.Servers {
		for _, tool := range server.Tools {
			if acceptsRecordingPath(tool.InputSchema) {
				names = append(names, tool.PublicName)
			}
		}
	}
	sort.Strings(names)
	return names
}

func acceptsRecordingPath(schema json.RawMessage) bool {
	var input struct {
		Type       string `json:"type"`
		Properties map[string]struct {
			Type string `json:"type"`
		} `json:"properties"`
		Required []string `json:"required"`
	}
	if json.Unmarshal(schema, &input) != nil || input.Type != "object" || input.Properties["path"].Type != "string" {
		return false
	}
	for _, field := range input.Required {
		if field != "path" {
			return false
		}
	}
	return true
}

// MCPRecordingTools 返回录音设置页可选的已授权工具。
func (c *Client) MCPRecordingTools() []string {
	return recordingTools(c.MCPSnapshot())
}

func decodeRecording(wavBase64 string) ([]byte, error) {
	if len(wavBase64) > base64.StdEncoding.EncodedLen(recordingMaxWAVBytes) {
		return nil, errors.New("录音超过 60 秒")
	}
	wav, err := base64.StdEncoding.DecodeString(wavBase64)
	if err != nil || len(wav) <= 44 || len(wav) > recordingMaxWAVBytes || len(wav)%2 != 0 {
		return nil, errors.New("录音不是有效的 WAV")
	}
	if string(wav[:4]) != "RIFF" || string(wav[8:16]) != "WAVEfmt " || string(wav[36:40]) != "data" ||
		binary.LittleEndian.Uint32(wav[4:8]) != uint32(len(wav)-8) ||
		binary.LittleEndian.Uint32(wav[16:20]) != 16 ||
		binary.LittleEndian.Uint32(wav[20:24]) != 0x00010001 ||
		binary.LittleEndian.Uint32(wav[24:28]) != 16000 ||
		binary.LittleEndian.Uint32(wav[28:32]) != 32000 ||
		binary.LittleEndian.Uint32(wav[32:36]) != 0x00100002 ||
		binary.LittleEndian.Uint32(wav[40:44]) != uint32(len(wav)-44) {
		return nil, errors.New("录音必须是 16 kHz 单声道 PCM16 WAV")
	}
	return wav, nil
}

// MCPTranscribeRecording 把用户主动停止录制的音频交给选中的 MCP 转写工具。
func (c *Client) MCPTranscribeRecording(publicName, wavBase64 string) (string, error) {
	mgr := c.manager()
	if mgr == nil || !slices.Contains(recordingTools(mgr.Snapshot()), publicName) {
		return "", errors.New("选中的 MCP 转写工具不可用，请在设置中重新选择")
	}
	wav, err := decodeRecording(wavBase64)
	if err != nil {
		return "", err
	}
	return transcribeRecording(wav, func(args json.RawMessage) (CallResult, error) {
		return mgr.CallTool(publicName, args)
	})
}

func transcribeRecording(wav []byte, call func(json.RawMessage) (CallResult, error)) (string, error) {
	file, err := os.CreateTemp("", "cadt-voice-*.wav")
	if err != nil {
		return "", fmt.Errorf("创建录音临时文件失败：%w", err)
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(wav)
	closeErr := file.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		return "", fmt.Errorf("保存录音临时文件失败：%w", err)
	}
	args, err := json.Marshal(map[string]string{"path": file.Name()})
	if err != nil {
		return "", err
	}
	result, err := call(args)
	if err != nil {
		return "", err
	}
	if result.IsError {
		return "", errors.New("MCP 转写工具返回错误，请在外部工具页检查所选服务器")
	}
	return transcriptionText(result.Text)
}

// transcriptionText 提取 MCP 转写工具返回的正文：不少工具把结果包成 JSON
// （如 {"ok":true,"text":"…"}，MCP 多段 content 还可能按行拼成多个对象），
// 原样交给输入框会露出 JSON 原文。非 JSON 文本原样返回；ok:false 视为工具失败。
func transcriptionText(raw string) (string, error) {
	text := strings.TrimSpace(raw)
	if !strings.HasPrefix(text, "{") {
		return text, nil
	}
	decoder := json.NewDecoder(strings.NewReader(text))
	parts := make([]string, 0, 1)
	found := false
	for decoder.More() {
		var object map[string]json.RawMessage
		if decoder.Decode(&object) != nil {
			return text, nil
		}
		part, ok, err := transcriptionFromObject(object)
		if err != nil {
			return "", err
		}
		if ok {
			found = true
			if part != "" {
				parts = append(parts, part)
			}
		}
	}
	if !found {
		return text, nil
	}
	return strings.Join(parts, "\n"), nil
}

func transcriptionFromObject(object map[string]json.RawMessage) (string, bool, error) {
	if raw, ok := object["ok"]; ok {
		var success bool
		if json.Unmarshal(raw, &success) == nil && !success {
			return "", true, errors.New(transcriptionFailureText(object))
		}
	}
	for _, key := range []string{"text", "transcription", "transcript"} {
		if raw, ok := object[key]; ok {
			var value string
			if json.Unmarshal(raw, &value) == nil {
				return strings.TrimSpace(value), true, nil
			}
		}
	}
	return "", false, nil
}

func transcriptionFailureText(object map[string]json.RawMessage) string {
	for _, key := range []string{"error", "message", "text"} {
		if raw, ok := object[key]; ok {
			var value string
			if json.Unmarshal(raw, &value) == nil && strings.TrimSpace(value) != "" {
				return "MCP 转写工具返回失败：" + strings.TrimSpace(value)
			}
		}
	}
	return "MCP 转写工具返回失败，请在外部工具页检查所选服务器"
}
