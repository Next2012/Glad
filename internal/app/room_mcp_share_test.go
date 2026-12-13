package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func sharedRoomTestServer(t *testing.T) (*Server, RoomRecord, http.Handler) {
	t.Helper()
	manager, _, _, room, _ := newRuntimeRoomTest(t)
	server := &Server{rooms: manager, sessions: manager.sessions, listenPort: 3001}
	mux := http.NewServeMux()
	server.registerRoomRoutes(mux)
	server.registerRoomShareRoutes(mux)
	return server, room, mux
}
func sharedRPC(t *testing.T, handler http.Handler, id, password, body string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest("POST", "http://localhost/api/mcp/rooms/"+id, strings.NewReader(body))
	request.Header.Set("Authorization", "Bearer "+password)
	out := httptest.NewRecorder()
	handler.ServeHTTP(out, request)
	return out
}
func TestRoomMCPShareManagementPersistenceRedactionAndFork(t *testing.T) {
	server, room, handler := sharedRoomTestServer(t)
	path := "/api/rooms/" + room.ID + "/mcp-share"
	for _, password := range []string{"abc", "abc\nsecret", strings.Repeat("x", 129)} {
		body, _ := json.Marshal(map[string]any{"enabled": true, "password": password})
		if out := authRequest(handler, "PUT", path, string(body), nil, "http://glad.local"); out.Code != 400 {
			t.Fatalf("invalid sharing password accepted: %d", out.Code)
		}
	}
	if out := authRequest(handler, "PUT", path, `{"enabled":true,"password":"shared-secret"}`, nil, "http://foreign"); out.Code != 403 {
		t.Fatal("cross-origin management accepted")
	}
	out := authRequest(handler, "PUT", path, `{"enabled":true,"password":"shared-secret"}`, nil, "http://glad.local")
	if out.Code != 200 || out.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("share management: %d %s", out.Code, out.Body.String())
	}
	var payload map[string]any
	json.Unmarshal(out.Body.Bytes(), &payload)
	if payload["roomId"] != room.ID || payload["historyId"] != room.ID || payload["password"] != "shared-secret" || payload["hasPassword"] != true || payload["enabled"] != true || payload["defaultUrl"] != "http://glad.local/api/mcp/rooms/"+room.ID || payload["localUrl"] != "http://127.0.0.1:3001/api/mcp/rooms/"+room.ID {
		t.Fatalf("management contract: %#v", payload)
	}
	persisted, err := server.rooms.store.Get(room.ID)
	if err != nil || persisted.MCPShare == nil || persisted.MCPShare.Password != "shared-secret" {
		t.Fatal("sharing config not persisted")
	}
	for _, path := range []string{"/api/rooms", "/api/rooms/" + room.ID, "/api/room-history", "/api/room-history/" + room.ID} {
		out := authRequest(handler, "GET", path, "", nil, "")
		if out.Code != 200 || strings.Contains(out.Body.String(), "shared-secret") || strings.Contains(out.Body.String(), `"mcpShare":`) || (path != "/api/room-history" && !strings.Contains(out.Body.String(), `"mcpShareEnabled":true`)) {
			t.Fatalf("leaking or missing public flag %s: %d %s", path, out.Code, out.Body.String())
		}
	}
	fork, err := server.rooms.CopyHistory(room.ID)
	if err != nil || fork.MCPShare != nil {
		t.Fatalf("fork copied credentials: %#v %v", fork.MCPShare, err)
	}
	request := httptest.NewRequest("GET", "http://localhost"+path, nil)
	payload = server.roomMCPSharePayload(request, persisted)
	if !strings.Contains(payload["defaultUrl"].(string), "/api/mcp/rooms/"+room.ID) {
		t.Fatal("missing fallback URL")
	}
	// The live room stream must use the same redacted model.
	host := httptest.NewServer(handler)
	defer host.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(host.URL, "http")+"/ws/rooms", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	_, data, err := conn.Read(ctx)
	if err != nil || strings.Contains(string(data), "shared-secret") || !strings.Contains(string(data), `"mcpShareEnabled":true`) {
		t.Fatalf("WS redaction: %s %v", data, err)
	}
}
func TestSharedRoomMCPProtocolIsolationAndReadOnlyTools(t *testing.T) {
	server, room, handler := sharedRoomTestServer(t)
	server.auth = NewAuthManager(filepath.Join(t.TempDir(), "auth.json"))
	if err := server.auth.SetPassword("web-secret"); err != nil {
		t.Fatal(err)
	}
	handler = server.authMiddleware(handler)
	if out := authRequest(handler, "GET", "/api/rooms/"+room.ID+"/mcp-share", "", nil, ""); out.Code != 401 {
		t.Fatal("management bypassed global password")
	}
	if err := server.rooms.mutate(room.ID, func(saved *RoomRecord) error {
		saved.MCPShare = &RoomMCPShareConfig{Enabled: true, Password: "shared-secret", UpdatedAt: millis()}
		saved.Entries = append(saved.Entries, RoomEntryRecord{ID: "note", Type: "user", UserText: "Group evidence", CreatedAt: millis()})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	other, err := server.rooms.Create("Private group")
	if err != nil {
		t.Fatal(err)
	}
	for _, password := range []string{"", "wrong"} {
		out := sharedRPC(t, handler, room.ID, password, `{"jsonrpc":"2.0","id":1,"method":"ping"}`)
		if out.Code != 401 || out.Header().Get("WWW-Authenticate") != `Bearer realm="glad-room-mcp"` {
			t.Fatalf("credential accepted: %d", out.Code)
		}
	}
	if out := sharedRPC(t, handler, other.ID, "shared-secret", `{"jsonrpc":"2.0","id":1,"method":"ping"}`); out.Code != 401 {
		t.Fatal("disabled room accepted")
	}
	for _, test := range []struct {
		method string
		status int
	}{{"OPTIONS", 204}, {"GET", 405}, {"DELETE", 204}} {
		req := httptest.NewRequest(test.method, "http://localhost/api/mcp/rooms/"+room.ID, nil)
		req.Header.Set("Authorization", "Bearer shared-secret")
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		if out.Code != test.status || out.Header().Get("Access-Control-Allow-Origin") != "*" {
			t.Fatalf("method %s: %d", test.method, out.Code)
		}
	}
	out := sharedRPC(t, handler, room.ID, "shared-secret", `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}`)
	if out.Code != 200 || !strings.Contains(out.Body.String(), `"tools":{}`) || !strings.Contains(out.Body.String(), `"serverInfo":`) {
		t.Fatal(out.Body.String())
	}
	if out := sharedRPC(t, handler, room.ID, "shared-secret", `{"jsonrpc":"2.0","method":"notifications/initialized"}`); out.Code != 202 {
		t.Fatalf("notification: %d", out.Code)
	}
	out = sharedRPC(t, handler, room.ID, "shared-secret", `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	var response struct {
		Result struct {
			Tools []map[string]any `json:"tools"`
		} `json:"result"`
	}
	json.Unmarshal(out.Body.Bytes(), &response)
	if len(response.Result.Tools) != 5 {
		t.Fatalf("tool catalog: %s", out.Body.String())
	}
	for _, tool := range response.Result.Tools {
		for _, required := range stringsFromAny(mapValue(tool["inputSchema"])["required"]) {
			if required == "roomId" {
				t.Fatal("bound room must be optional")
			}
		}
	}
	for _, tool := range []string{"list_rooms", "room_members", "room_turns", "room_turn_details", "room_references"} {
		args := map[string]any{}
		if tool == "room_references" {
			args["entryId"] = "note"
		}
		result, err := server.rooms.CallSharedRoomMCP(context.Background(), room.ID, tool, args)
		if err != nil {
			t.Fatalf("%s: %v", tool, err)
		}
		data, _ := json.Marshal(result)
		if strings.Contains(string(data), other.Name) || strings.Contains(string(data), other.ID) || strings.Contains(string(data), "shared-secret") {
			t.Fatalf("cross-room leak: %s", data)
		}
		args["roomId"] = other.ID
		if _, err := server.rooms.CallSharedRoomMCP(context.Background(), room.ID, tool, args); err == nil {
			t.Fatalf("cross-room %s accepted", tool)
		}
	}
	for _, tool := range []string{"send_message", "dispatch", "set_supervisor", "room_send_message", "unknown"} {
		if _, err := server.rooms.CallSharedRoomMCP(context.Background(), room.ID, tool, map[string]any{}); err == nil {
			t.Fatalf("control tool accepted: %s", tool)
		}
	}
	out = sharedRPC(t, handler, room.ID, "shared-secret", `{"jsonrpc":"2.0","id":"read","method":"tools/call","params":{"name":"list_rooms","arguments":{}}}`)
	if !strings.Contains(out.Body.String(), `"isError":false`) || !strings.Contains(out.Body.String(), room.ID) || strings.Contains(out.Body.String(), other.ID) {
		t.Fatal(out.Body.String())
	}
	out = sharedRPC(t, handler, room.ID, "shared-secret", `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"room_send_message","arguments":{}}}`)
	if !strings.Contains(out.Body.String(), `"isError":true`) {
		t.Fatal("write tool accepted over HTTP")
	}
	for _, test := range []struct{ body, code string }{{"{", "-32700"}, {`{"method":"ping","id":1}`, "-32600"}, {`{"jsonrpc":"2.0","method":"unknown","id":1}`, "-32601"}} {
		out := sharedRPC(t, handler, room.ID, "shared-secret", test.body)
		if !strings.Contains(out.Body.String(), test.code) {
			t.Fatalf("RPC error: %s", out.Body.String())
		}
	}
}
