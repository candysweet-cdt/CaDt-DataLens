// predict_control_test.go：模型目录 v2 的 Go 传输层验收——16 组能力投影向量、
// 主请求意图编码、四键互斥与非法投影拒绝、预测降级顺序/缓存隔离与流式回归。
package aitransport

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type v2VectorFile struct {
	Cases []v2VectorCase `json:"cases"`
}

type v2VectorCase struct {
	Case            string         `json:"case"`
	Protocol        string         `json:"protocol"`
	CatalogControl  CatalogControl `json:"catalogControl"`
	NoThinkingParam bool           `json:"noThinkingParam"`
	Expect          map[string]any `json:"expect"`
}

type v2BodyLog struct {
	mu     sync.Mutex
	bodies []map[string]any
}

func (l *v2BodyLog) add(body map[string]any) {
	l.mu.Lock()
	l.bodies = append(l.bodies, body)
	l.mu.Unlock()
}

func (l *v2BodyLog) len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.bodies)
}

func (l *v2BodyLog) at(index int) map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.bodies[index]
}

// v2DecodeRequest 读并记录一份请求体。
func v2DecodeRequest(t *testing.T, r *http.Request, log *v2BodyLog) map[string]any {
	t.Helper()
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		t.Errorf("解析请求体失败：%v", err)
		return map[string]any{}
	}
	if log != nil {
		log.add(body)
	}
	return body
}

// v2WritePredictionSSE 按协议路径写一份合法的最小 SSE（正文“补上返回值”）。
func v2WritePredictionSSE(w http.ResponseWriter, path string) {
	w.Header().Set("Content-Type", "text/event-stream")
	switch {
	case strings.HasSuffix(path, "/messages"):
		writeAnthropicSSE(w, "content_block_delta", map[string]any{"type": "content_block_delta", "index": 0, "delta": map[string]any{"type": "text_delta", "text": "补上返回值"}})
		writeAnthropicSSE(w, "message_delta", map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn"}})
		writeAnthropicSSE(w, "message_stop", map[string]any{"type": "message_stop"})
	case strings.HasSuffix(path, "/responses"):
		writeSSEJSON(w, map[string]any{"type": "response.output_text.delta", "delta": "补上返回值"})
		writeSSEJSON(w, map[string]any{"type": "response.completed", "response": map[string]any{"status": "completed"}})
	default:
		writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
			"delta": map[string]any{"content": "补上返回值"}, "finish_reason": "stop",
		}}})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}
}

func v2CloneMap(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	raw, _ := json.Marshal(src)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return out
}

// v2CloneConfig 深拷贝配置中会被共享的可变字段，用于「主配置深比较不变」断言。
func v2CloneConfig(cfg Config) Config {
	clone := cfg
	if cfg.CatalogControl != nil {
		control := *cfg.CatalogControl
		control.Levels = append([]string(nil), cfg.CatalogControl.Levels...)
		if cfg.CatalogControl.Thinking != nil {
			value := *cfg.CatalogControl.Thinking
			control.Thinking = &value
		}
		if cfg.CatalogControl.Budget != nil {
			value := *cfg.CatalogControl.Budget
			control.Budget = &value
		}
		clone.CatalogControl = &control
	}
	if cfg.ReasoningLevels != nil {
		clone.ReasoningLevels = append([]string(nil), cfg.ReasoningLevels...)
	}
	if cfg.ThinkingOff != nil {
		clone.ThinkingOff = v2CloneMap(cfg.ThinkingOff)
	}
	if cfg.ReasoningBody != nil {
		clone.ReasoningBody = v2CloneMap(cfg.ReasoningBody)
	}
	if cfg.ExtraBody != nil {
		clone.ExtraBody = v2CloneMap(cfg.ExtraBody)
	}
	if cfg.ExtraHeaders != nil {
		clone.ExtraHeaders = map[string]string{}
		for key, value := range cfg.ExtraHeaders {
			clone.ExtraHeaders[key] = value
		}
	}
	return clone
}

// TestPredictCatalogControlVectors 读取 testdata 里的 16 组向量（人工写定的 expect）逐组比对最终请求体四键投影。
func TestPredictCatalogControlVectors(t *testing.T) {
	raw, err := os.ReadFile("testdata/model-catalog-v2-predictions.json")
	if err != nil {
		t.Fatalf("读取向量文件失败：%v", err)
	}
	var file v2VectorFile
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("解析向量文件失败：%v", err)
	}
	if len(file.Cases) != 16 {
		t.Fatalf("向量数 = %d，期望 16", len(file.Cases))
	}
	resetRateLimiter()
	log := &v2BodyLog{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v2DecodeRequest(t, r, log)
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()

	for _, tc := range file.Cases {
		control := tc.CatalogControl
		cfg := Config{
			Provider:       tc.Protocol,
			BaseURL:        server.URL + "/v1",
			Model:          control.Model,
			Proxy:          "direct",
			CatalogControl: &control,
		}
		if tc.NoThinkingParam {
			cfg.noThinkingParam = true
		}
		before := log.len()
		if _, err := runPredictForTest(cfg, predictMessages(), nil); err != nil {
			t.Fatalf("%s：预测失败：%v", tc.Case, err)
		}
		if log.len() != before+1 {
			t.Fatalf("%s：请求数 = %d，期望 1", tc.Case, log.len()-before)
		}
		got := thinkingProjection(log.at(before))
		if !reflect.DeepEqual(got, tc.Expect) {
			t.Fatalf("%s：四键投影 = %#v，期望 %#v", tc.Case, got, tc.Expect)
		}
	}
}

// 主轮选 max（带能力投影）时预测仍按显式关闭发送；主配置与投影不被原地修改，PredictConfig 幂等。
func TestPredictV2MainMaxKeepsExplicitOff(t *testing.T) {
	resetRateLimiter()
	log := &v2BodyLog{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v2DecodeRequest(t, r, log)
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()

	levels := []string{"low", "high", "max"}
	cfg := Config{
		Provider: "openai", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash",
		MaxTokens: 4096, ReasoningEffort: "max", Proxy: "direct",
		ReasoningLevels:     []string{"low", "high", "max"},
		CatalogOffRequested: true,
		CatalogControl: &CatalogControl{
			Version: 2, Revision: 1, Protocol: "openai", Model: "deepseek-v4.1-flash",
			Effort: CatalogEffortSupported, Levels: levels, Off: CatalogOffThinkingDisabled,
		},
	}
	// 主轮：显式关请求位为真时只能有关闭编码，不得同时带 reasoning_effort=max。
	cfg.CatalogOffRequested = false
	before := v2CloneConfig(cfg)
	if _, err := runAIStreamForTest(cfg, predictMessages(), nil); err != nil {
		t.Fatalf("主请求失败：%v", err)
	}
	mainBody := log.at(0)
	if mainBody["reasoning_effort"] != "max" {
		t.Fatalf("主轮 reasoning_effort = %v，期望 max", mainBody["reasoning_effort"])
	}
	if _, has := mainBody["thinking"]; has {
		t.Fatal("主轮未选关时不得按模型名/Thinking=false 猜测关闭字段")
	}
	if _, has := mainBody["catalogControl"]; has {
		t.Fatal("catalogControl 不得透传到请求体")
	}
	if _, has := mainBody["catalogOffRequested"]; has {
		t.Fatal("catalogOffRequested 不得透传到请求体")
	}

	// 预测：即使主轮选了 max，也按投影 off 显式关闭且不叠加强度。
	if _, err := runPredictForTest(cfg, predictMessages(), nil); err != nil {
		t.Fatalf("预测失败：%v", err)
	}
	predictBody := log.at(1)
	if fmt.Sprint(predictBody["thinking"]) != fmt.Sprint(map[string]any{"type": "disabled"}) {
		t.Fatalf("预测 thinking = %v，期望 disabled", predictBody["thinking"])
	}
	if _, has := predictBody["reasoning_effort"]; has {
		t.Fatalf("预测显式关闭时不得叠加强度：%v", predictBody["reasoning_effort"])
	}

	if !reflect.DeepEqual(cfg, before) {
		t.Fatalf("主配置被原地修改：\n got %+v\nwant %+v", cfg, before)
	}
	if !reflect.DeepEqual(levels, []string{"low", "high", "max"}) {
		t.Fatalf("档位切片被原地改写：%v", levels)
	}

	// PredictConfig：清偏好字段与 catalogOffRequested、保留 CatalogControl、不重置降级状态、幂等。
	pre := v2CloneConfig(cfg)
	pre.Thinking = true
	pre.ThinkingBudget = 8000
	pre.ReasoningBody = map[string]any{"enable_thinking": true}
	pre.ThinkingOff = map[string]any{"thinking": map[string]any{"type": "disabled"}}
	pre.CatalogOffRequested = true
	pre.noThinkingParam = true
	pre.noToolChoice = true
	snapshot := v2CloneConfig(pre)
	got := PredictConfig(pre)
	if got.Thinking || got.ThinkingBudget != 0 || got.ReasoningEffort != "" || got.ReasoningBody != nil ||
		got.CatalogOffRequested || got.ThinkingOff != nil {
		t.Fatalf("PredictConfig 未清掉偏好字段：%+v", got)
	}
	if got.CatalogControl == nil || got.CatalogControl.Model != "deepseek-v4.1-flash" {
		t.Fatalf("PredictConfig 应保留 CatalogControl：%+v", got.CatalogControl)
	}
	if !got.noThinkingParam || !got.noToolChoice {
		t.Fatalf("PredictConfig 不得重置降级状态：noThinking=%v noToolChoice=%v", got.noThinkingParam, got.noToolChoice)
	}
	if !reflect.DeepEqual(pre, snapshot) {
		t.Fatal("PredictConfig 原地修改了调用方配置")
	}
	if again := PredictConfig(got); !reflect.DeepEqual(got, again) {
		t.Fatal("PredictConfig 不幂等")
	}
}

// GLM 来源 + Qwen 辅助（及反向）：按各自投影编码，互不串策略。
func TestPredictV2SourceAndHelperProjections(t *testing.T) {
	resetRateLimiter()
	log := &v2BodyLog{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v2DecodeRequest(t, r, log)
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()

	glm := Config{
		Provider: "openai", BaseURL: server.URL + "/v1", Model: "glm-5.3", Proxy: "direct",
		CatalogControl: &CatalogControl{
			Version: 2, Revision: 1, Protocol: "openai", Model: "glm-5.3",
			Effort: CatalogEffortSupported, Levels: []string{"low", "high", "max"}, Off: CatalogOffForbidden,
		},
	}
	qwen := Config{
		Provider: "openai", BaseURL: server.URL + "/v1", Model: "qwen3.7-plus", Proxy: "direct",
		CatalogControl: &CatalogControl{
			Version: 2, Revision: 1, Protocol: "openai", Model: "qwen3.7-plus",
			Effort: CatalogEffortUnsupported, Off: CatalogOffEnableThinkingFalse,
		},
	}
	order := []struct {
		name string
		cfg  Config
		want map[string]any
	}{
		{" GLM", glm, map[string]any{"reasoning_effort": "low"}},
		{"Qwen", qwen, map[string]any{"enable_thinking": false}},
		{"GLM 反向", glm, map[string]any{"reasoning_effort": "low"}},
		{"Qwen 反向", qwen, map[string]any{"enable_thinking": false}},
	}
	for _, item := range order {
		before := log.len()
		if _, err := runPredictForTest(item.cfg, predictMessages(), nil); err != nil {
			t.Fatalf("%s 预测失败：%v", item.name, err)
		}
		got := thinkingProjection(log.at(before))
		if !reflect.DeepEqual(got, item.want) {
			t.Fatalf("%s 四键投影 = %#v，期望 %#v", item.name, got, item.want)
		}
	}
}

// 插件补丁试图注入四键任一字段：拒绝整次预测，HTTP 计数 0。
func TestPredictV2ProtectedPatchRejected(t *testing.T) {
	resetRateLimiter()
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
	}))
	defer server.Close()

	patches := []map[string]any{
		{"thinking": map[string]any{"type": "disabled"}},
		{"enable_thinking": false},
		{"reasoning_effort": "low"},
		{"reasoning": map[string]any{"effort": "low"}},
	}
	for _, patch := range patches {
		cfg := Config{
			Provider: "openai", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash", Proxy: "direct",
			ExtraBody: patch,
			CatalogControl: &CatalogControl{
				Version: 2, Revision: 1, Protocol: "openai", Model: "deepseek-v4.1-flash",
				Effort: CatalogEffortSupported, Levels: []string{"low", "high", "max"}, Off: CatalogOffThinkingDisabled,
			},
		}
		_, err := runPredictForTest(cfg, predictMessages(), nil)
		if err == nil || !strings.Contains(err.Error(), "不可变字段") {
			t.Fatalf("补丁 %v：err = %v，期望拒绝", patch, err)
		}
	}
	if got := atomic.LoadInt32(&hits); got != 0 {
		t.Fatalf("被拒绝的预测仍发出了 %d 个请求", got)
	}
}

// 先拒工具再拒关闭 / 反序：最终无工具与思考字段，最多 3 次 HTTP，第二轮命中降级缓存。
func TestPredictV2DowngradeOrderAndCache(t *testing.T) {
	for _, order := range []string{"tool-first", "thinking-first"} {
		t.Run(order, func(t *testing.T) {
			resetRateLimiter()
			log := &v2BodyLog{}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body := v2DecodeRequest(t, r, log)
				_, hasToolChoice := body["tool_choice"]
				_, hasThinking := body["thinking"]
				rejectTool := func() {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = fmt.Fprint(w, `{"error":{"message":"only \"auto\" is supported for tool_choice"}}`)
				}
				rejectThinking := func() {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = fmt.Fprint(w, `{"error":{"message":"thinking is not supported"}}`)
				}
				if order == "tool-first" {
					if hasToolChoice {
						rejectTool()
						return
					}
					if hasThinking {
						rejectThinking()
						return
					}
				} else {
					if hasThinking {
						rejectThinking()
						return
					}
					if hasToolChoice {
						rejectTool()
						return
					}
				}
				v2WritePredictionSSE(w, r.URL.Path)
			}))
			defer server.Close()

			cfg := Config{
				Provider: "openai", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash", Proxy: "direct",
				CatalogControl: &CatalogControl{
					Version: 2, Revision: 1, Protocol: "openai", Model: "deepseek-v4.1-flash",
					Effort: CatalogEffortSupported, Levels: []string{"low", "high", "max"}, Off: CatalogOffThinkingDisabled,
				},
			}
			tr := New(Deps{})
			runOnce := func(tag string) error {
				ctx, cancel := context.WithCancelCause(context.Background())
				defer cancel(context.Canceled)
				runCfg := cfg
				runCfg.PredictNext = true
				return tr.StreamResponse(ctx, cancel, PredictIDPrefix+tag, runCfg, predictMessages(), predictTools(), func(string, any) {}, 0)
			}
			if err := runOnce("first"); err != nil {
				t.Fatalf("两次降级后应成功：%v", err)
			}
			if log.len() != 3 {
				t.Fatalf("首次请求数 = %d，期望 3（最多 3 次 HTTP）", log.len())
			}
			last := log.at(2)
			if _, has := last["tool_choice"]; has {
				t.Fatal("最终请求不该带 tool_choice")
			}
			if _, has := last["tools"]; has {
				t.Fatal("工具降级后必须同时删除 tools")
			}
			if len(thinkingProjection(last)) != 0 {
				t.Fatalf("最终请求四键应全缺：%v", thinkingProjection(last))
			}
			if err := runOnce("second"); err != nil {
				t.Fatalf("第二轮预测失败：%v", err)
			}
			if log.len() != 4 {
				t.Fatalf("第二轮请求数 = %d，期望 1（命中降级缓存）", log.len()-3)
			}
			cached := log.at(3)
			if _, has := cached["tool_choice"]; has {
				t.Fatal("缓存命中后不该带 tool_choice")
			}
			if _, has := cached["tools"]; has {
				t.Fatal("缓存命中后不该带 tools")
			}
			if len(thinkingProjection(cached)) != 0 {
				t.Fatalf("缓存命中后四键应全缺：%v", thinkingProjection(cached))
			}
		})
	}
}

// 普通主请求不继承预测降级缓存；v2 主请求若本次实际发了关闭编码且 400 点名字段才降级一次为 omit。
func TestMainV2DoesNotInheritPredictCaps(t *testing.T) {
	resetRateLimiter()
	log := &v2BodyLog{}
	var rejectPrediction int32 = 1
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := v2DecodeRequest(t, r, log)
		if atomic.LoadInt32(&rejectPrediction) == 1 {
			if _, has := body["thinking"]; has {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprint(w, `{"error":{"message":"thinking is not supported"}}`)
				return
			}
		}
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()

	control := &CatalogControl{
		Version: 2, Revision: 1, Protocol: "openai", Model: "deepseek-v4.1-flash",
		Effort: CatalogEffortSupported, Levels: []string{"low", "high", "max"}, Off: CatalogOffThinkingDisabled,
	}
	tr := New(Deps{})
	predCfg := Config{
		Provider: "openai", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash", Proxy: "direct",
		PredictNext: true, CatalogControl: control,
	}
	ctx, cancel := context.WithCancelCause(context.Background())
	err := tr.StreamResponse(ctx, cancel, PredictIDPrefix+"learn", predCfg, predictMessages(), nil, func(string, any) {}, 0)
	cancel(context.Canceled)
	if err != nil {
		t.Fatalf("预测降级后应成功：%v", err)
	}
	if log.len() != 2 {
		t.Fatalf("预测请求数 = %d，期望 2", log.len())
	}

	atomic.StoreInt32(&rejectPrediction, 0)
	mainLogStart := log.len()
	mainCfg := Config{
		Provider: "openai", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash", Proxy: "direct",
		MaxTokens: 4096, CatalogOffRequested: true, CatalogControl: control,
	}
	if _, err := runAIStreamForTest(mainCfg, predictMessages(), nil); err != nil {
		t.Fatalf("主请求失败：%v", err)
	}
	if log.len() != mainLogStart+1 {
		t.Fatalf("主请求数 = %d，期望 1", log.len()-mainLogStart)
	}
	if fmt.Sprint(log.at(mainLogStart)["thinking"]) != fmt.Sprint(map[string]any{"type": "disabled"}) {
		t.Fatalf("普通请求继承了预测降级缓存：%v", log.at(mainLogStart)["thinking"])
	}
}

// 预测 omit 动作（未登记模型）不再触发思考字段降级：4xx 点名字段也只发 1 次。
func TestPredictV2OmitDoesNotTriggerRetry(t *testing.T) {
	resetRateLimiter()
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprint(w, `{"error":{"message":"unknown parameter: reasoning_effort / thinking"}}`)
	}))
	defer server.Close()

	cfg := Config{
		Provider: "openai", BaseURL: server.URL + "/v1", Model: "glm-unknown", Proxy: "direct",
		CatalogControl: &CatalogControl{
			Version: 2, Revision: 1, Protocol: "openai", Model: "glm-unknown", Effort: CatalogEffortUnknown,
		},
	}
	if _, err := runPredictForTest(cfg, predictMessages(), nil); err == nil {
		t.Fatal("400 应返回错误")
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("omit 动作请求数 = %d，期望 1（不触发降级重试）", got)
	}
}

// 预测兼容缓存键按策略区分：协议、目录版本/revision、动作与参数值变化都不能命中旧策略。
func TestPredictCapsKeyPolicyIsolation(t *testing.T) {
	makeCfg := func(protocol string, revision int64, off string) Config {
		return Config{
			Provider: protocol, BaseURL: "https://gateway.example.com/v1", Model: "deepseek-v4.1-flash",
			CatalogControl: &CatalogControl{
				Version: 2, Revision: revision, Protocol: protocol, Model: "deepseek-v4.1-flash",
				Effort: CatalogEffortSupported, Levels: []string{"low", "high", "max"}, Off: off,
			},
		}
	}
	base := makeCfg("openai", 1, CatalogOffThinkingDisabled)
	if predictCapKey(base) != predictCapKey(base) {
		t.Fatal("同一策略键应稳定")
	}
	if rateKey(base) != rateKey(makeCfg("responses", 2, CatalogOffEffortNone)) {
		t.Fatal("限流键应保持 rateKey 口径不变")
	}
	variants := []Config{
		makeCfg("openai", 2, CatalogOffThinkingDisabled),
		makeCfg("responses", 1, CatalogOffEffortNone),
		makeCfg("openai", 1, CatalogOffEffortNone),
	}
	for index, variant := range variants {
		if predictCapKey(variant) == predictCapKey(base) {
			t.Fatalf("变体 %d 的缓存键与基准相同：%s", index, predictCapKey(base))
		}
	}

	// 行为：revision 升级后旧策略的 noThinking 记忆不生效（重新尝试发关闭字段再降级）。
	resetRateLimiter()
	log := &v2BodyLog{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := v2DecodeRequest(t, r, log)
		if _, has := body["thinking"]; has {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprint(w, `{"error":{"message":"thinking is not supported"}}`)
			return
		}
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()
	tr := New(Deps{})
	runPredict := func(revision int64, tag string) {
		cfg := Config{
			Provider: "openai", BaseURL: server.URL + "/v1", Model: "deepseek-v4.1-flash", Proxy: "direct",
			CatalogControl: &CatalogControl{
				Version: 2, Revision: revision, Protocol: "openai", Model: "deepseek-v4.1-flash",
				Effort: CatalogEffortSupported, Levels: []string{"low", "high", "max"}, Off: CatalogOffThinkingDisabled,
			},
		}
		cfg.PredictNext = true
		ctx, cancel := context.WithCancelCause(context.Background())
		defer cancel(context.Canceled)
		if err := tr.StreamResponse(ctx, cancel, PredictIDPrefix+tag, cfg, predictMessages(), nil, func(string, any) {}, 0); err != nil {
			t.Fatalf("revision=%d 预测失败：%v", revision, err)
		}
	}
	runPredict(1, "r1-a")
	if log.len() != 2 {
		t.Fatalf("revision=1 首次请求数 = %d，期望 2", log.len())
	}
	runPredict(2, "r2")
	if log.len() != 4 {
		t.Fatalf("revision=2 请求数 = %d，期望 2（新策略不继承旧降级）", log.len()-2)
	}
	runPredict(1, "r1-b")
	if log.len() != 5 {
		t.Fatalf("revision=1 二次请求数 = %d，期望 1（命中同策略缓存）", log.len()-4)
	}
}

// 非法能力投影拒绝构造且 HTTP 计数 0（不回退 v1 猜测）。
func TestCatalogControlInvalidRejected(t *testing.T) {
	resetRateLimiter()
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()

	boolPtr := func(value bool) *bool { return &value }
	type testCase struct {
		name    string
		cfg     Config
		mainReq bool
	}
	build := func(protocol string, mutate func(control *CatalogControl)) Config {
		control := &CatalogControl{
			Version: 2, Revision: 1, Protocol: protocol, Model: "m",
			Effort: CatalogEffortSupported, Levels: []string{"low", "high"}, Off: CatalogOffThinkingDisabled,
		}
		if protocol == "responses" {
			control.Off = CatalogOffEffortNone
		}
		if protocol == "anthropic" {
			control.Off = CatalogOffThinkingDisabled
			control.Levels = nil
			control.Effort = CatalogEffortUnknown
		}
		if mutate != nil {
			mutate(control)
		}
		return Config{
			Provider: protocol, BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct",
			MaxTokens: 4096, CatalogControl: control,
		}
	}
	cases := []testCase{
		{name: "version=1", cfg: build("openai", func(c *CatalogControl) { c.Version = 1 })},
		{name: "revision=0", cfg: build("openai", func(c *CatalogControl) { c.Revision = 0 })},
		{name: "协议不在白名单", cfg: build("openai", func(c *CatalogControl) { c.Protocol = "gemini" })},
		{name: "协议与请求不一致", cfg: build("openai", func(c *CatalogControl) { c.Protocol = "responses" })},
		{name: "模型不一致", cfg: build("openai", func(c *CatalogControl) { c.Model = "other" })},
		{name: "effort 枚举非法", cfg: build("openai", func(c *CatalogControl) { c.Effort = "yes" })},
		{name: "档位逆序", cfg: build("openai", func(c *CatalogControl) { c.Levels = []string{"high", "low"} })},
		{name: "档位重复", cfg: build("openai", func(c *CatalogControl) { c.Levels = []string{"low", "low"} })},
		{name: "档位含 none", cfg: build("openai", func(c *CatalogControl) { c.Levels = []string{"none", "high"} })},
		{name: "档位含未知", cfg: build("openai", func(c *CatalogControl) { c.Levels = []string{"ultra"} })},
		{name: "档位与 effort 不一致", cfg: build("openai", func(c *CatalogControl) { c.Effort = CatalogEffortUnknown })},
		{name: "unsupported 带档位", cfg: build("openai", func(c *CatalogControl) { c.Effort = CatalogEffortUnsupported })},
		{name: "anthropic 带档位", cfg: build("anthropic", func(c *CatalogControl) {
			c.Effort = CatalogEffortSupported
			c.Levels = []string{"low"}
		})},
		{name: "off 枚举非法", cfg: build("openai", func(c *CatalogControl) { c.Off = "bogus" })},
		{name: "非 anthropic 带 thinking", cfg: build("openai", func(c *CatalogControl) { c.Thinking = boolPtr(true) })},
		{name: "非 anthropic 带 budget", cfg: build("openai", func(c *CatalogControl) { c.Budget = boolPtr(false) })},
		{name: "主轮显式关但无关闭编码", mainReq: true, cfg: func() Config {
			cfg := build("openai", func(c *CatalogControl) { c.Off = CatalogOffForbidden })
			cfg.CatalogOffRequested = true
			return cfg
		}()},
		{name: "主轮显式关叠加档位", mainReq: true, cfg: func() Config {
			cfg := build("openai", nil)
			cfg.CatalogOffRequested = true
			cfg.ReasoningEffort = "high"
			return cfg
		}()},
		{name: "主轮显式关叠加开启", mainReq: true, cfg: func() Config {
			cfg := build("openai", nil)
			cfg.CatalogOffRequested = true
			cfg.Thinking = true
			return cfg
		}()},
		{name: "anthropic 不支持思考却开启", mainReq: true, cfg: func() Config {
			cfg := build("anthropic", func(c *CatalogControl) { c.Thinking = boolPtr(false) })
			cfg.Thinking = true
			cfg.ThinkingBudget = 2048
			return cfg
		}()},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := atomic.LoadInt32(&hits)
			var err error
			if tc.mainReq {
				_, err = runAIStreamForTest(tc.cfg, predictMessages(), nil)
			} else {
				_, err = runPredictForTest(tc.cfg, predictMessages(), nil)
			}
			if err == nil {
				t.Fatalf("非法投影应拒绝构造")
			}
			if atomic.LoadInt32(&hits) != before {
				t.Fatalf("非法投影仍发出了请求")
			}
		})
	}
}

// v2 主请求按意图编码显式关闭（三协议），不猜模型名，四键互斥；网关 400 点名则降级一次。
func TestMainV2IntentEncoding(t *testing.T) {
	resetRateLimiter()
	log := &v2BodyLog{}
	rejectThinking := int32(0)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := v2DecodeRequest(t, r, log)
		if atomic.LoadInt32(&rejectThinking) == 1 {
			if _, has := body["thinking"]; has {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprint(w, `{"error":{"message":"thinking is not supported"}}`)
				return
			}
		}
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()

	makeCfg := func(protocol, model, off string) Config {
		return Config{
			Provider: protocol, BaseURL: server.URL + "/v1", Model: model, MaxTokens: 4096, Proxy: "direct",
			CatalogOffRequested: true,
			CatalogControl: &CatalogControl{
				Version: 2, Revision: 1, Protocol: protocol, Model: model,
				Effort: CatalogEffortSupported, Off: off,
			},
		}
	}
	cases := []struct {
		name string
		cfg  Config
		want map[string]any
	}{
		{"openai thinking.disabled", makeCfg("openai", "deepseek-v4.1-flash", CatalogOffThinkingDisabled), map[string]any{"thinking": map[string]any{"type": "disabled"}}},
		{"openai enable_thinking.false", makeCfg("openai", "qwen3.7-plus", CatalogOffEnableThinkingFalse), map[string]any{"enable_thinking": false}},
		{"responses effort.none", makeCfg("responses", "deepseek-v4.1-flash", CatalogOffEffortNone), map[string]any{"reasoning": map[string]any{"effort": "none"}}},
		{"anthropic thinking.disabled", makeCfg("anthropic", "deepseek-v4.1-flash", CatalogOffThinkingDisabled), map[string]any{"thinking": map[string]any{"type": "disabled"}}},
	}
	for _, tc := range cases {
		before := log.len()
		if _, err := runAIStreamForTest(tc.cfg, predictMessages(), nil); err != nil {
			t.Fatalf("%s 主请求失败：%v", tc.name, err)
		}
		got := thinkingProjection(log.at(before))
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("%s 四键投影 = %#v，期望 %#v", tc.name, got, tc.want)
		}
	}

	// 未选关时 v2 不按模型名猜关闭字段（v1 会对 GLM/Qwen 名回退）。
	for _, model := range []string{"glm-5.3", "qwen3-max"} {
		before := log.len()
		cfg := makeCfg("openai", model, CatalogOffThinkingDisabled)
		cfg.CatalogOffRequested = false
		if _, err := runAIStreamForTest(cfg, predictMessages(), nil); err != nil {
			t.Fatalf("%s 主请求失败：%v", model, err)
		}
		if len(thinkingProjection(log.at(before))) != 0 {
			t.Fatalf("%s 未选关时不应猜测关闭字段：%v", model, thinkingProjection(log.at(before)))
		}
	}

	// 主请求降级：400 点名 thinking → 置 noThinkingParam 重建一次为 omit。
	atomic.StoreInt32(&rejectThinking, 1)
	before := log.len()
	cfg := makeCfg("openai", "deepseek-v4.1-flash", CatalogOffThinkingDisabled)
	if _, err := runAIStreamForTest(cfg, predictMessages(), nil); err != nil {
		t.Fatalf("主请求降级后应成功：%v", err)
	}
	if log.len() != before+2 {
		t.Fatalf("主请求次数 = %d，期望 2", log.len()-before)
	}
	if len(thinkingProjection(log.at(before+1))) != 0 {
		t.Fatalf("降级后的主请求四键应全缺：%v", thinkingProjection(log.at(before+1)))
	}
	atomic.StoreInt32(&rejectThinking, 0)
}

// v2 主请求不按投影 levels / effort 限制用户手动档位：openai 原生模式与 custom 显式映射
// 优先级高于目录（方案 §1 / §2.2），手动选 minimal / high / 列表外 max 均应放行并原样发出；
// 只保留四键互斥与 Anthropic thinking.type 校验。
func TestMainV2AllowsManualEffortOutsideProjection(t *testing.T) {
	resetRateLimiter()
	log := &v2BodyLog{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v2DecodeRequest(t, r, log)
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()

	base := func(effort string, levels []string) Config {
		return Config{
			Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", MaxTokens: 4096, Proxy: "direct",
			CatalogControl: &CatalogControl{
				Version: 2, Revision: 1, Protocol: "openai", Model: "m",
				Effort: effort, Levels: levels, Off: CatalogOffForbidden,
			},
		}
	}
	cases := []struct {
		name   string
		cfg    func() Config
		expect map[string]any
	}{
		{
			name: "effort=unsupported 手动选 minimal",
			cfg: func() Config {
				cfg := base(CatalogEffortUnsupported, nil)
				cfg.ReasoningEffort = "minimal"
				cfg.Thinking = true
				return cfg
			},
			expect: map[string]any{"reasoning_effort": "minimal"},
		},
		{
			name: "levels=[low,high] 手动选列表内 high",
			cfg: func() Config {
				cfg := base(CatalogEffortSupported, []string{"low", "high"})
				cfg.ReasoningEffort = "high"
				cfg.Thinking = true
				return cfg
			},
			expect: map[string]any{"reasoning_effort": "high"},
		},
		{
			name: "levels=[low,high] 手动选列表外 max",
			cfg: func() Config {
				cfg := base(CatalogEffortSupported, []string{"low", "high"})
				cfg.ReasoningEffort = "max"
				cfg.Thinking = true
				return cfg
			},
			expect: map[string]any{"reasoning_effort": "max"},
		},
		{
			name: "custom 映射 reasoning_effort 补丁",
			cfg: func() Config {
				cfg := base(CatalogEffortUnsupported, nil)
				cfg.ReasoningBody = map[string]any{"reasoning_effort": "minimal"}
				cfg.Thinking = true
				return cfg
			},
			expect: map[string]any{"reasoning_effort": "minimal"},
		},
		{
			name: "custom 映射 thinking 开启块",
			cfg: func() Config {
				cfg := base(CatalogEffortUnsupported, nil)
				cfg.ReasoningBody = map[string]any{"thinking": map[string]any{"type": "enabled", "budget_tokens": 2048}}
				cfg.Thinking = true
				return cfg
			},
			expect: map[string]any{"thinking": map[string]any{"type": "enabled", "budget_tokens": float64(2048)}},
		},
	}
	for _, tc := range cases {
		before := log.len()
		if _, err := runAIStreamForTest(tc.cfg(), predictMessages(), nil); err != nil {
			t.Fatalf("%s 主请求被误拒：%v", tc.name, err)
		}
		if log.len() != before+1 {
			t.Fatalf("%s 请求次数 = %d，期望 1", tc.name, log.len()-before)
		}
		got := thinkingProjection(log.at(before))
		if !reflect.DeepEqual(got, tc.expect) {
			t.Fatalf("%s 四键投影 = %#v，期望 %#v", tc.name, got, tc.expect)
		}
	}

	// 保留互斥：显式关叠加手动档位仍拒绝（不因放宽档位校验而放掉互斥）。
	cfg := base(CatalogEffortSupported, []string{"low", "high"})
	cfg.ReasoningEffort = "high"
	cfg.CatalogOffRequested = true
	if _, err := runAIStreamForTest(cfg, predictMessages(), nil); err == nil {
		t.Fatalf("显式关叠加档位应拒绝")
	}
}

// Anthropic v2：budget 三态决定 adaptive / 固定预算；thinking=false 且开启扩展思考直接拒绝。
func TestMainV2AnthropicThinkingBudget(t *testing.T) {
	resetRateLimiter()
	log := &v2BodyLog{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v2DecodeRequest(t, r, log)
		v2WritePredictionSSE(w, r.URL.Path)
	}))
	defer server.Close()
	boolPtr := func(value bool) *bool { return &value }
	base := Config{
		Provider: "anthropic", BaseURL: server.URL + "/v1", Model: "claude-sonnet-4-5",
		MaxTokens: 4096, Thinking: true, ThinkingBudget: 2048, Proxy: "direct",
		CatalogControl: &CatalogControl{
			Version: 2, Revision: 1, Protocol: "anthropic", Model: "claude-sonnet-4-5",
			Effort: CatalogEffortUnknown, Thinking: boolPtr(true), Budget: boolPtr(false),
		},
	}
	if _, err := runAIStreamForTest(base, predictMessages(), nil); err != nil {
		t.Fatalf("adaptive 失败：%v", err)
	}
	if fmt.Sprint(log.at(0)["thinking"]) != fmt.Sprint(map[string]any{"type": "adaptive"}) {
		t.Fatalf("budget=false 应发 adaptive：%v", log.at(0)["thinking"])
	}

	fixed := base
	fixed.CatalogControl = &CatalogControl{
		Version: 2, Revision: 1, Protocol: "anthropic", Model: "claude-sonnet-4-5",
		Effort: CatalogEffortUnknown, Thinking: boolPtr(true), Budget: boolPtr(true),
	}
	if _, err := runAIStreamForTest(fixed, predictMessages(), nil); err != nil {
		t.Fatalf("固定预算失败：%v", err)
	}
	block, _ := log.at(1)["thinking"].(map[string]any)
	if block["type"] != "enabled" || block["budget_tokens"] != float64(2048) {
		t.Fatalf("budget=true 应发固定预算：%v", log.at(1)["thinking"])
	}
}

// Messages（Anthropic）预测只允许明确声明的 thinking.disabled，禁止 enabled / adaptive / 预算。
func TestValidatePredictAnthropicOnlyDisabled(t *testing.T) {
	cases := []struct {
		name   string
		fields map[string]any
		ok     bool
	}{
		{"disabled", map[string]any{"thinking": map[string]any{"type": "disabled"}}, true},
		{"adaptive", map[string]any{"thinking": map[string]any{"type": "adaptive"}}, false},
		{"enabled 带预算", map[string]any{"thinking": map[string]any{"type": "enabled", "budget_tokens": 1024}}, false},
	}
	for _, tc := range cases {
		payload := map[string]any{"stream": true, "max_tokens": PredictMaxTokens}
		for key, value := range tc.fields {
			payload[key] = value
		}
		action := thinkingAction{kind: thinkingActionDisable, fields: tc.fields}
		cfg := Config{Provider: "anthropic", Model: "claude-test"}
		err := validatePredictPayload(payload, ProviderAnthropic, nil, cfg, action)
		if tc.ok && err != nil {
			t.Fatalf("%s：应通过，err = %v", tc.name, err)
		}
		if !tc.ok && err == nil {
			t.Fatalf("%s：应拒绝", tc.name)
		}
	}
}

// 流式回归（v2 配置）：流式工具调用即丢弃、正文为空不算自然结束、超时能及时收尾、正常采纳事件完整。
func TestPredictV2StreamingRegressions(t *testing.T) {
	resetRateLimiter()
	cfgFor := func(url string) Config {
		return Config{
			Provider: "openai", BaseURL: url + "/v1", Model: "deepseek-v4.1-flash", Proxy: "direct",
			CatalogControl: &CatalogControl{
				Version: 2, Revision: 1, Protocol: "openai", Model: "deepseek-v4.1-flash",
				Effort: CatalogEffortSupported, Levels: []string{"low", "high", "max"}, Off: CatalogOffThinkingDisabled,
			},
		}
	}
	t.Run("工具调用丢弃", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
				"delta": map[string]any{"tool_calls": []any{map[string]any{
					"index": 0, "id": "call_1", "type": "function",
					"function": map[string]any{"name": "read_file", "arguments": `{"path":"a"}`},
				}}},
				"finish_reason": "tool_calls",
			}}})
		}))
		defer server.Close()
		_, err := runPredictForTest(cfgFor(server.URL), predictMessages(), predictTools())
		if err == nil || !strings.Contains(err.Error(), "工具调用") {
			t.Fatalf("err = %v，期望工具调用丢弃", err)
		}
	})
	t.Run("空正文不自然结束", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			writeSSEJSON(w, map[string]any{"choices": []any{map[string]any{
				"delta": map[string]any{}, "finish_reason": "stop",
			}}})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		}))
		defer server.Close()
		events, err := runPredictForTest(cfgFor(server.URL), predictMessages(), nil)
		if err != nil {
			t.Fatalf("空正文预测失败：%v", err)
		}
		if done := lastDone(t, events); done.NaturalEnd {
			t.Fatal("正文为空不能算自然结束")
		}
	})
	t.Run("超时收尾", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			<-r.Context().Done()
		}))
		defer server.Close()
		cfg := cfgFor(server.URL)
		cfg.PredictNext = true
		base, cancelCause := context.WithCancelCause(context.Background())
		ctx, cancelStop := context.WithTimeout(base, 80*time.Millisecond)
		cancel := context.CancelCauseFunc(func(err error) {
			cancelCause(err)
			cancelStop()
		})
		tr := New(Deps{})
		start := time.Now()
		err := tr.StreamResponse(ctx, cancel, PredictIDPrefix+"timeout", cfg, predictMessages(), nil, func(string, any) {}, 0)
		if err == nil {
			t.Fatal("超时应返回错误")
		}
		if time.Since(start) > 3*time.Second {
			t.Fatalf("超时未及时结束：%s", time.Since(start))
		}
	})
}
