//go:build windows

package engine

// secret.go：宿主保管并下发的凭据。模型只拿到引用（cred_1），明文只经宿主到 Worker 的管道，
// 不进工具参数、会话记录和模型上下文。凭据只能写入受保护的密码框：目标不是密码框就拒绝，
// 防止把密码填进验证码、搜索框一类的地方。
// 「密码只走凭据」的强制规则只在宿主下发的 edit 档生效（relaxedSecretMode=false）；
// auto / full 档不强制凭据通道，明文与 protected 定位按普通输入处理。

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const secretLifetime = 15 * time.Minute

var secretRefName = regexp.MustCompile(`^cred_[1-9][0-9]{0,3}$`)

type secretItem struct {
	label, value string
	expires      time.Time
}

type secretStore struct {
	mu    sync.Mutex
	owner string
	items map[string]secretItem
}

// secrets 只存在于 Worker 进程内存：空闲回收后自然清空，宿主在每次启动后重新下发。
var secrets secretStore

// errSecretShape 表示宿主发来的指令不合规。文案里绝不带参数内容。
var errSecretShape = errors.New("凭据指令无效")

func (s *secretStore) apply(raw json.RawMessage) error {
	var msg struct {
		Owner  string `json:"owner"`
		Action string `json:"action"` // replace：整体替换为本次清单；clear：全部清空
		Items  []struct {
			Ref   string `json:"ref"`
			Label string `json:"label"`
			Value string `json:"value"`
		} `json:"items"`
	}
	if json.Unmarshal(raw, &msg) != nil {
		return errSecretShape
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if msg.Action == "clear" {
		s.owner, s.items = "", nil
		return nil
	}
	// 空清单等价于清空：用户撤回凭据时宿主就是这样下发的。
	if msg.Action != "replace" || len(msg.Items) > 8 {
		return errSecretShape
	}
	items := map[string]secretItem{}
	now := time.Now()
	for _, item := range msg.Items {
		if !secretRefName.MatchString(item.Ref) || item.Value == "" || len(item.Value) > 1024 || strings.ContainsRune(item.Value, 0) {
			return errSecretShape
		}
		items[item.Ref] = secretItem{label: truncate(strings.TrimSpace(item.Label), 40), value: item.Value, expires: now.Add(secretLifetime)}
	}
	s.owner, s.items = strings.TrimSpace(msg.Owner), items
	return nil
}

func (s *secretStore) lookup(ref string) (secretItem, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	item, ok := s.items[ref]
	if !ok || time.Now().After(item.expires) {
		return secretItem{}, false
	}
	return item, true
}

func (s *secretStore) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, item := range s.items {
		if time.Now().Before(item.expires) {
			n++
		}
	}
	return n
}

// catalog 只列引用与用途，不含值。
func (s *secretStore) catalog() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var refs []string
	for ref, item := range s.items {
		if time.Now().Before(item.expires) {
			refs = append(refs, ref)
			if item.label != "" {
				refs[len(refs)-1] += "(" + item.label + ")"
			}
		}
	}
	return strings.Join(refs, ", ")
}

const (
	writeSecret = "secret"
	writeText   = "text"
)

// relaxedSecretMode：宿主告知当前权限档为 auto / full 时为 true（不强制凭据通道）；
// 缺省 false，即 edit 档口径（宿主未下发策略的旧路径保持原行为）。
var relaxedSecretMode atomic.Bool

// applyPolicy 处理宿主下发的权限档策略通知。
func (s *secretStore) applyPolicy(raw json.RawMessage) error {
	var msg struct {
		SecretOnly *bool `json:"secretOnly"`
	}
	if json.Unmarshal(raw, &msg) != nil || msg.SecretOnly == nil {
		return errSecretShape
	}
	relaxedSecretMode.Store(!*msg.SecretOnly)
	return nil
}

// secretAllowed 决定一次写入是否成立。
//   - 凭据：目标必须是确认过的密码框，读不到受保护属性同样拒绝。
//   - 明文：edit 档下用户提供过凭据后密码框不再接受明文；auto / full 档不拦。
func secretAllowed(mode string, targetPassword, known bool, offered int) error {
	if mode == writeSecret {
		if !known || !targetPassword {
			return errors.New("凭据只能写入受保护的密码框；当前目标不是密码框，未写入。请用 Observe 找到标记 protected 的输入框，再用 Type(secret=引用, protected=序号) 写入")
		}
		return nil
	}
	if targetPassword && offered > 0 && !relaxedSecretMode.Load() {
		return fmt.Errorf("密码框不接受明文 text；请改用 secret=引用（可用：%s）", secrets.catalog())
	}
	return nil
}

// secretGuidance：凭据的正确来路。拒收、提醒、告警都用这一句，口径只有一处。
func secretGuidance() string {
	return "请用户在「桌面控制」页面点「安全提供凭据」保管，再用 Type(secret=cred_N) 写入"
}

// refusedSecretMemory：被拒的密码明文在内存里留一个摘要的时长。只存哈希，不存内容。
const refusedSecretMemory = 2 * time.Minute

type refusedSecretNote struct {
	mu    sync.Mutex
	hash  [sha256.Size]byte
	until time.Time
}

var refusedSecret refusedSecretNote

// rememberRefusedSecret：Type(protected=…, text=明文) 被拒之后记下明文的摘要。
// 模型随后把同一段明文改用坐标投到别处，多半是点偏了一行（实机：密码进了账号框）。
func rememberRefusedSecret(text string) {
	if text == "" {
		return
	}
	refusedSecret.mu.Lock()
	refusedSecret.hash, refusedSecret.until = sha256.Sum256([]byte(text)), time.Now().Add(refusedSecretMemory)
	refusedSecret.mu.Unlock()
}

// secretRefusedRecently：这段明文是不是刚才被拒的那一个密码。
// 模型把它改投到非密码框时调用方据此拒发：密码落进账号框会显示在界面上，还会随后的回读进对话。
func secretRefusedRecently(text string) bool {
	if text == "" {
		return false
	}
	refusedSecret.mu.Lock()
	defer refusedSecret.mu.Unlock()
	return time.Now().Before(refusedSecret.until) && refusedSecret.hash == sha256.Sum256([]byte(text))
}
