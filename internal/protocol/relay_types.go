package protocol

// PushNotificationMeta carries agent-formatted offline push notification
// metadata attached to event WireFrames so the Pure Relay Hub can dispatch
// offline push alerts without parsing domain-specific event payloads.
type PushNotificationMeta struct {
	Title  string `json:"title,omitempty"`
	Body   string `json:"body,omitempty"`
	Path   string `json:"path,omitempty"`
	Notify bool   `json:"notify,omitempty"`
}

// AgentCapabilities declares the RPC actions supported by an agent-server
// during WebSocket handshake so the Pure Relay Hub can validate action names
// and write-envelope requirements without hardcoding domain action tables.
type AgentCapabilities struct {
	ReadActions    []string       `json:"read_actions,omitempty"`
	WriteActions   []string       `json:"write_actions,omitempty"`
	ActionTimeouts map[string]int `json:"action_timeouts,omitempty"`
}
