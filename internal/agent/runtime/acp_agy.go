package runtime

import (
	"context"
	"os"
	"regexp"
	goruntime "runtime"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type agyModelEffortMeta struct {
	SupportedEfforts []string
	DefaultEffort    string
}

var (
	agyEffortOrder = map[string]int{
		"minimal": 1,
		"low":     2,
		"medium":  3,
		"high":    4,
		"xhigh":   5,
		"max":     6,
	}
	agyEffortSuffixes = []string{
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	}
	agyEffortLabelRe      = regexp.MustCompile(`(?i)\s*\((?:minimal|low|medium|high|xhigh|max|extra)\)\s*$`)
	agyModelsMultiSpaceRe = regexp.MustCompile(`\s{2,}`)
)

// splitAgyCompositeModel splits an agy composite model ID such as
// "gemini-4-neon-high" / "Gemini Neon (High)" into ("gemini-4-neon", "Gemini Neon", "high", true).
// Non-effort suffixes/parentheticals such as "gemini-pro-orchestrator-neon" /
// "Orchestrator (Neon)" are returned untouched with stripped=false.
func splitAgyCompositeModel(id, name string) (baseID, baseName, effort string, stripped bool) {
	id = strings.TrimSpace(id)
	name = strings.TrimSpace(name)
	if id == "" {
		return "", name, "", false
	}
	lowerID := strings.ToLower(id)
	for _, eff := range agyEffortSuffixes {
		suffix := "-" + eff
		if strings.HasSuffix(lowerID, suffix) && len(id) > len(suffix) {
			baseID = id[:len(id)-len(suffix)]
			effort = eff
			stripped = true
			if name != "" {
				baseName = strings.TrimSpace(agyEffortLabelRe.ReplaceAllString(name, ""))
			}
			if baseName == "" {
				baseName = baseID
			}
			return baseID, baseName, effort, stripped
		}
	}
	return id, name, "", false
}

func sortAgyEfforts(efforts []string) []string {
	if len(efforts) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(efforts))
	out := make([]string, 0, len(efforts))
	for _, raw := range efforts {
		e := strings.ToLower(strings.TrimSpace(raw))
		if e == "" {
			continue
		}
		if _, dup := seen[e]; dup {
			continue
		}
		seen[e] = struct{}{}
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		ri, oki := agyEffortOrder[out[i]]
		rj, okj := agyEffortOrder[out[j]]
		if oki && okj {
			return ri < rj
		}
		if oki != okj {
			return oki
		}
		return out[i] < out[j]
	})
	return out
}

// normalizeAgyModelOptions collapses agy composite model-effort entries into
// canonical pure models with per-model SupportedEfforts and DefaultEffort while
// preserving first-appearance order.
func normalizeAgyModelOptions(raw []protocol.ModelOption) ([]protocol.ModelOption, map[string]agyModelEffortMeta) {
	type group struct {
		id            string
		name          string
		efforts       []string
		defaultEffort string
	}
	groups := make([]*group, 0, len(raw))
	byID := make(map[string]*group, len(raw))

	for _, m := range raw {
		baseID, baseName, eff, stripped := splitAgyCompositeModel(m.ID, m.Name)
		if baseID == "" {
			continue
		}
		if baseName == "" {
			baseName = baseID
		}
		g, exists := byID[baseID]
		if !exists {
			g = &group{
				id:   baseID,
				name: baseName,
			}
			byID[baseID] = g
			groups = append(groups, g)
		} else if (g.name == "" || g.name == g.id) && baseName != "" && baseName != baseID {
			g.name = baseName
		}

		if stripped && eff != "" {
			g.efforts = append(g.efforts, eff)
			if g.defaultEffort == "" {
				g.defaultEffort = eff
			}
		}
		for _, se := range m.SupportedEfforts {
			if s := strings.ToLower(strings.TrimSpace(se)); s != "" {
				g.efforts = append(g.efforts, s)
			}
		}
		if g.defaultEffort == "" && strings.TrimSpace(m.DefaultEffort) != "" {
			g.defaultEffort = strings.ToLower(strings.TrimSpace(m.DefaultEffort))
		}
	}

	models := make([]protocol.ModelOption, 0, len(groups))
	metaMap := make(map[string]agyModelEffortMeta, len(groups))
	for _, g := range groups {
		sortedEfforts := sortAgyEfforts(g.efforts)
		defEffort := g.defaultEffort
		if defEffort != "" && len(sortedEfforts) > 0 && !hasString(sortedEfforts, defEffort) {
			defEffort = sortedEfforts[0]
		}
		if len(sortedEfforts) == 0 {
			sortedEfforts = nil
			defEffort = ""
		}
		models = append(models, protocol.ModelOption{
			ID:               g.id,
			Name:             g.name,
			SupportedEfforts: sortedEfforts,
			DefaultEffort:    defEffort,
		})
		metaMap[g.id] = agyModelEffortMeta{
			SupportedEfforts: append([]string(nil), sortedEfforts...),
			DefaultEffort:    defEffort,
		}
	}
	return models, metaMap
}

func parseAgyModelsCLIOutput(raw string) (*protocol.CLICatalog, map[string]agyModelEffortMeta) {
	var rawModels []protocol.ModelOption
	seenRaw := make(map[string]bool)
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "Fetching") {
			continue
		}
		var parts []string
		if strings.Contains(line, "\t") {
			parts = strings.SplitN(line, "\t", 2)
		} else {
			parts = agyModelsMultiSpaceRe.Split(line, 2)
		}
		if len(parts) < 2 {
			continue
		}
		id := strings.TrimSpace(parts[0])
		name := strings.TrimSpace(parts[1])
		if id == "" || seenRaw[id] {
			continue
		}
		seenRaw[id] = true
		rawModels = append(rawModels, protocol.ModelOption{ID: id, Name: name})
	}

	models, effortMeta := normalizeAgyModelOptions(rawModels)
	cat := &protocol.CLICatalog{
		AgentType:          "agy",
		NativeSupported:    true,
		Models:             models,
		PromptCapabilities: &protocol.PromptCapabilities{Image: true, EmbeddedContext: true},
	}
	if len(models) > 0 {
		cat.DefaultModel = models[0].ID
		cat.DefaultEffort = models[0].DefaultEffort
		if len(models[0].SupportedEfforts) > 0 {
			cat.Efforts = append([]string(nil), models[0].SupportedEfforts...)
		}
	}
	return cat, effortMeta
}

func cloneAgyModelEffortsMap(src map[string]agyModelEffortMeta) map[string]agyModelEffortMeta {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]agyModelEffortMeta, len(src))
	for k, v := range src {
		out[k] = agyModelEffortMeta{
			SupportedEfforts: append([]string(nil), v.SupportedEfforts...),
			DefaultEffort:    v.DefaultEffort,
		}
	}
	return out
}

func mergeAgyModelEfforts(cat *protocol.CLICatalog, efforts map[string]agyModelEffortMeta) *protocol.CLICatalog {
	cp := cloneCLICatalog(cat)
	if cp == nil || cp.AgentType != "agy" || len(efforts) == 0 {
		return cp
	}
	for i := range cp.Models {
		if meta, ok := efforts[cp.Models[i].ID]; ok {
			if len(meta.SupportedEfforts) > 0 {
				cp.Models[i].SupportedEfforts = append([]string(nil), meta.SupportedEfforts...)
			}
			if cp.Models[i].DefaultEffort == "" && meta.DefaultEffort != "" {
				cp.Models[i].DefaultEffort = meta.DefaultEffort
			}
		} else if cp.Models[i].ID == cp.DefaultModel && len(cp.Efforts) > 0 && len(cp.Models[i].SupportedEfforts) == 0 {
			cp.Models[i].SupportedEfforts = append([]string(nil), cp.Efforts...)
			if cp.Models[i].DefaultEffort == "" && cp.DefaultEffort != "" {
				cp.Models[i].DefaultEffort = cp.DefaultEffort
			}
		}
	}
	return cp
}

func (d *ACPDriver) ensureAgyModelEfforts(ctx context.Context, policy config.CLIPolicy) map[string]agyModelEffortMeta {
	if d.opts.AgentType != "agy" {
		return nil
	}
	now := time.Now()
	d.mu.Lock()
	if len(d.agyModelEfforts) > 0 && !d.agyModelEffortsFetchedAt.IsZero() && now.Sub(d.agyModelEffortsFetchedAt) < acpCatalogTTL {
		cp := cloneAgyModelEffortsMap(d.agyModelEfforts)
		d.mu.Unlock()
		return cp
	}
	stale := cloneAgyModelEffortsMap(d.agyModelEfforts)
	d.mu.Unlock()

	_, efforts, err := d.probeAgyModelsCLIWithMeta(ctx, policy)
	if err == nil && len(efforts) > 0 {
		d.mu.Lock()
		d.agyModelEfforts = cloneAgyModelEffortsMap(efforts)
		d.agyModelEffortsFetchedAt = time.Now()
		d.mu.Unlock()
		return efforts
	}
	return stale
}

func (d *ACPDriver) probeAgyModelsCLIWithMeta(ctx context.Context, policy config.CLIPolicy) (*protocol.CLICatalog, map[string]agyModelEffortMeta, error) {
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	bin := d.resolveBinary(policy)
	cmd, err := procutil.PrepareCommandContext(pCtx, bin, []string{"models"}, procutil.LaunchOptions{
		AgentType:        d.opts.AgentType,
		AllowCmdFallback: true,
	})
	if err != nil {
		return nil, nil, err
	}
	if env := d.spawnEnv(); len(env) > 0 || (goruntime.GOOS == "windows" && strings.EqualFold(d.opts.AgentType, "agy")) {
		cmd.Env = applyAgentGuardrailEnv(d.opts.AgentType, os.Environ(), env, goruntime.GOOS)
	}
	out, err := cmd.Output()
	if err != nil {
		return nil, nil, err
	}
	cat, efforts := parseAgyModelsCLIOutput(string(out))
	cat.AgentType = d.opts.AgentType
	return cat, efforts, nil
}

func (d *ACPDriver) probeAgyModelsCLI(ctx context.Context, policy config.CLIPolicy) (*protocol.CLICatalog, error) {
	cat, _, err := d.probeAgyModelsCLIWithMeta(ctx, policy)
	return cat, err
}
