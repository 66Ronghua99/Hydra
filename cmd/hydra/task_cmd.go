package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
)

func runTaskTypeCmd(c *cliClient, sub string, args []string) error {
	if sub != "list" {
		return fmt.Errorf("unknown task-type subcommand %q", sub)
	}
	fs := flag.NewFlagSet("task-type list", flag.ExitOnError)
	proj := fs.String("project", "", "Project path")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	_ = fs.Parse(args)
	q := ""
	if *proj != "" {
		q = "?project=" + url.QueryEscape(*proj)
	}
	raw, err := c.doJSON(http.MethodGet, "/v1/task-types"+q, nil)
	if err != nil {
		return err
	}
	if *jsonFlag {
		printRawJSON(raw)
		return nil
	}
	var resp struct {
		TaskTypes []struct {
			Name        string `json:"name"`
			Description string `json:"description"`
		} `json:"task_types"`
	}
	_ = json.Unmarshal(raw, &resp)
	for _, tt := range resp.TaskTypes {
		fmt.Printf("%-18s %s\n", tt.Name, tt.Description)
	}
	return nil
}

func runTaskCmd(c *cliClient, sub string, args []string) error {
	switch sub {
	case "create":
		fs := flag.NewFlagSet("task create", flag.ExitOnError)
		typ := fs.String("type", "", "Task type")
		title := fs.String("title", "", "Task title")
		proj := fs.String("project", "", "Project path")
		taskGroupID := fs.String("task-group", "", "Optional task group ID")
		botID := fs.String("bot", "", "Optional target bot ID")
		body := fs.String("body", "", "Markdown body")
		bodyFile := fs.String("body-file", "", "Read Markdown body from file")
		grantWS := fs.String("grant-workspace", "", "Narrow workspace mode")
		grantApproveComplete := fs.Bool("grant-approval-complete", false, "Require Owner approval on completion")
		model := fs.String("model", "", "Optional runtime model override")
		effort := fs.String("effort", "", "Optional runtime effort override")
		dependsMode := fs.String("depends-mode", "", "Dependency evaluation mode: task | chain")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		var fields kvList
		var deps kvList
		var chainDeps kvList
		fs.Var(&fields, "field", "Typed field k=v (repeatable)")
		fs.Var(&deps, "depends-on", "Dependency task ID (repeatable)")
		fs.Var(&chainDeps, "depends-on-chain", "Chain-aware dependency task ID; holds task until full upstream causal subtree completes (repeatable)")
		_ = fs.Parse(args)

		if len(deps) > 0 && len(chainDeps) > 0 {
			return fmt.Errorf("--depends-on and --depends-on-chain cannot be combined; use --depends-on-chain only or --depends-on with --depends-mode=chain")
		}
		effDeps := []string(deps)
		effDependsMode := strings.TrimSpace(*dependsMode)
		if len(chainDeps) > 0 {
			if effDependsMode != "" && !strings.EqualFold(effDependsMode, "chain") {
				return fmt.Errorf("--depends-on-chain cannot be combined with --depends-mode=%s", effDependsMode)
			}
			effDeps = []string(chainDeps)
			effDependsMode = "chain"
		}

		bodyMD := *body
		if *bodyFile != "" {
			b, err := os.ReadFile(*bodyFile)
			if err != nil {
				return err
			}
			bodyMD = string(b)
		}
		payload := map[string]any{
			"type":          *typ,
			"title":         *title,
			"project_root":  *proj,
			"target_bot_id": *botID,
			"fields":        parseKVFields(fields),
			"body_md":       bodyMD,
			"depends_on":    effDeps,
		}
		if strings.TrimSpace(*taskGroupID) != "" {
			payload["task_group_id"] = strings.TrimSpace(*taskGroupID)
		}
		if effDependsMode != "" {
			payload["depends_mode"] = effDependsMode
		}
		if *grantWS != "" || *grantApproveComplete {
			grant := map[string]any{}
			if *grantWS != "" {
				grant["workspace_mode"] = *grantWS
			}
			if *grantApproveComplete {
				grant["approval_on_complete"] = true
			}
			payload["permission_grant"] = grant
		}
		if *model != "" || *effort != "" {
			payload["runtime_override"] = map[string]any{"model": *model, "effort": *effort}
		}
		raw, err := c.doJSON(http.MethodPost, "/v1/tasks", payload)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
		} else {
			var t struct {
				ID     string `json:"id"`
				Status string `json:"status"`
				Type   string `json:"type"`
			}
			_ = json.Unmarshal(raw, &t)
			fmt.Printf("Created task %s (type=%s status=%s)\n", t.ID, t.Type, t.Status)
		}
		return nil

	case "list":
		fs := flag.NewFlagSet("task list", flag.ExitOnError)
		proj := fs.String("project", "", "Project path")
		scope := fs.String("scope", "all", "Scope: all|global|project")
		taskGroupID := fs.String("task-group", "", "Task group ID filter")
		status := fs.String("status", "", "Status filter")
		rootID := fs.String("root", "", "Root ID filter")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args)
		q := url.Values{}
		if *proj != "" {
			q.Set("project", *proj)
		}
		if *scope != "" {
			q.Set("scope", *scope)
		}
		if strings.TrimSpace(*taskGroupID) != "" {
			q.Set("task_group_id", strings.TrimSpace(*taskGroupID))
		}
		if *status != "" {
			q.Set("status", *status)
		}
		if *rootID != "" {
			q.Set("root_id", *rootID)
		}
		raw, err := c.doJSON(http.MethodGet, "/v1/tasks?"+q.Encode(), nil)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var resp struct {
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
		for _, t := range resp.Tasks {
			extra := ""
			if t.WaitingReason != "" {
				extra = " (" + t.WaitingReason + ")"
			}
			fmt.Printf("%-12s %-14s %-12s %-14s %s%s\n", t.ID, t.Status, t.Type, t.AssignedBotID, t.Title, extra)
		}
		return nil

	case "status":
		if len(args) < 1 {
			return fmt.Errorf("usage: hydra task status <task-id>")
		}
		raw, err := c.doJSON(http.MethodGet, "/v1/tasks/"+url.PathEscape(args[0]), nil)
		if err != nil {
			return err
		}
		printRawJSON(raw)
		return nil

	case "trace":
		if len(args) < 1 {
			return fmt.Errorf("usage: hydra task trace <task-id>")
		}
		raw, err := c.doJSON(http.MethodGet, "/v1/tasks/"+url.PathEscape(args[0])+"/trace", nil)
		if err != nil {
			return err
		}
		if c.asJSON {
			printRawJSON(raw)
			return nil
		}
		var resp struct {
			Events []struct {
				Seq     int    `json:"seq"`
				Kind    string `json:"kind"`
				Summary string `json:"summary"`
			} `json:"events"`
		}
		_ = json.Unmarshal(raw, &resp)
		for _, ev := range resp.Events {
			fmt.Printf("#%-3d [%-9s] %s\n", ev.Seq, ev.Kind, ev.Summary)
		}
		return nil

	case "cancel", "retry", "resume", "archive":
		return fmt.Errorf(
			"task %s is a privileged Owner mutation and is intentionally disabled on the unauthenticated local socket.\n"+
				"Please use the Ed25519-signed controls in the Hydra Web Tasks tab instead",
			sub,
		)

	case "metrics":
		fs := flag.NewFlagSet("task metrics", flag.ExitOnError)
		proj := fs.String("project", "", "Project path")
		_ = fs.Parse(args)
		q := ""
		if *proj != "" {
			q = "?project=" + url.QueryEscape(*proj)
		}
		raw, err := c.doJSON(http.MethodGet, "/v1/tasks/metrics"+q, nil)
		if err != nil {
			return err
		}
		printRawJSON(raw)
		return nil

	case "progress":
		fs := flag.NewFlagSet("task progress", flag.ExitOnError)
		msg := fs.String("message", "", "Progress message")
		_ = fs.Parse(args)
		raw, err := c.doJSON(http.MethodPost, "/v1/run/progress", map[string]any{"message": *msg})
		if err != nil {
			return err
		}
		if c.asJSON {
			printRawJSON(raw)
		}
		return nil

	case "emit":
		fs := flag.NewFlagSet("task emit", flag.ExitOnError)
		typ := fs.String("type", "", "Downstream task type")
		title := fs.String("title", "", "Title")
		body := fs.String("body", "", "Body markdown")
		bodyFile := fs.String("body-file", "", "Read body markdown from file")
		var fields kvList
		fs.Var(&fields, "field", "Typed field k=v (repeatable)")
		_ = fs.Parse(args)
		bodyMD := *body
		if *bodyFile != "" {
			b, err := os.ReadFile(*bodyFile)
			if err != nil {
				return err
			}
			bodyMD = string(b)
		}
		raw, err := c.doJSON(http.MethodPost, "/v1/run/emit", map[string]any{
			"type":    *typ,
			"title":   *title,
			"fields":  parseKVFields(fields),
			"body_md": bodyMD,
		})
		if err != nil {
			return err
		}
		printRawJSON(raw)
		return nil

	case "ask":
		fs := flag.NewFlagSet("task ask", flag.ExitOnError)
		prompt := fs.String("prompt", "", "Question or decision summary")
		var opts kvList
		fs.Var(&opts, "option", "Selectable option label (repeatable)")
		_ = fs.Parse(args)
		raw, err := c.doJSON(http.MethodPost, "/v1/run/ask", map[string]any{
			"prompt":  *prompt,
			"options": []string(opts),
		})
		if err != nil {
			return err
		}
		printRawJSON(raw)
		return nil

	case "complete":
		fs := flag.NewFlagSet("task complete", flag.ExitOnError)
		summary := fs.String("summary", "", "Completion summary")
		var delivs kvList
		fs.Var(&delivs, "deliverable", "Deliverable k=v (repeatable)")
		_ = fs.Parse(args)
		raw, err := c.doJSON(http.MethodPost, "/v1/run/complete", map[string]any{
			"summary":      *summary,
			"deliverables": parseKVStrings(delivs),
		})
		if err != nil {
			return err
		}
		printRawJSON(raw)
		return nil

	default:
		return fmt.Errorf("unknown task subcommand %q", sub)
	}
}

func runWorktreeCmd(c *cliClient, sub string, args []string) error {
	switch sub {
	case "list":
		fs := flag.NewFlagSet("worktree list", flag.ExitOnError)
		proj := fs.String("project", "", "Project path")
		_ = fs.Parse(args)
		q := ""
		if *proj != "" {
			q = "?project=" + url.QueryEscape(*proj)
		}
		raw, err := c.doJSON(http.MethodGet, "/v1/worktrees"+q, nil)
		if err != nil {
			return err
		}
		printRawJSON(raw)
		return nil
	case "cleanup":
		return fmt.Errorf(
			"worktree cleanup is a privileged Owner mutation and is intentionally disabled on the unauthenticated local socket.\n" +
				"Please clean up managed worktrees via the Ed25519-signed Worktrees tab in the Hydra Web Tasks UI",
		)
	default:
		return fmt.Errorf("unknown worktree subcommand %q", sub)
	}
}
