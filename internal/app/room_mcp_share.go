package app

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode"
)

func (server *Server) registerRoomShareRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/rooms/{id}/mcp-share", server.roomMCPShare)
	mux.HandleFunc("PUT /api/rooms/{id}/mcp-share", server.roomMCPShare)
	for _, method := range []string{"GET", "POST", "OPTIONS", "DELETE"} {
		mux.HandleFunc(method+" /api/mcp/rooms/{roomId}", server.sharedRoomMCPHTTP)
	}
}
func (server *Server) roomMCPShare(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	room, err := server.rooms.GetRecord(r.PathValue("id"))
	if err != nil {
		server.writeRoomError(w, err)
		return
	}
	if r.Method == "PUT" {
		if !sameOrigin(r) {
			respondError(w, 403, errors.New("Same-origin request required"))
			return
		}
		var input struct {
			Enabled  bool   `json:"enabled"`
			Password string `json:"password"`
		}
		if err := decodeJSON(r, &input); err != nil {
			respondError(w, 400, err)
			return
		}
		if input.Enabled && (len(input.Password) < 4 || len(input.Password) > 128 || strings.IndexFunc(input.Password, unicode.IsControl) >= 0) {
			respondError(w, 400, errors.New("Sharing password must be 4 to 128 bytes without control characters"))
			return
		}
		if len(input.Password) > 128 || strings.IndexFunc(input.Password, unicode.IsControl) >= 0 {
			respondError(w, 400, errors.New("Invalid sharing password"))
			return
		}
		err = server.rooms.mutate(r.PathValue("id"), func(saved *RoomRecord) error {
			saved.MCPShare = &RoomMCPShareConfig{Enabled: input.Enabled, Password: input.Password, UpdatedAt: millis()}
			return nil
		})
		if err != nil {
			server.writeRoomError(w, err)
			return
		}
		room, err = server.rooms.GetRecord(r.PathValue("id"))
		if err != nil {
			server.writeRoomError(w, err)
			return
		}
	}
	respondJSON(w, 200, server.roomMCPSharePayload(r, room))
}
func hostIsLoopback(host string) bool {
	if parsed, _, err := net.SplitHostPort(host); err == nil {
		host = parsed
	}
	host = strings.Trim(host, "[]")
	return strings.EqualFold(host, "localhost") || (net.ParseIP(host) != nil && net.ParseIP(host).IsLoopback())
}
func (server *Server) roomMCPSharePayload(r *http.Request, room RoomRecord) map[string]any {
	cfg := RoomMCPShareConfig{}
	if room.MCPShare != nil {
		cfg = *room.MCPShare
	}
	port := server.listenPort
	if port == 0 {
		port = server.port
	}
	path := "/api/mcp/rooms/" + url.PathEscape(room.ID)
	localURL := "http://" + net.JoinHostPort("127.0.0.1", strconv.Itoa(port)) + path
	urls := []string{}
	for _, ip := range lanAddresses() {
		urls = append(urls, "http://"+net.JoinHostPort(ip, strconv.Itoa(port))+path)
	}
	defaultURL := localURL
	if len(urls) > 0 {
		defaultURL = urls[0]
	}
	if r.Host != "" && !hostIsLoopback(r.Host) {
		scheme := "http"
		if requestHTTPS(r) {
			scheme = "https"
		}
		defaultURL = scheme + "://" + r.Host + path
	}
	return map[string]any{"success": true, "roomId": room.ID, "historyId": room.ID, "roomName": room.Name, "enabled": cfg.Enabled, "hasPassword": cfg.Password != "", "password": cfg.Password, "updatedAt": cfg.UpdatedAt, "urls": urls, "localUrl": localURL, "defaultUrl": defaultURL}
}
func (server *Server) sharedRoomMCPHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS, DELETE")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id")
	w.Header().Set("Access-Control-Expose-Headers", "WWW-Authenticate")
	if r.Method == "OPTIONS" {
		w.WriteHeader(204)
		return
	}
	room, err := server.rooms.store.Get(r.PathValue("roomId"))
	credential := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	want := ""
	if room.MCPShare != nil {
		want = room.MCPShare.Password
	}
	actualHash, wantHash := sha256.Sum256([]byte(credential)), sha256.Sum256([]byte(want))
	if err != nil || room.MCPShare == nil || !room.MCPShare.Enabled || want == "" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") || subtle.ConstantTimeCompare(actualHash[:], wantHash[:]) != 1 {
		w.Header().Set("WWW-Authenticate", `Bearer realm="glad-room-mcp"`)
		respondError(w, 401, errors.New("Invalid group sharing credential"))
		return
	}
	if r.Method == "DELETE" {
		w.WriteHeader(204)
		return
	}
	if r.Method != "POST" {
		w.Header().Set("Allow", "POST, OPTIONS, DELETE")
		w.WriteHeader(405)
		return
	}
	var rpc struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	rpcError := func(code int, message string) {
		id := rpc.ID
		if len(id) == 0 {
			id = json.RawMessage("null")
		}
		respondJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": message}})
	}
	if err := decodeJSON(r, &rpc); err != nil {
		rpcError(-32700, "Parse error")
		return
	}
	if rpc.JSONRPC != "2.0" || rpc.Method == "" {
		rpcError(-32600, "Invalid Request")
		return
	}
	if len(rpc.ID) > 0 && string(rpc.ID) != "null" {
		var id any
		if json.Unmarshal(rpc.ID, &id) != nil {
			rpcError(-32600, "Invalid Request")
			return
		}
		switch id.(type) {
		case string, float64:
		default:
			rpcError(-32600, "Invalid Request")
			return
		}
	}
	if len(rpc.ID) == 0 {
		w.WriteHeader(202)
		return
	}
	var result any
	switch rpc.Method {
	case "initialize":
		var params struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		if len(rpc.Params) > 0 && json.Unmarshal(rpc.Params, &params) != nil {
			rpcError(-32602, "Invalid params")
			return
		}
		version := params.ProtocolVersion
		switch version {
		case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
		default:
			version = "2025-03-26"
		}
		result = map[string]any{"protocolVersion": version, "capabilities": map[string]any{"tools": map[string]any{}}, "serverInfo": map[string]any{"name": "glad-room", "version": buildVersion}}
	case "ping":
		result = map[string]any{}
	case "tools/list":
		result = map[string]any{"tools": sharedRoomMCPTools()}
	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if json.Unmarshal(rpc.Params, &params) != nil || params.Name == "" {
			rpcError(-32602, "Invalid params")
			return
		}
		data, err := server.rooms.CallSharedRoomMCP(r.Context(), room.ID, params.Name, params.Arguments)
		// The credential may have rotated while a native history query was running.
		current, readErr := server.rooms.store.Get(room.ID)
		if readErr != nil || current.MCPShare == nil || !current.MCPShare.Enabled || current.MCPShare.Password != want {
			rpcError(-32000, "Group sharing changed while reading")
			return
		}
		text := ""
		if err != nil {
			text = err.Error()
		} else {
			body, marshalErr := json.Marshal(data)
			if marshalErr != nil {
				rpcError(-32603, fmt.Sprint(marshalErr))
				return
			}
			text = string(body)
		}
		result = map[string]any{"content": []map[string]any{{"type": "text", "text": text}}, "isError": err != nil}
	default:
		rpcError(-32601, "Method not found")
		return
	}
	respondJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": rpc.ID, "result": result})
}
