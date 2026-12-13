// Web access password management inside Settings.
let gladPasswordEnabled = false;

function setPasswordSettingsStatus(message, type = '') {
    const el = document.getElementById('password-settings-status');
    if (!el) return;
    el.textContent = message || '';
    el.className = `serverchan-settings-status${type ? ` ${type}` : ''}`;
}

function setPasswordSettingsBusy(busy) {
    for (const id of ['password-save-btn', 'password-clear-btn', 'password-logout-btn', 'password-new-input', 'password-confirm-input']) {
        const el = document.getElementById(id);
        if (el) el.disabled = busy;
    }
}

function renderPasswordSettingsState(enabled) {
    gladPasswordEnabled = Boolean(enabled);
    const badge = document.getElementById('password-status-badge');
    const clearBtn = document.getElementById('password-clear-btn');
    const logoutBtn = document.getElementById('password-logout-btn');
    const newInput = document.getElementById('password-new-input');
    const saveBtn = document.getElementById('password-save-btn');
    if (badge) {
        badge.textContent = gladPasswordEnabled ? 'Password enabled' : 'Not set';
        badge.className = `password-status-badge${gladPasswordEnabled ? ' enabled' : ''}`;
    }
    if (clearBtn) clearBtn.hidden = !gladPasswordEnabled;
    if (logoutBtn) logoutBtn.hidden = !gladPasswordEnabled;
    if (newInput) newInput.placeholder = gladPasswordEnabled ? 'Enter new password' : 'Set access password';
    if (saveBtn) saveBtn.textContent = gladPasswordEnabled ? 'Update Password' : 'Set Password';
}

function togglePasswordFieldVisibility(inputId, button) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    if (button) {
        button.textContent = showing ? 'Show' : 'Hide';
        button.setAttribute('aria-pressed', String(!showing));
    }
}

async function loadPasswordSettings() {
    setPasswordSettingsStatus('Checking password status…');
    try {
        const response = await fetchWithTimeout('/api/auth/status', { cache: 'no-store' }, 10000);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        renderPasswordSettingsState(Boolean(data.passwordEnabled));
        setPasswordSettingsStatus('');
    } catch (error) {
        setPasswordSettingsStatus(error.message || 'Could not load password status.', 'error');
    }
}

async function savePasswordSettings(event) {
    if (event) event.preventDefault();
    const newInput = document.getElementById('password-new-input');
    const confirmInput = document.getElementById('password-confirm-input');
    const password = newInput?.value || '';
    const confirmPassword = confirmInput?.value || '';

    if (!password) {
        setPasswordSettingsStatus('Enter a password first.', 'error');
        newInput?.focus();
        return;
    }
    if (new TextEncoder().encode(password).length > 128) {
        setPasswordSettingsStatus('Password must be 128 bytes or fewer.', 'error');
        newInput?.focus();
        return;
    }
    if (password !== confirmPassword) {
        setPasswordSettingsStatus('Passwords do not match.', 'error');
        confirmInput?.focus();
        return;
    }

    setPasswordSettingsBusy(true);
    setPasswordSettingsStatus('Saving password…');
    try {
        const response = await fetchWithTimeout('/api/auth/password', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password })
        }, 10000);
        const data = await response.json();
        if (!response.ok || data.success === false) {
            throw new Error(data.error || 'Could not save password.');
        }
        if (newInput) newInput.value = '';
        if (confirmInput) confirmInput.value = '';
        renderPasswordSettingsState(true);
        setPasswordSettingsStatus('Password saved. Other browser sessions have been signed out.', 'success');
        if (typeof showAppToast === 'function') showAppToast('Access password updated', 'success');
    } catch (error) {
        setPasswordSettingsStatus(error.message || 'Could not save password.', 'error');
    } finally {
        setPasswordSettingsBusy(false);
    }
}

async function clearPasswordSettings() {
    const confirmed = typeof window.gladConfirmDialog === 'function'
        ? await window.gladConfirmDialog({
            title: 'Clear access password?',
            message: 'Anyone who can reach this Glad web server will be able to access it without signing in.',
            confirmText: 'Clear password',
            danger: true
        })
        : window.confirm('Clear access password? Anyone who can reach this server will be able to access Glad without signing in.');
    if (!confirmed) return;

    setPasswordSettingsBusy(true);
    setPasswordSettingsStatus('Clearing password…');
    try {
        const response = await fetchWithTimeout('/api/auth/password', { method: 'DELETE' }, 10000);
        const data = await response.json();
        if (!response.ok || data.success === false) {
            throw new Error(data.error || 'Could not clear password.');
        }
        const newInput = document.getElementById('password-new-input');
        const confirmInput = document.getElementById('password-confirm-input');
        if (newInput) newInput.value = '';
        if (confirmInput) confirmInput.value = '';
        renderPasswordSettingsState(false);
        setPasswordSettingsStatus('Password cleared. Web access is now unlocked.', 'success');
        if (typeof showAppToast === 'function') showAppToast('Access password cleared', 'success');
    } catch (error) {
        setPasswordSettingsStatus(error.message || 'Could not clear password.', 'error');
    } finally {
        setPasswordSettingsBusy(false);
    }
}

async function logoutGladSession() {
    setPasswordSettingsBusy(true);
    try {
        await fetchWithTimeout('/api/auth/logout', { method: 'POST' }, 10000);
        (window.top || window).location.replace('/login');
    } catch (error) {
        setPasswordSettingsStatus(error.message || 'Could not sign out.', 'error');
        setPasswordSettingsBusy(false);
    }
}
