package protocol

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

type goldenActionEntry struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type goldenVectorsFile struct {
	Version           int `json:"version"`
	Ed25519TestVector struct {
		SeedHex      string `json:"seed_hex"`
		PublicKeyB64 string `json:"public_key_b64"`
	} `json:"ed25519_test_vector"`
	CanonicalWriteVectors []struct {
		Name                  string              `json:"name"`
		Envelope              SignedWriteEnvelope `json:"envelope"`
		ExpectedCanonicalJSON string              `json:"expected_canonical_json"`
		ExpectedEd25519SigB64 string              `json:"expected_ed25519_sig_b64"`
	} `json:"canonical_write_vectors"`
	CanonicalErrorVectors []struct {
		Name     string              `json:"name"`
		Envelope SignedWriteEnvelope `json:"envelope"`
	} `json:"canonical_error_vectors"`
	CanonicalRawPayloadErrorVectors []struct {
		Name    string `json:"name"`
		RawJSON string `json:"raw_json"`
	} `json:"canonical_raw_payload_error_vectors"`
	ActionClassificationVectors struct {
		ControlWrites   []goldenActionEntry `json:"control_writes"`
		ReadOnlyActions []goldenActionEntry `json:"read_only_actions"`
		Events          []goldenActionEntry `json:"events"`
	} `json:"action_classification_vectors"`
	DTORoundtripVectors []struct {
		Type string          `json:"type"`
		JSON json.RawMessage `json:"json"`
	} `json:"dto_roundtrip_vectors"`
}

func loadGoldenVectors(t *testing.T) goldenVectorsFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "golden_vectors.json"))
	if err != nil {
		t.Fatalf("read testdata/golden_vectors.json: %v", err)
	}
	var gv goldenVectorsFile
	if err := json.Unmarshal(raw, &gv); err != nil {
		t.Fatalf("unmarshal golden_vectors.json: %v", err)
	}
	return gv
}

func TestGoldenCanonicalWriteAndEd25519Vectors(t *testing.T) {
	gv := loadGoldenVectors(t)

	seed, err := hex.DecodeString(gv.Ed25519TestVector.SeedHex)
	if err != nil || len(seed) != ed25519.SeedSize {
		t.Fatalf("invalid ed25519 test seed: len=%d err=%v", len(seed), err)
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	if gotPub := base64.StdEncoding.EncodeToString(pub); gotPub != gv.Ed25519TestVector.PublicKeyB64 {
		t.Fatalf("derived public key mismatch: got=%s want=%s", gotPub, gv.Ed25519TestVector.PublicKeyB64)
	}

	if len(gv.CanonicalWriteVectors) < 10 {
		t.Fatalf("expected >= 10 canonical_write_vectors, got %d", len(gv.CanonicalWriteVectors))
	}

	for _, vec := range gv.CanonicalWriteVectors {
		t.Run(vec.Name, func(t *testing.T) {
			got, err := CanonicalWriteBytes(vec.Envelope)
			if err != nil {
				t.Fatalf("CanonicalWriteBytes(%s) failed: %v", vec.Name, err)
			}
			if string(got) != vec.ExpectedCanonicalJSON {
				t.Fatalf("canonical mismatch for %s:\ngot:  %s\nwant: %s", vec.Name, string(got), vec.ExpectedCanonicalJSON)
			}
			sig := ed25519.Sign(priv, got)
			gotSigB64 := base64.StdEncoding.EncodeToString(sig)
			if gotSigB64 != vec.ExpectedEd25519SigB64 {
				t.Fatalf("ed25519 signature mismatch for %s:\ngot:  %s\nwant: %s", vec.Name, gotSigB64, vec.ExpectedEd25519SigB64)
			}
			if !ed25519.Verify(pub, got, sig) {
				t.Fatalf("ed25519 verify failed for %s", vec.Name)
			}
		})
	}
}

func TestGoldenCanonicalErrorVectors(t *testing.T) {
	gv := loadGoldenVectors(t)
	for _, vec := range gv.CanonicalErrorVectors {
		t.Run("env_"+vec.Name, func(t *testing.T) {
			if _, err := CanonicalWriteBytes(vec.Envelope); err == nil {
				t.Fatalf("expected error for %s, got nil", vec.Name)
			}
		})
	}
	for _, vec := range gv.CanonicalRawPayloadErrorVectors {
		t.Run("raw_"+vec.Name, func(t *testing.T) {
			env := SignedWriteEnvelope{
				ReqID:     "req-err",
				MachineID: "m-1",
				Action:    ActionSendPrompt,
				IssuedAt:  1796220000,
				Nonce:     "nonce-err",
				Payload:   json.RawMessage(vec.RawJSON),
			}
			if _, err := CanonicalWriteBytes(env); err == nil {
				t.Fatalf("expected error for raw payload %s, got nil", vec.Name)
			}
		})
	}
}

func TestGoldenActionClassificationExhaustive(t *testing.T) {
	gv := loadGoldenVectors(t)

	// Parse all Action* and Event* string constants declared in internal/protocol/*.go.
	fset := token.NewFileSet()
	goActions := make(map[string]string)
	goEvents := make(map[string]string)
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		for _, decl := range file.Decls {
			gd, ok := decl.(*ast.GenDecl)
			if !ok || gd.Tok != token.CONST {
				continue
			}
			for _, spec := range gd.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for i, ident := range vs.Names {
					if i >= len(vs.Values) {
						continue
					}
					lit, ok := vs.Values[i].(*ast.BasicLit)
					if !ok || lit.Kind != token.STRING {
						continue
					}
					val, err := strconv.Unquote(lit.Value)
					if err != nil {
						continue
					}
					if strings.HasPrefix(ident.Name, "Action") {
						goActions[ident.Name] = val
					} else if strings.HasPrefix(ident.Name, "Event") {
						goEvents[ident.Name] = val
					}
				}
			}
		}
	}

	seenActions := make(map[string]bool, len(goActions))
	for _, a := range gv.ActionClassificationVectors.ControlWrites {
		if want, ok := goActions[a.Name]; !ok || want != a.Value {
			t.Errorf("control_write %s=%q does not match Go const %q (exists=%v)", a.Name, a.Value, want, ok)
		}
		if !IsControlWriteAction(a.Value) {
			t.Errorf("IsControlWriteAction(%q) = false, want true", a.Value)
		}
		seenActions[a.Name] = true
	}
	for _, a := range gv.ActionClassificationVectors.ReadOnlyActions {
		if want, ok := goActions[a.Name]; !ok || want != a.Value {
			t.Errorf("read_only_action %s=%q does not match Go const %q (exists=%v)", a.Name, a.Value, want, ok)
		}
		if IsControlWriteAction(a.Value) {
			t.Errorf("IsControlWriteAction(%q) = true, want false", a.Value)
		}
		seenActions[a.Name] = true
	}
	for name, val := range goActions {
		if !seenActions[name] {
			t.Errorf("Go action constant %s=%q is missing from testdata/golden_vectors.json", name, val)
		}
	}

	seenEvents := make(map[string]bool, len(goEvents))
	for _, ev := range gv.ActionClassificationVectors.Events {
		if want, ok := goEvents[ev.Name]; !ok || want != ev.Value {
			t.Errorf("event %s=%q does not match Go const %q (exists=%v)", ev.Name, ev.Value, want, ok)
		}
		if IsControlWriteAction(ev.Value) {
			t.Errorf("event %q must not be classified as control write", ev.Value)
		}
		seenEvents[ev.Name] = true
	}
	for name, val := range goEvents {
		if !seenEvents[name] {
			t.Errorf("Go event constant %s=%q is missing from testdata/golden_vectors.json", name, val)
		}
	}
}

func TestGoldenDTORoundtripVectors(t *testing.T) {
	gv := loadGoldenVectors(t)
	newTarget := func(typ string) any {
		switch typ {
		case "MachineInfo":
			return &MachineInfo{}
		case "SessionSummary":
			return &SessionSummary{}
		case "FileContentResponse":
			return &FileContentResponse{}
		case "TaskSummary":
			return &TaskSummary{}
		case "TaskHubDraftJob":
			return &TaskHubDraftJob{}
		case "NetworkAccelConfigView":
			return &NetworkAccelConfigView{}
		case "CLIAccountSummary":
			return &CLIAccountSummary{}
		case "CoworkerSummary":
			return &CoworkerSummary{}
		case "WorkroomSummary":
			return &WorkroomSummary{}
		case "WorkroomSchedule":
			return &WorkroomSchedule{}
		case "CoworkerGroup":
			return &CoworkerGroup{}
		default:
			return nil
		}
	}

	for _, vec := range gv.DTORoundtripVectors {
		t.Run(vec.Type, func(t *testing.T) {
			target := newTarget(vec.Type)
			if target == nil {
				t.Fatalf("unhandled golden DTO type %q", vec.Type)
			}
			if err := json.Unmarshal(vec.JSON, target); err != nil {
				t.Fatalf("unmarshal %s: %v", vec.Type, err)
			}
			remarshaled, err := json.Marshal(target)
			if err != nil {
				t.Fatalf("marshal %s: %v", vec.Type, err)
			}
			wantCanon, err := CanonicalPayloadBytes(vec.JSON)
			if err != nil {
				t.Fatalf("canonical want %s: %v", vec.Type, err)
			}
			gotCanon, err := CanonicalPayloadBytes(remarshaled)
			if err != nil {
				t.Fatalf("canonical got %s: %v", vec.Type, err)
			}
			if string(gotCanon) != string(wantCanon) {
				t.Fatalf("DTO roundtrip mismatch for %s:\ngot:  %s\nwant: %s", vec.Type, string(gotCanon), string(wantCanon))
			}
		})
	}
}
