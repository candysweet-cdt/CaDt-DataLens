//go:build !windows

package watch

import "errors"

func watchMemberDirectory(MemberDirectory, <-chan struct{}, func([]watchEvent, bool), func()) error {
	return errors.New("attached directory monitoring is not supported on this platform")
}
