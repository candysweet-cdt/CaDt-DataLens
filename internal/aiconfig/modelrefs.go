// modelrefs.go：从 AI 配置里只读出「可选的模型引用」，供 `agent --list-models` 使用。
//
// 配置整份是 DPAPI 密文（enc:v1: 前缀），必须先 aiconfig.Decode 再解析；且**只取 id 与名称**，
// 端点、密钥、请求头一类字段一律不碰——这份输出会被打印到终端、也可能被脚本抓走。
package aiconfig

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
)

// ModelRef 是一条可被 CLI 引用的模型。Ref 是面板同款的「账号|模型」形态。
type ModelRef struct {
	AccountID   string `json:"account_id"`
	AccountName string `json:"account_name,omitempty"`
	ModelID     string `json:"model_id"`
	ModelName   string `json:"model_name,omitempty"`
	Ref         string `json:"ref"`
}

// modelRefsFile 是解析用的最小结构：未知字段直接忽略，不整体反序列化配置。
type modelRefsFile struct {
	Profiles []struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		Models []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"models"`
	} `json:"profiles"`
}

// ErrNoProfiles 是「配置里没有可用账号」的错误。
var ErrNoProfiles = errors.New("AI 配置里没有可用的模型账号")

// ListModelRefs 读取并解码配置，返回按「账号|模型」排序的可用引用。
func ListModelRefs() ([]ModelRef, error) {
	raw, err := Read()
	if err != nil {
		return nil, err
	}
	plain, err := Decode(raw)
	if err != nil {
		return nil, fmt.Errorf("AI 配置解码失败：%w", err)
	}
	return parseModelRefs(plain)
}

// parseModelRefs 是纯函数（测试不需要真配置与 DPAPI）。
func parseModelRefs(plain string) ([]ModelRef, error) {
	if strings.TrimSpace(plain) == "" {
		return nil, ErrNoProfiles
	}
	var file modelRefsFile
	if err := json.Unmarshal([]byte(plain), &file); err != nil {
		return nil, fmt.Errorf("AI 配置不是合法 JSON：%w", err)
	}
	out := make([]ModelRef, 0, len(file.Profiles))
	for _, profile := range file.Profiles {
		account := strings.TrimSpace(profile.ID)
		if account == "" {
			continue
		}
		if len(profile.Models) == 0 {
			// 只配了账号没配模型：账号本身可被引用（面板口径是「取该账号首个模型」）。
			out = append(out, ModelRef{AccountID: account, AccountName: strings.TrimSpace(profile.Name),
				Ref: account})
			continue
		}
		for _, model := range profile.Models {
			modelID := strings.TrimSpace(model.ID)
			if modelID == "" {
				continue
			}
			out = append(out, ModelRef{AccountID: account, AccountName: strings.TrimSpace(profile.Name),
				ModelID: modelID, ModelName: strings.TrimSpace(model.Name),
				Ref: account + "|" + modelID})
		}
	}
	if len(out) == 0 {
		return nil, ErrNoProfiles
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Ref < out[j].Ref })
	return out, nil
}
