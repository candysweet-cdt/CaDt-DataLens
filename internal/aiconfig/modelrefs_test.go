package aiconfig

// modelrefs_test.go：`agent --list-models` 的解析——只取 id 与名称，且不得泄出任何凭据字段。

import (
	"errors"
	"strings"
	"testing"
)

func TestParseModelRefsOK(t *testing.T) {
	plain := `{"profiles":[
		{"id":"deepseek","name":"DeepSeek","baseURL":"https://api.deepseek.com","apiKey":"sk-SECRET",
		 "models":[{"id":"deepseek-chat","name":"对话"},{"id":"deepseek-reasoner"}]},
		{"id":"local","name":"本机","models":[{"id":"qwen3"}]},
		{"id":"empty","name":"空账号","models":[]},
		{"id":"","models":[{"id":"x"}]}
	],"secrets":{"token":"ANOTHER-SECRET"}}`
	refs, err := parseModelRefs(plain)
	if err != nil {
		t.Fatalf("解析失败：%v", err)
	}
	if len(refs) != 4 {
		t.Fatalf("应得 4 条引用（空 models 的账号按账号引用、无 id 的 profile 丢弃），实得 %d：%+v", len(refs), refs)
	}
	joined := refs[0].Ref + " " + refs[1].Ref + " " + refs[2].Ref + " " + refs[3].Ref
	if !strings.Contains(joined, "deepseek|deepseek-chat") || !strings.Contains(joined, "local|qwen3") {
		t.Errorf("引用形状不符：%s", joined)
	}
	// 账号引用（无模型）应存在
	if !strings.Contains(joined, "empty") {
		t.Errorf("无模型的账号应给出账号级引用：%s", joined)
	}
	// 排序稳定（脚本可以按行 diff）
	for i := 1; i < len(refs); i++ {
		if refs[i-1].Ref > refs[i].Ref {
			t.Errorf("未按 Ref 排序：%+v", refs)
			break
		}
	}
	// 凭据字段一律不得进入输出结构
	for _, r := range refs {
		blob := r.AccountID + r.AccountName + r.ModelID + r.ModelName + r.Ref
		if strings.Contains(blob, "SECRET") || strings.Contains(blob, "deepseek.com") {
			t.Errorf("输出里出现了不该有的内容：%q", blob)
		}
	}
	if refs[0].ModelName != "" || refs[1].ModelName != "" {
		t.Logf("名称字段按配置提供：%+v", refs)
	}
}

func TestParseModelRefsErrors(t *testing.T) {
	if _, err := parseModelRefs(""); !errors.Is(err, ErrNoProfiles) {
		t.Fatalf("首次启动未配置：%v", err)
	}
	if _, err := parseModelRefs(`{"profiles":[{"id":"","models":[]}]}`); !errors.Is(err, ErrNoProfiles) {
		t.Errorf("空配置应报 ErrNoProfiles，实际 %v", err)
	}
	if _, err := parseModelRefs(`{坏 JSON`); err == nil {
		t.Error("非法 JSON 应报错")
	}
}
