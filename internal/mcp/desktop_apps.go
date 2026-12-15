package mcp

// Desktop application policy is local to this installation. Both the settings
// dialog and the optional "remember" on an approved action use this writer;
// stale settings must not undo a concurrent deny or a newly approved app.
import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"datalens/internal/atomfile"
	"desktopprobe/apppolicy"
)

var desktopAppMu sync.Mutex

type appRequestKey struct{}

func (d Deps) desktopAppPath() string {
	if d.ConfigDir == nil {
		return ""
	}
	dir := d.ConfigDir()
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "desktop-apps.json")
}

func readAppRules(path string) (apppolicy.Rules, error) {
	if path == "" {
		return apppolicy.Rules{}, errors.New("桌面应用权限目录不可用")
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return apppolicy.Defaults(), nil
	}
	var r apppolicy.Rules
	if err != nil || len(data) > 1<<20 || json.Unmarshal(data, &r) != nil || r.Check() != nil {
		return apppolicy.Rules{}, errors.New("无法读取桌面应用名单，已暂停应用操作。请检查 desktop-apps.json")
	}
	return r, nil
}

func saveAppRules(path string, requested apppolicy.Rules, add string) (apppolicy.Rules, error) {
	desktopAppMu.Lock()
	defer desktopAppMu.Unlock()
	current, err := readAppRules(path)
	if err != nil {
		return current, err
	}
	if current.Revision != requested.Revision {
		return current, errors.New("应用名单已更新，请重新打开后核对")
	}
	if add != "" {
		if current.Verdict(add, false) != apppolicy.Confirm {
			return current, errors.New("应用已被拦截或不符合加入条件")
		}
		requested = current
		requested.Allow = append(requested.Allow, add)
	}
	if err := requested.Check(); err != nil {
		return current, err
	}
	requested.Revision++
	data, err := json.MarshalIndent(requested, "", "  ")
	if err != nil {
		return current, err
	}
	if err = atomfile.WriteFileAtomicMode(path, data, 0o600); err != nil {
		return current, fmt.Errorf("保存应用名单失败：%w", err)
	}
	return requested, nil
}

// MCPDesktopApps returns the actual defaults until they are explicitly edited.
// Saving two empty lists intentionally disables all implicit per-app grants.
func (c *Client) MCPDesktopApps(action, data string) (apppolicy.Rules, error) {
	path := c.deps.desktopAppPath()
	switch action {
	case "read":
		return readAppRules(path)
	case "defaults":
		return apppolicy.Defaults(), nil
	case "save":
		var r apppolicy.Rules
		if len(data) > 1<<20 || json.Unmarshal([]byte(data), &r) != nil {
			return r, errors.New("无效的应用名单")
		}
		return saveAppRules(path, r, "")
	}
	return apppolicy.Rules{}, errors.New("未知应用名单操作")
}

type desktopDecision struct {
	Action string `json:"action"`
	Token  string `json:"token"`
	Add    bool   `json:"add"`
}

func desktopAppContext(ctx context.Context, d Deps, args json.RawMessage, owner, scope string) (context.Context, desktopDecision, error) {
	var fields map[string]json.RawMessage
	var choice desktopDecision
	if json.Unmarshal(args, &fields) != nil {
		return ctx, choice, errors.New("无效的桌面工具参数")
	}
	if raw := fields["__cadtDesktopReview"]; raw != nil {
		if json.Unmarshal(raw, &choice) != nil || len(choice.Action) > 512 || len(choice.Token) > 128 || (choice.Add && choice.Token == "") {
			return ctx, choice, errors.New("无效的桌面审批信息")
		}
	}
	rules := apppolicy.Defaults()
	if d.ConfigDir != nil {
		var err error
		rules, err = readAppRules(d.desktopAppPath())
		if err != nil {
			return ctx, choice, err
		}
	}
	req := &apppolicy.Request{Owner: owner, Rules: rules, Action: choice.Action, Token: choice.Token, Full: scope == "full"}
	return context.WithValue(ctx, appRequestKey{}, req), choice, nil
}

func (m *Manager) rememberDesktopApp(ctx context.Context, e *mcpServerEntry, client *mcpClient, result *CallResult) {
	req, _ := ctx.Value(appRequestKey{}).(*apppolicy.Request)
	var err error
	if req == nil || req.Token == "" || result == nil {
		return
	}
	if result.IsError || result.confirmedApp == "" {
		result.AppStatus = "未加入白名单：操作失败或应用身份未确认。"
		return
	}
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	m.mu.Lock()
	live := e.client == client && w.owner == req.Owner && m.servers[e.name] == e
	m.mu.Unlock()
	if !live || ctx.Err() != nil {
		err = errors.New("控制会话已结束")
	} else {
		_, err = saveAppRules(m.deps.desktopAppPath(), req.Rules, result.confirmedApp)
	}
	if err != nil {
		result.AppStatus = "本次已执行，但未加入白名单：" + err.Error()
		return
	}
	result.AppStatus = "已加入白名单：" + strings.TrimSpace(filepath.Base(result.confirmedApp))
	result.AppSaved = true
}
