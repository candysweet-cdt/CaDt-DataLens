package oauthquota

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
	"datalens/internal/dpapi"
)

// storedGrant 是落盘形态：refresh token 是长期凭据，access token 只是顺带缓存。
// 用户名也存（续期失败需要提示重新登录时显示是谁）。
//
// Password 是「记住密码」开启时的控制台密码，用于 refresh token 被判失效后自动重登。
// 它与 API key 同一安全等级：整份文件 DPAPI 加密、绑定当前用户与本机（见 SaveCredential），
// 所以存它不比存 apiKey 更危险。默认开启（作者 2026-12-23 拍板），用户可在登录框关掉。
// 关掉时 Password 为空串，落盘形态与旧版一致。
//
// AutoLoginFailures 是自动重登的连续失败计数：达到 maxAutoLoginFailures 后停止尝试并
// 在状态里给出提示，但**不删已存的密码**（作者口径：只提示，不删）——用户改回密码后
// 下一次登录成功即清零，无需重新勾选「记住密码」。
//
// UseProxy 控制是否走系统代理（默认 false = 直连）：SenseCore 是国内服务直连更稳，
// 且 OAuth refresh token 绑定签发时的网络环境，走代理改出口 IP 会被 Hydra 判成
// 凭据盗用而吊销 token。企业内网等必须走代理的场景可手动开启。
type storedGrant struct {
	Username          string `json:"username"`
	AccessToken       string `json:"accessToken"`
	RefreshToken      string `json:"refreshToken"`
	ExpiresAt         int64  `json:"expiresAt"` // unix seconds
	UseProxy          bool   `json:"useProxy"`  // 默认 false = 禁用系统代理
	Password          string `json:"password,omitempty"`
	AutoLoginFailures int    `json:"autoLoginFailures,omitempty"`
}

// maxAutoLoginFailures 是自动重登的连续失败上限。达到后不再自动尝试（避免拿错密码
// 反复打 IAM 登录端点触发风控），状态里给出提示，密码本身保留。
const maxAutoLoginFailures = 3

const sealedPrefix = "enc:v1:"

// ErrNoCredential 表示没登录过。
var ErrNoCredential = errors.New("没有 OAuth 登录凭据")

// ErrNoAccount 表示没指定账号：凭据必须按「provider + 账号」隔离，
// 缺账号时拒绝而不是回落到共享凭据（那正是整组共用一份 token 的原因）。
var ErrNoAccount = errors.New("缺少账号标识（OAuth 凭据按账号隔离）")

func safeSegment(text, fallback string) string {
	// provider id 已是内置常量、account id 来自配置（已是稳定 id），仍加一层清洗兜底
	v := strings.NewReplacer("/", "_", "\\", "_", "..", "_").Replace(strings.TrimSpace(text))
	if v == "" {
		return fallback
	}
	return v
}

// credentialsPath 账号级凭据路径。凭据按「provider + 账号」隔离：同一 provider 的多个账号
// （典型是轮换池成员）各自持有独立登录态，否则一份 refresh token 会被整组共用——
// 那既让「每个成员各自额度」失真，也让切换成员毫无意义。
func credentialsPath(providerID, accountID string) string {
	root := appdata.Root()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "oauth-"+safeSegment(providerID, "default")+"-"+
		safeSegment(accountID, "default")+"-credentials.json")
}

// legacyCredentialsPath 账号隔离之前的 provider 级路径（只用于一次性认领迁移）。
func legacyCredentialsPath(providerID string) string {
	root := appdata.Root()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "oauth-"+safeSegment(providerID, "default")+"-credentials.json")
}

// claimLegacyCredential 把旧的 provider 级凭据交给第一个访问它的账号，然后旧文件消失。
// 迁移前所有账号共用这一份；认领后只有继承者还有登录态，其他账号各自重新登录——
// 这是正确的结果（每个人都该用自己的账号），也避免「静默继续共用」。
func claimLegacyCredential(providerID, accountID string) {
	legacy := legacyCredentialsPath(providerID)
	target := credentialsPath(providerID, accountID)
	if legacy == "" || target == "" || legacy == target {
		return
	}
	if _, err := os.Stat(legacy); err != nil {
		return
	}
	if _, err := os.Stat(target); err == nil {
		return // 账号级已有凭据，不动旧文件（留给其他账号）
	}
	_ = os.MkdirAll(filepath.Dir(target), 0o700)
	_ = os.Rename(legacy, target)
}

// LoadCredential 读取本地凭据。DPAPI 密文解不开时返回 ErrDecrypt（绝不当空配置覆盖）。
func LoadCredential(providerID, accountID string) (storedGrant, error) {
	if strings.TrimSpace(accountID) == "" {
		return storedGrant{}, ErrNoAccount
	}
	claimLegacyCredential(providerID, accountID)
	path := credentialsPath(providerID, accountID)
	if path == "" {
		return storedGrant{}, ErrNoCredential
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return storedGrant{}, ErrNoCredential
		}
		return storedGrant{}, err
	}
	text := strings.TrimSpace(string(raw))
	if strings.HasPrefix(text, sealedPrefix) {
		if !dpapi.Supported() {
			return storedGrant{}, dpapi.ErrDecrypt
		}
		plain, err := dpapi.Unprotect(strings.TrimPrefix(text, sealedPrefix))
		if err != nil {
			return storedGrant{}, err
		}
		text = plain
	}
	var stored storedGrant
	if err := json.Unmarshal([]byte(text), &stored); err != nil {
		return storedGrant{}, err
	}
	return stored, nil
}

// SaveCredential 写凭据：Windows 用 DPAPI 加密，其他平台明文（与 envvars / aiconfig 一致）。
func SaveCredential(providerID, accountID string, stored storedGrant) error {
	if strings.TrimSpace(accountID) == "" {
		return ErrNoAccount
	}
	path := credentialsPath(providerID, accountID)
	if path == "" {
		return errors.New("应用数据目录不可用")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	raw, err := json.Marshal(stored)
	if err != nil {
		return err
	}
	text := string(raw)
	if dpapi.Supported() {
		sealed, err := dpapi.Protect(text, "SenseNova 控制台凭据")
		if err != nil {
			return err
		}
		text = sealedPrefix + sealed
	}
	return atomfile.WriteFileAtomicMode(path, []byte(text), 0o600)
}

// ClearCredential 删除本地凭据（登出）。代理偏好是「环境」设置而非凭据本身，
// 登出后保留：写成只含 UseProxy 的记录（与 SetProxy 未登录时的落盘形态一致），
// 否则企业内网用户每次重新登录都要再开一次开关。
//
// 登出是用户的显式动作，所以「记住密码」存下的密码也一并清掉——否则用户以为登出
// 就断开了，实际上密码还躺在盘上。自动重登失败不走这里（见 markTokenInvalid）。
func ClearCredential(providerID, accountID string) error {
	if strings.TrimSpace(accountID) == "" {
		return ErrNoAccount
	}
	path := credentialsPath(providerID, accountID)
	if path == "" {
		return nil
	}
	if prev, err := LoadCredential(providerID, accountID); err == nil && prev.UseProxy {
		return SaveCredential(providerID, accountID, storedGrant{UseProxy: true})
	}
	err := os.Remove(path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// markTokenInvalid 把失效的 token 清空但保留用户名 / 密码 / 代理偏好 / 失败计数。
// 用于 refresh token 被服务端判 invalid_grant 的分支：旧实现直接删整个文件，连
// 「记住密码」存下的密码一起删掉，于是每次失效都要用户重新手填——那正是「OAuth 总丢」
// 的成因。保留密码后由 tryAutoLogin 自动重登，用户无感。
func markTokenInvalid(providerID, accountID string, failures int) error {
	stored, err := LoadCredential(providerID, accountID)
	if err != nil {
		if errors.Is(err, ErrNoCredential) {
			return nil // 没有凭据可标记
		}
		return err
	}
	stored.AccessToken = ""
	stored.RefreshToken = ""
	stored.ExpiresAt = 0
	stored.AutoLoginFailures = failures
	return SaveCredential(providerID, accountID, stored)
}

// accountLocks 按「provider + 账号」串行化续期：Hydra 每次 refresh 都会轮转 refresh token，
// 两个并发请求拿同一个旧 refresh token 去换，后到的会被判 invalid_grant 并可能连带吊销整条授权。
var accountLocks sync.Map // key string → *sync.Mutex

// lockAccount 取得该账号的续期锁，返回解锁函数。
func lockAccount(providerID, accountID string) func() {
	key := providerID + "\x00" + accountID
	entry, _ := accountLocks.LoadOrStore(key, &sync.Mutex{})
	mu := entry.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// freshAccessToken 返回可用 access token：缓存新鲜则直接用，否则 refresh 轮转并回写。
// 401 由调用方收到后调 invalidateAndRefresh 强制续期。
func freshAccessToken(p Provider, accountID string) (string, error) {
	unlock := lockAccount(p.ID, accountID)
	defer unlock()
	return freshAccessTokenLocked(p, accountID)
}

// freshAccessTokenLocked 是 freshAccessToken 的锁内版本（调用方已持有该账号的续期锁）。
func freshAccessTokenLocked(p Provider, accountID string) (string, error) {
	stored, err := LoadCredential(p.ID, accountID)
	if err != nil {
		return "", err
	}
	if stored.AccessToken != "" && stored.ExpiresAt > time.Now().Add(tokenSkewSeconds*time.Second).Unix() {
		return stored.AccessToken, nil
	}
	if stored.RefreshToken == "" {
		// refresh token 已被前一次失效标记清掉，但存有密码：继续走自动重登，
		// 否则连续失败计数永远停在 1（每次都被这条提前返回挡住），上限形同虚设。
		if strings.TrimSpace(stored.Password) != "" {
			return autoRelogin(p, accountID, stored)
		}
		return "", errors.New("凭据已过期且没有 refresh token，请重新登录")
	}
	refreshed, err := Refresh(p, accountID, stored.RefreshToken)
	if err != nil {
		if errors.Is(err, ErrInvalidGrant) {
			// refresh token 已被服务端判为失效（过期 / 被吊销 / 被轮转掉）。
			// 旧实现直接删整个凭据文件，连「记住密码」存下的密码一起删——于是每次失效
			// 都要用户重新手填，表现为「OAuth 总丢」。现在改成：标记 token 失效（保留密码），
			// 然后拿存的密码自动重登一次。重登失败按次数上限停止，但**不删密码**。
			return autoRelogin(p, accountID, stored)
		}
		return "", err
	}
	stored.AccessToken = refreshed.AccessToken
	if refreshed.RefreshToken != "" {
		stored.RefreshToken = refreshed.RefreshToken
	}
	stored.ExpiresAt = refreshed.ExpiresAt.Unix()
	stored.AutoLoginFailures = 0 // 续期成功：连续失败计数清零
	if err := SaveCredential(p.ID, accountID, stored); err != nil {
		return "", err
	}
	return refreshed.AccessToken, nil
}

// autoRelogin 在 refresh token 失效后用存的密码重新登录一次。
// 调用方必须已持有该账号的锁（登录会写凭据，与续期同一条串行化通道）。
//
// 三种结果：
//   - 有密码且未达失败上限：尝试登录，成功则回写新 token 并返回 access token；
//   - 无密码（用户关掉了「记住密码」）：标记失效后返回原 ErrInvalidGrant，让上层提示手动登录；
//   - 已达失败上限：不再尝试（避免拿错密码反复打 IAM 端点触发风控），只标记并返回提示。
//
// 失败时**保留密码与用户名**：用户改回控制台密码后，下一次手动登录成功即清零计数，
// 不需要重新勾选「记住密码」。
func autoRelogin(p Provider, accountID string, stored storedGrant) (string, error) {
	if strings.TrimSpace(stored.Password) == "" {
		// 没存密码：只标记失效（保留代理偏好），token 清空，状态回到未登录。
		_ = markTokenInvalid(p.ID, accountID, 0)
		return "", ErrInvalidGrant
	}
	if stored.AutoLoginFailures >= maxAutoLoginFailures {
		_ = markTokenInvalid(p.ID, accountID, stored.AutoLoginFailures)
		return "", fmt.Errorf("%w：已连续 %d 次自动重登失败，请手动登录（密码已保留，改回后重新登录即可）",
			ErrInvalidGrant, stored.AutoLoginFailures)
	}
	// 拿存的密码重跑完整登录流程（PKCE + JWKS 封密码 + IAM + token 交换）。
	granted, err := Login(p, accountID, stored.Username, stored.Password)
	if err != nil {
		failures := stored.AutoLoginFailures + 1
		_ = markTokenInvalid(p.ID, accountID, failures)
		if failures >= maxAutoLoginFailures {
			return "", fmt.Errorf("%w：自动重登失败（%d/%d），请手动登录：%v",
				ErrInvalidGrant, failures, maxAutoLoginFailures, err)
		}
		return "", fmt.Errorf("%w：自动重登失败（%d/%d）：%v",
			ErrInvalidGrant, failures, maxAutoLoginFailures, err)
	}
	next := storedGrant{
		Username:     stored.Username,
		AccessToken:  granted.AccessToken,
		RefreshToken: granted.RefreshToken,
		ExpiresAt:    granted.ExpiresAt.Unix(),
		UseProxy:     stored.UseProxy,
		Password:     stored.Password,
		// AutoLoginFailures 归零：这次重登成功
	}
	if err := SaveCredential(p.ID, accountID, next); err != nil {
		return "", err
	}
	return next.AccessToken, nil
}

// invalidateAndRefresh 在 401/403 时强制丢弃当前 access token 再续期一次。
func invalidateAndRefresh(p Provider, accountID string) (string, error) {
	unlock := lockAccount(p.ID, accountID)
	defer unlock()
	stored, err := LoadCredential(p.ID, accountID)
	if err != nil {
		return "", err
	}
	stored.AccessToken = ""
	if err := SaveCredential(p.ID, accountID, stored); err != nil {
		return "", err
	}
	return freshAccessTokenLocked(p, accountID)
}
