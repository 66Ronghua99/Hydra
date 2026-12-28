package accounts

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// Switch backfills the outgoing active account, activates target account_id, and
// recycles idle native runtime drivers (deferring if turns are active).
func (m *Manager) Switch(ctx context.Context, req protocol.SwitchCLIAccountRequest) (*protocol.SwitchCLIAccountResponse, error) {
	if !m.cfg.Enabled {
		return nil, ErrDisabled
	}
	drv, mu, err := m.driverFor(req.CLI)
	if err != nil {
		return nil, err
	}
	if !drv.Supported() {
		return nil, fmt.Errorf("%w: %s is not supported on this OS", ErrUnsupportedCLI, req.CLI)
	}
	accountID := strings.TrimSpace(req.AccountID)
	if err := ValidateAccountID(accountID); err != nil {
		return nil, err
	}
	mu.Lock()
	if drv.SharedActiveStore() && m.hasActiveLoginForCLI(req.CLI) {
		mu.Unlock()
		return nil, fmt.Errorf("%w: cannot switch %s account while a login flow is in progress", ErrConflict, req.CLI)
	}
	// ActiveBackfill: save any rotated tokens from the outgoing active account before switching.
	_, _ = m.vault.SyncActiveToVault(ctx, drv, m.cfg.DefaultKeepAlive, m.now())

	meta, payload, err := m.vault.LoadAccount(req.CLI, accountID)
	if err != nil {
		mu.Unlock()
		return nil, err
	}
	if err := drv.WriteActive(ctx, *payload); err != nil {
		mu.Unlock()
		return nil, fmt.Errorf("activate %s account: %s", req.CLI, RedactSecrets(err.Error()))
	}

	nowUnix := m.now().Unix()
	state := CLIState{
		ActiveAccountID: meta.AccountID,
		UpdatedAt:       nowUnix,
	}
	if err := m.vault.SaveState(req.CLI, state); err != nil {
		mu.Unlock()
		return nil, err
	}
	summaries, _ := m.buildSummariesLocked(req.CLI, state.ActiveAccountID)
	summary := meta.ToSummary(true)
	mu.Unlock()

	var recycled bool
	var activeTurns int
	if m.recycleIdle != nil {
		recycled, activeTurns = m.recycleIdle(ctx, req.CLI)
	}
	deferred := !recycled && activeTurns > 0
	notice := ""
	if deferred {
		notice = fmt.Sprintf("Account switched; %d active %s turn(s) are still running, so the new account will apply once idle.", activeTurns, req.CLI)
	}

	m.emitAccountUpdated(req.CLI, state.ActiveAccountID, summaries)
	return &protocol.SwitchCLIAccountResponse{
		OK:                true,
		Account:           summary,
		RuntimeRecycled:   recycled,
		DeferredUntilIdle: deferred,
		ActiveTurns:       activeTurns,
		Notice:            notice,
	}, nil
}

// Refresh probes and refreshes one account (or all accounts for a CLI), capturing rotated
// tokens and quota snapshots.
func (m *Manager) Refresh(ctx context.Context, req protocol.RefreshCLIAccountRequest) (*protocol.RefreshCLIAccountResponse, error) {
	if !m.cfg.Enabled {
		return nil, ErrDisabled
	}
	drv, mu, err := m.driverFor(req.CLI)
	if err != nil {
		return nil, err
	}
	if !drv.Supported() {
		return nil, fmt.Errorf("%w: %s is not supported on this OS", ErrUnsupportedCLI, req.CLI)
	}
	targetID := strings.TrimSpace(req.AccountID)
	if targetID != "" {
		if err := ValidateAccountID(targetID); err != nil {
			return nil, err
		}
	}
	mu.Lock()
	if drv.SharedActiveStore() && m.hasActiveLoginForCLI(req.CLI) {
		mu.Unlock()
		return nil, fmt.Errorf("%w: cannot refresh %s while a login flow is in progress", ErrConflict, req.CLI)
	}
	state, _ := m.vault.SyncActiveToVault(ctx, drv, m.cfg.DefaultKeepAlive, m.now())
	allAccounts, err := m.vault.ListAccounts(req.CLI)
	if err != nil {
		mu.Unlock()
		return nil, err
	}

	var targets []AccountMetadata
	if targetID != "" {
		found := false
		for _, a := range allAccounts {
			if a.AccountID == targetID {
				targets = append(targets, a)
				found = true
				break
			}
		}
		if !found {
			mu.Unlock()
			return nil, fmt.Errorf("%w: account %s", ErrNotFound, targetID)
		}
	} else {
		targets = allAccounts
	}

	var origActivePayload *CredentialPayload
	if drv.SharedActiveStore() && state.ActiveAccountID != "" {
		if _, p, lErr := m.vault.LoadAccount(req.CLI, state.ActiveAccountID); lErr == nil && p != nil {
			cp := CredentialPayload{Format: p.Format, Data: append([]byte(nil), p.Data...)}
			origActivePayload = &cp
		}
	}

	for _, meta := range targets {
		isActive := meta.AccountID == state.ActiveAccountID
		m.probeOneLocked(ctx, drv, meta, isActive, &origActivePayload)
	}

	summaries, _ := m.buildSummariesLocked(req.CLI, state.ActiveAccountID)
	mu.Unlock()

	m.emitAccountUpdated(req.CLI, state.ActiveAccountID, summaries)
	return &protocol.RefreshCLIAccountResponse{
		OK:       true,
		Accounts: summaries,
	}, nil
}

func (m *Manager) probeOneLocked(ctx context.Context, drv CLIDriver, meta AccountMetadata, isActive bool, origActivePayload **CredentialPayload) {
	cli := drv.CLI()
	_, payload, err := m.vault.LoadAccount(cli, meta.AccountID)
	if err != nil || payload == nil {
		return
	}

	if drv.SharedActiveStore() && !isActive {
		if m.hasActiveTurns != nil && m.hasActiveTurns(cli) {
			meta.StatusMessage = "Deferred refresh while CLI has active turns"
			meta.LastCheckedAt = m.now().Unix()
			meta.UpdatedAt = meta.LastCheckedAt
			_ = m.vault.SaveAccount(cli, meta, nil)
			return
		}
		var restore *CredentialPayload
		if origActivePayload != nil {
			restore = *origActivePayload
		}
		defer restoreSharedActive(drv, restore)
		if wErr := drv.WriteActive(ctx, *payload); wErr != nil {
			meta.Status = StatusError
			meta.StatusMessage = RedactSecrets("failed to stage account for refresh: " + wErr.Error())
			meta.LastCheckedAt = m.now().Unix()
			meta.UpdatedAt = meta.LastCheckedAt
			_ = m.vault.SaveAccount(cli, meta, nil)
			return
		}
	}

	res, probeErr := drv.ProbeAndRefresh(ctx, *payload, isActive)
	nowUnix := m.now().Unix()
	meta.LastCheckedAt = nowUnix
	meta.UpdatedAt = nowUnix

	if probeErr != nil {
		meta.Status = StatusError
		meta.StatusMessage = RedactSecrets(probeErr.Error())
		_ = m.vault.SaveAccount(cli, meta, nil)
		return
	}
	if res == nil {
		return
	}

	if res.Status != "" {
		meta.Status = res.Status
	}
	meta.StatusMessage = RedactSecrets(res.StatusMessage)
	if res.Metadata != nil {
		if res.Metadata.Email != "" {
			meta.Email = res.Metadata.Email
		}
		if res.Metadata.Tier != "" {
			meta.Tier = res.Metadata.Tier
		}
		if res.Metadata.AuthMethod != "" {
			meta.AuthMethod = res.Metadata.AuthMethod
		}
		if res.Metadata.ExpiresAt > 0 {
			meta.ExpiresAt = res.Metadata.ExpiresAt
		}
	}
	if res.Quota != nil {
		meta.Quota = res.Quota
	}
	if res.UpdatedPayload != nil {
		meta.LastRefreshedAt = nowUnix
	}
	_ = m.vault.SaveAccount(cli, meta, res.UpdatedPayload)

	if isActive && res.UpdatedPayload != nil {
		if drv.SharedActiveStore() {
			// Keep origActivePayload updated with the freshly rotated active token so
			// subsequent standby probes in this pass restore the newest credential.
			if origActivePayload != nil {
				cp := CredentialPayload{
					Format: res.UpdatedPayload.Format,
					Data:   append([]byte(nil), res.UpdatedPayload.Data...),
				}
				*origActivePayload = &cp
			}
		} else {
			// On isolated backends, atomically sync the refreshed credential back to the active file.
			_ = drv.WriteActive(ctx, *res.UpdatedPayload)
		}
	}
}

// Update modifies mutable metadata (label, keepalive_enabled) on a managed CLI account.
func (m *Manager) Update(_ context.Context, req protocol.UpdateCLIAccountRequest) (*protocol.UpdateCLIAccountResponse, error) {
	if !m.cfg.Enabled {
		return nil, ErrDisabled
	}
	_, mu, err := m.driverFor(req.CLI)
	if err != nil {
		return nil, err
	}
	accountID := strings.TrimSpace(req.AccountID)
	if err := ValidateAccountID(accountID); err != nil {
		return nil, err
	}
	if req.Label == nil && req.KeepAliveEnabled == nil {
		return nil, fmt.Errorf("%w: at least one field (label or keepalive_enabled) is required", ErrInvalidInput)
	}
	var newLabel string
	if req.Label != nil {
		validated, lErr := ValidateLabel(*req.Label)
		if lErr != nil {
			return nil, lErr
		}
		newLabel = validated
	}

	mu.Lock()
	meta, err := m.vault.LoadMetadata(req.CLI, accountID)
	if err != nil {
		mu.Unlock()
		return nil, err
	}
	if req.Label != nil {
		meta.Label = newLabel
	}
	if req.KeepAliveEnabled != nil {
		meta.KeepAliveEnabled = *req.KeepAliveEnabled
	}
	meta.UpdatedAt = m.now().Unix()
	if err := m.vault.SaveAccount(req.CLI, meta, nil); err != nil {
		mu.Unlock()
		return nil, err
	}
	state, _ := m.vault.LoadState(req.CLI)
	summaries, _ := m.buildSummariesLocked(req.CLI, state.ActiveAccountID)
	summary := meta.ToSummary(meta.AccountID == state.ActiveAccountID)
	mu.Unlock()

	m.emitAccountUpdated(req.CLI, state.ActiveAccountID, summaries)
	return &protocol.UpdateCLIAccountResponse{
		OK:      true,
		Account: summary,
	}, nil
}

// Delete removes a managed CLI account from the local vault. Deleting the active account
// requires Force=true, which also clears the active CLI credential.
func (m *Manager) Delete(ctx context.Context, req protocol.DeleteCLIAccountRequest) (*protocol.DeleteCLIAccountResponse, error) {
	if !m.cfg.Enabled {
		return nil, ErrDisabled
	}
	drv, mu, err := m.driverFor(req.CLI)
	if err != nil {
		return nil, err
	}
	accountID := strings.TrimSpace(req.AccountID)
	if err := ValidateAccountID(accountID); err != nil {
		return nil, err
	}

	mu.Lock()
	if _, err := m.vault.LoadMetadata(req.CLI, accountID); err != nil {
		mu.Unlock()
		return nil, err
	}
	state, _ := m.vault.LoadState(req.CLI)
	if state.ActiveAccountID == accountID {
		if !req.Force {
			mu.Unlock()
			return nil, ErrActiveAccountDelete
		}
		if drv.SharedActiveStore() && m.hasActiveLoginForCLI(req.CLI) {
			mu.Unlock()
			return nil, fmt.Errorf("%w: cannot delete active %s account while a login flow is in progress", ErrConflict, req.CLI)
		}
		if err := drv.ClearActive(ctx); err != nil {
			mu.Unlock()
			return nil, fmt.Errorf("clear active %s credential: %s", req.CLI, RedactSecrets(err.Error()))
		}
		state.ActiveAccountID = ""
		state.UpdatedAt = m.now().Unix()
		if err := m.vault.SaveState(req.CLI, state); err != nil {
			mu.Unlock()
			return nil, err
		}
	}
	if err := m.vault.DeleteAccount(req.CLI, accountID); err != nil {
		mu.Unlock()
		return nil, err
	}
	summaries, _ := m.buildSummariesLocked(req.CLI, state.ActiveAccountID)
	mu.Unlock()

	m.emitAccountUpdated(req.CLI, state.ActiveAccountID, summaries)
	return &protocol.DeleteCLIAccountResponse{OK: true}, nil
}

func (m *Manager) runKeepAlivePass(ctx context.Context) {
	if m.readOnly() {
		return
	}
	for _, cli := range m.cliOrder {
		if ctx.Err() != nil || m.readOnly() {
			return
		}
		drv, mu, err := m.driverFor(cli)
		if err != nil || !drv.Supported() {
			continue
		}

		mu.Lock()
		if drv.SharedActiveStore() && m.hasActiveLoginForCLI(cli) {
			mu.Unlock()
			continue
		}
		state, _ := m.vault.SyncActiveToVault(ctx, drv, m.cfg.DefaultKeepAlive, m.now())
		allAccounts, err := m.vault.ListAccounts(cli)
		if err != nil || len(allAccounts) == 0 {
			mu.Unlock()
			continue
		}

		var origActivePayload *CredentialPayload
		if drv.SharedActiveStore() && state.ActiveAccountID != "" {
			if _, p, lErr := m.vault.LoadAccount(cli, state.ActiveAccountID); lErr == nil && p != nil {
				cp := CredentialPayload{Format: p.Format, Data: append([]byte(nil), p.Data...)}
				origActivePayload = &cp
			}
		}

		refreshedAny := false
		for _, meta := range allAccounts {
			if ctx.Err() != nil || m.readOnly() {
				break
			}
			if !meta.KeepAliveEnabled {
				continue
			}
			isActive := meta.AccountID == state.ActiveAccountID
			m.probeOneLocked(ctx, drv, meta, isActive, &origActivePayload)
			refreshedAny = true
		}

		var summaries []protocol.CLIAccountSummary
		if refreshedAny {
			summaries, _ = m.buildSummariesLocked(cli, state.ActiveAccountID)
		}
		mu.Unlock()

		if refreshedAny {
			m.emitAccountUpdated(cli, state.ActiveAccountID, summaries)
		}
	}
}
