package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"text/tabwriter"
)

func (c *coworkerClient) cmdTalent(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra coworker talent <list|show|update|delete> [flags]")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	subArgs := args[1:]
	switch sub {
	case "list":
		return c.cmdTalentList(subArgs)
	case "show":
		return c.cmdTalentShow(subArgs)
	case "update":
		return c.cmdTalentUpdate(subArgs)
	case "delete":
		return c.cmdTalentDelete(subArgs)
	default:
		return fmt.Errorf("unknown talent action %q (expected list, show, update, or delete)", sub)
	}
}

func applyExplicitTalentScope(payload map[string]any, visited map[string]bool, scope string) error {
	if !visited["scope"] {
		return nil
	}
	normScope, err := validateTalentScope(scope, false)
	if err != nil {
		return err
	}
	payload["scope"] = normScope
	return nil
}

func (c *coworkerClient) cmdTalentList(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker talent list", c.asJSON)
	scope := fs.String("scope", "all", "Talent scope: all|global|room")
	includeTemplates := fs.Bool("templates", false, "Include starter templates")
	help, err := parseNoPositionalArgs(fs, args, "hydra coworker talent list [--scope all|global|room] [--templates] [--json]")
	if err != nil || help {
		return err
	}
	normScope, err := validateTalentScope(*scope, true)
	if err != nil {
		return err
	}
	payload := map[string]any{
		"action":            "list",
		"scope":             normScope,
		"include_templates": *includeTemplates,
	}
	raw, err := c.doPost("/v1/coworker/talent", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK        bool `json:"ok"`
		Coworkers []struct {
			ID            string `json:"id"`
			ScopeRoot     string `json:"scope_root"`
			Name          string `json:"name"`
			Title         string `json:"title"`
			Description   string `json:"description"`
			InRoom        bool   `json:"in_room"`
			Ephemeral     bool   `json:"ephemeral"`
			CreatedBy     string `json:"created_by"`
			OriginRoomID  string `json:"origin_room_id"`
			CLIPermission string `json:"cli_permission"`
			Permissions   struct {
				CLIPermission string `json:"cli_permission"`
			} `json:"permissions"`
			Runtime struct {
				CLI   string `json:"cli"`
				Model string `json:"model"`
			} `json:"runtime"`
			SoulPreview string `json:"soul_preview"`
		} `json:"coworkers"`
		Templates []struct {
			ID          string `json:"id"`
			Category    string `json:"category"`
			Name        string `json:"name"`
			Title       string `json:"title"`
			Description string `json:"description"`
			Runtime     struct {
				CLI   string `json:"cli"`
				Model string `json:"model"`
			} `json:"runtime"`
		} `json:"templates"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("parse talent list response: %w", err)
	}

	if len(resp.Coworkers) == 0 {
		fmt.Fprintln(c.stdout, "No coworkers found.")
	} else {
		fmt.Fprintf(c.stdout, "Coworkers (%d):\n", len(resp.Coworkers))
		tw := tabwriter.NewWriter(c.stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "ID\tNAME\tSCOPE\tIN_ROOM\tRUNTIME\tPERM\tORIGIN")
		for _, cw := range resp.Coworkers {
			scopeLabel := "global"
			if cw.Ephemeral {
				scopeLabel = "room (ephemeral)"
			} else if sr := strings.TrimSpace(cw.ScopeRoot); sr != "" {
				scopeLabel = "repo:" + filepath.Base(sr)
			}
			inRoom := "no"
			if cw.InRoom {
				inRoom = "yes"
			}
			perm := strings.TrimSpace(cw.CLIPermission)
			if perm == "" {
				perm = strings.TrimSpace(cw.Permissions.CLIPermission)
			}
			if perm == "" {
				perm = "-"
			}
			origin := strings.TrimSpace(cw.CreatedBy)
			if origin == "" {
				origin = "owner"
			}
			name := strings.TrimSpace(cw.Name)
			if strings.TrimSpace(cw.Title) != "" {
				name = fmt.Sprintf("%s (%s)", name, strings.TrimSpace(cw.Title))
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
				cw.ID, name, scopeLabel, inRoom, formatRuntimeLabel(cw.Runtime.CLI, cw.Runtime.Model), perm, origin)
		}
		_ = tw.Flush()
	}

	if len(resp.Templates) > 0 {
		fmt.Fprintf(c.stdout, "\nTemplates (%d):\n", len(resp.Templates))
		tw := tabwriter.NewWriter(c.stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "ID\tCATEGORY\tNAME\tRUNTIME\tDESCRIPTION")
		for _, tpl := range resp.Templates {
			desc := strings.TrimSpace(tpl.Description)
			if desc == "" {
				desc = strings.TrimSpace(tpl.Title)
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n",
				tpl.ID, tpl.Category, tpl.Name, formatRuntimeLabel(tpl.Runtime.CLI, tpl.Runtime.Model), desc)
		}
		_ = tw.Flush()
	}
	return nil
}

func (c *coworkerClient) cmdTalentShow(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker talent show", c.asJSON)
	scope := fs.String("scope", "", "Talent scope: global|room")
	id, visited, help, err := parseSingleTargetArg(fs, args, "hydra coworker talent show <id> [--scope global|room] [--json]")
	if err != nil || help {
		return err
	}
	payload := map[string]any{
		"action": "show",
		"id":     id,
	}
	if err := applyExplicitTalentScope(payload, visited, *scope); err != nil {
		return err
	}

	raw, err := c.doPost("/v1/coworker/talent", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	type talentSummary struct {
		ID            string   `json:"id"`
		ScopeRoot     string   `json:"scope_root"`
		Name          string   `json:"name"`
		Title         string   `json:"title"`
		Description   string   `json:"description"`
		Ephemeral     bool     `json:"ephemeral"`
		InRoom        bool     `json:"in_room"`
		CreatedBy     string   `json:"created_by"`
		OriginRoomID  string   `json:"origin_room_id"`
		CLIPermission string   `json:"cli_permission"`
		Skills        []string `json:"skills"`
		Permissions   struct {
			CLIPermission string `json:"cli_permission"`
		} `json:"permissions"`
		Runtime struct {
			CLI       string `json:"cli"`
			Model     string `json:"model"`
			Effort    string `json:"effort"`
			AgentMode string `json:"agent_mode"`
		} `json:"runtime"`
	}
	var resp struct {
		OK       bool   `json:"ok"`
		SoulMD   string `json:"soul_md"`
		Coworker struct {
			talentSummary
			Summary *talentSummary `json:"summary"`
			SoulMD  string         `json:"soul_md"`
		} `json:"coworker"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("parse talent show response: %w", err)
	}
	sum := resp.Coworker.talentSummary
	if resp.Coworker.Summary != nil {
		sum = *resp.Coworker.Summary
	}
	soul := resp.Coworker.SoulMD
	if soul == "" {
		soul = resp.SoulMD
	}
	perm := strings.TrimSpace(sum.CLIPermission)
	if perm == "" {
		perm = strings.TrimSpace(sum.Permissions.CLIPermission)
	}
	if perm == "" {
		perm = "-"
	}
	scopeLabel := "global"
	if sum.Ephemeral {
		scopeLabel = "room (ephemeral)"
	} else if sr := strings.TrimSpace(sum.ScopeRoot); sr != "" {
		scopeLabel = sr
	}
	origin := strings.TrimSpace(sum.CreatedBy)
	if origin == "" {
		origin = "owner"
	}

	fmt.Fprintf(c.stdout, "Coworker: %s (%s)\n", sum.ID, sum.Name)
	if strings.TrimSpace(sum.Title) != "" {
		fmt.Fprintf(c.stdout, "Title: %s\n", strings.TrimSpace(sum.Title))
	}
	if strings.TrimSpace(sum.Description) != "" {
		fmt.Fprintf(c.stdout, "Description: %s\n", strings.TrimSpace(sum.Description))
	}
	fmt.Fprintf(c.stdout, "Scope: %s | Origin: %s | Permission: %s\n", scopeLabel, origin, perm)
	rtParts := []string{formatRuntimeLabel(sum.Runtime.CLI, sum.Runtime.Model)}
	if strings.TrimSpace(sum.Runtime.Effort) != "" {
		rtParts = append(rtParts, "effort="+strings.TrimSpace(sum.Runtime.Effort))
	}
	if strings.TrimSpace(sum.Runtime.AgentMode) != "" {
		rtParts = append(rtParts, "mode="+strings.TrimSpace(sum.Runtime.AgentMode))
	}
	fmt.Fprintf(c.stdout, "Runtime: %s\n", strings.Join(rtParts, " "))
	if len(sum.Skills) > 0 {
		fmt.Fprintf(c.stdout, "Skills: %s\n", strings.Join(sum.Skills, ", "))
	}
	if strings.TrimSpace(soul) != "" {
		fmt.Fprintf(c.stdout, "\n--- SOUL.md ---\n%s", soul)
		if !strings.HasSuffix(soul, "\n") {
			fmt.Fprintln(c.stdout)
		}
	}
	return nil
}

func (c *coworkerClient) cmdTalentUpdate(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker talent update", c.asJSON)
	scope := fs.String("scope", "", "Talent scope: global|room")
	bp := bindBlueprintEditFlags(fs)
	id, visited, help, err := parseSingleTargetArg(
		fs,
		args,
		"hydra coworker talent update <id> [--scope global|room] [--name ...] [--title ...] [--description ...] [--cli ...] [--model ...] [--effort ...] [--agent-mode ...] [--permission read-only|default|workspace-write|full-access] [--soul-file -|<path> | --soul \"...\"] [--json]",
	)
	if err != nil || help {
		return err
	}

	payload := map[string]any{
		"action": "update",
		"id":     id,
	}
	if err := applyExplicitTalentScope(payload, visited, *scope); err != nil {
		return err
	}
	changed, err := c.applyBlueprintEditPayload(payload, visited, bp)
	if err != nil {
		return err
	}
	if !changed {
		return fmt.Errorf("talent update requires at least one field flag (--name, --title, --description, --cli, --model, --effort, --agent-mode, --permission, --soul, or --soul-file)")
	}

	raw, err := c.doPost("/v1/coworker/talent", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintf(c.stdout, "Updated coworker %s.\n", id)
	return nil
}

func (c *coworkerClient) cmdTalentDelete(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker talent delete", c.asJSON)
	scope := fs.String("scope", "", "Talent scope: global|room")
	id, visited, help, err := parseSingleTargetArg(fs, args, "hydra coworker talent delete <id> [--scope global|room] [--json]")
	if err != nil || help {
		return err
	}
	payload := map[string]any{
		"action": "delete",
		"id":     id,
	}
	if err := applyExplicitTalentScope(payload, visited, *scope); err != nil {
		return err
	}

	raw, err := c.doPost("/v1/coworker/talent", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintf(c.stdout, "Deleted coworker %s.\n", id)
	return nil
}
