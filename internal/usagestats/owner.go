package usagestats

// Optional on historical rows. Missing attribution must not imply a Dot job.
type Attribution struct {
	OwnerKind     string `json:"ownerKind,omitempty"`
	RootTaskID    string `json:"rootTaskId,omitempty"`
	AgentID       string `json:"agentId,omitempty"`
	ParentAgentID string `json:"parentAgentId,omitempty"`
	Depth         int    `json:"depth,omitempty"`
	CallKind      string `json:"callKind,omitempty"`
	RequestState  string `json:"requestState,omitempty"`
}
