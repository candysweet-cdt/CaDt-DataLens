//go:build !windows

package autostart

func nativeStore() entryStore { return nil }
