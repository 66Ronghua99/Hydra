package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"text/tabwriter"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const maxStaffingFlagFileBytes = 256 * 1024

// cliOptionLabels unmarshals JSON arrays whose elements are either plain strings
// (e.g. ["gpt-5", "gpt-5-mini"]) or option objects (e.g. [{"id":"gpt-5","name":"GPT-5"}]).
type cliOptionLabels []string

func (l *cliOptionLabels) UnmarshalJSON(data []byte) error {
	var raw []json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	out := make([]string, 0, len(raw))
	for _, elem := range raw {
		var s string
		if json.Unmarshal(elem, &s) == nil {
			if s = strings.TrimSpace(s); s != "" {
				out = append(out, s)
			}
			continue
		}
		var obj struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		}
		if json.Unmarshal(elem, &obj) == nil {
			id := strings.TrimSpace(obj.ID)
			name := strings.TrimSpace(obj.Name)
			switch {
			case id != "" && name != "" && !strings.EqualFold(id, name):
				out = append(out, fmt.Sprintf("%s (%s)", id, name))
			case id != "":
				out = append(out, id)
			case name != "":
				out = append(out, name)
			}
		}
	}
	*l = out
	return nil
}

type blueprintEditFlags struct {
	name        *string
	title       *string
	description *string
	cli         *string
	model       *string
	effort      *string
	agentMode   *string
	permission  *string
	soul        *string
	soulFile    *string
}

func bindBlueprintEditFlags(fs *flag.FlagSet) *blueprintEditFlags {
	return &blueprintEditFlags{
		name:        fs.String("name", "", "Display name"),
		title:       fs.String("title", "", "Role title"),
		description: fs.String("description", "", "Short description"),
		cli:         fs.String("cli", "", "Runtime CLI"),
		model:       fs.String("model", "", "Runtime model"),
		effort:      fs.String("effort", "", "Reasoning effort"),
		agentMode:   fs.String("agent-mode", "", "Runtime agent mode"),
		permission:  fs.String("permission", "", "CLI permission ceiling (read-only|default|workspace-write|full-access)"),
		soul:        fs.String("soul", "", "Inline SOUL.md content"),
		soulFile:    fs.String("soul-file", "", "Read SOUL.md from file ('-' for stdin)"),
	}
}

func (c *coworkerClient) applyBlueprintEditPayload(payload map[string]any, visited map[string]bool, f *blueprintEditFlags) (bool, error) {
	changed := false
	if visited["name"] {
		payload["name"] = strings.TrimSpace(*f.name)
		changed = true
	}
	if visited["title"] {
		payload["title"] = strings.TrimSpace(*f.title)
		changed = true
	}
	if visited["description"] {
		payload["description"] = strings.TrimSpace(*f.description)
		changed = true
	}
	if rt := buildRuntimePatch(visited, *f.cli, *f.model, *f.effort, *f.agentMode); rt != nil {
		payload["runtime"] = rt
		changed = true
	}
	if visited["permission"] {
		perm, err := validateCLIPermission(*f.permission)
		if err != nil {
			return false, err
		}
		payload["cli_permission"] = perm
		changed = true
	}
	soulText, hasSoul, err := c.readFlagOrFile(visited, "soul", *f.soul, "soul-file", *f.soulFile)
	if err != nil {
		return false, err
	}
	if hasSoul {
		payload["soul_md"] = soulText
		changed = true
	}
	return changed, nil
}

type memberPlacementFlags struct {
	role        *string
	reportsTo   *string
	mandate     *string
	accessItems kvList
}

func bindMemberPlacementFlags(fs *flag.FlagSet) *memberPlacementFlags {
	f := &memberPlacementFlags{
		role:      fs.String("role", "", "Org role: member|sub_lead|assistant"),
		reportsTo: fs.String("reports-to", "", "Reporting manager (@<id>)"),
		mandate:   fs.String("mandate", "", "Workroom mandate"),
	}
	fs.Var(&f.accessItems, "access", "Workspace mount access (<mount>=rw|ro), repeatable")
	return f
}

func applyMemberPlacementPayload(payload map[string]any, visited map[string]bool, f *memberPlacementFlags) (bool, error) {
	changed := false
	if visited["role"] {
		normRole, err := validateStaffingRole(*f.role)
		if err != nil {
			return false, err
		}
		payload["role_tag"] = normRole
		changed = true
	}
	if visited["reports-to"] {
		payload["reports_to"] = trimCoworkerMention(*f.reportsTo)
		changed = true
	}
	if visited["mandate"] {
		payload["room_mandate"] = strings.TrimSpace(*f.mandate)
		changed = true
	}
	if visited["access"] {
		accessMap, err := parseAccessFlags(f.accessItems)
		if err != nil {
			return false, err
		}
		payload["workspace_access"] = accessMap
		changed = true
	}
	return changed, nil
}

func newStaffingFlagSet(name string, defaultJSON bool) (*flag.FlagSet, *bool) {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	jsonFlag := fs.Bool("json", defaultJSON, "JSON output")
	return fs, jsonFlag
}

func parseNoPositionalArgs(fs *flag.FlagSet, args []string, usage string) (bool, error) {
	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return true, nil
		}
		return false, err
	}
	if len(pos) > 0 {
		return false, fmt.Errorf("usage: %s", usage)
	}
	return false, nil
}

func parseSingleTargetArg(fs *flag.FlagSet, args []string, usage string) (string, map[string]bool, bool, error) {
	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return "", nil, true, nil
		}
		return "", nil, false, err
	}
	if len(pos) != 1 || trimCoworkerMention(pos[0]) == "" {
		return "", nil, false, fmt.Errorf("usage: %s", usage)
	}
	return trimCoworkerMention(pos[0]), visitedFlags(fs), false, nil
}

func trimCoworkerMention(raw string) string {
	return strings.TrimPrefix(strings.TrimSpace(raw), "@")
}

func visitedFlags(fs *flag.FlagSet) map[string]bool {
	visited := make(map[string]bool)
	fs.Visit(func(f *flag.Flag) {
		visited[f.Name] = true
	})
	return visited
}

func validateCLIPermission(raw string) (string, error) {
	mode := strings.ToLower(strings.TrimSpace(raw))
	if !protocol.IsValidPermissionMode(mode) {
		return "", fmt.Errorf("invalid --permission %q (expected %s, %s, %s, or %s)",
			raw,
			protocol.PermissionModeReadOnly,
			protocol.PermissionModeDefault,
			protocol.PermissionModeWorkspaceWrite,
			protocol.PermissionModeFullAccess,
		)
	}
	return mode, nil
}

func validateStaffingRole(role string) (string, error) {
	r := strings.ToLower(strings.TrimSpace(role))
	switch r {
	case "member", "sub_lead", "assistant":
		return r, nil
	default:
		return "", fmt.Errorf("invalid --role %q (expected member, sub_lead, or assistant)", role)
	}
}

func validateTalentScope(scope string, allowAll bool) (string, error) {
	s := strings.ToLower(strings.TrimSpace(scope))
	switch s {
	case "global", "room":
		return s, nil
	case "all":
		if allowAll {
			return s, nil
		}
	}
	if allowAll {
		return "", fmt.Errorf("invalid --scope %q (expected all, global, or room)", scope)
	}
	return "", fmt.Errorf("invalid --scope %q (expected global or room)", scope)
}

func parseAccessFlags(items []string) (map[string]string, error) {
	if len(items) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(items))
	for _, item := range items {
		for _, part := range strings.Split(item, ",") {
			p := strings.TrimSpace(part)
			if p == "" {
				return nil, fmt.Errorf("invalid --access %q (expected <mount>=rw|ro)", item)
			}
			kv := strings.SplitN(p, "=", 2)
			if len(kv) != 2 {
				return nil, fmt.Errorf("invalid --access %q (expected <mount>=rw|ro)", p)
			}
			mount := strings.TrimSpace(kv[0])
			mode := strings.ToLower(strings.TrimSpace(kv[1]))
			if mount == "" || (mode != "rw" && mode != "ro") {
				return nil, fmt.Errorf("invalid --access %q (expected <mount>=rw|ro)", p)
			}
			out[mount] = mode
		}
	}
	return out, nil
}

func parseSkillFlags(items []string) ([]string, error) {
	if len(items) == 0 {
		return nil, nil
	}
	var out []string
	seen := make(map[string]struct{}, len(items))
	for _, item := range items {
		for _, part := range strings.Split(item, ",") {
			p := strings.TrimSpace(part)
			if p == "" {
				return nil, fmt.Errorf("invalid --skill %q: skill name must not be empty", item)
			}
			if _, ok := seen[p]; ok {
				continue
			}
			seen[p] = struct{}{}
			out = append(out, p)
		}
	}
	return out, nil
}

func (c *coworkerClient) readFlagOrFile(visited map[string]bool, inlineFlag, inlineVal, fileFlag, filePath string) (string, bool, error) {
	hasInline := visited[inlineFlag]
	hasFile := visited[fileFlag]
	if hasInline && hasFile {
		return "", false, fmt.Errorf("cannot specify both --%s and --%s", inlineFlag, fileFlag)
	}
	if !hasInline && !hasFile {
		return "", false, nil
	}
	if hasInline {
		return inlineVal, true, nil
	}
	fp := strings.TrimSpace(filePath)
	if fp == "" {
		return "", false, fmt.Errorf("--%s path must not be empty", fileFlag)
	}
	var (
		b   []byte
		err error
	)
	if fp == "-" {
		b, err = io.ReadAll(io.LimitReader(c.stdin, maxStaffingFlagFileBytes+1))
		if err != nil {
			return "", false, fmt.Errorf("read --%s stdin: %w", fileFlag, err)
		}
		if int64(len(b)) > maxStaffingFlagFileBytes {
			return "", false, fmt.Errorf("invalid --%s stdin: exceeds %d KiB limit", fileFlag, maxStaffingFlagFileBytes/1024)
		}
		return string(b), true, nil
	}
	b, err = readBoundedRegularFile("--"+fileFlag, fp, maxStaffingFlagFileBytes)
	if err != nil {
		return "", false, err
	}
	return string(b), true, nil
}

func (c *coworkerClient) applyOptionalTaskPayload(payload map[string]any, visited map[string]bool, taskVal, taskFile string) error {
	taskText, hasTask, err := c.readFlagOrFile(visited, "task", taskVal, "task-file", taskFile)
	if err != nil {
		return err
	}
	if !hasTask {
		return nil
	}
	trimmed := strings.TrimSpace(taskText)
	if trimmed == "" {
		return fmt.Errorf("task prompt must not be empty")
	}
	payload["task"] = trimmed
	return nil
}

func buildRuntimePatch(visited map[string]bool, cli, model, effort, agentMode string) map[string]any {
	rt := make(map[string]any)
	if visited["cli"] {
		rt["cli"] = strings.TrimSpace(cli)
	}
	if visited["model"] {
		rt["model"] = strings.TrimSpace(model)
	}
	if visited["effort"] {
		rt["effort"] = strings.TrimSpace(effort)
	}
	if visited["agent-mode"] {
		rt["agent_mode"] = strings.TrimSpace(agentMode)
	}
	if len(rt) == 0 {
		return nil
	}
	return rt
}

func formatRuntimeLabel(cli, model string) string {
	cli = strings.TrimSpace(cli)
	model = strings.TrimSpace(model)
	switch {
	case cli != "" && model != "":
		return cli + "/" + model
	case cli != "":
		return cli
	case model != "":
		return model
	default:
		return "-"
	}
}

func formatStatusContextHealth(ch *struct {
	Level               string `json:"level"`
	TurnCount           int    `json:"turn_count"`
	TotalBytes          int    `json:"total_bytes"`
	CompactionCount     int    `json:"compaction_count"`
	LastInputTokens     int64  `json:"last_input_tokens"`
	ContextWindowTokens int64  `json:"context_window_tokens"`
}) string {
	if ch == nil {
		return "-"
	}
	level := strings.TrimSpace(ch.Level)
	if level == "" {
		level = "ok"
	}
	parts := make([]string, 0, 3)
	if ch.TurnCount > 0 {
		parts = append(parts, fmt.Sprintf("%dt", ch.TurnCount))
	}
	if ch.ContextWindowTokens > 0 {
		parts = append(parts, fmt.Sprintf("%s/%s", formatCompactTokens(ch.LastInputTokens), formatCompactTokens(ch.ContextWindowTokens)))
	} else if ch.TotalBytes > 0 {
		parts = append(parts, formatCLIBytes(ch.TotalBytes))
	}
	if ch.CompactionCount > 0 {
		parts = append(parts, fmt.Sprintf("c=%d", ch.CompactionCount))
	}
	if len(parts) == 0 {
		return level
	}
	return fmt.Sprintf("%s (%s)", level, strings.Join(parts, ", "))
}

func (c *coworkerClient) cmdRuntime(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra coworker runtime list [--json]")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	if sub != "list" {
		return fmt.Errorf("unknown runtime action %q (expected list)", sub)
	}
	fs, jsonFlag := newStaffingFlagSet("coworker runtime list", c.asJSON)
	help, err := parseNoPositionalArgs(fs, args[1:], "hydra coworker runtime list [--json]")
	if err != nil || help {
		return err
	}

	raw, err := c.doPost("/v1/coworker/runtime", map[string]any{})
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK                    bool   `json:"ok"`
		AllowLeadStaffing     bool   `json:"allow_lead_staffing"`
		LeadPermissionCeiling string `json:"lead_permission_ceiling"`
		RoomMemberCount       int    `json:"room_member_count"`
		MaxMembers            int    `json:"max_members"`
		ActiveTurns           int    `json:"active_turns"`
		MaxConcurrentTurns    int    `json:"max_concurrent_turns"`
		Runtimes              []struct {
			CLI        string          `json:"cli"`
			Models     cliOptionLabels `json:"models"`
			Efforts    cliOptionLabels `json:"efforts"`
			AgentModes cliOptionLabels `json:"agent_modes"`
		} `json:"runtimes"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("parse runtime response: %w", err)
	}

	staffingState := "disabled"
	if resp.AllowLeadStaffing {
		staffingState = "enabled"
	}
	ceiling := strings.TrimSpace(resp.LeadPermissionCeiling)
	if ceiling == "" {
		ceiling = "-"
	}
	fmt.Fprintf(c.stdout, "Lead Staffing: %s | permission_ceiling=%s | members=%d/%d | active_turns=%d/%d\n",
		staffingState, ceiling, resp.RoomMemberCount, resp.MaxMembers, resp.ActiveTurns, resp.MaxConcurrentTurns)
	if len(resp.Runtimes) == 0 {
		fmt.Fprintln(c.stdout, "No runtimes available.")
		return nil
	}
	fmt.Fprintf(c.stdout, "Available Runtimes (%d):\n", len(resp.Runtimes))
	for _, rt := range resp.Runtimes {
		fmt.Fprintf(c.stdout, "- %s\n", rt.CLI)
		if len(rt.Models) > 0 {
			fmt.Fprintf(c.stdout, "    models: %s\n", strings.Join(rt.Models, ", "))
		}
		if len(rt.Efforts) > 0 {
			fmt.Fprintf(c.stdout, "    efforts: %s\n", strings.Join(rt.Efforts, ", "))
		}
		if len(rt.AgentModes) > 0 {
			fmt.Fprintf(c.stdout, "    agent_modes: %s\n", strings.Join(rt.AgentModes, ", "))
		}
	}
	return nil
}

func (c *coworkerClient) cmdStatus(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker status", c.asJSON)
	help, err := parseNoPositionalArgs(fs, args, "hydra coworker status [--json]")
	if err != nil || help {
		return err
	}

	raw, err := c.doPost("/v1/coworker/status", map[string]any{})
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK                 bool   `json:"ok"`
		RoomID             string `json:"room_id"`
		RoomStatus         string `json:"room_status"`
		AllowLeadStaffing  bool   `json:"allow_lead_staffing"`
		MemberCount        int    `json:"member_count"`
		MaxMembers         int    `json:"max_members"`
		ActiveTurns        int    `json:"active_turns"`
		MaxConcurrentTurns int    `json:"max_concurrent_turns"`
		PendingDeliveries  int    `json:"pending_deliveries"`
		Members            []struct {
			CoworkerID          string `json:"coworker_id"`
			DisplayName         string `json:"display_name"`
			Title               string `json:"title"`
			RoleTag             string `json:"role_tag"`
			ReportsTo           string `json:"reports_to"`
			IsLead              bool   `json:"is_lead"`
			Ephemeral           bool   `json:"ephemeral"`
			CreatedBy           string `json:"created_by"`
			Status              string `json:"status"`
			RunningForSec       int64  `json:"running_for_sec"`
			UnreadCount         int    `json:"unread_count"`
			PendingInteractions int    `json:"pending_interactions"`
			CLI                 string `json:"cli"`
			Model               string `json:"model"`
			CLIPermission       string `json:"cli_permission"`
			ContextHealth       *struct {
				Level               string `json:"level"`
				TurnCount           int    `json:"turn_count"`
				TotalBytes          int    `json:"total_bytes"`
				CompactionCount     int    `json:"compaction_count"`
				LastInputTokens     int64  `json:"last_input_tokens"`
				ContextWindowTokens int64  `json:"context_window_tokens"`
			} `json:"context_health"`
		} `json:"members"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("parse status response: %w", err)
	}

	staffingState := "disabled"
	if resp.AllowLeadStaffing {
		staffingState = "enabled"
	}
	fmt.Fprintf(c.stdout, "Workroom %s [%s] | lead_staffing=%s | members=%d/%d | active_turns=%d/%d | pending_deliveries=%d\n",
		resp.RoomID, resp.RoomStatus, staffingState, resp.MemberCount, resp.MaxMembers,
		resp.ActiveTurns, resp.MaxConcurrentTurns, resp.PendingDeliveries)
	if len(resp.Members) == 0 {
		fmt.Fprintln(c.stdout, "No members in workroom.")
		return nil
	}

	tw := tabwriter.NewWriter(c.stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "MEMBER\tROLE\tSTATUS\tRUNTIME\tPERM\tUNREAD\tCONTEXT")
	for _, m := range resp.Members {
		memberLabel := "@" + m.CoworkerID
		if m.Ephemeral {
			memberLabel += " (ephemeral)"
		}
		roleLabel := strings.TrimSpace(m.RoleTag)
		if m.IsLead {
			roleLabel = "★ lead"
		} else if roleLabel == "" {
			roleLabel = "member"
		}
		if rep := strings.TrimSpace(m.ReportsTo); rep != "" {
			roleLabel += " -> @" + rep
		}
		statusLabel := formatRosterStatus(m.Status, m.RunningForSec)
		if m.PendingInteractions > 0 {
			statusLabel = fmt.Sprintf("%s [%d pending]", statusLabel, m.PendingInteractions)
		}
		perm := strings.TrimSpace(m.CLIPermission)
		if perm == "" {
			perm = "-"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%d\t%s\n",
			memberLabel,
			roleLabel,
			statusLabel,
			formatRuntimeLabel(m.CLI, m.Model),
			perm,
			m.UnreadCount,
			formatStatusContextHealth(m.ContextHealth),
		)
	}
	_ = tw.Flush()
	return nil
}
