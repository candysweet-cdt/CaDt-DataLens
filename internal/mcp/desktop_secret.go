// desktop_secret.go：桌面控制期间由宿主保管的凭据。
// 用户在界面里安全输入的密码只存在宿主内存，经管道下发给 Worker，模型只拿到引用。
// 退出控制、换会话或超时即清除；不落盘、不写日志、不进会话记录。
// Worker 空闲 60 秒就会退出，内存随之清空，所以每次启动后都要重新下发。
package mcp

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const (
	desktopSecretTTL = 15 * time.Minute
	desktopSecretMax = 8
)

type desktopSecret struct {
	ref, label, value string
	expires           time.Time
}

var (
	errDesktopSecretOwner  = errors.New("请先进入桌面控制模式，再提供凭据")
	errDesktopSecretValue  = errors.New("凭据内容为空或过长（上限 1024 字节）")
	errDesktopSecretFull   = errors.New("本次控制最多保管 8 条凭据")
	errDesktopSecretRef    = errors.New("凭据引用只能是 cred_ 加数字")
	errDesktopSecretAction = errors.New("未知的凭据操作")
	desktopSecretName      = regexp.MustCompile(`^cred_[1-9][0-9]{0,3}$`)
)

func liveDesktopSecrets(list []desktopSecret, now time.Time) []desktopSecret {
	out := list[:0]
	for _, item := range list {
		if now.Before(item.expires) {
			out = append(out, item)
		}
	}
	return out
}

func desktopSecretUsed(list []desktopSecret, ref string) bool {
	for _, item := range list {
		if item.ref == ref {
			return true
		}
	}
	return false
}

func upsertDesktopSecret(list []desktopSecret, item desktopSecret) []desktopSecret {
	for i := range list {
		if list[i].ref == item.ref {
			list[i] = item
			return list
		}
	}
	return append(list, item)
}

func removeDesktopSecret(list []desktopSecret, ref string) []desktopSecret {
	if ref == "" {
		return nil
	}
	out := list[:0]
	for _, item := range list {
		if item.ref != ref {
			out = append(out, item)
		}
	}
	return out
}

// desktopSecretCatalog 只列引用与用途，绝不带值。
func desktopSecretCatalog(list []desktopSecret, now time.Time) []string {
	var out []string
	for _, item := range liveDesktopSecrets(list, now) {
		if item.label != "" {
			out = append(out, item.ref+"("+item.label+")")
		} else {
			out = append(out, item.ref)
		}
	}
	return out
}

// MCPDesktopSecret 保管或撤回当前控制会话的凭据，返回可用引用清单（只含引用与用途）。
// action=set 新增或更新一条，ref 可省略（自动编号）；action=clear 撤回，ref 为空时全部撤回。
// 只有持有控制权的会话可以操作：换会话后旧会话的凭据不会带过去。
// value 是明文：只进宿主内存和通往 Worker 的管道。调用方不得把它写进会话记录、日志或工具参数；
// Wails 的 Debug 级绑定日志会带实参，本应用不开启那一级日志。
func (c *Client) MCPDesktopSecret(owner, action, ref, label, value string) ([]string, error) {
	m := c.manager()
	if m == nil {
		return nil, errors.New("MCP 客户端未启用")
	}
	m.mu.Lock()
	e := m.servers["windows"]
	m.mu.Unlock()
	if e == nil || e.worker == nil {
		return nil, errors.New("桌面控制未启用")
	}
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	m.expireDesktopLease(e)
	if strings.TrimSpace(owner) == "" || w.owner != owner {
		return nil, errDesktopSecretOwner
	}
	now := time.Now()
	w.secrets = liveDesktopSecrets(w.secrets, now)
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "set":
		if value == "" || len(value) > 1024 || strings.ContainsRune(value, 0) {
			return nil, errDesktopSecretValue
		}
		label = strings.TrimSpace(label)
		if runes := []rune(label); len(runes) > 40 {
			label = string(runes[:40])
		}
		ref = strings.TrimSpace(ref)
		if ref == "" {
			// 引用形如 cred_1，与 Worker 端的校验一致（最多四位数）。
			for w.secretSerial < 9999 {
				w.secretSerial++
				ref = fmt.Sprintf("cred_%d", w.secretSerial)
				if !desktopSecretUsed(w.secrets, ref) {
					break
				}
			}
			if desktopSecretUsed(w.secrets, ref) {
				return nil, errDesktopSecretFull // 四位数用完了，不覆盖已有的凭据
			}
		} else if !desktopSecretName.MatchString(ref) {
			return nil, errDesktopSecretRef
		}
		// 新增不能超过上限；更新已有的一条不受限。Worker 对超限清单整条拒收，宿主不能先记下。
		if !desktopSecretUsed(w.secrets, ref) && len(w.secrets) >= desktopSecretMax {
			return nil, errDesktopSecretFull
		}
		w.secretOwner = owner
		w.secrets = upsertDesktopSecret(w.secrets, desktopSecret{ref: ref, label: label, value: value, expires: now.Add(desktopSecretTTL)})
	case "clear":
		w.secrets = removeDesktopSecret(w.secrets, strings.TrimSpace(ref))
		if len(w.secrets) == 0 {
			w.secretOwner = ""
		}
	default:
		return nil, errDesktopSecretAction
	}
	m.pushDesktopSecrets(e, w.secretOwner)
	return desktopSecretCatalog(w.secrets, now), nil
}

// desktopSecretPayload 是下发清单的可检查形态，测试据此核对换会话不继承。
// 没有归属会话时是清空指令：Worker 可能仍在待机，必须让它忘掉手里的凭据；这条指令里不带任何条目。
func desktopSecretPayload(list []desktopSecret, owner string, now time.Time) map[string]any {
	items := make([]map[string]string, 0, len(list))
	if owner == "" {
		return map[string]any{"owner": "", "action": "clear", "items": items}
	}
	for _, item := range liveDesktopSecrets(list, now) {
		items = append(items, map[string]string{"ref": item.ref, "label": item.label, "value": item.value})
	}
	return map[string]any{"owner": owner, "action": "replace", "items": items}
}

// pushDesktopSecrets 把当前清单整体下发给 Worker。调用方持有 serial、不持有 Manager.mu。
// 明文只经管道；失败时不记录传输层返回的内容，只说明失败的类型。
func (m *Manager) pushDesktopSecrets(e *mcpServerEntry, owner string) {
	m.mu.Lock()
	client := e.client
	m.mu.Unlock()
	if client == nil {
		return
	}
	st, ok := client.transport.(*stdioTransport)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := st.notify(ctx, "notifications/cadt/desktopSecrets", desktopSecretPayload(e.worker.secrets, owner, time.Now())); err != nil {
		m.deps.logf("warn", "桌面凭据下发失败（%T），本次控制内的凭据写入可能失败", err)
	}
}

// desktopPolicyPayload 把当前权限档折算成 Worker 的凭据策略：
// 只有 edit 档仍要求密码走凭据通道；auto / full 档按普通文本输入处理。
func desktopPolicyPayload(scope string) map[string]any {
	return map[string]any{"secretOnly": strings.EqualFold(strings.TrimSpace(scope), "edit")}
}

// pushDesktopPolicy 在每次桌面工具调用前把当前策略告知 Worker（空的 scope 不发送，沿用 Worker 现有策略）。
// 通知按管道顺序先于随后的 tools/call，Worker 在扫描协程里同步落库。
func (m *Manager) pushDesktopPolicy(e *mcpServerEntry, scope string) {
	if strings.TrimSpace(scope) == "" {
		return
	}
	m.mu.Lock()
	client := e.client
	m.mu.Unlock()
	if client == nil {
		return
	}
	st, ok := client.transport.(*stdioTransport)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := st.notify(ctx, "notifications/cadt/desktopPolicy", desktopPolicyPayload(scope)); err != nil {
		m.deps.logf("warn", "桌面权限档下发失败（%T），本次调用沿用之前的凭据策略", err)
	}
}
