// convertcli：--convert 的参数解析、任务构建与结果输出。实际格式转换由前端执行。
package convertcli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Job 是一次输入到输出的转换任务。
type Job struct {
	Input  string `json:"input"`
	Output string `json:"output"`
}

// Options 是解析后的转换模式选项。
type Options struct {
	Jobs        []Job
	To          string
	Stdout      bool
	Force       bool
	TimeoutSecs int
}

const DefaultTimeoutSecs = 30

func (o *Options) ResultTimeout() time.Duration {
	if o.TimeoutSecs <= 0 {
		return DefaultTimeoutSecs * time.Second
	}
	return time.Duration(o.TimeoutSecs) * time.Second
}

// Request 下发给前端的转换请求。
type Request struct {
	Jobs   []Job  `json:"jobs"`
	To     string `json:"to"`
	Stdout bool   `json:"stdout"`
}

// Result 是前端返回的单条转换结果。
type Result struct {
	Input   string `json:"input"`
	Output  string `json:"output"`
	Content string `json:"content,omitempty"`
	Error   string `json:"error,omitempty"`
}

// Payload 是前端回传的完整结果集。
type Payload struct {
	Stdout  bool     `json:"stdout"`
	Results []Result `json:"results"`
}

var targetExts = map[string]string{
	"json":  ".json",
	"jsonl": ".jsonl",
	"yaml":  ".yaml",
	"xml":   ".xml",
	"csv":   ".csv",
	"toml":  ".toml",
	"ini":   ".ini",
}

func normalizeTarget(value string) (string, string, error) {
	id := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(value, ".")))
	switch id {
	case "yml":
		id = "yaml"
	case "ndjson":
		id = "jsonl"
	}
	ext, ok := targetExts[id]
	if !ok {
		return "", "", fmt.Errorf("不支持的目标格式：%s（可用：json/jsonl/yaml/xml/csv/toml/ini）", value)
	}
	return id, ext, nil
}

func replaceFileExt(path, ext string) string {
	current := filepath.Ext(path)
	return strings.TrimSuffix(path, current) + ext
}

func expandInputs(args []string) ([]string, error) {
	var out []string
	for _, arg := range args {
		// Windows 允许真实文件名含方括号，不能先当成 glob。
		if info, err := os.Stat(arg); err == nil {
			if info.IsDir() {
				return nil, fmt.Errorf("输入是目录：%s", arg)
			}
			out = append(out, arg)
			continue
		} else if !strings.ContainsAny(arg, "*?[") {
			return nil, fmt.Errorf("无法读取输入：%s：%w", arg, err)
		}
		matches, err := filepath.Glob(arg)
		if err != nil {
			return nil, fmt.Errorf("通配符无效：%s", arg)
		}
		before := len(out)
		for _, match := range matches {
			info, err := os.Stat(match)
			if err != nil {
				return nil, fmt.Errorf("无法读取输入：%w", err)
			}
			if !info.IsDir() {
				out = append(out, match)
			}
		}
		if len(out) == before {
			return nil, fmt.Errorf("没有匹配的文件：%s", arg)
		}
	}
	return out, nil
}

func destinationKey(path string) string {
	path = filepath.Clean(path)
	if runtime.GOOS == "windows" {
		path = strings.ToLower(strings.TrimRight(path, " ."))
	}
	return path
}

func checkDestinations(jobs []Job, force bool) error {
	seen := make(map[string]string, len(jobs))
	for _, job := range jobs {
		if job.Output == "" {
			continue
		}
		key := destinationKey(job.Output)
		if prev, found := seen[key]; found {
			return fmt.Errorf("同批输出路径冲突：%s 和 %s 均指向 %s，请分目录转换", prev, job.Input, job.Output)
		}
		seen[key] = job.Input
	}
	for _, job := range jobs {
		if job.Output == "" {
			continue
		}
		info, err := os.Lstat(job.Output)
		switch {
		case os.IsNotExist(err):
			continue
		case err != nil:
			return fmt.Errorf("无法检查输出路径：%w", err)
		case info.IsDir():
			return fmt.Errorf("目标是目录：%s", job.Output)
		case !force:
			return fmt.Errorf("输出文件已存在：%s（加 --force 覆盖）", job.Output)
		}
	}
	return nil
}

// ParseArgs 解析 --convert 参数；isConvert=false 表示普通 GUI 启动。
func ParseArgs(args []string) (*Options, bool, error) {
	isConvert := false
	// 先整体判断是否转换模式：GUI 启动参数（--new-window / --ai-float / --debug-console 等）
	// 不能当成未知参数拒绝，否则独立窗口子进程会在启动前直接退出。
	for _, arg := range args {
		if strings.TrimSpace(arg) == "--convert" {
			isConvert = true
			break
		}
	}
	if !isConvert {
		return nil, false, nil
	}
	var inputs []string
	var to, out string
	timeoutSecs := DefaultTimeoutSecs
	var stdout, force bool
	seen := map[string]bool{}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !strings.HasPrefix(arg, "-") {
			inputs = append(inputs, arg)
			continue
		}
		key, val, inline := strings.Cut(arg, "=")
		switch key {
		case "-o":
			key = "--out"
		case "-t":
			key = "--to"
		}
		if seen[key] {
			return nil, true, fmt.Errorf("重复参数：%s", key)
		}
		seen[key] = true
		switch {
		case arg == "--convert":
		case key == "--to" || key == "--out" || key == "--timeout":
			if !inline {
				i++
				if i >= len(args) || strings.HasPrefix(args[i], "-") {
					return nil, true, fmt.Errorf("%s 缺少参数", key)
				}
				val = args[i]
			}
			if strings.TrimSpace(val) == "" {
				return nil, true, fmt.Errorf("%s 取值不能为空", key)
			}
			if key == "--timeout" {
				n, err := strconv.Atoi(val)
				if err != nil || n < 1 || n > 86400 {
					return nil, true, errors.New("--timeout 需要 1 到 86400 之间的整数秒")
				}
				timeoutSecs = n
			} else if key == "--to" {
				to = val
			} else {
				out = val
			}
		case arg == "--stdout":
			stdout = true
		case arg == "--force":
			force = true
		default:
			return nil, true, fmt.Errorf("未知参数：%s", arg)
		}
	}
	if stdout && out != "" {
		return nil, true, errors.New("--stdout 和 --out 不能同时使用")
	}
	if to == "" {
		return nil, true, errors.New("缺少 --to 目标格式\n" + Usage)
	}
	targetID, targetExt, err := normalizeTarget(to)
	if err != nil {
		return nil, true, err
	}
	if len(inputs) == 0 {
		return nil, true, errors.New("缺少输入文件\n" + Usage)
	}
	expanded, err := expandInputs(inputs)
	if err != nil {
		return nil, true, err
	}
	for i, input := range expanded {
		expanded[i], err = filepath.Abs(input)
		if err != nil {
			return nil, true, fmt.Errorf("无法解析输入路径：%w", err)
		}
	}
	if stdout && len(expanded) > 1 {
		return nil, true, errors.New("--stdout 只能用于单个输入文件")
	}
	outIsDir := false
	if out != "" {
		dirIntent := strings.HasSuffix(out, string(os.PathSeparator)) || strings.HasSuffix(out, "/")
		out, err = filepath.Abs(out)
		if err != nil {
			return nil, true, fmt.Errorf("无法解析输出路径：%w", err)
		}
		info, statErr := os.Stat(out)
		if statErr != nil && !os.IsNotExist(statErr) {
			return nil, true, fmt.Errorf("无法读取输出路径：%w", statErr)
		}
		outIsDir = statErr == nil && info.IsDir()
		if dirIntent && !outIsDir {
			return nil, true, fmt.Errorf("输出目录不存在：%s", out)
		}
	}
	if out != "" && !outIsDir && len(expanded) > 1 {
		return nil, true, errors.New("多个输入文件时 --out 必须是已存在的目录")
	}
	jobs := make([]Job, 0, len(expanded))
	for _, input := range expanded {
		output := ""
		if !stdout {
			switch {
			case outIsDir:
				output = filepath.Join(out, replaceFileExt(filepath.Base(input), targetExt))
			case out != "":
				output = out
			default:
				output = replaceFileExt(input, targetExt)
			}
		}
		jobs = append(jobs, Job{Input: input, Output: output})
	}
	if err := checkDestinations(jobs, force); err != nil {
		return nil, true, err
	}
	return &Options{Jobs: jobs, To: targetID, Stdout: stdout, Force: force, TimeoutSecs: timeoutSecs}, true, nil
}

// Usage 是 --convert 的帮助文本。
const Usage = `用法：
  CaDt-DataLens.exe --convert <输入...> --to/-t <格式> [--out/-o <文件|目录> | --stdout] [--force] [--timeout 秒]

格式：json、jsonl（ndjson）、yaml（yml）、xml、csv、toml、ini。--force 不允许同批输出重名。
默认超时 30 秒，每个文件独立落盘；中断不会撤销已完成的输出。
示例：
  CaDt-DataLens.exe --convert a.json --to yaml
  CaDt-DataLens.exe --convert logs\*.jsonl --to csv --out dist\
  CaDt-DataLens.exe --convert config.yaml --to json --stdout`
