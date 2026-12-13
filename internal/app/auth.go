package app

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const authIterations = 210000
const authMaxAge = 30 * 24 * 3600

type authFile struct {
	PasswordHash  string `json:"passwordHash"`
	SessionSecret string `json:"sessionSecret"`
	UpdatedAt     int64  `json:"updatedAt"`
}

// AuthManager deliberately keeps credentials outside the general configuration.
// Every decision stats the file so another process (including the CLI) can revoke it.
type AuthManager struct {
	mu      sync.Mutex
	path    string
	info    os.FileInfo
	loaded  bool
	data    authFile
	loadErr error
}

func OpenAuthManager() (*AuthManager, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	return NewAuthManager(filepath.Join(home, ".glad", "auth.json")), nil
}
func NewAuthManager(path string) *AuthManager { return &AuthManager{path: path} }

func parsePasswordHash(value string) ([]byte, []byte, error) {
	parts := strings.Split(value, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2-sha256" || parts[1] != strconv.Itoa(authIterations) {
		return nil, nil, errors.New("Invalid password hash")
	}
	salt, e1 := hex.DecodeString(parts[2])
	hash, e2 := hex.DecodeString(parts[3])
	if e1 != nil || e2 != nil || len(salt) != 16 || len(hash) != 32 {
		return nil, nil, errors.New("Invalid password hash")
	}
	return salt, hash, nil
}
func (a *AuthManager) reloadLocked() {
	info, err := os.Stat(a.path)
	if os.IsNotExist(err) {
		a.info = nil
		a.loaded = true
		a.data = authFile{}
		a.loadErr = nil
		return
	}
	if err != nil {
		a.loaded = false
		a.loadErr = err
		return
	}
	if a.loaded && a.info != nil && os.SameFile(info, a.info) && info.ModTime().Equal(a.info.ModTime()) && info.Size() == a.info.Size() {
		return
	}
	a.loaded = true
	a.info = info
	a.data = authFile{}
	if !info.Mode().IsRegular() || info.Size() > 16<<10 {
		a.loadErr = errors.New("Invalid authentication file")
		return
	}
	data, err := os.ReadFile(a.path)
	if err == nil {
		err = json.Unmarshal(data, &a.data)
	}
	// Null is not a valid credential document.
	if err == nil && (len(strings.TrimSpace(string(data))) == 0 || strings.TrimSpace(string(data))[0] != '{') {
		err = errors.New("Invalid authentication file")
	}
	if err == nil && a.data.PasswordHash != "" {
		_, _, err = parsePasswordHash(a.data.PasswordHash)
		secret, secretErr := hex.DecodeString(a.data.SessionSecret)
		if secretErr != nil || len(secret) != 32 {
			err = errors.New("Invalid session secret")
		}
	}
	a.loadErr = err
}
func (a *AuthManager) snapshot() (authFile, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.reloadLocked()
	return a.data, a.loadErr
}
func (a *AuthManager) PasswordEnabled() bool {
	data, err := a.snapshot()
	return err != nil || data.PasswordHash != ""
}
func (a *AuthManager) VerifyPassword(password string) bool {
	if len(password) > 128 {
		return false
	}
	data, err := a.snapshot()
	if err != nil {
		return false
	}
	if data.PasswordHash == "" {
		return true
	}
	return verifyAuthPassword(data, password)
}
func verifyAuthPassword(data authFile, password string) bool {
	salt, want, err := parsePasswordHash(data.PasswordHash)
	if err != nil {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, password, salt, authIterations, 32)
	return err == nil && subtle.ConstantTimeCompare(got, want) == 1
}

// Verify and sign against one snapshot. A concurrent rotation must never let
// a password checked with the old hash obtain a cookie signed by the new secret.
func (a *AuthManager) loginSession(password string) (string, bool, bool) {
	if len(password) > 128 {
		return "", true, false
	}
	data, err := a.snapshot()
	if err != nil {
		return "", true, false
	}
	if data.PasswordHash == "" {
		return "", false, true
	}
	if !verifyAuthPassword(data, password) {
		return "", true, false
	}
	return newAuthSession(data.SessionSecret, ""), true, true
}
func (a *AuthManager) SetPassword(password string) error {
	if len(password) > 128 {
		return errors.New("Password must be at most 128 bytes")
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	next := authFile{UpdatedAt: millis()}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return err
	}
	next.SessionSecret = hex.EncodeToString(secret)
	if password != "" {
		salt := make([]byte, 16)
		if _, err := rand.Read(salt); err != nil {
			return err
		}
		hash, err := pbkdf2.Key(sha256.New, password, salt, authIterations, 32)
		if err != nil {
			return err
		}
		next.PasswordHash = fmt.Sprintf("pbkdf2-sha256$%d$%s$%s", authIterations, hex.EncodeToString(salt), hex.EncodeToString(hash))
	}
	data, err := json.Marshal(next)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(a.path), 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(a.path), ".auth-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if err = file.Chmod(0600); err == nil {
		_, err = file.Write(data)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(file.Name(), a.path); err != nil {
		return err
	}
	a.loaded = false
	a.reloadLocked()
	return a.loadErr
}
func authSignature(secret, body string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(body))
	return hex.EncodeToString(mac.Sum(nil))
}
func (a *AuthManager) issueSession(id string) (string, error) {
	data, err := a.snapshot()
	if err != nil {
		return "", err
	}
	return newAuthSession(data.SessionSecret, id), nil
}
func newAuthSession(secret, id string) string {
	if id == "" {
		id = newUUID()
	}
	body := id + "." + strconv.FormatInt(time.Now().Unix()+authMaxAge, 10)
	return body + "." + authSignature(secret, body)
}
func (a *AuthManager) sessionID(token string) string {
	data, err := a.snapshot()
	if err != nil {
		return ""
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 || len(parts[0]) != 36 {
		return ""
	}
	expiry, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || expiry <= time.Now().Unix() {
		return ""
	}
	if subtle.ConstantTimeCompare([]byte(parts[2]), []byte(authSignature(data.SessionSecret, parts[0]+"."+parts[1]))) != 1 {
		return ""
	}
	return parts[0]
}
