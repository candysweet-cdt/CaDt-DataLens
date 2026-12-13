// 本目录是「运行代码」功能的样例语料，不是仓库主模块的一部分。
// 这里必须有一份独立的 go.mod：同目录既有 hello.go（package main）又有 hello.c /
// compile-error.c，只要 go 工具链按主模块加载它，CGO_ENABLED=1 的机器上就会报
// 「C source files not allowed when not using cgo or SWIG」，把 go test ./... 打成红灯。
// 有独立 go.mod 后，主模块的 ./... 不再下钻到这里；F5 跑 hello.go 不受影响。
module cadt.samples/run-code

go 1.21
