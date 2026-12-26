//go:build !windows

package winutil

// bubble_other.go：非 Windows 平台没有倒计时气泡。ShowCountdown 回一个明确的错误，调用方自己
// 退回纯计时。公共形状（CountdownOptions / Bubble）在 bubble.go。

import "errors"

// ShowCountdown 非 Windows 弹不出气泡：气泡为 nil，错误说明缘由。
func ShowCountdown(CountdownOptions) (*Bubble, error) { return nil, errNoBubble }

var errNoBubble = errors.New("当前平台没有倒计时气泡")

// Close 非 Windows 空操作。
func (b *Bubble) Close() {}
