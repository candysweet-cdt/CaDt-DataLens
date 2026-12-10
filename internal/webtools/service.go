package webtools

import "errors"

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
//
// 方法名与迁移前根壳（原 webtools_app.go + webtools_config.go）逐字一致，前端零改动。
// 全部是「读默认配置 → 校验来源 → 转发引擎」的薄编排；来源路由本身在前端。
// 服务提供商多家后，每次调用先按能力解析出绑定的那一家（RequireProvider 返回），
// 再把该家交给引擎——引擎只认单家 Provider，不感知配置全貌。

// Deps 宿主注入：唯一依赖是「某能力该用哪个 DeepSeek 账号」。
// 由 internal/toolsettings 从 tools.json（v2）+ dpapi 凭据解析注入；
// 未注入时外部能力按「未接入」报错（v1 的 external-tools.json 读写路径已随 P1 收尾删除）。
type Deps struct {
	Provider func(capability string) (Provider, error)
}

// Service 是联网工具与外部工具配置的绑定承载类型。
type Service struct{ deps Deps }

// New 构造服务。
func New(deps Deps) *Service { return &Service{deps: deps} }

// resolveProvider 解析某能力的服务提供商（v2 真源由根壳注入 toolRunner.BuiltinProvider）。
// v1 的 external-tools.json 读写路径已随 P1 收尾删除：配置未注入时按「未接入」报错，
// 不再静默回退读 v1 文件（迁移完成后 v1 只读、不再写）。
func (s *Service) resolveProvider(capability string) (Provider, error) {
	if s.deps.Provider == nil {
		return Provider{}, errors.New("外部工具配置未接入（v2 运行态要求注入 Provider）")
	}
	return s.deps.Provider(capability)
}

// WebSearch 内置 Bing RSS 搜索。
func (s *Service) WebSearch(query string, maxResults int) (map[string]interface{}, error) {
	return Search(query, maxResults)
}

// WebFetch 公网网页抓取（SSRF 与重定向校验在引擎内）。
func (s *Service) WebFetch(rawURL string, maxChars int) (map[string]interface{}, error) {
	return Fetch(rawURL, maxChars)
}

// WebFetchImage 抓取公网图片并转成 data URL（AI 的 read_image 看网图走这条通道）。
func (s *Service) WebFetchImage(rawURL string) (map[string]interface{}, error) {
	return FetchImage(rawURL)
}

// ExternalSearch 走服务提供商的搜索。
func (s *Service) ExternalSearch(query string, maxResults int) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("search")
	if err != nil {
		return nil, err
	}
	return ProviderSearch(provider, query, maxResults)
}

// ExternalFetch 走服务提供商的抓取。
func (s *Service) ExternalFetch(rawURL string, maxChars int) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("fetch")
	if err != nil {
		return nil, err
	}
	return ProviderFetch(provider, rawURL, maxChars)
}

// ExternalOCR 走服务提供商的 OCR（按页计费）。
func (s *Service) ExternalOCR(path, purpose string) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("ocr")
	if err != nil {
		return nil, err
	}
	return ProviderOCR(provider, path, purpose)
}

// ExternalTTS 语音合成落盘到 <workspace>/.cadt/gen/tts/，返回绝对路径与字节数。
func (s *Service) ExternalTTS(workspace, text, voice string) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("tts")
	if err != nil {
		return nil, err
	}
	return ProviderTTS(provider, workspace, text, voice)
}

// ExternalASR 语音识别。wavBase64 非空时用转码后的音频，否则直接读 path（wav/opus）。
func (s *Service) ExternalASR(name, path, wavBase64 string) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("asr")
	if err != nil {
		return nil, err
	}
	audio, err := AudioBytesForASR(path, wavBase64)
	if err != nil {
		return nil, err
	}
	return ProviderASR(provider, name, audio)
}

// ExternalASRRecording 只向录音前确认的服务地址上传。校验和发请求使用同一份配置。
func (s *Service) ExternalASRRecording(baseURL, wavBase64 string) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("asr")
	if err != nil {
		return nil, err
	}
	return transcribeProviderRecording(provider, baseURL, wavBase64)
}

// ReadAudioDataURL 读取本地音频 data URL（前端 WebAudio 转码的输入）。
func (s *Service) ReadAudioDataURL(path string) (string, error) {
	return ReadAudioDataURL(path)
}
