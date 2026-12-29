package webtools

import (
	"context"
	"errors"
	"time"

	"datalens/internal/webmt"
)

// service.go：Wails 绑定承载类型（App 匿名嵌入后方法自动进 *App 方法集）。
//
// 方法名与迁移前根壳（原 webtools_app.go + webtools_config.go）逐字一致，前端零改动。
// 全部是「读默认配置 → 校验来源 → 转发引擎」的薄编排；来源路由本身在前端。
// 服务提供商多家后，每次调用先按能力解析出绑定的那一家（RequireProvider 返回），
// 再把该家交给引擎——引擎只认单家 Provider，不感知配置全貌。

// Deps 宿主注入。v3 起能力槽由前端按后端列表路由，旧的「内置服务商」不再注入；
// Provider 仅为存量 External* 绑定保留形状，P2 随 HTTP 工具桥一起删除。
type Deps struct {
	Provider      func(capability string) (Provider, error)
	DataContainer func(workspace string) (string, error)
}

// Service 是联网工具与外部工具配置的绑定承载类型。
type Service struct{ deps Deps }

// New 构造服务。
func New(deps Deps) *Service { return &Service{deps: deps} }

// resolveProvider 解析某能力的服务提供商。v3 已移除内置服务商概念：未注入时
// 旧 External* 绑定一律按「未接入」报错，由能力槽后端（P2 起的 HTTP 工具桥）替代。
func (s *Service) resolveProvider(capability string) (Provider, error) {
	if s.deps.Provider == nil {
		return Provider{}, errors.New("该能力未配置外部服务商（应用页面 → 外部工具）")
	}
	return s.deps.Provider(capability)
}

// timeoutOfMs 把前端传来的毫秒转成引擎预算；0 = 用引擎默认值（内置 25 秒 / 服务商 10 分钟兜底）。
func timeoutOfMs(ms int) time.Duration {
	if ms <= 0 {
		return 0
	}
	return time.Duration(ms) * time.Millisecond
}

// webCallContext 给内置搜索 / 抓取建立超时 ctx。0 时返回无 deadline 的 ctx，
// 由 webRequest 回落默认 25 秒——保证「未配置」与旧行为完全一致。
func webCallContext(ms int) (context.Context, context.CancelFunc) {
	if ms <= 0 {
		return context.Background(), func() {}
	}
	return context.WithTimeout(context.Background(), timeoutOfMs(ms))
}

// WebSearch 内置 Bing RSS 搜索。useSystemProxy 来自后端的 systemProxy 设置：
// true = 系统代理优先（直连兜底）；false（默认）= 直连优先（代理兜底），见 SearchCtxPreferProxy。
func (s *Service) WebSearch(query string, maxResults int, timeoutMs int, useSystemProxy bool) (map[string]interface{}, error) {
	ctx, cancel := webCallContext(timeoutMs)
	defer cancel()
	return SearchCtxPreferProxy(ctx, query, maxResults, useSystemProxy)
}

// WebFetch 公网网页抓取（SSRF 与重定向校验在引擎内）。
func (s *Service) WebFetch(rawURL string, maxChars int, timeoutMs int) (map[string]interface{}, error) {
	ctx, cancel := webCallContext(timeoutMs)
	defer cancel()
	return FetchCtx(ctx, rawURL, maxChars)
}

// WebFetchImage 抓取公网图片并转成 data URL（AI 的 read_image 看网图走这条通道）。
func (s *Service) WebFetchImage(rawURL string, timeoutMs int) (map[string]interface{}, error) {
	ctx, cancel := webCallContext(timeoutMs)
	defer cancel()
	return FetchImageCtx(ctx, rawURL)
}

// ExternalSearch 走服务提供商的搜索。
func (s *Service) ExternalSearch(query string, maxResults int, timeoutMs int) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("search")
	if err != nil {
		return nil, err
	}
	return ProviderSearch(provider, query, maxResults, timeoutOfMs(timeoutMs))
}

// ExternalFetch 走服务提供商的抓取。
func (s *Service) ExternalFetch(rawURL string, maxChars int, timeoutMs int) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("fetch")
	if err != nil {
		return nil, err
	}
	return ProviderFetch(provider, rawURL, maxChars, timeoutOfMs(timeoutMs))
}

// ExternalOCR 走服务提供商的 OCR（按页计费）。
func (s *Service) ExternalOCR(path, purpose string, timeoutMs int) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("ocr")
	if err != nil {
		return nil, err
	}
	return ProviderOCR(provider, path, purpose, timeoutOfMs(timeoutMs))
}

// ExternalTTS 语音合成落盘到 <workspace>/.cadt/gen/tts/，返回绝对路径与字节数。
func (s *Service) ExternalTTS(workspace, text, voice string, timeoutMs int) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("tts")
	if err != nil {
		return nil, err
	}
	container := ""
	if s.deps.DataContainer != nil {
		resolved, err := s.deps.DataContainer(workspace)
		if err != nil {
			return nil, err
		}
		container = resolved
	}
	return ProviderTTSWithContainer(provider, workspace, text, voice, timeoutOfMs(timeoutMs), container)
}

// ExternalASR 语音识别。wavBase64 非空时用转码后的音频，否则直接读 path（wav/opus）。
func (s *Service) ExternalASR(name, path, wavBase64 string, timeoutMs int) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("asr")
	if err != nil {
		return nil, err
	}
	audio, err := AudioBytesForASR(path, wavBase64)
	if err != nil {
		return nil, err
	}
	return ProviderASR(provider, name, audio, timeoutOfMs(timeoutMs))
}

// ExternalASRRecording 只向录音前确认的服务地址上传。校验和发请求使用同一份配置。
func (s *Service) ExternalASRRecording(baseURL, wavBase64 string, timeoutMs int) (map[string]interface{}, error) {
	provider, err := s.resolveProvider("asr")
	if err != nil {
		return nil, err
	}
	return transcribeProviderRecording(provider, baseURL, wavBase64, timeoutOfMs(timeoutMs))
}

// ReadAudioDataURL 读取本地音频 data URL（前端 WebAudio 转码的输入）。
func (s *Service) ReadAudioDataURL(path string) (string, error) {
	return ReadAudioDataURL(path)
}

// WebMTTranslate 免费匿名机翻（translate 能力槽的内置实现：webmt-google / webmt-bing）。
// 被限流 / 拒绝时如实报错，不静默回退到另一个引擎。
func (s *Service) WebMTTranslate(text, targetLang, sourceLang, engine string) (webmt.Result, error) {
	return webmt.Translate(text, targetLang, sourceLang, engine, "")
}
