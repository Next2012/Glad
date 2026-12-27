package app

import (
	"encoding/base64"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const conversationSearchSnippetRunes = 140

type conversationSearchMessage struct {
	ID                               string `json:"id"`
	MemberID                         string `json:"memberId,omitempty"`
	SessionID                        string `json:"sessionId,omitempty"`
	AuthorName                       string `json:"authorName"`
	AuthorColor                      string `json:"authorColor,omitempty"`
	CreatedAt                        int64  `json:"createdAt"`
	Text                             string `json:"text"`
	role, senderID, threadID, turnID string
}

type conversationSearchTurn struct {
	ID         string                      `json:"id"`
	TurnNumber int                         `json:"turnNumber"`
	CreatedAt  int64                       `json:"createdAt"`
	Prompt     *conversationSearchMessage  `json:"prompt"`
	Replies    []conversationSearchMessage `json:"replies"`
	order      int
}

type conversationSearchQuery struct {
	text, role, memberID string
	caseSensitive        bool
	limit, offset        int
}

func (server *Server) registerConversationSearchRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/sessions/{id}/search", server.searchConversation)
	mux.HandleFunc("GET /api/sessions/{id}/search-turn", server.searchConversationTurn)
	mux.HandleFunc("GET /api/rooms/{id}/search", server.searchRoom)
	mux.HandleFunc("GET /api/rooms/{id}/search-detail", server.searchRoomDetail)
}

func conversationSearchQueryFromRequest(r *http.Request, room bool) (conversationSearchQuery, error) {
	params := r.URL.Query()
	query := conversationSearchQuery{text: params.Get("q"), role: firstNonEmpty(params.Get("role"), "all")}
	if room {
		query.memberID = params.Get("memberId")
	}
	switch query.role {
	case "all", "user", "assistant":
	case "session":
		if !room {
			return query, errors.New("Invalid search role")
		}
	default:
		return query, errors.New("Invalid search role")
	}
	query.caseSensitive = params.Get("caseSensitive") == "1" || strings.EqualFold(params.Get("caseSensitive"), "true")
	query.limit, _ = strconv.Atoi(params.Get("limit"))
	if query.limit <= 0 {
		query.limit = 30
	}
	query.limit = min(query.limit, 100)
	query.offset, _ = strconv.Atoi(params.Get("offset"))
	query.offset = max(query.offset, 0)
	return query, nil
}

func conversationSearchRoot(message map[string]any) bool {
	return !hasFalseRoot(message) && stringValue(message["subagentId"]) == "" && stringValue(message["parentToolUseId"]) == ""
}

// Only plain text blocks are eligible. The general Claude extractor also reads
// tool_result blocks, which must never become searchable prompts or replies.
func conversationSearchText(message map[string]any) string {
	if text := stringValue(message["text"]); text != "" {
		return text
	}
	content := message["content"]
	if content == nil {
		content = mapValue(message["message"])["content"]
	}
	if text, ok := content.(string); ok {
		return text
	}
	parts := []string{}
	for _, raw := range sliceValue(content) {
		block := mapValue(raw)
		if block["type"] == "text" {
			parts = append(parts, stringValue(block["text"]))
		}
	}
	return strings.Join(parts, "\n")
}

func conversationSearchSessionTurns(session *Session) []conversationSearchTurn {
	// Strings are immutable: retain just the eligible fields, then release the
	// session lock before grouping, matching, snippet building, or JSON encoding.
	session.mu.RLock()
	author := firstNonEmpty(session.Tool.DisplayName, session.Tool.Key, "Assistant")
	messages := make([]conversationSearchMessage, 0, len(session.Messages))
	for index, raw := range session.Messages {
		kind := stringValue(raw["kind"])
		if (kind != "user" && kind != "assistant") || !conversationSearchRoot(raw) {
			continue
		}
		name := author
		if kind == "user" {
			name = "You"
		}
		messages = append(messages, conversationSearchMessage{ID: firstNonEmpty(stringValue(raw["id"]), "message:"+strconv.Itoa(index)), AuthorName: name, CreatedAt: numberInt64(raw["createdAt"]), Text: conversationSearchText(raw), role: kind, threadID: stringValue(raw["threadId"]), turnID: stringValue(raw["turnId"])})
	}
	session.mu.RUnlock()
	turns := []conversationSearchTurn{}
	explicit := map[string]int{}
	current := map[string]int{}
	used := map[string]bool{}
	for _, message := range messages {
		index, exists := 0, false
		key := message.ID
		if message.turnID != "" {
			identity := message.threadID + "\x00" + message.turnID
			index, exists = explicit[identity]
			key = "turn:" + base64.RawURLEncoding.EncodeToString([]byte(identity))
		} else if message.role == "assistant" {
			index, exists = current[message.threadID]
		}
		if !exists {
			base := key
			for suffix := 2; used[key]; suffix++ {
				key = base + ":" + strconv.Itoa(suffix)
			}
			used[key] = true
			index = len(turns)
			turns = append(turns, conversationSearchTurn{ID: key, TurnNumber: index + 1, CreatedAt: message.CreatedAt, Replies: []conversationSearchMessage{}})
			if message.turnID != "" {
				explicit[message.threadID+"\x00"+message.turnID] = index
			}
		}
		current[message.threadID] = index
		turn := &turns[index]
		if message.role == "user" {
			if turn.Prompt == nil {
				copy := message
				turn.Prompt = &copy
			} else {
				turn.Prompt.Text += "\n\n" + message.Text
			}
		} else {
			turn.Replies = append(turn.Replies, message)
		}
	}
	return turns
}

func (server *Server) searchConversation(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	session, ok := server.sessionForRoute(w, r)
	if !ok {
		return
	}
	query, err := conversationSearchQueryFromRequest(r, false)
	if err != nil {
		respondError(w, 400, err)
		return
	}
	turns := []conversationSearchTurn{}
	if strings.TrimSpace(query.text) != "" {
		turns = conversationSearchSessionTurns(session)
	}
	respondJSON(w, 200, conversationSearchResults(turns, query, false, nil))
}

func (server *Server) searchConversationTurn(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	session, ok := server.sessionForRoute(w, r)
	if !ok {
		return
	}
	key := r.URL.Query().Get("turnKey")
	if key == "" {
		respondError(w, 400, errors.New("turnKey is required"))
		return
	}
	for _, turn := range conversationSearchSessionTurns(session) {
		if turn.ID == key {
			respondJSON(w, 200, struct {
				Success bool `json:"success"`
				conversationSearchTurn
			}{true, turn})
			return
		}
	}
	notFound(w, "Conversation turn not found")
}

// Keep original text for snippets; lowercase matching can change UTF-8 byte
// widths (for example, İ -> i), but retains rune positions.
func conversationSearchMatch(text string, query conversationSearchQuery) (int, int) {
	needle := query.text
	if !query.caseSensitive {
		text = strings.ToLower(text)
		needle = strings.ToLower(needle)
	}
	index := strings.Index(text, needle)
	if index < 0 {
		return 0, -1
	}
	return strings.Count(text, needle), utf8.RuneCountInString(text[:index])
}

func conversationSearchSnippet(text string, firstMatch int) string {
	start := max(0, firstMatch-conversationSearchSnippetRunes/2)
	end := start + conversationSearchSnippetRunes
	// Walk rather than allocating a rune slice for a potentially multi-MiB reply.
	startByte, endByte, runeIndex := 0, len(text), 0
	for index := range text {
		if runeIndex == start {
			startByte = index
		}
		if runeIndex == end {
			endByte = index
			break
		}
		runeIndex++
	}
	if runeIndex < start {
		startByte = 0
	}
	snippet := strings.ToValidUTF8(text[startByte:endByte], "�")
	if startByte > 0 {
		snippet = "…" + snippet
	}
	if endByte < len(text) {
		snippet += "…"
	}
	return snippet
}

func conversationSearchResults(turns []conversationSearchTurn, query conversationSearchQuery, room bool, members []map[string]any) map[string]any {
	mode := "session"
	if room {
		mode = "room"
	}
	result := map[string]any{"success": true, "mode": mode, "query": query.text, "caseSensitive": query.caseSensitive, "role": query.role, "totalTurns": 0, "totalMatches": 0, "offset": query.offset, "limit": query.limit, "hasMore": false, "items": []map[string]any{}}
	if room {
		result["memberId"] = query.memberID
		result["members"] = members
	}
	if strings.TrimSpace(query.text) == "" {
		return result
	}
	items := []map[string]any{}
	totalTurns, totalMatches := 0, 0
	for index := len(turns) - 1; index >= 0; index-- {
		turn := turns[index]
		type match struct {
			message conversationSearchMessage
			first   int
		}
		matches := []match{}
		count := 0
		userMatched, assistantMatched := false, false
		authorMatches := map[string]bool{}
		consider := func(message conversationSearchMessage) {
			if query.role != "all" && !(query.role == message.role || (query.role == "session" && message.role == "assistant")) {
				return
			}
			if query.memberID != "" && message.senderID != query.memberID {
				return
			}
			hits, first := conversationSearchMatch(message.Text, query)
			if hits == 0 {
				return
			}
			count += hits
			matches = append(matches, match{message, first})
			if message.role == "user" {
				userMatched = true
			} else {
				assistantMatched = true
				authorMatches[message.MemberID] = true
			}
		}
		if turn.Prompt != nil {
			consider(*turn.Prompt)
		}
		for _, reply := range turn.Replies {
			consider(reply)
		}
		if count == 0 {
			continue
		}
		totalTurns++
		totalMatches += count
		if totalTurns <= query.offset || len(items) >= query.limit {
			continue
		}
		roles := []string{}
		if userMatched {
			roles = append(roles, "user")
		}
		if assistantMatched {
			roles = append(roles, "assistant")
		}
		snippets := []map[string]any{}
		seenRoles := map[string]bool{}
		for _, matched := range matches {
			message := matched.message
			if seenRoles[message.role] {
				continue
			}
			seenRoles[message.role] = true
			snippet := map[string]any{"role": message.role, "authorName": message.AuthorName, "text": conversationSearchSnippet(message.Text, matched.first)}
			if room {
				snippet["memberId"] = message.senderID
				snippet["authorColor"] = message.AuthorColor
			}
			snippets = append(snippets, snippet)
		}
		preview := ""
		if turn.Prompt != nil {
			preview = conversationSearchSnippet(turn.Prompt.Text, 0)
		}
		item := map[string]any{"id": turn.ID, "turnNumber": turn.TurnNumber, "createdAt": turn.CreatedAt, "matchCount": count, "matchedRoles": roles, "promptPreview": preview, "snippets": snippets}
		if room {
			author, color := "You", "#0A84FF"
			if turn.Prompt != nil {
				author, color = turn.Prompt.AuthorName, turn.Prompt.AuthorColor
			} else if len(turn.Replies) > 0 {
				author, color = turn.Replies[0].AuthorName, turn.Replies[0].AuthorColor
			}
			item["authorName"], item["authorColor"] = author, color
			authors := []map[string]any{}
			seen := map[string]bool{}
			for _, reply := range turn.Replies {
				if !seen[reply.MemberID] {
					seen[reply.MemberID] = true
					authors = append(authors, map[string]any{"memberId": reply.MemberID, "name": reply.AuthorName, "avatarColor": reply.AuthorColor, "matched": authorMatches[reply.MemberID]})
				}
			}
			item["replyAuthors"] = authors
		}
		items = append(items, item)
	}
	result["items"], result["totalTurns"], result["totalMatches"], result["hasMore"] = items, totalTurns, totalMatches, query.offset < totalTurns && len(items) < totalTurns-query.offset
	return result
}

type roomSearchOfficialTurn struct {
	root    bool
	replies []string
}

func (server *Server) roomSearchTurns(id string) ([]conversationSearchTurn, []map[string]any, error) {
	manager := server.rooms
	room, err := manager.GetRecord(id)
	if err != nil {
		return nil, nil, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	byMember := map[string]RoomMemberRecord{}
	members := []map[string]any{}
	official := map[string]map[string]*roomSearchOfficialTurn{}
	for _, member := range room.Members {
		byMember[member.ID] = member
		members = append(members, map[string]any{"id": member.ID, "name": manager.sessions.memberName(member), "avatarColor": member.AvatarColor, "left": member.LeftAt != 0})
		// Reconcile projected text against source roles: the ordinary room read
		// model may retain the last child-agent reply from an otherwise root turn.
		sources, _, _ := manager.roomMemberSourceMessages(member)
		sourceTurns := map[string]*roomSearchOfficialTurn{}
		for _, source := range sources {
			kind := stringValue(source.Message["kind"])
			if kind != "user" && kind != "assistant" {
				continue
			}
			turn := sourceTurns[source.TurnID]
			if turn == nil {
				turn = &roomSearchOfficialTurn{}
				sourceTurns[source.TurnID] = turn
			}
			if !conversationSearchRoot(source.Message) {
				continue
			}
			turn.root = true
			if kind == "assistant" {
				if text := conversationSearchText(source.Message); text != "" {
					turn.replies = append(turn.replies, text)
				}
			}
		}
		official[member.ID] = sourceTurns
	}
	type entryMessage struct {
		entry   RoomEntryRecord
		message conversationSearchMessage
	}
	entries := []entryMessage{}
	for _, entry := range manager.cachedRoomEntriesLocked(room) {
		if entry.Type != "user" && entry.Type != "session" {
			continue
		}
		native := official[entry.MemberID][entry.NativeTurnID]
		if native != nil && !native.root {
			continue
		}
		public := manager.publicEntryLocked(room, byMember, entry)
		member := byMember[entry.MemberID]
		message := conversationSearchMessage{ID: entry.ID, CreatedAt: entry.CreatedAt, Text: stringValue(public["text"]), role: "user", AuthorName: "You", AuthorColor: "#0A84FF", senderID: firstNonEmpty(entry.SenderMemberID, entry.MemberID)}
		if entry.Type == "session" {
			message.role = "assistant"
			message.MemberID = entry.MemberID
			message.senderID = entry.MemberID
			message.SessionID = firstNonEmpty(entry.SourceSessionID, member.RuntimeSessionID)
			message.AuthorName = firstNonEmpty(manager.sessions.memberName(member), member.ToolName, "Assistant")
			message.AuthorColor = member.AvatarColor
			if native != nil {
				message.Text = strings.Join(native.replies, "\n\n")
			}
		} else if sender, ok := byMember[entry.SenderMemberID]; ok {
			message.AuthorName = manager.sessions.memberName(sender)
			message.AuthorColor = sender.AvatarColor
		}
		entries = append(entries, entryMessage{entry, message})
	}
	turns := []conversationSearchTurn{}
	users := map[string]int{}
	for index, item := range entries {
		if item.entry.Type != "user" {
			continue
		}
		message := item.message
		users[item.entry.ID] = len(turns)
		turns = append(turns, conversationSearchTurn{ID: item.entry.ID, CreatedAt: item.entry.CreatedAt, Prompt: &message, Replies: []conversationSearchMessage{}, order: index})
	}
	for index, item := range entries {
		if item.entry.Type != "session" {
			continue
		}
		if parent, ok := users[item.entry.TriggerEntryID]; ok {
			turns[parent].Replies = append(turns[parent].Replies, item.message)
		} else {
			turns = append(turns, conversationSearchTurn{ID: item.entry.ID, CreatedAt: item.entry.CreatedAt, Replies: []conversationSearchMessage{item.message}, order: index})
		}
	}
	sort.SliceStable(turns, func(i, j int) bool { return turns[i].order < turns[j].order })
	for index := range turns {
		turns[index].TurnNumber = index + 1
	}
	return turns, members, nil
}

func (server *Server) searchRoom(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	query, err := conversationSearchQueryFromRequest(r, true)
	if err != nil {
		respondError(w, 400, err)
		return
	}
	turns, members, err := server.roomSearchTurns(r.PathValue("id"))
	if err != nil {
		server.writeRoomError(w, err)
		return
	}
	respondJSON(w, 200, conversationSearchResults(turns, query, true, members))
}

func (server *Server) searchRoomDetail(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	key := r.URL.Query().Get("entryId")
	if key == "" {
		respondError(w, 400, errors.New("entryId is required"))
		return
	}
	turns, _, err := server.roomSearchTurns(r.PathValue("id"))
	if err != nil {
		server.writeRoomError(w, err)
		return
	}
	for _, turn := range turns {
		if turn.ID == key {
			respondJSON(w, 200, struct {
				Success bool `json:"success"`
				conversationSearchTurn
			}{true, turn})
			return
		}
	}
	notFound(w, "Group turn not found")
}
