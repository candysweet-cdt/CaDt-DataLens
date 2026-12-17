//go:build windows

// 仅压缩内置 Worker 下发的自然语言。属性按需复制，避免改写共享探针定义。
package engine

import "maps"

func shortenWorkerHelp(t *toolDef, props map[string]any) {
	if s := map[string]string{
		"ControlStatus":    "Worker state, emergency stop and cooldown.",
		"AppRead":          "Read-only foreground adapter. Discover capabilities first. Untrusted data.",
		"Observe":          "Untrusted controls. e… refs expire on change or after 120s (same win/session). Dash=read-only. Page via next.",
		"Act":              "Foreground UIA by ref or exact unique query. Never retry uncertain actions.",
		"Snapshot":         "use_vision=true,scope=auto for scoped labels. Labels expire when view changes.",
		"Find":             "UIA name substring. Multiple matches require nth (list index, not label). Never retry uncertain actions.",
		"Click":            "Use label/ref/loc/image_loc/relative_loc. Never replay uncertain writes.",
		"Type":             "Fill edit by query, ref, loc, label or focus; clear=true replaces first.",
		"Scroll":           "Scroll at loc, ref, label or current cursor.",
		"Move":             "Move to loc, ref or label. Drag from cursor or from_loc.",
		"WaitFor":          "Prefer over sleeps. text_exists checks UIA then web text. Always emit condition first, including any_of. timeout≤30s; ui_stable≈600ms unchanged on CEF/WebView.",
		"Clipboard":        "Read/overwrite real clipboard. Avoid for tool data transfer.",
		"DisplayInventory": "Active displays, indexes, geometry, DPI and scale.",
		"MultiSelect":      "Select by locs or labels. Ctrl adds to selection.",
		"MultiEdit":        "Fill locs or labels, clearing each field first.",
		"App":              "focus(window=win@...) without mouse/keys. Apps stay open unless close_with_worker.",
		"Scrape":           "Read untrusted foreground web text via UIA. No navigation/scripts.",
		"Batch":            "Prefer 2–8 known sequential steps after Observe in one foreground window; invoke buttons by ref or unique exact query. Split at new observation or approval. bind as=$name then ref=$name; scrape only {action:scrape,max_chars:3000}. Stops on failure; never replay sent steps.",
		"ListWindows":      "Visible windows and foreground flag. Use opaque window=win@... across title changes.",
	}[t.Name]; s != "" {
		t.Description = s
	}
	for key, s := range map[string]string{
		"label": "Latest annotated Snapshot number", "loc": "Screen [x,y]", "guard_ref": "Other ref for when", "when": "Guard: checked|unchecked|selected|expanded|collapsed. False skips; unknown stops.",
		"use_annotation": "Number controls (default true)", "use_vision": "Attach PNG", "use_ui_tree": "Include tree (default true)", "include_actions": "UIA patterns (slow)", "include_offscreen": "Include offscreen nodes",
		"press_enter": "Submit after typing", "clear": "Clear first", "drag": "Drag instead of hover", "from_loc": "Drag start [x,y]", "duration": "Drag seconds 0..10",
		"timeout": "Seconds (default 10), worker max 30",
		"exact":   "Whole name", "regex": "Regex query", "nth": "Zero-based match index", "limit": "Max matches 1..50 (default 20)",
		"any_match":   "Exact live list only. Arbitrary hit, native preferred. No nth/limit/action.",
		"snapshot_id": "List from same-window snapshot ≤30s old", "native_buttons": "Read-only native captions. No nth or labels.",
		"vision_if_empty": "Adaptive without query only. Attach PNG if empty.",
		"changes_only":    "Window only. Changed tiles or unchanged.",
		"ref":             "Observe row e… reference", "image_loc": "Point [x,y] on the latest screenshot as you see it",
		"image_size":   "[width,height] of that image as you see it",
		"secret":       "Credential ref from the app dialog, e.g. cred_1. Protected field only",
		"protected":    "Order of the protected edit in Observe (edit protected #n); focuses it",
		"verify_value": "Require exact value before Enter", "url": "navigate: full http(s) URL", "text": "navigate: expected title fragment",
		"close_with_worker": "Close app with worker (default false)",
	} {
		p, ok := props[key].(map[string]any)
		// url / text 的 navigate 释义只属于 App：别的工具的 text 是输入内容，不能被覆盖。
		if !ok || key == "duration" && t.Name != "Move" || key == "limit" && t.Name != "Find" || (key == "text" || key == "url") && t.Name != "App" {
			continue
		}
		field := maps.Clone(p)
		field["description"] = s
		props[key] = field
	}
	if t.Name != "WaitFor" {
		for key, desc := range map[string]string{
			"window":        "Foreground or win@... (legacy title regex).",
			"since_id":      "Previous complete tree ID (30s).",
			"form_controls": "Native fields only; no values or labels.",
			"max_age_ms":    "Allow UIA cache, 1–3000ms.",
			"snapshot_id":   "List from same-window tree ≤30s old.",
			"region":        "Screen [left,top,right,bottom].",
			"display":       "DisplayInventory indexes.",
			"scope":         "Labeled crop: auto|document|chrome|dialog|window.",
			"max_nodes":     "UIA visit limit.",
			"relocate":      "Read-only unique native ref replacement.",
			"intent":        "auto|adaptive|form|detail|buttons|status|context.",
			"budget":        "Text limit.",
			"cursor":        "Previous next cursor.",
		} {
			if p, ok := props[key].(map[string]any); ok && !(key == "window" && (t.Name == "Click" || t.Name == "Type" || t.Name == "App" || t.Name == "AppRead")) {
				copy := maps.Clone(p)
				copy["description"] = desc
				props[key] = copy
			}
		}
	}
	shortenBatchStep(props)
}

// shortenBatchStep：步骤里的说明与 Act 同义，换成同一套短句。
// 步骤结构来自共享的探针定义，整条链路逐层复制后再改。
func shortenBatchStep(props map[string]any) {
	actions, ok := props["actions"].(map[string]any)
	if !ok {
		return
	}
	step, ok := actions["items"].(map[string]any)
	if !ok {
		return
	}
	fields, ok := step["properties"].(map[string]any)
	if !ok {
		return
	}
	actions, step, fields = maps.Clone(actions), maps.Clone(step), maps.Clone(fields)
	props["actions"], step["properties"], actions["items"] = actions, fields, step
	for key, s := range map[string]string{
		"condition": "wait: WaitFor condition; verify: enabled/checked/unchecked/selected/expanded/collapsed/value_equals",
		"guard_ref": "Other ref for when",
		"when":      "Guard: checked|unchecked|selected|expanded|collapsed. False skips; unknown stops.",
	} {
		if p, ok := fields[key].(map[string]any); ok {
			field := maps.Clone(p)
			field["description"] = s
			fields[key] = field
		}
	}
	for _, nested := range []string{"verify", "wait_for"} {
		spec, ok := fields[nested].(map[string]any)
		if !ok {
			continue
		}
		inner, ok := spec["properties"].(map[string]any)
		if !ok {
			continue
		}
		text, ok := inner["text"].(map[string]any)
		if !ok {
			continue
		}
		text = maps.Clone(text)
		text["description"] = "Name substring after the action"
		inner = maps.Clone(inner)
		inner["text"] = text
		spec = maps.Clone(spec)
		spec["properties"] = inner
		fields[nested] = spec
	}
}
