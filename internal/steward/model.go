package steward

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"strings"

	"datalens/internal/aitransport"
)

// The public route never carries endpoints, credentials, model patches or proxy URLs.
// A grouped profile is bound to one member, not to the group's rotation pointer.
type route struct {
	Key       string `json:"key"`
	Account   string `json:"account"`
	ModelID   string `json:"modelId"`
	Label     string `json:"label"`
	Model     string `json:"model"`
	Provider  string `json:"provider"`
	Host      string `json:"host"`
	Reasoning string `json:"reasoning,omitempty"`
}
type modelEntry struct {
	ID, Name, Model, ReasoningEffort  string
	Thinking                          bool
	ThinkingBudget, OutputWindow, RPM int
}
type account struct {
	ID, GroupID, Name, BaseURL, APIKey, Provider, Proxy string
	FullURL                                             bool
	Temperature                                         float64
	ExtraHeaders                                        map[string]string
	ExtraBody                                           map[string]any
	Models                                              []modelEntry
}
type profileConfig struct {
	Profiles      []account
	ProfileGroups []struct {
		ID     string
		Models []modelEntry
	}
	IdleTimeoutSec int
}

func digest(values ...any) string {
	data, _ := json.Marshal(values)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func routes(raw string) ([]route, map[string]aitransport.Config) {
	var doc profileConfig
	choices := []route{}
	configs := map[string]aitransport.Config{}
	if json.Unmarshal([]byte(raw), &doc) != nil {
		return choices, configs
	}
	groups := map[string][]modelEntry{}
	for _, g := range doc.ProfileGroups {
		if _, seen := groups[g.ID]; seen {
			groups[g.ID] = nil
		} else {
			groups[g.ID] = g.Models
		}
	}
	seen := map[string]int{}
	for _, a := range doc.Profiles {
		seen[a.ID]++
	}
	for _, a := range doc.Profiles {
		if a.ID == "" || seen[a.ID] != 1 {
			continue
		}
		uri, err := url.Parse(a.BaseURL)
		if err != nil || uri.Host == "" || uri.User != nil || uri.Fragment != "" {
			continue
		}
		if a.Provider == "" {
			a.Provider = "openai"
		}
		if a.Provider != "openai" && a.Provider != "responses" && a.Provider != "anthropic" {
			continue
		}
		list := a.Models
		member := ""
		if a.GroupID != "" {
			list = groups[a.GroupID]
			member = a.ID
		}
		counts := map[string]int{}
		for _, m := range list {
			counts[m.ID]++
		}
		for _, m := range list {
			if m.ID == "" || counts[m.ID] != 1 || strings.TrimSpace(m.Model) == "" {
				continue
			}
			cfg := aitransport.Config{
				BaseURL: a.BaseURL, AccountID: member, APIKey: a.APIKey, Provider: a.Provider, Model: m.Model,
				Temperature: a.Temperature, MaxTokens: m.OutputWindow, Proxy: a.Proxy, FullURL: a.FullURL,
				ExtraHeaders: a.ExtraHeaders, ExtraBody: a.ExtraBody, ReasoningEffort: m.ReasoningEffort,
				Thinking: m.Thinking && a.Provider == "anthropic", ThinkingBudget: m.ThinkingBudget,
				RPMLimit: m.RPM, IdleTimeoutSec: doc.IdleTimeoutSec,
			}
			if cfg.MaxTokens <= 0 {
				cfg.MaxTokens = 4096
			}
			if cfg.Provider == "anthropic" {
				cfg.ReasoningEffort = ""
			}
			// An account patch must never override the binding, inject messages or select tools.
			if overridesRoute(cfg.ExtraBody) || aitransport.ValidateConfig(cfg) != nil {
				continue
			}
			key := digest(a.ID, a.GroupID, m.ID, cfg.Provider, cfg.BaseURL, cfg.FullURL, cfg.Model,
				cfg.ReasoningEffort, cfg.Thinking, cfg.ThinkingBudget, cfg.Proxy, cfg.ExtraBody,
				cfg.MaxTokens, cfg.Temperature, cfg.APIKey, cfg.ExtraHeaders)
			label := a.Name
			if label == "" {
				label = a.ID
			}
			if m.Name != "" && m.Name != m.Model {
				label += " / " + m.Name
			}
			choices = append(choices, route{key, a.ID, m.ID, label, m.Model, a.Provider, uri.Host, cfg.ReasoningEffort})
			configs[key] = cfg
		}
	}
	return choices, configs
}
func overridesRoute(body map[string]any) bool {
	for field := range body {
		switch strings.ToLower(field) {
		case "model", "messages", "tools", "input", "system", "instructions", "previous_response_id", "conversation", "thinking", "reasoning", "reasoning_effort", "stream", "tool_choice", "store", "max_tokens", "max_output_tokens", "max_completion_tokens":
			return true
		}
	}
	return false
}
