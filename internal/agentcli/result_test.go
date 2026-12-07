package agentcli

// result_test.go：终端协议 v1 的编码形状与诊断脱敏。

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

const goodRunID = "a1b2c3d4e5f6"

func TestNewResultMapsExitCodes(t *testing.T) {
	cases := []struct {
		status Status
		code   int
	}{
		{StatusOK, 0},
		{StatusRunError, 1},
		{StatusInvalidArgs, 2},
		{StatusStartupError, 3},
		{StatusConfigError, 3},
		{StatusInternalError, 3},
		{StatusTimeout, 5},
		{StatusInterrupted, 5},
		{StatusPermissionDenied, 6},
		{StatusInteractionRequired, 6},
		{Status("不认识的终态"), 3},
	}
	for _, c := range cases {
		r, err := NewResult(goodRunID, c.status, 1500*time.Millisecond)
		if err != nil {
			t.Fatalf("%s 构造失败：%v", c.status, err)
		}
		if r.ExitCode != c.code {
			t.Errorf("%s 退出码 = %d，期望 %d", c.status, r.ExitCode, c.code)
		}
		if r.Version != ProtocolVersion || r.Type != ResultType || r.RunID != goodRunID || r.ElapsedMS != 1500 {
			t.Errorf("骨架字段不符：%+v", r)
		}
	}
	if !StatusOK.Known() {
		t.Error("Known() 应认得协议内终态")
	}
	if Status("nope").Known() {
		t.Error("Known() 应拒绝协议外终态")
	}
}

func TestNewResultRejectsBadRunID(t *testing.T) {
	for _, id := range []string{"", "短", "../evil", "A1B2C3D4E5F6", "a1b2c3d4e5f6g", strings.Repeat("a", 13)} {
		_, err := NewResult(id, StatusOK, time.Second)
		if err == nil {
			t.Errorf("运行标识 %q 应被拒绝", id)
			continue
		}
		if InvalidArgs(err) {
			t.Errorf("取号失败是内部错误，不该被当成参数错误（退出码会错成 2）：%v", err)
		}
		if !errors.Is(err, ErrBadRunID) {
			t.Errorf("应命中 ErrBadRunID 哨兵：%v", err)
		}
	}
}

func TestElapsedClampedToZero(t *testing.T) {
	r, err := NewResult(goodRunID, StatusOK, -5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if r.ElapsedMS != 0 {
		t.Errorf("时钟回拨应夹到 0，得 %d", r.ElapsedMS)
	}
}

func TestResultJSONShape(t *testing.T) {
	r, err := NewResult(goodRunID, StatusOK, 842*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(r.WithAnswer("找到 config.json。"))
	if err != nil {
		t.Fatal(err)
	}
	got := string(payload)
	want := `{"version":1,"type":"result","run_id":"a1b2c3d4e5f6","status":"ok","exit_code":0,"elapsed_ms":842,"answer":"找到 config.json。"}`
	if got != want {
		t.Errorf("成功对象不符：\n实得 %s\n期望 %s", got, want)
	}

	failed, err := NewResult(goodRunID, StatusInvalidArgs, 0)
	if err != nil {
		t.Fatal(err)
	}
	payload, err = json.Marshal(failed.WithMessage("缺少 prompt"))
	if err != nil {
		t.Fatal(err)
	}
	got = string(payload)
	if !strings.Contains(got, `"message":"缺少 prompt"`) || strings.Contains(got, `"answer"`) {
		t.Errorf("失败对象应只有 message、不带 answer：%s", got)
	}
	if !strings.Contains(got, `"exit_code":2`) {
		t.Errorf("失败对象退出码不符：%s", got)
	}
}

func TestSanitize(t *testing.T) {
	cases := []struct {
		name  string
		in    string
		want  string
		check func(t *testing.T, got string)
	}{
		{"换行折成空格", "第一行\n第二行\r\n第三行", "", func(t *testing.T, got string) {
			if got != "第一行 第二行 第三行" {
				t.Errorf("得 %q", got)
			}
		}},
		{"ANSI 序列剥掉", "\x1b[31m越权\x1b[0m 被拦", "", func(t *testing.T, got string) {
			if got != "越权 被拦" {
				t.Errorf("得 %q", got)
			}
		}},
		{"控制符剥掉", "a\x00b\x07c\x1bd", "", func(t *testing.T, got string) {
			if got != "abcd" {
				t.Errorf("得 %q", got)
			}
		}},
		{"全空白为空", "  \n\t ", "", func(t *testing.T, got string) {
			if got != "" {
				t.Errorf("得 %q", got)
			}
		}},
		{"超长截断并标注", strings.Repeat("字", 300), "", func(t *testing.T, got string) {
			if !strings.HasSuffix(got, "…（已截断）") {
				t.Fatalf("缺截断标注：%q", got)
			}
			if len([]rune(strings.TrimSuffix(got, "…（已截断）"))) != maxMessageRunes {
				t.Errorf("截断长度不符：%d", len([]rune(got)))
			}
		}},
		{"边界值不截断", strings.Repeat("x", maxMessageRunes), "", func(t *testing.T, got string) {
			if len(got) != maxMessageRunes {
				t.Errorf("恰好上限不应截断：%d", len(got))
			}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			c.check(t, Sanitize(c.in))
		})
	}
}

func TestWithMessageClearsAnswer(t *testing.T) {
	r, err := NewResult(goodRunID, StatusRunError, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	r = r.WithAnswer("不该出现").WithMessage("模型请求失败")
	if r.Answer != "" || r.Message != "模型请求失败" {
		t.Fatalf("WithMessage 应清掉答复：%+v", r)
	}
	r = r.WithAnswer("答复")
	if r.Message != "" {
		t.Fatalf("WithAnswer 应清掉诊断：%+v", r)
	}
}

func TestWriteJSON(t *testing.T) {
	var buf bytes.Buffer
	r, err := NewResult(goodRunID, StatusOK, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if err := Write(&buf, r.WithAnswer("答复"), true); err != nil {
		t.Fatal(err)
	}
	out := buf.String()
	if !strings.HasSuffix(out, "\n") || strings.Count(out, "\n") != 1 {
		t.Errorf("JSON 模式应写一行且以换行结束：%q", out)
	}
	var decoded Result
	if err := json.Unmarshal([]byte(out), &decoded); err != nil {
		t.Fatalf("写出对象应可解析：%v（%q）", err, out)
	}
	if decoded.RunID != goodRunID || decoded.Answer != "答复" {
		t.Errorf("回读字段不符：%+v", decoded)
	}
}

func TestWriteText(t *testing.T) {
	var buf bytes.Buffer
	ok, err := NewResult(goodRunID, StatusOK, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if err := Write(&buf, ok.WithAnswer("最终答复"), false); err != nil {
		t.Fatal(err)
	}
	if buf.String() != "最终答复" {
		t.Errorf("text 成功应只写答复，得 %q", buf.String())
	}

	buf.Reset()
	bad, err := NewResult(goodRunID, StatusRunError, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if err := Write(&buf, bad.WithMessage("模型请求失败"), false); err != nil {
		t.Fatal(err)
	}
	if buf.Len() != 0 {
		t.Errorf("text 失败时 stdout 必须为空（诊断走 stderr），得 %q", buf.String())
	}

	buf.Reset()
	if err := Write(&buf, ok, false); err != nil {
		t.Fatal(err)
	}
	if buf.Len() != 0 {
		t.Errorf("成功但无答复时也不应写 stdout：%q", buf.String())
	}
}

func TestWritePropagatesWriterError(t *testing.T) {
	if err := Write(failWriter{}, Result{Status: StatusOK, Answer: "x"}, false); err == nil {
		t.Error("写失败应把错误回给调用方（根壳据此定 internal_error）")
	}
}

type failWriter struct{}

func (failWriter) Write(p []byte) (int, error) { return 0, errWriteFailed }

var errWriteFailed = &writeError{}

type writeError struct{}

func (*writeError) Error() string { return "写失败" }

func TestResultCarriesRunConfig(t *testing.T) {
	r, err := NewResult(goodRunID, StatusOK, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	r = r.WithRunConfig("deepseek|deepseek-chat", "edit").WithAnswer("好了")
	if r.ModelRef != "deepseek|deepseek-chat" || r.Permission != "edit" {
		t.Fatalf("配置回显未落：%+v", r)
	}
	payload, err := r.JSON()
	if err != nil {
		t.Fatal(err)
	}
	got := string(payload)
	want := `{"version":1,"type":"result","run_id":"a1b2c3d4e5f6","status":"ok","exit_code":0,"elapsed_ms":1000,"model_ref":"deepseek|deepseek-chat","permission":"edit","answer":"好了"}`
	if got != want {
		t.Errorf("对象形状不符：\n实得 %s\n期望 %s", got, want)
	}
	// 未给配置时两个键必须整条消失（omitempty），不能写空串让脚本以为「配置是空」
	bare, _ := NewResult(goodRunID, StatusRunError, time.Second)
	barePayload, _ := bare.WithMessage("失败").JSON()
	if strings.Contains(string(barePayload), "model_ref") || strings.Contains(string(barePayload), "permission") {
		t.Errorf("未取到配置时不应出现空字段：%s", barePayload)
	}
}
