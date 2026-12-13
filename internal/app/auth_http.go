package app

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coder/websocket"
)

type authLoginWindow struct {
	started  time.Time
	attempts int
}

func authToken(r *http.Request) string {
	c, err := r.Cookie("glad_auth")
	if err != nil {
		return ""
	}
	return c.Value
}
func requestHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}
func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return r.Header.Get("Sec-Fetch-Site") != "cross-site"
	}
	parsed, err := url.Parse(origin)
	scheme := "http"
	if requestHTTPS(r) {
		scheme = "https"
	}
	return err == nil && parsed.User == nil && parsed.Path == "" && parsed.RawQuery == "" && parsed.Fragment == "" && strings.EqualFold(parsed.Host, r.Host) && strings.EqualFold(parsed.Scheme, scheme)
}
func setAuthCookie(w http.ResponseWriter, r *http.Request, token string) {
	maxAge := authMaxAge
	if token == "" {
		maxAge = -1
	}
	http.SetCookie(w, &http.Cookie{Name: "glad_auth", Value: token, Path: "/", HttpOnly: true, Secure: requestHTTPS(r), SameSite: http.SameSiteLaxMode, MaxAge: maxAge})
}
func authExempt(r *http.Request) bool {
	p := r.URL.Path
	if p == "/api/mcp/call" {
		return r.Method == "POST"
	}
	if strings.HasPrefix(p, "/api/mcp/rooms/") && strings.TrimPrefix(p, "/api/mcp/rooms/") != "" && !strings.Contains(strings.TrimPrefix(p, "/api/mcp/rooms/"), "/") {
		return true
	}
	if r.Method == "POST" && (p == "/api/auth/login" || p == "/api/auth/logout") {
		return true
	}
	if r.Method == "GET" {
		switch p {
		case "/api/auth/status", "/login", "/login.html", "/bootstrap.js", "/favicon.ico", "/manifest.json", "/glad-app-icon.png":
			return true
		}
	}
	return false
}
func (server *Server) authenticated(r *http.Request) bool {
	return server.auth == nil || !server.auth.PasswordEnabled() || server.auth.sessionID(authToken(r)) != ""
}
func (server *Server) authMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		server.checkAuthReload()
		authenticated := server.authenticated(r)
		websocketRequest := strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
		if !websocketRequest && r.Method == "GET" && (r.URL.Path == "/login" || r.URL.Path == "/login.html") && authenticated {
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
		if authenticated || (authExempt(r) && !websocketRequest) || (authExempt(r) && strings.HasPrefix(r.URL.Path, "/api/mcp/rooms/")) {
			next.ServeHTTP(w, r)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") || websocketRequest || strings.HasPrefix(r.URL.Path, "/ws") {
			respondJSON(w, 401, map[string]any{"error": "Authentication required", "code": "AUTH_REQUIRED"})
			return
		}
		target := r.URL.RequestURI()
		if !strings.HasPrefix(target, "/") || strings.HasPrefix(target, "//") || strings.ContainsAny(target, "\r\n\\") {
			target = "/"
		}
		http.Redirect(w, r, "/login?next="+url.QueryEscape(target), http.StatusFound)
	})
}
func (server *Server) registerAuthRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/auth/status", func(w http.ResponseWriter, r *http.Request) {
		respondJSON(w, 200, map[string]any{"passwordEnabled": server.auth != nil && server.auth.PasswordEnabled(), "authenticated": server.authenticated(r)})
	})
	mux.HandleFunc("POST /api/auth/logout", func(w http.ResponseWriter, r *http.Request) {
		setAuthCookie(w, r, "")
		respondJSON(w, 200, map[string]any{"success": true})
	})
	mux.HandleFunc("POST /api/auth/login", server.authLogin)
	mux.HandleFunc("PUT /api/auth/password", server.authPassword)
	mux.HandleFunc("DELETE /api/auth/password", server.authPassword)
}
func (server *Server) authLogin(w http.ResponseWriter, r *http.Request) {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	now := time.Now()
	server.authMu.Lock()
	if server.authAttempts == nil {
		server.authAttempts = map[string]authLoginWindow{}
	}
	for key, window := range server.authAttempts {
		if now.Sub(window.started) > 5*time.Minute {
			delete(server.authAttempts, key)
		}
	}
	window := server.authAttempts[ip]
	if window.started.IsZero() {
		window.started = now
	}
	if window.attempts >= 10 || len(server.authAttempts) >= 10000 {
		server.authMu.Unlock()
		w.Header().Set("Retry-After", "300")
		respondError(w, 429, errors.New("Too many login attempts"))
		return
	}
	window.attempts++
	server.authAttempts[ip] = window
	server.authMu.Unlock()
	var input struct {
		Password string `json:"password"`
	}
	if decodeJSON(r, &input) != nil {
		respondJSON(w, 401, map[string]any{"error": "Invalid password"})
		return
	}
	token, enabled, valid := "", false, true
	if server.auth != nil {
		token, enabled, valid = server.auth.loginSession(input.Password)
	}
	if !valid {
		respondJSON(w, 401, map[string]any{"error": "Invalid password"})
		return
	}
	server.authMu.Lock()
	delete(server.authAttempts, ip)
	server.authMu.Unlock()
	if enabled {
		setAuthCookie(w, r, token)
	}
	respondJSON(w, 200, map[string]any{"success": true, "passwordEnabled": enabled, "authenticated": true})
}
func (server *Server) authPassword(w http.ResponseWriter, r *http.Request) {
	if !sameOrigin(r) {
		respondError(w, 403, errors.New("Same-origin request required"))
		return
	}
	if server.auth == nil {
		respondError(w, 500, errors.New("Authentication store unavailable"))
		return
	}
	server.authChangeMu.Lock()
	defer server.authChangeMu.Unlock()
	if !server.authenticated(r) {
		respondJSON(w, 401, map[string]any{"error": "Authentication required", "code": "AUTH_REQUIRED"})
		return
	}
	password := ""
	if r.Method == "PUT" {
		var input struct {
			Password string `json:"password"`
		}
		if err := decodeJSON(r, &input); err != nil {
			respondError(w, 400, err)
			return
		}
		password = input.Password
		if len(password) < 1 || len(password) > 128 {
			respondError(w, 400, errors.New("Password must be 1 to 128 bytes"))
			return
		}
	}
	// Preserve only the browser session making the change; a new browser gets its own ID.
	current := server.auth.sessionID(authToken(r))
	if err := server.auth.SetPassword(password); err != nil {
		respondError(w, 500, err)
		return
	}
	data, _ := server.auth.snapshot()
	server.authVersion, server.authVersionKnown = data.SessionSecret, true
	token := ""
	if password != "" {
		var err error
		token, err = server.auth.issueSession(current)
		if err != nil {
			respondError(w, 500, err)
			return
		}
	}
	setAuthCookie(w, r, token)
	server.revokeBrowserSockets(current)
	respondJSON(w, 200, map[string]any{"success": true, "passwordEnabled": password != "", "authenticated": true})
}
func (server *Server) trackBrowserSocket(r *http.Request, c *websocket.Conn) func() {
	id := ""
	if server.auth != nil {
		id = server.auth.sessionID(authToken(r))
	}
	server.authMu.Lock()
	if server.authSockets == nil {
		server.authSockets = map[*websocket.Conn]string{}
	}
	server.authSockets[c] = id
	server.authMu.Unlock()
	// Close an upgrade that raced a password rotation.
	if !server.authenticated(r) {
		_ = c.CloseNow()
	}
	return func() { server.authMu.Lock(); delete(server.authSockets, c); server.authMu.Unlock() }
}
func (server *Server) revokeBrowserSockets(current string) {
	server.authMu.Lock()
	var revoked []*websocket.Conn
	for connection, id := range server.authSockets {
		if current == "" || id != current {
			revoked = append(revoked, connection)
			delete(server.authSockets, connection)
		}
	}
	server.authMu.Unlock()
	for _, connection := range revoked {
		_ = connection.CloseNow()
	}
}

// Observe rotations performed outside this process too, including CLI recovery.
func (server *Server) checkAuthReload() {
	if server.auth == nil {
		return
	}
	server.authChangeMu.Lock()
	defer server.authChangeMu.Unlock()
	data, err := server.auth.snapshot()
	version := data.SessionSecret
	if err != nil {
		version = "invalid"
	}
	if server.authVersionKnown && version != server.authVersion {
		server.revokeBrowserSockets("")
	}
	server.authVersion, server.authVersionKnown = version, true
}
func (server *Server) watchAuthChanges(ctx context.Context) {
	server.checkAuthReload()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			server.checkAuthReload()
		}
	}
}
