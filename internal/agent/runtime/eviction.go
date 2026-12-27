package runtime

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
)

// EvictIdleSessions closes idle native sessions whose inactivity exceeds RuntimeIdleEvictSec.
func (m *Manager) EvictIdleSessions(ctx context.Context) int {
	ttl := time.Duration(m.cfg.EffectiveRuntimeIdleEvictSec()) * time.Second
	now := m.now()

	type victim struct {
		key    SessionKey
		driver Driver
	}
	var victims []victim

	m.mu.Lock()
	for key, ms := range m.sessions {
		if ms.status == "running" || ms.status == "waiting_input" || ms.backgroundRunning || len(ms.pending) > 0 {
			continue
		}
		effectiveTTL := ttl
		if ms.appDataDir != "" && effectiveTTL > isolatedAppDataMaxIdleTTL {
			effectiveTTL = isolatedAppDataMaxIdleTTL
		}
		if now.Sub(ms.lastActiveAt) < effectiveTTL {
			continue
		}
		ms.stopTimersLocked()
		victims = append(victims, victim{key: key, driver: m.drivers[key.AgentType]})
		delete(m.sessions, key)
	}
	m.mu.Unlock()

	for _, v := range victims {
		if v.driver != nil {
			closeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			_ = v.driver.CloseSession(closeCtx, v.key.SessionID)
			cancel()
		}
		if m.callbacks.Audit != nil {
			m.callbacks.Audit("runtime_idle_evict", "ok", fmt.Sprintf("agent=%s session=%s", v.key.AgentType, v.key.SessionID))
		}
	}

	// Reap idle zero-session runtime processes (e.g. spawned by ListCatalog) after 60s.
	m.mu.Lock()
	allDrivers := make([]Driver, 0, len(m.drivers))
	for _, d := range m.drivers {
		allDrivers = append(allDrivers, d)
	}
	m.mu.Unlock()
	for _, d := range allDrivers {
		d.EvictIdleProcess(ctx, 60*time.Second)
	}
	lruEvicted := m.EvictLRUProcesses(ctx)
	m.rolloverIdleStaleBrokers(ctx)
	return len(victims) + lruEvicted
}

// EvictLRUProcesses enforces cfg.EffectiveMaxResidentProcs() across all drivers
// implementing ResidentProcessManager by evicting the least-recently-used idle
// runtime processes. Active, waiting, cancelling, background-running, in-flight
// opening, or pending-interaction processes are never evicted.
func (m *Manager) EvictLRUProcesses(ctx context.Context) int {
	return m.evictLRUProcesses(ctx, nil)
}

func (m *Manager) evictLRUProcesses(ctx context.Context, protectKey *SessionKey) int {
	if ctx == nil {
		ctx = context.Background()
	}
	maxProcs := m.cfg.EffectiveMaxResidentProcs()
	if maxProcs <= 0 {
		return 0
	}

	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return 0
	}
	type drvEntry struct {
		agentType string
		rpm       ResidentProcessManager
	}
	var rpms []drvEntry
	for name, d := range m.drivers {
		if rpm, ok := d.(ResidentProcessManager); ok {
			rpms = append(rpms, drvEntry{agentType: name, rpm: rpm})
		}
	}
	m.mu.Unlock()

	type candidate struct {
		info        ResidentProcessInfo
		rpm         ResidentProcessManager
		lastActive  time.Time
		sessionKeys []SessionKey
		protected   bool
	}
	totalResident := 0
	var idleCandidates []candidate

	for _, de := range rpms {
		procs := de.rpm.ResidentProcesses()
		totalResident += len(procs)
		for _, p := range procs {
			if p.Busy || p.InUse > 0 {
				continue
			}
			idleCandidates = append(idleCandidates, candidate{
				info:       p,
				rpm:        de.rpm,
				lastActive: p.LastUsedAt,
			})
		}
	}
	if totalResident <= maxProcs || len(idleCandidates) == 0 {
		return 0
	}

	// Filter candidates against Manager's authoritative session + opening state.
	filtered := make([]candidate, 0, len(idleCandidates))
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return 0
	}
	for _, cand := range idleCandidates {
		// Never evict any process for an agentType that currently has an in-flight
		// session open handshake (opening sessions may attach to this process).
		agentOpening := false
		for openKey := range m.opening {
			if openKey.AgentType == cand.info.AgentType {
				agentOpening = true
				break
			}
		}
		if agentOpening {
			continue
		}
		busy := false
		lastAct := cand.lastActive
		var keys []SessionKey
		for _, sid := range cand.info.SessionIDs {
			sk := SessionKey{AgentType: cand.info.AgentType, SessionID: sid}
			if protectKey != nil && sk == *protectKey {
				busy = true
				break
			}
			if ms, exists := m.sessions[sk]; exists && ms != nil {
				if ms.status == "running" || ms.status == "waiting_input" || ms.cancelling || ms.backgroundRunning || len(ms.pending) > 0 {
					busy = true
					break
				}
				if ms.lastActiveAt.After(lastAct) {
					lastAct = ms.lastActiveAt
				}
				keys = append(keys, sk)
			}
		}
		if busy {
			continue
		}
		cand.lastActive = lastAct
		cand.sessionKeys = keys
		filtered = append(filtered, cand)
	}
	m.mu.Unlock()

	if len(filtered) == 0 {
		return 0
	}

	// Evaluate protected-session preference outside m.mu to avoid lock nesting with coworker.Manager.
	m.protectedLookupMu.RLock()
	protectedFn := m.protectedSessionLookup
	m.protectedLookupMu.RUnlock()
	if protectedFn != nil {
		for i := range filtered {
			for _, sid := range filtered[i].info.SessionIDs {
				if protectedFn(filtered[i].info.AgentType, sid) {
					filtered[i].protected = true
					break
				}
			}
		}
	}

	sort.Slice(filtered, func(i, j int) bool {
		if filtered[i].protected != filtered[j].protected {
			return !filtered[i].protected
		}
		if !filtered[i].lastActive.Equal(filtered[j].lastActive) {
			return filtered[i].lastActive.Before(filtered[j].lastActive)
		}
		if filtered[i].info.AgentType != filtered[j].info.AgentType {
			return filtered[i].info.AgentType < filtered[j].info.AgentType
		}
		return filtered[i].info.ProcKey < filtered[j].info.ProcKey
	})

	evicted := 0
	for _, cand := range filtered {
		if totalResident <= maxProcs {
			break
		}
		// Atomically re-verify manager session states and install eviction barriers
		// in m.opening before unlocking m.mu so concurrent SendPrompt / ensureOpenSession
		// calls targeting any session on this process wait on barrierCh instead of
		// racing into d.SendPrompt while EvictIdleProcessByKey tears down the process.
		barrierCh := make(chan struct{})
		stashed := make(map[SessionKey]*managedSession, len(cand.info.SessionIDs))
		barrierKeys := make([]SessionKey, 0, len(cand.info.SessionIDs))
		expectedSessionIDs := make([]string, 0, len(cand.info.SessionIDs))

		m.mu.Lock()
		if m.stopping {
			m.mu.Unlock()
			break
		}
		racedBusy := false
		for openKey := range m.opening {
			if openKey.AgentType == cand.info.AgentType {
				racedBusy = true
				break
			}
		}
		if !racedBusy {
			for _, sid := range cand.info.SessionIDs {
				sk := SessionKey{AgentType: cand.info.AgentType, SessionID: sid}
				if protectKey != nil && sk == *protectKey {
					racedBusy = true
					break
				}
				if ms, exists := m.sessions[sk]; exists && ms != nil {
					if ms.status == "running" || ms.status == "waiting_input" || ms.cancelling || ms.backgroundRunning || len(ms.pending) > 0 {
						racedBusy = true
						break
					}
				}
			}
		}
		if racedBusy {
			m.mu.Unlock()
			continue
		}
		for _, sid := range cand.info.SessionIDs {
			sk := SessionKey{AgentType: cand.info.AgentType, SessionID: sid}
			expectedSessionIDs = append(expectedSessionIDs, sid)
			if ms, exists := m.sessions[sk]; exists && ms != nil {
				stashed[sk] = ms
				delete(m.sessions, sk)
			}
			m.opening[sk] = barrierCh
			barrierKeys = append(barrierKeys, sk)
		}
		m.mu.Unlock()

		evictCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		ok, evictedSIDs := cand.rpm.EvictIdleProcessByKey(evictCtx, cand.info.ProcKey, expectedSessionIDs)
		cancel()

		m.mu.Lock()
		if ok {
			// Purge stashed sessions + any evicted driver session IDs cleanly so
			// waking callers transparently cold-resume through full policy checks.
			for _, ms := range stashed {
				ms.stopTimersLocked()
				ms.pending = nil
				ms.pendingOrder = nil
				ms.resolving = nil
				ms.activeTurn = nil
			}
			for _, sid := range evictedSIDs {
				sk := SessionKey{AgentType: cand.info.AgentType, SessionID: sid}
				if ms, exists := m.sessions[sk]; exists && ms != nil {
					ms.stopTimersLocked()
					ms.pending = nil
					ms.pendingOrder = nil
					ms.resolving = nil
					ms.activeTurn = nil
					delete(m.sessions, sk)
				}
			}
		} else {
			// Eviction aborted (e.g. concurrent attach or active turn on driver);
			// restore stashed idle sessions before releasing the barrier.
			for sk, ms := range stashed {
				if m.stopping {
					ms.stopTimersLocked()
					continue
				}
				if _, exists := m.sessions[sk]; !exists {
					m.sessions[sk] = ms
				}
			}
		}
		for _, sk := range barrierKeys {
			if ch, exists := m.opening[sk]; exists && ch == barrierCh {
				delete(m.opening, sk)
			}
		}
		close(barrierCh)
		m.mu.Unlock()

		if !ok {
			continue
		}

		totalResident--
		evicted++
		if m.callbacks.Audit != nil {
			m.callbacks.Audit("runtime_lru_evict", "ok", fmt.Sprintf("agent=%s proc=%s sessions=%d", cand.info.AgentType, cand.info.ProcKey, len(evictedSIDs)))
		}
	}
	return evicted
}

type catalogInvalidatorDriver interface {
	invalidateCatalogCache()
}

// RecycleIdleDriver invalidates cached catalog entries for agentType and, if the
// registered driver implements IdleRecyclableDriver and has no active turns,
// gracefully recycles its idle CLI processes and clears idle managed session state.
func (m *Manager) RecycleIdleDriver(ctx context.Context, agentType string) (bool, int) {
	if ctx == nil {
		ctx = context.Background()
	}
	agentType = strings.TrimSpace(agentType)
	if agentType == "" {
		return false, 0
	}

	m.mu.Lock()
	for k := range m.catalogCache {
		if k.agentType == agentType {
			delete(m.catalogCache, k)
		}
	}
	drv := m.drivers[agentType]
	busyManaged := 0
	for key, ms := range m.sessions {
		if key.AgentType != agentType || ms == nil {
			continue
		}
		if ms.status == "running" || ms.status == "waiting_input" || len(ms.pending) > 0 {
			busyManaged++
		}
	}
	openingCount := 0
	for key := range m.opening {
		if key.AgentType == agentType {
			openingCount++
		}
	}
	m.mu.Unlock()

	if drv == nil {
		return false, 0
	}
	if busyManaged > 0 || openingCount > 0 {
		if inv, ok := drv.(catalogInvalidatorDriver); ok {
			inv.invalidateCatalogCache()
		}
		return false, busyManaged
	}
	recyclable, ok := drv.(IdleRecyclableDriver)
	if !ok {
		return false, 0
	}
	recycled, activeTurns := recyclable.RecycleIdle(ctx)
	if recycled {
		m.mu.Lock()
		for key, ms := range m.sessions {
			if key.AgentType != agentType {
				continue
			}
			if ms.status == "running" || ms.status == "waiting_input" || len(ms.pending) > 0 {
				continue
			}
			ms.stopTimersLocked()
			delete(m.sessions, key)
		}
		m.mu.Unlock()
		m.rolloverIdleStaleBrokers(ctx)
	}
	return recycled, activeTurns
}
