package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestParseWebArgsSessionRestore(t *testing.T) {
	for _, test := range []struct {
		args    []string
		enabled bool
		invalid bool
	}{
		{nil, true, false}, {[]string{"--restore-sessions"}, true, false},
		{[]string{"--restore-sessions=true"}, true, false}, {[]string{"--restore-sessions=false"}, false, false},
		{[]string{"--no-restore-sessions"}, false, false},
		{[]string{"--no-restore-sessions", "--restore-sessions"}, true, false},
		{[]string{"--restore-sessions=invalid"}, false, true},
	} {
		_, _, enabled, err := parseWebArgs(test.args)
		if (err != nil) != test.invalid || !test.invalid && enabled != test.enabled {
			t.Fatalf("args %v: enabled=%v err=%v", test.args, enabled, err)
		}
	}
}

func restoreTestServer(t *testing.T) *Server {
	t.Helper()
	base := t.TempDir()
	return &Server{baseDir: base, sessions: NewSessionManager(base)}
}

func addRestoreTestSession(server *Server, id string) *Session {
	session := newSession(id, "Window", "codex-structured", ToolInfo{Key: "codex", DisplayName: "Codex"}, server.baseDir)
	session.Provider = &stubProvider{}
	session.events = server.sessions.Events()
	server.sessions.mu.Lock()
	server.sessions.sessions[id] = session
	server.sessions.mu.Unlock()
	return session
}

func awaitSnapshot(t *testing.T, server *Server, check func(sessionSnapshot) bool) sessionSnapshot {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		snapshot, err := server.readSessionSnapshot()
		if err == nil && snapshot.Version == 1 && check(snapshot) {
			return snapshot
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("snapshot did not reach expected state")
	return sessionSnapshot{}
}

func TestSessionSnapshotRoundTripAndProjectIsolation(t *testing.T) {
	server := restoreTestServer(t)
	root := t.TempDir()
	server.EnableSessionRestore(true, root)
	session := addRestoreTestSession(server, "persisted-id")
	session.Name = "Manual window"
	session.NameManual = true
	session.StartTime = 1733628000000
	session.ServerChanNotificationEnabled = true
	session.setState(map[string]any{"threadId": "native-id", "model": "gpt-test", "effort": "high", "sandboxMode": "workspace-write"})
	if err := server.saveSessionSnapshot(false); err != nil {
		t.Fatal(err)
	}
	snapshot, err := server.readSessionSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Version != 1 || snapshot.BaseDir != server.baseDir || snapshot.SavedAt <= 0 || len(snapshot.Sessions) != 1 {
		t.Fatalf("invalid snapshot: %#v", snapshot)
	}
	record := snapshot.Sessions[0]
	if record.ID != session.ID || record.NativeConversationID != "native-id" || !record.NameManual || !record.ServerChanNotificationEnabled || record.StartTime != session.StartTime || record.Options["model"] != "gpt-test" {
		t.Fatalf("lost session metadata: %#v", record)
	}
	path, err := server.sessionSnapshotPath()
	if err != nil {
		t.Fatal(err)
	}
	expected := filepath.Join(root, fmt.Sprintf("%x.json", sha256.Sum256([]byte(filepath.Clean(server.baseDir)))))
	if path != expected {
		t.Fatalf("path=%s want=%s", path, expected)
	}
	// Ports never affect the storage key; different working directories do.
	server.port = 9999
	otherPath, _ := server.sessionSnapshotPath()
	if path != otherPath {
		t.Fatal("port affected snapshot key")
	}
	other := restoreTestServer(t)
	other.EnableSessionRestore(true, root)
	otherPath, _ = other.sessionSnapshotPath()
	if path == otherPath {
		t.Fatal("projects share a snapshot")
	}
	empty, err := other.readSessionSnapshot()
	if err != nil || len(empty.Sessions) != 0 {
		t.Fatalf("cross-project restore: %#v %v", empty, err)
	}
}

func TestSessionSnapshotEventsAndManualDeleteAll(t *testing.T) {
	server := restoreTestServer(t)
	server.EnableSessionRestore(true, t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	server.startSessionRestore(ctx)
	t.Cleanup(func() { cancel(); server.freezeSessionSnapshot() })
	<-server.sessionRestore.restoreDone
	session := addRestoreTestSession(server, "event-session")
	session.emit(map[string]any{"type": "session-created"})
	awaitSnapshot(t, server, func(s sessionSnapshot) bool { return len(s.Sessions) == 1 })
	session.mu.Lock()
	session.Name = "Renamed"
	session.NameManual = true
	session.ServerChanNotificationEnabled = true
	session.publishLocked(map[string]any{"type": "session-renamed"})
	session.mu.Unlock()
	session.setState(map[string]any{"threadId": "bound-later", "effort": "high"})
	awaitSnapshot(t, server, func(s sessionSnapshot) bool {
		return len(s.Sessions) == 1 && s.Sessions[0].Name == "Renamed" && s.Sessions[0].NativeConversationID == "bound-later" && s.Sessions[0].ServerChanNotificationEnabled && s.Sessions[0].Options["effort"] == "high"
	})
	server.sessions.Delete(context.Background(), session.ID)
	awaitSnapshot(t, server, func(s sessionSnapshot) bool { return s.Sessions != nil && len(s.Sessions) == 0 })
	path, _ := server.sessionSnapshotPath()
	data, _ := os.ReadFile(path)
	if !strings.Contains(string(data), `"sessions":[]`) {
		t.Fatalf("empty sessions must be an array: %s", data)
	}
}

func TestSessionSnapshotFreezeBeforeClose(t *testing.T) {
	server := restoreTestServer(t)
	server.EnableSessionRestore(true, t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	server.startSessionRestore(ctx)
	<-server.sessionRestore.restoreDone
	addRestoreTestSession(server, "survives-shutdown")
	cancel()
	server.freezeSessionSnapshot()
	before, err := server.readSessionSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	server.sessions.Close(context.Background())
	if err := server.saveSessionSnapshot(false); err != nil {
		t.Fatal(err)
	}
	after, err := server.readSessionSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if len(after.Sessions) != 1 || !reflect.DeepEqual(before, after) {
		t.Fatalf("Close erased frozen snapshot: before=%#v after=%#v", before, after)
	}
	if server.sessions.Get("survives-shutdown") != nil {
		t.Fatal("Close did not remove live session")
	}
}

func TestSessionRestoreDisabledByDefault(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	server, err := NewServer(t.TempDir(), 0, os.DirFS("../.."))
	if err != nil {
		t.Fatal(err)
	}
	if server.restoreSessions || server.sessionRestore != nil {
		t.Fatal("NewServer must opt out of home snapshots")
	}
	server.startSessionRestore(context.Background())
	server.freezeSessionSnapshot()
	if _, err := os.Stat(filepath.Join(home, ".glad", "last-sessions")); !os.IsNotExist(err) {
		t.Fatalf("disabled restore accessed home snapshots: %v", err)
	}
}

func TestSessionRestoreRecordsAndProgress(t *testing.T) {
	lifecycleHome(t)
	server := restoreTestServer(t)
	server.EnableSessionRestore(true, t.TempDir())
	base := sessionRestoreRecord{ID: "restored", ToolKey: "codex", WorkingDirectory: server.baseDir, Name: "saved name", NameManual: true, ServerChanNotificationEnabled: true, StartTime: 12345, Options: map[string]any{"model": "fixture", "effort": "low"}}
	snapshot := sessionSnapshot{Version: 1, BaseDir: server.baseDir, Sessions: []sessionRestoreRecord{
		{ID: "missing-dir", ToolKey: "codex", WorkingDirectory: filepath.Join(server.baseDir, "missing"), StartTime: 2},
		{ID: "bad-tool", ToolKey: "unknown", WorkingDirectory: server.baseDir, StartTime: 1}, base,
	}}
	path, _ := server.sessionSnapshotPath()
	data, _ := json.Marshal(snapshot)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	server.startSessionRestore(ctx)
	t.Cleanup(func() { cancel(); server.freezeSessionSnapshot(); server.sessions.Close(context.Background()) })
	select {
	case <-server.sessionRestore.restoreDone:
	case <-time.After(5 * time.Second):
		t.Fatal("restore blocked startup")
	}
	status := server.restoreSnapshotStatus()
	if status.Restoring || status.Total != 3 || status.Completed != 3 || status.Failed != 2 {
		t.Fatalf("incorrect restore progress: %#v", status)
	}
	restored := server.sessions.Get("restored")
	if restored == nil {
		t.Fatal("empty idle session was not restored")
	}
	restored.mu.RLock()
	name, manual, start, enabled := restored.Name, restored.NameManual, restored.StartTime, restored.ServerChanNotificationEnabled
	restored.mu.RUnlock()
	if name != base.Name || !manual || start != base.StartTime || !enabled {
		t.Fatalf("metadata not restored: %s %v %d %v", name, manual, start, enabled)
	}
	provider := restored.Provider.(*CodexProvider)
	provider.mu.Lock()
	options := cloneMap(provider.options)
	provider.mu.Unlock()
	if options["model"] != "fixture" || options["effort"] != "low" {
		t.Fatalf("options lost: %#v", options)
	}
}

func TestSessionSnapshotRejectsInvalidVersionAndProject(t *testing.T) {
	server := restoreTestServer(t)
	server.EnableSessionRestore(true, t.TempDir())
	path, _ := server.sessionSnapshotPath()
	for _, snapshot := range []sessionSnapshot{{Version: 2, BaseDir: server.baseDir}, {Version: 1, BaseDir: "/different"}} {
		data, _ := json.Marshal(snapshot)
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := server.readSessionSnapshot(); err == nil {
			t.Fatalf("accepted incompatible snapshot: %#v", snapshot)
		}
	}
}

func TestServerRunFreezesSnapshotBeforeSessionClose(t *testing.T) {
	lifecycleHome(t)
	server, err := NewServer(t.TempDir(), 0, os.DirFS("../.."))
	if err != nil {
		t.Fatal(err)
	}
	server.EnableSessionRestore(true, t.TempDir())
	addRestoreTestSession(server, "shutdown-window")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := server.Run(ctx); err != nil {
		t.Fatal(err)
	}
	snapshot, err := server.readSessionSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Sessions) != 1 || snapshot.Sessions[0].ID != "shutdown-window" || len(server.sessions.List()) != 0 {
		t.Fatalf("Run shutdown lost windows: %#v", snapshot)
	}
}

func TestSessionRestoreNativeRecordsPreserveMetadata(t *testing.T) {
	historyFixtureCLI(t)
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	server := restoreTestServer(t)
	t.Cleanup(func() { server.sessions.Close(context.Background()) })
	claudeID := newUUID()
	writeLobbyClaude(t, server.baseDir, claudeID, "Restore Claude history", time.Now().UnixMilli())
	for _, test := range []struct{ tool, id string }{
		{"codex", "recorded-history-e2e"}, {"claude-code", claudeID}, {"antigravity", "agy-history"},
	} {
		t.Run(test.tool, func(t *testing.T) {
			record := sessionRestoreRecord{ID: "saved-" + test.tool, ToolKey: test.tool, WorkingDirectory: server.baseDir, NativeConversationID: test.id, Name: "Saved " + test.tool, NameManual: true, StartTime: 1733628000000, ServerChanNotificationEnabled: true}
			if err := server.restoreSessionRecord(context.Background(), record); err != nil {
				t.Fatal(err)
			}
			session := server.sessions.Get(record.ID)
			if session == nil {
				t.Fatal("original runtime ID was not preserved")
			}
			session.mu.RLock()
			defer session.mu.RUnlock()
			if sessionNativeConversationID(session) != test.id || session.Name != record.Name || !session.NameManual || session.StartTime != record.StartTime || !session.ServerChanNotificationEnabled {
				t.Fatal("native restoration lost identity or metadata")
			}
			found := false
			for _, message := range session.Messages {
				if message["kind"] == "user" {
					found = true
					break
				}
			}
			if !found {
				t.Fatal("native transcript was not hydrated")
			}
		})
	}
}

func TestSessionRestoreRestoresActiveGroupsAndMemberBindings(t *testing.T) {
	historyFixtureCLI(t)
	lifecycleHome(t)
	project := t.TempDir()
	snapshotDir := t.TempDir()

	first, err := NewServer(project, 0, os.DirFS("../.."))
	if err != nil {
		t.Fatal(err)
	}
	first.EnableSessionRestore(true, snapshotDir)
	t.Cleanup(func() { first.sessions.Close(context.Background()) })

	sess, err := first.sessions.Create(context.Background(), CreateSessionRequest{
		ID: "group-member-codex", ToolKey: "codex", WorkingDirectory: project,
	})
	if err != nil {
		t.Fatal(err)
	}
	room, err := first.rooms.Create("Persistent group")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := first.rooms.AddSession(room.ID, sess.ID); err != nil {
		t.Fatal(err)
	}
	if err := first.saveSessionSnapshot(true); err != nil {
		t.Fatal(err)
	}

	second, err := NewServer(project, 0, os.DirFS("../.."))
	if err != nil {
		t.Fatal(err)
	}
	second.EnableSessionRestore(true, snapshotDir)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() {
		cancel()
		second.freezeSessionSnapshot()
		second.rooms.Stop()
		second.sessions.Close(context.Background())
	})
	second.rooms.Start(ctx)
	second.startSessionRestore(ctx)
	<-second.sessionRestore.restoreDone

	activeRooms, err := second.rooms.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(activeRooms) != 1 || activeRooms[0]["id"] != room.ID || activeRooms[0]["historyId"] != room.ID || activeRooms[0]["name"] != "Persistent group" {
		t.Fatalf("active group was not restored: %#v", activeRooms)
	}
	sessionIDs, _ := activeRooms[0]["sessionIds"].([]string)
	if len(sessionIDs) != 1 || sessionIDs[0] != sess.ID {
		t.Fatalf("restored group lost live member session binding: %#v", activeRooms[0])
	}
}
