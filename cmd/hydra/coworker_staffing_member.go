package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

func (c *coworkerClient) cmdMember(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra coworker member <spawn|invite|update|remove|abort|refresh> [flags]")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	subArgs := args[1:]
	switch sub {
	case "spawn":
		return c.cmdMemberSpawn(subArgs)
	case "invite":
		return c.cmdMemberInvite(subArgs)
	case "update":
		return c.cmdMemberUpdate(subArgs)
	case "remove":
		return c.cmdMemberRemove(subArgs)
	case "abort":
		return c.cmdMemberAbort(subArgs)
	case "refresh":
		return c.cmdMemberRefresh(subArgs)
	default:
		return fmt.Errorf("unknown member action %q (expected spawn, invite, update, remove, abort, or refresh)", sub)
	}
}

func (c *coworkerClient) postMemberPlacementWithTask(
	payload map[string]any,
	visited map[string]bool,
	pl *memberPlacementFlags,
	taskVal, taskFile string,
	asJSON bool,
) ([]byte, bool, error) {
	if _, err := applyMemberPlacementPayload(payload, visited, pl); err != nil {
		return nil, false, err
	}
	if err := c.applyOptionalTaskPayload(payload, visited, taskVal, taskFile); err != nil {
		return nil, false, err
	}
	raw, err := c.doPost("/v1/coworker/members", payload)
	if err != nil {
		return nil, false, err
	}
	if asJSON {
		c.writeRawJSON(raw)
		return raw, true, nil
	}
	return raw, false, nil
}

func (c *coworkerClient) cmdMemberSpawn(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker member spawn", c.asJSON)
	bp := bindBlueprintEditFlags(fs)
	pl := bindMemberPlacementFlags(fs)
	templateID := fs.String("template", "", "Starter template ID")
	cloneFrom := fs.String("clone-from", "", "Clone blueprint from existing coworker ID")
	globalFlag := fs.Bool("global", false, "Create persistent global coworker instead of room-ephemeral coworker")
	var skillItems kvList
	fs.Var(&skillItems, "skill", "Skill name to attach, repeatable")
	task := fs.String("task", "", "Initial task prompt to dispatch asynchronously")
	taskFile := fs.String("task-file", "", "Read initial task prompt from file ('-' for stdin)")

	id, visited, help, err := parseSingleTargetArg(
		fs,
		args,
		"hydra coworker member spawn <id> [--name ...] [--title ...] [--description ...] [--cli ...] [--model ...] [--effort ...] [--agent-mode ...] [--permission read-only|default|workspace-write|full-access] [--soul-file -|<path> | --soul \"...\"] [--template <id>] [--clone-from <id>] [--global] [--role member|sub_lead|assistant] [--reports-to @<id>] [--mandate \"...\"] [--access <mount>=rw|ro]... [--skill <name>]... [--task-file -|<path> | --task \"...\"] [--json]",
	)
	if err != nil || help {
		return err
	}
	if visited["template"] && visited["clone-from"] {
		return fmt.Errorf("cannot specify both --template and --clone-from")
	}
	if visited["soul-file"] && visited["task-file"] &&
		strings.TrimSpace(*bp.soulFile) == "-" && strings.TrimSpace(*taskFile) == "-" {
		return fmt.Errorf("cannot read both --soul-file - and --task-file - from stdin")
	}

	payload := map[string]any{
		"action": "spawn",
		"id":     id,
	}
	if visited["global"] {
		payload["global"] = *globalFlag
	}
	if visited["template"] {
		payload["template"] = strings.TrimSpace(*templateID)
	}
	if visited["clone-from"] {
		payload["clone_from"] = trimCoworkerMention(*cloneFrom)
	}
	if _, err := c.applyBlueprintEditPayload(payload, visited, bp); err != nil {
		return err
	}
	if skills, err := parseSkillFlags(skillItems); err != nil {
		return err
	} else if len(skills) > 0 {
		payload["skills"] = skills
	}
	raw, wroteJSON, err := c.postMemberPlacementWithTask(payload, visited, pl, *task, *taskFile, *jsonFlag)
	if err != nil || wroteJSON {
		return err
	}

	var resp struct {
		OK        bool  `json:"ok"`
		MessageID int64 `json:"message_id"`
		Member    *struct {
			CoworkerID string `json:"coworker_id"`
			RoleTag    string `json:"role_tag"`
			Ephemeral  bool   `json:"ephemeral"`
		} `json:"member"`
	}
	_ = json.Unmarshal(raw, &resp)
	scopeLabel := "room-ephemeral"
	if *globalFlag {
		scopeLabel = "global"
	}
	roleLabel := "member"
	if resp.Member != nil && strings.TrimSpace(resp.Member.RoleTag) != "" {
		roleLabel = strings.TrimSpace(resp.Member.RoleTag)
	} else if visited["role"] {
		roleLabel = strings.ToLower(strings.TrimSpace(*pl.role))
	}
	if resp.MessageID > 0 {
		fmt.Fprintf(c.stdout, "Spawned member @%s (%s, role=%s) and dispatched initial task (msg #%d).\n",
			id, scopeLabel, roleLabel, resp.MessageID)
		return nil
	}
	fmt.Fprintf(c.stdout, "Spawned member @%s (%s, role=%s).\n", id, scopeLabel, roleLabel)
	return nil
}

func (c *coworkerClient) cmdMemberInvite(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker member invite", c.asJSON)
	scope := fs.String("scope", "", "Scope root path for repo-local coworker (optional)")
	pl := bindMemberPlacementFlags(fs)
	task := fs.String("task", "", "Initial task prompt to dispatch asynchronously")
	taskFile := fs.String("task-file", "", "Read initial task prompt from file ('-' for stdin)")

	id, visited, help, err := parseSingleTargetArg(
		fs,
		args,
		"hydra coworker member invite <id> [--scope <path>] [--role member|sub_lead|assistant] [--reports-to @<id>] [--mandate \"...\"] [--access <mount>=rw|ro]... [--task-file -|<path> | --task \"...\"] [--json]",
	)
	if err != nil || help {
		return err
	}

	payload := map[string]any{
		"action": "invite",
		"id":     id,
	}
	if visited["scope"] {
		payload["scope_root"] = strings.TrimSpace(*scope)
	}
	raw, wroteJSON, err := c.postMemberPlacementWithTask(payload, visited, pl, *task, *taskFile, *jsonFlag)
	if err != nil || wroteJSON {
		return err
	}

	var resp struct {
		OK        bool  `json:"ok"`
		MessageID int64 `json:"message_id"`
	}
	_ = json.Unmarshal(raw, &resp)
	if resp.MessageID > 0 {
		fmt.Fprintf(c.stdout, "Invited member @%s and dispatched initial task (msg #%d).\n", id, resp.MessageID)
		return nil
	}
	fmt.Fprintf(c.stdout, "Invited member @%s.\n", id)
	return nil
}

func (c *coworkerClient) cmdMemberUpdate(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker member update", c.asJSON)
	pl := bindMemberPlacementFlags(fs)
	id, visited, help, err := parseSingleTargetArg(
		fs,
		args,
		"hydra coworker member update <id> [--role member|sub_lead|assistant] [--reports-to @<id>] [--mandate \"...\"] [--access <mount>=rw|ro]... [--json]",
	)
	if err != nil || help {
		return err
	}

	payload := map[string]any{
		"action": "update",
		"id":     id,
	}
	changed, err := applyMemberPlacementPayload(payload, visited, pl)
	if err != nil {
		return err
	}
	if !changed {
		return fmt.Errorf("member update requires at least one field flag (--role, --reports-to, --mandate, or --access)")
	}

	raw, err := c.doPost("/v1/coworker/members", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintf(c.stdout, "Updated member @%s.\n", id)
	return nil
}

func (c *coworkerClient) cmdMemberRemove(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker member remove", c.asJSON)
	destroy := fs.Bool("destroy", false, "Also delete room-ephemeral or Lead-created coworker blueprint")
	id, _, help, err := parseSingleTargetArg(fs, args, "hydra coworker member remove <id> [--destroy] [--json]")
	if err != nil || help {
		return err
	}

	raw, err := c.doPost("/v1/coworker/members", map[string]any{
		"action":  "remove",
		"id":      id,
		"destroy": *destroy,
	})
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	if *destroy {
		fmt.Fprintf(c.stdout, "Removed and destroyed member @%s.\n", id)
		return nil
	}
	fmt.Fprintf(c.stdout, "Removed member @%s from workroom.\n", id)
	return nil
}

func (c *coworkerClient) cmdMemberAbort(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker member abort", c.asJSON)
	id, _, help, err := parseSingleTargetArg(fs, args, "hydra coworker member abort <id> [--json]")
	if err != nil || help {
		return err
	}

	raw, err := c.doPost("/v1/coworker/members", map[string]any{
		"action": "abort",
		"id":     id,
	})
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintf(c.stdout, "Aborted active turn for @%s.\n", id)
	return nil
}

func (c *coworkerClient) cmdMemberRefresh(args []string) error {
	fs, jsonFlag := newStaffingFlagSet("coworker member refresh", c.asJSON)
	mode := fs.String("mode", "graceful", "Refresh mode: graceful|hard")
	note := fs.String("note", "", "Optional refresh handoff note")
	id, _, help, err := parseSingleTargetArg(fs, args, "hydra coworker member refresh <id> [--mode graceful|hard] [--note \"...\"] [--json]")
	if err != nil || help {
		return err
	}

	normMode := strings.ToLower(strings.TrimSpace(*mode))
	if normMode != "graceful" && normMode != "hard" {
		return fmt.Errorf("invalid --mode %q (expected graceful or hard)", *mode)
	}
	payload := map[string]any{
		"action": "refresh",
		"id":     id,
		"mode":   normMode,
	}
	if n := strings.TrimSpace(*note); n != "" {
		payload["note"] = n
	}

	raw, err := c.doPost("/v1/coworker/members", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK     bool   `json:"ok"`
		Status string `json:"status"`
	}
	_ = json.Unmarshal(raw, &resp)
	if st := strings.TrimSpace(resp.Status); st != "" {
		fmt.Fprintf(c.stdout, "Scheduled %s refresh for @%s (status: %s).\n", normMode, id, st)
		return nil
	}
	fmt.Fprintf(c.stdout, "Scheduled %s refresh for @%s.\n", normMode, id)
	return nil
}
