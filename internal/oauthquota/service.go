package oauthquota

// service.go：Wails 绑定承载类型（原根 oauthquota_app.go 的壳）。
//
// App 匿名嵌入 *Service 后，五条 AIOAuthQuota* 方法进 *App 方法集，前端 FQN
// 仍是 main.App.AIOAuthQuotaXxx（v3 无生成绑定，前端经 Call.ByName 动态解析）。
// 五条都是包级函数的转发，不持有状态：密码只在登录瞬间传入不落盘，refresh token
// 按 providerID 存 DPAPI 加密文件（store.go）。providerID 由前端模板指定
// （当前内置 sensenova），新增服务商不用改绑定。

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
func (s *Service) AIOAuthQuotaLogin(providerID, username, password string) LoginResult {
	result, err := LoginAndSave(providerID, username, password)
	if err != nil {
		return LoginResult{Error: err.Error()}
	}
	return result
}

// AIOAuthQuotaStatus 读登录状态（不回 token）。
func (s *Service) AIOAuthQuotaStatus(providerID string) StatusResult {
	result, err := Status(providerID)
	if err != nil {
		return StatusResult{Error: err.Error()}
	}
	return result
}

// AIOAuthQuotaSetProxy 切换是否走系统代理（企业内网等必须走代理的场景）。
func (s *Service) AIOAuthQuotaSetProxy(providerID string, useProxy bool) string {
	if err := SetProxy(providerID, useProxy); err != nil {
		return err.Error()
	}
	return ""
}

// AIOAuthQuotaLogout 清除指定 provider 的凭据。
func (s *Service) AIOAuthQuotaLogout(providerID string) string {
	if err := Logout(providerID); err != nil {
		return err.Error()
	}
	return ""
}

// AIOAuthQuotaFetch 带 OAuth token 发一次 GET（token 自动续期），响应原样回前端
// extractor 解析。URL 必须落在 provider 的 ConsoleOrigin 下。
func (s *Service) AIOAuthQuotaFetch(providerID, rawURL string) FetchResult {
	result, err := Fetch(providerID, rawURL)
	if err != nil {
		return FetchResult{Error: err.Error()}
	}
	return result
}
