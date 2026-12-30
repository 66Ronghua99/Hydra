package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/url"
)

func runBotCmd(c *cliClient, sub string, args []string) error {
	switch sub {
	case "list":
		fs := flag.NewFlagSet("bot list", flag.ExitOnError)
		proj := fs.String("project", "", "Project path")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args)
		q := ""
		if *proj != "" {
			q = "?project=" + url.QueryEscape(*proj)
		}
		raw, err := c.doJSON(http.MethodGet, "/v1/bots"+q, nil)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var resp struct {
			Bots []struct {
				ID          string   `json:"id"`
				Kind        string   `json:"kind"`
				ProjectName string   `json:"project_name"`
				TrustStatus string   `json:"trust_status"`
				Enabled     bool     `json:"enabled"`
				Accepts     []string `json:"accepts"`
				Emits       []string `json:"emits"`
				Runtime     struct {
					CLI    string `json:"cli"`
					Model  string `json:"model"`
					Effort string `json:"effort"`
				} `json:"runtime"`
			} `json:"bots"`
		}
		_ = json.Unmarshal(raw, &resp)
		if len(resp.Bots) == 0 {
			fmt.Println("No bots registered. Run `hydra bot init --pack solo` or `hydra bot init --pack dev-pr-flow` to initialize.")
			return nil
		}
		for _, b := range resp.Bots {
			execDesc := fmt.Sprintf("cli=%s(%s/%s)", b.Runtime.CLI, b.Runtime.Model, b.Runtime.Effort)
			if b.Kind == "script" || b.Kind == "human" {
				execDesc = "kind=" + b.Kind
			}
			fmt.Printf("%-16s [%s] trust=%-9s enabled=%-5v %s accepts=%v emits=%v\n",
				b.ID, b.ProjectName, b.TrustStatus, b.Enabled, execDesc, b.Accepts, b.Emits)
		}
		return nil

	case "schema":
		fs := flag.NewFlagSet("bot schema", flag.ExitOnError)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args)
		raw, err := c.doJSON(http.MethodGet, "/v1/bots/schema", nil)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var schema struct {
			Version  string `json:"version"`
			BotKinds []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
			} `json:"bot_kinds"`
			WorkspaceModes []struct {
				Name         string `json:"name"`
				Description  string `json:"description"`
				RequiresGit  bool   `json:"requires_git"`
				ImplicitLock string `json:"implicit_lock"`
			} `json:"workspace_modes"`
			CLIPermissions []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
			} `json:"cli_permissions"`
			LockPlaceholders []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
			} `json:"lock_placeholders"`
			DependsModes []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
			} `json:"depends_modes"`
			StarterPacks []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
				RequiresGit bool   `json:"requires_git"`
			} `json:"starter_packs"`
		}
		_ = json.Unmarshal(raw, &schema)
		fmt.Printf("Bot Schema (version %s)\n\n", schema.Version)
		if len(schema.BotKinds) > 0 {
			fmt.Println("Bot Kinds:")
			for _, item := range schema.BotKinds {
				fmt.Printf("  %-18s %s\n", item.Name, item.Description)
			}
			fmt.Println()
		}
		fmt.Println("Workspace Modes:")
		for _, item := range schema.WorkspaceModes {
			extra := ""
			if item.RequiresGit {
				extra += " [git]"
			}
			if item.ImplicitLock != "" {
				extra += " [lock=" + item.ImplicitLock + "]"
			}
			fmt.Printf("  %-18s %s%s\n", item.Name, item.Description, extra)
		}
		fmt.Println("\nCLI Permissions:")
		for _, item := range schema.CLIPermissions {
			fmt.Printf("  %-18s %s\n", item.Name, item.Description)
		}
		fmt.Println("\nLock Placeholders:")
		for _, item := range schema.LockPlaceholders {
			fmt.Printf("  %-24s %s\n", item.Name, item.Description)
		}
		fmt.Println("\nDepends Modes:")
		for _, item := range schema.DependsModes {
			fmt.Printf("  %-18s %s\n", item.Name, item.Description)
		}
		fmt.Println("\nStarter Packs:")
		for _, item := range schema.StarterPacks {
			extra := ""
			if item.RequiresGit {
				extra = " [git]"
			}
			fmt.Printf("  %-22s %s%s\n", item.Name, item.Description, extra)
		}
		return nil

	case "init":
		fs := flag.NewFlagSet("bot init", flag.ExitOnError)
		pack := fs.String("pack", "solo", "Starter pack name")
		proj := fs.String("project", "", "Project path (empty for Global)")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args)
		raw, err := c.doJSON(http.MethodPost, "/v1/bots/init", map[string]any{
			"scope_root": *proj,
			"pack":       *pack,
			"auto_trust": false,
		})
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
		} else {
			fmt.Printf("Initialized draft starter pack %q. Activate trust in Web Tasks tab or via `agent-server bot-trust`.\n", *pack)
		}
		return nil

	case "validate":
		fs := flag.NewFlagSet("bot validate", flag.ExitOnError)
		proj := fs.String("project", "", "Project path")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args)
		raw, err := c.doJSON(http.MethodPost, "/v1/bots/validate", map[string]any{"project_root": *proj})
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var rep struct {
			Valid    bool     `json:"valid"`
			Errors   []string `json:"errors"`
			Warnings []string `json:"warnings"`
			Groups   []struct {
				ID         string   `json:"id"`
				EntryTypes []string `json:"entry_types"`
				BotIDs     []string `json:"bot_ids"`
			} `json:"groups"`
		}
		_ = json.Unmarshal(raw, &rep)
		fmt.Printf("valid=%v groups=%d errors=%d warnings=%d\n", rep.Valid, len(rep.Groups), len(rep.Errors), len(rep.Warnings))
		for _, g := range rep.Groups {
			fmt.Printf("  group %-20s entries=%v bots=%v\n", g.ID, g.EntryTypes, g.BotIDs)
		}
		for _, w := range rep.Warnings {
			fmt.Printf("  WARN: %s\n", w)
		}
		for _, e := range rep.Errors {
			fmt.Printf("  ERR:  %s\n", e)
		}
		if !rep.Valid {
			return fmt.Errorf("validation failed")
		}
		return nil

	case "trust":
		return fmt.Errorf("bot trust requires Owner authorization: approve in Web Tasks tab (Ed25519) or run `agent-server bot-trust --bot <id> [--project <path>]` directly on this host")

	case "memory":
		if len(args) < 1 {
			return fmt.Errorf("usage: hydra bot memory <bot-id> [--project <path>]")
		}
		botID := args[0]
		fs := flag.NewFlagSet("bot memory", flag.ExitOnError)
		proj := fs.String("project", "", "Project path")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		_ = fs.Parse(args[1:])
		q := fmt.Sprintf("?bot_id=%s&project=%s", url.QueryEscape(botID), url.QueryEscape(*proj))
		raw, err := c.doJSON(http.MethodGet, "/v1/bots/memory"+q, nil)
		if err != nil {
			return err
		}
		if *jsonFlag {
			printRawJSON(raw)
			return nil
		}
		var resp struct {
			Content string `json:"content"`
		}
		_ = json.Unmarshal(raw, &resp)
		fmt.Print(resp.Content)
		return nil

	default:
		return fmt.Errorf("unknown bot subcommand %q", sub)
	}
}
