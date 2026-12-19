(() => {
  const api = window.personalAgentSetup;
  const form = document.getElementById('server-form');
  const urlInput = document.getElementById('server-url');
  const loopbackRow = document.getElementById('loopback-tls-row');
  const insecureCheckbox = document.getElementById('allow-insecure-tls');
  const errorBox = document.getElementById('form-error');
  const statusBox = document.getElementById('form-status');
  const saveBtn = document.getElementById('save-btn');
  const testBtn = document.getElementById('test-btn');
  const cancelBtn = document.getElementById('cancel-btn');
  const keychainWarning = document.getElementById('keychain-warning');
  const versionBadge = document.getElementById('app-version');
  const shortcutLabel = document.getElementById('shortcut-label');

  let busy = false;
  let edited = false;

  function isLoopbackHttps(value) {
    try {
      const parsed = new URL(value.trim());
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      return parsed.protocol === 'https:' && (host === '127.0.0.1' || host === 'localhost' || host === '::1');
    } catch {
      return false;
    }
  }

  function updateLoopbackVisibility() {
    const show = isLoopbackHttps(urlInput.value);
    loopbackRow.hidden = !show;
    if (!show) insecureCheckbox.checked = false;
  }

  function clearFeedback() {
    errorBox.hidden = true;
    errorBox.textContent = '';
    statusBox.hidden = true;
    statusBox.textContent = '';
    urlInput.removeAttribute('aria-invalid');
    urlInput.setAttribute('aria-describedby', 'server-url-hint');
  }

  function showError(message) {
    statusBox.hidden = true;
    errorBox.textContent = message;
    errorBox.hidden = false;
    urlInput.setAttribute('aria-invalid', 'true');
    urlInput.setAttribute('aria-describedby', 'server-url-hint form-error');
  }

  function showStatus(message) {
    errorBox.hidden = true;
    statusBox.textContent = message;
    statusBox.hidden = false;
  }

  function setBusy(next, label) {
    busy = next;
    saveBtn.disabled = next;
    testBtn.disabled = next;
    cancelBtn.disabled = next;
    saveBtn.textContent = label || '连接并进入';
  }

  function validateLocalInput() {
    const raw = urlInput.value.trim();
    if (!raw) {
      showError('请输入服务器地址。');
      return false;
    }
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
        showError('远程服务器必须使用 HTTPS 协议。');
        return false;
      }
      if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
        showError('请填写服务器根地址（不含路径、参数或锚点）。');
        return false;
      }
    } catch {
      showError('服务器地址格式无效，请输入完整地址，例如 https://agent.example.com。');
      return false;
    }
    return true;
  }

  urlInput.addEventListener('input', () => {
    edited = true;
    updateLoopbackVisibility();
    clearFeedback();
  });

  urlInput.addEventListener('blur', () => {
    if (edited && urlInput.value.trim()) {
      validateLocalInput();
    }
  });

  testBtn.addEventListener('click', async () => {
    if (busy || !api) return;
    clearFeedback();
    if (!validateLocalInput()) {
      urlInput.focus();
      return;
    }
    setBusy(true, '正在测试…');
    try {
      const res = await api.testServer({
        serverOrigin: urlInput.value.trim(),
        allowInsecureLoopbackTls: insecureCheckbox.checked,
      });
      if (res.ok) {
        showStatus(`连接成功：${res.origin}${res.selfServiceEnabled ? '（支持自助注册/找回密码）' : ''}`);
      } else {
        showError(res.message || '无法连接到服务器。');
      }
    } finally {
      setBusy(false);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !api) return;
    clearFeedback();
    if (!validateLocalInput()) {
      urlInput.focus();
      return;
    }
    setBusy(true, '正在连接…');
    try {
      const res = await api.saveServer({
        serverOrigin: urlInput.value.trim(),
        allowInsecureLoopbackTls: insecureCheckbox.checked,
      });
      if (!res.ok) {
        showError(res.message || '连接失败，请检查地址后重试。');
        urlInput.focus();
      }
    } finally {
      setBusy(false);
    }
  });

  cancelBtn.addEventListener('click', () => {
    if (busy || !api) return;
    void api.cancel();
  });

  async function init() {
    if (!api) {
      showError('桌面端桥接未初始化。');
      return;
    }
    const state = await api.getState();
    if (state.version) versionBadge.textContent = `v${state.version}`;
    shortcutLabel.textContent = state.platform === 'darwin' ? '⌘⇧Space' : 'Ctrl+Shift+Space';
    keychainWarning.hidden = state.encryptionAvailable;
    cancelBtn.hidden = !state.hasExistingServer;
    if (state.serverOrigin) {
      urlInput.value = state.serverOrigin;
      updateLoopbackVisibility();
      insecureCheckbox.checked = state.allowInsecureLoopbackTls;
    }
    urlInput.focus();
  }

  void init();
})();
