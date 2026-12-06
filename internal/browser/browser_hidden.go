package browser

// browser_hidden.go：隐藏式只读浏览器（AI 的 hidden_browser_read 工具）的平台无关部分——
// 命名、限额、脚本、URL 预检。生命周期与 WebView2 宿主实现在 browser_hidden_windows.go，
// 非 Windows 是 browser_other.go 里的桩。
//
// 定位：补「web_fetch 拿不到 JS 渲染后的页面文本」这一窄口。只读、不可见、按会话绑定；
// 没有 click / type / evaluate / screenshot。方案见 docs/finished-plans/ai-hidden-webview.md。

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

const (
	// hiddenIDPrefix / hiddenProfileKey：实例 id = hidden-<会话id>、profileKey = h，
	// profile 目录名 = sanitize("hidden-<会话id>_h")。hidden- 前缀保留给隐藏实例，
	// 可见标签页的 id 不得使用（BrowserOpen 会拒绝）。
	hiddenIDPrefix   = "hidden-"
	hiddenProfileKey = "h"

	// hiddenMaxInstances 是隐藏实例的独立名额池，不占可见标签的 browserMaxInstances。
	// 一个实例 7 个进程、工作集合计约 360 MB（143 运行时实测），所以只给 2 个。
	hiddenMaxInstances = 2
	// hiddenIdleTimeout：实例空闲这么久就回收。
	hiddenIdleTimeout = 2 * time.Minute
	// hiddenStaleAge：启动清扫只动修改时间早于这么久的目录。空闲回收是 2 分钟，超过它的目录
	// 不可能属于还活着的实例；ActiveProfileDirs 是进程内注册表，看不到别的进程，所以要留年龄门槛。
	hiddenStaleAge = 10 * time.Minute

	// 就绪等待与输出上限。waitMs 与前端 ai-browser-tools.ts 的 WAIT_* 常量对齐（两份常量，改一处看另一处）；
	// maxChars 与 web_fetch 同口径。
	hiddenWaitDefaultMs = 5000
	hiddenWaitMinMs     = 200
	hiddenWaitMaxMs     = 60000
	hiddenCharsDefault  = 12000
	hiddenCharsMax      = 60000
	hiddenLinksMax      = 50
	// hiddenLinkCharsMax / hiddenTitleCharsMax：单条链接、标题超过这个长度就截断——返回体必须有界，
	// 不能随页面里的超长地址膨胀（maxChars 只管正文）。
	hiddenLinkCharsMax  = 500
	hiddenTitleCharsMax = 300
	// hiddenProbeInterval：就绪探针的间隔；hiddenSettleMin：正文长度连续这么久不变才算稳定。
	// 稳定窗口不能太短：不少 SPA 先出一行「加载中」，数据要过一秒才到（实测 600ms 会把这行当成正文）。
	hiddenProbeInterval = 200 * time.Millisecond
	hiddenSettleMin     = time.Second

	// 一次调用的总预算，逐段花：创建 → 导航 → 就绪等待（waitMs）→ 取文本 → 复位。
	// 每段到期都走同一条「停止加载 → 关闭 → 核实」的善后，调用方一定在预算内拿到结果。
	// 创建实测 0.5–0.8s，首启 / 慢盘最长见 20s：给 45s，比 Embed 默认的 60s 短、比实测留一倍余量。
	hiddenCreateBudget  = 45 * time.Second
	hiddenNavBudget     = 30 * time.Second
	hiddenExtractBudget = 10 * time.Second
	hiddenStepBudget    = 5 * time.Second // 单个宿主任务（探针 / 复位 / 显隐）的上限
	hiddenVerifyBudget  = 5 * time.Second // 硬杀之后等「进程数归零」的上限
	// hiddenCloseExitGrace：关闭任务返回后等进程树自行退出的时间（实测正常约 0.5s）。
	// 超过就按身份核验硬杀——「关得慢」不该让调用方干等 5 秒。
	hiddenCloseExitGrace = 2 * time.Second
	// hiddenBusyWait 是等名额的上限：要盖住一次在途调用的全部预算（创建 45 + 导航 30 + 就绪 60 + 取文本 10 + 收尾）。
	hiddenBusyWait = 170 * time.Second

	// 失败冷却：5s → 10s → 20s → 40s（封顶 60s），成功一次清零；连续 5 次失败熔断 10 分钟。
	hiddenCooldownBase = 5 * time.Second
	hiddenCooldownMax  = 60 * time.Second
	hiddenBreakerAfter = 5
	hiddenBreakerFor   = 10 * time.Minute

	// 隐藏实例的视口（CSS 像素）：桌面尺寸，媒体查询按桌面布局走。
	hiddenViewportW = 1280
	hiddenViewportH = 800
)

// hiddenCloseBudget 是关闭任务的上限：超时说明宿主线程卡着、Close 发不出去，直接硬杀。
// 测试经 Deps.HiddenCloseBudget 调小它来注入「宿主线程卡住」。
const hiddenCloseBudget = 3 * time.Second

// 各类用户可见文案（工具会把 error 原样返回给模型）。
var (
	errHiddenBusy        = errors.New("后台浏览器正忙（同一会话的上一次读取还没结束），请稍后重试或改用 web_fetch")
	errHiddenCooldown    = errors.New("后台浏览器暂不可用（前几次创建失败，正在冷却），请改用 web_fetch 或 browser_* 工具")
	errHiddenNoDeps      = errors.New("后台浏览器不可用：宿主没有注入地址校验 / 代理 / 进程回收能力")
	errHiddenNoWindow    = errors.New("后台浏览器不可用：找不到宿主窗口")
	errHiddenReleased    = errors.New("后台浏览器实例已被回收")
	errHiddenUnrecover   = errors.New("后台浏览器实例异常且无法回收，请重启应用后再试")
	errHiddenBlockedDial = errors.New("该地址被公网校验拒绝：域名当前解析到内网或保留地址")
	// 文件读取期间页面自己跳去了别处：前端只授权了起始文件，跳转目标（别的本地文件 / 网站）没被授权
	errHiddenFileRedirect = errors.New("该本地文件会自动跳转到其它地址，已拦截：后台读取只返回这个文件本身的内容，跳转目标未读取（需要它就读那个地址）")
	// 导航或读取途中页面进程退出（站点让内核崩溃 / 无响应后被终止）：页面的问题，不是运行时故障
	errHiddenPageProcessGone = errors.New("页面加载失败：WebView2 的页面进程退出了（站点让内核崩溃，或被安全策略终止）")
	// 取文本脚本没正常返回 / 结果解不出（渲染进程卡死、页面改写了 JSON.stringify 之类）：同样是页面的问题
	errHiddenPageFault = errors.New("页面没有响应：读取正文没有成功")
	// 创建后的身份自检没过：进程组认不出来，之后的硬杀与名额归还都会落空
	errHiddenIdentity = errors.New("后台浏览器创建失败：识别不到新实例的进程组（身份核验对不上），为避免留下无法回收的实例已拒用")
	// errHiddenStopped：用户在面板「终端」胶囊里点了停止，读取已被取消、实例正在回收。
	errHiddenStopped = errors.New("后台浏览器已被用户停止")
)

// hiddenInstanceID 由会话 id 推导实例 id；命名只有这一处真源。
func hiddenInstanceID(sessionID string) string {
	return hiddenIDPrefix + sessionID
}

// hiddenProfileName 由会话 id 推导 profile 目录名：hidden-<会话id>_h（会话 id 只含安全字符且不长时）。
// 清洗 / 截断会撞名（a.b 与 a_b、两个长 id 的前几十个字符相同）——两个会话共用一个 profile，
// 回收时会互相误杀进程。所以凡是需要清洗或截断的 id 一律改用「前缀 + 摘要」。
func hiddenProfileName(sessionID string) string {
	raw := hiddenInstanceID(sessionID) + "_" + hiddenProfileKey
	if clean := sanitizeBrowserProfileKey(raw); clean == raw {
		return clean
	}
	sum := sha256.Sum256([]byte(sessionID))
	head := sessionID
	if len(head) > 40 {
		head = head[:40]
	}
	return sanitizeBrowserProfileKey(hiddenIDPrefix + head + "-" + hex.EncodeToString(sum[:6]) + "_" + hiddenProfileKey)
}

// hiddenWebErrorHint 把 WebView2 的 WebErrorStatus 翻成给模型看的提示（枚举顺序对照 WebView2.h）。
func hiddenWebErrorHint(status int32) string {
	switch status {
	case 1:
		return "证书上的域名与地址不符"
	case 2:
		return "证书已过期"
	case 3:
		return "客户端证书有错误"
	case 4:
		return "证书已被吊销"
	case 5:
		return "证书无效"
	case 6:
		return "服务器不可达"
	case 7:
		return "连接超时"
	case 8:
		return "服务器返回了无效响应"
	case 9:
		return "连接被中止"
	case 10:
		return "连接被重置"
	case 11:
		return "网络已断开"
	case 12:
		return "无法连接到服务器"
	case 13:
		return "域名无法解析"
	case 14:
		return "操作被取消"
	case 15:
		return "重定向失败"
	case 16:
		return "服务器返回了意外错误"
	case 17:
		return "站点要求登录认证"
	case 18:
		return "代理要求认证"
	default:
		return "未知错误"
	}
}

// hiddenSessionID 归一化调用方传入的会话 id：去空白；空串、带路径分隔符或被截断后为空的拒绝。
func hiddenSessionID(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("会话 id 不能为空")
	}
	if len(s) > 128 || strings.ContainsAny(s, `/\`) || strings.ContainsRune(s, 0) {
		return "", errors.New("会话 id 无效")
	}
	return s, nil
}

func hiddenClampWait(ms int) int {
	if ms <= 0 {
		return hiddenWaitDefaultMs
	}
	if ms < hiddenWaitMinMs {
		return hiddenWaitMinMs
	}
	if ms > hiddenWaitMaxMs {
		return hiddenWaitMaxMs
	}
	return ms
}

func hiddenClampChars(n int) int {
	if n <= 0 {
		return hiddenCharsDefault
	}
	if n > hiddenCharsMax {
		return hiddenCharsMax
	}
	return n
}

// hiddenSchemeAllowed 是隐藏实例允许导航到的 URL 方案白名单。
// http/https 公网与本机 file:// 由调用前预检把关；about / data / blob 是页面运转必需的内部方案。
// 其余一律取消：外部协议（mailto:、自定义 scheme）在 WebView2 里可能拉起别的程序。
func hiddenSchemeAllowed(uri string) bool {
	i := strings.IndexByte(uri, ':')
	if i < 0 {
		return true // 相对地址，同文档内
	}
	switch strings.ToLower(uri[:i]) {
	case "http", "https", "file", "about", "data", "blob":
		return true
	}
	return false
}

// hiddenCheckURL 是导航前预检：方案 + 公网地址，返回规范化后的地址（后面只导航它——
// 校验的和导航的必须是同一个串，否则「换一种拼写」就能绕开校验）。
// http/https 走宿主注入的校验器（netguard.ValidatePublicURL）；file:// 信任前端已走读授权链
// （与 BrowserNavigate 同构），这里只收「file:///盘符/路径」一种拼写，见 hiddenCanonicalFileURL。
// 没注入校验器时 fail-closed：隐藏读取宁可不可用，也不能没有防线。
//
// 预检只管起始地址。授权链放行的也只是一个文件：读取期间顶层文档由 hiddenLockBlocks
// 锁在它上面，页面用 meta refresh / location 跳到别的本地文件会被取消（否则工作区里
// 一个 HTML 就能读到应用数据目录里的配置）。
func hiddenCheckURL(deps Deps, ctx context.Context, raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("URL 为空")
	}
	if len(raw) > 8192 {
		return "", errors.New("URL 过长")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("URL 无效：%w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		if deps.ValidateURL == nil {
			return "", errHiddenNoDeps
		}
		return raw, deps.ValidateURL(ctx, raw)
	case "file":
		return hiddenCanonicalFileURL(raw, u)
	default:
		return "", errors.New("只支持 http/https 公网地址与本机 file:// 地址")
	}
}

// hiddenCanonicalFileURL 校验 file:// 目标并返回规范化后的地址（file:// + 转义路径 + query / fragment）。
//
// 只认「file:///盘符/路径」（主机名可写 localhost）。UNC（file://主机/共享）会走 SMB 去摸内网共享；
// 反斜杠、多斜杠、省略 // 的写法在 net/url 和 Chromium 眼里解析结果不一样——前者当不透明串、Host 为空
// 而放行，后者当 \\主机\共享——所以含反斜杠的一律拒，路径以 // 开头的也拒。
func hiddenCanonicalFileURL(raw string, u *url.URL) (string, error) {
	const localOnly = "file:// 只接受本机路径（file:///盘符/路径，不接受网络共享地址）"
	if u.User != nil {
		return "", errors.New("file:// 不能包含账号密码")
	}
	// 原文与解码后的路径里都不能有反斜杠（%5C 编码过的也算）：Chromium 把它当路径分隔符，
	// 而 net/url 眼里那只是个普通字符
	if strings.Contains(raw, `\`) || strings.Contains(u.Path, `\`) {
		return "", errors.New(localOnly)
	}
	colon := strings.IndexByte(raw, ':')
	path := u.Path
	driveOK := len(path) >= 3 && hiddenDriveLetter(path[1]) && path[2] == ':'
	if u.Opaque != "" || colon < 0 || !strings.HasPrefix(raw[colon+1:], "//") ||
		!strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") || !driveOK {
		return "", errors.New(localOnly)
	}
	if host := u.Host; host != "" && !strings.EqualFold(host, "localhost") {
		return "", errors.New(localOnly)
	}
	out := "file://" + u.EscapedPath()
	if u.RawQuery != "" {
		out += "?" + u.RawQuery
	}
	if u.Fragment != "" {
		out += "#" + u.EscapedFragment()
	}
	return out, nil
}

func hiddenDriveLetter(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
}

// hiddenIsUNCFile 报告一个地址是不是「网络共享」形态的 file://（file://主机/共享）。
// 那会走 SMB 去连别的机器，隐藏实例只读本机文件。地址取自 WebView2 的规范化形态。
func hiddenIsUNCFile(uri string) bool {
	colon := strings.IndexByte(uri, ':')
	if colon < 0 || !strings.EqualFold(uri[:colon], "file") {
		return false
	}
	rest := uri[colon+1:]
	if !strings.HasPrefix(rest, "//") {
		return false
	}
	host := rest[2:]
	if i := strings.IndexAny(host, "/?#"); i >= 0 {
		host = host[:i]
	}
	return host != "" && !strings.EqualFold(host, "localhost")
}

// hiddenFileKey 取地址里用于比对的部分：问号 / 井号之前（页面可以改自己的 query 与 hash，
// 不影响它是哪个文件），不分大小写（Windows 路径）。
func hiddenFileKey(uri string) string {
	if i := strings.IndexAny(uri, "?#"); i >= 0 {
		uri = uri[:i]
	}
	return strings.ToLower(uri)
}

// hiddenTextDocument 报告一个文档类型会不会有「脚本渲染出的文本」。只有 HTML 系会；
// 图片 / XML / SVG / PDF 的正文自始为空，等到 waitMs 用尽也等不出东西。
func hiddenTextDocument(contentType string) bool {
	return contentType == "" || contentType == "text/html" || contentType == "application/xhtml+xml"
}

// hiddenProbeScript 是就绪探针：readyState、正文长度、文档类型。探针与取文本脚本都是这里的常量——
// 绑定不接收脚本参数，否则 BrowserReadHidden 就成了隐藏实例上的通用脚本执行口。
const hiddenProbeScript = `(function(){var t=document.body?(document.body.innerText||''):'';return JSON.stringify({rs:document.readyState,n:t.length,ct:document.contentType||''});})()`

// hiddenExtractScript 取标题 / 最终 URL / 可见正文 / 链接。占位符依次是：正文截断长度、标题截断长度、
// 链接条数上限、单条链接截断长度（两处）。
// 正文压平空白（与 web_fetch 的纯文本口径接近）；截断落在代理对中间时去掉前半个，免得解出替换字符。
// 只取 document.body 的 innerText：shadow DOM 里的文本不在其中，组件化站点可能读成空壳（已知限制）。
const hiddenExtractScript = `(function(){
var raw=document.body?(document.body.innerText||''):'';
var text=raw.replace(/\s+/g,' ').trim();
var max=%[1]d;
var truncated=text.length>max;
if(truncated){text=text.slice(0,max);var c=text.charCodeAt(text.length-1);if(c>=0xD800&&c<=0xDBFF){text=text.slice(0,-1);}}
var title=String(document.title||'').replace(/\s+/g,' ').trim().slice(0,%[2]d);
var seen={},links=[];
var as=document.querySelectorAll('a[href]');
for(var i=0;i<as.length&&links.length<%[3]d;i++){var h=as[i].href;if(!/^https?:/i.test(h)||seen[h]){continue;}seen[h]=1;if(h.length>%[4]d){h=h.slice(0,%[4]d)+'…';}links.push(h);}
return JSON.stringify({title:title,url:location.href,truncated:truncated,text:text,links:links});
})()`

// hiddenWebRTCGuardScript 摘掉 WebRTC。STUN 直接走 UDP，不经 HTTP 代理（阶段 0 实测：代理挂上后
// STUN 包照样直达；--force-webrtc-ip-handling-policy 在 WebView2 下也不生效），能拿来探测内网主机。
// 隐藏实例没有任何合法用途需要它。属性定义成不可写、不可重配，页面脚本改不回来。
//
// 覆盖面：初始化脚本在页面脚本之前、对所有文档（主文档与每个 frame，含 about:blank 子框架的
// 初始空文档）生效。Worker 不算文档、脚本进不去，但实测（143 运行时）Worker 里也拿不到
// RTCPeerConnection——TestHiddenWinGuards 钉着这一条，哪天运行时变了会红。
const hiddenWebRTCGuardScript = `;(function(){
'use strict';
try{Object.defineProperty(window,'RTCPeerConnection',{configurable:false,enumerable:false,writable:false,value:undefined});}catch(e){}
try{Object.defineProperty(window,'webkitRTCPeerConnection',{configurable:false,enumerable:false,writable:false,value:undefined});}catch(e){}
})();`

// hiddenUIGuardScript 关掉页面能自己触发的、用户又看不见的副作用：
//   - print：实测 window.print() 在隐藏实例里会让页面加载挂起到打印预览关闭，读取直接耗满 30s 导航预算；
//   - open：弹窗对只读没有意义。new-window 守卫把它改成了页内跳转，这里进一步变成空操作。
//
// 属性定义成不可写、不可重配，页面脚本改不回来。
const hiddenUIGuardScript = `;(function(){
'use strict';
function def(name,value){try{Object.defineProperty(window,name,{configurable:false,enumerable:false,writable:false,value:value});}catch(e){}}
def('print',function(){});
try{var exec=Document.prototype.execCommand;Document.prototype.execCommand=function(c){if(String(c).toLowerCase()==='print'){return false;}return exec.apply(this,arguments);};}catch(e){}
def('open',function(){return null;});
})();`

// hiddenPage 是取文本脚本的返回结构。
type hiddenPage struct {
	Title     string   `json:"title"`
	URL       string   `json:"url"`
	Truncated bool     `json:"truncated"`
	Text      string   `json:"text"`
	Links     []string `json:"links"`
}

// hiddenDecodePage 把 ExecuteScript 返回的 JSON 字符串字面量解成页面结构。
func hiddenDecodePage(raw string) (hiddenPage, error) {
	var page hiddenPage
	var inner string
	if err := json.Unmarshal([]byte(raw), &inner); err != nil {
		return page, fmt.Errorf("页面结果不是 JSON 字符串：%w", err)
	}
	if err := json.Unmarshal([]byte(inner), &page); err != nil {
		return page, fmt.Errorf("页面结果解析失败：%w", err)
	}
	if page.Links == nil {
		page.Links = []string{}
	}
	return page, nil
}

// hiddenProbe 就绪探针的返回结构。CT 是文档类型（document.contentType）。
type hiddenProbe struct {
	RS string `json:"rs"`
	N  int    `json:"n"`
	CT string `json:"ct"`
}

func hiddenDecodeProbe(raw string) (hiddenProbe, error) {
	var p hiddenProbe
	var inner string
	if err := json.Unmarshal([]byte(raw), &inner); err != nil {
		return p, err
	}
	if err := json.Unmarshal([]byte(inner), &p); err != nil {
		return p, err
	}
	return p, nil
}

// 回环代理合成响应的正文，与 netguard.ProxyRefusalBody / ProxyErrorBody 逐字一致（根包测试钉住）。
// 主文档拿到它们时按明确错误报，不把这句当成页面正文交给模型：
//   - refusal（403）：预检过了、拨号期校验没过——正是 DNS 重绑定的那一次；
//   - error（400 / 502）：代理转发不了（域名解析不了、源站连不上）。
const (
	hiddenProxyRefusal = "blocked by netguard"
	hiddenProxyError   = "netguard proxy error"
)

// hiddenIsProxyRefusal 报告一段页面正文是否其实是代理的合成响应。
func hiddenIsProxyRefusal(text string) (refusal bool, isProxy bool) {
	switch strings.TrimSpace(text) {
	case hiddenProxyRefusal:
		return true, true
	case hiddenProxyError:
		return false, true
	}
	return false, false
}

// hiddenResult 把页面结构转成绑定返回值。
func hiddenResult(page hiddenPage, settled bool, elapsed time.Duration) map[string]any {
	return map[string]any{
		"title":     page.Title,
		"url":       page.URL,
		"text":      page.Text,
		"links":     page.Links,
		"truncated": page.Truncated,
		"settled":   settled,
		"elapsedMs": elapsed.Milliseconds(),
	}
}
