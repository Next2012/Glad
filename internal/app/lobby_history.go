package app

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const lobbyHistoryProbeIdle = 60 * time.Second

type lobbyHistoryProbes struct {
	mu          sync.Mutex
	codex       *CodexProvider
	antigravity *AntigravityProvider
	timer       *time.Timer
	generation  uint64
	closed      bool
}

type lobbyHistoryItem struct {
	ID              string `json:"id"`
	ToolKey         string `json:"toolKey"`
	ToolLabel       string `json:"toolLabel"`
	Title           string `json:"title"`
	Preview         string `json:"preview"`
	Cwd             string `json:"cwd"`
	Branch          string `json:"branch"`
	CreatedAt       int64  `json:"createdAt"`
	UpdatedAt       int64  `json:"updatedAt"`
	DateKey         string `json:"dateKey"`
	ActiveSessionID string `json:"activeSessionId"`
}

type lobbyHistoryResponse struct {
	Success    bool               `json:"success"`
	Tool       string             `json:"tool"`
	Installed  bool               `json:"installed"`
	Items      []lobbyHistoryItem `json:"items"`
	HasMore    bool               `json:"hasMore"`
	NextCursor string             `json:"nextCursor"`
	NextOffset int                `json:"nextOffset"`
}

func validHistoryTool(tool string) bool {
	return tool == "codex" || tool == "claude-code" || tool == "antigravity"
}

// Listing metadata does not need to launch every installed CLI for --version.
func historyToolInfo(key string) ToolInfo {
	for _, candidate := range supportedTools {
		if candidate.Key != key {
			continue
		}
		if path, err := exec.LookPath(candidate.Command); err == nil {
			candidate.Command = path
			candidate.Installed = true
		}
		return candidate
	}
	return ToolInfo{Key: key}
}

func validHistoryID(id string) bool {
	return strings.TrimSpace(id) != "" && id != "." && id != ".." && len(id) <= 256 && !strings.ContainsAny(id, "/\\\x00")
}

func (server *Server) registerLobbyHistoryRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/history/sessions", server.lobbyHistorySessions)
	mux.HandleFunc("GET /api/history/preview", server.lobbyHistoryPreview)
	mux.HandleFunc("POST /api/history/restore", server.lobbyHistoryRestore)
}

func (probes *lobbyHistoryProbes) closeLocked(ctx context.Context) {
	if probes.codex != nil {
		_ = probes.codex.Close(ctx)
		probes.codex.session.cancel()
		probes.codex = nil
	}
	if probes.antigravity != nil {
		_ = probes.antigravity.Close(ctx)
		probes.antigravity.cleanupPermissionProfile()
		probes.antigravity.session.cancel()
		probes.antigravity = nil
	}
}

func (server *Server) closeHistoryProbes(ctx context.Context) {
	probes := &server.historyProbes
	probes.mu.Lock()
	defer probes.mu.Unlock()
	probes.closed = true
	probes.generation++
	if probes.timer != nil {
		probes.timer.Stop()
	}
	probes.closeLocked(ctx)
}

// A probe lease spans the RPC, so idle eviction cannot close a process in use.
func (server *Server) leaseHistoryProbe(tool ToolInfo) (Provider, func(), error) {
	probes := &server.historyProbes
	probes.mu.Lock()
	if probes.closed {
		probes.mu.Unlock()
		return nil, nil, errors.New("server is shutting down")
	}
	probes.generation++
	generation := probes.generation
	if probes.timer != nil {
		probes.timer.Stop()
	}
	var provider Provider
	if tool.Key == "codex" {
		if probes.codex == nil {
			session := newSession(newUUID(), "History", "codex-structured", tool, server.baseDir)
			session.names = server.sessions.names
			probes.codex = NewCodexProvider(session, nil)
			session.Provider = probes.codex
		}
		provider = probes.codex
	} else {
		if probes.antigravity == nil {
			session := newSession(newUUID(), "History", "antigravity-structured", tool, server.baseDir)
			session.names = server.sessions.names
			probes.antigravity = NewAntigravityProvider(session, nil)
			probes.antigravity.historyOnly = true
			session.Provider = probes.antigravity
		}
		provider = probes.antigravity
	}
	release := func() {
		probes.timer = time.AfterFunc(lobbyHistoryProbeIdle, func() {
			probes.mu.Lock()
			defer probes.mu.Unlock()
			if probes.generation != generation || probes.closed {
				return
			}
			probes.closeLocked(context.Background())
		})
		probes.mu.Unlock()
	}
	return provider, release, nil
}

func (server *Server) historyProvider(tool ToolInfo) (Provider, func(), error) {
	for _, session := range server.sessions.sessionPointers() {
		session.mu.RLock()
		closed := session.closed
		session.mu.RUnlock()
		if closed || session.Tool.Key != tool.Key {
			continue
		}
		switch provider := session.Provider.(type) {
		case *CodexProvider:
			provider.mu.Lock()
			alive := !provider.closed && provider.cmd != nil
			provider.mu.Unlock()
			if alive {
				return provider, func() {}, nil
			}
		case *AntigravityProvider:
			provider.mu.Lock()
			alive := !provider.closed && provider.ready && provider.cmd != nil
			provider.mu.Unlock()
			if alive {
				return provider, func() {}, nil
			}
		}
	}
	return server.leaseHistoryProbe(tool)
}

func historyMillis(value any) int64 {
	if number, ok := value.(json.Number); ok {
		value = string(number)
	}
	if text, ok := value.(string); ok {
		if parsed, err := time.Parse(time.RFC3339Nano, text); err == nil {
			return parsed.UnixMilli()
		}
		number, err := strconv.ParseFloat(text, 64)
		if err != nil {
			return 0
		}
		value = number
	}
	return timestampMillis(value)
}

func historyDateKey(updated, created int64) string {
	if updated <= 0 {
		updated = created
	}
	if updated <= 0 {
		return ""
	}
	return time.UnixMilli(updated).In(time.Local).Format("2006-01-02")
}

func (server *Server) decorateHistoryItem(item *lobbyHistoryItem, tool ToolInfo) {
	item.ToolKey, item.ToolLabel = tool.Key, tool.DisplayName
	stored, exists, err := server.sessions.names.lookup(tool.Key, item.Cwd, item.ID)
	if err == nil && exists && strings.TrimSpace(stored.Name) != "" {
		item.Title = stored.Name
	} else if (tool.Key == "codex" || tool.Key == "antigravity") && item.Title == tool.Key {
		// listThreadPage supplies the window default when no name was saved.
		// In the lobby, an unnamed conversation uses its prompt summary.
		item.Title = ""
	}
	item.Title = firstNonEmpty(item.Title, codexPreviewText(item.Preview, 100), codexPreviewText(item.ID, 12))
	item.DateKey = historyDateKey(item.UpdatedAt, item.CreatedAt)
	for _, session := range server.sessions.sessionPointers() {
		session.mu.RLock()
		matches := !session.closed && session.Tool.Key == tool.Key && sessionNativeConversationID(session) == item.ID
		session.mu.RUnlock()
		if matches {
			item.ActiveSessionID = session.ID
			break
		}
	}
}

func matchesHistorySearch(item lobbyHistoryItem, search string) bool {
	search = strings.ToLower(strings.TrimSpace(search))
	return search == "" || strings.Contains(strings.ToLower(item.Title+"\n"+item.Preview+"\n"+item.Cwd), search)
}

func sortHistoryItems(items []lobbyHistoryItem, sortKey string) {
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i].UpdatedAt, items[j].UpdatedAt
		if sortKey == "created_at" {
			a, b = items[i].CreatedAt, items[j].CreatedAt
		}
		if a == b {
			return items[i].ID < items[j].ID
		}
		return a > b
	})
}

func (server *Server) lobbyHistorySessions(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	key := query.Get("tool")
	scope, sortKey := firstNonEmpty(query.Get("scope"), "cwd"), firstNonEmpty(query.Get("sort"), "updated_at")
	if !validHistoryTool(key) || scope != "cwd" && scope != "all" || sortKey != "updated_at" && sortKey != "created_at" {
		respondError(w, 400, errors.New("invalid tool, scope or sort"))
		return
	}
	limit, offset := 40, 0
	if text := query.Get("limit"); text != "" {
		value, err := strconv.Atoi(text)
		if err != nil || value < 1 {
			respondError(w, 400, errors.New("limit must be a positive integer"))
			return
		}
		limit = min(value, 100)
	}
	if text := query.Get("offset"); text != "" {
		value, err := strconv.Atoi(text)
		if err != nil || value < 0 {
			respondError(w, 400, errors.New("offset must be a nonnegative integer"))
			return
		}
		offset = value
	}
	tool := historyToolInfo(key)
	response := lobbyHistoryResponse{Success: true, Tool: key, Installed: tool.Installed, Items: []lobbyHistoryItem{}, NextOffset: -1}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if key == "claude-code" {
		items, err := server.claudeLobbyHistory(ctx, scope == "all")
		if err != nil {
			respondError(w, 500, err)
			return
		}
		for _, item := range items {
			server.decorateHistoryItem(&item, tool)
			if matchesHistorySearch(item, query.Get("search")) {
				response.Items = append(response.Items, item)
			}
		}
		sortHistoryItems(response.Items, sortKey)
		start := min(offset, len(response.Items))
		end := start + min(limit, len(response.Items)-start)
		response.HasMore = end < len(response.Items)
		response.Items = response.Items[start:end]
		if response.HasMore {
			response.NextOffset = end
		}
	} else if tool.Installed {
		provider, release, err := server.historyProvider(tool)
		if err != nil {
			respondError(w, 500, err)
			return
		}
		defer release()
		cursor := query.Get("cursor")
		skip := 0
		var raw []map[string]any
		var next string
		if key == "codex" {
			raw, next, err = provider.(*CodexProvider).listThreadPage(ctx, codexThreadQuery{Cursor: cursor, Sort: sortKey, AllDirectories: scope == "all", WorkingDirectory: server.baseDir, Limit: limit})
		} else {
			cursor, skip, err = decodeLobbyHistoryCursor(cursor)
			if err != nil {
				respondError(w, 400, err)
				return
			}
			raw, next, err = provider.(*AntigravityProvider).listSessions(ctx, cursor, scope == "all", server.baseDir)
		}
		if err != nil {
			respondError(w, 500, err)
			return
		}
		for _, entry := range raw {
			item := lobbyHistoryItem{ID: stringValue(entry["id"]), Title: firstNonEmpty(stringValue(entry["title"]), stringValue(entry["name"])), Preview: stringValue(entry["preview"]), Cwd: stringValue(entry["cwd"]), Branch: stringValue(entry["branch"])}
			// Codex listThreadPage already normalizes timestamps to milliseconds.
			if key == "codex" {
				item.CreatedAt, item.UpdatedAt = numberInt64(entry["createdAt"]), numberInt64(entry["updatedAt"])
			} else {
				item.CreatedAt, item.UpdatedAt = historyMillis(entry["createdAt"]), historyMillis(entry["updatedAt"])
				fillAntigravityHistoryMetadata(&item)
			}
			if scope == "cwd" && filepath.Clean(item.Cwd) != filepath.Clean(server.baseDir) {
				continue
			}
			server.decorateHistoryItem(&item, tool)
			if matchesHistorySearch(item, query.Get("search")) {
				response.Items = append(response.Items, item)
			}
		}
		sortHistoryItems(response.Items, sortKey)
		if key == "antigravity" {
			start := min(skip, len(response.Items))
			end := start + min(limit, len(response.Items)-start)
			if end < len(response.Items) {
				next = encodeLobbyHistoryCursor(cursor, end)
			}
			response.Items = response.Items[start:end]
		}
		response.NextCursor, response.HasMore = next, next != ""
	}
	respondJSON(w, 200, response)
}

type lobbyHistoryCursor struct {
	Cursor string `json:"cursor"`
	Offset int    `json:"offset"`
}

func encodeLobbyHistoryCursor(cursor string, offset int) string {
	data, _ := json.Marshal(lobbyHistoryCursor{cursor, offset})
	return "glad:" + base64.RawURLEncoding.EncodeToString(data)
}
func decodeLobbyHistoryCursor(cursor string) (string, int, error) {
	if !strings.HasPrefix(cursor, "glad:") {
		return cursor, 0, nil
	}
	data, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(cursor, "glad:"))
	var decoded lobbyHistoryCursor
	if err == nil {
		err = json.Unmarshal(data, &decoded)
	}
	if err != nil || decoded.Offset < 0 {
		return "", 0, errors.New("invalid history cursor")
	}
	return decoded.Cursor, decoded.Offset, nil
}

func fillAntigravityHistoryMetadata(item *lobbyHistoryItem) {
	if item.CreatedAt > 0 && item.UpdatedAt > 0 && strings.TrimSpace(item.Preview) != "" {
		return
	}
	path := antigravityNativeTranscriptPath(item.ID)
	if info, err := os.Stat(path); err == nil && item.UpdatedAt <= 0 {
		item.UpdatedAt = info.ModTime().UnixMilli()
	}
	if item.CreatedAt <= 0 || strings.TrimSpace(item.Preview) == "" {
		messages := antigravityReadTranscriptTimes(path)
		var lastUser, lastAssistant string
		for _, message := range messages {
			if item.CreatedAt <= 0 {
				if timestamp := numberInt64(message["createdAt"]); timestamp > 0 {
					item.CreatedAt = timestamp
				}
			}
			kind, text := stringValue(message["kind"]), strings.TrimSpace(stringValue(message["text"]))
			if text == "" {
				continue
			}
			if kind == "user" {
				lastUser = text
			} else if kind == "assistant" {
				lastAssistant = text
			}
		}
		if strings.TrimSpace(item.Preview) == "" {
			if summary := firstNonEmpty(lastUser, lastAssistant); summary != "" {
				item.Preview = codexPreviewText(summary, 600)
			}
		}
	}
	if item.CreatedAt <= 0 {
		item.CreatedAt = item.UpdatedAt
	}
	if item.UpdatedAt <= 0 {
		item.UpdatedAt = item.CreatedAt
	}
}

func (server *Server) claudeLobbyHistory(ctx context.Context, all bool) ([]lobbyHistoryItem, error) {
	pattern := filepath.Join(claudeProjectDir(server.baseDir), "*.jsonl")
	if all {
		pattern = filepath.Join(filepath.Dir(claudeProjectDir(server.baseDir)), "*", "*.jsonl")
	}
	files, err := filepath.Glob(pattern)
	if err != nil {
		return nil, err
	}
	items := []lobbyHistoryItem{}
	for _, path := range files {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		item, err := readClaudeLobbyItem(path)
		if err != nil {
			continue
		}
		if !all {
			item.Cwd = server.baseDir
		}
		items = append(items, item)
	}
	return items, nil
}

func readClaudeLobbyItem(path string) (lobbyHistoryItem, error) {
	item := lobbyHistoryItem{ID: strings.TrimSuffix(filepath.Base(path), ".jsonl")}
	file, err := os.Open(path)
	if err != nil {
		return item, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return item, err
	}
	item.UpdatedAt = info.ModTime().UnixMilli()
	scan := bufio.NewScanner(file)
	scan.Buffer(make([]byte, 64<<10), 64<<20)
	for scan.Scan() {
		var record map[string]any
		if json.Unmarshal(scan.Bytes(), &record) != nil || boolValue(record["isSidechain"]) {
			continue
		}
		item.Cwd = firstNonEmpty(item.Cwd, stringValue(record["cwd"]))
		item.Branch = firstNonEmpty(stringValue(record["gitBranch"]), item.Branch)
		if stamp := historyMillis(record["timestamp"]); stamp > 0 && (item.CreatedAt == 0 || stamp < item.CreatedAt) {
			item.CreatedAt = stamp
		}
		if item.Preview == "" {
			item.Preview = codexPreviewText(claudeTranscriptUserText(record), 600)
		}
		if stringValue(record["type"]) == "summary" {
			item.Title = stringValue(record["summary"])
		}
	}
	if item.CreatedAt <= 0 {
		item.CreatedAt = item.UpdatedAt
	}
	return item, scan.Err()
}

func (server *Server) lobbyHistoryPreview(w http.ResponseWriter, r *http.Request) {
	key, id := r.URL.Query().Get("tool"), r.URL.Query().Get("id")
	if !validHistoryTool(key) || !validHistoryID(id) {
		respondError(w, 400, errors.New("valid tool and id are required"))
		return
	}
	cwd := firstNonEmpty(r.URL.Query().Get("cwd"), server.baseDir)
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	var messages []map[string]any
	var err error
	if key == "claude-code" {
		messages, err = readClaudeTranscriptFile(cwd, id)
	} else {
		tool := historyToolInfo(key)
		if !tool.Installed {
			respondError(w, 400, fmt.Errorf("%s is not installed", key))
			return
		}
		provider, release, probeErr := server.historyProvider(tool)
		if probeErr != nil {
			respondError(w, 500, probeErr)
			return
		}
		defer release()
		if key == "codex" {
			messages, err = provider.(*CodexProvider).previewThread(ctx, id)
		} else {
			if local := antigravityReadTranscriptTimes(antigravityNativeTranscriptPath(id)); len(local) > 0 {
				messages = local
			} else {
				messages, err = provider.(*AntigravityProvider).preview(ctx, id, cwd)
			}
		}
	}
	if err != nil {
		respondError(w, 400, err)
		return
	}
	result := []map[string]any{}
	for _, message := range messages {
		kind, text := stringValue(message["kind"]), stringValue(message["text"])
		if (kind == "user" || kind == "assistant") && strings.TrimSpace(text) != "" {
			result = append(result, map[string]any{"kind": kind, "text": codexPreviewText(text, 2000)})
		}
	}
	if len(result) > 12 {
		result = result[len(result)-12:]
	}
	respondJSON(w, 200, map[string]any{"success": true, "messages": result})
}

func (server *Server) findHistorySession(tool, id string) *Session {
	for _, session := range server.sessions.sessionPointers() {
		session.mu.RLock()
		match := !session.closed && session.Tool.Key == tool && sessionNativeConversationID(session) == id
		session.mu.RUnlock()
		if match {
			return session
		}
	}
	return nil
}

func (server *Server) lobbyHistoryRestore(w http.ResponseWriter, r *http.Request) {
	var input struct {
		ToolKey          string `json:"toolKey"`
		NativeID         string `json:"nativeId"`
		WorkingDirectory string `json:"workingDirectory"`
		Name             string `json:"name"`
	}
	if err := decodeJSON(r, &input); err != nil {
		respondError(w, 400, err)
		return
	}
	input.NativeID = strings.TrimSpace(input.NativeID)
	if !validHistoryTool(input.ToolKey) || !validHistoryID(input.NativeID) {
		respondError(w, 400, errors.New("valid toolKey and nativeId are required"))
		return
	}
	// Serialize lookup + creation + native binding, including simultaneous clicks.
	server.historyRestoreMu.Lock()
	defer server.historyRestoreMu.Unlock()
	if existing := server.findHistorySession(input.ToolKey, input.NativeID); existing != nil {
		respondJSON(w, 200, map[string]any{"success": true, "alreadyOpen": true, "session": existing.listItem()})
		return
	}
	cwd := input.WorkingDirectory
	if strings.TrimSpace(cwd) == "" {
		cwd = server.baseDir
	} else if !filepath.IsAbs(cwd) {
		cwd = filepath.Join(server.baseDir, cwd)
	}
	cwd = filepath.Clean(cwd)
	if info, err := os.Stat(cwd); err != nil || !info.IsDir() {
		respondError(w, 400, fmt.Errorf("working directory does not exist: %s", cwd))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	session, err := server.sessions.Create(ctx, CreateSessionRequest{ToolKey: input.ToolKey, WorkingDirectory: cwd})
	if err != nil {
		respondError(w, 400, err)
		return
	}
	if err = server.resumeSessionByNativeID(ctx, session, input.NativeID); err != nil {
		server.sessions.Delete(context.Background(), session.ID)
		respondError(w, 400, err)
		return
	}
	if strings.TrimSpace(input.Name) != "" {
		session.mu.Lock()
		name := strings.TrimSpace(input.Name)
		err = session.names.write(session.Tool.Key, session.WorkingDirectory, sessionNativeConversationID(session), sessionName{name, true})
		if err == nil {
			session.Name, session.NameManual = name, true
			session.nameRevision++
			session.publishLocked(map[string]any{"type": "session-renamed", "name": name})
		}
		session.mu.Unlock()
		if err != nil {
			server.sessions.Delete(context.Background(), session.ID)
			respondError(w, 400, err)
			return
		}
	}
	respondJSON(w, 200, map[string]any{"success": true, "alreadyOpen": false, "session": session.listItem()})
}
