package plugins

// testconfig_test.go：测试用的内存配置。
//
// 迁移后不再有包级钩子可改：依赖随 Manager 走，所以这里提供一个
// 内存 ConfigStore + newTestManager()。收益是测试之间不再共享全局状态——
// 以前改 Logf/OnBulkMutate 要手动存旧值再恢复，现在各测各的实例。

var testCfg struct {
	pathMode string
	disabled []string
	source   string
}

type testConfigStore struct{}

func (testConfigStore) Load() Config {
	mode := testCfg.pathMode
	if mode == "" {
		mode = "portable"
	}
	source := testCfg.source
	if source == "" {
		source = MarketSourceGitee
	}
	return Config{
		PluginsPathMode: mode,
		DisabledPlugins: append([]string(nil), testCfg.disabled...),
		DataSource:      source,
	}
}

func (s testConfigStore) Update(change func(*Config)) error {
	c := s.Load()
	change(&c)
	testCfg.pathMode = c.PluginsPathMode
	testCfg.disabled = append([]string(nil), c.DisabledPlugins...)
	testCfg.source = NormalizeMarketSource(c.DataSource)
	return nil
}

// testDeps 是测试默认依赖：静默日志 + 内存配置。
func testDeps() Deps {
	return Deps{
		Logf:   func(string, string, ...any) {},
		Config: testConfigStore{},
	}
}

// newTestManager 返回带测试依赖的引擎。
func newTestManager() *Manager { return NewManager(testDeps()) }

func resetTestConfig() {
	testCfg.pathMode = "portable"
	testCfg.disabled = nil
	testCfg.source = MarketSourceGitee
}
