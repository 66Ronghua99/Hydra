package client

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// formatEventNotification builds agent-side offline push metadata for the 6
// user-notifying events so the Pure Relay Hub can forward notifications without
// parsing domain-specific event payloads. Returns nil for non-notifying events.
func formatEventNotification(machineID, machineName, action string, rawPayload json.RawMessage) *protocol.PushNotificationMeta {
	switch action {
	case "session.turn_completed":
		var ev protocol.TurnCompletedEvent
		if json.Unmarshal(rawPayload, &ev) != nil || !ev.Notify {
			return nil
		}
		mLabel := firstNonEmptyStr(ev.MachineName, machineName, machineID)
		body := ev.Preview
		if body == "" {
			body = ev.Title + " completed"
		}
		return &protocol.PushNotificationMeta{
			Title:  fmt.Sprintf("[%s · %s] %s", mLabel, ev.AgentType, ev.ProjectName),
			Body:   truncateNotifyRunes(body, 180),
			Path:   fmt.Sprintf("/m/%s/s/%s", url.PathEscape(machineID), url.PathEscape(ev.SessionID)),
			Notify: true,
		}
	case "session.interaction_requested":
		var ev protocol.InteractionRequestedEvent
		if json.Unmarshal(rawPayload, &ev) != nil || !ev.Notify {
			return nil
		}
		mLabel := firstNonEmptyStr(ev.MachineName, machineName, machineID)
		projLabel := firstNonEmptyStr(ev.ProjectName, ev.SessionTitle)
		prefix := "Approval needed: "
		if ev.Kind == "question" {
			prefix = "Question: "
		}
		detail := firstNonEmptyStr(strings.TrimSpace(ev.Summary), strings.TrimSpace(ev.Title))
		if detail == "" && len(ev.Questions) > 0 {
			detail = strings.TrimSpace(ev.Questions[0].Prompt)
		}
		return &protocol.PushNotificationMeta{
			Title:  fmt.Sprintf("[%s · %s] %s", mLabel, ev.AgentType, projLabel),
			Body:   prefix + truncateNotifyRunes(detail, 180),
			Path:   fmt.Sprintf("/m/%s/s/%s", url.PathEscape(machineID), url.PathEscape(ev.SessionID)),
			Notify: true,
		}
	case protocol.EventTaskAskOpened:
		var ev protocol.TaskAskOpenedEvent
		if json.Unmarshal(rawPayload, &ev) != nil || !ev.Notify {
			return nil
		}
		mLabel := firstNonEmptyStr(ev.MachineName, machineName, machineID)
		title := fmt.Sprintf("[%s · Tasks] Needs You", mLabel)
		if ev.ProjectName != "" {
			title = fmt.Sprintf("[%s · %s] Needs You", mLabel, ev.ProjectName)
		}
		detail := firstNonEmptyStr(strings.TrimSpace(ev.Ask.Prompt), strings.TrimSpace(ev.TaskTitle))
		return &protocol.PushNotificationMeta{
			Title:  title,
			Body:   truncateNotifyRunes(detail, 180),
			Path:   "/#tasks",
			Notify: true,
		}
	case protocol.EventTaskChainCompleted:
		var ev protocol.TaskChainCompletedEvent
		if json.Unmarshal(rawPayload, &ev) != nil || !ev.Notify {
			return nil
		}
		mLabel := firstNonEmptyStr(ev.MachineName, machineName, machineID)
		title := fmt.Sprintf("[%s · Tasks] %s", mLabel, ev.Status)
		if ev.ProjectName != "" {
			title = fmt.Sprintf("[%s · %s] Task %s", mLabel, ev.ProjectName, ev.Status)
		}
		body := strings.TrimSpace(ev.Title)
		if body == "" {
			body = fmt.Sprintf("Task chain %s (%d tasks)", ev.Status, ev.TaskCount)
		}
		return &protocol.PushNotificationMeta{
			Title:  title,
			Body:   truncateNotifyRunes(body, 180),
			Path:   "/#tasks",
			Notify: true,
		}
	case protocol.EventTaskGroupUpdated:
		var ev protocol.TaskGroupSummary
		if json.Unmarshal(rawPayload, &ev) != nil || ev.Status != "pending_approval" || !ev.Notify {
			return nil
		}
		mLabel := firstNonEmptyStr(strings.TrimSpace(ev.MachineName), machineName, machineID)
		title := fmt.Sprintf("[%s · Tasks] Approval Needed", mLabel)
		if projName := strings.TrimSpace(ev.ProjectName); projName != "" && projName != "Global" {
			title = fmt.Sprintf("[%s · %s] Approval Needed", mLabel, projName)
		}
		body := firstNonEmptyStr(strings.TrimSpace(ev.Title), "Task group awaiting approval")
		return &protocol.PushNotificationMeta{
			Title:  title,
			Body:   truncateNotifyRunes(body, 180),
			Path:   "/#tasks",
			Notify: true,
		}
	case protocol.EventWorkroomNeedsAttention:
		var ev protocol.WorkroomNeedsAttentionEvent
		if json.Unmarshal(rawPayload, &ev) != nil || !ev.Notify {
			return nil
		}
		mLabel := firstNonEmptyStr(strings.TrimSpace(ev.MachineName), machineName, machineID)
		title := strings.TrimSpace(ev.Title)
		if title == "" {
			title = fmt.Sprintf("[%s · Coworkers] Needs Attention", mLabel)
		} else if mLabel != "" && !strings.Contains(title, mLabel) {
			title = fmt.Sprintf("[%s] %s", mLabel, title)
		}
		body := firstNonEmptyStr(strings.TrimSpace(ev.Body), "Workroom requires your attention")
		return &protocol.PushNotificationMeta{
			Title:  title,
			Body:   truncateNotifyRunes(body, 180),
			Path:   "/#coworkers",
			Notify: true,
		}
	default:
		return nil
	}
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func truncateNotifyRunes(s string, maxRunes int) string {
	if runes := []rune(s); len(runes) > maxRunes {
		return string(runes[:maxRunes]) + "..."
	}
	return s
}
