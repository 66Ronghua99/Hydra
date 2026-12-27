package relay

import (
	"crypto/rand"
	"encoding/base64"
	"sync"
	"time"
)

const (
	mediaTicketTTL        = 15 * time.Minute
	maxMediaTickets       = 512
	mediaTicketTokenBytes = 32
)

// mediaTicket is a short-lived, pure in-memory capability token bound to a single
// authenticated device, machine, and file path for native <video> streaming and
// streaming download without exposing JWTs in URLs or persisting anything to disk.
type mediaTicket struct {
	Token       string
	DeviceID    string
	MachineID   string
	ProjectPath string
	Path        string
	IssuedAt    time.Time
	ExpiresAt   time.Time
}

type mediaTicketStore struct {
	mu         sync.Mutex
	tickets    map[string]*mediaTicket
	now        func() time.Time
	ttl        time.Duration
	maxEntries int
}

func newMediaTicketStore() *mediaTicketStore {
	return &mediaTicketStore{
		tickets:    make(map[string]*mediaTicket),
		now:        time.Now,
		ttl:        mediaTicketTTL,
		maxEntries: maxMediaTickets,
	}
}

func (s *mediaTicketStore) Issue(deviceID, machineID, projectPath, filePath string) (*mediaTicket, error) {
	var raw [mediaTicketTokenBytes]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return nil, err
	}
	token := base64.RawURLEncoding.EncodeToString(raw[:])

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	s.purgeExpiredLocked(now)

	maxN := s.maxEntries
	if maxN <= 0 {
		maxN = maxMediaTickets
	}
	for len(s.tickets) >= maxN {
		s.evictOldestLocked()
	}

	ttl := s.ttl
	if ttl <= 0 {
		ttl = mediaTicketTTL
	}
	t := &mediaTicket{
		Token:       token,
		DeviceID:    deviceID,
		MachineID:   machineID,
		ProjectPath: projectPath,
		Path:        filePath,
		IssuedAt:    now,
		ExpiresAt:   now.Add(ttl),
	}
	s.tickets[token] = t
	cp := *t
	return &cp, nil
}

func (s *mediaTicketStore) Lookup(token string) (*mediaTicket, bool) {
	if token == "" {
		return nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	t, ok := s.tickets[token]
	if !ok || t == nil {
		return nil, false
	}
	if !s.now().Before(t.ExpiresAt) {
		delete(s.tickets, token)
		return nil, false
	}
	cp := *t
	return &cp, true
}

// RevokeDevice immediately invalidates all in-memory media tickets issued to
// deviceID, or all tickets when deviceID is empty (revoke-all).
func (s *mediaTicketStore) RevokeDevice(deviceID string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if deviceID == "" {
		clear(s.tickets)
		return
	}
	for tok, t := range s.tickets {
		if t == nil || t.DeviceID == deviceID {
			delete(s.tickets, tok)
		}
	}
}

func (s *mediaTicketStore) purgeExpiredLocked(now time.Time) {
	for tok, t := range s.tickets {
		if t == nil || !now.Before(t.ExpiresAt) {
			delete(s.tickets, tok)
		}
	}
}

func (s *mediaTicketStore) evictOldestLocked() {
	var oldestTok string
	var oldestTime time.Time
	first := true
	for tok, t := range s.tickets {
		if first || t.IssuedAt.Before(oldestTime) {
			oldestTok = tok
			oldestTime = t.IssuedAt
			first = false
		}
	}
	if !first {
		delete(s.tickets, oldestTok)
	}
}
