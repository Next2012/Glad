package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func historyFixtureCLI(t *testing.T) string {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	dir, err := filepath.Abs("../../tests/e2e/fixtures/bin")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("ANTIGRAVITY_HOME", t.TempDir())
	t.Setenv("CODEX_HOME", t.TempDir())
	return dir
}

func historyResponse(t *testing.T, server *Server, query string) lobbyHistoryResponse {
	t.Helper()
	recorder := httptest.NewRecorder()
	server.lobbyHistorySessions(recorder, httptest.NewRequest("GET", "/api/history/sessions?"+query, nil))
	var response lobbyHistoryResponse
	if recorder.Code != 200 || json.Unmarshal(recorder.Body.Bytes(), &response) != nil {
		t.Fatalf("invalid history response: %d %s", recorder.Code, recorder.Body.String())
	}
	return response
}

func writeLobbyClaude(t *testing.T, cwd, id, question string, stamp int64) {
	t.Helper()
	path := filepathForClaudeTranscript(cwd, id)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	records := []map[string]any{
		{"type": "user", "uuid": "first-user", "cwd": cwd, "gitBranch": "main", "timestamp": "2026-12-01T01:00:00Z", "message": map[string]any{"content": question}},
		{"type": "assistant", "uuid": "first-assistant", "cwd": cwd, "timestamp": "2026-12-01T02:00:00Z", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "Historical answer"}}}},
	}
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, record := range records {
		if err := json.NewEncoder(file).Encode(record); err != nil {
			t.Fatal(err)
		}
	}
	file.Close()
	when := time.UnixMilli(stamp)
	if err := os.Chtimes(path, when, when); err != nil {
		t.Fatal(err)
	}
}

func TestLobbyClaudeHistoryScopeSearchPaginationAndDates(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	t.Setenv("PATH", t.TempDir()) // Local history still works without an installed Claude CLI.
	server := restoreTestServer(t)
	server.sessions.names = &SessionNameStore{directory: t.TempDir()}
	other := t.TempDir()
	first, second, third := newUUID(), newUUID(), newUUID()
	updated := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC).UnixMilli()
	writeLobbyClaude(t, server.baseDir, first, "First question", updated)
	writeLobbyClaude(t, server.baseDir, second, "Second question", updated-86400000)
	writeLobbyClaude(t, other, third, "Another project", updated-172800000)
	if err := server.sessions.names.write("claude-code", server.baseDir, first, sessionName{"Custom TITLE", true}); err != nil {
		t.Fatal(err)
	}
	active := newSession("active-window", "Active", "claude-structured", ToolInfo{Key: "claude-code"}, server.baseDir)
	active.State["claudeSessionId"] = first
	server.sessions.sessions[active.ID] = active
	response := historyResponse(t, server, "tool=claude-code&limit=1")
	if response.Tool != "claude-code" || response.Installed || len(response.Items) != 1 || !response.HasMore || response.NextOffset != 1 || response.NextCursor != "" {
		t.Fatalf("bad first page: %#v", response)
	}
	item := response.Items[0]
	if item.ID != first || item.ToolKey != "claude-code" || item.ToolLabel != "Claude" || item.Title != "Custom TITLE" || item.Preview != "First question" || item.Cwd != server.baseDir || item.Branch != "main" || item.ActiveSessionID != active.ID || item.UpdatedAt != updated || item.CreatedAt != historyMillis("2026-12-01T01:00:00Z") || item.DateKey != historyDateKey(updated, 0) {
		t.Fatalf("bad item: %#v", item)
	}
	response = historyResponse(t, server, "tool=claude-code&offset=1&limit=1")
	if len(response.Items) != 1 || response.Items[0].ID != second || response.HasMore || response.NextOffset != -1 {
		t.Fatalf("bad next page: %#v", response)
	}
	response = historyResponse(t, server, "tool=claude-code&scope=all&limit=100")
	if len(response.Items) != 3 {
		t.Fatalf("all directories omitted records: %#v", response)
	}
	for _, item := range response.Items {
		if item.ID == third && item.Cwd != other {
			t.Fatalf("all scope lost native cwd: %#v", item)
		}
	}
	response = historyResponse(t, server, "tool=claude-code&scope=all&search=custom%20title")
	if len(response.Items) != 1 || response.Items[0].ID != first {
		t.Fatalf("case-insensitive custom title search failed: %#v", response)
	}
	response = historyResponse(t, server, "tool=claude-code&scope=all&search="+url.QueryEscape(strings.ToUpper(other)))
	if len(response.Items) != 1 || response.Items[0].ID != third {
		t.Fatalf("cwd search failed: %#v", response)
	}
	response = historyResponse(t, server, "tool=claude-code&offset=999999999&limit=100")
	if len(response.Items) != 0 || response.HasMore {
		t.Fatal("offset past end was not empty")
	}
}

func TestLobbyHistoryValidationAndUninstalledTools(t *testing.T) {
	server := restoreTestServer(t)
	t.Setenv("PATH", t.TempDir())
	for _, query := range []string{"", "tool=invalid", "tool=codex&scope=other", "tool=codex&sort=other", "tool=codex&limit=0", "tool=codex&limit=x", "tool=codex&offset=-1", "tool=codex&offset=x"} {
		recorder := httptest.NewRecorder()
		server.lobbyHistorySessions(recorder, httptest.NewRequest("GET", "/api/history/sessions?"+query, nil))
		if recorder.Code != 400 {
			t.Fatalf("query %q accepted: %d", query, recorder.Code)
		}
	}
	for _, key := range []string{"codex", "antigravity"} {
		response := historyResponse(t, server, "tool="+key)
		if response.Installed || response.Items == nil || len(response.Items) != 0 || response.HasMore || response.NextOffset != -1 {
			t.Fatalf("not-installed response: %#v", response)
		}
	}
}

func TestLobbyHistoryPreviewDoesNotCreateOrSwitch(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	server := restoreTestServer(t)
	id := newUUID()
	writeLobbyClaude(t, server.baseDir, id, "Preview question", time.Now().UnixMilli())
	active := addRestoreTestSession(server, "unchanged")
	active.State["threadId"] = "original"
	recorder := httptest.NewRecorder()
	server.lobbyHistoryPreview(recorder, httptest.NewRequest("GET", "/api/history/preview?tool=claude-code&id="+id, nil))
	var response struct {
		Success  bool             `json:"success"`
		Messages []map[string]any `json:"messages"`
	}
	if recorder.Code != 200 || json.Unmarshal(recorder.Body.Bytes(), &response) != nil || !response.Success || len(response.Messages) != 2 {
		t.Fatalf("bad preview: %d %s", recorder.Code, recorder.Body.String())
	}
	if response.Messages[0]["kind"] != "user" || response.Messages[0]["text"] != "Preview question" || response.Messages[1]["kind"] != "assistant" {
		t.Fatalf("bad preview messages: %#v", response.Messages)
	}
	if len(server.sessions.List()) != 1 || active.State["threadId"] != "original" {
		t.Fatal("preview mutated active sessions")
	}
	recorder = httptest.NewRecorder()
	server.lobbyHistoryPreview(recorder, httptest.NewRequest("GET", "/api/history/preview?tool=claude-code&id=../escape", nil))
	if recorder.Code != 400 {
		t.Fatal("accepted path traversal")
	}
}

func TestHistoryDateParsingAndAntigravityTranscriptFallback(t *testing.T) {
	stamp := time.Date(2026, 12, 7, 21, 0, 0, 0, time.UTC)
	for _, value := range []any{stamp.Format(time.RFC3339Nano), stamp.Unix(), stamp.UnixMilli(), float64(stamp.UnixMilli()), json.Number("1796677200000"), "1796677200"} {
		if got := historyMillis(value); got != stamp.UnixMilli() {
			t.Fatalf("timestamp %#v: got %d want %d", value, got, stamp.UnixMilli())
		}
	}
	original := time.Local
	time.Local = time.FixedZone("test", 8*3600)
	defer func() { time.Local = original }()
	if historyDateKey(stamp.UnixMilli(), 0) != "2026-12-08" || historyDateKey(0, stamp.UnixMilli()) != "2026-12-08" || historyDateKey(0, 0) != "" {
		t.Fatal("date keys do not use local time or fallback")
	}
	t.Setenv("HOME", t.TempDir())
	id := newUUID()
	path := antigravityNativeTranscriptPath(id)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	data := `{"type":"USER_INPUT","created_at":"2026-12-07T21:00:00Z","content":"First question"}` + "\n"
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	mod := stamp.Add(time.Hour)
	if err := os.Chtimes(path, mod, mod); err != nil {
		t.Fatal(err)
	}
	item := lobbyHistoryItem{ID: id}
	fillAntigravityHistoryMetadata(&item)
	if item.CreatedAt != stamp.UnixMilli() || item.UpdatedAt != mod.UnixMilli() {
		t.Fatalf("missing ACP time fallback failed: %#v", item)
	}
	known := lobbyHistoryItem{ID: id, CreatedAt: 1, UpdatedAt: 2}
	fillAntigravityHistoryMetadata(&known)
	if known.CreatedAt != 1 || known.UpdatedAt != 2 {
		t.Fatal("known timestamps were overwritten")
	}
}

func TestLobbyRestoreIdempotenceAndBadDirectory(t *testing.T) {
	server := restoreTestServer(t)
	active := addRestoreTestSession(server, "already-open")
	active.State["threadId"] = "native-id"
	body := `{"toolKey":"codex","nativeId":"native-id","workingDirectory":"/does/not/exist"}`
	// Existing identity wins even when caller supplies an obsolete directory.
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			recorder := httptest.NewRecorder()
			server.lobbyHistoryRestore(recorder, httptest.NewRequest("POST", "/api/history/restore", strings.NewReader(body)))
			var response map[string]any
			_ = json.Unmarshal(recorder.Body.Bytes(), &response)
			if recorder.Code != 200 || response["alreadyOpen"] != true || mapValue(response["session"])["id"] != active.ID {
				t.Errorf("idempotence failed: %d %s", recorder.Code, recorder.Body.String())
			}
		}()
	}
	wg.Wait()
	if len(server.sessions.List()) != 1 {
		t.Fatal("idempotent restores created duplicate sessions")
	}
	for _, body := range []string{`{}`, `{"toolKey":"bad","nativeId":"native"}`, `{"toolKey":"codex","nativeId":"../bad"}`, `{"toolKey":"codex","nativeId":"other-id","workingDirectory":"/does/not/exist"}`} {
		recorder := httptest.NewRecorder()
		server.lobbyHistoryRestore(recorder, httptest.NewRequest("POST", "/api/history/restore", strings.NewReader(body)))
		if recorder.Code != 400 {
			t.Fatalf("invalid restore accepted: %s", body)
		}
	}
}

func TestLobbyHistoryRestoresWithSharedProbeAndCloses(t *testing.T) {
	historyFixtureCLI(t)
	server := restoreTestServer(t)
	t.Cleanup(func() { server.closeHistoryProbes(context.Background()); server.sessions.Close(context.Background()) })
	response := historyResponse(t, server, "tool=codex&scope=all")
	if !response.Installed || len(response.Items) == 0 || server.historyProbes.codex == nil || len(server.sessions.List()) != 0 {
		t.Fatalf("standalone history probe failed: %#v", response)
	}
	probe := server.historyProbes.codex
	_ = historyResponse(t, server, "tool=codex&scope=all")
	if server.historyProbes.codex != probe {
		t.Fatal("history requests created separate probes")
	}
	id := response.Items[0].ID
	body, _ := json.Marshal(map[string]any{"toolKey": "codex", "nativeId": id, "name": "Restored window"})
	for _, already := range []bool{false, true} {
		recorder := httptest.NewRecorder()
		server.lobbyHistoryRestore(recorder, httptest.NewRequest("POST", "/api/history/restore", strings.NewReader(string(body))))
		var reply map[string]any
		_ = json.Unmarshal(recorder.Body.Bytes(), &reply)
		if recorder.Code != 200 || reply["alreadyOpen"] != already || mapValue(reply["session"])["name"] != "Restored window" {
			t.Fatalf("restore result: %d %s", recorder.Code, recorder.Body.String())
		}
	}
	if len(server.sessions.List()) != 1 {
		t.Fatal("restore created duplicate active sessions")
	}
	item := historyResponse(t, server, "tool=codex&scope=all").Items[0]
	if item.ID == id && item.ActiveSessionID == "" {
		t.Fatal("restored conversation was not marked active")
	}
	server.closeHistoryProbes(context.Background())
	if server.historyProbes.codex != nil || !server.historyProbes.closed {
		t.Fatal("shutdown left probe alive")
	}
}

type historyResumeStub struct {
	stubProvider
	calls int
	err   error
}

func (provider *historyResumeStub) Resume(context.Context, string) error {
	provider.calls++
	return provider.err
}

func TestCommonClaudeResumeHydratesTranscript(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	server := restoreTestServer(t)
	id := newUUID()
	writeLobbyClaude(t, server.baseDir, id, "Historical question", time.Now().UnixMilli())
	session := newSession("claude", "Claude", "claude-structured", ToolInfo{Key: "claude-code"}, server.baseDir)
	provider := &historyResumeStub{}
	session.Provider = provider
	if err := server.resumeSessionByNativeID(context.Background(), session, id); err != nil {
		t.Fatal(err)
	}
	if provider.calls != 1 {
		t.Fatal("native resume was not called")
	}
	found := false
	for _, message := range session.Messages {
		if message["kind"] == "user" && message["text"] == "Historical question" {
			found = true
		}
	}
	if !found {
		t.Fatal("Claude transcript was not hydrated")
	}
	provider.err = errors.New("native unavailable")
	if err := server.resumeSessionByNativeID(context.Background(), session, id); err == nil {
		t.Fatal("resume error was hidden")
	}
}

func TestLobbyCodexListReusesActiveProviderWithServerCwd(t *testing.T) {
	provider, writes, _ := historyTestProvider(t)
	server := &Server{baseDir: "/lobby-project", sessions: NewSessionManager("/lobby-project")}
	server.sessions.sessions[provider.session.ID] = provider.session
	// The binary only needs to exist; this test intercepts the active RPC.
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	recorder := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		server.lobbyHistorySessions(recorder, httptest.NewRequest("GET", "/api/history/sessions?tool=codex&limit=7&sort=created_at", nil))
		close(done)
	}()
	request := historyTestRequest(t, writes)
	params := mapValue(request["params"])
	if params["cwd"] != "/lobby-project" || params["limit"] != float64(7) || params["sortKey"] != "created_at" {
		t.Fatalf("wrong lobby query: %#v", params)
	}
	provider.handleRPC(map[string]any{"id": request["id"], "result": map[string]any{"data": []any{map[string]any{"id": "listed", "cwd": "/lobby-project", "createdAt": 1700000000, "updatedAt": 1700000010, "preview": "Question"}}, "nextCursor": "page2"}})
	<-done
	var response lobbyHistoryResponse
	_ = json.Unmarshal(recorder.Body.Bytes(), &response)
	if recorder.Code != 200 || len(response.Items) != 1 || response.NextCursor != "page2" || !response.HasMore || response.Items[0].UpdatedAt != 1700000010000 || response.Items[0].DateKey == "" || server.historyProbes.codex != nil {
		t.Fatalf("bad active provider result: %d %s", recorder.Code, recorder.Body.String())
	}
	// Avoid invoking Close on the fake exec.Cmd used by historyTestProvider.
	provider.mu.Lock()
	provider.cmd = (*exec.Cmd)(nil)
	provider.mu.Unlock()
}

func TestLobbyAntigravityReadOnlyProbeAndPreview(t *testing.T) {
	historyFixtureCLI(t)
	server := restoreTestServer(t)
	t.Cleanup(func() { server.closeHistoryProbes(context.Background()); server.sessions.Close(context.Background()) })
	response := historyResponse(t, server, "tool=antigravity")
	if !response.Installed || len(response.Items) == 0 || response.Items[0].DateKey == "" {
		t.Fatalf("ACP history metadata: %#v", response)
	}
	probe := server.historyProbes.antigravity
	if probe == nil || !probe.historyOnly || probe.nativeID != "" || len(server.sessions.List()) != 0 {
		t.Fatal("listing created a native or live conversation")
	}
	recorder := httptest.NewRecorder()
	server.lobbyHistoryPreview(recorder, httptest.NewRequest("GET", "/api/history/preview?tool=antigravity&id=agy-history", nil))
	if recorder.Code != 200 || !strings.Contains(recorder.Body.String(), "Historical fixture prompt") || probe.nativeID != "" || len(server.sessions.List()) != 0 {
		t.Fatalf("preview mutated probe or live sessions: %d %s", recorder.Code, recorder.Body.String())
	}
}

func TestLobbyAntigravityMetadataFillsPreviewFromTranscript(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	id := newUUID()
	path := antigravityNativeTranscriptPath(id)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"USER_INPUT","created_at":"2026-12-07T01:00:00Z","content":"<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>"}`,
		`{"type":"PLANNER_RESPONSE","created_at":"2026-12-07T01:00:02Z","content":"Hi there"}`,
		`{"type":"USER_INPUT","created_at":"2026-12-07T02:00:00Z","content":"<USER_REQUEST>\n请帮我设计一份说明书大纲\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>"}`,
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	item := lobbyHistoryItem{ID: id, CreatedAt: 1733533200000, UpdatedAt: 1733536800000}
	fillAntigravityHistoryMetadata(&item)
	if item.Preview != "请帮我设计一份说明书大纲" {
		t.Fatalf("expected unwrapped user preview, got %q", item.Preview)
	}
}

func TestLobbyRestoreFailureDeletesCreatedSession(t *testing.T) {
	lifecycleHome(t)
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	server := restoreTestServer(t)
	recorder := httptest.NewRecorder()
	server.lobbyHistoryRestore(recorder, httptest.NewRequest("POST", "/api/history/restore", strings.NewReader(`{"toolKey":"claude-code","nativeId":"missing"}`)))
	if recorder.Code != 400 || !strings.Contains(recorder.Body.String(), "history is unavailable") || len(server.sessions.List()) != 0 {
		t.Fatalf("failed restore left an active window: %d %s", recorder.Code, recorder.Body.String())
	}
}
