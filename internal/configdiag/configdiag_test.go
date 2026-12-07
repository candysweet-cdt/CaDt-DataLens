package configdiag

import (
	"encoding/json"
	"strings"
	"testing"
)

func src(id, ns string, exists bool, keys ...string) Source {
	return Source{ID: id, Namespace: ns, Path: "C:\\app\\" + id, Exists: exists, Readable: exists, Contributes: keys}
}

func TestBuildRanksFromOrder(t *testing.T) {
	r := Build(Input{Sources: []Source{
		src("disk", "app", true, "openMode"),
		src("defaults", "app", true, "openMode", "closeAction"),
	}})
	if len(r.Sources) != 2 {
		t.Fatalf("两个来源都要出现：%d", len(r.Sources))
	}
	if r.Sources[0].PrecedenceRank != 10 || r.Sources[1].PrecedenceRank != 20 {
		t.Fatalf("默认排名应按给出顺序 10/20：%d %d", r.Sources[0].PrecedenceRank, r.Sources[1].PrecedenceRank)
	}
	// 磁盘值赢，默认值只剩没人写的键——这正是「我改了没生效」的答案所在。
	if strings.Join(r.Sources[0].WinsFor, ",") != "openMode" {
		t.Fatalf("disk wins=%v", r.Sources[0].WinsFor)
	}
	if strings.Join(r.Sources[1].WinsFor, ",") != "closeAction" || strings.Join(r.Sources[1].ShadowedKeys, ",") != "openMode" {
		t.Fatalf("defaults wins=%v shadowed=%v", r.Sources[1].WinsFor, r.Sources[1].ShadowedKeys)
	}
}

func TestBuildExplicitRankOverridesOrder(t *testing.T) {
	a := src("late", "mcp-server", true, "same")
	b := src("early", "mcp-server", true, "same")
	a.Rank(5)
	b.Rank(50)
	r := Build(Input{Sources: []Source{b, a}})
	if r.Sources[0].ID != "late" {
		t.Fatalf("Rank 小的必须排前面，got %s", r.Sources[0].ID)
	}
	if len(r.Sources[0].ShadowedKeys) != 0 || strings.Join(r.Sources[1].ShadowedKeys, ",") != "same" {
		t.Fatalf("覆盖关系反了：%v / %v", r.Sources[0].ShadowedKeys, r.Sources[1].ShadowedKeys)
	}
}

func TestBuildBrokenSourceDoesNotClaimKeys(t *testing.T) {
	// 坏掉的 mcp.json 排在前面：它不能把下面完好的来源整片盖掉。
	bad := src("mcp.json", "mcp-server", true, "context7", "filesystem")
	bad.ParseError = "invalid character '}' looking for beginning of value"
	ok := src("builtin-sample", "mcp-server", true, "context7")
	r := Build(Input{Sources: []Source{bad, ok}})
	if r.Sources[0].WinsFor == nil || len(r.Sources[0].WinsFor) != 0 {
		t.Fatalf("坏来源不该有任何生效键：%v", r.Sources[0].WinsFor)
	}
	if strings.Join(r.Sources[1].WinsFor, ",") != "context7" {
		t.Fatalf("坏来源仍认领了键，后面的来源被误判为被盖掉：%v", r.Sources[1].WinsFor)
	}
	if len(r.Warnings) == 0 || !strings.Contains(r.Warnings[0], "mcp.json") {
		t.Fatalf("坏来源必须进警告：%v", r.Warnings)
	}
	// 但仍然要出现在报告里（一条坏配置不废其余 ≠ 把坏的那条藏起来）。
	if r.Sources[0].ParseError == "" {
		t.Fatal("ParseError 必须原样保留供排障")
	}
}

func TestBuildMissingSourceDoesNotWarn(t *testing.T) {
	// 文件不存在是正常状态（没装过 MCP 就不该有 mcp.json），只标状态，不发警告。
	r := Build(Input{Sources: []Source{{ID: "mcp", Path: "C:\\app\\mcp.json", Contributes: []string{"x"}}}})
	if len(r.Warnings) != 0 {
		t.Fatalf("缺失不该报警告：%v", r.Warnings)
	}
	if r.Sources[0].Exists {
		t.Fatal("Exists 应为 false")
	}
	if len(r.Sources[0].WinsFor) != 0 {
		t.Fatalf("不存在的来源不该认领键：%v", r.Sources[0].WinsFor)
	}
}

func TestBuildEmptyNamespaceNeverShadows(t *testing.T) {
	// 两个来源各管各的键空间（如 config.json 与 envvars），同名不算冲突。
	r := Build(Input{Sources: []Source{
		src("config", "", true, "timeout"),
		src("env", "", true, "timeout"),
	}})
	if len(r.Sources[0].ShadowedKeys)+len(r.Sources[1].ShadowedKeys) != 0 {
		t.Fatalf("空命名空间不该互相盖：%v %v", r.Sources[0].ShadowedKeys, r.Sources[1].ShadowedKeys)
	}
}

func TestBuildInputNotMutated(t *testing.T) {
	in := Input{Sources: []Source{src("a", "ns", true, "k1")}}
	Build(in)
	if in.Sources[0].Contributes == nil || len(in.Sources[0].Contributes) != 1 {
		t.Fatalf("Build 不许改动调用方切片：%+v", in.Sources)
	}
}

func TestTextRendersStates(t *testing.T) {
	good := src("config.json", "app", true, "openMode")
	good.Label = "应用配置"
	missing := src("mcp.json", "mcp-server", false)
	missing.Notes = "未装过 MCP 就是没有"
	broken := src("ai-config.json", "model", true, "profiles")
	broken.Exists = true
	broken.Readable = true
	broken.Encrypted = true
	broken.ParseError = "unexpected end of JSON input"
	out := Text(Build(Input{AppVersion: "1.2.3", Workspace: "D:\\repo", Sources: []Source{good, missing, broken},
		MemoryFiles: []MemoryFile{{Source: "app", Path: "C:\\app\\ai-memory", Entries: 3, OutsideProject: true}}}))
	for _, want := range []string{"已生效", "不存在", "解析失败", "生效键：openMode", "未装过 MCP 就是没有",
		"值加密（DPAPI）", "仓库外（换仓库仍读到同一份）", "警告：ai-config.json"} {
		if !strings.Contains(out, want) {
			t.Fatalf("人读形态缺少 %q：\n%s", want, out)
		}
	}
	if strings.Contains(out, "\"") && strings.Contains(out, "contributes") {
		t.Fatal("人读形态不该漏出 JSON 字段名")
	}
}

func TestJSONShapeIsStableForScripts(t *testing.T) {
	// 脚本消费方依赖这些字段名（方案 §14 的验收条件之一），改名要过这条。
	raw, err := json.Marshal(Build(Input{Sources: []Source{src("a", "ns", true, "k")}}))
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"version", "type", "sources", "memory_files"} {
		if _, ok := parsed[key]; !ok {
			t.Fatalf("信封缺少 %s：%s", key, raw)
		}
	}
	first := parsed["sources"].([]any)[0].(map[string]any)
	for _, key := range []string{"precedence_rank", "wins_for_keys", "shadowed_keys", "contributes", "parseError"} {
		if key != "parseError" {
			if _, ok := first[key]; !ok {
				t.Fatalf("来源缺少 %s：%v", key, first)
			}
		} else if _, ok := first[key]; ok {
			t.Fatal("健康来源不该带 parseError")
		}
	}
}
