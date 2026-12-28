package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestIsACPQuestionRequestClassification(t *testing.T) {
	tests := []struct {
		name     string
		title    string
		kind     string
		rawInput string
		want     bool
	}{
		{
			name:     "execute git commit mentioning interactive question",
			title:    `git commit -m "fix: surface interactive question replies"`,
			kind:     "execute",
			rawInput: `{"command":"git commit -m \"fix: surface interactive question replies\""}`,
			want:     false,
		},
		{
			name:     "execute actrl emit mentioning AskKindBotQuestion",
			title:    `actrl task emit --body "... AskKindBotQuestion ..."`,
			kind:     "execute",
			rawInput: `{"command":"actrl task emit --body \"... AskKindBotQuestion ...\""}`,
			want:     false,
		},
		{
			name:     "execute git grep ask_question",
			title:    "git grep ask_question",
			kind:     "execute",
			rawInput: `{"command":"git grep ask_question"}`,
			want:     false,
		},
		{
			name:     "execute even with ask_user_question title",
			title:    "AskUserQuestion",
			kind:     "execute",
			rawInput: `{"command":"go test -run TestAgyAskQuestion ./..."}`,
			want:     false,
		},
		{
			name:     "edit file named question_handler.go",
			title:    "Edit question_handler.go",
			kind:     "edit",
			rawInput: `{"path":"internal/question_handler.go"}`,
			want:     false,
		},
		{
			name:     "read file named ask_question_test.go",
			title:    "Read ask_question_test.go",
			kind:     "read",
			rawInput: `{"file_path":"internal/ask_question_test.go"}`,
			want:     false,
		},
		{
			name:     "search delete move think fetch never misclassified",
			title:    "search for request_user_input",
			kind:     "search",
			rawInput: `{"query":"request_user_input"}`,
			want:     false,
		},
		{
			name:     "delete kind mentioning question",
			title:    "delete question.tmp",
			kind:     "delete",
			rawInput: `{"path":"question.tmp"}`,
			want:     false,
		},
		{
			name:     "move kind mentioning question",
			title:    "move question.go",
			kind:     "move",
			rawInput: `{"path":"question.go"}`,
			want:     false,
		},
		{
			name:     "think kind mentioning question",
			title:    "thinking about question",
			kind:     "think",
			rawInput: `{}`,
			want:     false,
		},
		{
			name:     "fetch kind mentioning question",
			title:    "fetch https://example.com/questions",
			kind:     "fetch",
			rawInput: `{"url":"https://example.com/questions"}`,
			want:     false,
		},
		{
			name:     "other kind with shell command rawInput",
			title:    "ask_question",
			kind:     "other",
			rawInput: `{"CommandLine":"git grep ask_question"}`,
			want:     false,
		},
		{
			name:     "empty kind with TargetFile rawInput",
			title:    "ask_question",
			kind:     "",
			rawInput: `{"TargetFile":"/repo/question_handler.go"}`,
			want:     false,
		},
		{
			name:     "empty kind with AbsolutePath rawInput and question field",
			title:    "Read file",
			kind:     "",
			rawInput: `{"AbsolutePath":"/repo/question_handler.go","question":"ignored"}`,
			want:     false,
		},
		{
			name:     "other kind with arbitrary description containing question",
			title:    "Run command about interactive question handling",
			kind:     "other",
			rawInput: `{}`,
			want:     false,
		},
		{
			name:     "other kind with empty questions array",
			title:    "metadata tool",
			kind:     "other",
			rawInput: `{"questions":[]}`,
			want:     false,
		},
		{
			name:     "genuine ask_user_question kind with question payload",
			title:    "Ask User Question",
			kind:     "ask_user_question",
			rawInput: `{"question":"Pick option?"}`,
			want:     true,
		},
		{
			name:     "genuine questions array with other kind",
			title:    "Clarification",
			kind:     "other",
			rawInput: `{"questions":[{"question":"Proceed with migration?"}]}`,
			want:     true,
		},
		{
			name:     "genuine exact title ask_question with empty kind",
			title:    "ask_question",
			kind:     "",
			rawInput: `{}`,
			want:     true,
		},
		{
			name:     "genuine exact title requestUserInput with other kind",
			title:    "requestUserInput",
			kind:     "other",
			rawInput: ``,
			want:     true,
		},
		{
			name:     "genuine kind question without rawInput",
			title:    "Clarify requirement",
			kind:     "question",
			rawInput: ``,
			want:     true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := clidesc.IsInteractiveQuestion("agy", tc.title, tc.kind, json.RawMessage(tc.rawInput))
			if got != tc.want {
				t.Fatalf("IsInteractiveQuestion(agy, %q, %q, %s) = %v, want %v", tc.title, tc.kind, tc.rawInput, got, tc.want)
			}
		})
	}
}

func TestACPDriverQuestionFalsePositiveAndRealQuestionHandling(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy"})
	var (
		cbMu        sync.Mutex
		approved    []string
		requested   []protocol.PendingInteraction
		requestedCh = make(chan protocol.PendingInteraction, 8)
	)
	drv.SetCallbacks(DriverCallbacks{
		OnAutoApproved: func(_ SessionKey, title, _ string) {
			cbMu.Lock()
			approved = append(approved, title)
			cbMu.Unlock()
		},
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			cbMu.Lock()
			requested = append(requested, item)
			cbMu.Unlock()
			requestedCh <- item
		},
	})
	drv.mu.Lock()
	drv.sessions["s-ww"] = &acpSessionMeta{
		sessionID:        "s-ww",
		permissionMode:   "default",
		autoApproveTools: true,
	}
	drv.mu.Unlock()

	makeParams := func(sessionID, title, kind string, rawInput map[string]any) json.RawMessage {
		rawIn, _ := json.Marshal(rawInput)
		p, _ := json.Marshal(map[string]any{
			"sessionId": sessionID,
			"toolCall": map[string]any{
				"toolCallId": "tc-1",
				"title":      title,
				"kind":       kind,
				"rawInput":   json.RawMessage(rawIn),
			},
			"options": []map[string]any{
				{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
				{"optionId": "reject_once", "name": "Reject once", "kind": "reject_once"},
			},
		})
		return p
	}

	// 1. workspace-write auto-approves shell & file tools mentioning question / ask_question / AskKindBotQuestion.
	wwCases := []struct {
		title    string
		kind     string
		rawInput map[string]any
	}{
		{
			title:    `git commit -m "fix: handle interactive question and AskKindBotQuestion"`,
			kind:     "execute",
			rawInput: map[string]any{"command": `git commit -m "fix: handle interactive question and AskKindBotQuestion"`},
		},
		{
			title:    `actrl task emit --type code.review --body "Verify AskUserQuestion and request_user_input"`,
			kind:     "execute",
			rawInput: map[string]any{"command": `actrl task emit --type code.review --body "Verify AskUserQuestion and request_user_input"`},
		},
		{
			title:    "git grep ask_question",
			kind:     "execute",
			rawInput: map[string]any{"command": "git grep ask_question"},
		},
		{
			title:    "edit question_handler.go",
			kind:     "edit",
			rawInput: map[string]any{"path": "internal/question_handler.go"},
		},
	}
	for _, tc := range wwCases {
		res, err := drv.handleServerRequest(context.Background(), "session/request_permission", makeParams("s-ww", tc.title, tc.kind, tc.rawInput))
		if err != nil {
			t.Fatalf("workspace-write handleServerRequest(%q) err: %v", tc.title, err)
		}
		out := res.(map[string]any)["outcome"].(map[string]any)
		if out["optionId"] != "allow_once" {
			t.Fatalf("expected workspace-write auto-approve for %q, got %+v", tc.title, out)
		}
	}

	cbMu.Lock()
	if len(requested) != 0 {
		t.Fatalf("expected zero blocking interactions for non-question tool calls, got %+v", requested)
	}
	cbMu.Unlock()

	// 2. Genuine interactive questions MUST still block for user input even with autoApproveTools=true.
	realQuestions := []struct {
		name      string
		sessionID string
		title     string
		kind      string
		rawInput  map[string]any
	}{
		{
			name:      "questions array in workspace-write",
			sessionID: "s-ww",
			title:     "Clarification",
			kind:      "other",
			rawInput:  map[string]any{"questions": []map[string]any{{"question": "Which branch?"}}},
		},
		{
			name:      "exact title ask_question with empty kind in workspace-write",
			sessionID: "s-ww",
			title:     "ask_question",
			kind:      "",
			rawInput:  map[string]any{},
		},
		{
			name:      "ask_user_question kind in workspace-write",
			sessionID: "s-ww",
			title:     "Ask User Question",
			kind:      "ask_user_question",
			rawInput:  map[string]any{"question": "Confirm scope?"},
		},
	}
	for _, tc := range realQuestions {
		t.Run(tc.name, func(t *testing.T) {
			qCtx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() {
				defer close(done)
				_, _ = drv.handleServerRequest(qCtx, "session/request_permission", makeParams(tc.sessionID, tc.title, tc.kind, tc.rawInput))
			}()
			select {
			case item := <-requestedCh:
				cancel()
				<-done
				if item.Kind != "question" {
					t.Fatalf("expected PendingInteraction kind=question, got %+v", item)
				}
			case <-time.After(2 * time.Second):
				cancel()
				<-done
				t.Fatalf("timed out waiting for genuine interactive question %q to block", tc.name)
			}
		})
	}
}

func TestACPElicitationSchemaParsingAndEncoding(t *testing.T) {
	t.Run("single-select oneOf and enum/enumNames, multi-select, free-text, and non-nil options JSON", func(t *testing.T) {
		schema := &acpElicitationSchema{
			Type: "object",
			Properties: map[string]acpElicitProperty{
				"q1": {
					Type:        "string",
					Title:       "Storage",
					Description: "Choose storage backend",
					OneOf: []acpElicitEnumOption{
						{Const: "sqlite", Title: "SQLite", Description: "Local file"},
						{Const: "pg", Title: "Postgres"},
					},
				},
				"q2": {
					Type:      "string",
					Title:     "Pick environment?",
					Enum:      []string{"dev", "prod"},
					EnumNames: []string{"Development", "Production"},
				},
				"q3": {
					Type:        "array",
					Title:       "Features",
					Description: "Choose all that apply",
					Items: &acpElicitItemsSchema{
						Type:      "string",
						Enum:      []string{"tls", "metrics", "audit"},
						EnumNames: []string{"TLS", "Metrics"},
					},
				},
				"q10": {
					Type:        "string",
					Title:       "Extra context",
					Description: "Free-form notes",
				},
			},
		}

		parsed := parseACPElicitationForm("Answer questions", schema)
		if len(parsed.questions) != 4 {
			t.Fatalf("expected 4 questions, got %d: %+v", len(parsed.questions), parsed.questions)
		}
		// Natural numeric order without propertyOrdering: q1, q2, q3, q10 (NOT q1, q10, q2, q3).
		gotOrder := []string{parsed.questions[0].ID, parsed.questions[1].ID, parsed.questions[2].ID, parsed.questions[3].ID}
		wantOrder := []string{"q1", "q2", "q3", "q10"}
		for i := range wantOrder {
			if gotOrder[i] != wantOrder[i] {
				t.Fatalf("unexpected natural order: got %v want %v", gotOrder, wantOrder)
			}
		}

		// q1: single-select oneOf
		q1 := parsed.questions[0]
		if q1.Header != "Storage" || q1.Prompt != "Choose storage backend" || q1.MultiSelect || q1.AllowCustomText {
			t.Fatalf("unexpected q1: %+v", q1)
		}
		if len(q1.Options) != 2 || q1.Options[0].ID != "sqlite" || q1.Options[0].Label != "SQLite" || q1.Options[0].Description != "Local file" {
			t.Fatalf("unexpected q1 options: %+v", q1.Options)
		}

		// q2: single-select enum + enumNames
		q2 := parsed.questions[1]
		if q2.Header != "" || q2.Prompt != "Pick environment?" || len(q2.Options) != 2 || q2.Options[1].Label != "Production" {
			t.Fatalf("unexpected q2: %+v", q2)
		}

		// q3: multi-select array items enum + partial enumNames fallback
		q3 := parsed.questions[2]
		if !q3.MultiSelect || q3.AllowCustomText || len(q3.Options) != 3 || q3.Options[2].Label != "audit" {
			t.Fatalf("unexpected q3: %+v", q3)
		}

		// q10: free-text must serialize options as [] (never null) for InteractionCard
		q10 := parsed.questions[3]
		if !q10.AllowCustomText || q10.Options == nil || len(q10.Options) != 0 {
			t.Fatalf("unexpected q10: %+v", q10)
		}
		rawQ10, err := json.Marshal(q10)
		if err != nil || !strings.Contains(string(rawQ10), `"options":[]`) {
			t.Fatalf("expected non-null empty options JSON for free-text question, got %s (err=%v)", rawQ10, err)
		}

		// Encode partial accept response: omit empty q2 so enum validation never fails on "".
		res := encodeACPElicitationResponse(parsed, InteractionResponse{
			Answers: map[string][]string{
				"q1": {"sqlite"},
				"q3": {"tls", "audit", "tls"},
			},
			CustomTexts: map[string]string{
				"q10": "  keep it simple  ",
			},
		})
		if res["action"] != "accept" {
			t.Fatalf("expected accept action, got %+v", res)
		}
		content := res["content"].(map[string]any)
		if content["q1"] != "sqlite" {
			t.Fatalf("expected q1=sqlite, got %+v", content)
		}
		if _, hasQ2 := content["q2"]; hasQ2 {
			t.Fatalf("expected omitted optional enum key q2, got %+v", content)
		}
		q3Vals, ok := content["q3"].([]string)
		if !ok || len(q3Vals) != 2 || q3Vals[0] != "tls" || q3Vals[1] != "audit" {
			t.Fatalf("expected deduplicated q3 []string{tls, audit}, got %#v", content["q3"])
		}
		if content["q10"] != "keep it simple" {
			t.Fatalf("expected trimmed q10 text, got %#v", content["q10"])
		}

		// Explicit cancel and decline decisions.
		cancelRes := encodeACPElicitationResponse(parsed, InteractionResponse{Decision: "cancel"})
		if cancelRes["action"] != "cancel" || cancelRes["content"] != nil {
			t.Fatalf("expected clean cancel result, got %+v", cancelRes)
		}
		declineRes := encodeACPElicitationResponse(parsed, InteractionResponse{Decision: "decline"})
		if declineRes["action"] != "decline" || declineRes["content"] != nil {
			t.Fatalf("expected clean decline result, got %+v", declineRes)
		}
	})

	t.Run("paired select and write-in folding (single-select, multi-select, reversed order, and non-folding unrelated fields)", func(t *testing.T) {
		schema := &acpElicitationSchema{
			Type: "object",
			Properties: map[string]acpElicitProperty{
				// Deliberately reversed order without propertyOrdering (q0_other sorts before q0_select)
				"q0_other": {
					Type:  "string",
					Title: "Other choice",
				},
				"q0_select": {
					Type:        "string",
					Title:       "Framework",
					Description: "Which framework?",
					OneOf: []acpElicitEnumOption{
						{Const: "react", Title: "React"},
						{Const: "vue", Title: "Vue"},
					},
				},
				"q1_select": {
					Type:  "array",
					Title: "Targets",
					Items: &acpElicitItemsSchema{
						Type: "string",
						OneOf: []acpElicitEnumOption{
							{Const: "linux", Title: "Linux"},
							{Const: "darwin", Title: "macOS"},
						},
					},
				},
				"q1_write_in": {
					Type:  "string",
					Title: "Custom target",
				},
				// Unrelated free-text field must NOT be folded with any select field.
				"project_name": {
					Type:  "string",
					Title: "Project name",
				},
			},
		}

		parsed := parseACPElicitationForm("Configure project", schema)
		if len(parsed.questions) != 3 {
			t.Fatalf("expected 3 folded questions (project_name, q0_select, q1_select), got %d: %+v", len(parsed.questions), parsed.questions)
		}
		if parsed.questions[0].ID != "project_name" || !parsed.questions[0].AllowCustomText || len(parsed.questions[0].Options) != 0 {
			t.Fatalf("expected unrelated project_name preserved as standalone free-text, got %+v", parsed.questions[0])
		}
		if parsed.questions[1].ID != "q0_select" || !parsed.questions[1].AllowCustomText || parsed.questions[1].MultiSelect {
			t.Fatalf("expected q0_select folded with AllowCustomText=true, got %+v", parsed.questions[1])
		}
		if parsed.questions[2].ID != "q1_select" || !parsed.questions[2].AllowCustomText || !parsed.questions[2].MultiSelect {
			t.Fatalf("expected q1_select folded with MultiSelect=true AllowCustomText=true, got %+v", parsed.questions[2])
		}

		// 1. Custom write-in only for q0_select (omits q0_select so enum validation never fails),
		//    multi-select option only for q1_select (omits q1_write_in).
		res1 := encodeACPElicitationResponse(parsed, InteractionResponse{
			Answers: map[string][]string{
				"q1_select": {"linux", "darwin"},
			},
			CustomTexts: map[string]string{
				"q0_select":    "Svelte",
				"project_name": "actrls-demo",
			},
		})
		c1 := res1["content"].(map[string]any)
		if _, hasSel := c1["q0_select"]; hasSel {
			t.Fatalf("expected q0_select omitted when only custom text provided, got %+v", c1)
		}
		if c1["q0_other"] != "Svelte" {
			t.Fatalf("expected q0_other=Svelte, got %+v", c1)
		}
		if _, hasWI := c1["q1_write_in"]; hasWI {
			t.Fatalf("expected q1_write_in omitted when empty, got %+v", c1)
		}
		q1Vals := c1["q1_select"].([]string)
		if len(q1Vals) != 2 || q1Vals[0] != "linux" || q1Vals[1] != "darwin" {
			t.Fatalf("expected q1_select=[linux darwin], got %#v", c1["q1_select"])
		}
		if c1["project_name"] != "actrls-demo" {
			t.Fatalf("expected project_name=actrls-demo, got %+v", c1)
		}

		// 2. Both option and custom text provided on q0_select and q1_select.
		res2 := encodeACPElicitationResponse(parsed, InteractionResponse{
			Answers: map[string][]string{
				"q0_select": {"react"},
				"q1_select": {"linux"},
			},
			CustomTexts: map[string]string{
				"q0_select": "with Vite",
				"q1_select": "freebsd",
			},
		})
		c2 := res2["content"].(map[string]any)
		if c2["q0_select"] != "react" || c2["q0_other"] != "with Vite" || c2["q1_write_in"] != "freebsd" {
			t.Fatalf("expected both select and write-in keys populated, got %+v", c2)
		}
	})

	t.Run("propertyOrdering precedence, single-select generic other pair, and required sentinel option", func(t *testing.T) {
		schema := &acpElicitationSchema{
			Type: "object",
			Properties: map[string]acpElicitProperty{
				"alpha": {Type: "string", Title: "Alpha"},
				"zeta":  {Type: "boolean", Title: "Confirm"},
				"count": {Type: "integer", Title: "Retries"},
				"ratio": {Type: "number", Title: "Ratio"},
			},
			PropertyOrdering: []string{"zeta", "alpha"},
		}
		parsed := parseACPElicitationForm("Ordered form", schema)
		gotIDs := []string{parsed.questions[0].ID, parsed.questions[1].ID, parsed.questions[2].ID, parsed.questions[3].ID}
		wantIDs := []string{"zeta", "alpha", "count", "ratio"}
		for i := range wantIDs {
			if gotIDs[i] != wantIDs[i] {
				t.Fatalf("expected propertyOrdering then natural fallback %v, got %v", wantIDs, gotIDs)
			}
		}
		res := encodeACPElicitationResponse(parsed, InteractionResponse{
			Answers:     map[string][]string{"zeta": {"true"}},
			CustomTexts: map[string]string{"alpha": "ok", "count": "3", "ratio": "0.75"},
		})
		c := res["content"].(map[string]any)
		if c["zeta"] != true || c["alpha"] != "ok" || c["count"] != int64(3) || c["ratio"] != 0.75 {
			t.Fatalf("unexpected typed content encoding: %#v", c)
		}

		// Required select field with __other__ sentinel paired with generic "other" key.
		sentinelSchema := &acpElicitationSchema{
			Type: "object",
			Properties: map[string]acpElicitProperty{
				"choice": {
					Type:  "string",
					Title: "Pick one",
					OneOf: []acpElicitEnumOption{
						{Const: "a", Title: "A"},
						{Const: "__other__", Title: "Other"},
					},
				},
				"other": {Type: "string", Title: "Write in"},
			},
			Required: []string{"choice"},
		}
		sp := parseACPElicitationForm("Single choice", sentinelSchema)
		if len(sp.questions) != 1 || !sp.questions[0].AllowCustomText {
			t.Fatalf("expected generic other folded into single select, got %+v", sp.questions)
		}
		sRes := encodeACPElicitationResponse(sp, InteractionResponse{
			CustomTexts: map[string]string{"choice": "custom val"},
		})
		sc := sRes["content"].(map[string]any)
		if sc["choice"] != "__other__" || sc["other"] != "custom val" {
			t.Fatalf("expected required sentinel option + write-in populated, got %+v", sc)
		}
	})
}

func TestACPElicitationNeverAutoAnsweredAndGuards(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy"})
	defer drv.Shutdown(context.Background())

	var (
		cbMu        sync.Mutex
		autoCount   int
		requestedCh = make(chan protocol.PendingInteraction, 16)
		resolvedCh  = make(chan string, 16)
	)
	drv.SetCallbacks(DriverCallbacks{
		OnAutoApproved: func(_ SessionKey, _, _ string) {
			cbMu.Lock()
			autoCount++
			cbMu.Unlock()
		},
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			requestedCh <- item
		},
		OnInteractionResolved: func(_ SessionKey, interactionID string) {
			resolvedCh <- interactionID
		},
	})

	drv.mu.Lock()
	drv.sessions["s-full"] = &acpSessionMeta{
		sessionID:      "s-full",
		permissionMode: "full-access",
		allowFull:      true,
		activeTurn:     true,
		turnID:         "t-full",
	}
	drv.sessions["s-auto"] = &acpSessionMeta{
		sessionID:        "s-auto",
		permissionMode:   "default",
		autoApproveTools: true,
		toolApprovalMode: ToolApprovalAll,
		activeTurn:       true,
		turnID:           "t-auto",
	}
	drv.sessions["s-def"] = &acpSessionMeta{
		sessionID:      "s-def",
		permissionMode: "default",
		activeTurn:     true,
		turnID:         "t-def",
	}
	drv.sessions["s-cancel"] = &acpSessionMeta{
		sessionID:       "s-cancel",
		activeTurn:      true,
		turnID:          "t-1",
		cancelledTurnID: "t-1",
	}
	drv.sessions["s-idle"] = &acpSessionMeta{
		sessionID:  "s-idle",
		activeTurn: false,
		turnID:     "t-0",
	}
	drv.mu.Unlock()

	makeElicitParams := func(sid, mode string) json.RawMessage {
		raw, _ := json.Marshal(map[string]any{
			"sessionId": sid,
			"mode":      mode,
			"message":   "Which path should we take?",
			"requestedSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"choice": map[string]any{
						"type":  "string",
						"title": "Approach",
						"oneOf": []map[string]any{
							{"const": "fast", "title": "Fast"},
							{"const": "safe", "title": "Safe"},
						},
					},
				},
			},
		})
		return raw
	}

	// 1. Non-form mode ("url") is rejected cleanly with decline without blocking or emitting interaction.
	urlRes, urlErr := drv.handleServerRequest(context.Background(), "elicitation/create", makeElicitParams("s-full", "url"))
	if urlErr != nil {
		t.Fatalf("url elicitation returned unexpected error: %v", urlErr)
	}
	if urlRes.(map[string]any)["action"] != "decline" {
		t.Fatalf("expected action=decline for url mode, got %+v", urlRes)
	}

	// 2. Cancelled, idle, and missing sessions return action=cancel immediately without blocking.
	for _, sid := range []string{"s-cancel", "s-idle", "s-missing"} {
		res, err := drv.handleServerRequest(context.Background(), "elicitation/create", makeElicitParams(sid, "form"))
		if err != nil {
			t.Fatalf("elicitation(%s) unexpected error: %v", sid, err)
		}
		if res.(map[string]any)["action"] != "cancel" {
			t.Fatalf("expected action=cancel for %s, got %+v", sid, res)
		}
	}

	// 3. Never auto-answered under full-access, autoApproveTools, or default;
	//    test CancelTurn, CloseSession, and context cancellation each returning cancel + resolving interaction.
	cases := []struct {
		name      string
		sessionID string
		cancelFn  func(ctxCancel context.CancelFunc)
	}{
		{
			name:      "full-access cancelled via context cancel",
			sessionID: "s-full",
			cancelFn:  func(ctxCancel context.CancelFunc) { ctxCancel() },
		},
		{
			name:      "autoApproveTools cancelled via CancelTurn",
			sessionID: "s-auto",
			cancelFn:  func(_ context.CancelFunc) { _ = drv.CancelTurn(context.Background(), "s-auto") },
		},
		{
			name:      "default cancelled via CloseSession",
			sessionID: "s-def",
			cancelFn:  func(_ context.CancelFunc) { _ = drv.CloseSession(context.Background(), "s-def") },
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reqCtx, reqCancel := context.WithCancel(context.Background())
			defer reqCancel()
			resCh := make(chan any, 1)
			errCh := make(chan error, 1)
			go func() {
				r, err := drv.handleServerRequest(reqCtx, "elicitation/create", makeElicitParams(tc.sessionID, "form"))
				errCh <- err
				resCh <- r
			}()

			var pending protocol.PendingInteraction
			select {
			case pending = <-requestedCh:
			case <-time.After(2 * time.Second):
				t.Fatalf("expected elicitation/create to block for Owner input in %s", tc.name)
			}
			if pending.Kind != "question" || !strings.HasPrefix(pending.InteractionID, "int-") {
				t.Fatalf("unexpected pending elicitation interaction: %+v", pending)
			}
			drv.mu.Lock()
			pr := drv.pending[pending.InteractionID]
			drv.mu.Unlock()
			if pr == nil || pr.kind != acpPendingElicitation || pr.elicit == nil {
				t.Fatalf("expected elicitation metadata recorded on pending request, got %+v", pr)
			}

			tc.cancelFn(reqCancel)

			select {
			case err := <-errCh:
				if err != nil {
					t.Fatalf("unexpected error on cancel: %v", err)
				}
				res := <-resCh
				if res.(map[string]any)["action"] != "cancel" {
					t.Fatalf("expected action=cancel after %s, got %+v", tc.name, res)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for elicitation handler to return after %s", tc.name)
			}

			select {
			case resolvedID := <-resolvedCh:
				if resolvedID != pending.InteractionID {
					t.Fatalf("expected resolved interaction %q, got %q", pending.InteractionID, resolvedID)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("expected OnInteractionResolved after %s", tc.name)
			}

			drv.mu.Lock()
			_, stillPending := drv.pending[pending.InteractionID]
			drv.mu.Unlock()
			if stillPending {
				t.Fatalf("expected pending interaction %q cleaned up", pending.InteractionID)
			}
		})
	}

	cbMu.Lock()
	if autoCount != 0 {
		t.Fatalf("elicitation/create must never invoke OnAutoApproved, got %d", autoCount)
	}
	cbMu.Unlock()
}

func TestACPDriverElicitationEndToEndWithFakeServer(t *testing.T) {
	initLog := filepath.Join(t.TempDir(), "acp-init.jsonl")
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:     "agy",
		DefaultBinary: os.Args[0],
		ACPArgs:       []string{"-test.run=^TestHelperACPServer$"},
		ExtraEnv:      []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy", "ACP_INIT_LOG=" + initLog},
	})
	defer drv.Shutdown(context.Background())

	var mu sync.Mutex
	var deltas []string
	reqCh := make(chan protocol.PendingInteraction, 4)
	doneCh := make(chan error, 4)

	drv.SetCallbacks(DriverCallbacks{
		OnContentDelta: func(_ SessionKey, _, _ string, delta string) {
			mu.Lock()
			deltas = append(deltas, delta)
			mu.Unlock()
		},
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			reqCh <- item
		},
		OnTurnFinished: func(_ SessionKey, outcome protocol.TurnOutcome) {
			if outcome.Error != "" {
				doneCh <- errors.New(outcome.Error)
			} else {
				doneCh <- nil
			}
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	full := "full-access"
	policy := config.CLIPolicy{AllowFullAccess: true}

	snap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		ProjectPath: "/tmp",
		CreateNew:   true,
		Patch:       ConfigPatch{PermissionMode: &full},
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}

	// 1. Verify initialize advertised clientCapabilities.elicitation.form (and NOT url).
	rawInit, err := os.ReadFile(initLog)
	if err != nil {
		t.Fatalf("read init log: %v", err)
	}
	var initPayload map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(rawInit))), &initPayload); err != nil {
		t.Fatalf("unmarshal init params: %v (%s)", err, rawInit)
	}
	clientCaps, _ := initPayload["clientCapabilities"].(map[string]any)
	elicitCaps, _ := clientCaps["elicitation"].(map[string]any)
	if elicitCaps == nil {
		t.Fatalf("expected clientCapabilities.elicitation in initialize, got %+v", initPayload)
	}
	if _, hasForm := elicitCaps["form"]; !hasForm {
		t.Fatalf("expected clientCapabilities.elicitation.form advertised, got %+v", elicitCaps)
	}
	if _, hasURL := elicitCaps["url"]; hasURL {
		t.Fatalf("must NOT advertise clientCapabilities.elicitation.url, got %+v", elicitCaps)
	}

	// 2. Even in full-access, elicitation/create (form) prompts Owner and folds paired select+write-in fields.
	if err := drv.SendPrompt(ctx, snap.SessionID, PromptInput{Text: "please need_elicitation"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt need_elicitation: %v", err)
	}

	var pending protocol.PendingInteraction
	select {
	case pending = <-reqCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for ACP elicitation PendingInteraction")
	}
	if pending.Kind != "question" || !strings.HasPrefix(pending.InteractionID, "int-") {
		t.Fatalf("unexpected pending interaction: %+v", pending)
	}
	if pending.Title != "Please clarify your preferences" {
		t.Fatalf("unexpected title: %q", pending.Title)
	}
	if len(pending.Questions) != 3 {
		t.Fatalf("expected 3 folded questions (q0_select, q1_select, q2_notes), got %d: %+v", len(pending.Questions), pending.Questions)
	}
	if pending.Questions[0].ID != "q0_select" || !pending.Questions[0].AllowCustomText || pending.Questions[0].MultiSelect {
		t.Fatalf("unexpected q0: %+v", pending.Questions[0])
	}
	if pending.Questions[1].ID != "q1_select" || !pending.Questions[1].AllowCustomText || !pending.Questions[1].MultiSelect {
		t.Fatalf("unexpected q1: %+v", pending.Questions[1])
	}
	if pending.Questions[2].ID != "q2_notes" || !pending.Questions[2].AllowCustomText || len(pending.Questions[2].Options) != 0 {
		t.Fatalf("unexpected q2: %+v", pending.Questions[2])
	}

	// Submit custom text for q0 (leaving select empty), multi-select options for q1, and free-text for q2.
	if err := drv.RespondInteraction(ctx, snap.SessionID, InteractionResponse{
		InteractionID: pending.InteractionID,
		Answers: map[string][]string{
			"q1_select": {"auth", "metrics"},
		},
		CustomTexts: map[string]string{
			"q0_select": "DuckDB",
			"q2_notes":  "ship fast",
		},
	}); err != nil {
		t.Fatalf("RespondInteraction: %v", err)
	}

	select {
	case turnErr := <-doneCh:
		if turnErr != nil {
			t.Fatalf("elicitation turn failed: %v", turnErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for elicitation turn finish")
	}

	mu.Lock()
	joined := strings.Join(deltas, "")
	deltas = nil
	mu.Unlock()
	if !strings.HasPrefix(joined, "elicit=") {
		t.Fatalf("expected echoed elicitation result, got %q", joined)
	}
	var echoed struct {
		Action  string         `json:"action"`
		Content map[string]any `json:"content"`
	}
	if err := json.Unmarshal([]byte(strings.TrimPrefix(joined, "elicit=")), &echoed); err != nil {
		t.Fatalf("unmarshal echoed elicitation result: %v (%q)", err, joined)
	}
	if echoed.Action != "accept" {
		t.Fatalf("expected action=accept, got %+v", echoed)
	}
	if _, hasQ0Sel := echoed.Content["q0_select"]; hasQ0Sel {
		t.Fatalf("expected empty optional q0_select omitted, got %+v", echoed.Content)
	}
	if echoed.Content["q0_write_in"] != "DuckDB" || echoed.Content["q2_notes"] != "ship fast" {
		t.Fatalf("unexpected content fields: %+v", echoed.Content)
	}
	if _, hasQ1WI := echoed.Content["q1_write_in"]; hasQ1WI {
		t.Fatalf("expected empty optional q1_write_in omitted, got %+v", echoed.Content)
	}
	q1Any, _ := echoed.Content["q1_select"].([]any)
	if len(q1Any) != 2 || q1Any[0] != "auth" || q1Any[1] != "metrics" {
		t.Fatalf("expected q1_select=[auth metrics], got %#v", echoed.Content["q1_select"])
	}

	// 3. Non-form ("url") elicitation is immediately declined without prompting.
	if err := drv.SendPrompt(ctx, snap.SessionID, PromptInput{Text: "please need_elicitation_url"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt need_elicitation_url: %v", err)
	}
	select {
	case unexpected := <-reqCh:
		t.Fatalf("expected url elicitation rejected without PendingInteraction, got %+v", unexpected)
	case turnErr := <-doneCh:
		if turnErr != nil {
			t.Fatalf("url elicitation turn failed: %v", turnErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for url elicitation turn finish")
	}
	mu.Lock()
	joinedURL := strings.Join(deltas, "")
	mu.Unlock()
	if !strings.Contains(joinedURL, `"action":"decline"`) {
		t.Fatalf("expected action=decline echoed for url elicitation, got %q", joinedURL)
	}
}

func TestACPPermissionDecisionsAndOptionScopes(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy"})
	var mu sync.Mutex
	var decisions []PermissionDecision
	var interactions []protocol.PendingInteraction
	drv.SetCallbacks(DriverCallbacks{
		OnPermissionDecision: func(_ SessionKey, dec PermissionDecision) {
			mu.Lock()
			decisions = append(decisions, dec)
			mu.Unlock()
		},
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			mu.Lock()
			interactions = append(interactions, item)
			mu.Unlock()
		},
	})
	drv.mu.Lock()
	drv.sessions["s-auto"] = &acpSessionMeta{sessionID: "s-auto", autoApproveTools: true, activeTurn: true, turnID: "t1"}
	drv.sessions["s-ask"] = &acpSessionMeta{sessionID: "s-ask", permissionMode: "default", activeTurn: true, turnID: "t2"}
	drv.sessions["s-cancel"] = &acpSessionMeta{sessionID: "s-cancel", activeTurn: true, turnID: "t3", cancelledTurnID: "t3"}
	drv.mu.Unlock()

	makeReq := func(sid, title, kind string) json.RawMessage {
		raw, _ := json.Marshal(map[string]any{
			"sessionId": sid,
			"toolCall": map[string]any{
				"toolCallId": "tc-1",
				"title":      title,
				"kind":       kind,
				"rawInput":   map[string]any{"command": "echo hi"},
			},
			"options": []map[string]any{
				{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
				{"optionId": "allow_always", "name": "Allow always", "kind": "allow_always"},
				{"optionId": "reject_once", "name": "Reject", "kind": "reject_once"},
			},
		})
		return raw
	}

	// 1. auto_approved
	if _, err := drv.handleServerRequest(context.Background(), "session/request_permission", makeReq("s-auto", "Run echo", "execute")); err != nil {
		t.Fatalf("auto_approved err: %v", err)
	}
	// 2. cancelled (already-cancelled turn)
	if _, err := drv.handleServerRequest(context.Background(), "session/request_permission", makeReq("s-cancel", "Cancelled tool", "execute")); err != nil {
		t.Fatalf("cancelled err: %v", err)
	}
	// 3. escalated -> then cancelled via ctx cancel, verifying InteractionOption.Scope
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = drv.handleServerRequest(ctx, "session/request_permission", makeReq("s-ask", "Edit file", "edit"))
	}()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(interactions)
		mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done

	mu.Lock()
	defer mu.Unlock()
	if len(interactions) != 1 {
		t.Fatalf("expected 1 escalated interaction, got %d", len(interactions))
	}
	opts := interactions[0].Options
	if len(opts) != 3 || opts[0].Scope != "once" || opts[1].Scope != "session" || opts[2].Scope != "reject" {
		t.Fatalf("expected InteractionOption.Scope once/session/reject, got %+v", opts)
	}
	var sawAuto, sawTurnCancel, sawEscalated, sawCtxCancel bool
	for _, d := range decisions {
		switch {
		case d.Verdict == "auto_approved" && d.OptionID == "allow_once" && d.ToolTitle == "Run echo":
			sawAuto = true
		case d.Verdict == "cancelled" && d.Reason == "turn_cancelled":
			sawTurnCancel = true
		case d.Verdict == "escalated" && d.ToolTitle == "Edit file":
			sawEscalated = true
		case d.Verdict == "cancelled" && d.Reason == "context_cancelled":
			sawCtxCancel = true
		}
	}
	if !sawAuto || !sawTurnCancel || !sawEscalated || !sawCtxCancel {
		t.Fatalf("missing expected permission decisions; got %+v", decisions)
	}
}
