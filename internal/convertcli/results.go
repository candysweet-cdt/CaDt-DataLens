// results.go：输出前端返回的转换结果并汇总批次退出码。
// 文件使用原子写入，终端内容与诊断分别交给 stdout 和 stderr。
package convertcli

import (
	"errors"
	"fmt"
	"io"
	"strings"

	"datalens/internal/atomfile"
)

// WriteConversionResults 处理整个批次。转换或文件写入失败时继续处理其余结果，
// 退出码为 1，并返回最先遇到的错误。全部成功时返回退出码 0。
func WriteConversionResults(data Payload, stdout, stderr io.Writer) (int, error) {
	return writeResults(data, stdout, stderr, false, nil)
}

// Finish 只使用 Go 预检后的任务和覆盖选项，不能从前端结果里重新指定输出。
func (o *Options) Finish(data Payload, stdout, stderr io.Writer) (int, error) {
	return o.FinishTracked(data, stdout, stderr, nil)
}

// FinishTracked reports output progress to the CLI deadline owner.
func (o *Options) FinishTracked(data Payload, stdout, stderr io.Writer, run *RunState) (int, error) {
	valid := len(o.Jobs) > 0 && len(data.Results) == len(o.Jobs) && data.Stdout == o.Stdout
	if valid {
		for i, r := range data.Results {
			j := o.Jobs[i]
			if r.Input != j.Input || r.Output != j.Output {
				valid = false
				break
			}
		}
	}
	if !valid {
		err := errors.New("转换结果与请求的文件清单不符，未写入任何文件")
		fmt.Fprintf(stderr, "%v；未尝试输出 %d 项。\n", err, len(o.Jobs))
		return 1, err
	}
	return writeResults(data, stdout, stderr, o.Force, run)
}

func writeResults(data Payload, stdout, stderr io.Writer, force bool, run *RunState) (int, error) {
	write := atomfile.CreateFileAtomic
	if force {
		write = atomfile.WriteFileAtomic
	}
	var firstErr error
	written, failed := 0, 0
	for i, result := range data.Results {
		if run != nil {
			name := result.Output
			if name == "" {
				name = result.Input
			}
			if !run.startItem(name) {
				return 1, errors.New("转换已中断")
			}
		}
		end := func(ok bool) {
			if run != nil {
				run.endItem(ok)
			}
			if !ok {
				failed++
			}
		}
		if strings.TrimSpace(result.Error) != "" {
			end(false)
			fmt.Fprintf(stderr, "转换失败 %s：%s\n", result.Input, result.Error)
			if firstErr == nil {
				firstErr = errors.New(result.Error)
			}
			continue
		}
		if result.Output == "" {
			content := result.Content
			if !strings.HasSuffix(content, "\n") {
				content += "\n"
			}
			if _, err := io.WriteString(stdout, content); err != nil {
				end(false)
				fmt.Fprintf(stderr, "标准输出写入失败：%v；未尝试输出 %d 项。\n", err, len(data.Results)-i-1)
				return 1, err
			}
			end(true)
			continue
		}
		if err := write(result.Output, []byte(result.Content)); err != nil {
			end(false)
			fmt.Fprintf(stderr, "写入失败 %s：%v\n", result.Output, err)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		end(true)
		written++
		fmt.Fprintf(stderr, "已转换：%s -> %s\n", result.Input, result.Output)
	}
	if firstErr != nil {
		fmt.Fprintf(stderr, "批次未全部成功：已输出 %d，失败 %d，未尝试输出 0。\n", len(data.Results)-failed, failed)
		return 1, firstErr
	}
	if data.Stdout {
		fmt.Fprintln(stderr, "完成。")
	} else {
		fmt.Fprintf(stderr, "完成，共写入 %d 个文件。\n", written)
	}
	return 0, nil
}
