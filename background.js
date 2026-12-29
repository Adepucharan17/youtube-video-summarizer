/* global TranscriptUtils */
importScripts('lib/transcript-utils.js');

const DEFAULT_SETTINGS = {
  backendUrl: 'http://localhost:3000',
  defaultLength: 'medium',
  preferredLanguage: 'auto',
  theme: 'system'
};

const CACHE_INDEX_KEY = 'summaryCacheIndex';
const CACHE_PREFIX = 'summaryCache:';
const MAX_CACHE_ENTRIES = 40;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const API_TIMEOUT_MS = 95_000;

function normalizeBackendUrl(raw) {
  const value = String(raw || DEFAULT_SETTINGS.backendUrl).trim().replace(/\/+$/, '');
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return DEFAULT_SETTINGS.backendUrl;
    }
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return DEFAULT_SETTINGS.backendUrl;
  }
}

async function getSettings() {
  const [syncData, localData] = await Promise.all([
    chrome.storage.sync.get(DEFAULT_SETTINGS),
    chrome.storage.local.get({ backendAuthToken: '' })
  ]);
  return {
    backendUrl: normalizeBackendUrl(syncData.backendUrl),
    defaultLength: ['short', 'medium', 'detailed'].includes(syncData.defaultLength)
      ? syncData.defaultLength
      : 'medium',
    preferredLanguage: syncData.preferredLanguage || 'auto',
    theme: ['system', 'light', 'dark'].includes(syncData.theme) ? syncData.theme : 'system',
    backendAuthToken: String(localData.backendAuthToken || '')
  };
}

function makeCacheKey(videoId, length) {
  return `${CACHE_PREFIX}${videoId}:${length}`;
}

async function getCachedSummary(videoId, length) {
  const key = makeCacheKey(videoId, length);
  const stored = await chrome.storage.local.get(key);
  const entry = stored[key];
  if (!entry || !entry.data || !entry.savedAt) return null;
  if (Date.now() - entry.savedAt > CACHE_TTL_MS) {
    await chrome.storage.local.remove(key);
    return null;
  }
  return entry;
}

async function setCachedSummary(videoId, length, data) {
  const key = makeCacheKey(videoId, length);
  const savedAt = Date.now();
  const entry = { videoId, length, savedAt, data };

  const idxRes = await chrome.storage.local.get({ [CACHE_INDEX_KEY]: [] });
  let index = Array.isArray(idxRes[CACHE_INDEX_KEY]) ? idxRes[CACHE_INDEX_KEY] : [];
  index = index.filter((item) => item.key !== key);
  index.unshift({ key, videoId, length, savedAt });

  const keysToRemove = [];
  while (index.length > MAX_CACHE_ENTRIES) {
    const removed = index.pop();
    if (removed?.key) keysToRemove.push(removed.key);
  }

  await chrome.storage.local.set({
    [key]: entry,
    [CACHE_INDEX_KEY]: index
  });

  if (keysToRemove.length > 0) {
    await chrome.storage.local.remove(keysToRemove);
  }
}

async function getCacheStats() {
  const idxRes = await chrome.storage.local.get({ [CACHE_INDEX_KEY]: [] });
  const index = Array.isArray(idxRes[CACHE_INDEX_KEY]) ? idxRes[CACHE_INDEX_KEY] : [];
  const keys = index.map((item) => item.key);
  let bytes = 0;
  if (typeof chrome.storage.local.getBytesInUse === 'function' && keys.length > 0) {
    try {
      bytes = await chrome.storage.local.getBytesInUse(keys);
    } catch {
      bytes = 0;
    }
  }
  return { count: index.length, bytes };
}

async function clearSummaryCache() {
  const idxRes = await chrome.storage.local.get({ [CACHE_INDEX_KEY]: [] });
  const index = Array.isArray(idxRes[CACHE_INDEX_KEY]) ? idxRes[CACHE_INDEX_KEY] : [];
  const keys = index.map((item) => item.key);
  keys.push(CACHE_INDEX_KEY);
  await chrome.storage.local.remove(keys);
  return { cleared: index.length };
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js']
    });
  }
}

async function getTabVideoMetadata(tab) {
  const videoId = TranscriptUtils.parseVideoIdFromUrl(tab?.url || '');
  if (!videoId) {
    return { isVideoPage: false, videoId: null };
  }

  // Prefer live metadata from content script (most accurate after SPA navigation).
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEO_METADATA' });
    if (res && res.isVideoPage && res.videoId === videoId) {
      return res;
    }
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js']
      });
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEO_METADATA' });
      if (res && res.isVideoPage && res.videoId === videoId) {
        return res;
      }
    } catch {
      // Fall back to tab title and video ID below.
    }
  }

  return {
    isVideoPage: true,
    videoId,
    title: String(tab.title || 'YouTube Video').replace(/\s*-\s*YouTube$/i, '').trim() || 'YouTube Video',
    channelName: '',
    durationSeconds: 0,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    url: tab.url,
    unavailableReason: null
  };
}

/**
 * Self-contained function executed in the YouTube page MAIN world.
 * Uses pure-JS parsers (no innerHTML / DOMParser) to stay compatible with YouTube Trusted Types CSP.
 * Tries multiple reliable tiers:
 *   1) Live performance-captured timedtext URL / PO token (`pot`)
 *   2) Player captionTracks (movie_player, ytInitialPlayerResponse, WEB innertube, watch HTML)
 *   3) Innertube ANDROID client player captionTracks
 *   4) Innertube /youtubei/v1/get_transcript endpoint
 */
async function extractTranscriptMainWorld(expectedVideoId, preferredLang) {
  const attempts = [];

  function decodeEntities(str) {
    if (!str) return '';
    return String(str)
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
      })
      .replace(/&#(\d+);/g, (_, dec) => {
        const code = parseInt(dec, 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
      });
  }

  function cleanText(text) {
    return decodeEntities(text)
      .replace(/\r?\n/g, ' ')
      .replace(/\u200b/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseTimestampTextToSeconds(label) {
    const cleaned = cleanText(label);
    const match = cleaned.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/);
    if (!match) return null;
    const a = Number(match[1]);
    const b = Number(match[2]);
    const c = match[3] !== undefined ? Number(match[3]) : null;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    if (c !== null) return Number.isFinite(c) ? a * 3600 + b * 60 + c : null;
    return a * 60 + b;
  }

  function parseJson3(raw) {
    try {
      const data = JSON.parse(raw);
      if (!Array.isArray(data?.events)) return [];
      const out = [];
      for (const ev of data.events) {
        if (!Array.isArray(ev?.segs)) continue;
        const text = cleanText(ev.segs.map((s) => s?.utf8 || '').join(''));
        if (!text) continue;
        const startMs = Math.max(0, Math.floor(Number(ev.tStartMs) || 0));
        out.push({ startMs, startSeconds: Math.floor(startMs / 1000), text });
      }
      return out;
    } catch {
      return [];
    }
  }

  function parseXml(xml) {
    if (typeof xml !== 'string' || !xml.trim()) return [];
    const out = [];
    let match;

    // Format A: <text start="1.23" dur="4.56">...</text>
    const textTagRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    while ((match = textTagRe.exec(xml)) !== null) {
      const attrs = match[1];
      const text = cleanText(match[2].replace(/<[^>]+>/g, ''));
      if (!text) continue;
      const startMatch = attrs.match(/\bstart="([^"]+)"/i);
      const startSec = parseFloat(startMatch ? startMatch[1] : '0');
      const startMs = Math.max(0, Math.floor((Number.isFinite(startSec) ? startSec : 0) * 1000));
      out.push({ startMs, startSeconds: Math.floor(startMs / 1000), text });
    }
    if (out.length > 0) return out;

    // Format B: <p t="1230" d="4560"><s>...</s></p> (srv3 format)
    const pTagRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    while ((match = pTagRe.exec(xml)) !== null) {
      const attrs = match[1];
      const text = cleanText(match[2].replace(/<[^>]+>/g, ' '));
      if (!text) continue;
      const tMatch = attrs.match(/\bt="([^"]+)"/i);
      const startMs = Math.max(0, Math.floor(parseFloat(tMatch ? tMatch[1] : '0') || 0));
      out.push({ startMs, startSeconds: Math.floor(startMs / 1000), text });
    }
    return out;
  }

  function parseVtt(vttText) {
    if (typeof vttText !== 'string' || !vttText.trim()) return [];
    const toMs = (raw) => {
      const m = String(raw || '').trim().match(/^(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})$/);
      if (!m) return null;
      return ((Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000) + Number(m[4]);
    };
    const blocks = vttText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\n{2,}/);
    const out = [];
    for (const block of blocks) {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      if (!lines.length || /^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(lines[0])) continue;
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx === -1) continue;
      const timeMatch = lines[timeIdx].match(/^(\S+)\s*-->\s*(\S+)/);
      if (!timeMatch) continue;
      const startMs = toMs(timeMatch[1]);
      if (startMs === null) continue;
      const body = lines.slice(timeIdx + 1)
        .map((l) => l.replace(/<\d{2}:\d{2}(?::\d{2})?[.,]\d{3}>/g, '').replace(/<[^>]+>/g, ''))
        .join(' ');
      const text = cleanText(body);
      if (!text) continue;
      out.push({ startMs, startSeconds: Math.floor(startMs / 1000), text });
    }
    return out;
  }

  function parseTimedTextBody(body) {
    const trimmed = String(body || '').trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('{')) return parseJson3(trimmed);
    if (/^WEBVTT\b/i.test(trimmed)) return parseVtt(trimmed);
    if (trimmed.startsWith('<')) return parseXml(trimmed);
    return [];
  }

  function extractJsonAfterMarker(html, marker) {
    const idx = html.indexOf(marker);
    if (idx === -1) return null;
    const start = html.indexOf('{', idx + marker.length);
    if (start === -1) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < html.length; i += 1) {
      const ch = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  function orderTracks(tracks, langPref) {
    const usable = (tracks || []).filter((t) => t && typeof t.baseUrl === 'string' && t.baseUrl);
    if (!usable.length) return [];
    const norm = String(langPref || 'auto').toLowerCase().trim();
    const candidates = norm && norm !== 'auto' ? [norm, 'en'] : ['en'];
    const matches = (t, target) => {
      const c = String(t.languageCode || '').toLowerCase();
      return c === target || c.startsWith(`${target}-`);
    };

    const ordered = [];
    const seen = new Set();
    const pushUnique = (t) => {
      if (!t || seen.has(t.baseUrl)) return;
      seen.add(t.baseUrl);
      ordered.push(t);
    };

    for (const lang of candidates) {
      usable.filter((t) => matches(t, lang) && t.kind !== 'asr').forEach(pushUnique);
      usable.filter((t) => matches(t, lang) && t.kind === 'asr').forEach(pushUnique);
    }
    usable.filter((t) => t.kind !== 'asr').forEach(pushUnique);
    usable.forEach(pushUnique);
    return ordered;
  }

  function extractMeta(pr) {
    const details = pr?.videoDetails || {};
    const status = pr?.playabilityStatus?.status || 'OK';
    const reason = pr?.playabilityStatus?.reason || '';
    return {
      videoId: details.videoId || expectedVideoId,
      title: details.title || '',
      channelName: details.author || '',
      durationSeconds: Number(details.lengthSeconds) || 0,
      playabilityStatus: status,
      playabilityReason: reason
    };
  }

  function findPerformanceTimedTextInfo() {
    const info = { urls: [], pot: '', potc: '' };
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const name = String(entries[i]?.name || '');
        if (!name.includes('/api/timedtext')) continue;
        try {
          const u = new URL(name);
          if (u.searchParams.get('v') !== expectedVideoId) continue;
          info.urls.push(name);
          if (!info.pot && u.searchParams.get('pot')) info.pot = u.searchParams.get('pot');
          if (!info.potc && u.searchParams.get('potc')) info.potc = u.searchParams.get('potc');
        } catch {
          // ignore malformed URL
        }
      }
    } catch {
      // performance API unavailable
    }
    return info;
  }

  async function fetchUrlSegments(rawUrl, formatsToTry, extraParams = null) {
    for (const fmt of formatsToTry) {
      try {
        const u = new URL(rawUrl, window.location.origin);
        if (fmt === '__orig__') {
          // Keep original URL parameters verbatim.
        } else if (fmt === '__bare__') {
          u.searchParams.delete('fmt');
        } else {
          u.searchParams.set('fmt', fmt);
        }
        if (extraParams) {
          for (const [k, v] of Object.entries(extraParams)) {
            if (v && !u.searchParams.get(k)) u.searchParams.set(k, v);
          }
        }
        const resp = await fetch(u.toString(), { credentials: 'include' });
        if (!resp.ok) continue;
        const body = await resp.text();
        if (!body || !body.trim()) continue;
        const parsed = parseTimedTextBody(body);
        if (parsed.length > 0) {
          return { segments: parsed, fmt, url: u.toString() };
        }
      } catch {
        // try next format
      }
    }
    return null;
  }

  function extractTextObj(obj) {
    if (!obj) return '';
    if (typeof obj === 'string') return obj;
    if (typeof obj.simpleText === 'string') return obj.simpleText;
    if (typeof obj.content === 'string') return obj.content;
    if (Array.isArray(obj.runs)) return obj.runs.map((r) => r?.text || '').join('');
    return '';
  }

  function deepFindKey(obj, targetKey, maxDepth, seen = new Set()) {
    if (!obj || typeof obj !== 'object' || maxDepth <= 0 || seen.has(obj)) return null;
    seen.add(obj);
    if (Object.prototype.hasOwnProperty.call(obj, targetKey) && obj[targetKey]) {
      return obj[targetKey];
    }
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const res = deepFindKey(item, targetKey, maxDepth - 1, seen);
        if (res) return res;
      }
      return null;
    }
    for (const key of Object.keys(obj)) {
      const res = deepFindKey(obj[key], targetKey, maxDepth - 1, seen);
      if (res) return res;
    }
    return null;
  }

  function findTranscriptParams(root) {
    if (!root || typeof root !== 'object') return null;
    const panels = Array.isArray(root.engagementPanels) ? root.engagementPanels : [];
    for (const panel of panels) {
      const renderer = panel?.engagementPanelSectionListRenderer;
      const targetId = String(renderer?.targetId || renderer?.panelIdentifier || '').toLowerCase();
      if (!targetId.includes('transcript')) continue;
      const ep = deepFindKey(renderer, 'getTranscriptEndpoint', 12);
      if (typeof ep?.params === 'string' && ep.params.length > 0) return ep.params;
    }
    const fallback = deepFindKey(root, 'getTranscriptEndpoint', 14);
    return typeof fallback?.params === 'string' && fallback.params.length > 0 ? fallback.params : null;
  }

  function parseGetTranscriptJson(data) {
    const segments = [];
    let languageLabel = '';
    const seen = new Set();

    const pushSeg = (startMsRaw, timeTextRaw, textRaw) => {
      const text = cleanText(textRaw);
      if (!text) return;
      let startMs = null;
      if (startMsRaw !== undefined && startMsRaw !== null && Number.isFinite(Number(startMsRaw))) {
        startMs = Math.max(0, Math.floor(Number(startMsRaw)));
      } else {
        const sec = parseTimestampTextToSeconds(timeTextRaw);
        if (sec !== null) startMs = sec * 1000;
      }
      if (startMs === null) return;
      segments.push({ startMs, startSeconds: Math.floor(startMs / 1000), text });
    };

    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth <= 0 || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth - 1);
        return;
      }
      if (node.transcriptSegmentRenderer) {
        const r = node.transcriptSegmentRenderer;
        pushSeg(r.startMs, extractTextObj(r.startTimeText), extractTextObj(r.snippet));
        return;
      }
      if (node.transcriptCueRenderer) {
        const r = node.transcriptCueRenderer;
        pushSeg(r.startOffsetMs, null, extractTextObj(r.cue));
        return;
      }
      if (node.transcriptSegmentViewModel) {
        const vm = node.transcriptSegmentViewModel;
        const timeText = extractTextObj(vm.timestampText) || extractTextObj(vm.startTimeText) || vm.timestampLabel;
        const text = extractTextObj(vm.text) || extractTextObj(vm.snippet) || extractTextObj(vm.cue);
        pushSeg(vm.startMs ?? vm.startOffsetMs, timeText, text);
        return;
      }
      if (!languageLabel && node.sortFilterSubMenuRenderer?.subMenuItems) {
        const selected = node.sortFilterSubMenuRenderer.subMenuItems.find((i) => i && i.selected);
        if (selected?.title) languageLabel = cleanText(selected.title);
      }
      for (const key of Object.keys(node)) walk(node[key], depth - 1);
    };

    walk(data, 20);
    return {
      segments,
      languageLabel,
      isAutoGenerated: /auto[\s-]?generated/i.test(languageLabel)
    };
  }

  function guessLangCodeFromLabel(label) {
    const t = cleanText(label);
    if (/^english\b/i.test(t)) return 'en';
    if (/^spanish\b/i.test(t)) return 'es';
    if (/^french\b/i.test(t)) return 'fr';
    if (/^german\b/i.test(t)) return 'de';
    if (/^portuguese\b/i.test(t)) return 'pt';
    if (/^hindi\b/i.test(t)) return 'hi';
    if (/^japanese\b/i.test(t)) return 'ja';
    if (/^korean\b/i.test(t)) return 'ko';
    if (/^chinese\b/i.test(t)) return 'zh';
    if (/^arabic\b/i.test(t)) return 'ar';
    if (/^russian\b/i.test(t)) return 'ru';
    if (/^italian\b/i.test(t)) return 'it';
    return document.documentElement.lang || 'en';
  }

  // Gather player metadata and caption tracks from live player / global / WEB innertube / watch HTML.
  let playerResponse = null;
  let source = '';
  const hasTracks = (pr) => Boolean(pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length);

  try {
    const player = document.getElementById('movie_player');
    if (player && typeof player.getPlayerResponse === 'function') {
      const pr = player.getPlayerResponse();
      if (pr && (!pr?.videoDetails?.videoId || pr.videoDetails.videoId === expectedVideoId)) {
        playerResponse = pr;
        source = 'movie-player';
      }
    }
  } catch {
    // continue
  }

  if (!playerResponse && window.ytInitialPlayerResponse?.videoDetails?.videoId === expectedVideoId) {
    playerResponse = window.ytInitialPlayerResponse;
    source = 'initial-response';
  }

  if (playerResponse?.playabilityStatus?.status && playerResponse.playabilityStatus.status !== 'OK') {
    const st = playerResponse.playabilityStatus.status;
    if (st === 'ERROR' || st === 'UNPLAYABLE' || st === 'LOGIN_REQUIRED') {
      return {
        ok: false,
        code: 'VIDEO_UNAVAILABLE',
        message: playerResponse.playabilityStatus.reason || 'This video is unavailable or cannot be accessed.',
        metadata: extractMeta(playerResponse)
      };
    }
  }

  const perfInfo = findPerformanceTimedTextInfo();
  const extraPotParams = perfInfo.pot ? { pot: perfInfo.pot, ...(perfInfo.potc ? { potc: perfInfo.potc } : {}) } : null;

  const apiKey = window.ytcfg?.get?.('INNERTUBE_API_KEY') || '';
  const webClientVersion = window.ytcfg?.get?.('INNERTUBE_CLIENT_VERSION') || '2.20260101.00.00';
  const webClientName = window.ytcfg?.get?.('INNERTUBE_CLIENT_NAME') || 'WEB';

  // Fetch WEB Innertube player if missing caption tracks.
  if (!playerResponse || !hasTracks(playerResponse)) {
    try {
      if (apiKey) {
        const resp = await fetch(`/youtubei/v1/player?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            videoId: expectedVideoId,
            context: {
              client: {
                clientName: webClientName,
                clientVersion: webClientVersion,
                hl: document.documentElement.lang || 'en'
              }
            }
          })
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data?.videoDetails?.videoId === expectedVideoId || data?.playabilityStatus) {
            if (!playerResponse || hasTracks(data)) {
              playerResponse = data;
              source = 'innertube-web';
            }
          }
        }
      }
    } catch {
      attempts.push('innertube-web:error');
    }
  }

  // Watch page HTML fallback for playerResponse.
  if (!playerResponse || !hasTracks(playerResponse)) {
    try {
      const resp = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(expectedVideoId)}`, {
        credentials: 'include'
      });
      if (resp.ok) {
        const html = await resp.text();
        const parsed =
          extractJsonAfterMarker(html, 'var ytInitialPlayerResponse = ') ||
          extractJsonAfterMarker(html, 'ytInitialPlayerResponse = ');
        if (parsed && (!playerResponse || hasTracks(parsed))) {
          playerResponse = parsed;
          source = 'watch-html';
        }
      }
    } catch {
      attempts.push('watch-html:error');
    }
  }

  const metadata = playerResponse ? extractMeta(playerResponse) : {
    videoId: expectedVideoId,
    title: '',
    channelName: '',
    durationSeconds: 0,
    playabilityStatus: 'OK',
    playabilityReason: ''
  };

  if (metadata.playabilityStatus && ['ERROR', 'UNPLAYABLE', 'LOGIN_REQUIRED'].includes(metadata.playabilityStatus)) {
    return {
      ok: false,
      code: 'VIDEO_UNAVAILABLE',
      message: metadata.playabilityReason || 'This video is unavailable, private, or requires sign-in.',
      metadata
    };
  }

  // Tier 1a: If player/transcript already fetched a signed timedtext URL with matching language, reuse it immediately.
  if (perfInfo.urls.length > 0) {
    const normPref = String(preferredLang || 'auto').toLowerCase().trim();
    const matchingUrl = normPref === 'auto'
      ? perfInfo.urls[0]
      : perfInfo.urls.find((urlStr) => {
          try {
            const lang = String(new URL(urlStr).searchParams.get('lang') || '').toLowerCase();
            return lang === normPref || lang.startsWith(`${normPref}-`);
          } catch {
            return false;
          }
        });
    if (matchingUrl) {
      const fetched = await fetchUrlSegments(matchingUrl, ['__orig__', 'json3', 'srv3', 'vtt']);
      if (fetched?.segments?.length) {
        let lang = 'en';
        let isAsr = false;
        try {
          const u = new URL(fetched.url);
          lang = u.searchParams.get('lang') || 'en';
          isAsr = u.searchParams.get('kind') === 'asr';
        } catch {
          // defaults
        }
        return {
          ok: true,
          source: `perf-timedtext-${fetched.fmt}`,
          language: lang,
          languageName: lang,
          isAutoGenerated: isAsr,
          metadata,
          segments: fetched.segments
        };
      }
      attempts.push('perf-timedtext:empty');
    }
  }

  // Tier 1b: Player captionTracks (with PO token attached when captured).
  const webTracks = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  if (webTracks.length > 0) {
    const ordered = orderTracks(webTracks, preferredLang);
    // Try primary match first, and up to 2 fallback tracks if primary returns empty (e.g. PO-token gated).
    const maxTracksToTry = Math.min(ordered.length, 3);
    for (let i = 0; i < maxTracksToTry; i += 1) {
      const track = ordered[i];
      const fetched = await fetchUrlSegments(
        track.baseUrl,
        ['json3', 'srv3', 'vtt', '__bare__'],
        extraPotParams
      );
      if (fetched?.segments?.length) {
        return {
          ok: true,
          source: `${source || 'player'}-timedtext-${fetched.fmt}`,
          language: track.languageCode || 'en',
          languageName: track.name?.simpleText || track.name?.runs?.[0]?.text || track.languageCode || 'English',
          isAutoGenerated: track.kind === 'asr',
          metadata,
          segments: fetched.segments
        };
      }
    }
    attempts.push(`${source || 'player'}-timedtext:empty`);
  } else {
    attempts.push('player-tracks:none');
  }

  // Tier 1c: Innertube ANDROID client player endpoint (frequently returns non-PO-token timedtext URLs).
  for (const creds of ['omit', 'include']) {
    try {
      const endpoint = apiKey
        ? `/youtubei/v1/player?key=${encodeURIComponent(apiKey)}&prettyPrint=false`
        : '/youtubei/v1/player?prettyPrint=false';
      const resp = await fetch(endpoint, {
        method: 'POST',
        credentials: creds,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoId: expectedVideoId,
          contentCheckOk: true,
          racyCheckOk: true,
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion: '20.10.38',
              androidSdkVersion: 30,
              hl: document.documentElement.lang || 'en',
              gl: 'US'
            }
          }
        })
      });
      if (!resp.ok) {
        attempts.push(`innertube-android-${creds}:http-${resp.status}`);
        continue;
      }
      const data = await resp.json();
      const androidTracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      if (!androidTracks.length) {
        attempts.push(`innertube-android-${creds}:no-tracks`);
        continue;
      }
      const ordered = orderTracks(androidTracks, preferredLang);
      for (let i = 0; i < Math.min(ordered.length, 3); i += 1) {
        const track = ordered[i];
        const fetched = await fetchUrlSegments(track.baseUrl, ['srv3', 'json3', '__bare__', 'vtt']);
        if (fetched?.segments?.length) {
          return {
            ok: true,
            source: `innertube-android-${fetched.fmt}`,
            language: track.languageCode || 'en',
            languageName: track.name?.simpleText || track.name?.runs?.[0]?.text || track.languageCode || 'English',
            isAutoGenerated: track.kind === 'asr',
            metadata: metadata.title ? metadata : extractMeta(data),
            segments: fetched.segments
          };
        }
      }
      attempts.push(`innertube-android-${creds}:empty`);
    } catch {
      attempts.push(`innertube-android-${creds}:error`);
    }
  }

  // Tier 1d: Innertube /youtubei/v1/get_transcript endpoint.
  try {
    let transcriptParams = null;
    const initialData = window.ytInitialData;
    const initialVid = initialData?.currentVideoEndpoint?.watchEndpoint?.videoId || '';
    const urlMatchesVideo =
      window.location.search.includes(`v=${expectedVideoId}`) ||
      window.location.pathname.includes(expectedVideoId);
    // Only trust ytInitialData if it actually belongs to this video.
    if (initialData && (initialVid === expectedVideoId || (!initialVid && urlMatchesVideo))) {
      transcriptParams = findTranscriptParams(initialData);
    }

    if (!transcriptParams && apiKey) {
      const nextResp = await fetch(`/youtubei/v1/next?key=${encodeURIComponent(apiKey)}&prettyPrint=false`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoId: expectedVideoId,
          context: {
            client: {
              clientName: webClientName,
              clientVersion: webClientVersion,
              hl: document.documentElement.lang || 'en'
            }
          }
        })
      });
      if (nextResp.ok) {
        const nextData = await nextResp.json();
        transcriptParams = findTranscriptParams(nextData);
      }
    }

    if (transcriptParams) {
      const gtUrl = apiKey
        ? `/youtubei/v1/get_transcript?key=${encodeURIComponent(apiKey)}&prettyPrint=false`
        : '/youtubei/v1/get_transcript?prettyPrint=false';
      const gtResp = await fetch(gtUrl, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          params: transcriptParams,
          context: {
            client: {
              clientName: webClientName,
              clientVersion: webClientVersion,
              hl: document.documentElement.lang || 'en'
            }
          }
        })
      });
      if (gtResp.ok) {
        const gtData = await gtResp.json();
        const parsed = parseGetTranscriptJson(gtData);
        if (parsed.segments.length > 0) {
          const langCode = guessLangCodeFromLabel(parsed.languageLabel);
          return {
            ok: true,
            source: 'innertube-get-transcript',
            language: langCode,
            languageName: parsed.languageLabel || langCode,
            isAutoGenerated: parsed.isAutoGenerated,
            metadata,
            segments: parsed.segments
          };
        }
        attempts.push('get-transcript:empty');
      } else {
        attempts.push(`get-transcript:http-${gtResp.status}`);
      }
    } else {
      attempts.push('get-transcript:no-params');
    }
  } catch {
    attempts.push('get-transcript:error');
  }

  if (!playerResponse && webTracks.length === 0) {
    return {
      ok: false,
      code: 'EXTRACTION_FAILED',
      message: 'Could not read YouTube player information for this video.',
      attempts
    };
  }

  if (webTracks.length === 0) {
    return {
      ok: false,
      code: 'NO_TRANSCRIPT',
      message: 'This video does not expose caption tracks via the player API.',
      metadata,
      attempts
    };
  }

  return {
    ok: false,
    code: 'TRANSCRIPT_FETCH_EMPTY',
    message: 'Caption tracks were listed, but their text could not be fetched directly.',
    metadata,
    attempts
  };
}

async function extractTranscriptForTab(tabId, videoId, preferredLang) {
  let mainResult = null;
  try {
    const execResults = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: extractTranscriptMainWorld,
      args: [videoId, preferredLang]
    });
    mainResult = execResults?.[0]?.result || null;
  } catch (err) {
    mainResult = {
      ok: false,
      code: 'EXTRACTION_FAILED',
      message: err?.message || 'Unable to inspect YouTube page.',
      attempts: ['main-world:execute-error']
    };
  }

  if (mainResult?.ok && Array.isArray(mainResult.segments) && mainResult.segments.length > 0) {
    const coalesced = TranscriptUtils.coalesceSegments(mainResult.segments);
    if (coalesced.length > 0) {
      return {
        ...mainResult,
        segments: coalesced
      };
    }
  }

  // Do not run DOM fallback if the video itself is unavailable.
  if (mainResult?.code === 'VIDEO_UNAVAILABLE') {
    return mainResult;
  }

  // Fallback: YouTube's built-in transcript engagement panel in the DOM (handles both new and legacy layouts + scrolling).
  let domFailure = null;
  try {
    await ensureContentScript(tabId);
    const domResult = await chrome.tabs.sendMessage(tabId, { type: 'EXTRACT_TRANSCRIPT_DOM' });
    if (domResult?.ok && Array.isArray(domResult.segments) && domResult.segments.length > 0) {
      const coalesced = TranscriptUtils.coalesceSegments(domResult.segments);
      if (coalesced.length > 0) {
        return {
          ok: true,
          source: domResult.source || 'dom-panel',
          language: domResult.language || 'en',
          languageName: domResult.languageName || domResult.language || 'English',
          isAutoGenerated: Boolean(domResult.isAutoGenerated),
          metadata: mainResult?.metadata || null,
          segments: coalesced
        };
      }
      domFailure = { reason: 'EMPTY_AFTER_COALESCE', details: 'Transcript segments contained no usable text.' };
    } else {
      domFailure = {
        reason: domResult?.reason || 'DOM_NO_RESULT',
        details: domResult?.details || ''
      };
    }
  } catch (err) {
    domFailure = {
      reason: 'DOM_MESSAGE_ERROR',
      details: err?.message || 'Could not communicate with the YouTube tab content script.'
    };
  }

  const attemptsSummary = Array.isArray(mainResult?.attempts) && mainResult.attempts.length > 0
    ? mainResult.attempts.join(', ')
    : '';
  const domNote = domFailure?.details || (domFailure?.reason ? `DOM fallback: ${domFailure.reason}` : '');

  if (mainResult?.code === 'NO_TRANSCRIPT' && domFailure?.reason === 'NO_TRANSCRIPT_BUTTON') {
    return {
      ok: false,
      code: 'NO_TRANSCRIPT',
      message: 'This video does not have captions or an available transcript panel.',
      metadata: mainResult?.metadata || null
    };
  }

  const combinedMessage = [
    mainResult?.message || 'Failed to extract a transcript for this video.',
    domNote ? `(${domNote})` : ''
  ].filter(Boolean).join(' ');

  return {
    ok: false,
    code: mainResult?.code || 'EXTRACTION_FAILED',
    message: combinedMessage,
    metadata: mainResult?.metadata || null,
    diagnostics: {
      attempts: attemptsSummary,
      domFailure
    }
  };
}

async function callBackendSummarize({ settings, payload }) {
  if (!navigator.onLine) {
    return {
      ok: false,
      error: {
        code: 'OFFLINE',
        message: 'You appear to be offline. Check your internet connection and try again.'
      }
    };
  }

  const endpoint = `${settings.backendUrl}/api/summarize`;
  const headers = { 'Content-Type': 'application/json' };
  if (settings.backendAuthToken) {
    headers.Authorization = `Bearer ${settings.backendAuthToken}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (!response.ok) {
      const apiErr = body?.error;
      return {
        ok: false,
        error: {
          code: apiErr?.code || `HTTP_${response.status}`,
          message:
            apiErr?.message ||
            `The AI backend returned an error (HTTP ${response.status}). Check your Settings and server logs.`
        }
      };
    }

    if (!body || !body.summary) {
      return {
        ok: false,
        error: {
          code: 'INVALID_AI_RESPONSE',
          message: 'The backend returned an incomplete summary response. Please try again.'
        }
      };
    }

    return { ok: true, data: body };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return {
        ok: false,
        error: {
          code: 'AI_TIMEOUT',
          message: 'Summarization timed out. Try selecting Short Summary or retrying.'
        }
      };
    }
    return {
      ok: false,
      error: {
        code: 'BACKEND_UNREACHABLE',
        message: `Could not reach the backend server at ${settings.backendUrl}. Make sure the server is running or update the URL in Settings.`
      }
    };
  } finally {
    clearTimeout(timer);
  }
}

async function checkBackendHealth(customUrl, customToken) {
  const settings = await getSettings();
  const baseUrl = normalizeBackendUrl(customUrl || settings.backendUrl);
  const token = customToken !== undefined ? customToken : settings.backendAuthToken;
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${baseUrl}/api/health`, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
    if (!resp.ok) {
      return { ok: false, error: `Server responded with HTTP ${resp.status}.` };
    }
    const data = await resp.json();
    return { ok: true, data };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, error: `Connection to ${baseUrl} timed out.` };
    }
    return { ok: false, error: `Could not connect to ${baseUrl}. Is the backend running?` };
  } finally {
    clearTimeout(timer);
  }
}

async function seekVideoOnTab(tabId, seconds) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'SEEK_VIDEO', seconds });
    if (res?.ok) return res;
  } catch {
    // try injecting directly
  }

  try {
    const exec = await chrome.scripting.executeScript({
      target: { tabId },
      func: (targetSec) => {
        const video = document.querySelector('video');
        if (!video) return { ok: false, error: 'Video player not found.' };
        const clamped = Number.isFinite(video.duration) && video.duration > 0
          ? Math.min(Math.max(0, targetSec), Math.max(0, video.duration - 0.5))
          : Math.max(0, targetSec);
        video.currentTime = clamped;
        video.scrollIntoView({ behavior: 'smooth', block: 'center' });
        video.play().catch(() => {});
        return { ok: true, seconds: Math.floor(clamped) };
      },
      args: [Math.max(0, Number(seconds) || 0)]
    });
    return exec?.[0]?.result || { ok: false, error: 'Unable to seek video.' };
  } catch (err) {
    return { ok: false, error: err?.message || 'Unable to seek video.' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  (async () => {
    try {
      switch (message.type) {
        case 'GET_SETTINGS': {
          const settings = await getSettings();
          sendResponse({ ok: true, settings });
          return;
        }

        case 'CHECK_BACKEND_HEALTH': {
          const health = await checkBackendHealth(message.backendUrl, message.authToken);
          sendResponse(health);
          return;
        }

        case 'GET_ACTIVE_VIDEO': {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) {
            sendResponse({ ok: true, isVideoPage: false });
            return;
          }
          const metadata = await getTabVideoMetadata(tab);
          if (!metadata.isVideoPage) {
            sendResponse({ ok: true, isVideoPage: false });
            return;
          }
          const settings = await getSettings();
          const length = message.length || settings.defaultLength;
          const cached = await getCachedSummary(metadata.videoId, length);
          sendResponse({
            ok: true,
            isVideoPage: true,
            tabId: tab.id,
            video: metadata,
            cachedSummary: cached ? cached.data : null,
            cachedAt: cached ? cached.savedAt : null
          });
          return;
        }

        case 'GET_CACHED_SUMMARY': {
          const cached = await getCachedSummary(message.videoId, message.length);
          sendResponse({
            ok: true,
            cachedSummary: cached ? cached.data : null,
            cachedAt: cached ? cached.savedAt : null
          });
          return;
        }

        case 'EXTRACT_TRANSCRIPT': {
          const { tabId, videoId } = message;
          if (!tabId || !videoId) {
            sendResponse({
              ok: false,
              error: { code: 'NO_VIDEO', message: 'No active YouTube video detected.' }
            });
            return;
          }
          const settings = await getSettings();
          const transcript = await extractTranscriptForTab(tabId, videoId, settings.preferredLanguage);
          if (!transcript.ok) {
            sendResponse({
              ok: false,
              error: { code: transcript.code, message: transcript.message }
            });
            return;
          }
          sendResponse({ ok: true, transcript });
          return;
        }

        case 'SUMMARIZE_TRANSCRIPT': {
          const { video, transcript, length, force } = message;
          if (!video?.videoId) {
            sendResponse({
              ok: false,
              error: { code: 'NO_VIDEO', message: 'No active YouTube video detected.' }
            });
            return;
          }
          const validLength = ['short', 'medium', 'detailed'].includes(length) ? length : 'medium';

          if (!force) {
            const cached = await getCachedSummary(video.videoId, validLength);
            if (cached?.data) {
              sendResponse({ ok: true, data: cached.data, cached: true, cachedAt: cached.savedAt });
              return;
            }
          }

          if (!transcript?.segments?.length) {
            sendResponse({
              ok: false,
              error: {
                code: 'NO_TRANSCRIPT',
                message: 'No transcript data is available for this video. Summaries are never generated without a real transcript.'
              }
            });
            return;
          }

          const settings = await getSettings();
          const payload = {
            videoId: video.videoId,
            title: transcript.metadata?.title || video.title || 'YouTube Video',
            channelName: transcript.metadata?.channelName || video.channelName || '',
            durationSeconds: transcript.metadata?.durationSeconds || video.durationSeconds || 0,
            language: transcript.language || 'en',
            length: validLength,
            transcriptSegments: transcript.segments.map((s) => ({
              startSeconds: s.startSeconds,
              text: s.text
            }))
          };

          const result = await callBackendSummarize({ settings, payload });
          if (!result.ok) {
            sendResponse(result);
            return;
          }

          await setCachedSummary(video.videoId, validLength, result.data);
          sendResponse({ ok: true, data: result.data, cached: false, cachedAt: Date.now() });
          return;
        }

        case 'SEEK_VIDEO': {
          const [tab] = message.tabId
            ? [await chrome.tabs.get(message.tabId).catch(() => null)]
            : await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab?.id) {
            sendResponse({ ok: false, error: 'YouTube tab is no longer open.' });
            return;
          }
          const seekRes = await seekVideoOnTab(tab.id, message.seconds);
          sendResponse(seekRes);
          return;
        }

        case 'GET_CACHE_STATS': {
          const stats = await getCacheStats();
          sendResponse({ ok: true, stats });
          return;
        }

        case 'CLEAR_CACHE': {
          const cleared = await clearSummaryCache();
          sendResponse({ ok: true, ...cleared });
          return;
        }

        default:
          sendResponse({ ok: false, error: { code: 'UNKNOWN_MESSAGE', message: 'Unknown action.' } });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: {
          code: 'EXTENSION_ERROR',
          message: err?.message || 'An unexpected extension error occurred.'
        }
      });
    }
  })();

  return true; // keep channel open for async sendResponse
});
