package accounts

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// StartLogin initiates a headless remote login flow for codex or agy.
func (m *Manager) StartLogin(ctx context.Context, req protocol.StartCLILoginRequest) (*protocol.StartCLILoginResponse, error) {
	if !m.cfg.Enabled {
		return nil, ErrDisabled
	}
	if !m.cfg.AllowRemoteLogin {
		return nil, ErrRemoteLoginDisabled
	}
	drv, mu, err := m.driverFor(req.CLI)
	if err != nil {
		return nil, err
	}
	if !drv.Supported() {
		return nil, fmt.Errorf("%w: %s is not supported on this OS", ErrUnsupportedCLI, req.CLI)
	}

	label := strings.TrimSpace(req.Label)
	if label != "" {
		validated, lErr := ValidateLabel(label)
		if lErr != nil {
			return nil, lErr
		}
		label = validated
	}
	targetAccountID := strings.TrimSpace(req.AccountID)
	if targetAccountID != "" {
		if err := ValidateAccountID(targetAccountID); err != nil {
			return nil, err
		}
	}

	mu.Lock()
	m.flowMu.Lock()
	if m.stopped {
		m.flowMu.Unlock()
		mu.Unlock()
		return nil, fmt.Errorf("%w: account manager is stopped", ErrDisabled)
	}
	if _, exists := m.activeFlowByCLI[req.CLI]; exists {
		m.flowMu.Unlock()
		mu.Unlock()
		return nil, fmt.Errorf("%w: a login flow is already in progress for %s", ErrConflict, req.CLI)
	}
	m.flowMu.Unlock()

	if targetAccountID != "" {
		existingMeta, mErr := m.vault.LoadMetadata(req.CLI, targetAccountID)
		if mErr != nil {
			mu.Unlock()
			return nil, mErr
		}
		if label == "" {
			label = existingMeta.Label
		}
	}

	var prevActivePayload *CredentialPayload
	if drv.SharedActiveStore() {
		// Backfill active macOS Keychain credential before login so it can be restored
		// if activate_on_success is false or login fails/cancels.
		st, _ := m.vault.SyncActiveToVault(ctx, drv, m.cfg.DefaultKeepAlive, m.now())
		if st.ActiveAccountID != "" {
			if _, p, lErr := m.vault.LoadAccount(req.CLI, st.ActiveAccountID); lErr == nil && p != nil {
				cp := CredentialPayload{Format: p.Format, Data: append([]byte(nil), p.Data...)}
				prevActivePayload = &cp
			}
		} else if p, rErr := drv.ReadActive(ctx); rErr == nil && p != nil {
			cp := CredentialPayload{Format: p.Format, Data: append([]byte(nil), p.Data...)}
			prevActivePayload = &cp
		}
	}

	flowID := generateFlowID()
	now := m.now()
	nowUnix := now.Unix()
	mode := LoginModeDeviceAuth
	needsCode := false
	if req.CLI == CLIAgy {
		mode = LoginModeURLCode
		needsCode = true
	}

	initialView := protocol.CLILoginFlowView{
		FlowID:         flowID,
		CLI:            req.CLI,
		Label:          label,
		Mode:           mode,
		State:          LoginStateStarting,
		NeedsCodeInput: needsCode,
		AccountID:      targetAccountID,
		CreatedAt:      nowUnix,
		ExpiresAt:      now.Add(m.loginTTL).Unix(),
		UpdatedAt:      nowUnix,
	}

	sess := &loginFlowSession{
		view:              initialView,
		targetAccountID:   targetAccountID,
		activateOnSuccess: req.ActivateOnSuccess,
		prevActivePayload: prevActivePayload,
	}

	// Register activeFlowByCLI while still holding mu (strict mu -> flowMu order)
	// so concurrent Switch/Refresh/Delete/keep-alive cannot interleave on shared Keychain.
	m.flowMu.Lock()
	if m.stopped {
		m.flowMu.Unlock()
		mu.Unlock()
		return nil, fmt.Errorf("%w: account manager is stopped", ErrDisabled)
	}
	if _, exists := m.activeFlowByCLI[req.CLI]; exists {
		m.flowMu.Unlock()
		mu.Unlock()
		return nil, fmt.Errorf("%w: a login flow is already in progress for %s", ErrConflict, req.CLI)
	}
	m.flows[flowID] = sess
	m.activeFlowByCLI[req.CLI] = flowID
	m.flowMu.Unlock()
	mu.Unlock()

	running, err := drv.StartLogin(context.Background(), LoginStartOptions{
		Timeout: m.loginTTL,
		OnUpdate: func(upd LoginUpdate) {
			m.flowMu.Lock()
			s, ok := m.flows[flowID]
			if !ok || isTerminalLoginState(s.view.State) {
				m.flowMu.Unlock()
				return
			}
			if upd.State != "" {
				s.view.State = upd.State
			}
			if upd.AuthURL != "" {
				s.view.AuthURL = upd.AuthURL
			}
			if upd.UserCode != "" {
				s.view.UserCode = upd.UserCode
			}
			s.view.NeedsCodeInput = upd.NeedsCodeInput
			if upd.Message != "" {
				s.view.Message = RedactSecrets(upd.Message)
			}
			s.view.UpdatedAt = m.now().Unix()
			viewCopy := s.view
			m.flowMu.Unlock()
			m.emitLoginUpdated(viewCopy)
		},
	})
	if err != nil {
		m.flowMu.Lock()
		if m.activeFlowByCLI[req.CLI] == flowID {
			delete(m.activeFlowByCLI, req.CLI)
		}
		delete(m.flows, flowID)
		m.flowMu.Unlock()
		return nil, fmt.Errorf("start %s login: %s", req.CLI, RedactSecrets(err.Error()))
	}

	m.flowMu.Lock()
	if m.stopped || isTerminalLoginState(sess.view.State) {
		wasStopped := m.stopped
		m.flowMu.Unlock()

		if running.Cancel != nil {
			running.Cancel()
		}
		if running.Done != nil {
			<-running.Done
		}
		if drv.SharedActiveStore() {
			mu.Lock()
			restoreSharedActive(drv, prevActivePayload)
			mu.Unlock()
		}
		m.flowMu.Lock()
		if m.activeFlowByCLI[req.CLI] == flowID {
			delete(m.activeFlowByCLI, req.CLI)
		}
		m.flowMu.Unlock()
		if wasStopped {
			return nil, fmt.Errorf("%w: account manager is stopped", ErrDisabled)
		}
		return nil, fmt.Errorf("%w: login flow was cancelled", ErrConflict)
	}
	sess.running = running
	sess.view.Mode = running.Mode
	sess.view.NeedsCodeInput = running.NeedsCodeInput
	viewSnapshot := sess.view
	// Add to bgWG while holding flowMu so Stop() (which sets stopped=true under flowMu
	// before calling bgWG.Wait()) can never race with bgWG.Add(1).
	m.bgWG.Add(1)
	m.flowMu.Unlock()

	m.emitLoginUpdated(viewSnapshot)

	go func() {
		defer m.bgWG.Done()
		m.awaitLoginCompletion(flowID, req.CLI, drv, mu, running)
	}()

	return &protocol.StartCLILoginResponse{Flow: viewSnapshot}, nil
}

func (m *Manager) awaitLoginCompletion(flowID, cli string, drv CLIDriver, mu *sync.Mutex, running *RunningLogin) {
	res := <-running.Done

	var (
		finalView       protocol.CLILoginFlowView
		emitAccounts    bool
		activeID        string
		summaries       []protocol.CLIAccountSummary
		prevPayload     *CredentialPayload
		targetAccountID string
		activateOnSucc  bool
		label           string
	)

	m.flowMu.Lock()
	sess, ok := m.flows[flowID]
	alreadyTerminal := !ok || isTerminalLoginState(sess.view.State)
	if ok {
		prevPayload = sess.prevActivePayload
		targetAccountID = sess.targetAccountID
		activateOnSucc = sess.activateOnSuccess
		label = sess.view.Label
	}
	m.flowMu.Unlock()

	if alreadyTerminal {
		res.State = LoginStateCancelled
		res.Payload = nil
	}

	restored := false
	if res.State == LoginStateSucceeded && res.Payload != nil {
		mu.Lock()
		// Re-check under flowMu (strict mu -> flowMu order) so a concurrent CancelLogin
		// or ModeReadOnly transition cannot race with credential save/activation.
		m.flowMu.Lock()
		sCheck, existsCheck := m.flows[flowID]
		cancelledNow := !existsCheck || isTerminalLoginState(sCheck.view.State)
		m.flowMu.Unlock()
		readOnlyNow := m.readOnly()
		if cancelledNow || readOnlyNow {
			restoreSharedActive(drv, prevPayload)
			restored = true
			mu.Unlock()
			res.State = LoginStateCancelled
			if readOnlyNow && !cancelledNow {
				res.Message = "Login aborted: machine switched to read-only mode"
			}
			res.Payload = nil
		}
	}

	if res.State == LoginStateSucceeded && res.Payload != nil {
		nowUnix := m.now().Unix()
		extracted := drv.ExtractMetadata(*res.Payload)
		state, _ := m.vault.LoadState(cli)
		existing, _ := m.vault.ListAccounts(cli)

		var meta AccountMetadata
		if targetAccountID != "" {
			if loaded, err := m.vault.LoadMetadata(cli, targetAccountID); err == nil {
				meta = loaded
			}
		}
		if meta.AccountID == "" && extracted.Email != "" {
			for _, a := range existing {
				if a.Email != "" && strings.EqualFold(a.Email, extracted.Email) {
					meta = a
					break
				}
			}
		}
		if meta.AccountID == "" {
			meta.AccountID = GenerateAccountID()
			meta.CLI = cli
			meta.KeepAliveEnabled = m.cfg.DefaultKeepAlive
			meta.CreatedAt = nowUnix
		}
		if label != "" {
			meta.Label = label
		} else if meta.Label == "" {
			meta.Label = deriveDefaultLabel(cli, extracted.Email, len(existing))
		}
		if extracted.Email != "" {
			meta.Email = extracted.Email
		}
		if extracted.Tier != "" {
			meta.Tier = extracted.Tier
		}
		if extracted.AuthMethod != "" {
			meta.AuthMethod = extracted.AuthMethod
		}
		if extracted.ExpiresAt > 0 {
			meta.ExpiresAt = extracted.ExpiresAt
		}
		meta.StorageFormat = res.Payload.Format
		meta.Status = StatusValid
		meta.StatusMessage = ""
		meta.LastCheckedAt = nowUnix
		meta.LastRefreshedAt = nowUnix
		meta.UpdatedAt = nowUnix

		saveErr := m.vault.SaveAccount(cli, meta, res.Payload)
		if saveErr != nil {
			restoreSharedActive(drv, prevPayload)
			restored = true
			mu.Unlock()
			res.State = LoginStateFailed
			res.Message = RedactSecrets("failed to save account: " + saveErr.Error())
		} else {
			shouldActivate := activateOnSucc || state.ActiveAccountID == "" || state.ActiveAccountID == meta.AccountID
			if shouldActivate {
				if !drv.SharedActiveStore() {
					if wErr := drv.WriteActive(context.Background(), *res.Payload); wErr != nil {
						log.Printf("accounts: write active %s after login failed: %v", cli, RedactSecrets(wErr.Error()))
					}
				}
				state.ActiveAccountID = meta.AccountID
				state.UpdatedAt = nowUnix
				_ = m.vault.SaveState(cli, state)
			} else if drv.SharedActiveStore() {
				// Restore previously active account (or clear if none) in shared macOS Keychain.
				restoreSharedActive(drv, prevPayload)
			}

			activeID = state.ActiveAccountID
			summaries, _ = m.buildSummariesLocked(cli, activeID)
			emitAccounts = true
			mu.Unlock()

			if shouldActivate && m.recycleIdle != nil {
				_, _ = m.recycleIdle(context.Background(), cli)
			}

			m.flowMu.Lock()
			if s, exists := m.flows[flowID]; exists {
				if !isTerminalLoginState(s.view.State) {
					s.view.State = LoginStateSucceeded
					s.view.AccountID = meta.AccountID
					s.view.NeedsCodeInput = false
					s.view.Message = "Login succeeded"
					s.view.UpdatedAt = nowUnix
				}
				s.finishedAt = m.now()
				finalView = s.view
				if m.activeFlowByCLI[cli] == flowID {
					delete(m.activeFlowByCLI, cli)
				}
			}
			m.flowMu.Unlock()
		}
	}

	if res.State != LoginStateSucceeded {
		if drv.SharedActiveStore() && !restored {
			mu.Lock()
			restoreSharedActive(drv, prevPayload)
			mu.Unlock()
		}
		nowUnix := m.now().Unix()
		m.flowMu.Lock()
		if s, exists := m.flows[flowID]; exists {
			if !isTerminalLoginState(s.view.State) {
				s.view.State = res.State
				if s.view.State == "" {
					s.view.State = LoginStateFailed
				}
				s.view.NeedsCodeInput = false
				s.view.Message = RedactSecrets(res.Message)
				s.view.UpdatedAt = nowUnix
			}
			s.finishedAt = m.now()
			finalView = s.view
			if m.activeFlowByCLI[cli] == flowID {
				delete(m.activeFlowByCLI, cli)
			}
		}
		m.flowMu.Unlock()
	}

	if finalView.FlowID != "" {
		m.emitLoginUpdated(finalView)
	}
	if emitAccounts {
		m.emitAccountUpdated(cli, activeID, summaries)
	}
}

// SubmitLoginCode delivers a user-provided OAuth code or callback URL to a running login flow.
func (m *Manager) SubmitLoginCode(_ context.Context, req protocol.SubmitCLILoginCodeRequest) (*protocol.SubmitCLILoginCodeResponse, error) {
	if !m.cfg.Enabled {
		return nil, ErrDisabled
	}
	flowID := strings.TrimSpace(req.FlowID)
	if flowID == "" {
		return nil, fmt.Errorf("%w: flow_id is required", ErrInvalidInput)
	}

	m.flowMu.Lock()
	sess, ok := m.flows[flowID]
	if !ok {
		m.flowMu.Unlock()
		return nil, fmt.Errorf("%w: login flow %s", ErrNotFound, flowID)
	}
	if isTerminalLoginState(sess.view.State) {
		m.flowMu.Unlock()
		return nil, fmt.Errorf("%w: login flow already finished (%s)", ErrConflict, sess.view.State)
	}
	if sess.running == nil || sess.running.SubmitCode == nil {
		m.flowMu.Unlock()
		return nil, fmt.Errorf("%w: login flow does not accept code input", ErrInvalidInput)
	}
	submitFn := sess.running.SubmitCode
	m.flowMu.Unlock()

	if err := submitFn(req.Code); err != nil {
		return nil, err
	}

	m.flowMu.Lock()
	if s, exists := m.flows[flowID]; exists && !isTerminalLoginState(s.view.State) {
		s.view.State = LoginStateVerifying
		s.view.NeedsCodeInput = false
		s.view.Message = "Verifying authorization code..."
		s.view.UpdatedAt = m.now().Unix()
	}
	viewCopy := sess.view
	m.flowMu.Unlock()

	m.emitLoginUpdated(viewCopy)
	return &protocol.SubmitCLILoginCodeResponse{Flow: viewCopy}, nil
}

// CancelLogin cancels an active login flow and kills its subprocess group.
func (m *Manager) CancelLogin(_ context.Context, req protocol.CancelCLILoginRequest) (*protocol.CancelCLILoginResponse, error) {
	flowID := strings.TrimSpace(req.FlowID)
	if flowID == "" {
		return nil, fmt.Errorf("%w: flow_id is required", ErrInvalidInput)
	}

	m.flowMu.Lock()
	sess, ok := m.flows[flowID]
	if !ok {
		m.flowMu.Unlock()
		return nil, fmt.Errorf("%w: login flow %s", ErrNotFound, flowID)
	}
	var cancelFn func()
	if !isTerminalLoginState(sess.view.State) {
		sess.view.State = LoginStateCancelled
		sess.view.NeedsCodeInput = false
		sess.view.Message = "Login cancelled"
		sess.view.UpdatedAt = m.now().Unix()
		sess.finishedAt = m.now()
		if sess.running != nil {
			cancelFn = sess.running.Cancel
		}
		// Do not delete activeFlowByCLI here: StartLogin (when running == nil) or
		// awaitLoginCompletion (when running != nil) clears it only after the subprocess
		// exits and shared Keychain state is restored.
	}
	viewCopy := sess.view
	m.flowMu.Unlock()

	if cancelFn != nil {
		cancelFn()
	}
	m.emitLoginUpdated(viewCopy)
	return &protocol.CancelCLILoginResponse{Flow: viewCopy}, nil
}

// GetLoginStatus returns the latest state of a login flow.
func (m *Manager) GetLoginStatus(_ context.Context, req protocol.GetCLILoginStatusRequest) (*protocol.GetCLILoginStatusResponse, error) {
	flowID := strings.TrimSpace(req.FlowID)
	if flowID == "" {
		return nil, fmt.Errorf("%w: flow_id is required", ErrInvalidInput)
	}
	m.flowMu.Lock()
	sess, ok := m.flows[flowID]
	if !ok {
		m.flowMu.Unlock()
		return nil, fmt.Errorf("%w: login flow %s", ErrNotFound, flowID)
	}
	viewCopy := sess.view
	m.flowMu.Unlock()
	return &protocol.GetCLILoginStatusResponse{Flow: viewCopy}, nil
}

func (m *Manager) pruneExpiredFlows() {
	cutoff := m.now().Add(-loginFlowRetainDuration)
	m.flowMu.Lock()
	defer m.flowMu.Unlock()
	for id, sess := range m.flows {
		if isTerminalLoginState(sess.view.State) && !sess.finishedAt.IsZero() && sess.finishedAt.Before(cutoff) {
			delete(m.flows, id)
		}
	}
}

func isTerminalLoginState(state string) bool {
	switch state {
	case LoginStateSucceeded, LoginStateFailed, LoginStateCancelled, LoginStateExpired:
		return true
	default:
		return false
	}
}

func generateFlowID() string {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("flow-%d", time.Now().UnixNano())
	}
	return "flow-" + hex.EncodeToString(buf[:])
}
