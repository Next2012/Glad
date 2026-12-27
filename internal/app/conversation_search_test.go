package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func conversationSearchTestServer(t *testing.T) (*Server, *Session) {
	t.Helper()
	session := newSession("search-session", "Search", "antigravity-structured", ToolInfo{Key: "antigravity", DisplayName: "Antigravity"}, t.TempDir())
	t.Cleanup(session.cancel)
	manager := NewSessionManager(t.TempDir())
	manager.sessions[session.ID] = session
	return &Server{sessions: manager}, session
}
func conversationSearchRequest(t *testing.T, server *Server, target string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	mux := http.NewServeMux()
	server.registerConversationSearchRoutes(mux)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest("GET", target, nil))
	var data map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &data); err != nil {
		t.Fatalf("invalid response %d: %s", response.Code, response.Body.String())
	}
	if response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("search response was cacheable")
	}
	return response, data
}
func conversationSearchItems(t *testing.T, data map[string]any) []map[string]any {
	t.Helper()
	items, ok := data["items"].([]any)
	if !ok {
		t.Fatalf("items must be an array: %#v", data)
	}
	result := []map[string]any{}
	for _, item := range items {
		result = append(result, mapValue(item))
	}
	return result
}

func TestConversationSearchFullHistoryFiltersPaginationAndDetail(t *testing.T) {
	server, session := conversationSearchTestServer(t)
	oldPrompt := strings.Repeat("Very old context ", 1000) + "historicOnly needle"
	for i := 0; i < 90; i++ {
		turn := fmt.Sprintf("turn-%d", i)
		prompt := fmt.Sprintf("Prompt needle %d", i)
		if i == 0 {
			prompt = oldPrompt
		}
		for _, kind := range []string{"turn-start", "user", "reasoning", "tool", "assistant"} {
			text := "excluded-secret"
			if kind == "user" {
				text = prompt
			}
			if kind == "assistant" {
				text = fmt.Sprintf("Reply NEEDLE %d needle", i)
			}
			session.appendMessage(map[string]any{"id": fmt.Sprintf("%s-%d", kind, i), "kind": kind, "threadId": "root", "turnId": turn, "createdAt": int64(1000 + i*10), "text": text})
		}
	}
	for _, extra := range []map[string]any{
		{"kind": "assistant", "text": "excluded-secret", "turnId": "child", "isRootTurn": false},
		{"kind": "user", "text": "excluded-secret", "turnId": "child", "subagentId": "child"},
		{"kind": "assistant", "text": "excluded-secret", "turnId": "child", "parentToolUseId": "parent"},
		{"kind": "task-plan", "text": "excluded-secret"}, {"kind": "event", "text": "excluded-secret"},
	} {
		session.appendMessage(extra)
	}
	_, data := conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=needle&limit=2&offset=1")
	items := conversationSearchItems(t, data)
	if data["mode"] != "session" || data["totalTurns"] != float64(90) || data["totalMatches"] != float64(270) || data["hasMore"] != true || len(items) != 2 || items[0]["turnNumber"] != float64(89) || items[1]["turnNumber"] != float64(88) {
		t.Fatalf("full-history search: %#v", data)
	}
	if !reflect.DeepEqual(items[0]["matchedRoles"], []any{"user", "assistant"}) || len(sliceValue(items[0]["snippets"])) != 2 {
		t.Fatal("matched roles/snippets lost")
	}
	for _, test := range []struct {
		query          string
		turns, matches int
	}{{"role=user", 90, 90}, {"role=assistant", 90, 180}, {"caseSensitive=1", 90, 180}, {"caseSensitive=true&role=assistant", 90, 90}} {
		_, data := conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=needle&"+test.query)
		if data["totalTurns"] != float64(test.turns) || data["totalMatches"] != float64(test.matches) {
			t.Fatalf("filter %s: %#v", test.query, data)
		}
	}
	// Capitalization can find exactly the upper-case occurrence in every reply.
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=NEEDLE&caseSensitive=true&role=user")
	if data["totalMatches"] != float64(0) {
		t.Fatal("case-sensitive user search folded case")
	}
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=excluded-secret")
	if len(conversationSearchItems(t, data)) != 0 || data["totalTurns"] != float64(0) {
		t.Fatalf("non-official text leaked: %#v", data)
	}
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=needle&memberId=room-only-filter")
	if data["totalMatches"] != float64(270) {
		t.Fatal("a room-only member filter changed session search")
	}
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=historicOnly")
	items = conversationSearchItems(t, data)
	if len(items) != 1 || items[0]["turnNumber"] != float64(1) || !strings.Contains(stringValue(mapsFromAny(items[0]["snippets"])[0]["text"]), "historicOnly") {
		t.Fatalf("old deferred text not searchable: %#v", data)
	}
	key := stringValue(items[0]["id"])
	response, detail := conversationSearchRequest(t, server, "/api/sessions/search-session/search-turn?turnKey="+url.QueryEscape(key))
	if response.Code != 200 || detail["id"] != key || detail["turnNumber"] != float64(1) || detail["createdAt"] != float64(1000) || mapValue(detail["prompt"])["text"] != oldPrompt || len(sliceValue(detail["replies"])) != 1 || mapsFromAny(detail["replies"])[0]["authorName"] != "Antigravity" {
		t.Fatalf("full turn detail: %#v", detail)
	}
	if mapValue(detail["prompt"])["id"] != "user-0" || mapValue(detail["prompt"])["authorName"] != "You" {
		t.Fatal("prompt identity changed")
	}
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=needle&offset=1000000000")
	if len(conversationSearchItems(t, data)) != 0 || data["hasMore"] != false || data["totalTurns"] != float64(90) {
		t.Fatal("out-of-range pagination failed")
	}
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=needle&limit=1000&offset=-1")
	if data["limit"] != float64(100) || data["offset"] != float64(0) || len(conversationSearchItems(t, data)) != 90 || data["hasMore"] != false {
		t.Fatal("pagination limits not normalized")
	}
	for _, q := range []string{"", " ", "\n\t"} {
		_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q="+url.QueryEscape(q))
		if data["totalTurns"] != float64(0) || data["totalMatches"] != float64(0) || len(conversationSearchItems(t, data)) != 0 || data["hasMore"] != false || data["limit"] != float64(30) {
			t.Fatal("blank query did not return an empty result")
		}
	}
	for _, test := range []struct {
		path   string
		status int
	}{{"/api/sessions/search-session/search-turn", 400}, {"/api/sessions/search-session/search-turn?turnKey=missing", 404}, {"/api/sessions/missing/search?q=needle", 404}, {"/api/sessions/search-session/search?q=x&role=tool", 400}} {
		response, _ := conversationSearchRequest(t, server, test.path)
		if response.Code != test.status {
			t.Fatalf("%s: %d", test.path, response.Code)
		}
	}
}

func TestConversationSearchTurnsStructuredTextAndUTF8(t *testing.T) {
	server, session := conversationSearchTestServer(t)
	appendMessage := func(id, kind, thread, turn, text string, content any) {
		session.appendMessage(map[string]any{"id": id, "kind": kind, "threadId": thread, "turnId": turn, "text": text, "content": content})
	}
	appendMessage("orphan", "assistant", "", "", "topic orphan", nil)
	appendMessage("first", "user", "", "", "topic first", nil)
	appendMessage("answer", "assistant", "", "", "topic answer", nil)
	appendMessage("a", "user", "a", "same", "topic A", nil)
	appendMessage("a-answer", "assistant", "a", "same", "topic A reply", nil)
	appendMessage("b", "user", "b", "same", "topic B", nil)
	appendMessage("b-answer", "assistant", "b", "same", "topic B reply", nil)
	appendMessage("a-followup", "user", "a", "same", "topic A followup", nil)
	appendMessage("a-reply-2", "assistant", "a", "same", "topic A final", nil)
	appendMessage("last", "user", "", "", "topic last", nil)
	_, data := conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=topic")
	items := conversationSearchItems(t, data)
	if len(items) != 5 || items[0]["turnNumber"] != float64(5) {
		t.Fatalf("turn grouping: %#v", data)
	}
	_, orphan := conversationSearchRequest(t, server, "/api/sessions/search-session/search-turn?turnKey=orphan")
	if orphan["prompt"] != nil || len(sliceValue(orphan["replies"])) != 1 {
		t.Fatalf("assistant-only turn: %#v", orphan)
	}
	key := stringValue(items[2]["id"])
	_, detail := conversationSearchRequest(t, server, "/api/sessions/search-session/search-turn?turnKey="+url.QueryEscape(key))
	if len(sliceValue(detail["replies"])) != 2 || mapValue(detail["prompt"])["text"] != "topic A\n\ntopic A followup" {
		t.Fatalf("same-ID grouping or thread scope: %#v", detail)
	}
	appendMessage("new", "user", "", "", "new turn", nil)
	_, stable := conversationSearchRequest(t, server, "/api/sessions/search-session/search-turn?turnKey="+url.QueryEscape(key))
	if !reflect.DeepEqual(stable, detail) {
		t.Fatal("appending a new turn changed an existing detail key")
	}
	text := strings.Repeat("İ", 100) + "中文目标" + strings.Repeat("你好", 100)
	appendMessage("unicode", "user", "", "", text, nil)
	for _, sensitive := range []string{"0", "1"} {
		_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q="+url.QueryEscape("中文目标")+"&caseSensitive="+sensitive)
		snippet := stringValue(mapsFromAny(conversationSearchItems(t, data)[0]["snippets"])[0]["text"])
		if !utf8.ValidString(snippet) || !strings.Contains(snippet, "中文目标") || !strings.HasPrefix(snippet, "…") || !strings.HasSuffix(snippet, "…") || utf8.RuneCountInString(snippet) > 142 {
			t.Fatalf("invalid Unicode context: %q", snippet)
		}
	}
	appendMessage("literal", "user", "", "", "literal [a-z]+", nil)
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q="+url.QueryEscape("[a-z]+"))
	if data["totalMatches"] != float64(1) {
		t.Fatal("query interpreted as a regex")
	}
	appendMessage("structured", "user", "", "", "", []any{map[string]any{"type": "text", "text": "structured prompt"}, map[string]any{"type": "tool_result", "content": "private-result"}})
	appendMessage("structured-answer", "assistant", "", "", "", []any{map[string]any{"type": "thinking", "thinking": "private-result"}, map[string]any{"type": "text", "text": "structured reply"}, map[string]any{"type": "tool_use", "name": "private-result"}})
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=structured")
	items = conversationSearchItems(t, data)
	if len(items) != 1 || items[0]["matchCount"] != float64(2) {
		t.Fatalf("structured text lost: %#v", data)
	}
	_, data = conversationSearchRequest(t, server, "/api/sessions/search-session/search?q=private-result")
	if data["totalMatches"] != float64(0) {
		t.Fatal("Claude content leaked tools/thinking into search")
	}
	session.appendMessage(map[string]any{"id": "nested", "kind": "user", "message": map[string]any{"content": []any{
		map[string]any{"type": "text", "text": "nested text"},
		map[string]any{"type": "tool_result", "content": "private-result"},
		map[string]any{"type": "text", "text": "second block"},
	}}})
	_, detail = conversationSearchRequest(t, server, "/api/sessions/search-session/search-turn?turnKey=nested")
	if mapValue(detail["prompt"])["text"] != "nested text\nsecond block" {
		t.Fatal("nested Claude text blocks were lost or mixed with tool output")
	}
}

func roomSearchTestServer(t *testing.T) (*Server, RoomRecord, RoomMemberRecord, RoomMemberRecord, string, string) {
	t.Helper()
	manager, first, _, room, m1 := newRuntimeRoomTest(t)
	first.Name = "Worker A"
	second := newSession("second-search", "Worker B", "codex-structured", ToolInfo{Key: "codex"}, t.TempDir())
	second.Provider = &stubProvider{}
	t.Cleanup(second.cancel)
	manager.sessions.sessions[second.ID] = second
	m2, err := manager.AddSession(room.ID, second.ID)
	if err != nil {
		t.Fatal(err)
	}
	promptLong := "line 1\nline 2\nline 3\n" + strings.Repeat("完整历史上下文", 1500) + " needle historic-room"
	replyLong := "reply 1\nreply 2\nreply 3\n" + strings.Repeat("正式回复内容", 1700) + " needle buried-reply"
	entries := []RoomEntryRecord{}
	for i := 0; i < 45; i++ {
		member, session := m1, first
		if i%2 == 1 {
			member, session = m2, second
		}
		prompt := fmt.Sprintf("Prompt needle %d", i)
		reply := fmt.Sprintf("Reply needle %d", i)
		if i == 1 {
			prompt, reply = promptLong, replyLong
		}
		sender := ""
		if i%2 == 1 {
			sender = m1.ID
		}
		entries = append(entries, RoomEntryRecord{ID: fmt.Sprintf("question-%d", i), Type: "user", UserText: prompt, SenderMemberID: sender, CreatedAt: int64(1000 + i*10)}, RoomEntryRecord{ID: fmt.Sprintf("reply-%d", i), Type: "session", MemberID: member.ID, SourceSessionID: session.ID, NativeTurnID: fmt.Sprintf("native-%d", i), TriggerEntryID: fmt.Sprintf("question-%d", i), Status: "completed", CreatedAt: int64(1001 + i*10)})
		session.appendMessage(map[string]any{"id": fmt.Sprintf("native-u%d", i), "kind": "user", "turnId": fmt.Sprintf("native-%d", i), "text": "native question", "isRootTurn": true})
		session.appendMessage(map[string]any{"id": fmt.Sprintf("native-a%d", i), "kind": "assistant", "turnId": fmt.Sprintf("native-%d", i), "text": reply, "isRootTurn": true})
	}
	for _, kind := range []string{"tool", "reasoning", "task-plan", "event"} {
		first.appendMessage(map[string]any{"kind": kind, "turnId": "native-0", "text": "NONOFFICIAL_SECRET"})
	}
	first.appendMessage(map[string]any{"kind": "assistant", "turnId": "native-0", "text": "NONOFFICIAL_SECRET", "isRootTurn": false})
	for _, kind := range []string{"user", "assistant"} {
		first.appendMessage(map[string]any{"kind": kind, "turnId": "child-turn", "text": "NONOFFICIAL_SECRET", "subagentId": "child"})
	}
	second.appendMessage(map[string]any{"kind": "assistant", "turnId": "late", "text": "Late needle reply", "isRootTurn": true})
	first.appendMessage(map[string]any{"kind": "assistant", "turnId": "orphan", "text": "Orphan needle reply", "isRootTurn": true})
	entries = append(entries, RoomEntryRecord{ID: "late", Type: "session", MemberID: m2.ID, SourceSessionID: second.ID, NativeTurnID: "late", TriggerEntryID: "question-0", Status: "completed", CreatedAt: 2000}, RoomEntryRecord{ID: "orphan", Type: "session", MemberID: m1.ID, NativeTurnID: "orphan", TriggerEntryID: "missing-user", Status: "completed", CreatedAt: 2001})
	if err := manager.mutate(room.ID, func(saved *RoomRecord) error { saved.Entries = entries; return nil }); err != nil {
		t.Fatal(err)
	}
	return &Server{sessions: manager.sessions, rooms: manager}, room, m1, m2, promptLong, replyLong
}

func TestRoomSearchFullHistoryDeferredEntriesAndDetail(t *testing.T) {
	server, room, m1, m2, promptLong, replyLong := roomSearchTestServer(t)
	path := "/api/rooms/" + room.ID
	page, err := server.rooms.GetPage(room.ID, false, roomPageQuery{Around: "question-1"})
	if err != nil {
		t.Fatal(err)
	}
	deferred := false
	for _, entry := range page["entries"].([]map[string]any) {
		if entry["id"] == "question-1" {
			deferred = boolValue(entry["textDeferred"])
			if strings.Contains(stringValue(entry["text"]), "historic-room") {
				t.Fatal("fixture prompt was not deferred")
			}
		}
	}
	if !deferred {
		t.Fatal("fixture must exercise deferred history")
	}
	_, data := conversationSearchRequest(t, server, path+"/search?q=needle&limit=2&offset=44")
	items := conversationSearchItems(t, data)
	if data["mode"] != "room" || data["totalTurns"] != float64(46) || data["totalMatches"] != float64(92) || len(items) != 2 || items[0]["turnNumber"] != float64(2) || items[1]["id"] != "question-0" || data["hasMore"] != false {
		t.Fatalf("full room search: %#v", data)
	}
	if len(sliceValue(data["members"])) != 2 {
		t.Fatal("members omitted")
	}
	_, data = conversationSearchRequest(t, server, path+"/search?q=historic-room")
	items = conversationSearchItems(t, data)
	if len(items) != 1 || items[0]["id"] != "question-1" {
		t.Fatalf("deferred prompt missing: %#v", data)
	}
	_, detail := conversationSearchRequest(t, server, path+"/search-detail?entryId=question-1")
	if mapValue(detail["prompt"])["text"] != promptLong || mapsFromAny(detail["replies"])[0]["text"] != replyLong || detail["turnNumber"] != float64(2) {
		t.Fatal("room detail truncated full content")
	}
	if mapValue(detail["prompt"])["authorName"] != "Worker A" || mapValue(detail["prompt"])["authorColor"] != m1.AvatarColor {
		t.Fatal("member-authored prompt identity lost")
	}
	_, data = conversationSearchRequest(t, server, path+"/search?q=buried-reply")
	if data["totalMatches"] != float64(1) {
		t.Fatal("long reply beyond preview was not searched")
	}
	_, detail = conversationSearchRequest(t, server, path+"/search-detail?entryId=question-0")
	replies := mapsFromAny(detail["replies"])
	if len(replies) != 2 || replies[0]["id"] != "reply-0" || replies[1]["id"] != "late" || replies[1]["memberId"] != m2.ID || replies[1]["sessionId"] != "second-search" || mapValue(detail["prompt"])["authorName"] != "You" {
		t.Fatalf("TriggerEntryID pairing: %#v", detail)
	}
	if strings.Contains(stringValue(detail), "NONOFFICIAL_SECRET") {
		t.Fatal("room details leaked child/tool text")
	}
	_, detail = conversationSearchRequest(t, server, path+"/search-detail?entryId=orphan")
	if detail["prompt"] != nil || len(sliceValue(detail["replies"])) != 1 {
		t.Fatal("orphan session entry not its own turn")
	}
	_, data = conversationSearchRequest(t, server, path+"/search?q=NONOFFICIAL_SECRET")
	if data["totalTurns"] != float64(0) {
		t.Fatalf("room search leaked child/tool/thinking: %#v", data)
	}
	for _, test := range []struct {
		params         string
		turns, matches int
	}{{"role=user", 45, 45}, {"role=assistant", 46, 47}, {"role=session", 46, 47}, {"role=assistant&memberId=" + m2.ID, 23, 23}, {"role=user&memberId=" + m2.ID, 0, 0}, {"role=user&memberId=" + m1.ID, 22, 22}, {"caseSensitive=1", 0, 0}} {
		q := "needle"
		if test.params == "caseSensitive=1" {
			q = "NEEDLE"
		}
		_, data = conversationSearchRequest(t, server, path+"/search?q="+q+"&"+test.params)
		if data["totalTurns"] != float64(test.turns) || data["totalMatches"] != float64(test.matches) {
			t.Fatalf("room filter %s: %#v", test.params, data)
		}
	}
	_, data = conversationSearchRequest(t, server, path+"/search?q=needle&memberId="+m2.ID+"&limit=100")
	for _, item := range conversationSearchItems(t, data) {
		if item["id"] == "question-0" {
			authors := mapsFromAny(item["replyAuthors"])
			if len(authors) != 2 || authors[0]["matched"] != false || authors[1]["matched"] != true || item["authorName"] != "You" {
				t.Fatalf("reply author chips: %#v", item)
			}
		}
	}
	_, data = conversationSearchRequest(t, server, path+"/search?q=%20%20")
	if data["totalTurns"] != float64(0) || data["hasMore"] != false || len(conversationSearchItems(t, data)) != 0 || len(sliceValue(data["members"])) != 2 {
		t.Fatal("blank room search must keep member filters")
	}
	for _, test := range []struct {
		path   string
		status int
	}{{path + "/search-detail", 400}, {path + "/search-detail?entryId=missing", 404}, {"/api/rooms/" + newUUID() + "/search?q=x", 404}, {path + "/search?q=x&role=tool", 400}} {
		response, _ := conversationSearchRequest(t, server, test.path)
		if response.Code != test.status {
			t.Fatalf("%s: %d", test.path, response.Code)
		}
	}
}

func TestRoomSearchLeftMembersAndUpdatedOfficialReplies(t *testing.T) {
	server, room, _, m2, _, _ := roomSearchTestServer(t)
	if err := server.rooms.mutate(room.ID, func(saved *RoomRecord) error {
		for i := range saved.Members {
			if saved.Members[i].ID == m2.ID {
				saved.Members[i].LeftAt = 1
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	_, data := conversationSearchRequest(t, server, "/api/rooms/"+room.ID+"/search?q=needle&memberId="+m2.ID)
	if data["totalMatches"] != float64(23) {
		t.Fatal("left member's historical replies disappeared")
	}
	found := false
	for _, member := range mapsFromAny(data["members"]) {
		if member["id"] == m2.ID {
			found = member["left"] == true && member["name"] == "Worker B"
		}
	}
	if !found {
		t.Fatal("left member metadata missing")
	}
	session := server.sessions.Get("second-search")
	session.patchMessage("native-a1", map[string]any{"text": "Updated official reply NEW-MATCH"})
	_, data = conversationSearchRequest(t, server, "/api/rooms/"+room.ID+"/search?q=NEW-MATCH")
	if data["totalMatches"] != float64(1) {
		t.Fatal("search reused stale projected reply text")
	}
}

func TestConversationSearchAndRoomSearchRequireGlobalAuth(t *testing.T) {
	server, room, _, _, _, _ := roomSearchTestServer(t)
	server.auth = NewAuthManager(filepath.Join(t.TempDir(), "auth.json"))
	if err := server.auth.SetPassword("search-password"); err != nil {
		t.Fatal(err)
	}
	// Register the production mux so a missing registerRoutes hook is caught too.
	mux := http.NewServeMux()
	server.registerRoutes(mux)
	handler := noCache(server.authMiddleware(mux))
	for _, path := range []string{"/api/sessions/anything/search?q=x", "/api/sessions/anything/search-turn?turnKey=x", "/api/rooms/" + room.ID + "/search?q=x", "/api/rooms/" + room.ID + "/search-detail?entryId=question-0"} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest("GET", path, nil))
		var data map[string]any
		json.Unmarshal(response.Body.Bytes(), &data)
		if response.Code != 401 || data["code"] != "AUTH_REQUIRED" {
			t.Fatalf("search auth bypass %s: %d %s", path, response.Code, response.Body.String())
		}
	}
	token, err := server.auth.issueSession("")
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest("GET", "/api/rooms/"+room.ID+"/search?q=needle", nil)
	request.AddCookie(&http.Cookie{Name: "glad_auth", Value: token})
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != 200 || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("authorized search failed: %d %s", response.Code, response.Body.String())
	}
}
