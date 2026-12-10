// mcp_sse.go：请求级 SSE 帧读取（text/event-stream 的最小实现）。
//
// 为什么自己写而不是引入库：只需要「按行读 event:/data: 字段、遇空行抛出一帧」这一件事，
// 一个依赖（尤其带 bufio.Scanner 默认 64 KB 行上限的问题）不值得。体积是第一约束。
//
// 语义（WHATWG SSE）本实现用到的最小子集：
//   - `event:` 行指定事件名（缺省 message）；
//   - `data:` 行续接（多行以 \n 连接）；只取我们要的第一条响应；
//   - 空行 = 一帧结束；
//   - `:` 开头是注释，忽略。
package mcp

import (
	"bufio"
	"bytes"
	"io"
)

const mcpSSEMaxLine = 8 << 20 // 与 stdio 单行上限一致：超长行报错而不是静默截断

type sseReader struct {
	sc *bufio.Scanner
}

func newSSEReader(r io.Reader) *sseReader {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64<<10), mcpSSEMaxLine)
	return &sseReader{sc: sc}
}

// next 读取下一帧：返回事件名（缺省 "message"）与拼接后的 data。流结束返回 io.EOF。
func (s *sseReader) next() (string, []byte, error) {
	event := ""
	var data bytes.Buffer
	for s.sc.Scan() {
		line := s.sc.Bytes()
		if len(line) == 0 {
			// 空行 = 帧结束。没有任何字段的空帧跳过，继续等下一帧。
			if data.Len() == 0 && event == "" {
				continue
			}
			if event == "" {
				event = "message"
			}
			return event, data.Bytes(), nil
		}
		switch {
		case line[0] == ':':
			continue // 注释行
		case bytes.HasPrefix(line, []byte("event:")):
			event = string(bytes.TrimSpace(line[len("event:"):]))
		case bytes.HasPrefix(line, []byte("data:")):
			chunk := bytes.TrimPrefix(line, []byte("data:"))
			chunk = bytes.TrimPrefix(chunk, []byte(" "))
			if data.Len() > 0 {
				data.WriteByte('\n')
			}
			data.Write(chunk)
		}
	}
	if err := s.sc.Err(); err != nil {
		return "", nil, err
	}
	// 流结束前若有未收尾的帧（极少数 server 不发最后空行），也交出去。
	if data.Len() > 0 {
		if event == "" {
			event = "message"
		}
		return event, data.Bytes(), nil
	}
	return "", nil, io.EOF
}
