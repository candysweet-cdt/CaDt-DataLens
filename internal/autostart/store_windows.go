//go:build windows

package autostart

import (
	"errors"

	"golang.org/x/sys/windows/registry"
)

const runKey = `Software\Microsoft\Windows\CurrentVersion\Run`
const approvalKey = `Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`
const valueName = "CaDt-DataLens"

type winStore struct{}

func nativeStore() entryStore { return winStore{} }
func (winStore) read() (string, error) {
	k, e := registry.OpenKey(registry.CURRENT_USER, runKey, registry.QUERY_VALUE)
	if errors.Is(e, registry.ErrNotExist) {
		return "", nil
	}
	if e != nil {
		return "", e
	}
	defer k.Close()
	v, _, e := k.GetStringValue(valueName)
	if errors.Is(e, registry.ErrNotExist) {
		return "", nil
	}
	return v, e
}
func (winStore) write(v string) error {
	if v == "" {
		k, e := registry.OpenKey(registry.CURRENT_USER, runKey, registry.SET_VALUE)
		if errors.Is(e, registry.ErrNotExist) {
			return nil
		}
		if e != nil {
			return e
		}
		defer k.Close()
		e = k.DeleteValue(valueName)
		if errors.Is(e, registry.ErrNotExist) {
			return nil
		}
		return e
	}
	k, _, e := registry.CreateKey(registry.CURRENT_USER, runKey, registry.SET_VALUE)
	if e != nil {
		return e
	}
	defer k.Close()
	return k.SetStringValue(valueName, v)
}
func (winStore) blocked() (bool, error) {
	k, e := registry.OpenKey(registry.CURRENT_USER, approvalKey, registry.QUERY_VALUE)
	if errors.Is(e, registry.ErrNotExist) {
		return false, nil
	}
	if e != nil {
		return false, e
	}
	defer k.Close()
	raw, _, e := k.GetBinaryValue(valueName)
	if errors.Is(e, registry.ErrNotExist) {
		return false, nil
	}
	if e != nil {
		return false, e
	}
	return approvalBlocked(raw), nil
}
