package main

// convert_cli.go：--convert 的隐藏窗口、前端回调与进程退出。
// internal/convertcli 负责参数、任务与结果输出。

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	"datalens/internal/convertcli"
)

// GetConvertRequest 供前端在 CLI 转换模式下读取任务；普通窗口返回空串。
func (a *App) GetConvertRequest() string {
	if a.convert == nil {
		return ""
	}
	data, err := json.Marshal(convertcli.Request{Jobs: a.convert.Jobs, To: a.convert.To, Stdout: a.convert.Stdout})
	if err != nil {
		return ""
	}
	return string(data)
}

// FinishConvert 写回转换结果并退出隐藏窗口。
func (a *App) FinishConvert(payload string) error {
	if a.convert == nil {
		return errors.New("当前不是转换模式")
	}
	var data convertcli.Payload
	if err := json.Unmarshal([]byte(payload), &data); err != nil {
		fmt.Fprintf(os.Stderr, "转换结果格式无效：%v\n", err)
		a.finishConvert(1)
		return err
	}
	exitCode, err := convertcli.WriteConversionResults(data, os.Stdout, os.Stderr)
	a.finishConvert(exitCode)
	return err
}

func (a *App) finishConvert(exitCode int) {
	a.convertExitCode = exitCode
	a.convertDone.Store(true)
	go quitApp()
}

func (a *App) waitConvertTimeout() {
	go func() {
		<-time.After(30 * time.Second)
		if !a.convertDone.Load() {
			fmt.Fprintln(os.Stderr, "转换超时：前端未返回结果")
			a.convertExitCode = 1
			os.Exit(1)
		}
	}()
}
