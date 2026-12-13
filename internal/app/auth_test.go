package app

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func authTestServer(t *testing.T) (*Server, http.Handler) {
	t.Helper()
	server := &Server{auth: NewAuthManager(filepath.Join(t.TempDir(), "auth.json"))}
	mux := http.NewServeMux()
	server.registerAuthRoutes(mux)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) })
	return server, noCache(server.authMiddleware(mux))
}
func authRequest(handler http.Handler, method, path, body string, cookie *http.Cookie, origin string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://glad.local"+path, strings.NewReader(body))
	req.Header.Set("Origin", origin)
	if cookie != nil {
		req.AddCookie(cookie)
	}
	out := httptest.NewRecorder()
	handler.ServeHTTP(out, req)
	return out
}
func TestAuthStoreHashPermissionsHotReloadAndFailClosed(t *testing.T) {
	path := filepath.Join(t.TempDir(), "auth.json")
	a := NewAuthManager(path)
	external := NewAuthManager(path)
	if a.PasswordEnabled() {
		t.Fatal("new installation is locked")
	}
	if err := external.SetPassword("secret"); err != nil {
		t.Fatal(err)
	}
	if !a.PasswordEnabled() || !a.VerifyPassword("secret") || a.VerifyPassword("wrong") || a.VerifyPassword(strings.Repeat("x", 129)) {
		t.Fatal("password verification or hot reload failed")
	}
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0600 {
		t.Fatalf("mode: %v", info.Mode())
	}
	data, _ := a.snapshot()
	salt, hash, err := parsePasswordHash(data.PasswordHash)
	if err != nil || len(salt) != 16 || len(hash) != 32 || len(data.SessionSecret) != 64 {
		t.Fatal("invalid stored credentials")
	}
	token, err := a.issueSession("")
	if err != nil || a.sessionID(token) == "" || a.sessionID(token+"x") != "" {
		t.Fatal("invalid signed session")
	}
	if err := external.SetPassword("new"); err != nil {
		t.Fatal(err)
	}
	if a.sessionID(token) != "" || a.VerifyPassword("secret") || !a.VerifyPassword("new") {
		t.Fatal("rotation did not revoke old credentials")
	}
	if err := external.SetPassword(""); err != nil {
		t.Fatal(err)
	}
	if a.PasswordEnabled() {
		t.Fatal("CLI-style clear was not observed")
	}
	for _, broken := range []string{"{", "null", `{"passwordHash":"invalid"}`, `{"passwordHash":"pbkdf2-sha256$210000$00$00"}`} {
		if err := os.WriteFile(path, []byte(broken), 0600); err != nil {
			t.Fatal(err)
		}
		if !a.PasswordEnabled() || a.VerifyPassword("anything") || a.sessionID(token) != "" {
			t.Fatalf("corrupt file failed open: %s", broken)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if a.PasswordEnabled() {
		t.Fatal("file removal not reloaded")
	}
}
func TestAuthHTTPContractRoutesCSRFAndRateLimit(t *testing.T) {
	server, handler := authTestServer(t)
	out := authRequest(handler, "GET", "/api/auth/status", "", nil, "")
	if !strings.Contains(out.Body.String(), `"authenticated":true`) || !strings.Contains(out.Body.String(), `"passwordEnabled":false`) {
		t.Fatal(out.Body.String())
	}
	for _, password := range []string{"", strings.Repeat("x", 129)} {
		body, _ := json.Marshal(map[string]any{"password": password})
		if out := authRequest(handler, "PUT", "/api/auth/password", string(body), nil, "http://glad.local"); out.Code != 400 {
			t.Fatalf("invalid password: %d", out.Code)
		}
	}
	if out := authRequest(handler, "PUT", "/api/auth/password", `{"password":"secret"}`, nil, "http://other.local"); out.Code != 403 {
		t.Fatalf("CSRF: %d", out.Code)
	}
	out = authRequest(handler, "PUT", "/api/auth/password", `{"password":"secret"}`, nil, "http://glad.local")
	if out.Code != 200 || !strings.Contains(out.Body.String(), `"passwordEnabled":true`) {
		t.Fatalf("set: %d %s", out.Code, out.Body.String())
	}
	cookie := out.Result().Cookies()[0]
	if !cookie.HttpOnly || cookie.Secure || cookie.SameSite != http.SameSiteLaxMode || cookie.Path != "/" || cookie.MaxAge != authMaxAge {
		t.Fatalf("cookie: %#v", cookie)
	}
	for _, path := range []string{"/api/sessions", "/api/rooms", "/ws", "/ws/rooms"} {
		if out := authRequest(handler, "GET", path, "", nil, ""); out.Code != 401 || !strings.Contains(out.Body.String(), `"code":"AUTH_REQUIRED"`) {
			t.Fatalf("unguarded %s: %d %s", path, out.Code, out.Body.String())
		}
	}
	for _, path := range []string{"/", "/ws", "/ws/rooms", "/login", "/bootstrap.js"} {
		req := httptest.NewRequest("GET", "http://glad.local"+path, nil)
		req.Header.Set("Upgrade", "websocket")
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		if out.Code != 401 {
			t.Fatalf("unguarded upgrade %s: %d", path, out.Code)
		}
	}
	for _, test := range []struct{ method, path string }{{"POST", "/api/mcp/call"}, {"DELETE", "/api/mcp/rooms/a"}, {"GET", "/login"}, {"GET", "/login.html"}, {"GET", "/bootstrap.js"}, {"GET", "/favicon.ico"}, {"GET", "/manifest.json"}, {"GET", "/glad-app-icon.png"}} {
		if out := authRequest(handler, test.method, test.path, "", nil, ""); out.Code != 200 {
			t.Fatalf("missing exemption %s %s: %d", test.method, test.path, out.Code)
		}
	}
	if out := authRequest(handler, "GET", "/api/mcp/call", "", nil, ""); out.Code != 401 {
		t.Fatal("wrong method exempted")
	}
	out = authRequest(handler, "GET", "/?q=hello", "", nil, "")
	if out.Code != 302 || out.Header().Get("Location") != "/login?next=%2F%3Fq%3Dhello" {
		t.Fatalf("redirect: %s", out.Header().Get("Location"))
	}
	if out := authRequest(handler, "GET", "/login", "", cookie, ""); out.Code != 302 || out.Header().Get("Location") != "/" {
		t.Fatal("authenticated login did not redirect")
	}
	if out := authRequest(handler, "POST", "/api/auth/login", `{"password":"bad"}`, nil, ""); out.Code != 401 || !strings.Contains(out.Body.String(), `"error":"Invalid password"`) {
		t.Fatal("login error contract")
	}
	out = authRequest(handler, "POST", "/api/auth/login", `{"password":"secret"}`, nil, "")
	if out.Code != 200 || len(out.Result().Cookies()) != 1 {
		t.Fatal("login failed")
	}
	for i := 0; i < 10; i++ {
		if out := authRequest(handler, "POST", "/api/auth/login", `{"password":"bad"}`, nil, ""); out.Code != 401 {
			t.Fatalf("attempt %d: %d", i, out.Code)
		}
	}
	if out := authRequest(handler, "POST", "/api/auth/login", `{"password":"secret"}`, nil, ""); out.Code != 429 {
		t.Fatal("login is not rate limited")
	}
	out = authRequest(handler, "POST", "/api/auth/logout", "", cookie, "")
	if out.Code != 200 || out.Result().Cookies()[0].MaxAge != -1 {
		t.Fatal("logout cookie not cleared")
	}
	out = authRequest(handler, "DELETE", "/api/auth/password", "", cookie, "http://glad.local")
	if out.Code != 200 || server.auth.PasswordEnabled() || out.Result().Cookies()[0].MaxAge != -1 || !strings.Contains(out.Body.String(), `"authenticated":true`) {
		t.Fatalf("clear: %d %s", out.Code, out.Body.String())
	}
}
func TestAuthForwardedHTTPSAndCLI(t *testing.T) {
	_, handler := authTestServer(t)
	req := httptest.NewRequest("PUT", "http://glad.local/api/auth/password", strings.NewReader(`{"password":"secret"}`))
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Origin", "https://glad.local")
	out := httptest.NewRecorder()
	handler.ServeHTTP(out, req)
	if out.Code != 200 || !out.Result().Cookies()[0].Secure {
		t.Fatalf("HTTPS proxy: %d %s", out.Code, out.Body.String())
	}
	req.Header.Del("X-Forwarded-Proto")
	req.TLS = &tls.ConnectionState{}
	if !requestHTTPS(req) {
		t.Fatal("TLS not recognized")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	cli, err := OpenAuthManager()
	if err != nil {
		t.Fatal(err)
	}
	if err := cli.SetPassword("secret"); err != nil {
		t.Fatal(err)
	}
	if err := runPassword([]string{"status"}); err != nil {
		t.Fatal(err)
	}
	if err := runPassword([]string{"clear"}); err != nil {
		t.Fatal(err)
	}
	if cli.PasswordEnabled() {
		t.Fatal("CLI did not clear password")
	}
	if err := runPassword([]string{"other"}); err == nil {
		t.Fatal("invalid command accepted")
	}
}
func TestAuthPasswordRotationRevokesOtherBrowserWebSockets(t *testing.T) {
	server, handler := authTestServer(t)
	if err := server.auth.SetPassword("secret"); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	server.registerAuthRoutes(mux)
	mux.HandleFunc("GET /ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		defer server.trackBrowserSocket(r, conn)()
		for {
			if _, _, err := conn.Read(r.Context()); err != nil {
				return
			}
		}
	})
	handler = server.authMiddleware(mux)
	host := httptest.NewServer(handler)
	defer host.Close()
	token, _ := server.auth.issueSession("")
	otherToken, _ := server.auth.issueSession("")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	connect := func(token string) *websocket.Conn {
		conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(host.URL, "http")+"/ws", &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": []string{"glad_auth=" + token}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.CloseNow() })
		return conn
	}
	own, other := connect(token), connect(otherToken)
	// Wait until both upgrade handlers have registered their connection.
	deadline := time.Now().Add(time.Second)
	for {
		server.authMu.Lock()
		n := len(server.authSockets)
		server.authMu.Unlock()
		if n == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("sockets not registered")
		}
		time.Sleep(time.Millisecond)
	}
	out := authRequest(handler, "PUT", "/api/auth/password", `{"password":"changed"}`, &http.Cookie{Name: "glad_auth", Value: token}, "http://glad.local")
	if out.Code != 200 {
		t.Fatal(out.Body.String())
	}
	if _, _, err := other.Read(ctx); err == nil {
		t.Fatal("other browser socket remained connected")
	}
	own.CloseRead(ctx)
	if err := own.Ping(ctx); err != nil {
		t.Fatalf("current browser disconnected: %v", err)
	}
	if server.auth.sessionID(token) != "" || server.auth.sessionID(out.Result().Cookies()[0].Value) == "" {
		t.Fatal("cookie rotation failed")
	}
	external := NewAuthManager(server.auth.path)
	if err := external.SetPassword(""); err != nil {
		t.Fatal(err)
	}
	server.checkAuthReload()
	server.authMu.Lock()
	remaining := len(server.authSockets)
	server.authMu.Unlock()
	if remaining != 0 || server.auth.PasswordEnabled() {
		t.Fatal("external clear did not revoke sockets and unlock")
	}
}
