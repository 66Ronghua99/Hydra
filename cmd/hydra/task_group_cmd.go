package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/url"
)

func runTaskGroupCmd(c *cliClient, sub string, args []string) error {
	switch sub {
	case "create":
		fs := flag.NewFlagSet("task-group create", flag.ExitOnError)
		title := fs.String("title", "", "Task group title")
		proj := fs.String("project", "", "Project path (empty for Global)")
		desc := fs.String("description", "", "Optional description")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		var ctxItems kvList
		var limitItems kvList
		fs.Var(&ctxItems, "context", "Shared context k=v (repeatable)")
		fs.Var(&limitItems, "limit", "Per-bot concurrency limit bot=n (repeatable)")
		_ = fs.Parse(args)

		limits, err := parseKVLimits(limitItems)
		if err != nil {
			return err
		}
		payload := map[string]any{
			"title":        *title,
			"project_root": *proj,
			"description":  *desc,
			"draft":        true,
		}
		if len(ctxItems) > 0 {
			payload["context"] = parseKVFields(ctxItems)
		}
		if len(limits) > 0 {
			payload["bot_limits"] = limits
		}
		raw, err := c.doJSON(http.MethodPost, "/v1/task-groups", payload)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var tg struct {
			ID     string `json:"id"`
			Status string `json:"status"`
			Title  string `json:"title"`
		}
		_ = json.Unmarshal(raw, &tg)
		fmt.Printf("Created task group %s (status=%s): %s\n", tg.ID, tg.Status, tg.Title)
		return nil

	case "submit":
		fs := flag.NewFlagSet("task-group submit", flag.ExitOnError)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args)
		if fs.NArg() < 1 {
			return fmt.Errorf("usage: hydra task-group submit <tg-id>")
		}
		groupID := fs.Arg(0)
		if fs.NArg() > 1 {
			_ = fs.Parse(fs.Args()[1:])
		}
		raw, err := c.doJSON(http.MethodPost, "/v1/task-groups/"+url.PathEscape(groupID)+"/submit", nil)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var tg struct {
			ID     string `json:"id"`
			Status string `json:"status"`
			Counts struct {
				Total int `json:"total"`
			} `json:"counts"`
		}
		_ = json.Unmarshal(raw, &tg)
		fmt.Printf("Submitted task group %s (status=%s tasks=%d)\n", tg.ID, tg.Status, tg.Counts.Total)
		if tg.Status == "pending_approval" {
			fmt.Println("Approve in the Hydra Web Tasks tab (Ed25519 sign-off) to start execution.")
		}
		return nil

	case "list":
		fs := flag.NewFlagSet("task-group list", flag.ExitOnError)
		proj := fs.String("project", "", "Project path")
		scope := fs.String("scope", "all", "Scope: all|global|project")
		status := fs.String("status", "", "Status filter")
		includeArchived := fs.Bool("include-archived", false, "Include archived task groups")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args)
		q := url.Values{}
		if *proj != "" {
			q.Set("project", *proj)
		}
		if *scope != "" {
			q.Set("scope", *scope)
		}
		if *status != "" {
			q.Set("status", *status)
		}
		if *includeArchived {
			q.Set("include_archived", "true")
		}
		raw, err := c.doJSON(http.MethodGet, "/v1/task-groups?"+q.Encode(), nil)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var resp struct {
			Groups []struct {
				ID            string `json:"id"`
				ProjectName   string `json:"project_name"`
				Status        string `json:"status"`
				DerivedStatus string `json:"derived_status"`
				Title         string `json:"title"`
				Counts        struct {
					Total     int `json:"total"`
					Completed int `json:"completed"`
					Running   int `json:"running"`
				} `json:"counts"`
			} `json:"groups"`
		}
		_ = json.Unmarshal(raw, &resp)
		for _, g := range resp.Groups {
			fmt.Printf("%-12s %-16s %-10s [%s] %d/%d (run=%d) %s\n",
				g.ID, g.Status, g.DerivedStatus, g.ProjectName, g.Counts.Completed, g.Counts.Total, g.Counts.Running, g.Title)
		}
		return nil

	case "status":
		fs := flag.NewFlagSet("task-group status", flag.ExitOnError)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args)
		if fs.NArg() < 1 {
			return fmt.Errorf("usage: hydra task-group status <tg-id>")
		}
		groupID := fs.Arg(0)
		if fs.NArg() > 1 {
			_ = fs.Parse(fs.Args()[1:])
		}
		raw, err := c.doJSON(http.MethodGet, "/v1/task-groups/"+url.PathEscape(groupID), nil)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var resp struct {
			Group struct {
				ID            string `json:"id"`
				Title         string `json:"title"`
				Status        string `json:"status"`
				DerivedStatus string `json:"derived_status"`
				ProjectName   string `json:"project_name"`
				Counts        struct {
					Total     int `json:"total"`
					Staged    int `json:"staged"`
					Ready     int `json:"ready"`
					Running   int `json:"running"`
					NeedsYou  int `json:"needs_you"`
					Completed int `json:"completed"`
					Failed    int `json:"failed"`
					Cancelled int `json:"cancelled"`
				} `json:"counts"`
			} `json:"group"`
			Tasks []struct {
				ID            string `json:"id"`
				Type          string `json:"type"`
				Status        string `json:"status"`
				WaitingReason string `json:"waiting_reason"`
				AssignedBotID string `json:"assigned_bot_id"`
				Title         string `json:"title"`
			} `json:"tasks"`
		}
		_ = json.Unmarshal(raw, &resp)
		g := resp.Group
		fmt.Printf("%s [%s] status=%s derived=%s total=%d (staged=%d ready=%d running=%d needs_you=%d done=%d failed=%d cancelled=%d)\n  %s\n",
			g.ID, g.ProjectName, g.Status, g.DerivedStatus,
			g.Counts.Total, g.Counts.Staged, g.Counts.Ready, g.Counts.Running, g.Counts.NeedsYou, g.Counts.Completed, g.Counts.Failed, g.Counts.Cancelled,
			g.Title)
		for _, t := range resp.Tasks {
			extra := ""
			if t.WaitingReason != "" {
				extra = " (" + t.WaitingReason + ")"
			}
			fmt.Printf("  %-12s %-16s %-12s %-14s %s%s\n", t.ID, t.Status, t.Type, t.AssignedBotID, t.Title, extra)
		}
		return nil

	case "approve", "update", "cancel", "archive":
		return fmt.Errorf(
			"task-group %s is a privileged Owner mutation and is intentionally disabled on the unauthenticated local socket.\n"+
				"Please use the Ed25519-signed controls in the Hydra Web Tasks tab instead",
			sub,
		)

	default:
		return fmt.Errorf("unknown task-group subcommand %q", sub)
	}
}
