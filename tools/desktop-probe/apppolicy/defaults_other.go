//go:build !windows

package apppolicy

func Defaults() Rules { return Rules{Allow: []string{}, Block: []string{}} }
