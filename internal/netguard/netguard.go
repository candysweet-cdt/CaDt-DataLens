// Package netguard 提供 SSRF 防护用的公网地址判定与拨号守卫。
//
// 背景：只做「先用 LookupIP 校验、再交给 net/http 发请求」是不足的——net/http
// 在连接时会重新解析域名（DNS 重绑定 TOCTOU），攻击者可以让第一次解析返回
// 公网地址、连接时返回 127.0.0.1 / 169.254.169.254。Control 在拨号阶段拿到
// **实际要连的 IP**（解析已完成），因此能真正封住这条路。
//
// 三个入口按「拿到 IP 的时机」分工：ValidatePublicURL（连接前预检，见 url.go）、
// Control / Dialer（拨号期校验）、Proxy（把拨号期校验借给不走 Go 拨号器的客户端，
// 如 WebView2，见 proxy.go）。
package netguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"syscall"
)

// ErrBlocked 是「目标不是公网地址」的哨兵错误：Control、ValidatePublicURL 与回环代理的
// 拒绝响应都包着它，调用方用 errors.Is 区分「被策略拒绝」与「网络故障」。
var ErrBlocked = errors.New("只允许访问公网地址")

// nonPublicV6 是不该当作公网目标的 IPv6 前缀。NAT64 与 6to4 能把 IPv4（包括内网地址）封装成 IPv6；
// 文档 / 基准测试 / 丢弃前缀不是可路由的单播；Teredo 的低位嵌着客户端 IPv4；fec0::/10 是已废弃的站点本地。
var nonPublicV6 = []netip.Prefix{
	netip.MustParsePrefix("64:ff9b::/96"),   // NAT64（RFC 6052）
	netip.MustParsePrefix("64:ff9b:1::/48"), // NAT64 本地用途（RFC 8215）
	netip.MustParsePrefix("100::/64"),       // 丢弃前缀（RFC 6666）
	netip.MustParsePrefix("2001::/32"),      // Teredo（RFC 4380）
	netip.MustParsePrefix("2001:2::/48"),    // 基准测试（RFC 5180）
	netip.MustParsePrefix("2001:db8::/32"),  // 文档（RFC 3849）
	netip.MustParsePrefix("2002::/16"),      // 6to4（RFC 7526）
	netip.MustParsePrefix("3fff::/20"),      // 文档（RFC 9637）
	netip.MustParsePrefix("5f00::/16"),      // SRv6 SID（RFC 9602）
	netip.MustParsePrefix("fec0::/10"),      // 站点本地（已废弃）
}

// IsPublicIP 报告 ip 是否为可安全访问的公网地址。
// 除环回 / 私网 / 链路本地（含云元数据 169.254.169.254）/ 组播外，
// 还排除若干保留与文档网段，避免被当作跳板。
func IsPublicIP(ip net.IP) bool {
	if ip == nil || ip.IsLoopback() || ip.IsPrivate() || ip.IsUnspecified() ||
		ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
		switch {
		case v4[0] == 0:
			return false
		case v4[0] == 100 && v4[1]&0xC0 == 64: // 100.64.0.0/10
			return false
		case v4[0] == 192 && v4[1] == 0 && v4[2] == 0: // 192.0.0.0/24
			return false
		case v4[0] == 192 && v4[1] == 0 && v4[2] == 2: // 192.0.2.0/24
			return false
		case v4[0] == 198 && (v4[1] == 18 || v4[1] == 19): // 198.18.0.0/15
			return false
		case v4[0] == 198 && v4[1] == 51 && v4[2] == 100: // 198.51.100.0/24
			return false
		case v4[0] == 203 && v4[1] == 0 && v4[2] == 113: // 203.0.113.0/24
			return false
		case v4[0] >= 240:
			return false
		}
		return true
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	addr = addr.Unmap()
	as16 := addr.As16()
	v4Compatible := as16[0] == 0 && as16[1] == 0 && as16[2] == 0 && as16[3] == 0 && as16[4] == 0 && as16[5] == 0 &&
		as16[6] == 0 && as16[7] == 0 && as16[8] == 0 && as16[9] == 0 && as16[10] == 0 && as16[11] == 0
	if v4Compatible {
		// ::a.b.c.d（IPv4 兼容地址，已废弃）：按里面的 IPv4 判
		return IsPublicIP(net.IP(as16[12:16]))
	}
	for _, prefix := range nonPublicV6 {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

// Control 是 net.Dialer.Control 的实现：连接建立前校验实际目标 IP。
// 仅对直连有效；走代理时拨号目标是代理本身，调用方需自行决定是否挂载。
func Control(network, address string, _ syscall.RawConn) error {
	switch network {
	case "tcp", "tcp4", "tcp6":
	default:
		return nil
	}
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	// 带 zone 的 IPv6 字面量（fe80::1%3）net.ParseIP 认不出：去掉 zone 再判，否则链路本地地址会被放行
	if i := strings.LastIndexByte(host, '%'); i >= 0 {
		host = host[:i]
	}
	ip := net.ParseIP(host)
	if ip == nil {
		// 拨号期拿到的必然是 IP 字面量；真不是就拒——这道闸是最后一层，不能 fail-open
		return fmt.Errorf("%w：拨号目标不是 IP 地址（%s）", ErrBlocked, address)
	}
	if !IsPublicIP(ip) {
		return fmt.Errorf("%w：拒绝连接 %s", ErrBlocked, host)
	}
	return nil
}

// Dialer 返回带公网限制的拨号器，可直接赋给 http.Transport.DialContext。
// 超时由调用方按需覆盖（此处只设 Control）。
func Dialer() *net.Dialer {
	return &net.Dialer{Control: Control}
}

// LookupPublicIPs 解析域名并确认全部地址都是公网地址；任一命中保留地址即报错。
// 这是「连接前预检」，与 Control（连接时校验）配合使用。
func LookupPublicIPs(ctx context.Context, host string) ([]net.IP, error) {
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("域名没有可用地址：%s", host)
	}
	for _, ip := range ips {
		if !IsPublicIP(ip) {
			return nil, fmt.Errorf("%w（%s 解析到内网或保留地址）", ErrBlocked, host)
		}
	}
	return ips, nil
}
