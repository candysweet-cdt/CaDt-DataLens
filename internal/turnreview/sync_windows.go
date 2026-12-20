//go:build windows

package turnreview

// atomfile.Replace uses MOVEFILE_WRITE_THROUGH on Windows.
func syncDir(string) error { return nil }
