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
	var firstErr error
	written := 0
	for _, result := range data.Results {
		if strings.TrimSpace(result.Error) != "" {
			fmt.Fprintf(stderr, "转换失败 %s：%s\n", result.Input, result.Error)
			if firstErr == nil {
				firstErr = errors.New(result.Error)
			}
			continue
		}
		if result.Output == "" {
			fmt.Fprint(stdout, result.Content)
			if !strings.HasSuffix(result.Content, "\n") {
				fmt.Fprintln(stdout)
			}
			continue
		}
		if err := atomfile.WriteFileAtomic(result.Output, []byte(result.Content)); err != nil {
			fmt.Fprintf(stderr, "写入失败 %s：%v\n", result.Output, err)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		written++
		fmt.Fprintf(stderr, "已转换：%s -> %s\n", result.Input, result.Output)
	}
	if data.Stdout {
		fmt.Fprintln(stderr, "完成。")
	} else {
		fmt.Fprintf(stderr, "完成，共写入 %d 个文件。\n", written)
	}
	if firstErr != nil {
		return 1, firstErr
	}
	return 0, nil
}
