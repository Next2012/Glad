package app

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAntigravityResumeListUsesStoredNamesAndRestoresName(t *testing.T) {
	p := antigravityFixture(t)
	p.session.names = &SessionNameStore{directory: t.TempDir()}
	items, _, err := p.listSessions(context.Background(), "", false)
	if err != nil || len(items) == 0 {
		t.Fatalf("list: %v", err)
	}
	id := stringValue(items[0]["id"])
	if err := p.session.names.write("antigravity", p.session.WorkingDirectory, id, sessionName{Name: "Renamed conversation", Manual: true}); err != nil {
		t.Fatal(err)
	}
	items, _, err = p.listSessions(context.Background(), "", false)
	if err != nil || items[0]["title"] != "Renamed conversation" || items[0]["name"] != "Renamed conversation" {
		t.Fatalf("stored name missing: %#v %v", items, err)
	}
	// Loading another conversation must not carry the current window's manual name.
	target := "another-native-conversation"
	if err := p.session.names.write("antigravity", p.session.WorkingDirectory, target, sessionName{Name: "Saved target", Manual: true}); err != nil {
		t.Fatal(err)
	}
	p.session.mu.Lock()
	p.session.Name = "Current name"
	p.session.NameManual = true
	p.session.mu.Unlock()
	if err := p.Resume(context.Background(), target); err != nil {
		t.Fatal(err)
	}
	p.session.mu.RLock()
	name, manual := p.session.Name, p.session.NameManual
	p.session.mu.RUnlock()
	if name != "Saved target" || !manual {
		t.Fatalf("restored name: %s %v", name, manual)
	}
	server := &Server{sessions: &SessionManager{names: p.session.names, sessions: map[string]*Session{}}}
	unnamed := lobbyHistoryItem{ID: "unnamed", Cwd: p.session.WorkingDirectory, Title: "antigravity", Preview: "User prompt"}
	server.decorateHistoryItem(&unnamed, ToolInfo{Key: "antigravity"})
	if unnamed.Title != "User prompt" {
		t.Fatalf("default title not cleared: %s", unnamed.Title)
	}
}
func TestAntigravityLiveAndReplayPreserveMessageOrderAndSinglePlan(t *testing.T) {
	session := newSession("ordering", "", "antigravity-structured", ToolInfo{Key: "antigravity"}, t.TempDir())
	defer session.cancel()
	p := NewAntigravityProvider(session, nil)
	p.nativeID = "native"
	p.turnID = "turn"
	p.started = millis()
	updates := []map[string]any{
		{"sessionUpdate": "agent_thought_chunk", "content": map[string]any{"text": "Think before"}},
		{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"text": "Before"}},
		{"sessionUpdate": "tool_call", "toolCallId": "tool1", "name": "run_command", "status": "in_progress", "rawInput": map[string]any{"CommandLine": "echo first"}},
		{"sessionUpdate": "agent_thought_chunk", "content": map[string]any{"text": "Think after"}},
		{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"text": "After"}},
		{"sessionUpdate": "plan", "entries": []any{map[string]any{"content": "Work", "status": "pending"}}},
		{"sessionUpdate": "plan", "entries": []any{map[string]any{"content": "Done", "status": "completed"}}},
	}
	for _, update := range updates {
		p.updateLocked(map[string]any{"sessionId": "native", "update": update})
	}
	p.finishTurnLocked("completed", nil)
	messages := antigravityMessages(p)
	expected := []string{"Think before", "Before", "", "Think after", "After"}
	for i, text := range expected {
		if messages[i]["text"] != text && i != 2 {
			t.Fatalf("live order %d: %#v", i, messages)
		}
	}
	tool := messages[2]
	if tool["kind"] != "tool" || tool["command"] != "echo first" || tool["status"] != "completed" || tool["streaming"] != false {
		t.Fatalf("tool not settled: %#v", tool)
	}
	for _, message := range messages {
		if message["streaming"] == true {
			t.Fatal("finished stream left open")
		}
	}
	p.replay = newAntigravityReplay("native")
	p.reduceReplayLocked(map[string]any{"sessionUpdate": "user_message_chunk", "content": map[string]any{"text": "Prompt"}})
	for _, update := range updates {
		p.reduceReplayLocked(update)
	}
	replay := antigravityFinishReplay(p.replay)
	seen := map[string]bool{}
	planCount := 0
	toolAt, afterAt := -1, -1
	for i, message := range replay {
		id := stringValue(message["id"])
		if seen[id] {
			t.Fatalf("duplicate replay ID: %s", id)
		}
		seen[id] = true
		if message["kind"] == "task-plan" {
			planCount++
			if message["steps"].([]map[string]any)[0]["step"] != "Done" {
				t.Fatal("plan was not updated")
			}
		}
		if message["kind"] == "tool" {
			toolAt = i
			if message["toolStatus"] != "completed" {
				t.Fatal("replay tool still running")
			}
		}
		if message["text"] == "After" {
			afterAt = i
		}
	}
	if planCount != 1 || toolAt < 0 || afterAt <= toolAt {
		t.Fatalf("replay order/plan: %#v", replay)
	}
}
func TestAntigravitySubagentToolPairingAndUserTurns(t *testing.T) {
	lines := []string{
		`{"step_index":0,"type":"USER_INPUT","content":"First task"}`,
		`{"step_index":1,"type":"PLANNER_RESPONSE","tool_calls":[{"id":"read","name":"read_file","args":{"path":"a.txt"}},{"id":"run","name":"run_command","args":{"CommandLine":"pwd"}}]}`,
		`{"step_index":2,"type":"GENERIC","tool_call_id":"run","status":"DONE","content":"/project"}`,
		`{"step_index":3,"type":"GENERIC","status":"DONE","content":"File body"}`,
		`{"step_index":4,"type":"PLANNER_RESPONSE","content":"Done","status":"DONE"}`,
		`{"step_index":5,"type":"USER_INPUT","content":"Second task"}`,
		`{"step_index":6,"type":"PLANNER_RESPONSE","content":"Second reply","status":"DONE"}`,
	}
	rows := []agySubagentRow{}
	for i, line := range lines {
		var step agySubagentStep
		if err := json.Unmarshal([]byte(line), &step); err != nil {
			t.Fatal(err)
		}
		rows = append(rows, agySubagentRow{int64(i * 100), step})
	}
	messages := agySubagentMessages("child", rows)
	if len(messages) != 6 {
		t.Fatalf("tool results were not merged: %#v", messages)
	}
	for i, want := range []string{"File body", "/project"} {
		tool := messages[i+1]
		if tool["kind"] != "tool" || tool["status"] != "completed" || tool["output"] != want || tool["input"] == nil {
			t.Fatalf("bad tool pair: %#v", tool)
		}
	}
	if messages[0]["turnId"] == messages[4]["turnId"] || messages[4]["turnId"] != messages[5]["turnId"] {
		t.Fatal("USER_INPUT did not split turns")
	}
}
func TestAntigravitySubagentChronologyPhaseAndParentAssociation(t *testing.T) {
	brain := t.TempDir()
	first := agyGraphIndex(t, brain, agyGraphRoot, agyGraphGrandchild, "SUBAGENT_STATE_ALIVE")
	second := agyGraphIndex(t, brain, agyGraphRoot, agyGraphChild, "SUBAGENT_STATE_ALIVE")
	for path, step := range map[string]string{first: "2", second: "9"} {
		data, _ := os.ReadFile(path)
		data = []byte(strings.Replace(string(data), `"spawnStepIndex":7`, `"spawnStepIndex":`+step, 1))
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	agyGraphTranscript(t, brain, agyGraphGrandchild, 1)
	path := agyGraphTranscript(t, brain, agyGraphChild, 1)
	data := []byte(`{"step_index":0,"type":"GENERIC","created_at":"2026-11-22T01:02:03Z","status":"DONE","content":"Tool result"}` + "\n")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	reader := newAntigravitySubagentReader(brain)
	items, _, _, err := reader.graph(context.Background(), agyGraphRoot, "test", true)
	if err != nil || len(items) != 2 || items[0].ID != agyGraphGrandchild || items[0].SpawnStepIndex == nil || *items[0].SpawnStepIndex != 2 || items[0].CreatedAtMs <= 0 || items[0].CreatedAtMs != items[0].CreatedAt || items[0].Phase != "completed" {
		t.Fatalf("subagent metadata: %#v %v", items, err)
	}
	session := newSession("parent", "", "antigravity-structured", ToolInfo{Key: "antigravity"}, filepath.Dir(brain))
	defer session.cancel()
	session.Messages = []map[string]any{{"id": "parent-tool", "kind": "tool", "toolUseId": "call-id", "turnId": "parent-turn", "rawOutput": map[string]any{"subagentId": agyGraphChild}}}
	p := NewAntigravityProvider(session, nil)
	p.decorateSubagents(items)
	if items[1].Phase != "idle" || items[1].ParentToolCallID != "call-id" || items[1].TurnID != "parent-turn" {
		t.Fatalf("parent association: %#v", items[1])
	}
}
