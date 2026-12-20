package app

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func antigravityFixture(t *testing.T) *AntigravityProvider {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("Node is required for the ACP process fixture")
	}
	fixture, err := filepath.Abs("../../tests/e2e/fixtures/bin/agy")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(fixture); err != nil {
		t.Fatal(err)
	}
	session := newSession(newUUID(), "AGY fixture", "antigravity-structured", ToolInfo{Key: "antigravity", Command: fixture}, t.TempDir())
	session.environment = []string{"ANTIGRAVITY_HOME=" + t.TempDir(), "HOME=" + t.TempDir()}
	provider := NewAntigravityProvider(session, nil)
	session.Provider = provider
	t.Cleanup(func() { session.cancel(); _ = provider.Close(context.Background()) })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := provider.Start(ctx); err != nil {
		t.Fatal(err)
	}
	return provider
}
func antigravityWait(t *testing.T, timeout time.Duration, predicate func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if predicate() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for Antigravity fixture")
}
func antigravityMessages(p *AntigravityProvider) []map[string]any {
	p.session.mu.RLock()
	defer p.session.mu.RUnlock()
	messages := make([]map[string]any, len(p.session.Messages))
	for i, m := range p.session.Messages {
		messages[i] = cloneMap(m)
	}
	return messages
}
func antigravityKindCount(p *AntigravityProvider, kind string) int {
	count := 0
	for _, m := range antigravityMessages(p) {
		if m["kind"] == kind {
			count++
		}
	}
	return count
}
func antigravityIdle(p *AntigravityProvider) bool { ready, _ := p.CanAccept(); return ready }
func antigravitySend(t *testing.T, p *AntigravityProvider, text string) {
	t.Helper()
	if err := p.Send(context.Background(), ProviderInput{Text: text, AgentText: text, ClientMessageID: newUUID()}); err != nil {
		t.Fatal(err)
	}
}

func TestAntigravityInflightSteeringKeepsOneRootTurn(t *testing.T) {
	p := antigravityFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	start := time.Now()
	if err := p.Send(ctx, ProviderInput{Text: "agy-long", AgentText: "agy-long", ClientMessageID: "initial"}); err != nil {
		t.Fatal(err)
	}
	if time.Since(start) > time.Second {
		t.Fatal("Send waited for inference")
	}
	cancel()
	antigravityWait(t, time.Second, func() bool {
		for _, m := range antigravityMessages(p) {
			if strings.Contains(stringValue(m["text"]), "working before steering") {
				return true
			}
		}
		return false
	})
	p.mu.Lock()
	turn := p.turnID
	native := p.nativeID
	p.mu.Unlock()
	if allowed, _ := p.CanSteer(); !allowed {
		t.Fatal("in-flight prompt should accept steering")
	}
	if err := p.Steer(context.Background(), ProviderInput{Text: "redirect", AgentText: "redirect", ClientMessageID: "steering"}, "stale-turn"); err == nil {
		t.Fatal("accepted stale steering")
	}
	if err := p.Steer(context.Background(), ProviderInput{Text: "redirect", AgentText: "redirect", ClientMessageID: "steering"}, turn); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, 3*time.Second, func() bool { return antigravityIdle(p) })
	if antigravityKindCount(p, "turn-start") != 1 || antigravityKindCount(p, "turn-end") != 1 {
		t.Fatal("steering split the root turn")
	}
	users := 0
	steered := false
	for _, m := range antigravityMessages(p) {
		if m["kind"] == "user" {
			users++
		}
		if strings.Contains(stringValue(m["text"]), "AGY steering accepted") {
			steered = true
		}
		if m["threadId"] != native || m["turnId"] != turn || m["isRootTurn"] != true {
			t.Fatalf("missing native/root identity: %#v", m)
		}
	}
	if users != 2 || !steered {
		t.Fatal("steering messages were not retained")
	}
	p.session.mu.RLock()
	revision := p.session.CompletionRevision
	p.session.mu.RUnlock()
	if revision != 1 {
		t.Fatal("missing completion revision")
	}
}
func TestAntigravityPermissionsDoNotBlockRPCReader(t *testing.T) {
	p := antigravityFixture(t)
	antigravitySend(t, p, "agy-approval")
	var id string
	antigravityWait(t, time.Second, func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		for key := range p.permissions {
			id = key
		}
		return id != "" && len(p.commands) > 0
	})
	// A separate local command returns while the permission RPC remains pending.
	if err := p.Status(context.Background()); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, time.Second, func() bool { p.mu.Lock(); defer p.mu.Unlock(); return p.quota != nil })
	if err := p.Approve(context.Background(), id, "approved", map[string]any{"optionId": "invented"}); err == nil {
		t.Fatal("accepted unadvertised permission option")
	}
	if err := p.Approve(context.Background(), id, "approved", map[string]any{"optionId": "allow-once-exact"}); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
	p.session.mu.RLock()
	pending := len(p.session.Permissions)
	p.session.mu.RUnlock()
	if pending != 0 {
		t.Fatal("permission stayed pending")
	}
}

func TestAntigravityDenyClearsInteractionAtCompletion(t *testing.T) {
	p := antigravityFixture(t)
	antigravitySend(t, p, "agy-approval")
	var id string
	antigravityWait(t, time.Second, func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		for key := range p.permissions {
			id = key
		}
		return id != ""
	})
	// Use the same payload as the browser: an exact native rejection option,
	// without a synthesized Codex decision value.
	if err := p.Approve(context.Background(), id, "", map[string]any{"optionId": "reject-once-exact"}); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
	p.mu.Lock()
	activePermissions, activeQuestions, activeTurn := len(p.permissions), len(p.questions), p.turnID
	p.mu.Unlock()
	snapshot := p.session.snapshot()
	state := mapValue(snapshot["state"])
	if activePermissions != 0 || activeQuestions != 0 || activeTurn != "" || state["status"] != "idle" || numberInt64(state["pendingPermissionCount"]) != 0 || boolValue(state["canAbort"]) || boolValue(state["canSteer"]) {
		t.Fatalf("denied interaction remained active: %#v", state)
	}
	permissions, _ := snapshot["pendingPermissions"].([]Permission)
	if len(permissions) != 1 || permissions[0].Status != "denied" {
		t.Fatalf("denied audit was lost or became pending on reconnect: %#v", permissions)
	}
	if antigravityKindCount(p, "assistant") == 0 || antigravityKindCount(p, "turn-end") != 1 {
		t.Fatal("denial did not settle into a final reply and one completed turn")
	}
	antigravitySend(t, p, "Continue after denied command")
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
	if antigravityKindCount(p, "turn-end") != 2 {
		t.Fatal("denied interaction blocked the next turn")
	}
}
func TestAntigravityFormQuestionsValidateAndPreserveTypes(t *testing.T) {
	p := antigravityFixture(t)
	antigravitySend(t, p, "agy-question")
	var id string
	antigravityWait(t, time.Second, func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		for key := range p.questions {
			id = key
		}
		return id != ""
	})
	if err := p.RespondUserInput(context.Background(), id, map[string]any{"answers": map[string]any{"destination": "Elsewhere"}}); err == nil {
		t.Fatal("accepted invalid enum")
	}
	if err := p.AnswerUserInput(context.Background(), id, "answer", map[string]string{"destination": "Local", "count": "3", "enabled": "false"}, nil); err != nil {
		t.Fatal(err)
	}
	if err := p.AnswerUserInput(context.Background(), id, "answer", map[string]string{"destination": "Local", "count": "3", "enabled": "false"}, nil); err != nil {
		t.Fatalf("answer retry failed: %v", err)
	}
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
	for _, m := range antigravityMessages(p) {
		if m["kind"] == "question" {
			answers := mapValue(m["answers"])
			if answers["count"] != float64(3) || answers["enabled"] != false || m["questionStatus"] != "answered" {
				t.Fatalf("wrong form answer: %#v", m)
			}
		}
	}
}

func TestAntigravityPropertyOptions(t *testing.T) {
	for _, test := range []struct {
		name, property, options string
		multiSelect             bool
	}{
		{"oneOf titles and descriptions", `{"oneOf":[{"const":"pi05","title":"Pi0.5 (Recommended)","description":"Latest stable checkpoint"},{"enum":["wall_oss"],"title":"Wall-OSS c3.0","description":""}]}`, `[{"value":"pi05","label":"Pi0.5 (Recommended)","description":"Latest stable checkpoint"},{"value":"wall_oss","label":"Wall-OSS c3.0"}]`, false},
		{"anyOf singleton enums", `{"anyOf":[{"enum":["local"],"title":"Local"},{"const":"remote"}]}`, `[{"value":"local","label":"Local"},{"value":"remote","label":"remote"}]`, false},
		{"enumNames and fallback", `{"enum":["a","b","c"],"enumNames":["Alpha",""]}`, `[{"value":"a","label":"Alpha"},{"value":"b","label":"b"},{"value":"c","label":"c"}]`, false},
		{"typed choices", `{"oneOf":[{"const":false,"title":"No"},{"const":0},{"enum":[1],"title":"One"}]}`, `[{"value":false,"label":"No"},{"value":0,"label":"0"},{"value":1,"label":"One"}]`, false},
		{"array anyOf", `{"type":"array","items":{"anyOf":[{"const":"clear","title":"Workspace clear","description":"Safe"},{"const":"home","title":"Home before start"}]}}`, `[{"value":"clear","label":"Workspace clear","description":"Safe"},{"value":"home","label":"Home before start"}]`, true},
		{"array oneOf", `{"type":"array","items":{"oneOf":[{"enum":["a"],"title":"Alpha"},{"const":"b"}]}}`, `[{"value":"a","label":"Alpha"},{"value":"b","label":"b"}]`, true},
		{"array enumNames", `{"type":"array","items":{"enum":["a","b"],"enumNames":["Alpha","Beta"]}}`, `[{"value":"a","label":"Alpha"},{"value":"b","label":"Beta"}]`, true},
		{"skip non-choice branches", `{"oneOf":[{"type":"string"},{"enum":["a","b"]}],"enum":["fallback"]}`, `[{"value":"fallback","label":"fallback"}]`, false},
		{"free text", `{"type":"string"}`, `[]`, false},
		{"array without choices", `{"type":"array","items":{"type":"string"}}`, `[]`, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var property map[string]any
			var want []map[string]any
			if err := json.Unmarshal([]byte(test.property), &property); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(test.options), &want); err != nil {
				t.Fatal(err)
			}
			options, multiSelect := antigravityPropertyOptions(property)
			if !reflect.DeepEqual(options, want) || multiSelect != test.multiSelect {
				t.Fatalf("options = %#v, multiSelect = %v; want %#v, %v", options, multiSelect, want, test.multiSelect)
			}
		})
	}
}

func TestAntigravityQuestionNaturalOrder(t *testing.T) {
	properties := map[string]any{}
	for _, key := range []string{"q10", "q2_other", "q1_other", "foo_more", "foo_other", "q2", "q1", "foo", "q99999999999999999999", "q100000000000000000000", "q01"} {
		properties[key] = map[string]any{"type": "string"}
	}
	want := []string{"foo", "foo_other", "foo_more", "q1", "q1_other", "q01", "q2", "q2_other", "q10", "q99999999999999999999", "q100000000000000000000"}
	if got := antigravityQuestionKeys(properties); !reflect.DeepEqual(got, want) {
		t.Fatalf("natural question order = %v; want %v", got, want)
	}
}

func TestAntigravityRichQuestionMetadata(t *testing.T) {
	session := newSession(newUUID(), "Questions", "antigravity-structured", ToolInfo{Key: "antigravity"}, t.TempDir())
	defer session.cancel()
	p := NewAntigravityProvider(session, nil)
	p.nativeID, p.turnID = "native", "turn"
	var schema map[string]any
	if err := json.Unmarshal([]byte(`{"type":"object","properties":{"q10":{"type":"integer","description":"Number of attempts","minimum":0,"maximum":10,"default":3},"q2":{"type":"array","title":"Safety checks","description":"Select all that apply","items":{"enum":["clear","home"],"enumNames":["Workspace clear","Home before start"]},"minItems":1,"maxItems":2,"default":["clear"]},"q1_other":{"type":"string","title":"Other"},"q1":{"type":"string","title":"Model","description":"Select a model","oneOf":[{"const":"pi05","title":"Pi0.5","description":"Stable"}]},"q20":{"type":"string"}},"required":["q1","q2"]}`), &schema); err != nil {
		t.Fatal(err)
	}
	p.serverRequestLocked("question-rpc", "elicitation/create", map[string]any{"sessionId": "native", "requestedSchema": schema, "message": "Choose settings"}, p.generation)
	var questions []map[string]any
	for _, message := range antigravityMessages(p) {
		if message["kind"] == "question" {
			questions, _ = message["questions"].([]map[string]any)
		}
	}
	ids := []string{}
	for _, question := range questions {
		ids = append(ids, stringValue(question["id"]))
		for _, field := range []string{"title", "description", "options", "type", "multiSelect", "required", "default"} {
			if _, ok := question[field]; !ok {
				t.Fatalf("question missing %s: %#v", field, question)
			}
		}
	}
	if !reflect.DeepEqual(ids, []string{"q1", "q1_other", "q2", "q10", "q20"}) {
		t.Fatalf("published questions have wrong order: %v", ids)
	}
	if questions[0]["question"] != "Model" || questions[0]["title"] != "Model" || questions[0]["description"] != "Select a model" || questions[0]["required"] != true || questions[0]["multiSelect"] != false {
		t.Fatalf("single-select metadata: %#v", questions[0])
	}
	if questions[1]["required"] != false || questions[2]["multiSelect"] != true || questions[2]["minItems"] != float64(1) || questions[2]["maxItems"] != float64(2) || !reflect.DeepEqual(questions[2]["default"], []any{"clear"}) {
		t.Fatalf("optional or multi-select metadata: %#v", questions)
	}
	if questions[3]["question"] != "Number of attempts" || questions[3]["minimum"] != float64(0) || questions[3]["maximum"] != float64(10) || questions[3]["default"] != float64(3) || questions[4]["question"] != "q20" {
		t.Fatalf("constraints or prompt fallbacks: %#v", questions)
	}
}

func TestAntigravityRichFormAnswers(t *testing.T) {
	const single = `{"type":"string","oneOf":[{"const":"pi05","title":"Pi0.5"},{"const":"wall_oss","title":"Wall-OSS"}]}`
	const multiple = `{"type":"array","items":{"anyOf":[{"const":"clear","title":"Workspace clear"},{"const":"home","title":"Home before start"}]}}`
	for _, test := range []struct {
		name, property string
		answer, want   any
		required, omit bool
		err            string
	}{
		{name: "single oneOf", property: single, answer: "pi05", want: "pi05"},
		{name: "single anyOf singleton enum", property: `{"type":"string","anyOf":[{"enum":["a"],"title":"Alpha"}]}`, answer: "a", want: "a"},
		{name: "enumNames submit value", property: `{"type":"string","enum":["a"],"enumNames":["Alpha"]}`, answer: "a", want: "a"},
		{name: "label is not a value", property: single, answer: "Pi0.5", err: "invalid choice for value"},
		{name: "invalid enum", property: `{"type":"string","enum":["a"]}`, answer: "b", err: "invalid choice for value"},
		{name: "invalid anyOf", property: `{"type":"string","anyOf":[{"const":"a"}]}`, answer: "b", err: "invalid choice for value"},
		{name: "optional blank choice", property: single, answer: "", omit: true},
		{name: "required blank choice", property: single, answer: "", required: true, err: "answer required for value"},
		{name: "required free text remains compatible", property: `{"type":"string"}`, answer: "", required: true, want: ""},
		{name: "optional blank boolean", property: `{"type":"boolean"}`, answer: "", omit: true},
		{name: "optional blank number", property: `{"type":"number"}`, answer: "", omit: true},
		{name: "boolean choices preserve false", property: `{"type":"boolean","oneOf":[{"const":false,"title":"No"}]}`, answer: "false", want: false},
		{name: "boolean choice rejected", property: `{"type":"boolean","enum":[true]}`, answer: false, err: "invalid choice for value"},
		{name: "integer choices preserve number", property: `{"type":"integer","oneOf":[{"const":2,"title":"Two"}]}`, answer: "2", want: float64(2)},
		{name: "number choices preserve number", property: `{"type":"number","anyOf":[{"const":1.5}]}`, answer: "1.5", want: 1.5},
		{name: "number choice rejected", property: `{"type":"number","enum":[1,2]}`, answer: "3", err: "invalid choice for value"},
		{name: "number minimum", property: `{"type":"integer","minimum":2}`, answer: "1", err: "below its minimum"},
		{name: "number maximum", property: `{"type":"number","maximum":2}`, answer: 3, err: "exceeds its maximum"},
		{name: "fractional integer rejected", property: `{"type":"integer"}`, answer: 1.5, err: "must be integer"},
		{name: "non-finite number rejected", property: `{"type":"number"}`, answer: "NaN", err: "must be number"},
		{name: "array anyOf strings", property: multiple, answer: []string{"clear", "home"}, want: []any{"clear", "home"}},
		{name: "array anyOf values", property: multiple, answer: []any{"home"}, want: []any{"home"}},
		{name: "supervisor single choice wraps", property: multiple, answer: "clear", want: []any{"clear"}},
		{name: "array oneOf", property: `{"type":"array","items":{"oneOf":[{"enum":["a"]},{"const":"b"}]}}`, answer: []any{"a", "b"}, want: []any{"a", "b"}},
		{name: "array enum", property: `{"type":"array","items":{"enum":["a","b"],"enumNames":["Alpha","Beta"]}}`, answer: []string{"b"}, want: []any{"b"}},
		{name: "invalid array choice", property: multiple, answer: []any{"clear", "other"}, err: "invalid choice for value"},
		{name: "invalid array enum choice", property: `{"type":"array","items":{"enum":["a"]}}`, answer: []any{"b"}, err: "invalid choice for value"},
		{name: "array cannot submit label", property: multiple, answer: []any{"Workspace clear"}, err: "invalid choice for value"},
		{name: "array type rejected", property: multiple, answer: true, err: "must be an array"},
		{name: "array preserves value types", property: `{"type":"array","items":{"enum":[true,1,"a"]}}`, answer: []any{true, float64(1), "a"}, want: []any{true, float64(1), "a"}},
		{name: "array does not confuse string and boolean", property: `{"type":"array","items":{"enum":[true]}}`, answer: []any{"true"}, err: "invalid choice for value"},
		{name: "typed numeric array", property: `{"type":"array","items":{"type":"integer","enum":[1,2]}}`, answer: []any{1, 2}, want: []any{float64(1), float64(2)}},
		{name: "typed array item rejected", property: `{"type":"array","items":{"type":"string"}}`, answer: []any{1}, err: "must be text"},
		{name: "optional empty array", property: multiple, answer: []any{}, omit: true},
		{name: "optional empty string slice", property: multiple, answer: []string{}, omit: true},
		{name: "optional empty string for array", property: multiple, answer: "", omit: true},
		{name: "required empty array", property: multiple, answer: []any{}, required: true, err: "answer required for value"},
		{name: "required empty string for array", property: multiple, answer: "", required: true, err: "answer required for value"},
		{name: "array minimum", property: `{"type":"array","items":{"enum":["a","b"]},"minItems":2}`, answer: []any{"a"}, err: "fewer than minItems"},
		{name: "array maximum", property: `{"type":"array","items":{"enum":["a","b"]},"maxItems":1}`, answer: []any{"a", "b"}, err: "more than maxItems"},
		{name: "array within bounds", property: `{"type":"array","items":{"enum":["a","b"]},"minItems":2,"maxItems":2}`, answer: []any{"a", "b"}, want: []any{"a", "b"}},
		{name: "empty optional array with minItems omitted", property: `{"type":"array","minItems":1}`, answer: []any{}, omit: true},
		{name: "wrapped scalar stays compatible", property: single, answer: map[string]any{"answers": []string{"pi05"}}, want: "pi05"},
		{name: "wrapped array preserves all selections", property: multiple, answer: map[string]any{"answers": []string{"clear", "home"}}, want: []any{"clear", "home"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			var property map[string]any
			if err := json.Unmarshal([]byte(test.property), &property); err != nil {
				t.Fatal(err)
			}
			schema := map[string]any{"type": "object", "properties": map[string]any{"value": property}}
			if test.required {
				schema["required"] = []string{"value"}
			}
			content, err := antigravityFormAnswers(schema, map[string]any{"value": test.answer})
			if test.err != "" {
				if err == nil || !strings.Contains(err.Error(), test.err) {
					t.Fatalf("expected error %q; got %v, content %#v", test.err, err, content)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			got, exists := content["value"]
			if exists == test.omit || (!test.omit && !reflect.DeepEqual(got, test.want)) {
				t.Fatalf("content = %#v; want value %#v, omitted %v", content, test.want, test.omit)
			}
		})
	}
}

func TestAntigravityFormOptionalOtherAndDefaults(t *testing.T) {
	var schema map[string]any
	if err := json.Unmarshal([]byte(`{"type":"object","properties":{"q1":{"type":"string","oneOf":[{"const":"pi05"}]},"q1_other":{"type":"string"},"q2":{"type":"array","items":{"enum":["clear","home"]}},"count":{"type":"integer","default":3},"enabled":{"type":"boolean","default":false},"checks":{"type":"array","items":{"enum":["clear","home"]},"default":["home"]}}}`), &schema); err != nil {
		t.Fatal(err)
	}
	content, err := antigravityFormAnswers(schema, map[string]any{"q1": "", "q1_other": "A custom checkpoint", "q2": []any{}})
	want := map[string]any{"q1_other": "A custom checkpoint", "count": float64(3), "enabled": false, "checks": []any{"home"}}
	if err != nil || !reflect.DeepEqual(content, want) {
		t.Fatalf("optional choice/Other/defaults = %#v, %v; want %#v", content, err, want)
	}
	if _, err := antigravityFormAnswers(schema, map[string]any{"unknown": "answer"}); err == nil || !strings.Contains(err.Error(), "unknown question field") {
		t.Fatalf("unknown answer accepted: %v", err)
	}
	schema["required"] = []string{"q1"}
	if _, err := antigravityFormAnswers(schema, map[string]any{"q1_other": "A custom checkpoint"}); err == nil || err.Error() != "answer required for q1" {
		t.Fatalf("Other bypassed required main field: %v", err)
	}
}

func TestAntigravityRichFormFixture(t *testing.T) {
	for _, supervisor := range []bool{false, true} {
		name := "browser typed selections"
		if supervisor {
			name = "supervisor single selection"
		}
		t.Run(name, func(t *testing.T) {
			p := antigravityFixture(t)
			antigravitySend(t, p, "agy-question-rich")
			var id string
			antigravityWait(t, time.Second, func() bool {
				p.mu.Lock()
				defer p.mu.Unlock()
				for key := range p.questions {
					id = key
				}
				return id != ""
			})
			var question map[string]any
			for _, message := range antigravityMessages(p) {
				if message["id"] == id {
					question = message
				}
			}
			questions, _ := question["questions"].([]map[string]any)
			if question["text"] != "The agent has 2 questions." || len(questions) != 4 || questions[0]["id"] != "q1" || questions[1]["id"] != "q1_other" || questions[2]["id"] != "q2" || questions[3]["id"] != "q2_other" || questions[2]["multiSelect"] != true {
				t.Fatalf("rich fixture did not publish the question contract: %#v", question)
			}
			if err := p.RespondUserInput(context.Background(), id, map[string]any{"answers": map[string]any{"q1": "missing"}}); err == nil {
				t.Fatal("fixture accepted an invalid rich choice")
			}
			var err error
			want := map[string]any{"q1": "pi05", "q2": []any{"workspace_clear", "home_zero"}}
			if supervisor {
				want = map[string]any{"q1_other": "Custom model", "q2": []any{"workspace_clear"}}
				err = p.AnswerUserInput(context.Background(), id, "rich-answer", map[string]string{"q1": "", "q1_other": "Custom model", "q2": "workspace_clear"}, nil)
			} else {
				err = p.RespondUserInput(context.Background(), id, map[string]any{"clientMessageId": "rich-answer", "answers": map[string]any{"q1": "pi05", "q1_other": "", "q2": []string{"workspace_clear", "home_zero"}, "q2_other": ""}})
			}
			if err != nil {
				t.Fatal(err)
			}
			antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
			var nativeReply map[string]any
			for _, message := range antigravityMessages(p) {
				if message["id"] == id && (message["questionStatus"] != "answered" || !reflect.DeepEqual(message["answers"], want)) {
					t.Fatalf("typed answers not retained: %#v", message)
				}
				if message["kind"] == "assistant" {
					if text := stringValue(message["text"]); strings.HasPrefix(text, "AGY question answered: ") {
						if err := json.Unmarshal([]byte(strings.TrimPrefix(text, "AGY question answered: ")), &nativeReply); err != nil {
							t.Fatal(err)
						}
					}
				}
			}
			if nativeReply["action"] != "accept" || !reflect.DeepEqual(nativeReply["content"], want) {
				t.Fatalf("native response lost answer types: %#v; want %#v", nativeReply, want)
			}
		})
	}
}
func TestAntigravityDeferredToolsAndDaemonLifecycle(t *testing.T) {
	p := antigravityFixture(t)
	antigravitySend(t, p, "agy-background")
	antigravityWait(t, time.Second, func() bool { p.mu.Lock(); defer p.mu.Unlock(); return p.deferred && p.wirePrompts == 0 })
	if antigravityKindCount(p, "turn-end") != 0 {
		t.Fatal("turn completed while background tool was running")
	}
	p.mu.Lock()
	turn := p.turnID
	p.mu.Unlock()
	if err := p.Steer(context.Background(), ProviderInput{Text: "follow background", AgentText: "follow background"}, turn); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, 3*time.Second, func() bool { return antigravityIdle(p) })
	if antigravityKindCount(p, "turn-end") != 1 {
		t.Fatal("background follow-up duplicated completion")
	}
	antigravitySend(t, p, "agy-daemon")
	antigravityWait(t, 1500*time.Millisecond, func() bool { return antigravityIdle(p) })
}
func TestAntigravityResumeIsAtomicStableAndPreviewIsolated(t *testing.T) {
	p := antigravityFixture(t)
	antigravitySend(t, p, "remember this")
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
	before, _ := json.Marshal(antigravityMessages(p))
	p.mu.Lock()
	original := p.nativeID
	p.mu.Unlock()
	if err := p.Resume(context.Background(), "agy-missing"); err == nil {
		t.Fatal("missing resume succeeded")
	}
	after, _ := json.Marshal(antigravityMessages(p))
	if string(before) != string(after) {
		t.Fatal("failed replay changed live messages")
	}
	if err := p.Resume(context.Background(), "agy-history"); err != nil {
		t.Fatal(err)
	}
	first := antigravityMessages(p)
	if err := p.Resume(context.Background(), "agy-history"); err != nil {
		t.Fatal(err)
	}
	second := antigravityMessages(p)
	if len(first) != len(second) {
		t.Fatal("unstable replay length")
	}
	for i := range first {
		if first[i]["id"] != second[i]["id"] || first[i]["turnId"] != second[i]["turnId"] {
			t.Fatalf("unstable replay identity at %d", i)
		}
	}
	antigravitySend(t, p, "agy-long")
	p.mu.Lock()
	native, turn := p.nativeID, p.turnID
	p.mu.Unlock()
	messages, err := p.preview(context.Background(), original)
	if err != nil || len(messages) == 0 {
		t.Fatalf("preview failed: %v", err)
	}
	p.mu.Lock()
	same := p.nativeID == native && p.turnID == turn
	p.mu.Unlock()
	if !same {
		t.Fatal("preview switched live conversation")
	}
	if err := p.Interrupt(context.Background()); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
}
func TestAntigravityNativeSettingsAndImages(t *testing.T) {
	p := antigravityFixture(t)
	if err := p.UpdateSettings(context.Background(), map[string]any{"model": "claude-sonnet-4.6", "effort": "medium", "mode": "plan"}); err != nil {
		t.Fatal(err)
	}
	p.session.mu.RLock()
	model, effort, mode := p.session.State["model"], p.session.State["effort"], p.session.State["mode"]
	p.session.mu.RUnlock()
	if model != "claude-sonnet-4.6" || effort != "medium" || mode != "plan" {
		t.Fatal("settings did not reach public state")
	}
	if err := p.UpdateSettings(context.Background(), map[string]any{"model": "not-advertised"}); err == nil {
		t.Fatal("accepted unadvertised model")
	}
	file := filepath.Join(t.TempDir(), "image.png")
	if err := os.WriteFile(file, []byte("image bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	content, err := p.promptContent(ProviderInput{Text: "image", Images: []Attachment{{Path: file, MediaType: "image/png"}}})
	if err != nil {
		t.Fatal(err)
	}
	image := mapValue(content[1])
	if image["type"] != "image" || image["mimeType"] != "image/png" || image["data"] == nil {
		t.Fatal("wrong ACP image content")
	}
	if err := p.UpdateInstructions(context.Background(), "Follow the session instruction."); err != nil {
		t.Fatal(err)
	}
}

func TestAntigravityRejectedSteeringDoesNotFailOriginalTurn(t *testing.T) {
	p := antigravityFixture(t)
	antigravitySend(t, p, "agy-long")
	antigravityWait(t, time.Second, func() bool { return antigravityKindCount(p, "assistant") > 0 })
	p.mu.Lock()
	turn := p.turnID
	p.mu.Unlock()
	if err := p.Steer(context.Background(), ProviderInput{Text: "agy-steer-reject", AgentText: "agy-steer-reject"}, turn); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, time.Second, func() bool {
		for _, message := range antigravityMessages(p) {
			if message["deliveryStatus"] == "failed" {
				return true
			}
		}
		return false
	})
	if antigravityKindCount(p, "turn-end") != 0 {
		t.Fatal("rejected steering ended original turn")
	}
	if err := p.Steer(context.Background(), ProviderInput{Text: "accepted redirect", AgentText: "accepted redirect"}, turn); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, 3*time.Second, func() bool { return antigravityIdle(p) })
	for _, message := range antigravityMessages(p) {
		if message["kind"] == "turn-end" && message["status"] != "completed" {
			t.Fatalf("original turn failed after rejected steering: %#v", message)
		}
	}
}
func TestAntigravityUnacknowledgedStopRecyclesAndRestores(t *testing.T) {
	p := antigravityFixture(t)
	antigravitySend(t, p, "agy-ignore-cancel")
	antigravityWait(t, time.Second, func() bool { return antigravityKindCount(p, "assistant") > 0 })
	p.mu.Lock()
	generation, native := p.generation, p.nativeID
	p.mu.Unlock()
	if err := p.Interrupt(context.Background()); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, 7*time.Second, func() bool { return antigravityIdle(p) })
	p.mu.Lock()
	recycled := p.generation > generation && p.cmd == nil
	p.mu.Unlock()
	if !recycled {
		t.Fatal("unacknowledged cancel did not recycle the ACP process")
	}
	antigravitySend(t, p, "after interrupted turn")
	antigravityWait(t, 3*time.Second, func() bool { return antigravityIdle(p) })
	p.mu.Lock()
	restored := p.nativeID == native
	p.mu.Unlock()
	if !restored {
		t.Fatal("next input lost native conversation identity")
	}
	if antigravityKindCount(p, "turn-start") != 2 || antigravityKindCount(p, "turn-end") != 2 {
		t.Fatal("reconnect duplicated/replayed live lifecycle")
	}
}

func TestAntigravityInternalBootstrapHasNoAuthoredUserEcho(t *testing.T) {
	p := antigravityFixture(t)
	if err := p.Send(context.Background(), ProviderInput{Text: "Prepare the workspace", AgentText: "Prepare the workspace", Internal: true}); err != nil {
		t.Fatal(err)
	}
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
	if antigravityKindCount(p, "user") != 0 {
		t.Fatal("internal bootstrap appeared as an authored user message")
	}
	if antigravityKindCount(p, "assistant") == 0 || antigravityKindCount(p, "turn-end") != 1 {
		t.Fatal("internal bootstrap did not complete")
	}
}

func TestAntigravityStopDuringResumePreservesDisplayedHistory(t *testing.T) {
	p := antigravityFixture(t)
	antigravitySend(t, p, "original history")
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
	before, _ := json.Marshal(antigravityMessages(p))
	finished := make(chan error, 1)
	go func() { finished <- p.Resume(context.Background(), "agy-slow-load") }()
	antigravityWait(t, time.Second, func() bool { p.mu.Lock(); defer p.mu.Unlock(); return p.switching })
	if err := p.Interrupt(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-finished:
		if err == nil {
			t.Fatal("cancelled resume succeeded")
		}
	case <-time.After(time.Second):
		t.Fatal("stop did not cancel history loading")
	}
	after, _ := json.Marshal(antigravityMessages(p))
	if string(before) != string(after) {
		t.Fatal("interrupted resume replaced displayed history")
	}
}
func TestAntigravityInitialResumeHydratesHistory(t *testing.T) {
	original := antigravityFixture(t)
	antigravitySend(t, original, "persisted conversation")
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(original) })
	original.mu.Lock()
	native := original.nativeID
	original.mu.Unlock()
	session := newSession(newUUID(), "Resumed AGY", "antigravity-structured", original.session.Tool, original.session.WorkingDirectory)
	session.environment = append([]string(nil), original.session.environment...)
	resumed := NewAntigravityProvider(session, map[string]any{"resume": native})
	session.Provider = resumed
	t.Cleanup(func() { session.cancel(); _ = resumed.Close(context.Background()) })
	if err := resumed.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if antigravityKindCount(resumed, "user") != 1 || antigravityKindCount(resumed, "assistant") == 0 {
		t.Fatal("initial resume did not install native history")
	}
	for _, message := range antigravityMessages(resumed) {
		if message["threadId"] != native {
			t.Fatal("resume history lost native identity")
		}
	}
}

func TestAntigravityCompactionRequiresAdvertisedCommand(t *testing.T) {
	p := antigravityFixture(t)
	antigravityWait(t, time.Second, func() bool { p.mu.Lock(); defer p.mu.Unlock(); return p.hasCommandLocked("compact") })
	if err := p.Compact(context.Background()); err != nil {
		t.Fatal(err)
	}
	if allowed, _ := p.CanSteer(); allowed {
		t.Fatal("compaction accepted unrelated running-turn input")
	}
	antigravityWait(t, 2*time.Second, func() bool { return antigravityIdle(p) })
	if antigravityKindCount(p, "user") != 0 {
		t.Fatal("compaction appeared as an authored user input")
	}
	compacted := false
	for _, message := range antigravityMessages(p) {
		if message["kind"] == "compaction" && message["compactionStatus"] == "completed" {
			compacted = true
		}
	}
	if !compacted {
		t.Fatal("native compaction update was not normalized")
	}
	p.mu.Lock()
	p.commands = nil
	p.mu.Unlock()
	if err := p.Compact(context.Background()); err == nil {
		t.Fatal("compaction enabled without CLI advertisement")
	}
}

// Snapshots and queued WS state events retain configOptions after the provider
// lock is released. Native mode updates and old-agent setting responses must
// replace both the slice and the changed option before publishing again.
func TestAntigravityConfigSnapshotsRemainImmutableDuringSettings(t *testing.T) {
	session := newSession("agy-config-snapshots", "AGY", "antigravity-structured", ToolInfo{Key: "antigravity"}, t.TempDir())
	defer session.cancel()
	p := NewAntigravityProvider(session, nil)
	session.Provider = p
	writes := make(chan []byte, 8)
	p.stdin = &channelWriteCloser{writes: writes}
	p.ready = true
	p.nativeID = "native-config"
	p.configOptions = []map[string]any{{"id": "mode", "type": "select", "currentValue": "default", "options": []any{map[string]any{"value": "default"}, map[string]any{"value": "plan"}}}}
	p.modes = map[string]any{"currentModeId": "default"}
	p.mu.Lock()
	p.publishStateLocked()
	p.mu.Unlock()
	original := session.snapshot()
	stop := make(chan struct{})
	encoded := make(chan struct{})
	encodeErrors := make(chan error, 1)
	go func() {
		defer close(encoded)
		for {
			select {
			case <-stop:
				return
			default:
			}
			for _, snapshot := range []map[string]any{original, session.snapshot()} {
				if _, err := json.Marshal(snapshot); err != nil {
					select {
					case encodeErrors <- err:
					default:
					}
					return
				}
			}
		}
	}()
	replies := make(chan struct{})
	go func() {
		defer close(replies)
		for {
			select {
			case <-stop:
				return
			case data := <-writes:
				var request map[string]any
				if json.Unmarshal(data, &request) != nil {
					continue
				}
				p.mu.Lock()
				id := stringValue(request["id"])
				pending, ok := p.pending[id]
				if ok {
					delete(p.pending, id)
					pending.reply <- antigravityReply{result: map[string]any{}}
				}
				p.mu.Unlock()
			}
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var updateError error
	for i := 0; i < 100; i++ {
		p.mu.Lock()
		p.updateLocked(map[string]any{"sessionId": p.nativeID, "update": map[string]any{"sessionUpdate": "current_mode_update", "currentModeId": "plan"}})
		p.mu.Unlock()
		if err := p.updateSettings(ctx, map[string]any{"mode": "default"}); err != nil {
			updateError = err
			break
		}
		// Exercise the fallback response without a subsequent native notification.
		if err := p.updateSettings(ctx, map[string]any{"mode": "plan"}); err != nil {
			updateError = err
			break
		}
	}
	close(stop)
	<-encoded
	<-replies
	if updateError != nil {
		t.Fatal(updateError)
	}
	select {
	case err := <-encodeErrors:
		t.Fatal(err)
	default:
	}
	state := mapValue(original["state"])
	options, _ := state["configOptions"].([]map[string]any)
	if len(options) != 1 || options[0]["currentValue"] != "default" || mapValue(state["modes"])["currentModeId"] != "default" {
		t.Fatalf("published snapshot was mutated: %#v", state)
	}
	p.mu.Lock()
	latest := p.configOptions[0]["currentValue"]
	p.mu.Unlock()
	if latest != "plan" {
		t.Fatal("settings did not update provider state")
	}
}
