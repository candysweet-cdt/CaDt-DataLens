//go:build windows

package engine

// 内置 Worker 的扩展参数独立于探针兼容协议，避免对 Python 配置产生影响。
func extendDesktopSchema(t *toolDef, p map[string]any) {
	if supportsAfter(t.Name) {
		p["after"] = map[string]any{"description": "none|auto|controls|changes|form|document|vision or wait+observe (verify needs wait), 100..5000ms", "anyOf": []any{map[string]any{"type": "string"}, objSchema(map[string]any{
			"wait": map[string]any{"type": "string", "description": "ui_stable|document_ready|text_exists|element_appeared|element_disappeared|content_changed"},
			"text": map[string]any{"type": "string"}, "observe": map[string]any{"type": "string"}, "timeout_ms": map[string]any{"type": "integer"},
		}, nil)}}
	}
	// 动作工具统一的落点写法：Observe 引用，或直接在模型看到的截图上指点位。
	// 滚动与移动只需要引用；按图指点位给点击和输入。
	switch t.Name {
	case "Click", "Type", "Scroll", "Move":
		p["ref"] = strProp("Observe row reference (e…): targets its center.")
	}
	if t.Name == "Click" || t.Name == "Type" {
		p["image_loc"] = arrayProp("Point on the model-visible screenshot.", "integer")
		p["image_size"] = arrayProp("Model-visible image [width,height].", "integer")
		p["shot"] = intProp("For image_loc: shot number; defaults to latest.")
		p["relative_loc"] = map[string]any{
			"type": "array", "minItems": 2, "maxItems": 2,
			"items":       map[string]any{"type": "integer", "minimum": 0, "maximum": 999},
			"description": "[x,y] on the exact window image; requires shot_ref.",
		}
		p["shot_ref"] = strProp("Fresh shot_ref from that window image; only with relative_loc.")
	}
	switch t.Name {
	case "App":
		p["window"] = strProp("focus: ListWindows win@...")
		p["url"] = strProp("navigate only: full http(s) URL.")
		p["text"] = strProp("navigate only: expected page title fragment.")
	case "Click":
		p["window"] = strProp("win@... guards the foreground. Title regex only with window-relative loc.")
	case "Snapshot":
		p["scope"] = strProp("With use_vision=true return a bounded labeled crop: auto (document/dialog before chrome), document, chrome, dialog, or window. Click only issued labels.")
	case "WaitFor":
		t.Description = "Wait via events and polling. text_exists checks UIA names and foreground web document by default. Prefer over fixed sleeps."
		p["condition"] = strProp(conditions + "; ui_stable: CEF/WebView≈600ms unchanged; prefer text_exists/document_ready")
		p["source"] = strProp("auto | uia | document")
		p["use_dom"] = boolProp("Prefer document for text_exists")
		p["any_of"] = map[string]any{"type": "array", "maxItems": 5, "description": "Example: {\"condition\":\"any_of\",\"any_of\":[{\"condition\":\"text_exists\",\"text\":\"OK\"}]}",
			"items": objSchema(map[string]any{"condition": strProp("Same conditions except any_of"), "text": strProp("substring"), "window_name": strProp("title"), "source": strProp("text source")}, []string{"condition"})}
	case "Type":
		p["window"] = strProp("Optional win@... guard; window must already be in foreground.")
		p["query"] = strProp("Exact unique foreground edit name; instead of loc/label, focuses before typing")
		p["verify_value"] = boolProp("Require exact value before Enter. Never use with passwords.")
		p["secret"] = strProp("Credential reference supplied via the app's secure credential dialog, e.g. cred_1. Fills a protected field only.")
		p["protected"] = intProp("1-based order of the protected edit in Observe rows (edit protected #n); focuses that field.")
	case "Find":
		p["role"] = strProp("Optional UIA role for live lookup, e.g. button")
	case "Scroll":
		p["mode"] = strProp("until_visible: stop when target appears or scrolling stalls")
		p["target"] = strProp("UIA name substring")
		p["max_scrolls"] = intProp("1..10, default 5")
	case "Batch":
		t.Description = "1–8 steps in one foreground window. Supports semantic actions, click, wait (max 5s), scrape, and bind (as=$name, use ref=$name later). Stops on failure; never replay completed writes."
		flow := stepSchema()
		fields := flow["properties"].(map[string]any)
		fields["action"] = strProp("invoke|click|set_value|check|uncheck|select|expand|collapse|verify|wait|scrape|bind")
		fields["as"] = strProp("bind a unique query to $name")
		fields["max_chars"] = intProp("scrape: 1..8000")
		fields["timeout"] = numProp("wait seconds, max 5")
		fields["source"] = strProp("wait only: auto|uia|document")
		fields["condition"] = strProp("wait: same-window WaitFor condition; verify: enabled/checked/unchecked/selected/expanded/collapsed/value_equals")
		fields["any_of"] = map[string]any{"type": "array", "items": map[string]any{"type": "object"}}
		delete(flow, "oneOf")
		p["actions"] = map[string]any{"type": "array", "items": flow, "minItems": 1, "maxItems": 8}
	}
}
