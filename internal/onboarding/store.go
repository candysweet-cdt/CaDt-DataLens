// onboarding：首次启动向导的完成记录（AppData/onboarding.json）。
//
// 为什么单独一个文件而不是塞进 config.json：config.json 是「用户配置」，向导是否走过
// 是「运行记录」——前者会被设置页整份读写，后者只该由向导自己写。混在一起后，用户
// 在设置里改任何一项都可能连带覆盖掉完成标记（Save 是整份覆盖写）。
//
// 判定只有一条：**文件里的版本号等于当前版本、且 Done 为真**才算走过。
// 版本不符（含没有 version 字段的旧文件）、文件缺失、JSON 损坏、目录不可用，一律重新弹。
// 也就是说这份文件坏掉 = 重新看一遍引导，代价只是一次点击，比让应用起不来好。
//
// 版本号用来处理「引导内容改了，但用户已经勾过完成」。改向导的任何一屏（增删步骤、
// 换模式、改选项）都必须把 CurrentVersion 加一，否则老用户永远看不到新内容。
package onboarding

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"datalens/internal/appdata"
	"datalens/internal/atomfile"
)

// CurrentVersion 是当前向导的版本号。**改动向导内容时必须 +1**：
// 版本不符的文件会被当成「没走过」，让用户按新内容重走一遍。
const CurrentVersion = 2

// State 是 onboarding.json 的磁盘结构。
type State struct {
	// Version 是写这份文件时的向导版本。与 CurrentVersion 不等即视为过期。
	Version int `json:"version"`
	// Done 为真表示用户走完过当前版本的向导（或主动跳过）。
	Done bool `json:"done"`
	// Mode 是当时选的模式，空串表示跳过时没选。取值见下面的常量。
	Mode string `json:"mode,omitempty"`
	// At 是完成时间（RFC3339），只作记录，不参与判定。
	At string `json:"at,omitempty"`
}

// 三种模式的 id。与前端 onboarding/preview.ts 的 Mode 一一对应。
const (
	ModeCode   = "code"
	ModeOffice = "office"
	ModeLite   = "lite"
)

// NormalizeMode 只认三种模式，其余一律归一为空串（＝没选）。
func NormalizeMode(mode string) string {
	switch mode {
	case ModeCode, ModeOffice, ModeLite:
		return mode
	}
	return ""
}

// Path 返回 onboarding.json 的绝对路径（应用数据根不可用时返回空串）。
func Path() string {
	root := appdata.Root()
	if root == "" {
		return ""
	}
	return filepath.Join(root, "onboarding.json")
}

// Read 宽容读：文件缺失、JSON 损坏、目录不可用、版本不符一律当作「还没走完」。
//
// 版本不符时**保留 Mode**：用户上次选过办公模式，重走时那张卡还是亮的，无需重选。
func Read() State {
	fresh := State{Version: CurrentVersion}
	path := Path()
	if path == "" {
		return fresh
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return fresh
	}
	var st State
	if json.Unmarshal(raw, &st) != nil {
		return fresh
	}
	st.Mode = NormalizeMode(st.Mode)
	if st.Version != CurrentVersion {
		// 过期：标记为「没走过」，但把上次的模式带出去当前置选项。
		return State{Version: CurrentVersion, Mode: st.Mode}
	}
	return st
}

// Save 整份覆盖写（先建目录，再原子写）。
func Save(st State) error {
	path := Path()
	if path == "" {
		return fmt.Errorf("无法定位应用数据目录")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	return atomfile.WriteFileAtomicMode(path, raw, 0o644)
}

// MarkDone 记录「走完了 + 选了哪个模式」，是向导完成按钮的落点。
func MarkDone(mode string) error {
	return Save(State{
		Version: CurrentVersion,
		Done:    true,
		Mode:    NormalizeMode(mode),
		At:      time.Now().Format(time.RFC3339),
	})
}

// Reset 清掉完成标记，让下次启动重新弹。预留给「恢复出厂」类操作，
// 当前「重新查看引导」走的是前端 open()，不改文件（看一遍不等于重置状态）。
func Reset() error {
	return Save(State{Version: CurrentVersion})
}
