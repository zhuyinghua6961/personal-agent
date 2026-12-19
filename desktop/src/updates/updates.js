(() => {
  const api = window.personalAgentUpdates;
  const tabUpdates = document.getElementById('tab-updates');
  const tabChangelog = document.getElementById('tab-changelog');
  const panelUpdates = document.getElementById('panel-updates');
  const panelChangelog = document.getElementById('panel-changelog');

  const currentVersionEl = document.getElementById('current-version');
  const updateTitleEl = document.getElementById('update-title');
  const updateMsgEl = document.getElementById('update-message');
  const checkBtn = document.getElementById('check-btn');
  const releaseBox = document.getElementById('release-box');
  const releaseVersionEl = document.getElementById('release-version');
  const releaseDateEl = document.getElementById('release-date');
  const releaseNotesEl = document.getElementById('release-notes');
  const releaseShaEl = document.getElementById('release-sha');
  const progressWrap = document.getElementById('progress-wrap');
  const progressBar = document.getElementById('progress-bar');
  const progressFill = document.getElementById('progress-fill');
  const progressLabel = document.getElementById('progress-label');
  const downloadBtn = document.getElementById('download-btn');
  const pauseBtn = document.getElementById('pause-btn');
  const cancelBtn = document.getElementById('cancel-btn');
  const installBtn = document.getElementById('install-btn');
  const browserBtn = document.getElementById('browser-btn');

  const feedForm = document.getElementById('feed-form');
  const feedUrlInput = document.getElementById('feed-url');
  const feedFeedback = document.getElementById('feed-feedback');
  const resetFeedBtn = document.getElementById('reset-feed-btn');
  const changelogList = document.getElementById('changelog-list');

  const typeLabels = {
    added: '新增',
    improved: '优化',
    fixed: '修复',
  };

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
  }

  function selectTab(name, focusTab = false) {
    const isChangelog = name === 'changelog';
    tabUpdates.setAttribute('aria-selected', String(!isChangelog));
    tabChangelog.setAttribute('aria-selected', String(isChangelog));
    tabUpdates.tabIndex = isChangelog ? -1 : 0;
    tabChangelog.tabIndex = isChangelog ? 0 : -1;
    panelUpdates.hidden = isChangelog;
    panelChangelog.hidden = !isChangelog;
    if (focusTab) (isChangelog ? tabChangelog : tabUpdates).focus();
  }

  tabUpdates.addEventListener('click', () => selectTab('updates'));
  tabChangelog.addEventListener('click', () => selectTab('changelog'));
  for (const btn of [tabUpdates, tabChangelog]) {
    btn.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        selectTab(btn === tabUpdates ? 'changelog' : 'updates', true);
      }
    });
  }

  function renderChangelog(releases, installedCode) {
    changelogList.replaceChildren();
    if (!Array.isArray(releases) || releases.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = '暂无更新日志。';
      changelogList.appendChild(empty);
      return;
    }
    for (const rel of releases) {
      const card = document.createElement('article');
      card.className = 'changelog-card';

      const head = document.createElement('div');
      head.className = 'changelog-head';

      const ver = document.createElement('span');
      ver.className = 'changelog-version';
      ver.textContent = `v${rel.versionName}`;
      head.appendChild(ver);

      if (installedCode !== null && rel.versionCode === installedCode) {
        const badge = document.createElement('span');
        badge.className = 'current-badge';
        badge.textContent = '当前版本';
        head.appendChild(badge);
      }

      const date = document.createElement('span');
      date.className = 'changelog-date';
      date.textContent = rel.date;
      head.appendChild(date);
      card.appendChild(head);

      if (rel.title) {
        const title = document.createElement('h2');
        title.className = 'changelog-title';
        title.textContent = rel.title;
        card.appendChild(title);
      }
      if (rel.summary) {
        const summary = document.createElement('p');
        summary.className = 'changelog-summary';
        summary.textContent = rel.summary;
        card.appendChild(summary);
      }

      const list = document.createElement('ul');
      list.className = 'change-items';
      for (const item of rel.changes || []) {
        const li = document.createElement('li');
        li.className = 'change-item';

        const pill = document.createElement('span');
        const safeType = typeLabels[item.type] ? item.type : 'improved';
        pill.className = `type-badge type-${safeType}`;
        pill.textContent = typeLabels[safeType];
        li.appendChild(pill);

        const text = document.createElement('span');
        text.textContent = item.text;
        li.appendChild(text);

        list.appendChild(li);
      }
      card.appendChild(list);
      changelogList.appendChild(card);
    }
  }

  function renderUpdateState(state) {
    if (!state) return;
    currentVersionEl.textContent = `v${state.currentVersionName} (${state.currentVersionCode}) · ${state.platformKey}`;

    const phase = state.phase || 'idle';
    const busyChecking = phase === 'checking';
    const busyDownloading = phase === 'downloading' || phase === 'verifying';
    checkBtn.disabled = busyChecking || busyDownloading;
    checkBtn.textContent = busyChecking ? '检查中…' : '检查更新';

    const titles = {
      idle: '应用内更新',
      checking: '正在检查更新…',
      up_to_date: '已是最新版本',
      available: '发现新版本',
      downloading: '正在下载更新',
      paused: '下载已暂停',
      verifying: '正在校验安装包',
      ready_to_install: '新版本已就绪',
      failed: '更新未完成',
      unavailable: '暂未开启自动更新',
    };
    updateTitleEl.textContent = titles[phase] || '应用内更新';
    updateMsgEl.textContent = state.message || '';

    const release = state.release;
    releaseBox.hidden = !release;
    if (!release) return;

    releaseVersionEl.textContent = `v${release.versionName} (${release.versionCode})`;
    releaseDateEl.textContent = release.releaseDate ? `发布于 ${release.releaseDate}` : '';
    releaseNotesEl.textContent = release.notes || '未提供发行说明。';
    if (release.sha256) {
      releaseShaEl.textContent = `SHA-256: ${release.sha256}`;
      releaseShaEl.hidden = false;
    } else {
      releaseShaEl.hidden = true;
    }

    const showProgress =
      phase === 'downloading' ||
      phase === 'paused' ||
      phase === 'verifying' ||
      (phase === 'failed' && state.downloadedBytes > 0);
    progressWrap.hidden = !showProgress;
    if (showProgress) {
      const hasTotal = typeof state.totalBytes === 'number' && state.totalBytes > 0;
      const pct = hasTotal ? Math.min(100, Math.floor((state.downloadedBytes / state.totalBytes) * 100)) : null;
      if (phase === 'verifying' || pct === null) {
        progressFill.classList.add('indeterminate');
        progressFill.style.width = '';
        progressBar.removeAttribute('aria-valuenow');
      } else {
        progressFill.classList.remove('indeterminate');
        progressFill.style.width = `${pct}%`;
        progressBar.setAttribute('aria-valuenow', String(pct));
      }
      const downloadedStr = formatBytes(state.downloadedBytes || 0);
      progressLabel.textContent = phase === 'verifying'
        ? '正在计算并校验 SHA-256…'
        : hasTotal
          ? `${downloadedStr} / ${formatBytes(state.totalBytes)} (${pct}%)`
          : `已下载 ${downloadedStr}`;
    }

    downloadBtn.hidden = !(phase === 'available' || phase === 'paused' || phase === 'failed');
    downloadBtn.textContent = state.canResume ? '继续下载' : phase === 'failed' ? '重新下载' : '下载更新';
    pauseBtn.hidden = phase !== 'downloading';
    cancelBtn.hidden = !(phase === 'downloading' || phase === 'paused' || (phase === 'failed' && state.downloadedBytes > 0));
    installBtn.hidden = phase !== 'ready_to_install';
  }

  function showFeedFeedback(message, isError = false) {
    feedFeedback.textContent = message;
    feedFeedback.className = isError ? 'notice error' : 'notice';
    feedFeedback.hidden = false;
  }

  checkBtn.addEventListener('click', () => { void api?.check(); });
  downloadBtn.addEventListener('click', () => { void api?.startDownload(); });
  pauseBtn.addEventListener('click', () => { void api?.pauseDownload(); });
  cancelBtn.addEventListener('click', () => { void api?.cancelDownload(); });
  installBtn.addEventListener('click', async () => {
    const res = await api?.installUpdate();
    if (res && !res.ok && res.message) {
      updateMsgEl.textContent = res.message;
    }
  });
  browserBtn.addEventListener('click', () => { void api?.openExternalDownload(); });

  feedForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!api) return;
    const res = await api.saveFeedUrl(feedUrlInput.value.trim());
    if (res.ok) {
      feedUrlInput.value = res.feedUrl || '';
      showFeedFeedback(res.feedUrl ? '已保存自定义更新源。' : '已恢复使用默认服务端更新源。');
    } else {
      showFeedFeedback(res.message || '保存失败。', true);
    }
  });

  resetFeedBtn.addEventListener('click', async () => {
    if (!api) return;
    const res = await api.saveFeedUrl('');
    if (res.ok) {
      feedUrlInput.value = '';
      showFeedFeedback('已恢复使用默认服务端更新源。');
    }
  });

  async function init() {
    if (!api) return;
    const params = new URLSearchParams(location.search);
    if (params.get('tab') === 'changelog') selectTab('changelog');

    const initData = await api.getInit();
    feedUrlInput.value = initData.customFeedUrl || '';
    renderChangelog(initData.changelog?.releases || [], initData.installedReleaseCode);
    renderUpdateState(initData.state);

    api.onStateChange((state) => renderUpdateState(state));
    api.onSwitchTab((tab) => selectTab(tab === 'changelog' ? 'changelog' : 'updates'));
  }

  void init();
})();
