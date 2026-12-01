package main

// app_lifecycle_test.go：应用级服务启停表的契约。
//
// 这张表是「启动/收口」的唯一真源，表一歪就是「起了不收」或「收了没起」。
// 这里只断言结构（名字、两端的函数、顺序），不真的启停服务——启停会拉子进程。

import (
	"strings"
	"testing"
)

func TestAppServiceTableContract(t *testing.T) {
	table := (&App{}).appServiceTable()
	if len(table) == 0 {
		t.Fatal("应用级服务表为空： orchestrator / MCP / 插件后台服务都没人拉起了")
	}
	index := map[string]int{}
	for i, svc := range table {
		if strings.TrimSpace(svc.name) == "" {
			t.Fatalf("第 %d 项没有名字（收口日志里会看不出是谁）", i)
		}
		if svc.start == nil {
			t.Fatalf("%s 没有 start：登记了却永不启动", svc.name)
		}
		if svc.stop == nil {
			t.Fatalf("%s 没有 stop：起了不收，子进程会留到进程被杀", svc.name)
		}
		if prev, dup := index[svc.name]; dup {
			t.Fatalf("%s 重复登记（第 %d 与第 %d 项）", svc.name, prev, i)
		}
		index[svc.name] = i
	}
}

// TestAppServiceStopOrder 把「收口顺序」的约定钉住：收口是逆序，所以声明顺序
// 必须让 MCP 晚于插件后台服务（MCP 先停）、编排引擎最靠前（最后停）。
func TestAppServiceStopOrder(t *testing.T) {
	table := (&App{}).appServiceTable()
	index := map[string]int{}
	for i, svc := range table {
		index[svc.name] = i
	}
	mcpAt, ok := index["mcp"]
	if !ok {
		t.Fatal("服务表里没有 mcp")
	}
	pluginsAt, ok := index["plugin-services"]
	if !ok {
		t.Fatal("服务表里没有 plugin-services")
	}
	if mcpAt <= pluginsAt {
		t.Fatalf("收口按逆序执行：mcp(第 %d 项) 应晚于 plugin-services(第 %d 项) 才先停", mcpAt, pluginsAt)
	}
	if at, ok := index["orchestration"]; !ok || at != 0 {
		t.Fatalf("编排引擎应排第 0 位（最后停）：实际 %d", at)
	}
}
