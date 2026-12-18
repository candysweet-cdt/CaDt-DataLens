package main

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

func (a *App) FinishConvert(payload string) (err error) {
	if a.convert == nil {
		return errors.New("当前不是转换模式")
	}
	if !a.convertRun.Begin() {
		return errors.New("本批转换已收到结果或已终止")
	}
	code := 1
	defer func() {
		a.convertRun.Finish(code)
		go quitApp()
	}()
	var data convertcli.Payload
	if err = json.Unmarshal([]byte(payload), &data); err != nil {
		fmt.Fprintf(os.Stderr, "转换结果格式无效：%v；未尝试输出 %d 项。\n", err, len(a.convert.Jobs))
		return err
	}
	code, err = a.convert.FinishTracked(data, os.Stdout, os.Stderr, &a.convertRun)
	return err
}

// A 30s deadline never silently abandons a batch between output files. Grace is
// bounded even on a stalled volume or stdout pipe; an active output is not declared committed.
func (a *App) stopConvert(reason string) (int, bool) {
	return a.convertRun.Stop(len(a.convert.Jobs), 2*time.Second, func(p convertcli.Progress) {
		// A blocked diagnostic pipe must not defeat the deadline either.
		fallback := time.AfterFunc(time.Second, func() { os.Exit(1) })
		defer fallback.Stop()
		fmt.Fprintf(os.Stderr, "%s；已输出 %d，失败 %d，未尝试输出 %d", reason, p.Completed, p.Failed, p.Unattempted)
		if p.InFlight {
			fmt.Fprintf(os.Stderr, "，输出状态待核对 1（%q）", p.Current)
		}
		fmt.Fprintln(os.Stderr, "。")
	})
}

func (a *App) waitConvertTimeout() {
	time.AfterFunc(a.convert.ResultTimeout(), func() {
		if code, interrupted := a.stopConvert("转换超时"); interrupted {
			os.Exit(code)
		}
	})
}
