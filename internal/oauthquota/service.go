package oauthquota

// service.go：Wails 绑定承载类型（原根 oauthquota_app.go 的壳）。
//
// App 匿名嵌入 *Service 后，五条 AIOAuthQuota* 方法进 *App 方法集，前端 FQN
// 仍是 main.App.AIOAuthQuotaXxx（v3 无生成绑定，前端经 Call.ByName 动态解析）。
// 五条都是包级函数的转发，不持有状态：密码只在登录瞬间传入不落盘，refresh token
// 按「providerID + accountID」存 DPAPI 加密文件（store.go）。
//
// accountID 是账号维度（前端传 profile.id）。**同 provider 的多个账号各持独立登录态**：
// 缺账号一律报错，绝不回落到共享凭据——那正是轮换池全员共用一份 token 的成因。

// Service 是 OAuth 额度查询的绑定承载类型。
type Service struct{}

// AIOAuthQuotaProviders 返回可登录的 OAuth provider 列表（id/name）。
func (s *Service) AIOAuthQuotaProviders() []struct {
	ID   string `json:"id"`
	Name string `json:"name"`
} {
	return Providers()
}

// AIOAuthQuotaLogin 账号密码登录 + 保存凭据（只回用户名/过期时间，不回 token）。
// remember=true 时密码一并存进 DPAPI 加密的凭据文件，供 refresh token 失效后自动重登。
func (s *Service) AIOAuthQuotaLogin(providerID, accountID, username, password string, remember bool) LoginResult {
	result, err := LoginAndSave(providerID, accountID, username, password, remember)
	if err != nil {
		return LoginResult{Error: err.Error()}
	}
	return result
}

// AIOAuthQuotaStatus 读登录状态（不回 token）。
func (s *Service) AIOAuthQuotaStatus(providerID, accountID string) StatusResult {
	result, err := Status(providerID, accountID)
	if err != nil {
		return StatusResult{Error: err.Error()}
	}
	return result
}

// AIOAuthQuotaSetProxy 切换是否走系统代理（企业内网等必须走代理的场景）。
func (s *Service) AIOAuthQuotaSetProxy(providerID, accountID string, useProxy bool) string {
	if err := SetProxy(providerID, accountID, useProxy); err != nil {
		return err.Error()
	}
	return ""
}

// AIOAuthQuotaLogout 清除指定账号在该 provider 下的凭据。
func (s *Service) AIOAuthQuotaLogout(providerID, accountID string) string {
	if err := Logout(providerID, accountID); err != nil {
		return err.Error()
	}
	return ""
}

// AIOAuthQuotaFetch 带 OAuth token 发一次 GET（token 自动续期），响应原样回前端
// extractor 解析。URL 必须落在 provider 的 ConsoleOrigin 下。
func (s *Service) AIOAuthQuotaFetch(providerID, accountID, rawURL string) FetchResult {
	result, err := Fetch(providerID, accountID, rawURL)
	if err != nil {
		return FetchResult{Error: err.Error()}
	}
	return result
}
