// Package appservices：插件声明的后台服务托管——统一注册、自启、健康检查、停止与退出清理。
// 引擎不 import main；进程启停复用 internal/procctl（取消即杀整棵进程树），
// 防黑窗走 internal/executil；平台相关符号不出现在本包平台无关文件里。
package appservices

import (
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	StateStopped  = "stopped"
	StateStarting = "starting"
	StateRunning  = "running"
	StateFailed   = "failed"

	defaultPollIntervalMs = 3000
	defaultLogCapBytes    = 256 << 10
	healthFailThreshold   = 5
	procIDPrefix          = "appsvc:"
	maxPortBindings       = 8
)

var (
	serviceIDRule = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	portEnvRule   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
)

// Spec 是插件声明的一个后台服务。HealthURL 为空时只按进程存活判定健康。
type Spec struct {
	ID   string   `json:"id"`
	Exe  string   `json:"exe"`
	Args []string `json:"args"`
	Cwd  string   `json:"cwd"`
	// PluginDir 是插件安装目录（由前端补）：自带运行时从 <PluginDir>/runtime/ 找。
	// 留空时退回 Cwd。它不改变启动目标，只影响解析顺序。
	PluginDir      string `json:"pluginDir,omitempty"`
	HealthURL      string `json:"healthURL,omitempty"`
	AutoStart      bool   `json:"autoStart,omitempty"`
	PollIntervalMs int    `json:"pollIntervalMs,omitempty"`
	LogCapBytes    int    `json:"logCapBytes,omitempty"`
	// Requires 声明额外运行时依赖（如 node ≥ 24.9），启动前逐条探测并校验版本。
	Requires []Requirement `json:"requires,omitempty"`
	// Ports 请宿主分配空闲端口并以环境变量注入；HealthURL 里的 {PORT} 用同一端口替换。
	Ports []PortBinding `json:"ports,omitempty"`
}

// PortBinding 声明一个由宿主分配的端口。
type PortBinding struct {
	Env    string `json:"env"`
	Health bool   `json:"health,omitempty"` // healthURL 里的 {PORT} 用这个端口
}

// Status 是一次查询的状态快照。StartedAt 为 Unix 毫秒，0 表示未启动。
// Reason 是失败分类（见 Reason* 常量），LastError 保留原文——插件据此给用户
// 可执行的提示（「装 Node 24+」而不是裸的 failed）。
type Status struct {
	ID        string `json:"id"`
	State     string `json:"state"`
	Pid       int    `json:"pid"`
	Reason    string `json:"reason,omitempty"`
	LastError string `json:"lastError,omitempty"`
	StartedAt int64  `json:"startedAt,omitempty"`
	HealthOK  bool   `json:"healthOK"`
}

// 失败分类：只覆盖「用户/插件作者能据此采取动作」的几类。
const (
	ReasonMissingRuntime  = "missingRuntime"  // 依赖找不到
	ReasonVersionMismatch = "versionMismatch" // 依赖版本低于要求
	ReasonPortUnavailable = "portUnavailable" // 端口分配失败
	ReasonCwdMissing      = "cwdMissing"      // 工作目录不可用
	ReasonSpawnFailed     = "spawnFailed"     // 起进程失败
	ReasonExited          = "exited"          // 进程自然退出
	ReasonHealthTimeout   = "healthTimeout"   // 健康检查连续失败
)

type service struct {
	spec         Spec
	mu           sync.Mutex
	state        string
	pid          int
	reason       string
	lastError    string
	startedAt    int64
	healthOK     bool
	stopping     bool
	healthFailed bool // 健康检查判死并主动杀进程：watchProcess 不要用退出码覆盖原因
	logs         []string
	logBytes     int
	healthCancel func()
	// healthURL 是运行时解析后的探活地址（{PORT} 已替换），留空表示只看进程存活。
	healthURL string
}

func newService(spec Spec) *service {
	return &service{spec: spec, state: StateStopped, healthOK: spec.HealthURL == "", healthURL: spec.HealthURL}
}

// Registry 是服务注册表。Sync 是前端唯一真源推送入口；Start/Stop 供设置页手动操作。
//
// 多窗口（2026-11-29）：声明按 **owner**（调用方窗口名）分槽存放，生效集合取所有
// owner 的并集——与 internal/watch 的 WatchWorkspaceFor(owner, root) 同构。原先的
// 「后一次 Sync 覆盖前一次」会让第二个窗口的插件加载把第一个窗口在用的服务停掉
// （启动竞态 / 两窗可见集合不同都触发）。owner 为空串时归入同一槽，退化为旧的
// 单真源语义，供测试与非绑定路径使用。
type Registry struct {
	mu       sync.RWMutex
	deps     Deps
	decls    map[string]map[string]Spec // owner → 服务 id → spec
	services map[string]*service        // 所有 owner 声明的并集（实际生效集合）
	client   *http.Client
}

// New 构造注册表。依赖走构造函数注入（2026-12-01 deps 契约），不再有包级 Logf。
func New(deps Deps) *Registry {
	return &Registry{
		deps:     deps,
		decls:    map[string]map[string]Spec{},
		services: map[string]*service{},
		client:   &http.Client{Timeout: healthTimeout},
	}
}

func normalizeSpec(spec Spec) (Spec, error) {
	spec.ID = strings.TrimSpace(spec.ID)
	spec.Exe = strings.TrimSpace(spec.Exe)
	spec.Cwd = strings.TrimSpace(spec.Cwd)
	spec.PluginDir = strings.TrimSpace(spec.PluginDir)
	spec.HealthURL = strings.TrimSpace(spec.HealthURL)
	if !serviceIDRule.MatchString(spec.ID) {
		return spec, fmt.Errorf("服务 id 无效：%q", spec.ID)
	}
	if spec.Exe == "" {
		return spec, fmt.Errorf("服务 %s 缺少 exe", spec.ID)
	}
	if len(spec.Args) > 128 {
		return spec, fmt.Errorf("服务 %s 参数超过 128 个", spec.ID)
	}
	if spec.HealthURL != "" && !strings.HasPrefix(spec.HealthURL, "http://") && !strings.HasPrefix(spec.HealthURL, "https://") {
		return spec, fmt.Errorf("服务 %s 的 healthURL 仅支持 http/https", spec.ID)
	}
	if spec.PollIntervalMs <= 0 {
		spec.PollIntervalMs = defaultPollIntervalMs
	}
	if spec.PollIntervalMs < 500 {
		spec.PollIntervalMs = 500
	}
	if spec.LogCapBytes <= 0 {
		spec.LogCapBytes = defaultLogCapBytes
	}
	if err := normalizeRequirements(spec.ID, &spec); err != nil {
		return spec, err
	}
	if err := normalizePorts(spec.ID, &spec); err != nil {
		return spec, err
	}
	return spec, nil
}

// normalizeRequirements 校验依赖声明：数量上限、名字字符集、去重、版本号形状。
// 版本号必须形如 1 / 1.2 / v1.2.3——否则 vercmp 会把任意字符串当 0 处理，静默错判。
func normalizeRequirements(serviceID string, spec *Spec) error {
	if len(spec.Requires) > maxRequirements {
		return fmt.Errorf("服务 %s 的 requires 超过 %d 条", serviceID, maxRequirements)
	}
	if len(spec.Requires) == 0 {
		spec.Requires = nil
		return nil
	}
	seen := map[string]bool{}
	out := make([]Requirement, 0, len(spec.Requires))
	for _, req := range spec.Requires {
		name := strings.TrimSpace(req.Name)
		if name == "" {
			return fmt.Errorf("服务 %s 的 requires 里有空名字", serviceID)
		}
		if !executableNameRule.MatchString(name) {
			return fmt.Errorf("服务 %s 的依赖名无效：%q", serviceID, req.Name)
		}
		if seen[strings.ToLower(name)] {
			continue
		}
		seen[strings.ToLower(name)] = true
		minVersion := strings.TrimSpace(req.MinVersion)
		if minVersion != "" && !minVersionRule.MatchString(minVersion) {
			return fmt.Errorf("服务 %s 的依赖 %s 版本号无效：%q（需形如 24.9 或 v24.9.0）", serviceID, name, req.MinVersion)
		}
		out = append(out, Requirement{Name: name, MinVersion: minVersion})
	}
	spec.Requires = out
	return nil
}

// normalizePorts 校验端口声明：数量上限、环境变量名、去重、health 占位唯一且有对应占位符。
func normalizePorts(serviceID string, spec *Spec) error {
	if len(spec.Ports) > maxPortBindings {
		return fmt.Errorf("服务 %s 的 ports 超过 %d 条", serviceID, maxPortBindings)
	}
	if len(spec.Ports) == 0 {
		spec.Ports = nil
		return nil
	}
	seen := map[string]bool{}
	healthSeen := false
	out := make([]PortBinding, 0, len(spec.Ports))
	for _, binding := range spec.Ports {
		env := strings.TrimSpace(binding.Env)
		if !portEnvRule.MatchString(env) {
			return fmt.Errorf("服务 %s 的端口环境变量名无效：%q", serviceID, binding.Env)
		}
		if seen[env] {
			continue
		}
		seen[env] = true
		if binding.Health {
			if healthSeen {
				return fmt.Errorf("服务 %s 只能有一个端口绑定 health 占位", serviceID)
			}
			if !strings.Contains(spec.HealthURL, "{PORT}") {
				return fmt.Errorf("服务 %s 声明了 health 端口，但 healthURL 里没有 {PORT} 占位", serviceID)
			}
			healthSeen = true
		}
		out = append(out, PortBinding{Env: env, Health: binding.Health})
	}
	spec.Ports = out
	return nil
}

// Register 新增或替换一个服务声明；重复 id 返回错误（批量同步请用 Sync）。
func (r *Registry) Register(spec Spec) error {
	normalized, err := normalizeSpec(spec)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, exists := r.services[normalized.ID]; exists {
		return fmt.Errorf("服务 %s 已注册", normalized.ID)
	}
	r.services[normalized.ID] = newService(normalized)
	return nil
}

// Sync 推送某个 owner（调用方窗口）的服务声明。其余 owner 的声明保持不变，实际生效
// 集合 = 所有 owner 声明的并集：不再出现在并集里的服务停止并移除，spec 变化的服务
// 重启，autoStart 的服务拉起。插件每次 loadPlugins 后调用一次。
func (r *Registry) Sync(owner string, specs []Spec) error {
	wanted, err := normalizeAll(specs)
	if err != nil {
		return err
	}
	owner = strings.TrimSpace(owner)

	r.mu.Lock()
	if r.decls == nil {
		r.decls = map[string]map[string]Spec{}
	}
	if len(wanted) == 0 {
		delete(r.decls, owner)
	} else {
		r.decls[owner] = wanted
	}
	merged, conflicts := mergeDecls(r.decls)
	auto := r.reconcileLocked(merged)
	r.mu.Unlock()

	for _, c := range conflicts {
		r.logf("warn", "后台服务 %s 的声明冲突：%s 与 %s 不一致，保留 %s 的声明", c.ID, c.Owner, c.KeptBy, c.KeptBy)
	}
	r.startAuto(auto)
	return nil
}

// DropOwner 撤掉一个 owner 的全部声明（窗口关闭时调用）：它声明过的服务若没有别的
// owner 还声明，就会被停止并移除。
func (r *Registry) DropOwner(owner string) error {
	owner = strings.TrimSpace(owner)
	if owner == "" {
		return nil
	}
	r.mu.Lock()
	if _, ok := r.decls[owner]; !ok {
		r.mu.Unlock()
		return nil
	}
	delete(r.decls, owner)
	merged, _ := mergeDecls(r.decls)
	auto := r.reconcileLocked(merged)
	r.mu.Unlock()
	r.startAuto(auto)
	return nil
}

// normalizeAll 归一化一份声明并查重（同一份声明里 id 重复视为错误）。
func normalizeAll(specs []Spec) (map[string]Spec, error) {
	wanted := make(map[string]Spec, len(specs))
	for _, raw := range specs {
		spec, err := normalizeSpec(raw)
		if err != nil {
			return nil, err
		}
		if _, dup := wanted[spec.ID]; dup {
			return nil, fmt.Errorf("服务 %s 在一次声明里重复出现", spec.ID)
		}
		wanted[spec.ID] = spec
	}
	return wanted, nil
}

// declConflict 是同 id 不同 spec 的声明冲突，只为留痕（保留 KeptBy 那份）。
type declConflict struct {
	ID     string
	Owner  string
	KeptBy string
}

// mergeDecls 把所有 owner 的声明合成一份。同 id 且 spec 相等 → 合并；不等 → 按 owner
// 字典序保留第一份并记冲突。确定性比「谁先到」重要：两窗口对同一插件的 spec 本该
// 一致，不一致说明插件目录或声明漂移，静默重启只会掩盖问题。
func mergeDecls(decls map[string]map[string]Spec) (map[string]Spec, []declConflict) {
	owners := make([]string, 0, len(decls))
	for owner := range decls {
		owners = append(owners, owner)
	}
	sort.Strings(owners)

	merged := map[string]Spec{}
	keptBy := map[string]string{}
	var conflicts []declConflict
	for _, owner := range owners {
		for id, spec := range decls[owner] {
			current, ok := merged[id]
			if !ok {
				merged[id] = spec
				keptBy[id] = owner
				continue
			}
			if !specEqual(current, spec) {
				conflicts = append(conflicts, declConflict{ID: id, Owner: owner, KeptBy: keptBy[id]})
			}
		}
	}
	sort.Slice(conflicts, func(i, j int) bool {
		if conflicts[i].ID != conflicts[j].ID {
			return conflicts[i].ID < conflicts[j].ID
		}
		return conflicts[i].Owner < conflicts[j].Owner
	})
	return merged, conflicts
}

// reconcileLocked 按合成后的声明对齐注册表，返回需要自启的服务（锁外拉起）。
// 调用方必须持有 r.mu。
func (r *Registry) reconcileLocked(merged map[string]Spec) []*service {
	for id, svc := range r.services {
		if _, ok := merged[id]; !ok {
			r.stopLocked(svc)
			delete(r.services, id)
			continue
		}
		svc.mu.Lock()
		changed := !specEqual(svc.spec, merged[id])
		svc.mu.Unlock()
		if changed {
			r.stopLocked(svc)
			r.services[id] = newService(merged[id])
		}
	}
	for id, spec := range merged {
		if _, ok := r.services[id]; !ok {
			r.services[id] = newService(spec)
		}
	}
	auto := make([]*service, 0, len(r.services))
	for _, svc := range r.services {
		if svc.spec.AutoStart {
			auto = append(auto, svc)
		}
	}
	return auto
}

// startAuto 拉起 autoStart 服务；已在运行 / 启动中的由 start 幂等返回。
func (r *Registry) startAuto(svcs []*service) {
	for _, svc := range svcs {
		if err := r.start(svc); err != nil {
			r.logf("warn", "后台服务 %s 自启失败：%v", svc.spec.ID, err)
		}
	}
}

func specEqual(a, b Spec) bool {
	if a.Exe != b.Exe || a.Cwd != b.Cwd || a.PluginDir != b.PluginDir ||
		a.HealthURL != b.HealthURL || a.AutoStart != b.AutoStart {
		return false
	}
	if len(a.Args) != len(b.Args) {
		return false
	}
	for i := range a.Args {
		if a.Args[i] != b.Args[i] {
			return false
		}
	}
	if len(a.Requires) != len(b.Requires) || len(a.Ports) != len(b.Ports) {
		return false
	}
	for i := range a.Requires {
		if a.Requires[i] != b.Requires[i] {
			return false
		}
	}
	for i := range a.Ports {
		if a.Ports[i] != b.Ports[i] {
			return false
		}
	}
	return true
}

func (r *Registry) lookup(id string) (*service, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	svc, ok := r.services[strings.TrimSpace(id)]
	if !ok {
		return nil, fmt.Errorf("服务 %s 未注册", id)
	}
	return svc, nil
}

// Start 启动一个服务；已在运行或启动中时幂等返回。
func (r *Registry) Start(id string) error {
	svc, err := r.lookup(id)
	if err != nil {
		return err
	}
	return r.start(svc)
}

// Stop 停止一个服务。
func (r *Registry) Stop(id string) error {
	svc, err := r.lookup(id)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stopLocked(svc)
	return nil
}

// Status 返回单个服务的状态快照。
func (r *Registry) Status(id string) (Status, bool) {
	svc, err := r.lookup(id)
	if err != nil {
		return Status{}, false
	}
	return svc.snapshot(), true
}

// List 返回所有服务的状态快照（按 id 排序由调用方决定，这里按注册顺序）。
func (r *Registry) List() []Status {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]Status, 0, len(r.services))
	for _, svc := range r.services {
		out = append(out, svc.snapshot())
	}
	return out
}

// Logs 返回服务的日志行快照。
func (r *Registry) Logs(id string) []string {
	svc, err := r.lookup(id)
	if err != nil {
		return nil
	}
	svc.mu.Lock()
	defer svc.mu.Unlock()
	return append([]string(nil), svc.logs...)
}

// StartAll 启动所有声明了 autoStart 的服务。
func (r *Registry) StartAll() {
	r.mu.RLock()
	auto := make([]*service, 0, len(r.services))
	for _, svc := range r.services {
		if svc.spec.AutoStart {
			auto = append(auto, svc)
		}
	}
	r.mu.RUnlock()
	r.startAuto(auto)
}

// StopAll 停止所有服务（应用退出时调用）。
func (r *Registry) StopAll() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, svc := range r.services {
		r.stopLocked(svc)
	}
}

func (s *service) snapshot() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Status{
		ID: s.spec.ID, State: s.state, Pid: s.pid, Reason: s.reason,
		LastError: s.lastError, StartedAt: s.startedAt, HealthOK: s.healthOK,
	}
}

// 供测试注入时钟间隔，避免真实等待。
var healthTimeout = 2 * time.Second
