(() => {
  'use strict';

  const DEFAULT_URL = 'http://localhost:3000';

  const el = {
    backendUrl: document.getElementById('backendUrl'),
    authToken: document.getElementById('authToken'),
    testConnectionBtn: document.getElementById('testConnectionBtn'),
    connectionStatus: document.getElementById('connectionStatus'),
    defaultLength: document.getElementById('defaultLength'),
    preferredLanguage: document.getElementById('preferredLanguage'),
    themeSelect: document.getElementById('themeSelect'),
    saveBtn: document.getElementById('saveBtn'),
    saveStatus: document.getElementById('saveStatus'),
    cacheStats: document.getElementById('cacheStats'),
    clearCacheBtn: document.getElementById('clearCacheBtn')
  };

  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }

  function sendMessage(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: 'No response from extension worker.' });
      });
    });
  }

  function normalizeUrl(raw) {
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('URL must start with http:// or https://');
    }
    return url.origin + url.pathname.replace(/\/+$/, '');
  }

  function isLocalHostUrl(urlStr) {
    try {
      const { hostname } = new URL(urlStr);
      return hostname === 'localhost' || hostname === '127.0.0.1';
    } catch {
      return false;
    }
  }

  function showConnectionStatus(kind, message) {
    el.connectionStatus.className = `status-banner ${kind}`;
    el.connectionStatus.textContent = message;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return `${bytes || 0} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function refreshCacheStats() {
    const res = await sendMessage({ type: 'GET_CACHE_STATS' });
    if (res?.ok && res.stats) {
      const { count, bytes } = res.stats;
      el.cacheStats.textContent = `${count} cached ${count === 1 ? 'summary' : 'summaries'} (${formatBytes(bytes)})`;
      el.clearCacheBtn.disabled = count === 0;
    } else {
      el.cacheStats.textContent = 'Cache status unavailable.';
    }
  }

  async function ensureHostPermission(urlStr) {
    if (isLocalHostUrl(urlStr)) return true;
    const originPattern = `${new URL(urlStr).origin}/*`;
    const hasPerm = await chrome.permissions.contains({ origins: [originPattern] });
    if (hasPerm) return true;
    return chrome.permissions.request({ origins: [originPattern] });
  }

  async function saveSettings() {
    el.saveStatus.textContent = '';
    el.saveStatus.className = 'save-status';

    let cleanUrl;
    try {
      cleanUrl = normalizeUrl(el.backendUrl.value || DEFAULT_URL);
    } catch (err) {
      el.saveStatus.textContent = err.message || 'Please enter a valid backend URL.';
      el.saveStatus.className = 'save-status error';
      return;
    }

    const granted = await ensureHostPermission(cleanUrl);
    if (!granted) {
      el.saveStatus.textContent = 'Permission denied for that backend domain.';
      el.saveStatus.className = 'save-status error';
      return;
    }

    const theme = el.themeSelect.value;
    await Promise.all([
      chrome.storage.sync.set({
        backendUrl: cleanUrl,
        defaultLength: el.defaultLength.value,
        preferredLanguage: el.preferredLanguage.value,
        theme
      }),
      chrome.storage.local.set({
        backendAuthToken: el.authToken.value.trim()
      })
    ]);

    el.backendUrl.value = cleanUrl;
    applyTheme(theme);
    el.saveStatus.textContent = 'Settings saved!';
    setTimeout(() => {
      if (el.saveStatus.textContent === 'Settings saved!') {
        el.saveStatus.textContent = '';
      }
    }, 2500);
  }

  async function testConnection() {
    let cleanUrl;
    try {
      cleanUrl = normalizeUrl(el.backendUrl.value || DEFAULT_URL);
    } catch (err) {
      showConnectionStatus('error', err.message || 'Please enter a valid URL.');
      return;
    }

    const granted = await ensureHostPermission(cleanUrl);
    if (!granted) {
      showConnectionStatus('error', 'Host permission is required to reach that backend URL.');
      return;
    }

    el.testConnectionBtn.disabled = true;
    showConnectionStatus('warn', 'Checking backend connection...');

    const res = await sendMessage({
      type: 'CHECK_BACKEND_HEALTH',
      backendUrl: cleanUrl,
      authToken: el.authToken.value.trim()
    });

    el.testConnectionBtn.disabled = false;

    if (!res?.ok) {
      showConnectionStatus('error', res?.error || 'Could not reach backend server.');
      return;
    }

    const { model, configured, authRequired } = res.data || {};
    if (configured) {
      const authNote = authRequired ? ' Auth token enabled.' : '';
      showConnectionStatus('ok', `Connected! Model: ${model || 'configured'}. API key ready.${authNote}`);
    } else {
      showConnectionStatus(
        'warn',
        `Backend is running (${model || 'default'}), but GEMINI_API_KEY is not configured yet in backend/.env.`
      );
    }
  }

  async function clearCache() {
    el.clearCacheBtn.disabled = true;
    const res = await sendMessage({ type: 'CLEAR_CACHE' });
    await refreshCacheStats();
    if (res?.ok) {
      el.saveStatus.className = 'save-status';
      el.saveStatus.textContent = `Cleared ${res.cleared} cached ${res.cleared === 1 ? 'summary' : 'summaries'}.`;
      setTimeout(() => {
        el.saveStatus.textContent = '';
      }, 2500);
    }
  }

  async function init() {
    const res = await sendMessage({ type: 'GET_SETTINGS' });
    const settings = res?.settings || {
      backendUrl: DEFAULT_URL,
      defaultLength: 'medium',
      preferredLanguage: 'auto',
      theme: 'system',
      backendAuthToken: ''
    };

    el.backendUrl.value = settings.backendUrl || DEFAULT_URL;
    el.authToken.value = settings.backendAuthToken || '';
    el.defaultLength.value = settings.defaultLength || 'medium';
    el.preferredLanguage.value = settings.preferredLanguage || 'auto';
    el.themeSelect.value = settings.theme || 'system';
    applyTheme(settings.theme || 'system');

    el.themeSelect.addEventListener('change', () => applyTheme(el.themeSelect.value));
    el.saveBtn.addEventListener('click', saveSettings);
    el.testConnectionBtn.addEventListener('click', testConnection);
    el.clearCacheBtn.addEventListener('click', clearCache);

    await refreshCacheStats();
  }

  init();
})();
