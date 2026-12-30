package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"strings"
	"time"
)

func (c *coworkerClient) cmdRefresh(args []string) error {
	fs := flag.NewFlagSet("coworker refresh", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	summary := fs.String("summary", "", "Handoff summary for the refreshed session")
	summaryFile := fs.String("summary-file", "", "Read handoff summary from file ('-' for stdin)")
	continuePrompt := fs.String("continue", "", "Optional prompt to resume immediately after refresh")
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
	payload := map[string]any{
		"summary": sum,
	}
	if cont := strings.TrimSpace(*continuePrompt); cont != "" {
		payload["continue_prompt"] = cont
	}
	raw, err := c.doPost("/v1/coworker/refresh", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintln(c.stdout, "Context refresh scheduled.")
	return nil
}

func (c *coworkerClient) cmdMemory(args []string) error {
	return c.cmdMemoryEndpoint(args, "/v1/coworker/memory", "MEMORY.md", false)
}

func (c *coworkerClient) cmdRoomMemory(args []string) error {
	return c.cmdMemoryEndpoint(args, "/v1/coworker/room-memory", "ROOM_MEMORY.md", true)
}

func (c *coworkerClient) cmdMemoryEndpoint(args []string, endpoint, docName string, isRoom bool) error {
	// Support:
	//   hydra coworker (memory|room-memory) show [--json]
	//   hydra coworker (memory|room-memory) append [--body-file -|<path>] [--append "<note>"] [<note>]
	//   hydra coworker (memory|room-memory) edit|replace --expected-hash <sha256> [--body-file -|<path> | --body "<md>"]
	// and legacy flag form `hydra coworker memory --show` / `--append "<note>"`.
	action := ""
	entry := ""
	rest := args
	if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		switch strings.ToLower(strings.TrimSpace(rest[0])) {
		case "show":
			action = "show"
			rest = rest[1:]
		case "append":
			action = "append"
			rest = rest[1:]
		case "edit":
			action = "edit"
			rest = rest[1:]
		case "replace":
			action = "replace"
			rest = rest[1:]
		}
	}

	fs := flag.NewFlagSet("coworker memory", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	showFlag := fs.Bool("show", false, "Show current "+docName)
	appendFlag := fs.String("append", "", "Append note to "+docName)
	bodyFlag := fs.String("body", "", "Body content for append/edit")
	bodyFile := fs.String("body-file", "", "Read content from file ('-' for stdin)")
	expectedHash := fs.String("expected-hash", "", "Expected current SHA-256 hash for atomic CAS edit")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(rest); err != nil {
		return err
	}

	if *appendFlag != "" && action == "" {
		action = "append"
		entry = *appendFlag
	} else if *showFlag && action == "" {
		action = "show"
	}
	if action == "" {
		action = "show"
	}

	readBodyInput := func(inline string) (string, error) {
		if bf := strings.TrimSpace(*bodyFile); bf != "" {
			var (
				b   []byte
				err error
			)
			if bf == "-" {
				b, err = io.ReadAll(c.stdin)
			} else {
				b, err = os.ReadFile(bf)
			}
			if err != nil {
				return "", fmt.Errorf("read --body-file: %w", err)
			}
			return string(b), nil
		}
		if inline != "" {
			return inline, nil
		}
		if *bodyFlag != "" {
			return *bodyFlag, nil
		}
		if fs.NArg() > 0 {
			return strings.Join(fs.Args(), " "), nil
		}
		if isStdinPiped(c.stdin) {
			b, err := io.ReadAll(c.stdin)
			if err != nil {
				return "", fmt.Errorf("read stdin: %w", err)
			}
			return string(b), nil
		}
		return "", nil
	}

	payload := map[string]any{
		"action": action,
	}
	switch action {
	case "show":
		// no extra fields
	case "append":
		text, err := readBodyInput(entry)
		if err != nil {
			return err
		}
		if strings.TrimSpace(text) == "" {
			return fmt.Errorf("%s append requires a non-empty note", docName)
		}
		payload["entry"] = text
	case "edit", "replace":
		hash := strings.TrimSpace(*expectedHash)
		if hash == "" {
			return fmt.Errorf("%s %s requires --expected-hash <sha256>", docName, action)
		}
		content, err := readBodyInput("")
		if err != nil {
			return err
		}
		payload["expected_hash"] = hash
		payload["content"] = content
	default:
		return fmt.Errorf("unsupported memory action %q (want show, append, edit, or replace)", action)
	}

	raw, err := c.doPost(endpoint, payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	var resp struct {
		OK                     bool   `json:"ok"`
		MemoryMD               string `json:"memory_md"`
		SHA256                 string `json:"sha256"`
		Bytes                  int    `json:"bytes"`
		LimitBytes             int    `json:"limit_bytes"`
		InlineBudgetBytes      int    `json:"inline_budget_bytes"`
		PinnedPresent          bool   `json:"pinned_present"`
		Staged                 bool   `json:"staged"`
		CandidateID            int64  `json:"candidate_id"`
		FlaggedReason          string `json:"flagged_reason"`
		PendingCandidatesCount int    `json:"pending_candidates_count"`
	}
	_ = json.Unmarshal(raw, &resp)
	switch action {
	case "append":
		if !isRoom && resp.Staged {
			reason := strings.TrimSpace(resp.FlaggedReason)
			if reason == "" {
				reason = "manual_review"
			}
			fmt.Fprintf(c.stdout, "Memory entry quarantined for Owner review as candidate #%d (reason: %s). # pending_candidates:%d\n", resp.CandidateID, reason, resp.PendingCandidatesCount)
			return nil
		}
		if !isRoom && resp.PendingCandidatesCount > 0 {
			fmt.Fprintf(c.stdout, "%s updated. # sha256:%s bytes:%d/%d pending_candidates:%d\n", docName, resp.SHA256, resp.Bytes, resp.LimitBytes, resp.PendingCandidatesCount)
			return nil
		}
		fmt.Fprintf(c.stdout, "%s updated. # sha256:%s bytes:%d/%d\n", docName, resp.SHA256, resp.Bytes, resp.LimitBytes)
		return nil
	case "edit":
		fmt.Fprintf(c.stdout, "%s updated. # sha256:%s bytes:%d/%d\n", docName, resp.SHA256, resp.Bytes, resp.LimitBytes)
		return nil
	case "replace":
		fmt.Fprintf(c.stdout, "%s replaced. # sha256:%s bytes:%d/%d\n", docName, resp.SHA256, resp.Bytes, resp.LimitBytes)
		return nil
	default:
		if resp.MemoryMD != "" {
			fmt.Fprint(c.stdout, resp.MemoryMD)
			if !strings.HasSuffix(resp.MemoryMD, "\n") {
				fmt.Fprintln(c.stdout)
			}
		} else {
			fmt.Fprintf(c.stdout, "(%s is empty)\n", docName)
		}
		if !isRoom && resp.PendingCandidatesCount > 0 {
			fmt.Fprintf(c.stdout, "# sha256:%s bytes:%d/%d pending_candidates:%d\n", resp.SHA256, resp.Bytes, resp.LimitBytes, resp.PendingCandidatesCount)
		} else {
			fmt.Fprintf(c.stdout, "# sha256:%s bytes:%d/%d\n", resp.SHA256, resp.Bytes, resp.LimitBytes)
		}
		return nil
	}
}

func (c *coworkerClient) cmdSchedule(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra coworker schedule <list|create|update|pause|resume|delete> [flags]")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	subArgs := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("coworker schedule list", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		if err := fs.Parse(subArgs); err != nil {
			return err
		}
		raw, err := c.doPost("/v1/coworker/schedules", map[string]any{"action": "list"})
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK        bool `json:"ok"`
			Schedules []struct {
				ID         string   `json:"id"`
				Name       string   `json:"name"`
				CronExpr   string   `json:"cron_expr"`
				Timezone   string   `json:"timezone"`
				Recipients []string `json:"recipients"`
				Enabled    bool     `json:"enabled"`
				SkipIfBusy bool     `json:"skip_if_busy"`
				LastStatus string   `json:"last_status"`
				RunCount   int      `json:"run_count"`
				NextRunAt  int64    `json:"next_run_at"`
			} `json:"schedules"`
		}
		_ = json.Unmarshal(raw, &resp)
		if len(resp.Schedules) == 0 {
			fmt.Fprintln(c.stdout, "No schedules configured for this workroom.")
			return nil
		}
		fmt.Fprintf(c.stdout, "Workroom schedules (%d):\n", len(resp.Schedules))
		for _, s := range resp.Schedules {
			state := "paused"
			if s.Enabled {
				state = "active"
			}
			recips := make([]string, 0, len(s.Recipients))
			for _, r := range s.Recipients {
				recips = append(recips, "@"+strings.TrimPrefix(r, "@"))
			}
			nextStr := "-"
			if s.Enabled && s.NextRunAt > 0 {
				nextStr = time.Unix(s.NextRunAt, 0).UTC().Format(time.RFC3339)
			}
			fmt.Fprintf(c.stdout, "- %s [%s] %q (%s · %s) -> %s | runs=%d next=%s\n",
				s.ID, state, s.Name, s.CronExpr, s.Timezone, strings.Join(recips, ", "), s.RunCount, nextStr)
		}
		return nil

	case "create":
		fs := flag.NewFlagSet("coworker schedule create", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		name := fs.String("name", "", "Schedule name")
		cronExpr := fs.String("cron", "", "Cron expression (5 fields or alias, min gap >= 5m)")
		tz := fs.String("tz", "", "IANA timezone (optional, defaults to host local)")
		var toItems kvList
		fs.Var(&toItems, "to", "Recipient(s): @id[,@id|@lead|@all] (never @owner)")
		skipIfBusy := fs.Bool("skip-if-busy", true, "Skip trigger when any target member is busy")
		body := fs.String("body", "", "Prompt Markdown body")
		bodyFile := fs.String("body-file", "", "Read prompt body from file ('-' for stdin)")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		if err := fs.Parse(subArgs); err != nil {
			return err
		}
		recipients := parseRecipientList(toItems)
		if strings.TrimSpace(*name) == "" {
			return fmt.Errorf("--name is required")
		}
		if strings.TrimSpace(*cronExpr) == "" {
			return fmt.Errorf("--cron is required")
		}
		if len(recipients) == 0 {
			return fmt.Errorf("--to is required (e.g. --to @all or --to @lead)")
		}
		promptBody, ok, err := c.readOptionalBodyFlag(*body, *bodyFile, fs.Args(), true)
		if err != nil {
			return err
		}
		promptBody = strings.TrimSpace(promptBody)
		if !ok || promptBody == "" {
			return fmt.Errorf("schedule prompt body is required (pass --body, --body-file -, or stdin)")
		}
		payload := map[string]any{
			"action":       "create",
			"name":         strings.TrimSpace(*name),
			"cron_expr":    strings.TrimSpace(*cronExpr),
			"recipients":   recipients,
			"prompt_md":    promptBody,
			"skip_if_busy": *skipIfBusy,
		}
		if strings.TrimSpace(*tz) != "" {
			payload["timezone"] = strings.TrimSpace(*tz)
		}
		raw, err := c.doPost("/v1/coworker/schedules", payload)
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK       bool `json:"ok"`
			Schedule struct {
				ID       string `json:"id"`
				Name     string `json:"name"`
				CronExpr string `json:"cron_expr"`
				Timezone string `json:"timezone"`
			} `json:"schedule"`
		}
		_ = json.Unmarshal(raw, &resp)
		fmt.Fprintf(c.stdout, "Created schedule %s %q (%s · %s)\n",
			resp.Schedule.ID, resp.Schedule.Name, resp.Schedule.CronExpr, resp.Schedule.Timezone)
		return nil

	case "update":
		fs := flag.NewFlagSet("coworker schedule update", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		name := fs.String("name", "", "Schedule name")
		cronExpr := fs.String("cron", "", "Cron expression")
		tz := fs.String("tz", "", "IANA timezone")
		var toItems kvList
		fs.Var(&toItems, "to", "Recipient(s): @id[,@id|@lead|@all]")
		skipIfBusy := fs.Bool("skip-if-busy", true, "Skip trigger when any target member is busy")
		body := fs.String("body", "", "Prompt Markdown body")
		bodyFile := fs.String("body-file", "", "Read prompt body from file ('-' for stdin)")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		pos, err := parseInterspersedFlags(fs, subArgs)
		if err != nil {
			return err
		}
		if len(pos) != 1 || strings.TrimSpace(pos[0]) == "" {
			return fmt.Errorf("usage: hydra coworker schedule update <schedule_id> [--name ...] [--cron ...] [--tz ...] [--to ...] [--skip-if-busy=true|false] [--body ... | --body-file -]")
		}
		visited := make(map[string]bool)
		fs.Visit(func(f *flag.Flag) {
			visited[f.Name] = true
		})
		payload := map[string]any{
			"action":      "update",
			"schedule_id": strings.TrimSpace(pos[0]),
		}
		if visited["name"] {
			payload["name"] = strings.TrimSpace(*name)
		}
		if visited["cron"] {
			payload["cron_expr"] = strings.TrimSpace(*cronExpr)
		}
		if visited["tz"] {
			payload["timezone"] = strings.TrimSpace(*tz)
		}
		if visited["to"] {
			payload["recipients"] = parseRecipientList(toItems)
		}
		if visited["skip-if-busy"] {
			payload["skip_if_busy"] = *skipIfBusy
		}
		if visited["body"] || visited["body-file"] {
			promptBody, _, err := c.readOptionalBodyFlag(*body, *bodyFile, nil, false)
			if err != nil {
				return err
			}
			payload["prompt_md"] = strings.TrimSpace(promptBody)
		}
		raw, err := c.doPost("/v1/coworker/schedules", payload)
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK       bool `json:"ok"`
			Schedule struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"schedule"`
		}
		_ = json.Unmarshal(raw, &resp)
		fmt.Fprintf(c.stdout, "Updated schedule %s %q\n", resp.Schedule.ID, resp.Schedule.Name)
		return nil

	case "pause", "resume", "delete":
		fs := flag.NewFlagSet("coworker schedule "+sub, flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		pos, err := parseInterspersedFlags(fs, subArgs)
		if err != nil {
			return err
		}
		if len(pos) != 1 || strings.TrimSpace(pos[0]) == "" {
			return fmt.Errorf("usage: hydra coworker schedule %s <schedule_id> [--json]", sub)
		}
		scheduleID := strings.TrimSpace(pos[0])
		raw, err := c.doPost("/v1/coworker/schedules", map[string]any{
			"action":      sub,
			"schedule_id": scheduleID,
		})
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		switch sub {
		case "pause":
			fmt.Fprintf(c.stdout, "Paused schedule %s.\n", scheduleID)
		case "resume":
			fmt.Fprintf(c.stdout, "Resumed schedule %s.\n", scheduleID)
		case "delete":
			fmt.Fprintf(c.stdout, "Deleted schedule %s.\n", scheduleID)
		}
		return nil

	default:
		return fmt.Errorf("unknown schedule action %q (expected list, create, update, pause, resume, or delete)", sub)
	}
}

func (c *coworkerClient) cmdSkill(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra coworker skill <list|read> [flags]")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	subArgs := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("coworker skill list", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		if err := fs.Parse(subArgs); err != nil {
			return err
		}
		raw, err := c.doPost("/v1/coworker/skills", map[string]any{"action": "list"})
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK        bool   `json:"ok"`
			SkillsDir string `json:"skills_dir"`
			Skills    []struct {
				DirName     string   `json:"dir_name"`
				Name        string   `json:"name"`
				Description string   `json:"description"`
				FileCount   int      `json:"file_count"`
				TotalBytes  int64    `json:"total_bytes"`
				Files       []string `json:"files"`
			} `json:"skills"`
		}
		_ = json.Unmarshal(raw, &resp)
		if len(resp.Skills) == 0 {
			fmt.Fprintln(c.stdout, "No private skills installed for this coworker.")
			return nil
		}
		fmt.Fprintf(c.stdout, "Private skills (%d):\n", len(resp.Skills))
		for _, sk := range resp.Skills {
			desc := strings.TrimSpace(sk.Description)
			if desc != "" {
				desc = " — " + desc
			}
			fmt.Fprintf(c.stdout, "- %s (%s): %d file(s), %s%s\n",
				sk.DirName, sk.Name, sk.FileCount, formatCLIBytes(int(sk.TotalBytes)), desc)
		}
		return nil

	case "read":
		fs := flag.NewFlagSet("coworker skill read", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		pos, err := parseInterspersedFlags(fs, subArgs)
		if err != nil {
			return err
		}
		if len(pos) < 1 || len(pos) > 2 || strings.TrimSpace(pos[0]) == "" {
			return fmt.Errorf("usage: hydra coworker skill read <skill-name> [relpath] [--json]")
		}
		payload := map[string]any{
			"action": "read",
			"name":   strings.TrimSpace(pos[0]),
		}
		if len(pos) == 2 && strings.TrimSpace(pos[1]) != "" {
			payload["relpath"] = strings.TrimSpace(pos[1])
		}
		raw, err := c.doPost("/v1/coworker/skills", payload)
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK    bool `json:"ok"`
			Skill struct {
				Summary struct {
					DirName string `json:"dir_name"`
					Name    string `json:"name"`
				} `json:"summary"`
				RelPath string `json:"rel_path"`
				Content string `json:"content"`
			} `json:"skill"`
		}
		_ = json.Unmarshal(raw, &resp)
		fmt.Fprintf(c.stdout, "# Skill %s (%s) — %s\n\n%s", resp.Skill.Summary.Name, resp.Skill.Summary.DirName, resp.Skill.RelPath, resp.Skill.Content)
		if !strings.HasSuffix(resp.Skill.Content, "\n") {
			fmt.Fprintln(c.stdout)
		}
		return nil

	default:
		return fmt.Errorf("unknown skill action %q (expected list or read)", sub)
	}
}

func (c *coworkerClient) cmdRoster(args []string) error {
	fs := flag.NewFlagSet("coworker roster", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if len(pos) > 0 {
		return fmt.Errorf("usage: hydra coworker roster [--json]")
	}
	raw, err := c.doPost("/v1/coworker/roster", map[string]any{})
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	var resp struct {
		OK             bool   `json:"ok"`
		RoomID         string `json:"room_id"`
		Title          string `json:"title"`
		RosterRev      int64  `json:"roster_rev"`
		LeadCoworkerID string `json:"lead_coworker_id"`
		Charter        string `json:"charter"`
		Members        []struct {
			CoworkerID          string  `json:"coworker_id"`
			DisplayName         string  `json:"display_name"`
			Title               string  `json:"title"`
			RoleTag             string  `json:"role_tag"`
			ReportsTo           string  `json:"reports_to"`
			RoomMandate         string  `json:"room_mandate"`
			Status              string  `json:"status"`
			IsLead              bool    `json:"is_lead"`
			AccessSummary       string  `json:"access_summary"`
			UnreadCount         int     `json:"unread_count"`
			LastInputTokens     int64   `json:"last_input_tokens"`
			ContextWindowTokens int64   `json:"context_window_tokens"`
			ContextPercent      float64 `json:"context_percent"`
			CompactionCount     int     `json:"compaction_count"`
			LastActiveAt        int64   `json:"last_active_at"`
			BusySeconds         int64   `json:"busy_seconds"`
		} `json:"members"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("parse roster response: %w", err)
	}
	fmt.Fprintf(c.stdout, "Workroom %s (%s) — rev %d (%d members)\n", resp.Title, resp.RoomID, resp.RosterRev, len(resp.Members))
	if resp.LeadCoworkerID != "" {
		fmt.Fprintf(c.stdout, "Lead: @%s\n", resp.LeadCoworkerID)
	}
	for _, m := range resp.Members {
		roleMark := ""
		if m.IsLead {
			roleMark = " ★ Lead"
		} else if rt := strings.TrimSpace(m.RoleTag); rt != "" && rt != "member" {
			roleMark = fmt.Sprintf(" [%s]", rt)
		}
		repMark := ""
		if rep := strings.TrimSpace(m.ReportsTo); rep != "" {
			repMark = fmt.Sprintf(" -> @%s", rep)
		}
		titlePart := ""
		if strings.TrimSpace(m.Title) != "" {
			titlePart = fmt.Sprintf(" (%s)", strings.TrimSpace(m.Title))
		}
		fmt.Fprintf(c.stdout, "- @%s — %s%s%s%s [%s] unread=%d %s access: %s\n",
			m.CoworkerID, m.DisplayName, titlePart, roleMark, repMark,
			formatRosterStatus(m.Status, m.BusySeconds),
			m.UnreadCount,
			formatRosterContext(m.LastInputTokens, m.ContextWindowTokens, m.ContextPercent, m.CompactionCount),
			m.AccessSummary)
		if mandate := strings.TrimSpace(m.RoomMandate); mandate != "" {
			fmt.Fprintf(c.stdout, "  mandate: %s\n", mandate)
		}
	}
	if strings.TrimSpace(resp.Charter) != "" {
		fmt.Fprintf(c.stdout, "\nCharter:\n%s\n", strings.TrimSpace(resp.Charter))
	}
	return nil
}

func formatRosterStatus(status string, busySeconds int64) string {
	st := strings.TrimSpace(status)
	if st == "running" && busySeconds > 0 {
		return fmt.Sprintf("running %s", formatRosterDuration(busySeconds))
	}
	return st
}

func formatRosterDuration(sec int64) string {
	if sec < 0 {
		sec = 0
	}
	if sec < 60 {
		return fmt.Sprintf("%ds", sec)
	}
	if sec < 3600 {
		m := sec / 60
		s := sec % 60
		if s == 0 {
			return fmt.Sprintf("%dm", m)
		}
		return fmt.Sprintf("%dm%ds", m, s)
	}
	h := sec / 3600
	m := (sec % 3600) / 60
	if m == 0 {
		return fmt.Sprintf("%dh", h)
	}
	return fmt.Sprintf("%dh%dm", h, m)
}

func formatCompactTokens(n int64) string {
	if n <= 0 {
		return "0"
	}
	if n >= 1_000_000 {
		return fmt.Sprintf("%.1fM", float64(n)/1_000_000.0)
	}
	if n >= 10_000 {
		return fmt.Sprintf("%.0fK", float64(n)/1_000.0)
	}
	if n >= 1_000 {
		if n%1_000 == 0 {
			return fmt.Sprintf("%dK", n/1_000)
		}
		return fmt.Sprintf("%.1fK", float64(n)/1_000.0)
	}
	return fmt.Sprintf("%d", n)
}

func formatRosterContext(inputTokens, windowTokens int64, pct float64, compactions int) string {
	base := "ctx=n/a"
	if windowTokens > 0 {
		if math.IsNaN(pct) || math.IsInf(pct, 0) || pct < 0 {
			pct = 0
		} else if pct > 100 {
			pct = 100
		}
		base = fmt.Sprintf("ctx=%.1f%% (%s/%s)", pct, formatCompactTokens(inputTokens), formatCompactTokens(windowTokens))
	}
	if compactions > 0 {
		return fmt.Sprintf("%s compactions=%d", base, compactions)
	}
	return base
}
