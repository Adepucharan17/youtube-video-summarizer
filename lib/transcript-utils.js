(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.TranscriptUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

  function parseVideoIdFromUrl(urlStr) {
    try {
      const url = new URL(urlStr);
      const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '');
      if (host !== 'youtube.com' && host !== 'youtu.be') return null;

      if (host === 'youtu.be') {
        const id = url.pathname.replace(/^\//, '').split('/')[0];
        return VIDEO_ID_RE.test(id) ? id : null;
      }

      if (url.pathname === '/watch') {
        const v = url.searchParams.get('v');
        return v && VIDEO_ID_RE.test(v) ? v : null;
      }

      const match = url.pathname.match(/^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{6,20})/);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }

  function decodeHtmlEntities(str) {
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

  function cleanCaptionText(text) {
    return decodeHtmlEntities(text)
      .replace(/\r?\n/g, ' ')
      .replace(/\u200b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseJson3Transcript(rawJsonText) {
    let data;
    try {
      data = typeof rawJsonText === 'string' ? JSON.parse(rawJsonText) : rawJsonText;
    } catch {
      return [];
    }
    if (!data || !Array.isArray(data.events)) return [];

    const segments = [];
    for (const event of data.events) {
      if (!Array.isArray(event?.segs)) continue;
      const joined = event.segs.map((s) => s?.utf8 || '').join('');
      const text = cleanCaptionText(joined);
      if (!text) continue;
      const startMs = Math.max(0, Math.floor(Number(event.tStartMs) || 0));
      const durationMs = Math.max(0, Math.floor(Number(event.dDurationMs) || 0));
      segments.push({
        startMs,
        startSeconds: Math.floor(startMs / 1000),
        durationMs,
        text
      });
    }
    return segments;
  }

  function parseXmlTranscript(xmlText) {
    if (typeof xmlText !== 'string' || !xmlText.trim()) return [];
    const segments = [];

    // Format A: <text start="1.23" dur="4.56">...</text>
    const textTagRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let match;
    while ((match = textTagRe.exec(xmlText)) !== null) {
      const attrs = match[1];
      const text = cleanCaptionText(match[2].replace(/<[^>]+>/g, ''));
      if (!text) continue;
      const startMatch = attrs.match(/\bstart="([^"]+)"/i);
      const durMatch = attrs.match(/\bdur="([^"]+)"/i);
      const startSec = parseFloat(startMatch ? startMatch[1] : '0');
      const durSec = parseFloat(durMatch ? durMatch[1] : '0');
      const startMs = Math.max(0, Math.floor((Number.isFinite(startSec) ? startSec : 0) * 1000));
      const durationMs = Math.max(0, Math.floor((Number.isFinite(durSec) ? durSec : 0) * 1000));
      segments.push({
        startMs,
        startSeconds: Math.floor(startMs / 1000),
        durationMs,
        text
      });
    }
    if (segments.length > 0) return segments;

    // Format B: <p t="1230" d="4560">...</p> (srv3 format)
    const pTagRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    while ((match = pTagRe.exec(xmlText)) !== null) {
      const attrs = match[1];
      const rawBody = match[2].replace(/<[^>]+>/g, ' ');
      const text = cleanCaptionText(rawBody);
      if (!text) continue;
      const tMatch = attrs.match(/\bt="([^"]+)"/i);
      const dMatch = attrs.match(/\bd="([^"]+)"/i);
      const startMs = Math.max(0, Math.floor(parseFloat(tMatch ? tMatch[1] : '0') || 0));
      const durationMs = Math.max(0, Math.floor(parseFloat(dMatch ? dMatch[1] : '0') || 0));
      segments.push({
        startMs,
        startSeconds: Math.floor(startMs / 1000),
        durationMs,
        text
      });
    }
    return segments;
  }

  function parseTimestampTextToSeconds(label) {
    const cleaned = String(label || '').replace(/\u00a0/g, ' ').trim();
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

  function parseVttTimestampToMs(raw) {
    const match = String(raw || '').trim().match(/^(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})$/);
    if (!match) return null;
    const hours = match[1] ? Number(match[1]) : 0;
    const mins = Number(match[2]);
    const secs = Number(match[3]);
    const ms = Number(match[4]);
    return ((hours * 3600 + mins * 60 + secs) * 1000) + ms;
  }

  function parseVttTranscript(vttText) {
    if (typeof vttText !== 'string' || !vttText.trim()) return [];
    const normalized = vttText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = normalized.split(/\n{2,}/);
    const segments = [];

    for (const block of blocks) {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) continue;
      if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(lines[0])) continue;

      let timeLineIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeLineIdx === -1) continue;

      const timeMatch = lines[timeLineIdx].match(/^(\S+)\s*-->\s*(\S+)/);
      if (!timeMatch) continue;
      const startMs = parseVttTimestampToMs(timeMatch[1]);
      if (startMs === null) continue;
      const endMs = parseVttTimestampToMs(timeMatch[2]);
      const durationMs = endMs !== null && endMs >= startMs ? endMs - startMs : 0;

      const textLines = lines.slice(timeLineIdx + 1)
        .map((line) => line.replace(/<\d{2}:\d{2}(?::\d{2})?[.,]\d{3}>/g, '').replace(/<[^>]+>/g, ''))
        .join(' ');
      const text = cleanCaptionText(textLines);
      if (!text) continue;

      segments.push({
        startMs,
        startSeconds: Math.floor(startMs / 1000),
        durationMs,
        text
      });
    }
    return segments;
  }

  function extractRunsOrSimpleText(obj) {
    if (!obj) return '';
    if (typeof obj === 'string') return obj;
    if (typeof obj.simpleText === 'string') return obj.simpleText;
    if (typeof obj.content === 'string') return obj.content;
    if (Array.isArray(obj.runs)) {
      return obj.runs.map((r) => r?.text || '').join('');
    }
    return '';
  }

  function findTranscriptParamsInData(root) {
    if (!root || typeof root !== 'object') return null;

    // 1. Check engagementPanels directly (most reliable and fast).
    const panels = Array.isArray(root.engagementPanels) ? root.engagementPanels : [];
    for (const panel of panels) {
      const renderer = panel?.engagementPanelSectionListRenderer;
      const targetId = String(renderer?.targetId || renderer?.panelIdentifier || '').toLowerCase();
      if (!targetId.includes('transcript')) continue;
      const found = deepFindKey(renderer, 'getTranscriptEndpoint', 12);
      if (typeof found?.params === 'string' && found.params.length > 0) {
        return found.params;
      }
    }

    // 2. Fallback: bounded recursive search for getTranscriptEndpoint.
    const fallback = deepFindKey(root, 'getTranscriptEndpoint', 14);
    if (typeof fallback?.params === 'string' && fallback.params.length > 0) {
      return fallback.params;
    }
    return null;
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

  function parseGetTranscriptResponse(data) {
    if (!data || typeof data !== 'object') return { segments: [], languageLabel: '', isAutoGenerated: false };
    const segments = [];
    let languageLabel = '';
    const seen = new Set();

    function pushSeg(startMsRaw, timeTextRaw, textRaw) {
      const text = cleanCaptionText(textRaw);
      if (!text) return;
      let startMs = null;
      if (startMsRaw !== undefined && startMsRaw !== null && Number.isFinite(Number(startMsRaw))) {
        startMs = Math.max(0, Math.floor(Number(startMsRaw)));
      } else {
        const parsedSec = parseTimestampTextToSeconds(timeTextRaw);
        if (parsedSec !== null) startMs = parsedSec * 1000;
      }
      if (startMs === null) return;
      segments.push({
        startMs,
        startSeconds: Math.floor(startMs / 1000),
        text
      });
    }

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth <= 0 || seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth - 1);
        return;
      }

      if (node.transcriptSegmentRenderer) {
        const r = node.transcriptSegmentRenderer;
        pushSeg(r.startMs, extractRunsOrSimpleText(r.startTimeText), extractRunsOrSimpleText(r.snippet));
        return;
      }

      if (node.transcriptCueRenderer) {
        const r = node.transcriptCueRenderer;
        pushSeg(r.startOffsetMs, null, extractRunsOrSimpleText(r.cue));
        return;
      }

      if (node.transcriptSegmentViewModel) {
        const vm = node.transcriptSegmentViewModel;
        const timeText = extractRunsOrSimpleText(vm.timestampText) || extractRunsOrSimpleText(vm.startTimeText) || vm.timestampLabel;
        const text = extractRunsOrSimpleText(vm.text) || extractRunsOrSimpleText(vm.snippet) || extractRunsOrSimpleText(vm.cue);
        pushSeg(vm.startMs ?? vm.startOffsetMs, timeText, text);
        return;
      }

      if (!languageLabel && node.sortFilterSubMenuRenderer?.subMenuItems) {
        const selected = node.sortFilterSubMenuRenderer.subMenuItems.find((i) => i && i.selected);
        if (selected?.title) languageLabel = cleanCaptionText(selected.title);
      }

      for (const key of Object.keys(node)) {
        walk(node[key], depth - 1);
      }
    }

    walk(data, 20);

    const isAutoGenerated = /auto[\s-]?generated/i.test(languageLabel);
    return { segments, languageLabel, isAutoGenerated };
  }

  function removeRollingOverlap(prevText, nextText) {
    const prev = cleanCaptionText(prevText);
    const next = cleanCaptionText(nextText);
    if (!prev) return next;
    if (!next) return '';
    if (next === prev) return '';
    if (prev.endsWith(next)) return '';

    const prevWords = prev.split(' ');
    const nextWords = next.split(' ');
    const maxOverlap = Math.min(prevWords.length, nextWords.length, 16);

    for (let len = maxOverlap; len >= 2; len -= 1) {
      const prevTail = prevWords.slice(-len).join(' ').toLowerCase();
      const nextHead = nextWords.slice(0, len).join(' ').toLowerCase();
      if (prevTail === nextHead) {
        return nextWords.slice(len).join(' ').trim();
      }
    }
    return next;
  }

  function coalesceSegments(rawSegments, { maxGroupSeconds = 18, maxGroupChars = 280 } = {}) {
    if (!Array.isArray(rawSegments) || rawSegments.length === 0) return [];

    // First normalize and sort chronologically (preserving relative order for equal timestamps).
    const normalized = [];
    for (let i = 0; i < rawSegments.length; i += 1) {
      const seg = rawSegments[i];
      const text = cleanCaptionText(seg?.text);
      if (!text) continue;
      const startMs = Math.max(0, Math.floor(Number(seg.startMs ?? (seg.startSeconds || 0) * 1000) || 0));
      normalized.push({ startMs, startSeconds: Math.floor(startMs / 1000), text, order: i });
    }
    normalized.sort((a, b) => (a.startMs - b.startMs) || (a.order - b.order));

    // Remove empty lines and deduplicate exact rolling overlaps.
    const deduped = [];
    for (const seg of normalized) {
      if (deduped.length > 0) {
        const last = deduped[deduped.length - 1];
        if (last.startMs === seg.startMs && last.text.toLowerCase() === seg.text.toLowerCase()) continue;
        const trimmed = removeRollingOverlap(last.text, seg.text);
        if (!trimmed) continue;
        deduped.push({ startMs: seg.startMs, startSeconds: seg.startSeconds, text: trimmed });
      } else {
        deduped.push({ startMs: seg.startMs, startSeconds: seg.startSeconds, text: seg.text });
      }
    }

    // Group short consecutive segments into clean timestamped chunks.
    const grouped = [];
    let current = null;

    for (const seg of deduped) {
      if (!current) {
        current = {
          startMs: seg.startMs,
          startSeconds: seg.startSeconds,
          text: seg.text
        };
        continue;
      }

      const elapsedSec = seg.startSeconds - current.startSeconds;
      const combined = `${current.text} ${seg.text}`;
      const endsSentence = /[.!?]$/.test(current.text);

      if (
        combined.length > maxGroupChars ||
        elapsedSec >= maxGroupSeconds ||
        (endsSentence && elapsedSec >= 8)
      ) {
        grouped.push(current);
        current = {
          startMs: seg.startMs,
          startSeconds: seg.startSeconds,
          text: seg.text
        };
      } else {
        current.text = combined;
      }
    }

    if (current) grouped.push(current);
    return grouped;
  }

  function extractJsonObjectAfterMarker(html, marker) {
    if (typeof html !== 'string' || !marker) return null;
    const markerIdx = html.indexOf(marker);
    if (markerIdx === -1) return null;

    const startIdx = html.indexOf('{', markerIdx + marker.length);
    if (startIdx === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = startIdx; i < html.length; i += 1) {
      const ch = html[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const jsonStr = html.slice(startIdx, i + 1);
          try {
            return JSON.parse(jsonStr);
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  function selectBestCaptionTrack(tracks, preferredLang = 'auto') {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;
    const usable = tracks.filter((t) => t && typeof t.baseUrl === 'string' && t.baseUrl.length > 0);
    if (usable.length === 0) return null;

    const normPref = String(preferredLang || 'auto').toLowerCase().trim();
    const targetLangs = normPref && normPref !== 'auto' ? [normPref, 'en'] : ['en'];

    const matchesLang = (track, target) => {
      const code = String(track.languageCode || '').toLowerCase();
      return code === target || code.startsWith(`${target}-`);
    };

    for (const lang of targetLangs) {
      const manual = usable.find((t) => matchesLang(t, lang) && t.kind !== 'asr');
      if (manual) return manual;
      const auto = usable.find((t) => matchesLang(t, lang));
      if (auto) return auto;
    }

    const anyManual = usable.find((t) => t.kind !== 'asr');
    return anyManual || usable[0];
  }

  function formatTimestamp(totalSeconds) {
    const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const hours = Math.floor(safe / 3600);
    const minutes = Math.floor((safe % 3600) / 60);
    const seconds = safe % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
  }

  function formatNotesAsTxt(result, meta = {}) {
    const lines = [];
    const divider = '='.repeat(60);
    const subDivider = '-'.repeat(40);

    lines.push(divider);
    lines.push(String(result.title || 'YouTube Video Notes').toUpperCase());
    lines.push(divider);
    if (result.channelName || meta.channelName) {
      lines.push(`Channel: ${result.channelName || meta.channelName}`);
    }
    if (result.videoId) {
      lines.push(`Video URL: https://www.youtube.com/watch?v=${result.videoId}`);
    }
    if (result.length) {
      lines.push(`Summary Length: ${result.length.charAt(0).toUpperCase()}${result.length.slice(1)}`);
    }
    lines.push(`Generated: ${new Date().toLocaleString()}`);
    lines.push('');

    lines.push('SUMMARY');
    lines.push(subDivider);
    lines.push(result.summary || '');
    lines.push('');

    if (Array.isArray(result.keyPoints) && result.keyPoints.length > 0) {
      lines.push('KEY POINTS');
      lines.push(subDivider);
      for (const point of result.keyPoints) {
        lines.push(`- ${point}`);
      }
      lines.push('');
    }

    if (Array.isArray(result.keyTopics) && result.keyTopics.length > 0) {
      lines.push('KEY TOPICS');
      lines.push(subDivider);
      for (const item of result.keyTopics) {
        lines.push(`* ${item.topic}${item.description ? `: ${item.description}` : ''}`);
      }
      lines.push('');
    }

    if (Array.isArray(result.timestamps) && result.timestamps.length > 0) {
      lines.push('IMPORTANT TIMESTAMPS');
      lines.push(subDivider);
      for (const ts of result.timestamps) {
        lines.push(`[${ts.time || formatTimestamp(ts.seconds)}] ${ts.topic}${ts.detail ? ` - ${ts.detail}` : ''}`);
      }
      lines.push('');
    }

    const notes = result.studyNotes;
    if (notes) {
      lines.push('STUDY NOTES');
      lines.push(subDivider);
      if (notes.overview) {
        lines.push(notes.overview);
        lines.push('');
      }
      if (Array.isArray(notes.sections)) {
        for (const sec of notes.sections) {
          lines.push(`## ${sec.heading}`);
          for (const bullet of sec.bullets || []) {
            lines.push(`  - ${bullet}`);
          }
          lines.push('');
        }
      }
      if (Array.isArray(notes.keyTerms) && notes.keyTerms.length > 0) {
        lines.push('Key Terms:');
        for (const kt of notes.keyTerms) {
          lines.push(`  * ${kt.term}: ${kt.definition}`);
        }
        lines.push('');
      }
      if (Array.isArray(notes.takeaways) && notes.takeaways.length > 0) {
        lines.push('Final Takeaways:');
        for (const tk of notes.takeaways) {
          lines.push(`  - ${tk}`);
        }
        lines.push('');
      }
    }

    return lines.join('\n').trim() + '\n';
  }

  return {
    parseVideoIdFromUrl,
    decodeHtmlEntities,
    cleanCaptionText,
    parseTimestampTextToSeconds,
    parseJson3Transcript,
    parseXmlTranscript,
    parseVttTranscript,
    findTranscriptParamsInData,
    parseGetTranscriptResponse,
    removeRollingOverlap,
    coalesceSegments,
    extractJsonObjectAfterMarker,
    selectBestCaptionTrack,
    formatTimestamp,
    formatNotesAsTxt
  };
});
