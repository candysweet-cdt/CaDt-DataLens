// Package remoteworkspace currently contains the read-only v1 synthetic host.
// It does not start a listener, access DataLens sessions, or grant device permissions.
package remoteworkspace

type v1Catalog struct {
	ProtocolVersion int           `json:"protocolVersion"`
	HostID          string        `json:"hostId"`
	DisplayName     string        `json:"displayName"`
	Workspaces      []v1Workspace `json:"workspaces"`
}

type v1Workspace struct {
	Ref         string      `json:"ref"`
	DisplayName string      `json:"displayName"`
	Sessions    []v1Session `json:"sessions"`
}

type v1Session struct {
	Ref          string   `json:"ref"`
	Title        string   `json:"title"`
	Capabilities []string `json:"capabilities"`
}

type v1Snapshot struct {
	Ref        string      `json:"ref"`
	Epoch      string      `json:"epoch"`
	Revision   uint64      `json:"revision"`
	Seq        uint64      `json:"seq"`
	Messages   []v1Message `json:"messages"`
	ActiveTurn *v1Turn     `json:"activeTurn"`
}

type v1Message struct {
	ID   string `json:"id"`
	Role string `json:"role"`
	Text string `json:"text"`
}

type v1Turn struct {
	ID        string `json:"id"`
	MessageID string `json:"messageId"`
	State     string `json:"state"`
}

type v1Event struct {
	Epoch     string `json:"epoch"`
	Seq       uint64 `json:"seq"`
	Revision  uint64 `json:"revision"`
	Type      string `json:"type"`
	TurnID    string `json:"turnId"`
	MessageID string `json:"messageId,omitempty"`
	Text      string `json:"text,omitempty"`
	Result    string `json:"result,omitempty"`
}

type v1Heartbeat struct {
	Type  string `json:"type"`
	Epoch string `json:"epoch"`
}

type v1Error struct {
	Code string `json:"code"`
}

const maxInteroperableSeq = 1<<53 - 1
