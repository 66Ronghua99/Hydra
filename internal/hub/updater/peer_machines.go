package updater

import (
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// peerMachineDirectory is an optional capability implemented by *relay.Router
// (and P2P test doubles) to expose desktop-local / mobile-local paired peers
// without modifying the core MachineRouter interface for Remote Web tests.
type peerMachineDirectory interface {
	ListPeerMachines() []relay.PeerMachineEntry
}

type updateMachineCandidate struct {
	ID      string
	Name    string
	OS      string
	Arch    string
	Version string
	Mode    string
}

// listUpdateCandidateMachines merges Cloud Hub registered machines (store.ListMachines)
// with desktop-local / mobile-local P2P paired peers (router.ListPeerMachines).
//
// Invariants:
//   - Deduplicates by machine_id without overwriting existing store entries.
//   - Skips revoked store records (RevokedAt != 0).
//   - Excludes desktop-local self nodes (IsLocal == true) because "This Device" is
//     managed by DesktopAppUpdateCard rather than Remote Node Updates; mobile-local
//     (has_local_agent=false) has no IsLocal peers so all paired computers appear.
//   - Remote Web / Cloud Hub mode (ListPeerMachines() == nil) is 100% unchanged.
func listUpdateCandidateMachines(st Store, router MachineRouter) ([]updateMachineCandidate, error) {
	var peerEntries []relay.PeerMachineEntry
	localIDs := make(map[string]struct{})
	if dir, ok := router.(peerMachineDirectory); ok && dir != nil {
		peerEntries = dir.ListPeerMachines()
		for _, p := range peerEntries {
			if p.IsLocal {
				if id := strings.TrimSpace(p.MachineID); id != "" {
					localIDs[id] = struct{}{}
				}
			}
		}
	}

	out := make([]updateMachineCandidate, 0, len(peerEntries))
	seen := make(map[string]struct{}, len(peerEntries))

	if st != nil {
		records, err := st.ListMachines()
		if err != nil {
			return nil, fmt.Errorf("list registered machines: %w", err)
		}
		for _, rec := range records {
			if rec.Revoked {
				continue
			}
			id := strings.TrimSpace(rec.ID)
			if id == "" {
				continue
			}
			if _, isLocal := localIDs[id]; isLocal {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			out = append(out, updateMachineCandidate{
				ID:   id,
				Name: rec.Name,
				OS:   rec.OS,
			})
		}
	}

	for _, p := range peerEntries {
		if p.IsLocal {
			continue
		}
		id := strings.TrimSpace(p.MachineID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, updateMachineCandidate{
			ID:      id,
			Name:    strings.TrimSpace(p.Name),
			OS:      strings.TrimSpace(p.OS),
			Arch:    strings.TrimSpace(p.Arch),
			Version: strings.TrimSpace(p.Version),
			Mode:    strings.TrimSpace(p.Mode),
		})
	}

	return out, nil
}

func buildBaseNodeStatus(rec updateMachineCandidate, meta relay.MachineRuntimeMeta, online bool) protocol.UpdateNodeStatus {
	st := protocol.UpdateNodeStatus{
		Role:      "agent",
		MachineID: rec.ID,
		Name:      rec.Name,
		Online:    online,
		OS:        rec.OS,
		Arch:      rec.Arch,
		Version:   rec.Version,
		Mode:      rec.Mode,
	}
	if online {
		if strings.TrimSpace(meta.Name) != "" && strings.TrimSpace(st.Name) == "" {
			st.Name = strings.TrimSpace(meta.Name)
		}
		if strings.TrimSpace(meta.OS) != "" {
			st.OS = strings.TrimSpace(meta.OS)
		}
		if strings.TrimSpace(meta.Arch) != "" {
			st.Arch = strings.TrimSpace(meta.Arch)
		}
		if strings.TrimSpace(meta.Mode) != "" {
			st.Mode = strings.TrimSpace(meta.Mode)
		}
		if strings.TrimSpace(meta.Version) != "" {
			st.Version = strings.TrimSpace(meta.Version)
		}
		st.Channel = strings.TrimSpace(meta.Channel)
		st.Commit = strings.TrimSpace(meta.Commit)
	}
	return st
}

func enrichMachineLabelsWithPeers(
	router MachineRouter,
	items []preparedMachineCmd,
	storeNames map[string]string,
) {
	var peerByID map[string]relay.PeerMachineEntry
	if dir, ok := router.(peerMachineDirectory); ok && dir != nil {
		entries := dir.ListPeerMachines()
		if len(entries) > 0 {
			peerByID = make(map[string]relay.PeerMachineEntry, len(entries))
			for _, p := range entries {
				if id := strings.TrimSpace(p.MachineID); id != "" {
					peerByID[id] = p
				}
			}
		}
	}

	var runtimeMeta map[string]relay.MachineRuntimeMeta
	if router != nil {
		runtimeMeta = router.ListMachineRuntimeMeta()
	}

	for i := range items {
		id := items[i].machineID
		hasStoreName := false
		if name, ok := storeNames[id]; ok && strings.TrimSpace(name) != "" {
			items[i].name = name
			hasStoreName = true
		}
		if p, ok := peerByID[id]; ok {
			if !hasStoreName && strings.TrimSpace(p.Name) != "" {
				items[i].name = strings.TrimSpace(p.Name)
			}
			if strings.TrimSpace(items[i].prevVersion) == "" && strings.TrimSpace(p.Version) != "" {
				items[i].prevVersion = strings.TrimSpace(p.Version)
			}
		}
		if meta, ok := runtimeMeta[id]; ok {
			if strings.TrimSpace(meta.Name) != "" {
				items[i].name = strings.TrimSpace(meta.Name)
			}
			if strings.TrimSpace(meta.Version) != "" {
				items[i].prevVersion = strings.TrimSpace(meta.Version)
			}
		}
	}
}
