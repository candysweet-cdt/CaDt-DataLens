//go:build windows

package integration

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows/registry"
)

func TestCommandHelpers(t *testing.T) {
	if got := commandFor(`C:\Tools\CaDt-DataLens.exe`, "%1"); got != `"C:\Tools\CaDt-DataLens.exe" "%1"` {
		t.Fatalf("commandFor = %q", got)
	}
	if !commandMatches(`"C:\Tools\CaDt-DataLens.exe" "%1"`, `C:\Tools\CaDt-DataLens.exe`) {
		t.Fatal("commandMatches should match the executable")
	}
	if commandMatches(`"C:\Other\app.exe" "%1"`, `C:\Tools\CaDt-DataLens.exe`) {
		t.Fatal("commandMatches matched a different executable")
	}
}

func TestIntegrationStatusReadable(t *testing.T) {
	status, err := (&Registrar{}).GetIntegrationStatus()
	if err != nil {
		t.Fatal(err)
	}
	if status.Executable == "" {
		t.Fatal("empty executable path")
	}
}

func TestRegistryHelpersRoundTrip(t *testing.T) {
	root := `Software\CaDt-DataLensTest`
	_ = deleteKeyTree(root)
	defer deleteKeyTree(root)

	path := root + `\nested\child`
	if err := setString(path, "", "value"); err != nil {
		t.Fatal(err)
	}
	if got := readDefault(path); got != "value" {
		t.Fatalf("readDefault = %q", got)
	}
	key, _, err := registry.CreateKey(registry.CURRENT_USER, path, registry.ALL_ACCESS)
	if err != nil {
		t.Fatal(err)
	}
	if err := setNoneValue(key, assocProgID); err != nil {
		key.Close()
		t.Fatal(err)
	}
	size, valueType, err := key.GetValue(assocProgID, nil)
	key.Close()
	if err != nil {
		t.Fatal(err)
	}
	if valueType != registry.NONE || size != 0 {
		t.Fatalf("REG_NONE value = type %d, len %d", valueType, size)
	}
	if err := deleteKeyTree(root); err != nil {
		t.Fatal(err)
	}
}

// TestFileAssociationRoundTrip 验证每后缀独立 ProgID + SystemFileAssociations
// 双写与撤销清理。会真实写 HKCU（与 TestSetPathRegisteredRoundTrip 同口径），
// 结束时还原成原状态。
//
// 注意：测试跑在 *.test.exe 上，os.Executable() 与真实安装路径不同，
// GetIntegrationStatus 又按 os.Executable() 比对命令——拿它判断「是否已注册」
// 会把本机真实关联误判成未注册，收尾时当垃圾卸载掉。所以收尾以「当前在册的
// exe 路径」为准还原（registeredExe）。
func TestFileAssociationRoundTrip(t *testing.T) {
	app := &Registrar{}
	registered := registeredExe()
	restore := func() {
		// 先清掉按测试二进制写入的注册（含 Applications\<测试 exe> 键），
		// 再还原到原先在册的 exe 路径；原先没有注册就保持未注册。
		_ = app.SetFileAssociation(false)
		if registered != "" {
			_ = RegisterFileAssociation(registered)
		}
	}
	defer restore()

	if err := app.SetFileAssociation(true); err != nil {
		t.Fatalf("开启文件关联失败: %v", err)
	}
	on, _ := app.GetIntegrationStatus()
	if !on.FileAssoc {
		t.Fatal("开启后应已注册")
	}
	// 抽查一个新 ProgID 与 SystemFileAssociations 图标值确实落盘。
	if got := readDefault(classesRoot + progIDFor("json") + `\shell\open\command`); got == "" {
		t.Fatal("新 ProgID 的 open 命令未写入")
	}
	if got := readDefault(classesRoot + `SystemFileAssociations\.json\DefaultIcon`); got == "" {
		t.Fatal("SystemFileAssociations\\DefaultIcon 未写入")
	}
	// 图标应已解包到应用数据目录。
	dir, err := iconDir()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "json.ico")); err != nil {
		t.Fatalf("图标未解包: %v", err)
	}
	// 每个 ProgID 都必须带 AllowSilentDefaultTakeOver：缺了它 Win11 会把系统默认
	// 关联压成「选择一个应用」（.cmd / .bat / .js 实测复现，见 assocIgnoreDefaultFlag）。
	for _, path := range []string{
		classesRoot + assocProgID,
		classesRoot + progIDFor("json"),
		classesRoot + progIDFor("cmd"),
	} {
		if !hasValue(path, assocIgnoreDefaultFlag) {
			t.Fatalf("%s 缺少 %s", path, assocIgnoreDefaultFlag)
		}
	}

	if err := app.SetFileAssociation(false); err != nil {
		t.Fatalf("关闭文件关联失败: %v", err)
	}
	off, _ := app.GetIntegrationStatus()
	if off.FileAssoc {
		t.Fatal("关闭后应未注册")
	}
	if got := readDefault(classesRoot + progIDFor("json") + `\shell\open\command`); got != "" {
		t.Fatalf("关闭后新 ProgID 残留: %q", got)
	}
	if _, err := os.Stat(filepath.Join(dir, "json.ico")); !os.IsNotExist(err) {
		t.Fatalf("关闭后图标目录应清理, stat err = %v", err)
	}
}

func TestSetPathRegisteredRoundTrip(t *testing.T) {
	app := &Registrar{}

	// 记录初始状态，结束后还原
	statusBefore, err := app.GetIntegrationStatus()
	if err != nil {
		t.Fatal(err)
	}

	// 开启
	if err := app.SetPathRegistered(true); err != nil {
		t.Fatalf("开启 PATH 注册失败: %v", err)
	}
	statusOn, _ := app.GetIntegrationStatus()
	if !statusOn.PathRegistered {
		t.Fatal("开启后应已注册")
	}

	// 关闭
	if err := app.SetPathRegistered(false); err != nil {
		t.Fatalf("关闭 PATH 注册失败: %v", err)
	}
	statusOff, _ := app.GetIntegrationStatus()
	if statusOff.PathRegistered {
		t.Fatal("关闭后应取消注册")
	}

	// 还原初始状态
	if statusBefore.PathRegistered {
		app.SetPathRegistered(true)
	}
}

// registeredExe 返回当前在册文件关联指向的可执行文件路径（旧统一 ProgID 优先，
// 其次新 ProgID）；没有在册关联时返回空串。
func registeredExe() string {
	for _, path := range []string{
		classesRoot + assocProgID + `\shell\open\command`,
		classesRoot + progIDFor("json") + `\shell\open\command`,
	} {
		if exe := exeFromCommand(readDefault(path)); exe != "" {
			return exe
		}
	}
	return ""
}

// exeFromCommand 从 `"<exe>" "%1"` 形式的 open 命令里取出可执行文件路径。
func exeFromCommand(cmd string) string {
	cmd = strings.TrimSpace(cmd)
	if !strings.HasPrefix(cmd, `"`) {
		return ""
	}
	rest := cmd[1:]
	if i := strings.Index(rest, `"`); i >= 0 {
		return rest[:i]
	}
	return ""
}

// hasValue 报告 path 下是否存在名为 name 的值（只关心存在性，不校验类型）。
func hasValue(path, name string) bool {
	key, err := registry.OpenKey(registry.CURRENT_USER, path, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer key.Close()
	names, err := key.ReadValueNames(-1)
	if err != nil {
		return false
	}
	for _, n := range names {
		if strings.EqualFold(n, name) {
			return true
		}
	}
	return false
}
