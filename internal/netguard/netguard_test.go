package netguard

import (
	"context"
	"errors"
	"net"
	"testing"
)

// TestIsPublicIP 是公网地址判定的放行 / 拒绝表（原 webtools.TestWebIsPublicIP，随判定逻辑迁来）。
func TestIsPublicIP(t *testing.T) {
	tests := []struct {
		ip   string
		want bool
	}{
		{"8.8.8.8", true},
		{"1.1.1.1", true},
		{"172.32.0.1", true},
		{"100.128.1.1", true},
		{"2606:4700:4700::1111", true},
		{"127.0.0.1", false},
		{"10.1.2.3", false},
		{"172.16.0.1", false},
		{"192.168.1.1", false},
		{"169.254.1.1", false},
		{"100.64.1.1", false},
		{"198.18.0.1", false},
		{"203.0.113.1", false},
		{"240.0.0.1", false},
		{"0.0.0.0", false},
		{"::1", false},
		{"fc00::1", false},
		{"2001:db8::1", false},
		{"::ffff:127.0.0.1", false},
		{"::ffff:8.8.8.8", true},
		// IPv6 里嵌着 IPv4 的过渡 / 保留形态：按里面的 IPv4 或按前缀拒
		{"::127.0.0.1", false},     // IPv4 兼容地址（已废弃）
		{"::8.8.8.8", true},        // 同上，里面是公网地址
		{"64:ff9b::7f00:1", false}, // NAT64（RFC 6052）里的 127.0.0.1
		{"2002:7f00:1::", false},   // 6to4 里的 127.0.0.1
		{"2001:0::1", false},       // Teredo
		{"100::1", false},          // 丢弃前缀
		{"2001:2::1", false},       // 基准测试
		{"3fff::1", false},         // 文档（RFC 9637）
		{"5f00::1", false},         // SRv6 SID
		{"fec0::1", false},         // 站点本地（已废弃）
		{"64:ff9b:1::1", false},    // NAT64 本地用途
		{"", false},
	}
	for _, tt := range tests {
		if got := IsPublicIP(net.ParseIP(tt.ip)); got != tt.want {
			t.Fatalf("IsPublicIP(%q) = %v, want %v", tt.ip, got, tt.want)
		}
	}
}

// TestControlRejectsNonPublic：拨号期校验只认实际要连的 IP 字面量，拒绝时包着 ErrBlocked。
func TestControlRejectsNonPublic(t *testing.T) {
	tests := []struct {
		network, address string
		wantErr          bool
	}{
		{"tcp", "8.8.8.8:443", false},
		{"tcp4", "127.0.0.1:80", true},
		{"tcp6", "[::1]:80", true},
		{"tcp6", "[fe80::1]:80", true},
		{"tcp6", "[fe80::1%3]:80", true}, // 带 zone 的字面量：去掉 zone 再判，否则链路本地会被当成主机名放行
		{"tcp", "10.0.0.1:80", true},
		{"tcp", "169.254.169.254:80", true},
		{"udp", "127.0.0.1:53", false},  // 只管 tcp
		{"tcp", "not-an-address", true}, // SplitHostPort 失败要报错，不能放行
		{"tcp", "example.com:80", true}, // 拨号期拿到的必然是 IP 字面量；真不是就拒（fail-closed）
	}
	for _, tt := range tests {
		err := Control(tt.network, tt.address, nil)
		if (err != nil) != tt.wantErr {
			t.Fatalf("Control(%q, %q) err = %v, wantErr %v", tt.network, tt.address, err, tt.wantErr)
		}
		if err != nil && tt.address != "not-an-address" && !errors.Is(err, ErrBlocked) {
			t.Fatalf("Control(%q, %q) 的拒绝应包着 ErrBlocked，实际：%v", tt.network, tt.address, err)
		}
	}
}

// TestValidatePublicURL 是 URL 预检的放行 / 拒绝表（原 webtools.TestWebValidateURL）。
// 表里只用 IP 字面量与本机保留名，不依赖外网 DNS。
func TestValidatePublicURL(t *testing.T) {
	tests := []struct {
		raw     string
		wantErr bool
	}{
		{"https://8.8.8.8/x", false},
		{"http://1.1.1.1/", false},
		{"  http://1.1.1.1/  ", false},
		{"http://127.0.0.1/", true},
		{"http://localhost:8080/", true},
		{"http://foo.local/", true},
		{"http://metadata.google.internal/", true},
		{"https://[::1]/", true},
		{"http://169.254.169.254/latest/meta-data/", true},
		{"ftp://8.8.8.8/", true},
		{"file:///C:/Windows/win.ini", true},
		{"javascript:alert(1)", true},
		{"https://user:pass@8.8.8.8/", true},
		{"http:///no-host", true},
		{"", true},
	}
	for _, tt := range tests {
		_, err := ValidatePublicURL(context.Background(), tt.raw)
		if (err != nil) != tt.wantErr {
			t.Fatalf("ValidatePublicURL(%q) err = %v, wantErr %v", tt.raw, err, tt.wantErr)
		}
	}
}

// TestValidatePublicURLNormalizesRawQuery：query 里的空格与中文在预检返回的 URL 上已百分号编码
// （web_fetch 拿它发请求）；已编码的 %XX、+ 与保留字符保持原样，幂等。
func TestValidatePublicURLNormalizesRawQuery(t *testing.T) {
	tests := []struct {
		raw  string
		want string
	}{
		{
			"https://8.8.8.8/search.aspx?value=梅花引 荆溪阻雪",
			"https://8.8.8.8/search.aspx?value=%E6%A2%85%E8%8A%B1%E5%BC%95%20%E8%8D%86%E6%BA%AA%E9%98%BB%E9%9B%AA",
		},
		{
			"https://8.8.8.8/search.aspx?value=%E6%A2%85%E8%8A%B1%E5%BC%95%20x",
			"https://8.8.8.8/search.aspx?value=%E6%A2%85%E8%8A%B1%E5%BC%95%20x",
		},
		{"https://8.8.8.8/q?a=1&b=2", "https://8.8.8.8/q?a=1&b=2"},
		{"https://8.8.8.8/q?q=a+b", "https://8.8.8.8/q?q=a+b"},
		{"https://8.8.8.8/", "https://8.8.8.8/"},
	}
	for _, tt := range tests {
		u, err := ValidatePublicURL(context.Background(), tt.raw)
		if err != nil {
			t.Fatalf("ValidatePublicURL(%q) 意外失败：%v", tt.raw, err)
		}
		if got := u.String(); got != tt.want {
			t.Fatalf("ValidatePublicURL(%q) = %q，期望 %q", tt.raw, got, tt.want)
		}
	}
}

// TestValidatePublicURLBlockedSentinel：非公网的每一种拒法都要能被 errors.Is(ErrBlocked) 认出来。
func TestValidatePublicURLBlockedSentinel(t *testing.T) {
	for _, raw := range []string{"http://127.0.0.1/", "http://localhost/", "http://10.0.0.1/"} {
		_, err := ValidatePublicURL(context.Background(), raw)
		if err == nil || !errors.Is(err, ErrBlocked) {
			t.Fatalf("ValidatePublicURL(%q) 应返回包着 ErrBlocked 的错误，实际：%v", raw, err)
		}
	}
}

// TestBlockedHost：按名字直接拒绝的本机 / 内网名。
func TestBlockedHost(t *testing.T) {
	tests := map[string]bool{
		"localhost":                true,
		"LOCALHOST.":               true,
		"a.localhost":              true,
		"printer.local":            true,
		"svc.internal":             true,
		"metadata.google.internal": true,
		"example.com":              false,
		"notlocalhost":             false,
	}
	for host, want := range tests {
		if got := BlockedHost(host); got != want {
			t.Fatalf("BlockedHost(%q) = %v, want %v", host, got, want)
		}
	}
}
