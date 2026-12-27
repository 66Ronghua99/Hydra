package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
)

func (c *coworkerClient) cmdSend(args []string) error {
	fs := flag.NewFlagSet("coworker send", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var toItems kvList
	fs.Var(&toItems, "to", "Recipient(s): @id[,@id|@all|@lead|@owner]")
	refMsgID := fs.Int64("ref", 0, "Referenced message ID")
	kind := fs.String("kind", "message", "Message kind: message|handoff|escalation")
	body := fs.String("body", "", "Message body (Markdown)")
	bodyFile := fs.String("body-file", "", "Read message body from file ('-' for stdin)")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	recipients := parseRecipientList(toItems)
	if len(recipients) == 0 {
		return fmt.Errorf("--to is required (e.g. --to @all or --to @owner)")
	}

	msgBody := *body
	if strings.TrimSpace(*bodyFile) != "" {
		var (
			b   []byte
			err error
		)
		if strings.TrimSpace(*bodyFile) == "-" {
			b, err = io.ReadAll(c.stdin)
		} else {
			b, err = os.ReadFile(strings.TrimSpace(*bodyFile))
		}
		if err != nil {
			return fmt.Errorf("read --body-file: %w", err)
		}
		msgBody = string(b)
	} else if strings.TrimSpace(msgBody) == "" && fs.NArg() > 0 {
		msgBody = strings.Join(fs.Args(), " ")
	} else if strings.TrimSpace(msgBody) == "" && isStdinPiped(c.stdin) {
		b, err := io.ReadAll(c.stdin)
		if err != nil {
			return fmt.Errorf("read stdin: %w", err)
		}
		msgBody = string(b)
	}

	msgBody = strings.TrimSpace(msgBody)
	if msgBody == "" {
		return fmt.Errorf("message body is required (pass positional text, --body, --body-file, or stdin)")
	}

	payload := map[string]any{
		"to":   recipients,
		"kind": strings.TrimSpace(*kind),
		"body": msgBody,
	}
	if *refMsgID > 0 {
		payload["ref_msg_id"] = *refMsgID
	}

	raw, err := c.doPost("/v1/coworker/send", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK            bool  `json:"ok"`
		MessageID     int64 `json:"message_id"`
		UnreadCount   int   `json:"unread_count"`
		UnreadPreview []struct {
			ID         int64  `json:"id"`
			SenderType string `json:"sender_type"`
			SenderID   string `json:"sender_id"`
			Kind       string `json:"kind"`
			Preview    string `json:"preview"`
		} `json:"unread_preview"`
	}
	_ = json.Unmarshal(raw, &resp)
	fmt.Fprintf(c.stdout, "Sent message #%d to %s\n", resp.MessageID, strings.Join(recipients, ", "))
	if resp.UnreadCount > 0 {
		fmt.Fprintf(c.stdout, "\n[Inbox Notice: %d unread message(s) waiting — run `hydra coworker inbox` to read]\n", resp.UnreadCount)
		for _, p := range resp.UnreadPreview {
			fmt.Fprintf(c.stdout, "  #%d [%s] %s:%s — %s\n", p.ID, p.Kind, p.SenderType, p.SenderID, p.Preview)
		}
	}
	return nil
}

func (c *coworkerClient) cmdInbox(args []string) error {
	fs := flag.NewFlagSet("coworker inbox", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	peek := fs.Bool("peek", false, "Read unread messages without advancing watermark")
	limit := fs.Int("limit", 0, "Maximum number of messages to return")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	payload := map[string]any{
		"peek": *peek,
	}
	if *limit > 0 {
		payload["limit"] = *limit
	}
	raw, err := c.doPost("/v1/coworker/inbox", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK       bool `json:"ok"`
		Messages []struct {
			ID         int64    `json:"id"`
			SenderType string   `json:"sender_type"`
			SenderID   string   `json:"sender_id"`
			Recipients []string `json:"recipients"`
			Kind       string   `json:"kind"`
			BodyMD     string   `json:"body_md"`
			Meta       *struct {
				ScheduleName string `json:"schedule_name"`
			} `json:"meta"`
			CreatedAt int64 `json:"created_at"`
		} `json:"messages"`
		LastReadMsgID int64 `json:"last_read_msg_id"`
	}
	_ = json.Unmarshal(raw, &resp)
	if len(resp.Messages) == 0 {
		fmt.Fprintln(c.stdout, "Inbox is empty.")
		return nil
	}
	fmt.Fprintf(c.stdout, "Inbox (%d message(s), last_read_msg_id=%d):\n", len(resp.Messages), resp.LastReadMsgID)
	for _, m := range resp.Messages {
		sender := fmt.Sprintf("%s:%s", m.SenderType, m.SenderID)
		if m.SenderType == "schedule" && m.Meta != nil && strings.TrimSpace(m.Meta.ScheduleName) != "" {
			sender = "schedule:" + strings.TrimSpace(m.Meta.ScheduleName)
		}
		fmt.Fprintf(c.stdout, "\n--- #%d [%s] from %s -> [%s] ---\n%s\n",
			m.ID, m.Kind, sender, strings.Join(m.Recipients, ", "), strings.TrimSpace(m.BodyMD))
	}
	return nil
}

func (c *coworkerClient) cmdHistory(args []string) error {
	fs := flag.NewFlagSet("coworker history", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	limit := fs.Int("limit", 0, "Maximum number of messages to return (default 20, max 50)")
	before := fs.Int64("before", 0, "Return messages with id < before")
	sender := fs.String("sender", "", "Filter by sender id (owner, system, or coworker id)")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	payload := map[string]any{}
	if *limit != 0 {
		payload["limit"] = *limit
	}
	if *before != 0 {
		payload["before_msg_id"] = *before
	}
	if s := strings.TrimSpace(*sender); s != "" {
		payload["sender"] = s
	}

	raw, err := c.doPost("/v1/coworker/history", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK       bool `json:"ok"`
		Messages []struct {
			ID              int64    `json:"id"`
			SenderType      string   `json:"sender_type"`
			SenderID        string   `json:"sender_id"`
			Recipients      []string `json:"recipients"`
			Kind            string   `json:"kind"`
			RefMsgID        int64    `json:"ref_msg_id"`
			CreatedAt       int64    `json:"created_at"`
			BodyBytes       int      `json:"body_bytes"`
			Preview         string   `json:"preview"`
			AttachmentCount int      `json:"attachment_count"`
		} `json:"messages"`
		HasMore  bool  `json:"has_more"`
		OldestID int64 `json:"oldest_id"`
		NewestID int64 `json:"newest_id"`
	}
	_ = json.Unmarshal(raw, &resp)
	if len(resp.Messages) == 0 {
		fmt.Fprintln(c.stdout, "No matching messages in workroom history.")
		return nil
	}

	fmt.Fprintf(c.stdout, "[Workroom History — Read-Only Reference Data (%d message(s), #%d..#%d, has_more=%t)]\n",
		len(resp.Messages), resp.OldestID, resp.NewestID, resp.HasMore)
	for _, m := range resp.Messages {
		ts := ""
		if m.CreatedAt > 0 {
			ts = time.Unix(m.CreatedAt, 0).UTC().Format(time.RFC3339) + " "
		}
		recips := strings.Join(m.Recipients, ", ")
		if recips == "" {
			recips = "(room)"
		}
		meta := make([]string, 0, 3)
		if m.RefMsgID > 0 {
			meta = append(meta, fmt.Sprintf("ref #%d", m.RefMsgID))
		}
		meta = append(meta, formatCLIBytes(m.BodyBytes))
		if m.AttachmentCount > 0 {
			meta = append(meta, fmt.Sprintf("%d att", m.AttachmentCount))
		}
		fmt.Fprintf(c.stdout, "#%d [%s] %s%s:%s -> [%s] (%s) — %s\n",
			m.ID, m.Kind, ts, m.SenderType, m.SenderID, recips, strings.Join(meta, ", "), m.Preview)
	}
	if resp.HasMore && resp.OldestID > 0 {
		fmt.Fprintf(c.stdout, "\nMore older messages available: run `history --before %d`.\n", resp.OldestID)
	}
	fmt.Fprintln(c.stdout, "Inspect full message: run `show <msg_id>`.")
	return nil
}

func (c *coworkerClient) cmdShow(args []string) error {
	fs := flag.NewFlagSet("coworker show", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	maxBytes := fs.Int("max-bytes", 0, "Maximum body bytes to return (default 32768, max 65536)")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")

	// Support <msg_id> and flags in any order (e.g. `show 614 --json`, `show --json 614`, `show #614 --max-bytes 1024`).
	var pos []string
	cur := args
	for len(cur) > 0 {
		if cur[0] == "--" {
			pos = append(pos, cur[1:]...)
			break
		}
		if err := fs.Parse(cur); err != nil {
			return err
		}
		rem := fs.Args()
		if len(rem) == 0 {
			break
		}
		pos = append(pos, rem[0])
		cur = rem[1:]
	}
	if len(pos) != 1 {
		return fmt.Errorf("usage: hydra coworker show <msg_id> [--max-bytes <n>] [--json]")
	}

	rawID := strings.TrimPrefix(strings.TrimSpace(pos[0]), "#")
	msgID, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil || msgID <= 0 {
		return fmt.Errorf("invalid message id %q (expected positive integer)", pos[0])
	}

	payload := map[string]any{
		"message_id": msgID,
	}
	if *maxBytes != 0 {
		payload["max_bytes"] = *maxBytes
	}

	raw, err := c.doPost("/v1/coworker/show", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK      bool `json:"ok"`
		Message struct {
			ID          int64    `json:"id"`
			SenderType  string   `json:"sender_type"`
			SenderID    string   `json:"sender_id"`
			Recipients  []string `json:"recipients"`
			Kind        string   `json:"kind"`
			RefMsgID    int64    `json:"ref_msg_id"`
			BodyMD      string   `json:"body_md"`
			CreatedAt   int64    `json:"created_at"`
			Attachments []struct {
				Type      string `json:"type"`
				MIMEType  string `json:"mime_type"`
				Name      string `json:"name"`
				SizeBytes int    `json:"size_bytes"`
				Path      string `json:"path"`
				StartLine int    `json:"start_line"`
				EndLine   int    `json:"end_line"`
			} `json:"attachments"`
		} `json:"message"`
		TotalBytes    int  `json:"total_bytes"`
		ReturnedBytes int  `json:"returned_bytes"`
		Truncated     bool `json:"truncated"`
		MaxBytes      int  `json:"max_bytes"`
	}
	_ = json.Unmarshal(raw, &resp)
	m := resp.Message

	recips := strings.Join(m.Recipients, ", ")
	if recips == "" {
		recips = "(room)"
	}
	ts := ""
	if m.CreatedAt > 0 {
		ts = fmt.Sprintf(" (%s)", time.Unix(m.CreatedAt, 0).UTC().Format(time.RFC3339))
	}
	ref := ""
	if m.RefMsgID > 0 {
		ref = fmt.Sprintf(" [ref #%d]", m.RefMsgID)
	}

	fmt.Fprintf(c.stdout, "[Workroom Message #%d — Read-Only Reference Data]\n", m.ID)
	fmt.Fprintf(c.stdout, "\n--- #%d [%s] from %s:%s -> [%s]%s%s ---\n", m.ID, m.Kind, m.SenderType, m.SenderID, recips, ref, ts)
	body := strings.TrimSpace(m.BodyMD)
	if body != "" {
		fmt.Fprintln(c.stdout, body)
	} else if len(m.Attachments) > 0 {
		fmt.Fprintln(c.stdout, "(attachment-only message)")
	}
	for _, att := range m.Attachments {
		switch strings.ToLower(strings.TrimSpace(att.Type)) {
		case "image":
			name := strings.TrimSpace(att.Name)
			if name == "" {
				name = "image"
			}
			mime := strings.TrimSpace(att.MIMEType)
			if mime == "" {
				mime = "image/*"
			}
			fmt.Fprintf(c.stdout, "[Attached image: %s (%s, %s)]\n", name, mime, formatCLIBytes(att.SizeBytes))
		case "project_file":
			p := strings.TrimSpace(att.Path)
			if att.StartLine > 0 {
				if att.EndLine > att.StartLine {
					p = fmt.Sprintf("%s#L%d-L%d", p, att.StartLine, att.EndLine)
				} else {
					p = fmt.Sprintf("%s#L%d", p, att.StartLine)
				}
			}
			fmt.Fprintf(c.stdout, "[Attached file: @%s]\n", p)
		default:
			fmt.Fprintf(c.stdout, "[Attachment: %s]\n", att.Type)
		}
	}
	if resp.Truncated {
		if resp.MaxBytes >= 65536 {
			fmt.Fprintf(c.stdout, "\n[Truncated: showing %d / %d bytes (reached hard 64 KiB limit).]\n",
				resp.ReturnedBytes, resp.TotalBytes)
		} else {
			fmt.Fprintf(c.stdout, "\n[Truncated: showing %d / %d bytes (limit %d bytes). Re-run with --max-bytes <n> up to 65536.]\n",
				resp.ReturnedBytes, resp.TotalBytes, resp.MaxBytes)
		}
	}
	return nil
}

func (c *coworkerClient) cmdIdle(args []string) error {
	fs := flag.NewFlagSet("coworker idle", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	note := fs.String("note", "", "Optional idle note")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	payload := map[string]any{}
	if n := strings.TrimSpace(*note); n != "" {
		payload["note"] = n
	}
	raw, err := c.doPost("/v1/coworker/idle", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintln(c.stdout, "Marked idle.")
	return nil
}

func (c *coworkerClient) cmdComplete(args []string) error {
	fs := flag.NewFlagSet("coworker complete", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	summary := fs.String("summary", "", "Completion summary for the Workroom")
	summaryFile := fs.String("summary-file", "", "Read completion summary from file ('-' for stdin)")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	sum := *summary
	if sf := strings.TrimSpace(*summaryFile); sf != "" {
		var (
			b   []byte
			err error
		)
		if sf == "-" {
			b, err = io.ReadAll(c.stdin)
		} else {
			b, err = os.ReadFile(sf)
		}
		if err != nil {
			return fmt.Errorf("read --summary-file: %w", err)
		}
		sum = string(b)
	} else if strings.TrimSpace(sum) == "" && fs.NArg() > 0 {
		sum = strings.Join(fs.Args(), " ")
	} else if strings.TrimSpace(sum) == "" && isStdinPiped(c.stdin) {
		b, err := io.ReadAll(c.stdin)
		if err != nil {
			return fmt.Errorf("read stdin: %w", err)
		}
		sum = string(b)
	}
	sum = strings.TrimSpace(sum)
	if sum == "" {
		return fmt.Errorf("--summary is required")
	}

	raw, err := c.doPost("/v1/coworker/complete", map[string]any{
		"summary": sum,
	})
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintf(c.stdout, "Workroom %s marked completed.\n", c.roomID)
	return nil
}
