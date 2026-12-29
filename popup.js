/* global TranscriptUtils */
(() => {
  'use strict';

  const LENGTH_HINTS = {
    short: 'Quick takeaway',
    medium: 'Balanced overview',
    detailed: 'In-depth walkthrough'
  };

  const state = {
    tabId: null,
    video: null,
    transcript: null,
    transcriptVideoId: null,
    summary: null,
    selectedLength: 'medium',
    activeTab: 'summary',
    theme: 'system',
    isBusy: false,
    cachedAt: null
  };

  const el = {
    noVideoState: document.getElementById('noVideoState'),
    openYouTubeBtn: document.getElementById('openYouTubeBtn'),
    videoWorkspace: document.getElementById('videoWorkspace'),
    videoThumb: document.getElementById('videoThumb'),
    videoDuration: document.getElementById('videoDuration'),
    videoTitle: document.getElementById('videoTitle'),
    videoChannel: document.getElementById('videoChannel'),
    statusBadge: document.getElementById('statusBadge'),
    cacheBadge: document.getElementById('cacheBadge'),
    lengthHint: document.getElementById('lengthHint'),
    segButtons: Array.from(document.querySelectorAll('.seg-btn')),
    generateBtn: document.getElementById('generateBtn'),
    generateBtnText: document.getElementById('generateBtnText'),
    regenerateBtn: document.getElementById('regenerateBtn'),
    loadingCard: document.getElementById('loadingCard'),
    loadingMessage: document.getElementById('loadingMessage'),
    loadingSubtext: document.getElementById('loadingSubtext'),
    progressBar: document.getElementById('progressBar'),
    errorCard: document.getElementById('errorCard'),
    errorTitle: document.getElementById('errorTitle'),
    errorMessage: document.getElementById('errorMessage'),
    retryBtn: document.getElementById('retryBtn'),
    errorSettingsBtn: document.getElementById('errorSettingsBtn'),
    resultsSection: document.getElementById('resultsSection'),
    tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
    tabPanels: {
      summary: document.getElementById('panel-summary'),
      keyPoints: document.getElementById('panel-keyPoints'),
      keyTopics: document.getElementById('panel-keyTopics'),
      timestamps: document.getElementById('panel-timestamps'),
      studyNotes: document.getElementById('panel-studyNotes')
    },
    summaryMetaInfo: document.getElementById('summaryMetaInfo'),
    summaryContent: document.getElementById('summaryContent'),
    keyPointsList: document.getElementById('keyPointsList'),
    keyTopicsList: document.getElementById('keyTopicsList'),
    timestampsList: document.getElementById('timestampsList'),
    studyNotesContainer: document.getElementById('studyNotesContainer'),
    copySummaryBtn: document.getElementById('copySummaryBtn'),
    copyPointsBtn: document.getElementById('copyPointsBtn'),
    downloadNotesBtn: document.getElementById('downloadNotesBtn'),
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    settingsBtn: document.getElementById('settingsBtn'),
    toast: document.getElementById('toast')
  };

  let toastTimer = null;

  function showToast(text) {
    el.toast.textContent = text;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.classList.add('hidden');
    }, 2100);
  }

  function applyTheme(theme) {
    state.theme = theme;
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }

  function getResolvedTheme() {
    if (state.theme === 'light' || state.theme === 'dark') return state.theme;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  async function toggleTheme() {
    const next = getResolvedTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await chrome.storage.sync.set({ theme: next });
  }

  function sendMessage(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            error: {
              code: 'RUNTIME_ERROR',
              message: chrome.runtime.lastError.message || 'Extension communication failed.'
            }
          });
          return;
        }
        resolve(response || { ok: false, error: { code: 'EMPTY_RESPONSE', message: 'No response from extension worker.' } });
      });
    });
  }

  function setStatusBadge(text, variant = 'neutral') {
    el.statusBadge.textContent = text;
    el.statusBadge.className = `badge badge-${variant}`;
  }

  function setProgress(percent, message, subtext) {
    el.progressBar.style.width = `${Math.max(5, Math.min(100, percent))}%`;
    el.loadingMessage.textContent = message;
    if (subtext !== undefined) {
      el.loadingSubtext.textContent = subtext;
    }
  }

  function setBusy(busy) {
    state.isBusy = busy;
    el.generateBtn.disabled = busy;
    el.regenerateBtn.disabled = busy;
    el.segButtons.forEach((btn) => {
      btn.disabled = busy;
    });
    if (busy) {
      el.loadingCard.classList.remove('hidden');
      el.errorCard.classList.add('hidden');
    } else {
      el.loadingCard.classList.add('hidden');
    }
  }

  function mapErrorPresentation(error) {
    const code = error?.code || 'UNKNOWN';
    const message = error?.message || 'Something went wrong. Please try again.';
    const showSettings = [
      'BACKEND_UNREACHABLE',
      'MISSING_API_KEY',
      'AI_AUTH_ERROR',
      'UNAUTHORIZED'
    ].includes(code);

    const titles = {
      NO_VIDEO: 'No YouTube video detected',
      VIDEO_UNAVAILABLE: 'Video unavailable',
      NO_TRANSCRIPT: 'No transcript available',
      TRANSCRIPT_FETCH_EMPTY: 'Could not read captions',
      EXTRACTION_FAILED: 'Transcript extraction failed',
      TRANSCRIPT_EMPTY: 'Transcript is empty',
      TRANSCRIPT_TOO_LONG: 'Transcript is too long',
      OFFLINE: 'No internet connection',
      BACKEND_UNREACHABLE: 'Backend server unreachable',
      MISSING_API_KEY: 'Backend API key missing',
      AI_AUTH_ERROR: 'AI authentication failed',
      AI_RATE_LIMIT: 'Rate limit reached',
      AI_TIMEOUT: 'Request timed out',
      UNAUTHORIZED: 'Access token required',
      RATE_LIMITED: 'Too many requests',
      INVALID_AI_RESPONSE: 'AI response error'
    };

    return {
      title: titles[code] || 'Could not generate summary',
      message,
      showSettings
    };
  }

  function showError(error) {
    const info = mapErrorPresentation(error);
    el.errorTitle.textContent = info.title;
    el.errorMessage.textContent = info.message;
    el.errorSettingsBtn.classList.toggle('hidden', !info.showSettings);
    el.errorCard.classList.remove('hidden');
    el.resultsSection.classList.add('hidden');
    el.regenerateBtn.classList.add('hidden');
    el.cacheBadge.classList.add('hidden');
    setStatusBadge('Action needed', 'warn');
  }

  function selectLengthUI(length) {
    state.selectedLength = length;
    el.lengthHint.textContent = LENGTH_HINTS[length] || '';
    el.segButtons.forEach((btn) => {
      const isActive = btn.dataset.length === length;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-checked', String(isActive));
    });
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    el.tabButtons.forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    });
    Object.entries(el.tabPanels).forEach(([key, panel]) => {
      panel.classList.toggle('active', key === tabName);
    });
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function renderSummary(data, { cached = false, cachedAt = null } = {}) {
    state.summary = data;
    state.cachedAt = cachedAt;

    el.errorCard.classList.add('hidden');
    el.resultsSection.classList.remove('hidden');
    el.regenerateBtn.classList.remove('hidden');
    el.generateBtnText.textContent = 'Summary Ready';
    el.cacheBadge.classList.toggle('hidden', !cached);
    setStatusBadge(
      `${data.length ? data.length.charAt(0).toUpperCase() + data.length.slice(1) : 'Medium'} summary`,
      'accent'
    );

    // 1. Summary tab
    clearNode(el.summaryContent);
    const metaParts = [];
    const wordCount = String(data.summary || '').trim().split(/\s+/).filter(Boolean).length;
    if (wordCount > 0) metaParts.push(`${wordCount} words`);
    if (data.meta?.model) metaParts.push(data.meta.model);
    if (data.meta?.chunked) metaParts.push('Long video mode');
    el.summaryMetaInfo.textContent = metaParts.join(' · ');

    const paragraphs = String(data.summary || '')
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (paragraphs.length === 0) {
      const p = document.createElement('p');
      p.textContent = data.summary || '';
      el.summaryContent.appendChild(p);
    } else {
      for (const text of paragraphs) {
        const p = document.createElement('p');
        p.textContent = text;
        el.summaryContent.appendChild(p);
      }
    }

    // 2. Key Points tab
    clearNode(el.keyPointsList);
    if (Array.isArray(data.keyPoints) && data.keyPoints.length > 0) {
      for (const point of data.keyPoints) {
        const li = document.createElement('li');
        li.textContent = point;
        el.keyPointsList.appendChild(li);
      }
    } else {
      const li = document.createElement('li');
      li.textContent = 'No distinct key points were returned.';
      el.keyPointsList.appendChild(li);
    }

    // 3. Key Topics tab
    clearNode(el.keyTopicsList);
    if (Array.isArray(data.keyTopics) && data.keyTopics.length > 0) {
      data.keyTopics.forEach((item, idx) => {
        const card = document.createElement('div');
        card.className = 'topic-item';

        const header = document.createElement('div');
        header.className = 'topic-header';

        const chip = document.createElement('span');
        chip.className = 'topic-chip';
        chip.textContent = `#${idx + 1}`;

        const name = document.createElement('span');
        name.className = 'topic-name';
        name.textContent = item.topic || 'Topic';

        header.appendChild(chip);
        header.appendChild(name);
        card.appendChild(header);

        if (item.description) {
          const desc = document.createElement('p');
          desc.className = 'topic-desc';
          desc.textContent = item.description;
          card.appendChild(desc);
        }

        el.keyTopicsList.appendChild(card);
      });
    } else {
      const empty = document.createElement('p');
      empty.className = 'empty-tab-msg';
      empty.textContent = 'No topics were identified for this video.';
      el.keyTopicsList.appendChild(empty);
    }

    // 4. Timestamps tab
    clearNode(el.timestampsList);
    if (Array.isArray(data.timestamps) && data.timestamps.length > 0) {
      for (const ts of data.timestamps) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ts-item';
        const formattedTime = ts.time || TranscriptUtils.formatTimestamp(ts.seconds);
        btn.setAttribute('aria-label', `Jump to ${formattedTime}: ${ts.topic}`);

        const pill = document.createElement('span');
        pill.className = 'ts-pill';
        pill.textContent = formattedTime;

        const body = document.createElement('span');
        body.className = 'ts-body';

        const topic = document.createElement('span');
        topic.className = 'ts-topic';
        topic.textContent = ts.topic;
        body.appendChild(topic);

        if (ts.detail) {
          const detail = document.createElement('span');
          detail.className = 'ts-detail';
          detail.textContent = ts.detail;
          body.appendChild(detail);
        }

        btn.appendChild(pill);
        btn.appendChild(body);
        btn.addEventListener('click', () => handleTimestampClick(ts.seconds, formattedTime));
        el.timestampsList.appendChild(btn);
      }
    } else {
      const empty = document.createElement('p');
      empty.className = 'empty-tab-msg';
      empty.textContent = 'No timestamps were available in this transcript.';
      el.timestampsList.appendChild(empty);
    }

    // 5. Study Notes tab
    clearNode(el.studyNotesContainer);
    const notes = data.studyNotes;
    if (notes) {
      if (notes.overview) {
        const card = document.createElement('div');
        card.className = 'note-card';
        const h = document.createElement('h3');
        h.className = 'note-heading';
        h.textContent = 'Overview';
        const p = document.createElement('p');
        p.className = 'note-overview';
        p.textContent = notes.overview;
        card.appendChild(h);
        card.appendChild(p);
        el.studyNotesContainer.appendChild(card);
      }

      if (Array.isArray(notes.sections)) {
        for (const sec of notes.sections) {
          const card = document.createElement('div');
          card.className = 'note-card';
          const h = document.createElement('h3');
          h.className = 'note-heading';
          h.textContent = sec.heading;
          const ul = document.createElement('ul');
          ul.className = 'note-bullets';
          for (const bullet of sec.bullets || []) {
            const li = document.createElement('li');
            li.textContent = bullet;
            ul.appendChild(li);
          }
          card.appendChild(h);
          card.appendChild(ul);
          el.studyNotesContainer.appendChild(card);
        }
      }

      if (Array.isArray(notes.keyTerms) && notes.keyTerms.length > 0) {
        const card = document.createElement('div');
        card.className = 'note-card';
        const h = document.createElement('h3');
        h.className = 'note-heading';
        h.textContent = 'Key Terms';
        const list = document.createElement('div');
        list.className = 'terms-list';
        for (const kt of notes.keyTerms) {
          const row = document.createElement('div');
          row.className = 'term-row';
          const termSpan = document.createElement('span');
          termSpan.className = 'term-name';
          termSpan.textContent = `${kt.term}: `;
          const defSpan = document.createElement('span');
          defSpan.className = 'term-def';
          defSpan.textContent = kt.definition;
          row.appendChild(termSpan);
          row.appendChild(defSpan);
          list.appendChild(row);
        }
        card.appendChild(h);
        card.appendChild(list);
        el.studyNotesContainer.appendChild(card);
      }

      if (Array.isArray(notes.takeaways) && notes.takeaways.length > 0) {
        const card = document.createElement('div');
        card.className = 'note-card';
        const h = document.createElement('h3');
        h.className = 'note-heading';
        h.textContent = 'Takeaways';
        const ul = document.createElement('ul');
        ul.className = 'note-bullets';
        for (const tk of notes.takeaways) {
          const li = document.createElement('li');
          li.textContent = tk;
          ul.appendChild(li);
        }
        card.appendChild(h);
        card.appendChild(ul);
        el.studyNotesContainer.appendChild(card);
      }
    }

    if (!el.studyNotesContainer.hasChildNodes()) {
      const empty = document.createElement('p');
      empty.className = 'empty-tab-msg';
      empty.textContent = 'No study notes were generated.';
      el.studyNotesContainer.appendChild(empty);
    }
  }

  async function handleTimestampClick(seconds, label) {
    const res = await sendMessage({
      type: 'SEEK_VIDEO',
      tabId: state.tabId,
      seconds
    });
    if (res?.ok) {
      showToast(`Jumped to ${label}`);
    } else {
      showToast(res?.error || 'Could not jump to timestamp');
    }
  }

  async function generateSummary({ force = false } = {}) {
    if (!state.video?.videoId || state.isBusy) return;

    if (state.video.unavailableReason) {
      showError({
        code: 'VIDEO_UNAVAILABLE',
        message: state.video.unavailableReason
      });
      return;
    }

    setBusy(true);
    setProgress(14, 'Checking saved summaries...', 'Avoiding unnecessary API calls when a cached summary exists.');

    try {
      // Check cache before extracting transcript if not forcing refresh.
      if (!force) {
        const cachedRes = await sendMessage({
          type: 'GET_CACHED_SUMMARY',
          videoId: state.video.videoId,
          length: state.selectedLength
        });
        if (cachedRes?.ok && cachedRes.cachedSummary) {
          renderSummary(cachedRes.cachedSummary, { cached: true, cachedAt: cachedRes.cachedAt });
          showToast('Loaded cached summary');
          return;
        }
      }

      // Extract transcript (reuse in-memory transcript if same video).
      let transcript = state.transcriptVideoId === state.video.videoId ? state.transcript : null;
      if (!transcript) {
        setProgress(32, 'Extracting video transcript...', 'Reading available YouTube captions for this video.');
        const txRes = await sendMessage({
          type: 'EXTRACT_TRANSCRIPT',
          tabId: state.tabId,
          videoId: state.video.videoId
        });

        if (!txRes?.ok || !txRes.transcript) {
          showError(txRes?.error || { code: 'EXTRACTION_FAILED', message: 'Could not extract transcript.' });
          return;
        }

        transcript = txRes.transcript;
        state.transcript = transcript;
        state.transcriptVideoId = state.video.videoId;

        if (transcript.metadata?.title) {
          state.video.title = transcript.metadata.title;
          el.videoTitle.textContent = transcript.metadata.title;
        }
        if (transcript.metadata?.channelName) {
          state.video.channelName = transcript.metadata.channelName;
          el.videoChannel.textContent = transcript.metadata.channelName;
        }
        if (transcript.metadata?.durationSeconds) {
          state.video.durationSeconds = transcript.metadata.durationSeconds;
          el.videoDuration.textContent = TranscriptUtils.formatTimestamp(transcript.metadata.durationSeconds);
          el.videoDuration.classList.remove('hidden');
        }
      }

      const captionKind = transcript.isAutoGenerated ? 'Auto-captions' : 'Captions';
      setStatusBadge(`${captionKind} (${transcript.language})`, 'neutral');
      setProgress(64, 'Analyzing transcript with AI...', 'Generating summary, key points, topics, timestamps, and notes.');

      const sumRes = await sendMessage({
        type: 'SUMMARIZE_TRANSCRIPT',
        video: state.video,
        transcript,
        length: state.selectedLength,
        force
      });

      if (!sumRes?.ok || !sumRes.data) {
        showError(sumRes?.error || { code: 'AI_ERROR', message: 'Failed to generate summary.' });
        return;
      }

      setProgress(100, 'Done!', 'Organizing your summary tabs.');
      renderSummary(sumRes.data, { cached: Boolean(sumRes.cached), cachedAt: sumRes.cachedAt });
      showToast(force ? 'Summary regenerated' : 'Summary generated');
    } finally {
      setBusy(false);
    }
  }

  async function flashCopied(button, label) {
    const span = button.querySelector('span');
    const original = span ? span.textContent : '';
    button.classList.add('copied');
    if (span) span.textContent = label;
    setTimeout(() => {
      button.classList.remove('copied');
      if (span) span.textContent = original;
    }, 1600);
  }

  async function copyText(text, button, copiedLabel) {
    try {
      await navigator.clipboard.writeText(text);
      flashCopied(button, copiedLabel);
      showToast(copiedLabel);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      flashCopied(button, copiedLabel);
      showToast(copiedLabel);
    }
  }

  function sanitizeFilename(title) {
    return String(title || 'youtube-notes')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
      .replace(/\s+/g, '-')
      .slice(0, 64)
      .replace(/^-+|-+$/g, '') || 'youtube-notes';
  }

  function downloadNotesTxt() {
    if (!state.summary) return;
    const content = TranscriptUtils.formatNotesAsTxt(state.summary, state.video || {});
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${sanitizeFilename(state.summary.title)}-notes.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Downloaded TXT notes');
  }

  async function handleLengthChange(length) {
    if (state.selectedLength === length || state.isBusy) return;
    selectLengthUI(length);

    if (!state.video?.videoId) return;
    const cachedRes = await sendMessage({
      type: 'GET_CACHED_SUMMARY',
      videoId: state.video.videoId,
      length
    });
    if (cachedRes?.ok && cachedRes.cachedSummary) {
      renderSummary(cachedRes.cachedSummary, { cached: true, cachedAt: cachedRes.cachedAt });
    } else {
      el.generateBtnText.textContent = 'Generate Summary';
      el.cacheBadge.classList.add('hidden');
      el.regenerateBtn.classList.add('hidden');
      el.resultsSection.classList.add('hidden');
      el.errorCard.classList.add('hidden');
      setStatusBadge('Ready', 'neutral');
    }
  }

  function wireEvents() {
    el.themeToggleBtn.addEventListener('click', toggleTheme);
    el.settingsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
    el.errorSettingsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
    el.openYouTubeBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: 'https://www.youtube.com/' });
    });

    el.segButtons.forEach((btn) => {
      btn.addEventListener('click', () => handleLengthChange(btn.dataset.length));
    });

    el.generateBtn.addEventListener('click', () => generateSummary({ force: false }));
    el.regenerateBtn.addEventListener('click', () => generateSummary({ force: true }));
    el.retryBtn.addEventListener('click', () => generateSummary({ force: true }));

    el.tabButtons.forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    el.copySummaryBtn.addEventListener('click', () => {
      if (!state.summary) return;
      copyText(state.summary.summary || '', el.copySummaryBtn, 'Copied!');
    });

    el.copyPointsBtn.addEventListener('click', () => {
      if (!state.summary?.keyPoints?.length) return;
      const text = state.summary.keyPoints.map((p) => `- ${p}`).join('\n');
      copyText(text, el.copyPointsBtn, 'Copied!');
    });

    el.downloadNotesBtn.addEventListener('click', downloadNotesTxt);
  }

  async function init() {
    wireEvents();

    const settingsRes = await sendMessage({ type: 'GET_SETTINGS' });
    const settings = settingsRes?.settings || { defaultLength: 'medium', theme: 'system' };
    applyTheme(settings.theme || 'system');
    selectLengthUI(settings.defaultLength || 'medium');

    const activeRes = await sendMessage({
      type: 'GET_ACTIVE_VIDEO',
      length: state.selectedLength
    });

    if (!activeRes?.ok || !activeRes.isVideoPage || !activeRes.video) {
      el.noVideoState.classList.remove('hidden');
      el.videoWorkspace.classList.add('hidden');
      return;
    }

    state.tabId = activeRes.tabId;
    state.video = activeRes.video;

    el.noVideoState.classList.add('hidden');
    el.videoWorkspace.classList.remove('hidden');

    el.videoThumb.src = activeRes.video.thumbnail || `https://i.ytimg.com/vi/${activeRes.video.videoId}/hqdefault.jpg`;
    el.videoThumb.addEventListener('error', () => {
      el.videoThumb.src = `https://i.ytimg.com/vi/${activeRes.video.videoId}/mqdefault.jpg`;
    }, { once: true });

    el.videoTitle.textContent = activeRes.video.title || 'YouTube Video';
    el.videoChannel.textContent = activeRes.video.channelName || 'YouTube';

    if (activeRes.video.durationSeconds > 0) {
      el.videoDuration.textContent = TranscriptUtils.formatTimestamp(activeRes.video.durationSeconds);
      el.videoDuration.classList.remove('hidden');
    }

    if (activeRes.video.unavailableReason) {
      showError({
        code: 'VIDEO_UNAVAILABLE',
        message: activeRes.video.unavailableReason
      });
      return;
    }

    if (activeRes.cachedSummary) {
      renderSummary(activeRes.cachedSummary, { cached: true, cachedAt: activeRes.cachedAt });
    } else {
      setStatusBadge('Ready', 'neutral');
    }
  }

  init();
})();
