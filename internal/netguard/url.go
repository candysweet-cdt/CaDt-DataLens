package netguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"
)

// lookupTimeout 是 URL 预检里单次域名解析的上限。
const lookupTimeout = 5 * time.Second

// ValidatePublicURL 是 http/https 地址的公网预检（连接前）：只放行公网地址。
//
// 它与 Control / 回环代理的拨号期校验是**两层**而不是替代关系：这里解析到的 IP
// 不保证就是之后真正连上的 IP（DNS 重绑定），连接期的校验在拨号器那一层。
// 放在这里而不是 webtools：联网工具与隐藏浏览器要用同一份判定
// （docs/finished-plans/ai-hidden-webview.md §3.2）。
func ValidatePublicURL(ctx context.Context, raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("URL 为空")
	}
	if len(raw) > 4096 {
		return nil, errors.New("URL 过长")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("URL 无效：%w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("只支持 http/https 地址")
	}
	if u.User != nil {
		return nil, errors.New("URL 不能包含账号密码")
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "" {
		return nil, errors.New("URL 缺少主机名")
	}
	if ip := net.ParseIP(host); ip != nil {
		if !IsPublicIP(ip) {
			return nil, ErrBlocked
		}
		return u, nil
	}
	if BlockedHost(host) {
		return nil, ErrBlocked
	}
	lookupCtx, cancel := context.WithTimeout(ctx, lookupTimeout)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIP(lookupCtx, "ip", host)
	if err != nil {
		return nil, fmt.Errorf("域名解析失败：%w", err)
	}
	if len(ips) == 0 {
		return nil, errors.New("域名没有可用地址")
	}
	for _, ip := range ips {
		if !IsPublicIP(ip) {
			return nil, fmt.Errorf("%w（%s 解析到内网或保留地址）", ErrBlocked, host)
		}
	}
	return u, nil
}

// BlockedHost 报告 host 是否为按名字直接拒绝的本机 / 内网名字（解析前就拒，省一次查询）。
func BlockedHost(host string) bool {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	return host == "localhost" ||
		host == "metadata.google.internal" ||
		strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal")
}
