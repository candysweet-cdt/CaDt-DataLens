package aitransport

// ws_v2.go：通用 Responses WS 的协议声明、缓存亲和与回合内重连提示。
// 不共享父子会话的缓存键；路由提示不是检查点，不允许跨连接恢复 previous_response_id。
import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	wsV2Beta          = "responses_websockets=2026-02-06"
	wsTurnStateHeader = "X-Codex-Turn-State"
)

type wsV2Routing struct {
	salt  string
	mu    sync.Mutex
	hints map[string]wsTurnHint
}

type wsTurnHint struct {
	value   string
	expires time.Time
}

func (v *wsV2Routing) prepare(h http.Header, body map[string]any, identity string) {
	// 使用不含本地 ID 的 UUID 形态标识。连接键已经覆盖账号、鉴权、端点、代理、会话与用途。
	d := wsDigest([]string{v.salt, identity})
	id := d[:8] + "-" + d[8:12] + "-4" + d[13:16] + "-8" + d[17:20] + "-" + d[20:32]
	for name, value := range map[string]string{
		"OpenAI-Beta":         wsV2Beta,
		"session_id":          id,
		"X-Client-Request-Id": id,
	} {
		if _, explicit := h[http.CanonicalHeaderKey(name)]; !explicit {
			h.Set(name, value)
		}
	}
	// 不复制自定义头的值进请求体。禁止把认证字段、私有路由提示或本地 ID 带入 input。
	if h.Get("session_id") == id {
		body["prompt_cache_key"] = id
	}
	body["store"] = false
	// WS 本身就是流，不下发 HTTP 专用开关，也不在能力未知的网关上另发预热帧。
	delete(body, "stream")
	delete(body, "background")
	if _, ok := body["tools"]; !ok {
		body["tools"] = []any{}
	}
}

// 前端的 session#baseRound-roundNo 只用于限定 turn-state，不参与池键。
// 新回合首步不带历史提示；格式不明、显式覆盖或用户选择其他协议时不学习。
func (v *wsV2Routing) attach(h http.Header, identity, session, request string) string {
	if _, explicit := h[wsTurnStateHeader]; explicit || h.Get("OpenAI-Beta") != wsV2Beta {
		return ""
	}
	suffix, ok := strings.CutPrefix(request, session+"#")
	if !ok {
		return ""
	}
	base, step, ok := strings.Cut(suffix, "-")
	turn, e1 := strconv.ParseUint(base, 10, 64)
	n, e2 := strconv.ParseUint(step, 10, 64)
	if !ok || e1 != nil || e2 != nil || turn == 0 || n == 0 {
		return ""
	}
	key := wsDigest([]string{identity, base})
	v.mu.Lock()
	defer v.mu.Unlock()
	if hint, found := v.hints[key]; found {
		if n == 1 || !time.Now().Before(hint.expires) {
			delete(v.hints, key)
		} else {
			h.Set(wsTurnStateHeader, hint.value)
		}
	}
	return key
}

// 路由提示是对端不透明数据。仅同一身份的 WS 握手可用，限长、限时，不写日志或 HTTP 请求。
func (v *wsV2Routing) learn(key, value string) {
	if key == "" || value == "" || len(value) > 2048 {
		return
	}
	for _, r := range value {
		if r < 0x21 || r > 0x7e {
			return
		}
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	now := time.Now()
	if v.hints == nil {
		v.hints = make(map[string]wsTurnHint)
	}
	if now.Before(v.hints[key].expires) {
		return
	}
	if len(v.hints) >= 128 {
		var oldest string
		for k, h := range v.hints {
			if oldest == "" || h.expires.Before(v.hints[oldest].expires) {
				oldest = k
			}
		}
		delete(v.hints, oldest)
	}
	v.hints[key] = wsTurnHint{value, now.Add(10 * time.Minute)}
}

func (v *wsV2Routing) learnMetadata(key string, data []byte) {
	var ev struct {
		Headers map[string]json.RawMessage `json:"headers"`
	}
	if json.Unmarshal(data, &ev) != nil {
		return
	}
	for k, b := range ev.Headers {
		if strings.EqualFold(k, wsTurnStateHeader) {
			var value string
			if json.Unmarshal(b, &value) == nil {
				v.learn(key, value)
			}
			return
		}
	}
}
