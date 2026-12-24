package browser

// 浏览器使用标签页：内容区内嵌 WebView2（browser-use）。
// Windows 实现在 browser_windows.go / browser_com_windows.go，其余平台为 stub。
// 每个 AI 会话可通过 profileKey 获得独立的用户数据目录（cookie/登录态隔离）。

import (
	"context"
	"regexp"
	"time"
)

// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Emit 前端事件推送（根壳注入按窗口路由的 browser-* 事件出口）。
	Emit func(event string, data any)
	// Logf 诊断日志（根壳注入 writeAppLog）。
	Logf func(level, format string, args ...any)
	// ParentForCall 返回绑定调用方窗口的原生句柄（根壳用 callerWindow+NativeWindow）。
	// 浏览器控件归属发起它的窗口——不再按 Z 序猜「当前主窗口」。
	ParentForCall func(ctx context.Context) uintptr
	// FindParent 兜底宿主父窗口（根 platform_windows.go 的 findWailsWindow）：
	// 拿不到调用方窗口时使用（测试 / 非绑定路径）。
	FindParent func() uintptr

	// ---- 隐藏式只读浏览器（BrowserReadHidden）的依赖。缺任何一项隐藏读取都拒绝执行（fail-closed）。
	// 走注入而不是 import：internal/browser 不背网络策略与进程身份核验，测试也能换上假的。----
	// ValidateURL 是 http/https 地址的公网预检（根壳注入 netguard.ValidatePublicURL）。
	ValidateURL func(ctx context.Context, rawURL string) error
	// NewGuardProxy 新建一个只放行公网地址的回环代理（根壳注入 netguard.NewProxy）。
	NewGuardProxy func() (GuardProxy, error)
	// CountProfileProcesses 返回命令行归属 profileDir 的 WebView2 进程数（根壳注入 winutil）。
	CountProfileProcesses func(profileDir string) int
	// KillProfileProcesses 按身份核验终止这些进程并返回终止数（根壳注入 winutil；核验不过的不杀）。
	KillProfileProcesses func(profileDir string) (int, error)
	// HiddenProfileRoot 隐藏实例 profile 的父目录；空 = <应用数据根>/ProfileRoot。只给测试换临时目录用。
	HiddenProfileRoot string
	// VisibleProfileRoot 可见标签页实例 profile 的父目录；空 = <应用数据根>/ProfileRoot。
	// 与 HiddenProfileRoot 同口径：只给测试换临时目录用——此前可见实例无条件拼真实
	// AppData，手动探针与可见浏览器测试把 t-*_test profile 写进了真实目录（463MB 残留）。
	VisibleProfileRoot string
	// HiddenCloseBudget 隐藏实例关闭任务的上限；0 = 默认 3 秒。只给测试注入「宿主线程卡住」用。
	HiddenCloseBudget time.Duration
}

// GuardProxy 是隐藏实例专用的回环代理（宿主注入 netguard.Proxy）：浏览器侧只需要地址、拒绝计数与关闭。
type GuardProxy interface {
	Addr() string
	// Refusals 返回代理至今拒绝了多少个「目标不是公网地址」的请求（403）。
	Refusals() int64
	// RefusalsFor 是其中目标主机为 host（小写主机名）的那部分。拒绝要按目标主机归因：
	// 页面里指向内网的子资源被拒，不该把主文档的失败算成「被拒」。
	RefusalsFor(host string) int64
	Close() error
}

// Host 内嵌浏览器引擎。Windows 下持有 WebView2 宿主线程；其余平台为 stub。
type Host struct {
	deps Deps
}

// NewHost 构造浏览器宿主。
func NewHost(deps Deps) *Host { return &Host{deps: deps} }

func (d Deps) logf(level, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}

func (h *Host) logf(level, format string, args ...any) { h.deps.logf(level, format, args...) }

func (h *Host) emit(event string, data any) {
	if h.deps.Emit != nil {
		h.deps.Emit(event, data)
	}
}

const browserMaxInstances = 4

// browserReclaimGraceMs：满额淘汰的宽限期——最近这么久内被页面操作过（导航 / 求值 / 点击 /
// 截图）的后台实例不淘汰。Go 侧不知道会话是否正在跑 AI 轮次（AI 默认在后台离屏实例上操作），
// 宽限期就是它的替代保护：正在被 AI 使用的浏览器不会因为别的会话开了新浏览器被挤掉。
const browserReclaimGraceMs int64 = 120_000

// ProfileRoot 内嵌浏览器每个实例的 WebView2 用户数据根目录名（在应用数据目录下）。
// 关掉标签页不会回收这些目录，「存储与清理」按它列出可清除的实例数据（见 storage_app.go）。
const ProfileRoot = "BrowserSessions"

var browserProfileKeyRule = regexp.MustCompile(`[^A-Za-z0-9_\-]`)

// sanitizeBrowserProfileKey 把 profileKey 清洗成安全的目录名片段。
func sanitizeBrowserProfileKey(key string) string {
	cleaned := browserProfileKeyRule.ReplaceAllString(key, "_")
	if len(cleaned) > 64 {
		cleaned = cleaned[:64]
	}
	return cleaned
}

// browserNewWindowGuardScript 在每个页面文档创建时、页面自身脚本之前注入：
// 把「开新窗口」请求统一改为当前标签页内跳转。WebView2 遇到 target=_blank 链接
// 或 window.open 时默认会弹出一个脱离应用 UI 的原生浮动窗口（带系统标题栏/地址栏），
// 与内嵌标签页体验割裂。底层 edge.Chromium 封装未暴露 NewWindowRequested 回调，
// 且项目有过 COM 回调 panic 闪退的教训，故用初始化脚本在 DOM/JS 层拦截，改动最小。
//
// 注意取舍：覆盖 window.open 会让依赖弹窗做功能的页面改为页内跳转；对内嵌浏览器
// 而言这是期望行为（原生弹窗本就不受应用控制），因此接受。
const browserNewWindowGuardScript = `;(function(){
'use strict';
// 1) JS 主动开新窗口：改为当前页跳转
try {
  window.open = function(u){
    if(u){ window.location.href = String(u); }
    return null;
  };
} catch(e){}
// 2) 把 a/area/form 的 target=_blank（及别名）改成 _self，捕获阶段早于页面 handler
function __cadtRetarget(el){
  try {
    if(!el || !el.getAttribute) return;
    var t = (el.getAttribute('target')||'').toLowerCase();
    if(t === '_blank' || t === '_new' || t === 'new') el.setAttribute('target','_self');
  } catch(e){}
}
document.addEventListener('click', function(e){
  try {
    var n = e.target;
    if(n && n.closest){
      var a = n.closest('a[target],area[target]');
      if(a) __cadtRetarget(a);
    }
  } catch(e){}
}, true);
document.addEventListener('submit', function(e){ __cadtRetarget(e.target); }, true);
})();`
