package relay

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (rt *Router) handleAgentEvent(frame protocol.WireFrame) {
	outBytes := buildEventWireBytes(frame.Action, frame.MachineID, frame.Payload)
	rt.handleAgentEventBytes(frame.MachineID, frame.Action, frame.Payload, frame.Notification, outBytes)
}

func (rt *Router) handleAgentEventBytes(machineID, action string, payload json.RawMessage, notif *protocol.PushNotificationMeta, outBytes []byte) {
	if action == "machine.status" {
		var st struct {
			Mode string `json:"mode"`
			Name string `json:"name"`
		}
		if json.Unmarshal(payload, &st) == nil {
			mode := strings.TrimSpace(st.Mode)
			validMode := mode == "control" || mode == "readonly"
			validName := isValidMachineDisplayName(st.Name)
			name := strings.TrimSpace(st.Name)
			if validMode || validName {
				rt.mu.Lock()
				if mc, ok := rt.machines[machineID]; ok {
					if validMode {
						mc.mode = mode
					}
					if validName {
						mc.name = name
					}
				}
				rt.mu.Unlock()
				if validName && rt.store != nil {
					_ = rt.store.UpdateMachineName(machineID, name)
				}
			}
		}
	}
	onlineClients := rt.broadcastRawToClients(outBytes)
	if onlineClients > 0 || rt.notifier == nil {
		return
	}
	if notif != nil {
		rt.dispatchAgentNotification(notif)
		return
	}
	rt.legacyNotifyFromEvent(machineID, action, payload)
}

func (rt *Router) dispatchAgentNotification(notif *protocol.PushNotificationMeta) {
	if notif == nil || !notif.Notify {
		return
	}
	title := truncateRunes(strings.TrimSpace(notif.Title), 180)
	body := truncateRunes(strings.TrimSpace(notif.Body), 240)
	if title == "" && body == "" {
		return
	}
	clickURL := rt.publicBaseURL
	if p := strings.TrimSpace(notif.Path); isValidRelativeNotifyPath(p) {
		clickURL = rt.publicBaseURL + p
	}
	rt.sendPushAsync(title, body, clickURL)
}

func isValidRelativeNotifyPath(p string) bool {
	if len(p) == 0 || p[0] != '/' || strings.HasPrefix(p, "//") {
		return false
	}
	if strings.Contains(p, "://") || strings.ContainsRune(p, '\\') {
		return false
	}
	for i := 0; i < len(p); i++ {
		if p[i] < 0x20 || p[i] == 0x7f {
			return false
		}
	}
	return true
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	if runes := []rune(s); len(runes) > maxRunes {
		return string(runes[:maxRunes]) + "..."
	}
	return s
}

func (rt *Router) sendPushAsync(title, body, clickURL string) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), notifyTimeout)
		defer cancel()
		rt.notifier.Send(ctx, title, body, clickURL)
	}()
}

// legacyNotifyFromEvent preserves offline push notification formatting for
// older agent-server binaries that do not attach WireFrame.Notification.
func (rt *Router) legacyNotifyFromEvent(machineID, action string, payload json.RawMessage) {
	switch action {
	case "session.turn_completed":
		var ev protocol.TurnCompletedEvent
		if json.Unmarshal(payload, &ev) == nil && ev.Notify {
			ev.MachineID = machineID
			title := fmt.Sprintf("[%s · %s] %s", ev.MachineName, ev.AgentType, ev.ProjectName)
			body := ev.Preview
			if body == "" {
				body = ev.Title + " completed"
			}
			rt.sendPushAsync(title, body, fmt.Sprintf("%s/m/%s/s/%s", rt.publicBaseURL, url.PathEscape(ev.MachineID), url.PathEscape(ev.SessionID)))
		}
	case "session.interaction_requested":
		var ev protocol.InteractionRequestedEvent
		if json.Unmarshal(payload, &ev) == nil && ev.Notify {
			ev.MachineID = machineID
			machineLabel := firstNonEmpty(ev.MachineName, ev.MachineID)
			projLabel := firstNonEmpty(ev.ProjectName, ev.SessionTitle)
			prefix := "Approval needed: "
			if ev.Kind == "question" {
				prefix = "Question: "
			}
			detail := firstNonEmpty(strings.TrimSpace(ev.Summary), strings.TrimSpace(ev.Title))
			if detail == "" && len(ev.Questions) > 0 {
				detail = strings.TrimSpace(ev.Questions[0].Prompt)
			}
			rt.sendPushAsync(
				fmt.Sprintf("[%s · %s] %s", machineLabel, ev.AgentType, projLabel),
				prefix+truncateRunes(detail, 180),
				fmt.Sprintf("%s/m/%s/s/%s", rt.publicBaseURL, url.PathEscape(ev.MachineID), url.PathEscape(ev.SessionID)),
			)
		}
	case protocol.EventTaskAskOpened:
		var ev protocol.TaskAskOpenedEvent
		if json.Unmarshal(payload, &ev) == nil && ev.Notify {
			machineLabel := firstNonEmpty(ev.MachineName, machineID)
			title := fmt.Sprintf("[%s · Tasks] Needs You", machineLabel)
			if ev.ProjectName != "" {
				title = fmt.Sprintf("[%s · %s] Needs You", machineLabel, ev.ProjectName)
			}
			detail := truncateRunes(firstNonEmpty(strings.TrimSpace(ev.Ask.Prompt), strings.TrimSpace(ev.TaskTitle)), 180)
			rt.sendPushAsync(title, detail, rt.publicBaseURL+"/#tasks")
		}
	case protocol.EventTaskChainCompleted:
		var ev protocol.TaskChainCompletedEvent
		if json.Unmarshal(payload, &ev) == nil && ev.Notify {
			machineLabel := firstNonEmpty(ev.MachineName, machineID)
			title := fmt.Sprintf("[%s · Tasks] %s", machineLabel, ev.Status)
			if ev.ProjectName != "" {
				title = fmt.Sprintf("[%s · %s] Task %s", machineLabel, ev.ProjectName, ev.Status)
			}
			body := strings.TrimSpace(ev.Title)
			if body == "" {
				body = fmt.Sprintf("Task chain %s (%d tasks)", ev.Status, ev.TaskCount)
			}
			rt.sendPushAsync(title, truncateRunes(body, 180), rt.publicBaseURL+"/#tasks")
		}
	case protocol.EventTaskGroupUpdated:
		var ev protocol.TaskGroupSummary
		if json.Unmarshal(payload, &ev) == nil && ev.Status == "pending_approval" && ev.Notify {
			machineLabel := firstNonEmpty(strings.TrimSpace(ev.MachineName), machineID)
			title := fmt.Sprintf("[%s · Tasks] Approval Needed", machineLabel)
			if projName := strings.TrimSpace(ev.ProjectName); projName != "" && projName != "Global" {
				title = fmt.Sprintf("[%s · %s] Approval Needed", machineLabel, projName)
			}
			body := firstNonEmpty(strings.TrimSpace(ev.Title), "Task group awaiting approval")
			rt.sendPushAsync(title, truncateRunes(body, 180), rt.publicBaseURL+"/#tasks")
		}
	case protocol.EventWorkroomNeedsAttention:
		var ev protocol.WorkroomNeedsAttentionEvent
		if json.Unmarshal(payload, &ev) == nil && ev.Notify {
			machineLabel := firstNonEmpty(strings.TrimSpace(ev.MachineName), machineID)
			title := strings.TrimSpace(ev.Title)
			if title == "" {
				title = fmt.Sprintf("[%s · Coworkers] Needs Attention", machineLabel)
			} else if machineLabel != "" && !strings.Contains(title, machineLabel) {
				title = fmt.Sprintf("[%s] %s", machineLabel, title)
			}
			body := firstNonEmpty(strings.TrimSpace(ev.Body), "Workroom requires your attention")
			rt.sendPushAsync(title, truncateRunes(body, 180), rt.publicBaseURL+"/#coworkers")
		}
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func (rt *Router) broadcastMachineStatus(machineID string, online bool) {
	payload, err := json.Marshal(map[string]any{"machine_id": machineID, "online": online})
	if err != nil {
		return
	}
	rt.broadcastToClients(protocol.WireFrame{
		Type:      protocol.FrameTypeEvent,
		Action:    "machine.status",
		MachineID: machineID,
		Payload:   payload,
	})
}

// BroadcastEvent marshals payload and sends a FrameTypeEvent WireFrame to all
// connected /ws/client WebSocket clients.
func (rt *Router) BroadcastEvent(action string, payload any) int {
	var raw json.RawMessage
	switch v := payload.(type) {
	case nil:
		raw = nil
	case json.RawMessage:
		raw = v
	case []byte:
		raw = json.RawMessage(v)
	default:
		b, err := marshalNoEscape(v)
		if err != nil {
			return 0
		}
		raw = b
	}
	return rt.broadcastToClients(protocol.WireFrame{
		Type:    protocol.FrameTypeEvent,
		Action:  action,
		Payload: raw,
	})
}

func (rt *Router) broadcastToClients(frame protocol.WireFrame) int {
	if frame.Type == protocol.FrameTypeEvent && frame.ID == "" && frame.Error == nil {
		return rt.broadcastRawToClients(buildEventWireBytes(frame.Action, frame.MachineID, frame.Payload))
	}
	b, err := marshalNoEscape(frame)
	if err != nil {
		return 0
	}
	return rt.broadcastRawToClients(b)
}

// broadcastRawToClients fans out a shared, strictly immutable JSON frame slice to all
// currently connected /ws/client connections without allocating on the steady-state path.
// Callers MUST NEVER mutate or recycle b after calling broadcastRawToClients [S3-2].
func (rt *Router) broadcastRawToClients(b []byte) int {
	rt.mu.RLock()
	n := len(rt.clients)
	if n == 0 {
		rt.mu.RUnlock()
		return 0
	}
	var targets []*clientConn
	if snapPtr := rt.clientsSnap.Load(); snapPtr != nil && len(*snapPtr) == n {
		targets = *snapPtr
	} else {
		targets = make([]*clientConn, 0, n)
		for _, cc := range rt.clients {
			targets = append(targets, cc)
		}
	}
	rt.mu.RUnlock()

	delivered := 0
	for _, cc := range targets {
		if cc.enqueue(b) {
			delivered++
		}
	}
	return delivered
}
