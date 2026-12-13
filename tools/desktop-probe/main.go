// 独立探针入口，和 DataLens 的 --desktop-worker 共享同一份执行逻辑。
// CLI 诊断子命令不进入应用工具面。
package main

import "desktopprobe/engine"

func main() { engine.ProbeCLI() }
