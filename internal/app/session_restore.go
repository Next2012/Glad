package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	sessioncore "glad-web/internal/session"
)

type sessionSnapshot struct {
	Version  int                    `json:"version"`
	BaseDir  string                 `json:"baseDir"`
	SavedAt  int64                  `json:"savedAt"`
	Sessions []sessionRestoreRecord `json:"sessions"`
	Rooms    []roomRestoreRecord    `json:"rooms,omitempty"`
}

type sessionRestoreRecord struct {
	ID                            string         `json:"id"`
	ToolKey                       string         `json:"toolKey"`
	WorkingDirectory              string         `json:"workingDirectory"`
	Name                          string         `json:"name"`
	NameManual                    bool           `json:"nameManual"`
	NativeConversationID          string         `json:"nativeConversationId"`
	Options                       map[string]any `json:"options"`
	ServerChanNotificationEnabled bool           `json:"serverChanNotificationEnabled"`
	StartTime                     int64          `json:"startTime"`
}

type sessionRestoreStatus struct {
	Restoring bool `json:"restoring"`
	Total     int  `json:"total"`
	Completed int  `json:"completed"`
	Failed    int  `json:"failed"`
}

type sessionRestoreState struct {
	mu          sync.Mutex
	writeMu     sync.Mutex
	directory   string
	frozen      bool
	status      sessionRestoreStatus
	stop        chan struct{}
	done        chan struct{}
	restoreDone chan struct{}
	freezeOnce  sync.Once
	// Keep unprocessed records when shutdown interrupts startup restoration.
	pending map[string]sessionRestoreRecord
}

// EnableSessionRestore is opt-in for embedders. Call before Run; an optional
// storage directory lets tests avoid touching the user's home directory.
func (server *Server) EnableSessionRestore(enabled bool, directory ...string) {
	server.restoreSessions = enabled
	if !enabled {
		server.sessionRestore = nil
		return
	}
	root := ""
	if len(directory) > 0 {
		root = directory[0]
	}
	server.sessionRestore = &sessionRestoreState{directory: root, pending: map[string]sessionRestoreRecord{}}
}

func (server *Server) sessionSnapshotPath() (string, error) {
	base, err := filepath.Abs(server.baseDir)
	if err != nil {
		return "", err
	}
	root := server.sessionRestore.directory
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		root = filepath.Join(home, ".glad", "last-sessions")
	}
	return filepath.Join(root, fmt.Sprintf("%x.json", sha256.Sum256([]byte(filepath.Clean(base))))), nil
}

func (server *Server) readSessionSnapshot() (sessionSnapshot, error) {
	var snapshot sessionSnapshot
	path, err := server.sessionSnapshotPath()
	if err != nil {
		return snapshot, err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return snapshot, nil
	}
	if err != nil {
		return snapshot, err
	}
	if err = json.Unmarshal(data, &snapshot); err != nil {
		return sessionSnapshot{}, err
	}
	base, err := filepath.Abs(server.baseDir)
	if err != nil {
		return snapshot, err
	}
	if snapshot.Version != 1 || filepath.Clean(snapshot.BaseDir) != filepath.Clean(base) {
		return sessionSnapshot{}, errors.New("unsupported session snapshot or mismatched project directory")
	}
	return snapshot, nil
}

func (manager *SessionManager) sessionPointers() []*Session {
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	result := make([]*Session, 0, len(manager.sessions))
	for _, session := range manager.sessions {
		result = append(result, session)
	}
	return result
}

func (server *Server) collectSessionSnapshot() sessionSnapshot {
	base, _ := filepath.Abs(server.baseDir)
	snapshot := sessionSnapshot{Version: 1, BaseDir: filepath.Clean(base), SavedAt: millis(), Sessions: []sessionRestoreRecord{}}
	seen := map[string]bool{}
	for _, session := range server.sessions.sessionPointers() {
		session.mu.RLock()
		record := sessionRestoreRecord{
			ID: session.ID, ToolKey: session.Tool.Key, WorkingDirectory: session.WorkingDirectory,
			Name: session.Name, NameManual: session.NameManual, StartTime: session.StartTime,
			NativeConversationID: sessionNativeConversationID(session), Options: roomSessionOptions(session),
			ServerChanNotificationEnabled: session.ServerChanNotificationEnabled,
		}
		session.mu.RUnlock()
		snapshot.Sessions = append(snapshot.Sessions, record)
		seen[record.ID] = true
	}
	state := server.sessionRestore
	state.mu.Lock()
	for id, record := range state.pending {
		if !seen[id] {
			snapshot.Sessions = append(snapshot.Sessions, record)
		}
	}
	state.mu.Unlock()
	sort.SliceStable(snapshot.Sessions, func(i, j int) bool { return snapshot.Sessions[i].StartTime < snapshot.Sessions[j].StartTime })
	if server.rooms != nil {
		snapshot.Rooms = server.rooms.ActiveRestoreRecords()
	}
	return snapshot
}

// Serializing both capture and rename prevents an older debounced write from
// overwriting the synchronous shutdown snapshot.
func (server *Server) saveSessionSnapshot(final bool) error {
	state := server.sessionRestore
	if !server.restoreSessions || state == nil {
		return nil
	}
	state.writeMu.Lock()
	defer state.writeMu.Unlock()
	state.mu.Lock()
	skip := !final && (state.frozen || state.status.Restoring)
	state.mu.Unlock()
	if skip {
		return nil
	}
	path, err := server.sessionSnapshotPath()
	if err != nil {
		return err
	}
	data, err := json.Marshal(server.collectSessionSnapshot())
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".sessions-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err = file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func snapshotRelevantEvent(event sessioncore.Event) bool {
	switch stringValue(event.Payload["type"]) {
	case "session-created", "session-closed", "session-renamed", "state", "notification-settings":
		return true
	}
	return false
}

func (server *Server) startSessionRestore(ctx context.Context) {
	state := server.sessionRestore
	if !server.restoreSessions || state == nil {
		return
	}
	state.stop, state.done, state.restoreDone = make(chan struct{}), make(chan struct{}), make(chan struct{})
	state.mu.Lock()
	state.status.Restoring = true
	state.mu.Unlock()
	subscription := server.sessions.Events().SubscribeFiltered("", 256, snapshotRelevantEvent)
	var roomSubscription *sessioncore.Subscription
	if server.rooms != nil {
		roomSubscription = server.rooms.events.Subscribe("", 256)
	}
	go func() {
		defer close(state.done)
		defer func() { subscription.Close() }()
		defer func() {
			if roomSubscription != nil {
				roomSubscription.Close()
			}
		}()
		timer := time.NewTimer(time.Hour)
		timer.Stop()
		defer timer.Stop()
		var tick <-chan time.Time
		restored := state.restoreDone
		dirty := func() { timer.Reset(300 * time.Millisecond); tick = timer.C }
		for {
			var roomEvents <-chan sessioncore.Event
			var roomDone <-chan struct{}
			if roomSubscription != nil {
				roomEvents = roomSubscription.Events()
				roomDone = roomSubscription.Done()
			}
			select {
			case <-state.stop:
				return
			case <-subscription.Events():
				dirty()
			case <-subscription.Done():
				subscription.Close()
				subscription = server.sessions.Events().SubscribeFiltered("", 256, snapshotRelevantEvent)
				dirty()
			case <-roomEvents:
				dirty()
			case <-roomDone:
				roomSubscription.Close()
				roomSubscription = server.rooms.events.Subscribe("", 256)
				dirty()
			case <-restored:
				restored = nil
				dirty()
			case <-tick:
				tick = nil
				if err := server.saveSessionSnapshot(false); err != nil {
					log.Printf("[session-restore] save snapshot: %v", err)
				}
			}
		}
	}()
	go func() {
		defer close(state.restoreDone)
		snapshot, err := server.readSessionSnapshot()
		if err != nil {
			log.Printf("[session-restore] read snapshot: %v", err)
		}
		if server.rooms != nil {
			for _, roomRec := range snapshot.Rooms {
				if err := server.rooms.RestoreActive(roomRec.ID, roomRec.HistoryID); err != nil {
					log.Printf("[session-restore] warning: group %s (%s): %v", roomRec.ID, roomRec.HistoryID, err)
				}
			}
		}
		sort.SliceStable(snapshot.Sessions, func(i, j int) bool { return snapshot.Sessions[i].StartTime < snapshot.Sessions[j].StartTime })
		state.mu.Lock()
		state.status.Total = len(snapshot.Sessions)
		for _, record := range snapshot.Sessions {
			state.pending[record.ID] = record
		}
		state.mu.Unlock()
		jobs := make(chan sessionRestoreRecord)
		var workers sync.WaitGroup
		for i := 0; i < 3; i++ {
			workers.Add(1)
			go func() {
				defer workers.Done()
				for record := range jobs {
					if ctx.Err() != nil {
						continue
					}
					err := server.restoreSessionRecord(ctx, record)
					state.mu.Lock()
					// Retain this record if shutdown cancelled its restoration.
					if ctx.Err() == nil {
						delete(state.pending, record.ID)
					}
					state.status.Completed++
					if err != nil {
						state.status.Failed++
					}
					state.mu.Unlock()
					if err != nil {
						log.Printf("[session-restore] warning: %s (%s): %v", record.ID, record.ToolKey, err)
					}
				}
			}()
		}
		for _, record := range snapshot.Sessions {
			jobs <- record
		}
		close(jobs)
		workers.Wait()
		if server.rooms != nil && len(snapshot.Rooms) > 0 {
			server.rooms.PublishActiveRooms()
		}
		state.mu.Lock()
		state.status.Restoring = false
		state.mu.Unlock()
	}()
}

func (server *Server) freezeSessionSnapshot() {
	state := server.sessionRestore
	if !server.restoreSessions || state == nil {
		return
	}
	state.freezeOnce.Do(func() {
		state.mu.Lock()
		state.frozen = true
		state.mu.Unlock()
		if state.stop != nil {
			close(state.stop)
			<-state.done
			<-state.restoreDone
		}
		if err := server.saveSessionSnapshot(true); err != nil {
			log.Printf("[session-restore] final snapshot: %v", err)
		}
	})
}

func (server *Server) restoreSnapshotStatus() sessionRestoreStatus {
	if server.sessionRestore == nil {
		return sessionRestoreStatus{}
	}
	state := server.sessionRestore
	state.mu.Lock()
	defer state.mu.Unlock()
	return state.status
}

func sessionRequestForRestore(record sessionRestoreRecord) CreateSessionRequest {
	request := CreateSessionRequest{ID: record.ID, ToolKey: record.ToolKey, WorkingDirectory: record.WorkingDirectory}
	switch record.ToolKey {
	case "codex":
		request.CodexOptions = cloneMap(record.Options)
	case "claude-code":
		request.ClaudeOptions = cloneMap(record.Options)
	case "antigravity":
		request.AntigravityOptions = cloneMap(record.Options)
	}
	return request
}

func (server *Server) restoreSessionRecord(ctx context.Context, record sessionRestoreRecord) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	if info, err := os.Stat(record.WorkingDirectory); err != nil || !info.IsDir() {
		return fmt.Errorf("directory does not exist: %s", record.WorkingDirectory)
	}
	if !validHistoryTool(record.ToolKey) {
		return fmt.Errorf("unsupported tool: %s", record.ToolKey)
	}
	session, err := server.sessions.Create(ctx, sessionRequestForRestore(record))
	if err != nil {
		return err
	}
	if record.NativeConversationID != "" {
		if err = server.resumeSessionByNativeID(ctx, session, record.NativeConversationID); err != nil {
			server.sessions.Delete(context.Background(), session.ID)
			return err
		}
	}
	session.mu.Lock()
	session.Name, session.NameManual, session.StartTime = record.Name, record.NameManual, record.StartTime
	session.ServerChanNotificationEnabled = record.ServerChanNotificationEnabled
	session.publishLocked(map[string]any{"type": "session-renamed", "name": session.Name})
	session.mu.Unlock()
	return nil
}

func (server *Server) resumeSessionByNativeID(ctx context.Context, session *Session, nativeID string) error {
	finish := session.beginConversationRecovery()
	defer finish()
	provider, ok := session.Provider.(ResumeProvider)
	if !ok {
		return errors.New("provider resume is not supported")
	}
	if session.Tool.Key == "claude-code" {
		messages, err := readClaudeTranscriptFile(session.WorkingDirectory, nativeID)
		if err != nil {
			return fmt.Errorf("Claude conversation history is unavailable: %w", err)
		}
		if err = provider.Resume(ctx, nativeID); err != nil {
			return err
		}
		session.replaceClaudeConversation(messages)
		return nil
	}
	return provider.Resume(ctx, nativeID)
}
