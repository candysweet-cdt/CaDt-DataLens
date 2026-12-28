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
	// query 里的空格 / 中文等字节先百分号编码：Go 的 http.NewRequest 会把 RawQuery 原样
	// 写进请求行，部分服务端（如 gushiwen 搜索页）直接判 400。
	if u.RawQuery != "" {
		u.RawQuery = NormalizeRawQuery(u.RawQuery)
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

// NormalizeRawQuery 把 query 串里不允许裸出现的字节做百分号编码（空格 → %20，中文等 UTF-8
// 字节逐字节编码）；已编码的 %XX、RFC 3986 允许的保留字符与 + 原样保留。
// 幂等：已编码的串再过一遍不变。
func NormalizeRawQuery(q string) string {
	if q == "" {
		return q
	}
	var b strings.Builder
	b.Grow(len(q) + 16)
	const hex = "0123456789ABCDEF"
	for i := 0; i < len(q); i++ {
		c := q[i]
		if queryByteAllowed(c) {
			b.WriteByte(c)
			continue
		}
		b.WriteByte('%')
		b.WriteByte(hex[c>>4])
		b.WriteByte(hex[c&0x0F])
	}
	return b.String()
}

// queryByteAllowed 判一个字节能否原样出现在 query 里：unreserved + sub-delims（pchar）+
// query 允许的 / ? : @，以及 %（按已是百分号编码对待，避免把 %20 二次编码成 %2520）。
func queryByteAllowed(c byte) bool {
	switch {
	case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		return true
	}
	switch c {
	case '-', '.', '_', '~',
		'!', '$', '&', '\'', '(', ')', '*', '+', ',', ';', '=',
		':', '@', '/', '?', '%':
		return true
	}
	return false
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
