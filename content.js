(() => {
  'use strict';

  // Prevent duplicate listener registration when re-injected via scripting API.
  if (globalThis.__ytSummarizerContentLoaded) return;
  globalThis.__ytSummarizerContentLoaded = true;

  function parseVideoIdFromUrl(urlStr) {
    try {
      const url = new URL(urlStr || window.location.href);
      const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '');
      if (host !== 'youtube.com') return null;

      if (url.pathname === '/watch') {
        const v = url.searchParams.get('v');
        return v && /^[A-Za-z0-9_-]{6,20}$/.test(v) ? v : null;
      }

      const pathMatch = url.pathname.match(/^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{6,20})/);
      if (pathMatch) return pathMatch[1];

      return null;
    } catch {
      return null;
    }
  }

  function cleanText(text) {
    return String(text || '')
      .replace(/\u200b/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseTimestampTextToSeconds(label) {
    const cleaned = cleanText(label);
    const match = cleaned.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/);
    if (!match) return null;
    const first = Number(match[1]);
    const second = Number(match[2]);
    const third = match[3] !== undefined ? Number(match[3]) : null;
    if (!Number.isFinite(first) || !Number.isFinite(second)) return null;
    if (third !== null) {
      if (!Number.isFinite(third)) return null;
      return first * 3600 + second * 60 + third;
    }
    return first * 60 + second;
  }

  function parseAriaTimestampToSeconds(label) {
    const direct = parseTimestampTextToSeconds(label);
    if (direct !== null) return direct;
    const str = cleanText(label).toLowerCase();
    if (!str) return null;
    let total = 0;
    let found = false;
    const h = str.match(/(\d+)\s*hour/);
    const m = str.match(/(\d+)\s*minute/);
    const s = str.match(/(\d+)\s*second/);
    if (h) { total += Number(h[1]) * 3600; found = true; }
    if (m) { total += Number(m[1]) * 60; found = true; }
    if (s) { total += Number(s[1]); found = true; }
    return found ? total : null;
  }

  function detectUnavailableReason() {
    const errorScreen = document.querySelector('ytd-player-error-message-renderer, #error-screen');
    if (errorScreen && errorScreen.offsetParent !== null) {
      const text = cleanText(errorScreen.textContent);
      if (/unavailable|private|removed|terminated|age-restricted|members-only/i.test(text)) {
        return text.slice(0, 180);
      }
    }
    const shortsError = document.querySelector('ytd-reel-video-renderer[is-active] .error-message');
    if (shortsError && cleanText(shortsError.textContent)) {
      return cleanText(shortsError.textContent).slice(0, 180);
    }
    return null;
  }

  function extractVideoMetadata() {
    const videoId = parseVideoIdFromUrl(window.location.href);
    if (!videoId) {
      return { isVideoPage: false, videoId: null };
    }

    const titleSelectors = [
      'ytd-watch-metadata h1 yt-formatted-string',
      '#above-the-fold #title h1 yt-formatted-string',
      'h1.ytd-watch-metadata',
      'ytd-reel-video-renderer[is-active] h2.title',
      'meta[property="og:title"]',
      'meta[name="title"]'
    ];

    let title = '';
    for (const sel of titleSelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const val = el.tagName === 'META' ? el.getAttribute('content') : el.textContent;
      const cleaned = cleanText(val);
      if (cleaned) {
        title = cleaned;
        break;
      }
    }
    if (!title) {
      title = cleanText(document.title.replace(/\s*-\s*YouTube$/i, '')) || 'YouTube Video';
    }

    const channelSelectors = [
      'ytd-watch-metadata ytd-channel-name a',
      '#owner #channel-name a',
      'ytd-video-owner-renderer ytd-channel-name yt-formatted-string a',
      'ytd-reel-video-renderer[is-active] ytd-channel-name a',
      'link[itemprop="name"]'
    ];

    let channelName = '';
    for (const sel of channelSelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const val = el.tagName === 'LINK' ? el.getAttribute('content') : el.textContent;
      const cleaned = cleanText(val);
      if (cleaned) {
        channelName = cleaned;
        break;
      }
    }

    const videoEl = document.querySelector('video');
    const durationSeconds =
      videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0
        ? Math.floor(videoEl.duration)
        : 0;

    const unavailableReason = detectUnavailableReason();

    return {
      isVideoPage: true,
      videoId,
      title,
      channelName,
      durationSeconds,
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      url: window.location.href,
      unavailableReason
    };
  }

  const TRANSCRIPT_PANEL_SELECTORS = [
    'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]',
    'ytd-engagement-panel-section-list-renderer[target-id*="transcript" i]',
    'ytd-engagement-panel-section-list-renderer[panel-identifier*="transcript" i]',
    '[id="engagement-panel-searchable-transcript"]'
  ];

  const SEGMENT_NODE_SELECTORS = [
    'transcript-segment-view-model',
    'ytd-transcript-segment-renderer'
  ];

  function findTranscriptPanel() {
    for (const sel of TRANSCRIPT_PANEL_SELECTORS) {
      const panel = document.querySelector(sel);
      if (panel) return panel;
    }
    return null;
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (el.hidden) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    const vis = el.getAttribute?.('visibility');
    if (vis && vis.includes('HIDDEN')) return false;
    if (el.offsetParent !== null) return true;
    try {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch {
      return false;
    }
  }

  function queryAllInRoot(root, selector) {
    const results = [];
    const collect = (ctx) => {
      if (!ctx || typeof ctx.querySelectorAll !== 'function') return;
      const found = ctx.querySelectorAll(selector);
      for (const node of found) results.push(node);
    };
    collect(root);
    if (results.length > 0) return results;

    // Fallback: check one level of shadow roots inside the transcript panel or known hosts.
    const hostCandidates = root?.querySelectorAll
      ? root.querySelectorAll('ytd-transcript-renderer, ytd-transcript-search-panel-renderer, ytd-transcript-segment-list-renderer, yt-section-list-renderer, macro-markers-list-renderer')
      : [];
    for (const host of hostCandidates) {
      if (host?.shadowRoot) {
        collect(host.shadowRoot);
      }
    }
    return results;
  }

  function findTranscriptSegmentNodes(panel) {
    const roots = [];
    if (panel) roots.push(panel);
    roots.push(document);

    for (const root of roots) {
      for (const sel of SEGMENT_NODE_SELECTORS) {
        const nodes = queryAllInRoot(root, sel);
        if (nodes.length > 0) {
          return { nodes, kind: sel };
        }
      }
    }
    return { nodes: [], kind: '' };
  }

  function extractSegmentData(node) {
    if (!node) return null;
    const tag = String(node.tagName || '').toLowerCase();

    // Skip section header nodes if accidentally matched.
    if (tag.includes('section-header')) return null;

    let timeEl = null;
    let timeText = '';
    let startSeconds = null;

    const timeSelectors = tag === 'transcript-segment-view-model'
      ? [
          '.ytwTranscriptSegmentViewModelTimestamp',
          '[class*="Timestamp" i]',
          '.segment-timestamp',
          '[aria-label*="second" i], [aria-label*="minute" i]'
        ]
      : [
          '.segment-timestamp',
          '[class*="timestamp" i]',
          '.ytwTranscriptSegmentViewModelTimestamp'
        ];

    for (const sel of timeSelectors) {
      const candidate = node.querySelector?.(sel);
      if (!candidate) continue;
      const raw = cleanText(candidate.textContent);
      const parsed = parseTimestampTextToSeconds(raw) ?? parseAriaTimestampToSeconds(candidate.getAttribute?.('aria-label'));
      if (parsed !== null) {
        timeEl = candidate;
        timeText = raw;
        startSeconds = parsed;
        break;
      }
    }

    // Fallback: look for a small child whose text is purely a timestamp like "0:05" or "1:23:45".
    if (startSeconds === null && node.querySelectorAll) {
      const spans = node.querySelectorAll('span, div, button');
      for (const el of spans) {
        const raw = cleanText(el.textContent);
        if (!raw || raw.length > 10) continue;
        if (/^\d{1,2}(?::\d{2}){1,2}$/.test(raw)) {
          const parsed = parseTimestampTextToSeconds(raw);
          if (parsed !== null) {
            timeEl = el;
            timeText = raw;
            startSeconds = parsed;
            break;
          }
        }
      }
    }

    // Fallback: node aria-label may carry the timestamp.
    if (startSeconds === null) {
      const aria = node.getAttribute?.('aria-label') || '';
      const parsedAria = parseAriaTimestampToSeconds(aria);
      if (parsedAria !== null) {
        startSeconds = parsedAria;
      }
    }

    if (startSeconds === null) return null;

    let text = '';
    const textSelectors = tag === 'transcript-segment-view-model'
      ? [
          'span[role="text"]',
          '.yt-core-attributed-string',
          '[class*="SegmentText" i]',
          '[class*="segment-text" i]',
          '.segment-text'
        ]
      : [
          '.segment-text',
          'yt-formatted-string.segment-text',
          'yt-formatted-string',
          'span[role="text"]',
          '.yt-core-attributed-string'
        ];

    for (const sel of textSelectors) {
      const candidates = node.querySelectorAll ? node.querySelectorAll(sel) : [];
      for (const el of candidates) {
        if (el === timeEl || (timeEl && (el.contains?.(timeEl) || timeEl.contains?.(el)))) continue;
        const candidateText = cleanText(el.textContent);
        if (!candidateText) continue;
        if (/^\d{1,2}(?::\d{2}){1,2}$/.test(candidateText)) continue;
        text = candidateText;
        break;
      }
      if (text) break;
    }

    // Final fallback: strip timestamp prefix from node's textContent.
    if (!text) {
      let rawAll = cleanText(node.textContent);
      if (timeText && rawAll.startsWith(timeText)) {
        rawAll = cleanText(rawAll.slice(timeText.length));
      } else {
        rawAll = cleanText(rawAll.replace(/^\d{1,2}(?::\d{2}){1,2}\s*/, ''));
      }
      text = rawAll;
    }

    if (!text) return null;

    return {
      startMs: startSeconds * 1000,
      startSeconds,
      text
    };
  }

  function readVisibleTranscriptSegments(panel) {
    const { nodes, kind } = findTranscriptSegmentNodes(panel);
    if (!nodes || nodes.length === 0) return { segments: [], kind: '' };
    const segments = [];
    for (const node of nodes) {
      const seg = extractSegmentData(node);
      if (seg) segments.push(seg);
    }
    return { segments, kind };
  }

  function detectPanelLanguageInfo(panel) {
    let language = document.documentElement.lang || 'en';
    let languageName = language;
    let isAutoGenerated = false;

    const searchRoot = panel || document;
    const labelCandidates = searchRoot.querySelectorAll
      ? searchRoot.querySelectorAll(
          'ytd-transcript-footer-renderer #label, ytd-transcript-footer-renderer button, sort-filter-sub-menu-renderer .dropdown-trigger, tp-yt-paper-listbox [aria-selected="true"], [aria-selected="true"]'
        )
      : [];

    for (const el of labelCandidates) {
      const txt = cleanText(el.textContent || el.getAttribute?.('aria-label') || '');
      if (!txt) continue;
      if (/auto[\s-]?generated/i.test(txt)) {
        isAutoGenerated = true;
      }
      if (txt.length <= 60 && !/show transcript|close|search/i.test(txt)) {
        languageName = txt;
        if (/^english\b/i.test(txt)) language = 'en';
        else if (/^spanish\b/i.test(txt)) language = 'es';
        else if (/^french\b/i.test(txt)) language = 'fr';
        else if (/^german\b/i.test(txt)) language = 'de';
        else if (/^portuguese\b/i.test(txt)) language = 'pt';
        else if (/^hindi\b/i.test(txt)) language = 'hi';
        else if (/^japanese\b/i.test(txt)) language = 'ja';
        else if (/^korean\b/i.test(txt)) language = 'ko';
        else if (/^chinese\b/i.test(txt)) language = 'zh';
        else if (/^arabic\b/i.test(txt)) language = 'ar';
        else if (/^russian\b/i.test(txt)) language = 'ru';
        else if (/^italian\b/i.test(txt)) language = 'it';
        break;
      }
    }

    return { language, languageName, isAutoGenerated };
  }

  function findScrollableContainer(panel, firstSegmentNode) {
    const knownSelectors = [
      '#segments-container',
      'ytd-transcript-segment-list-renderer',
      'ytd-transcript-search-panel-renderer #body',
      '#content'
    ];

    const isScrollable = (el) => {
      if (!el) return false;
      const sh = Number(el.scrollHeight) || 0;
      const ch = Number(el.clientHeight) || 0;
      if (sh <= ch + 4 || ch <= 0) return false;
      try {
        const style = window.getComputedStyle(el);
        const overflowY = String(style?.overflowY || '').toLowerCase();
        return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
      } catch {
        return true;
      }
    };

    // Walk up from the first segment node to find the real scrolling container.
    let current = firstSegmentNode?.parentElement || null;
    while (current && current !== document.body && current !== document.documentElement) {
      if (isScrollable(current)) {
        return current;
      }
      current = current.parentElement;
    }

    // Check well-known containers inside the transcript panel.
    if (panel) {
      for (const sel of knownSelectors) {
        const candidate = panel.querySelector(sel);
        if (isScrollable(candidate)) return candidate;
      }
      const segmentsHost = panel.querySelector('#segments-container, ytd-transcript-segment-list-renderer');
      if (segmentsHost && Number(segmentsHost.scrollHeight) > Number(segmentsHost.clientHeight) + 4) {
        return segmentsHost;
      }
    }

    return null;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function findDescriptionExpandButton() {
    const candidates = document.querySelectorAll(
      'tp-yt-paper-button#expand, ytd-text-inline-expander #expand, #description-inline-expander #expand'
    );
    for (const btn of candidates) {
      if (isElementVisible(btn)) return btn;
    }
    return null;
  }

  function findDescriptionCollapseButton() {
    const candidates = document.querySelectorAll(
      'tp-yt-paper-button#collapse, ytd-text-inline-expander #collapse, #description-inline-expander #collapse'
    );
    for (const btn of candidates) {
      if (isElementVisible(btn)) return btn;
    }
    return null;
  }

  function findShowTranscriptButton() {
    const isExcluded = (btn) => {
      if (!btn) return true;
      if (btn.closest?.('ytd-engagement-panel-title-header-renderer')) return true;
      const aria = String(btn.getAttribute?.('aria-label') || '');
      const text = cleanText(btn.textContent || '');
      const combined = `${aria} ${text}`.trim();
      if (/\b(close|hide|search|menu|more actions|toggle timestamp|disable|turn off)\b/i.test(combined)) {
        return true;
      }
      return false;
    };

    // 1. Primary official container in the description.
    const directSectionBtns = document.querySelectorAll(
      'ytd-video-description-transcript-section-renderer button, ytd-video-description-transcript-section-renderer tp-yt-paper-button'
    );
    for (const btn of directSectionBtns) {
      if (!isExcluded(btn)) return btn;
    }

    // 2. Any button explicitly labeled "Show transcript" (excluding Close/Search/etc.).
    const labeledCandidates = document.querySelectorAll(
      'button[aria-label*="show transcript" i], tp-yt-paper-button[aria-label*="show transcript" i], button[aria-label*="transcript" i]'
    );
    for (const btn of labeledCandidates) {
      if (isExcluded(btn)) continue;
      const aria = String(btn.getAttribute?.('aria-label') || '');
      const text = cleanText(btn.textContent || '');
      if (/show transcript/i.test(aria) || /show transcript/i.test(text) || /^transcript$/i.test(text)) {
        return btn;
      }
    }

    // 3. Generic button text fallback.
    const allButtons = document.querySelectorAll('button, tp-yt-paper-button');
    for (const btn of allButtons) {
      if (isExcluded(btn)) continue;
      const text = cleanText(btn.textContent || '');
      if (/^show transcript$/i.test(text) || /^open transcript$/i.test(text)) {
        return btn;
      }
    }

    return null;
  }

  function addSegmentsToStore(store, orderList, segments) {
    let added = 0;
    for (const seg of segments) {
      const key = `${seg.startMs}|${seg.text.toLowerCase()}`;
      if (store.has(key)) continue;
      store.set(key, seg);
      orderList.push(seg);
      added += 1;
    }
    return added;
  }

  async function collectAllSegmentsWithScrolling(panel) {
    const store = new Map();
    const collected = [];
    const initialFound = findTranscriptSegmentNodes(panel);
    const kind = initialFound.kind;
    if (initialFound.nodes.length === 0) {
      return { segments: [], kind: '', scrolled: false };
    }

    const firstNode = initialFound.nodes[0];
    const scrollContainer = findScrollableContainer(panel, firstNode);

    const recordVisible = () => {
      const { segments } = readVisibleTranscriptSegments(panel);
      return addSegmentsToStore(store, collected, segments);
    };

    if (!scrollContainer) {
      recordVisible();
      return { segments: collected, kind, scrolled: false };
    }

    const originalScrollTop = Number(scrollContainer.scrollTop) || 0;
    const maxSteps = 150;
    const deadline = Date.now() + 25_000;
    let steps = 0;
    let idleBottomTicks = 0;
    let prevScrollHeight = Number(scrollContainer.scrollHeight) || 0;

    try {
      // Start at the top so segments above the current viewport aren't missed.
      if (originalScrollTop > 0) {
        scrollContainer.scrollTop = 0;
        await sleep(140);
      }
      recordVisible();

      while (steps < maxSteps && Date.now() < deadline) {
        steps += 1;
        const clientHeight = Math.max(100, Number(scrollContainer.clientHeight) || 400);
        const scrollHeight = Number(scrollContainer.scrollHeight) || 0;
        const currentTop = Number(scrollContainer.scrollTop) || 0;
        const atBottom = currentTop + clientHeight >= scrollHeight - 2;

        if (atBottom) {
          // Wait slightly longer at the bottom to give lazy-loaded segments time to render.
          await sleep(260);
          const addedAtBottom = recordVisible();
          const newScrollHeight = Number(scrollContainer.scrollHeight) || 0;
          if (addedAtBottom === 0 && newScrollHeight <= prevScrollHeight + 2) {
            idleBottomTicks += 1;
            if (idleBottomTicks >= 2) break;
          } else {
            idleBottomTicks = 0;
            prevScrollHeight = newScrollHeight;
          }
          continue;
        }

        const stepSize = Math.max(180, Math.floor(clientHeight * 0.8));
        const nextTop = Math.min(scrollHeight, currentTop + stepSize);
        scrollContainer.scrollTop = nextTop;
        await sleep(130);
        recordVisible();
        prevScrollHeight = Number(scrollContainer.scrollHeight) || prevScrollHeight;
      }

      // Final capture pass at current bottom position.
      recordVisible();
    } finally {
      try {
        scrollContainer.scrollTop = originalScrollTop;
      } catch {
        // Ignore if element was detached.
      }
    }

    collected.sort((a, b) => a.startMs - b.startMs);
    return { segments: collected, kind, scrolled: steps > 0 };
  }

  async function extractTranscriptFromDomPanel() {
    let panel = findTranscriptPanel();

    // 1. Check if transcript segments are already present in the DOM (e.g., panel already open).
    let initial = readVisibleTranscriptSegments(panel);
    if (initial.segments.length > 0) {
      const collected = await collectAllSegmentsWithScrolling(panel);
      const langInfo = detectPanelLanguageInfo(panel);
      return {
        ok: true,
        source: collected.scrolled ? `dom-panel-scroll:${collected.kind}` : `dom-panel:${collected.kind}`,
        language: langInfo.language,
        languageName: langInfo.languageName,
        isAutoGenerated: langInfo.isAutoGenerated,
        segments: collected.segments.length > 0 ? collected.segments : initial.segments
      };
    }

    // 2. If not visible, find "Show transcript" button (expanding description first if needed).
    let expandedDescription = false;
    let transcriptButton = findShowTranscriptButton();

    if (!transcriptButton) {
      const expandBtn = findDescriptionExpandButton();
      if (expandBtn) {
        expandBtn.click();
        expandedDescription = true;
        await sleep(300);
        transcriptButton = findShowTranscriptButton();
      }
    }

    if (!transcriptButton) {
      if (expandedDescription) {
        const collapseBtn = findDescriptionCollapseButton();
        if (collapseBtn) collapseBtn.click();
      }
      return {
        ok: false,
        reason: 'NO_TRANSCRIPT_BUTTON',
        details: 'Could not find a "Show transcript" button or open transcript segments on the page.'
      };
    }

    panel = findTranscriptPanel();
    const wasVisible =
      panel &&
      (panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' ||
        isElementVisible(panel));

    let collected = { segments: [], kind: '', scrolled: false };
    let langInfo = { language: document.documentElement.lang || 'en', languageName: document.documentElement.lang || 'en', isAutoGenerated: false };

    try {
      transcriptButton.click();

      const deadline = Date.now() + 6500;
      while (Date.now() < deadline) {
        await sleep(250);
        panel = findTranscriptPanel();
        const check = readVisibleTranscriptSegments(panel);
        if (check.segments.length > 0) {
          // Give the panel a brief beat to finish initial render before scrolling.
          await sleep(180);
          collected = await collectAllSegmentsWithScrolling(panel);
          langInfo = detectPanelLanguageInfo(panel);
          break;
        }
      }
    } finally {
      // Restore panel visibility if we opened it.
      if (!wasVisible) {
        const panelAfter = findTranscriptPanel();
        const closeBtn = panelAfter?.querySelector(
          '#visibility-button button, button[aria-label="Close transcript" i], button[aria-label*="close" i]'
        );
        if (closeBtn) closeBtn.click();
      }
      // Restore description collapsed state if we expanded it.
      if (expandedDescription) {
        const collapseBtn = findDescriptionCollapseButton();
        if (collapseBtn) collapseBtn.click();
      }
    }

    if (collected.segments.length > 0) {
      return {
        ok: true,
        source: collected.scrolled ? `dom-panel-scroll:${collected.kind}` : `dom-panel:${collected.kind}`,
        language: langInfo.language,
        languageName: langInfo.languageName,
        isAutoGenerated: langInfo.isAutoGenerated,
        segments: collected.segments
      };
    }

    return {
      ok: false,
      reason: 'EMPTY_TRANSCRIPT_PANEL',
      details: 'Opened the transcript panel, but no transcript segments rendered within the timeout.'
    };
  }

  function seekVideoToSeconds(seconds) {
    const video = document.querySelector('video');
    if (!video) {
      return { ok: false, error: 'No video player element found on this page.' };
    }
    const target = Math.max(0, Number(seconds) || 0);
    const clamped =
      Number.isFinite(video.duration) && video.duration > 0
        ? Math.min(target, Math.max(0, video.duration - 0.5))
        : target;
    video.currentTime = clamped;
    video.scrollIntoView({ behavior: 'smooth', block: 'center' });
    video.play().catch(() => {
      // Autoplay might be blocked by browser policy; seeking still succeeded.
    });
    return { ok: true, seconds: Math.floor(clamped) };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'GET_VIDEO_METADATA') {
      sendResponse(extractVideoMetadata());
      return false;
    }

    if (message.type === 'SEEK_VIDEO') {
      sendResponse(seekVideoToSeconds(message.seconds));
      return false;
    }

    if (message.type === 'EXTRACT_TRANSCRIPT_DOM') {
      extractTranscriptFromDomPanel()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, reason: err?.message || 'DOM_ERROR' }));
      return true; // async response
    }

    return false;
  });
})();
