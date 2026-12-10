// mcpauth/loopback.go：环回重定向回调监听（RFC 8252 §7.3）与完整授权流程编排。
//
// 流程（Login）：
//   1. Discover 授权服务器元数据
//   2. 起环回监听（127.0.0.1:随机端口），拿到 redirect_uri
//   3. Register 动态注册客户端（拿到 client_id）
//   4. 生成 PKCE + state，构造授权 URL，OpenURL 打开浏览器
//   5. 等一次回调（校验 state），拿到 code
//   6. Exchange 换令牌
//
// 监听只绑 127.0.0.1（绝不 0.0.0.0），收到一次有效回调即返回并关监听；超时/取消关监听。
// 回调页只回一句「可以关闭此窗口」，不回显任何令牌（令牌直接进内存，不经过页面）。
package mcpauth

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"
)

// callbackResult 环回回调通道里传的结果。
type callbackResult struct {
	code string
	err  error
}

// loopbackServer 起一个只监听 127.0.0.1 的临时 HTTP 服务器，等一次授权码回调。
// wantState 在 handler 里即比对（CSRF 防护必须在回调那一刻完成，不能挪到之后）。
// 返回 redirectURI 与「等到结果」的函数；调用 wait 之后监听即关闭。
func startLoopback(deps Deps, wantState string) (redirectURI string, wait func(ctx context.Context) (string, error), closeFn func(), err error) {
	addr := strings.TrimSpace(deps.ListenAddr)
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return "", nil, nil, fmt.Errorf("无法启动环回回调监听：%w", err)
	}
	// 只接受回环地址：监听地址若被误配成 0.0.0.0，也要拒（防御性）。
	if tcp, ok := ln.Addr().(*net.TCPAddr); ok && !tcp.IP.IsLoopback() {
		_ = ln.Close()
		return "", nil, nil, errors.New("回调监听必须绑定回环地址")
	}
	port := ln.Addr().(*net.TCPAddr).Port
	redirectURI = fmt.Sprintf("http://127.0.0.1:%d/callback", port)

	resultCh := make(chan callbackResult, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if e := q.Get("error"); e != "" {
			desc := q.Get("error_description")
			select {
			case resultCh <- callbackResult{err: fmt.Errorf("授权被拒绝：%s %s", e, desc)}:
			default:
			}
			writeCallbackPage(w, "授权未完成，可以关闭此窗口。")
			return
		}
		// state 必须与发起时一致，否则按 CSRF 拒绝（不把 code 交给等待方）。
		if wantState != "" && q.Get("state") != wantState {
			select {
			case resultCh <- callbackResult{err: errors.New("授权回调 state 不匹配（可能的 CSRF 攻击）")}:
			default:
			}
			writeCallbackPage(w, "授权校验失败，可以关闭此窗口。")
			return
		}
		code := q.Get("code")
		select {
		case resultCh <- callbackResult{code: code, err: nil}:
		default:
		}
		writeCallbackPage(w, "授权完成，可以关闭此窗口并回到应用。")
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()

	closeFn = func() { _ = srv.Close() }
	wait = func(ctx context.Context) (string, error) {
		select {
		case res := <-resultCh:
			if res.err != nil {
				return "", res.err
			}
			if strings.TrimSpace(res.code) == "" {
				return "", errors.New("授权服务器未返回 code")
			}
			return res.code, nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	return redirectURI, wait, closeFn, nil
}

func writeCallbackPage(w http.ResponseWriter, message string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte("<!doctype html><meta charset=utf-8><title>CaDt-DataLens 授权</title>" +
		"<body style=\"font-family:system-ui;padding:48px;text-align:center;color:#334\">" +
		"<p style=\"font-size:16px\">" + message + "</p></body>"))
}

// LoginResult 一次成功授权的结果：令牌 + 客户端身份 + 元数据（供后续刷新）。
type LoginResult struct {
	Token   Token
	Client  ClientCredentials
	Meta    Metadata
	Resource string
}

// Flow 一次进行中的授权（两段式：Begin 返回授权 URL 给前端打开，Finish 等回调换令牌）。
// 两段式的原因：打开浏览器是本应用前端的能力（Wails 运行时），后端不该自己去 ShellExecute；
// 而 PKCE verifier 与 state 必须留在后端（不能交给页面），所以拆成 Begin/Finish。
type Flow struct {
	meta       Metadata
	client     ClientCredentials
	verifier   string
	state      string
	redirect   string
	resource   string
	wait       func(context.Context) (string, error)
	closeFn    func()
	deps       Deps
}

// Begin 跑「发现 → 起环回监听 → 动态注册 → 造 PKCE/state/授权 URL」，返回 URL 与进行中的流程。
// 调用方拿到 authURL 打开浏览器后，再调 flow.Finish 等回调。用完必须 Close（释放监听）。
func Begin(ctx context.Context, mcpServerURL, clientName string, deps Deps) (string, *Flow, error) {
	meta, err := Discover(ctx, mcpServerURL, deps)
	if err != nil {
		return "", nil, err
	}
	verifier, challenge, err := PKCEPair()
	if err != nil {
		return "", nil, err
	}
	state, err := randomState()
	if err != nil {
		return "", nil, err
	}
	redirectURI, wait, closeFn, err := startLoopback(deps, state)
	if err != nil {
		return "", nil, err
	}
	creds, err := resolveCredentials(ctx, meta, redirectURI, clientName, deps)
	if err != nil {
		closeFn()
		return "", nil, err
	}
	authURL, err := AuthorizeURL(meta, creds.ClientID, redirectURI, state, challenge, mcpServerURL)
	if err != nil {
		closeFn()
		return "", nil, err
	}
	flow := &Flow{
		meta: meta, client: creds, verifier: verifier, state: state,
		redirect: redirectURI, resource: mcpServerURL, wait: wait, closeFn: closeFn, deps: deps,
	}
	return authURL, flow, nil
}

// Finish 等环回回调（校验 state）→ 换令牌。超时/取消即返回。
func (f *Flow) Finish(ctx context.Context) (LoginResult, error) {
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	code, err := f.wait(waitCtx)
	if err != nil {
		return LoginResult{}, err
	}
	tok, err := Exchange(ctx, f.meta, f.client.ClientID, code, f.redirect, f.verifier, f.resource, f.deps)
	if err != nil {
		return LoginResult{}, err
	}
	return LoginResult{Token: tok, Client: f.client, Meta: f.meta, Resource: f.resource}, nil
}

// Close 释放环回监听（幂等）。
func (f *Flow) Close() {
	if f != nil && f.closeFn != nil {
		f.closeFn()
		f.closeFn = nil
	}
}

// Login 是 Begin+Finish+OpenURL 的一体式便捷封装（给单测与「后端自己开浏览器」的场景用）。
// 生产走 Begin/Finish 两段式（浏览器由前端 Wails 运行时打开）。
func Login(ctx context.Context, mcpServerURL, clientName string, deps Deps) (LoginResult, error) {
	authURL, flow, err := Begin(ctx, mcpServerURL, clientName, deps)
	if err != nil {
		return LoginResult{}, err
	}
	defer flow.Close()
	if deps.OpenURL == nil {
		return LoginResult{}, errors.New("未提供打开浏览器的能力")
	}
	if err := deps.OpenURL(authURL); err != nil {
		return LoginResult{}, fmt.Errorf("无法打开授权页面：%w", err)
	}
	return flow.Finish(ctx)
}
