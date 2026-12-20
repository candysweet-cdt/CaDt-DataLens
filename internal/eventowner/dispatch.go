// dispatch.go：按载荷里的资源 ID 选择定向投递或广播。
// 成功定向投递的退出事件会摘除资源归属。
package eventowner

import "strings"

// DispatchOwnedEvent 向归属窗口投递事件。emitToOwner 在窗口不可用时返回 false，
// 此时与资源尚未登记一样回退到应用广播。
func DispatchOwnedEvent(kind, event string, data any, emitToOwner func(owner, event string, data any) bool, broadcast func(string, ...any)) {
	field := "id"
	if kind == "reading" {
		field = "requestID"
	}
	id := PayloadString(data, field)
	r, ok := lookupRegistration(kind, id)
	owner := r.owner
	if !ok || owner == "" || !emitToOwner(owner, event, data) {
		broadcast(event, data)
		return
	}
	if strings.HasSuffix(event, "-exit") {
		removeIfCurrent(kind, id, r)
	}
}
