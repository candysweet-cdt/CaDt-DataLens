// result.go：终端协议 v1 的终态编码（单对象 JSON / 纯文本）与诊断脱敏。
package agentcli

import (
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// ProtocolVersion 是终端协议的版本，写进每个终态对象的 version 字段。
const ProtocolVersion = 1

// ResultType 固定为 result（将来若加事件流，事件帧用别的 type，终态仍是最后一行 result）。
const ResultType = "result"

// maxMessageRunes 是失败诊断的长度上限：诊断只回答「哪一步、为什么」，不搬运内容。
const maxMessageRunes = 240

// ansiPattern 与 controlCharsPattern 用于把外部文本压成单行安全诊断。
var (
	ansiPattern         = regexp.MustCompile("\x1b\\[[0-9;?]*[a-zA-Z]")
	controlCharsPattern = regexp.MustCompile(`[\x00-\x08\x0b-\x1f\x7f]`)
)

// Result 是一次运行的终态。字段顺序即 JSON 键顺序，改动要同步方案 §4.2。
type Result struct {
	Version   int    `json:"version"`
	Type      string `json:"type"`
	RunID     string `json:"run_id"`
	Status    Status `json:"status"`
	ExitCode  int    `json:"exit_code"`
	ElapsedMS int64  `json:"elapsed_ms"`
	// ModelRef 与 Permission 是「这次到底用了什么配置」的回显：无头运行没有面板可看，
	// 脚本要能断言档位与模型，否则同一个命令在不同机器上跑出的结果无法归因。
	ModelRef   string `json:"model_ref,omitempty"`
	Permission string `json:"permission,omitempty"`
	Answer     string `json:"answer,omitempty"`
	Message    string `json:"message,omitempty"`
}

// WithRunConfig 附上生效的模型引用与权限档（取不到时留空，不编造）。
func (r Result) WithRunConfig(modelRef, permission string) Result {
	out := r
	out.ModelRef = strings.TrimSpace(modelRef)
	out.Permission = strings.TrimSpace(permission)
	return out
}

// NewResult 组装终态骨架。runID 不合法时按内部错误处理——它同时是私有临时目录名的组成，
// 带着坏值继续跑只会把清理判据一起弄丢。
func NewResult(runID string, status Status, elapsed time.Duration) (Result, error) {
	if !ValidRunID(runID) {
		return Result{}, fmt.Errorf("%w：%q", ErrBadRunID, runID)
	}
	ms := elapsed.Milliseconds()
	if ms < 0 {
		ms = 0 // 时钟回拨不能让耗时变负
	}
	return Result{
		Version:   ProtocolVersion,
		Type:      ResultType,
		RunID:     runID,
		Status:    status,
		ExitCode:  status.ExitCode(),
		ElapsedMS: ms,
	}, nil
}

// WithAnswer 附最终答复（成功路径）。答复是面向用户的模型输出，原样保留。
func (r Result) WithAnswer(text string) Result {
	out := r
	out.Answer = text
	out.Message = ""
	return out
}

// WithMessage 附失败诊断（失败路径）。入参可能带出上游原文，这里统一脱敏限长。
func (r Result) WithMessage(text string) Result {
	out := r
	out.Message = Sanitize(text)
	out.Answer = ""
	return out
}

// Sanitize 把任意文本压成单行、无控制码、限长的诊断串。
// 语义是「保守到宁可少说」：换行折成空格、ANSI 序列与 C0 控制符剥掉、超长截断并标注。
func Sanitize(text string) string {
	oneLine := strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ", "\t", " ").Replace(text)
	oneLine = ansiPattern.ReplaceAllString(oneLine, "")
	oneLine = controlCharsPattern.ReplaceAllString(oneLine, "")
	oneLine = strings.TrimSpace(oneLine)
	if oneLine == "" {
		return ""
	}
	if utf8.RuneCountInString(oneLine) <= maxMessageRunes {
		return oneLine
	}
	runes := []rune(oneLine)
	return strings.TrimSpace(string(runes[:maxMessageRunes])) + "…（已截断）"
}

// JSON 序列化终态对象（不含末尾换行）。
func (r Result) JSON() ([]byte, error) {
	return json.Marshal(r)
}

// Write 按输出形态把终态写进 w：JSON 模式写一个对象加换行；text 模式只在成功时写答复，
// 失败时 stdout 保持为空（诊断走 stderr，由根壳负责）。
func Write(w io.Writer, r Result, jsonOut bool) error {
	if !jsonOut {
		if r.Status != StatusOK || r.Answer == "" {
			return nil
		}
		_, err := io.WriteString(w, r.Answer)
		return err
	}
	payload, err := r.JSON()
	if err != nil {
		return err
	}
	if _, err := w.Write(append(payload, '\n')); err != nil {
		return err
	}
	return nil
}
