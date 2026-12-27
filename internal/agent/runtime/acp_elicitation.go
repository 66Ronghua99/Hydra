package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type acpElicitationParams struct {
	SessionID       string                `json:"sessionId"`
	SessionIDSnake  string                `json:"session_id"`
	ToolCallID      string                `json:"toolCallId"`
	Mode            string                `json:"mode"`
	Message         string                `json:"message"`
	RequestedSchema *acpElicitationSchema `json:"requestedSchema"`
}

type acpElicitationSchema struct {
	Type             string                       `json:"type"`
	Properties       map[string]acpElicitProperty `json:"properties"`
	Required         []string                     `json:"required"`
	PropertyOrdering []string                     `json:"propertyOrdering"`
}

type acpElicitEnumOption struct {
	Const       string `json:"const"`
	Title       string `json:"title"`
	Description string `json:"description"`
}

type acpElicitItemsSchema struct {
	Type      string                `json:"type"`
	Enum      []string              `json:"enum"`
	EnumNames []string              `json:"enumNames"`
	OneOf     []acpElicitEnumOption `json:"oneOf"`
	AnyOf     []acpElicitEnumOption `json:"anyOf"`
}

type acpElicitProperty struct {
	Type        string                `json:"type"`
	Title       string                `json:"title"`
	Description string                `json:"description"`
	Enum        []string              `json:"enum"`
	EnumNames   []string              `json:"enumNames"`
	OneOf       []acpElicitEnumOption `json:"oneOf"`
	AnyOf       []acpElicitEnumOption `json:"anyOf"`
	Items       *acpElicitItemsSchema `json:"items"`
	Default     any                   `json:"default"`
}

type acpElicitFieldKind int

const (
	acpElicitFieldFreeText acpElicitFieldKind = iota
	acpElicitFieldSingleSelect
	acpElicitFieldMultiSelect
	acpElicitFieldBoolean
	acpElicitFieldInteger
	acpElicitFieldNumber
	acpElicitFieldStringArray
)

type acpElicitField struct {
	questionID      string
	kind            acpElicitFieldKind
	selectKey       string
	writeInKey      string
	selectRequired  bool
	writeInRequired bool
	validOptions    map[string]struct{}
	otherSentinel   string
}

type acpParsedElicitation struct {
	questions []protocol.InteractionQuestion
	fields    []acpElicitField
}

func (d *ACPDriver) handleElicitationRequest(ctx context.Context, params json.RawMessage) (any, error) {
	var req acpElicitationParams
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, &JSONRPCError{
			Code:    -32602,
			Message: fmt.Sprintf("invalid elicitation/create params: %v", err),
		}
	}

	// Only form mode is advertised and supported; reject url or unknown modes cleanly without blocking.
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode != "" && mode != "form" {
		return map[string]any{"action": "decline"}, nil
	}
	if req.RequestedSchema != nil {
		if st := strings.ToLower(strings.TrimSpace(req.RequestedSchema.Type)); st != "" && st != "object" {
			return nil, &JSONRPCError{
				Code:    -32602,
				Message: fmt.Sprintf("unsupported elicitation requestedSchema.type %q", req.RequestedSchema.Type),
			}
		}
	}

	sessionID := strings.TrimSpace(firstNonEmpty(req.SessionID, req.SessionIDSnake))
	parsed := parseACPElicitationForm(req.Message, req.RequestedSchema)

	interactionID := DeterministicInteractionID(d.opts.AgentType, sessionID, serverRequestIDFromContext(ctx))
	ch := make(chan InteractionResponse, 1)

	// Never auto-answer elicitation/create under any permission or tool-approval mode.
	d.mu.Lock()
	cur := d.sessions[sessionID]
	cb := d.cb
	if cur == nil || (cur.cancelledTurnID != "" && cur.cancelledTurnID == cur.turnID) || (!cur.activeTurn && cur.turnID != "") {
		d.mu.Unlock()
		return map[string]any{"action": "cancel"}, nil
	}
	if cur.toolApprovalMode == ToolApprovalDeny {
		d.mu.Unlock()
		if cb.OnPermissionDecision != nil {
			title, _ := deriveElicitationTitleAndSummary(req.Message, parsed.questions)
			cb.OnPermissionDecision(SessionKey{AgentType: d.opts.AgentType, SessionID: sessionID}, PermissionDecision{
				ToolTitle: title,
				ToolKind:  "elicitation",
				Verdict:   "cancelled",
				Reason:    "headless_interactive_question",
			})
		}
		return map[string]any{"action": "cancel"}, nil
	}
	pendingReq := &acpPendingReq{
		sessionID: sessionID,
		kind:      acpPendingElicitation,
		elicit:    parsed,
		ch:        ch,
	}
	if prev := d.pending[interactionID]; prev != nil {
		prev.replaced = true
		close(prev.ch)
	}
	d.pending[interactionID] = pendingReq
	d.mu.Unlock()

	answered := false
	defer func() {
		d.mu.Lock()
		cur, stillPresent := d.pending[interactionID]
		replaced := pendingReq.replaced || (stillPresent && cur != pendingReq)
		if cur == pendingReq {
			delete(d.pending, interactionID)
		}
		resolveCB := d.cb.OnInteractionResolved
		detached := d.detached
		d.mu.Unlock()
		if !answered && !detached && !replaced && resolveCB != nil {
			resolveCB(SessionKey{AgentType: d.opts.AgentType, SessionID: sessionID}, interactionID)
		}
	}()

	title, summary := deriveElicitationTitleAndSummary(req.Message, parsed.questions)
	pendingItem := protocol.PendingInteraction{
		InteractionID: interactionID,
		AgentType:     d.opts.AgentType,
		SessionID:     sessionID,
		Kind:          "question",
		Title:         title,
		Summary:       summary,
		Questions:     parsed.questions,
		CreatedAt:     time.Now().Unix(),
	}
	if len(parsed.questions) == 0 {
		pendingItem.Options = []protocol.InteractionOption{
			{ID: "accept", Label: "Accept", Style: "primary"},
			{ID: "decline", Label: "Decline", Style: "danger"},
			{ID: "cancel", Label: "Cancel", Style: "secondary"},
		}
	}

	if cb.OnInteractionRequested != nil {
		cb.OnInteractionRequested(SessionKey{AgentType: d.opts.AgentType, SessionID: sessionID}, pendingItem)
	}
	signalServerRequestReady(ctx)

	select {
	case resp, ok := <-ch:
		if !ok {
			return map[string]any{"action": "cancel"}, nil
		}
		answered = true
		return encodeACPElicitationResponse(pendingReq.elicit, resp), nil
	case <-ctx.Done():
		return map[string]any{"action": "cancel"}, nil
	}
}

type classifiedElicitProp struct {
	key             string
	prop            acpElicitProperty
	kind            acpElicitFieldKind
	options         []protocol.InteractionOption
	fullBase        string
	strippedBase    string
	hasSelectMarker bool
}

func parseACPElicitationForm(message string, schema *acpElicitationSchema) *acpParsedElicitation {
	if schema == nil || len(schema.Properties) == 0 {
		return &acpParsedElicitation{}
	}

	orderedKeys := orderedElicitationKeys(schema)
	requiredSet := make(map[string]bool, len(schema.Required))
	for _, r := range schema.Required {
		requiredSet[r] = true
	}

	classified := make(map[string]classifiedElicitProp, len(orderedKeys))
	var selectProps []classifiedElicitProp
	for _, k := range orderedKeys {
		prop := schema.Properties[k]
		kind, opts := classifyElicitProperty(prop)
		tokens := splitKeyTokens(k)
		fullBase, strippedBase, hasSelMarker := extractSelectKeyBases(tokens)
		cp := classifiedElicitProp{
			key:             k,
			prop:            prop,
			kind:            kind,
			options:         opts,
			fullBase:        fullBase,
			strippedBase:    strippedBase,
			hasSelectMarker: hasSelMarker,
		}
		classified[k] = cp
		if kind == acpElicitFieldSingleSelect || kind == acpElicitFieldMultiSelect {
			selectProps = append(selectProps, cp)
		}
	}

	// Fold paired select + write-in/other free-text fields into a single InteractionQuestion.
	pairedWriteIn := make(map[string]string) // selectKey -> writeInKey
	consumedWriteIn := make(map[string]bool)
	for _, k := range orderedKeys {
		cp := classified[k]
		if cp.kind != acpElicitFieldFreeText {
			continue
		}
		wBase, isStrict, isWeak := extractWriteInKeyBase(splitKeyTokens(k))
		if !isStrict && !isWeak {
			continue
		}

		matchedSelectKey := ""
		if wBase != "" {
			var matches []string
			for _, sp := range selectProps {
				if _, already := pairedWriteIn[sp.key]; already {
					continue
				}
				if isStrict && (sp.fullBase == wBase || (sp.hasSelectMarker && sp.strippedBase == wBase)) {
					matches = append(matches, sp.key)
				} else if isWeak && sp.hasSelectMarker && sp.strippedBase == wBase {
					matches = append(matches, sp.key)
				}
			}
			if len(matches) == 1 {
				matchedSelectKey = matches[0]
			}
		} else if isStrict && len(selectProps) == 1 {
			if _, already := pairedWriteIn[selectProps[0].key]; !already {
				matchedSelectKey = selectProps[0].key
			}
		}

		if matchedSelectKey != "" {
			pairedWriteIn[matchedSelectKey] = k
			consumedWriteIn[k] = true
		}
	}

	remainingCount := 0
	for _, k := range orderedKeys {
		if !consumedWriteIn[k] {
			remainingCount++
		}
	}
	singleQuestion := remainingCount == 1

	questions := make([]protocol.InteractionQuestion, 0, remainingCount)
	fields := make([]acpElicitField, 0, remainingCount)

	for _, k := range orderedKeys {
		if consumedWriteIn[k] {
			continue
		}
		cp := classified[k]
		header, prompt := buildElicitQuestionHeaderPrompt(k, cp.prop.Title, cp.prop.Description, message, singleQuestion)

		opts := cp.options
		if opts == nil {
			opts = []protocol.InteractionOption{}
		}
		validOpts := make(map[string]struct{}, len(opts))
		for _, o := range opts {
			validOpts[o.ID] = struct{}{}
		}

		q := protocol.InteractionQuestion{
			ID:      k,
			Header:  header,
			Prompt:  prompt,
			Options: opts,
		}
		f := acpElicitField{
			questionID:   k,
			kind:         cp.kind,
			validOptions: validOpts,
		}

		switch cp.kind {
		case acpElicitFieldSingleSelect:
			f.selectKey = k
			f.selectRequired = requiredSet[k]
			if wKey, ok := pairedWriteIn[k]; ok {
				q.AllowCustomText = true
				f.writeInKey = wKey
				f.writeInRequired = requiredSet[wKey]
				f.otherSentinel = findOtherSentinelOption(opts)
			}
		case acpElicitFieldMultiSelect:
			q.MultiSelect = true
			f.selectKey = k
			f.selectRequired = requiredSet[k]
			if wKey, ok := pairedWriteIn[k]; ok {
				q.AllowCustomText = true
				f.writeInKey = wKey
				f.writeInRequired = requiredSet[wKey]
				f.otherSentinel = findOtherSentinelOption(opts)
			}
		case acpElicitFieldBoolean:
			f.selectKey = k
			f.selectRequired = requiredSet[k]
		case acpElicitFieldStringArray:
			q.AllowCustomText = true
			f.selectKey = k
			f.selectRequired = requiredSet[k]
		default: // FreeText, Integer, Number
			q.AllowCustomText = true
			f.writeInKey = k
			f.writeInRequired = requiredSet[k]
		}

		questions = append(questions, q)
		fields = append(fields, f)
	}

	return &acpParsedElicitation{
		questions: questions,
		fields:    fields,
	}
}

func encodeACPElicitationResponse(parsed *acpParsedElicitation, resp InteractionResponse) map[string]any {
	switch strings.ToLower(strings.TrimSpace(resp.Decision)) {
	case "cancel", "cancelled", "canceled":
		return map[string]any{"action": "cancel"}
	case "decline", "declined", "reject", "rejected":
		return map[string]any{"action": "decline"}
	}

	content := make(map[string]any)
	if parsed != nil {
		for _, f := range parsed.fields {
			customText := strings.TrimSpace(resp.CustomTexts[f.questionID])
			switch f.kind {
			case acpElicitFieldSingleSelect:
				validVals := filterValidSelectValues(resp.Answers[f.questionID], f.validOptions)
				if len(validVals) > 0 {
					content[f.selectKey] = validVals[0]
				} else if customText != "" && f.writeInKey == "" {
					if _, ok := f.validOptions[customText]; ok {
						content[f.selectKey] = customText
					}
				} else if customText != "" && f.selectRequired && f.otherSentinel != "" {
					content[f.selectKey] = f.otherSentinel
				}
				if f.writeInKey != "" && customText != "" {
					content[f.writeInKey] = customText
				}

			case acpElicitFieldMultiSelect:
				validVals := filterValidSelectValues(resp.Answers[f.questionID], f.validOptions)
				if len(validVals) > 0 {
					content[f.selectKey] = validVals
				} else if customText != "" && f.selectRequired && f.otherSentinel != "" {
					content[f.selectKey] = []string{f.otherSentinel}
				} else if f.selectRequired {
					content[f.selectKey] = []string{}
				}
				if f.writeInKey != "" && customText != "" {
					content[f.writeInKey] = customText
				}

			case acpElicitFieldFreeText:
				val := customText
				if val == "" {
					if raw := filterValidSelectValues(resp.Answers[f.questionID], nil); len(raw) > 0 {
						val = strings.Join(raw, ", ")
					}
				}
				if val != "" {
					content[f.writeInKey] = val
				}

			case acpElicitFieldBoolean:
				raw := ""
				if ans := filterValidSelectValues(resp.Answers[f.questionID], nil); len(ans) > 0 {
					raw = strings.ToLower(ans[0])
				} else if customText != "" {
					raw = strings.ToLower(customText)
				}
				switch raw {
				case "true", "yes", "1":
					content[f.selectKey] = true
				case "false", "no", "0":
					content[f.selectKey] = false
				}

			case acpElicitFieldInteger:
				raw := customText
				if raw == "" {
					if ans := filterValidSelectValues(resp.Answers[f.questionID], nil); len(ans) > 0 {
						raw = ans[0]
					}
				}
				if raw != "" {
					if n, err := strconv.ParseInt(raw, 10, 64); err == nil {
						content[f.writeInKey] = n
					}
				}

			case acpElicitFieldNumber:
				raw := customText
				if raw == "" {
					if ans := filterValidSelectValues(resp.Answers[f.questionID], nil); len(ans) > 0 {
						raw = ans[0]
					}
				}
				if raw != "" {
					if n, err := strconv.ParseFloat(raw, 64); err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
						content[f.writeInKey] = n
					}
				}

			case acpElicitFieldStringArray:
				if ans := filterValidSelectValues(resp.Answers[f.questionID], nil); len(ans) > 0 {
					content[f.selectKey] = ans
				} else if customText != "" {
					content[f.selectKey] = []string{customText}
				} else if f.selectRequired {
					content[f.selectKey] = []string{}
				}
			}
		}
	}

	return map[string]any{
		"action":  "accept",
		"content": content,
	}
}
