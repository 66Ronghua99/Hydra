package coworker

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) fsPolicy() *fspolicy.Policy {
	if m.guard != nil {
		return m.guard.FSPolicy()
	}
	return nil
}

func (m *Manager) validateRuntimeSpec(cli, model, effort, agentMode string) error {
	cli = strings.TrimSpace(cli)
	if cli == "" {
		return fmt.Errorf("%w: runtime.cli is required", ErrInvalidInput)
	}
	if rpcErr := guard.ValidateEffort(effort); rpcErr != nil {
		return rpcErr
	}
	if m.guard != nil {
		if rpcErr := m.guard.ValidateCLIAndPath(cli, ""); rpcErr != nil {
			return rpcErr
		}
		if rpcErr := m.guard.ValidateModel(cli, model); rpcErr != nil {
			return rpcErr
		}
		if rpcErr := m.guard.ValidateAgentMode(cli, agentMode); rpcErr != nil {
			return rpcErr
		}
	}
	return nil
}

func (m *Manager) attachPendingMemoryCounts(list []protocol.CoworkerSummary) {
	if m.store == nil || len(list) == 0 {
		return
	}
	counts, err := m.store.CountPendingMemoryCandidatesByCoworker()
	if err != nil || len(counts) == 0 {
		return
	}
	for i := range list {
		if cnt := counts[[2]string{list[i].ScopeRoot, list[i].ID}]; cnt > 0 {
			list[i].PendingMemoryCandidates = cnt
		}
	}
}

func (m *Manager) attachPendingMemoryCount(summary *protocol.CoworkerSummary) {
	if m.store == nil || summary == nil {
		return
	}
	if cnt, err := m.store.CountPendingMemoryCandidatesForCoworker(summary.ScopeRoot, summary.ID); err == nil && cnt > 0 {
		summary.PendingMemoryCandidates = cnt
	}
}

func (m *Manager) emitRosterUpdated(scopeRoot string) {
	if m.onEvent == nil || m.roster == nil {
		return
	}
	var extra []string
	if sr := strings.TrimSpace(scopeRoot); sr != "" {
		extra = []string{sr}
	}
	list, knownScopes, err := m.listCoworkersAggregated(extra)
	if err != nil {
		return
	}
	m.attachPendingMemoryCounts(list)
	m.onEvent(protocol.EventCoworkerRosterUpdated, protocol.CoworkerRosterUpdatedEvent{
		MachineID:   m.machineID,
		ScopeRoot:   strings.TrimSpace(scopeRoot),
		Coworkers:   list,
		KnownScopes: knownScopes,
	})
}

// --- Coworker Roster & Draft RPC Service Methods ---

func (m *Manager) ListCoworkers(_ context.Context, req protocol.ListCoworkersRequest) (*protocol.ListCoworkersResponse, error) {
	var (
		coworkers   []protocol.CoworkerSummary
		knownScopes []protocol.CoworkerScopeSummary
		err         error
	)
	if sr := strings.TrimSpace(req.ScopeRoot); sr != "" {
		normExplicit, normErr := NormalizeScopeRoot(sr, m.fsPolicy())
		if normErr != nil {
			return nil, normErr
		}
		coworkers, err = m.roster.List([]string{normExplicit})
		if err != nil {
			return nil, err
		}
		knownScopes = m.buildKnownScopesWithExplicit(normExplicit, coworkers)
	} else {
		coworkers, knownScopes, err = m.listCoworkersAggregated(nil)
		if err != nil {
			return nil, err
		}
	}
	if coworkers == nil {
		coworkers = []protocol.CoworkerSummary{}
	}
	m.attachPendingMemoryCounts(coworkers)
	resp := &protocol.ListCoworkersResponse{
		MachineID:   m.machineID,
		Coworkers:   coworkers,
		KnownScopes: knownScopes,
		DraftJobs:   m.ListDraftJobs(),
	}
	if req.IncludeTemplates {
		resp.Templates = StarterTemplates()
	}
	return resp, nil
}

func (m *Manager) GetCoworker(_ context.Context, req protocol.GetCoworkerRequest) (*protocol.GetCoworkerResponse, error) {
	detail, err := m.roster.Get(req.ScopeRoot, req.ID)
	if err != nil {
		return nil, err
	}
	m.attachPendingMemoryCount(&detail.Summary)
	return &protocol.GetCoworkerResponse{Coworker: detail}, nil
}

func (m *Manager) CreateCoworker(_ context.Context, req protocol.CreateCoworkerRequest) (*protocol.CreateCoworkerResponse, error) {
	if err := m.validateRuntimeSpec(req.Runtime.CLI, req.Runtime.Model, req.Runtime.Effort, req.Runtime.AgentMode); err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.MemoryMD) != "" {
		if err := ValidateMemoryContent(req.MemoryMD); err != nil {
			return nil, err
		}
	}
	detail, err := m.roster.Create(req)
	if err != nil {
		return nil, err
	}
	m.rememberScopeRoot(detail.Summary.ScopeRoot)
	if req.AutoTrust && detail.Summary.ScopeRoot != "" {
		trustedSummary, trustErr := m.roster.Trust(detail.Summary.ScopeRoot, detail.Summary.ID, detail.Summary.ConfigHash, true)
		if trustErr != nil {
			return nil, trustErr
		}
		detail.Summary = trustedSummary
	}
	m.attachPendingMemoryCount(&detail.Summary)
	m.emitRosterUpdated(detail.Summary.ScopeRoot)
	return &protocol.CreateCoworkerResponse{
		OK:       true,
		Coworker: detail,
	}, nil
}

func (m *Manager) UpdateCoworker(_ context.Context, req protocol.UpdateCoworkerRequest) (*protocol.UpdateCoworkerResponse, error) {
	if req.Runtime != nil {
		cli := strings.TrimSpace(req.Runtime.CLI)
		if cli == "" {
			if existing, err := m.roster.Get(req.ScopeRoot, req.ID); err == nil {
				cli = strings.TrimSpace(existing.Summary.Runtime.CLI)
			}
		}
		if err := m.validateRuntimeSpec(cli, req.Runtime.Model, req.Runtime.Effort, req.Runtime.AgentMode); err != nil {
			return nil, err
		}
	}
	if req.MemoryMD != nil && strings.TrimSpace(*req.MemoryMD) != "" {
		if err := ValidateMemoryContent(*req.MemoryMD); err != nil {
			return nil, err
		}
	}
	var oldMem string
	if req.MemoryMD != nil {
		oldMem, _ = m.roster.ReadMemory(req.ScopeRoot, req.ID)
	}
	detail, err := m.roster.Update(req)
	if err != nil {
		return nil, err
	}
	m.rememberScopeRoot(detail.Summary.ScopeRoot)
	if req.MemoryMD != nil && detail.MemoryMD != oldMem {
		m.recordMemoryRevisionWithBaseline(MemoryTargetCoworker, detail.Summary.ScopeRoot, detail.Summary.ID, "", "owner", "owner_edit", oldMem, detail.MemoryMD)
	}
	m.attachPendingMemoryCount(&detail.Summary)
	m.emitRosterUpdated(detail.Summary.ScopeRoot)
	return &protocol.UpdateCoworkerResponse{
		OK:       true,
		Coworker: detail,
	}, nil
}

func (m *Manager) DeleteCoworker(_ context.Context, req protocol.DeleteCoworkerRequest) (*protocol.DeleteCoworkerResponse, error) {
	id := strings.TrimSpace(req.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return nil, err
	}
	normScope, err := NormalizeScopeRoot(req.ScopeRoot, m.fsPolicy())
	if err != nil {
		return nil, err
	}
	// Destroy any active ephemeral Setup Session BEFORE removing the coworker
	// directory so the runtime subprocess releases cwd (critical on Windows),
	// frees the concurrent setup slot, and broadcasts closed=true.
	sk := setupKey{scopeRoot: normScope, coworkerID: id}
	m.mu.Lock()
	_, hasSetup := m.setupSessions[sk]
	m.mu.Unlock()
	if hasSetup {
		m.destroySetupSession(sk, true)
	}
	m.groupSyncMu.Lock()
	delErr := m.roster.Delete(normScope, id)
	m.groupSyncMu.Unlock()
	if delErr != nil {
		return nil, delErr
	}
	m.emitRosterUpdated(normScope)
	return &protocol.DeleteCoworkerResponse{OK: true}, nil
}

func (m *Manager) TrustCoworker(_ context.Context, req protocol.TrustCoworkerRequest) (*protocol.TrustCoworkerResponse, error) {
	summary, err := m.roster.Trust(req.ScopeRoot, req.ID, req.ConfigHash, req.Trusted)
	if err != nil {
		return nil, err
	}
	m.rememberScopeRoot(summary.ScopeRoot)
	m.attachPendingMemoryCount(&summary)
	m.emitRosterUpdated(summary.ScopeRoot)
	return &protocol.TrustCoworkerResponse{
		OK:       true,
		Coworker: summary,
	}, nil
}

func (m *Manager) AIDraftCoworkerRPC(_ context.Context, req protocol.AIDraftCoworkerRequest) (*protocol.AIDraftCoworkerResponse, error) {
	job, err := m.StartAIDraftCoworker(req)
	if err != nil {
		return nil, err
	}
	return &protocol.AIDraftCoworkerResponse{
		OK:  true,
		Job: job,
	}, nil
}

func (m *Manager) CancelCoworkerDraftRPC(_ context.Context, req protocol.CancelCoworkerDraftRequest) (*protocol.CancelCoworkerDraftResponse, error) {
	job, err := m.CancelCoworkerDraft(req.JobID)
	if err != nil {
		return nil, err
	}
	return &protocol.CancelCoworkerDraftResponse{
		OK:  true,
		Job: job,
	}, nil
}

func (m *Manager) DismissCoworkerDraftRPC(_ context.Context, req protocol.DismissCoworkerDraftRequest) (*protocol.DismissCoworkerDraftResponse, error) {
	if err := m.DismissCoworkerDraft(req.JobID); err != nil {
		return nil, err
	}
	return &protocol.DismissCoworkerDraftResponse{OK: true}, nil
}
