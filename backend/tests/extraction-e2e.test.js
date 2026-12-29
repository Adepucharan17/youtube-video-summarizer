import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const CONTENT_JS = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');
const BACKGROUND_JS = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const TRANSCRIPT_UTILS_JS = fs.readFileSync(path.join(ROOT, 'lib', 'transcript-utils.js'), 'utf8');

/** Minimal DOM mock supporting querySelector/querySelectorAll, shadowRoot, and scrolling. */
function makeElement({
  tagName = 'DIV',
  attrs = {},
  classes = [],
  textContent = '',
  children = [],
  visible = true,
  scrollProps = null,
  onClick = null,
  shadowRoot = null
} = {}) {
  const el = {
    tagName: tagName.toUpperCase(),
    classList: { contains: (c) => classes.includes(c) },
    attrs: { ...attrs },
    children: [],
    parentElement: null,
    hidden: false,
    offsetParent: visible ? {} : null,
    shadowRoot,
    _text: textContent,
    _scrollTop: scrollProps?.scrollTop ?? 0,
    scrollHeight: scrollProps?.scrollHeight ?? 0,
    clientHeight: scrollProps?.clientHeight ?? 0,
    style: scrollProps?.overflowY ? { overflowY: scrollProps.overflowY } : {},
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) {
      this._scrollTop = v;
      if (typeof scrollProps?.onScroll === 'function') scrollProps.onScroll(v, this);
    },
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join(' ');
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    getBoundingClientRect() {
      return visible ? { width: 100, height: 40 } : { width: 0, height: 0 };
    },
    contains(other) {
      if (other === this) return true;
      return this.children.some((c) => c.contains(other));
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    click() {
      if (typeof onClick === 'function') onClick(this);
    },
    querySelectorAll(selector) {
      return queryTree(this, selector);
    },
    querySelector(selector) {
      return queryTree(this, selector)[0] || null;
    }
  };
  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

function matchesSingleToken(el, token) {
  let t = token.trim();
  if (!t) return false;

  // Attribute selectors: [attr="val"], [attr*="val" i], [attr]
  const attrRegex = /\[([^\]=*~|^$]+)(?:([*^]?=)"([^"]*)"(?:\s*([iI]))?)?\]/g;
  const attrs = [];
  t = t.replace(attrRegex, (_, name, op, val, flag) => {
    attrs.push({ name: name.trim(), op, val, ci: Boolean(flag) });
    return '';
  });

  // Class selectors: .foo
  const classNames = [];
  t = t.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
    classNames.push(cls);
    return '';
  });

  // ID selectors: #foo
  const ids = [];
  t = t.replace(/#([A-Za-z0-9_-]+)/g, (_, id) => {
    ids.push(id);
    return '';
  });

  // Remaining tag name
  const tag = t.trim().toUpperCase();
  if (tag && tag !== '*' && el.tagName !== tag) return false;
  for (const id of ids) {
    if (el.getAttribute('id') !== id) return false;
  }
  for (const cls of classNames) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const a of attrs) {
    const actual = el.getAttribute(a.name);
    if (actual === null) return false;
    if (!a.op) continue;
    const lhs = a.ci ? actual.toLowerCase() : actual;
    const rhs = a.ci ? a.val.toLowerCase() : a.val;
    if (a.op === '=' && lhs !== rhs) return false;
    if (a.op === '*=' && !lhs.includes(rhs)) return false;
    if (a.op === '^=' && !lhs.startsWith(rhs)) return false;
  }
  return true;
}

function matchesDescendantChain(el, selector) {
  const parts = selector.trim().match(/(?:[^\s\[]+|\[[^\]]*\])+/g) || [];
  if (parts.length === 0) return false;
  if (!matchesSingleToken(el, parts[parts.length - 1])) return false;
  if (parts.length === 1) return true;

  let idx = parts.length - 2;
  let cur = el.parentElement;
  while (cur && idx >= 0) {
    if (matchesSingleToken(cur, parts[idx])) {
      idx -= 1;
    }
    cur = cur.parentElement;
  }
  return idx < 0;
}

function matchesSimpleSelector(el, selectorGroup) {
  return selectorGroup.split(',').some((sel) => matchesDescendantChain(el, sel));
}

function queryTree(root, selectorGroup) {
  const out = [];
  const selectors = selectorGroup.split(',').map((s) => s.trim()).filter(Boolean);
  const visit = (node) => {
    for (const child of node.children || []) {
      if (selectors.some((sel) => matchesDescendantChain(child, sel))) {
        out.push(child);
      }
      visit(child);
    }
  };
  visit(root);
  return out;
}

function loadContentScriptWithMockDom(docRoot, { lang = 'en', href = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } = {}) {
  let listener = null;
  const document = {
    documentElement: { lang },
    body: docRoot,
    title: 'Test Video - YouTube',
    querySelectorAll: (s) => queryTree(docRoot, s),
    querySelector: (s) => queryTree(docRoot, s)[0] || null
  };
  const windowObj = {
    location: { href },
    getComputedStyle: (el) => ({ overflowY: el.style?.overflowY || 'visible' })
  };
  const sandbox = {
    URL,
    Date,
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    Promise,
    RegExp,
    setTimeout,
    clearTimeout,
    document,
    window: windowObj,
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => { listener = fn; } }
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(CONTENT_JS, sandbox);

  return {
    send(msg) {
      return new Promise((resolve) => {
        const isAsync = listener(msg, {}, resolve);
        if (!isAsync) {
          // synchronous response already called resolve
        }
      });
    }
  };
}

function makeModernSegment(time, text) {
  return makeElement({
    tagName: 'transcript-segment-view-model',
    children: [
      makeElement({ tagName: 'div', classes: ['ytwTranscriptSegmentViewModelTimestamp'], textContent: time }),
      makeElement({ tagName: 'span', attrs: { role: 'text' }, classes: ['yt-core-attributed-string'], textContent: text })
    ]
  });
}

function makeLegacySegment(time, text) {
  return makeElement({
    tagName: 'ytd-transcript-segment-renderer',
    children: [
      makeElement({ tagName: 'div', classes: ['segment-timestamp'], textContent: time }),
      makeElement({ tagName: 'yt-formatted-string', classes: ['segment-text'], textContent: text })
    ]
  });
}

function loadBackgroundHarness({ mockScriptingResult, mockTabMessageHandler }) {
  let listener = null;
  const sandbox = {
    URL,
    Date,
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    Object,
    JSON,
    Promise,
    RegExp,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch,
    navigator: { onLine: true },
    importScripts: () => {
      vm.runInContext(TRANSCRIPT_UTILS_JS, sandbox);
    },
    chrome: {
      storage: {
        sync: { get: async (d) => ({ ...d }) },
        local: { get: async (d) => (typeof d === 'object' ? { ...d } : {}), set: async () => {}, remove: async () => {} }
      },
      tabs: {
        query: async () => [],
        sendMessage: async (tabId, msg) => mockTabMessageHandler(tabId, msg)
      },
      scripting: {
        executeScript: async (opts) => mockScriptingResult(opts)
      },
      runtime: {
        onMessage: { addListener: (fn) => { listener = fn; } }
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(BACKGROUND_JS, sandbox);

  return {
    sandbox,
    send(msg) {
      return new Promise((resolve) => {
        listener(msg, {}, resolve);
      });
    }
  };
}

test('content.js reads modern <transcript-segment-view-model> panel with scrolling & restores scrollTop', async () => {
  const allRows = [
    ['0:00', 'Welcome to this deep dive on Chrome extensions.'],
    ['0:15', 'First we explain how transcript panels render.'],
    ['0:30', 'YouTube migrated to transcript-segment-view-model elements.'],
    ['0:45', 'Scrolling loads the next batch of segments dynamically.'],
    ['1:02', 'And finally we send everything to the AI summarizer backend.']
  ];

  const scrollBox = makeElement({
    tagName: 'div',
    attrs: { id: 'segments-container' },
    scrollProps: {
      scrollTop: 300, // simulate user scrolled partway down
      clientHeight: 200,
      scrollHeight: 600,
      overflowY: 'auto',
      onScroll(top, self) {
        // Simulate virtualized DOM showing only a sliding window of rows!
        let slice;
        if (top < 150) slice = allRows.slice(0, 3);
        else if (top < 350) slice = allRows.slice(1, 4);
        else slice = allRows.slice(2, 5);
        self.children = slice.map(([t, txt]) => {
          const node = makeModernSegment(t, txt);
          node.parentElement = self;
          return node;
        });
      }
    },
    children: allRows.slice(1, 4).map(([t, txt]) => makeModernSegment(t, txt))
  });

  const panel = makeElement({
    tagName: 'ytd-engagement-panel-section-list-renderer',
    attrs: {
      'target-id': 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
    },
    children: [
      makeElement({
        tagName: 'ytd-transcript-footer-renderer',
        children: [makeElement({ tagName: 'div', attrs: { id: 'label' }, textContent: 'English (auto-generated)' })]
      }),
      scrollBox
    ]
  });

  const root = makeElement({ tagName: 'body', children: [panel] });
  const content = loadContentScriptWithMockDom(root);
  const res = await content.send({ type: 'EXTRACT_TRANSCRIPT_DOM' });

  assert.equal(res.ok, true);
  assert.equal(res.segments.length, 5);
  assert.equal(res.segments[0].startSeconds, 0);
  assert.equal(res.segments[0].text, allRows[0][1]);
  assert.equal(res.segments[4].startSeconds, 62);
  assert.equal(res.segments[4].text, allRows[4][1]);
  assert.equal(res.isAutoGenerated, true);
  assert.equal(res.language, 'en');
  assert.equal(scrollBox.scrollTop, 300); // original scroll position restored
});

test('content.js ignores Close transcript button, expands description, opens panel, extracts legacy segments, and restores UI', async () => {
  let descExpanded = false;
  let panelOpened = false;
  let panelClosed = false;

  const panel = makeElement({
    tagName: 'ytd-engagement-panel-section-list-renderer',
    attrs: {
      'target-id': 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN'
    },
    visible: false,
    children: [
      makeElement({
        tagName: 'ytd-engagement-panel-title-header-renderer',
        children: [
          makeElement({
            tagName: 'button',
            attrs: { 'aria-label': 'Close transcript' },
            onClick: () => { panelClosed = true; }
          })
        ]
      })
    ]
  });

  const showBtn = makeElement({
    tagName: 'button',
    attrs: { 'aria-label': 'Show transcript' },
    textContent: 'Show transcript',
    visible: false,
    onClick: () => {
      panelOpened = true;
      panel.attrs.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
      const segs = [
        makeLegacySegment('0:05', 'Legacy renderer segment one.'),
        makeLegacySegment('0:22', 'Legacy renderer segment two.')
      ];
      for (const s of segs) {
        s.parentElement = panel;
        panel.children.push(s);
      }
    }
  });

  const descSection = makeElement({
    tagName: 'ytd-video-description-transcript-section-renderer',
    children: []
  });

  const expandBtn = makeElement({
    tagName: 'tp-yt-paper-button',
    attrs: { id: 'expand' },
    textContent: '...more',
    visible: true,
    onClick: () => {
      descExpanded = true;
      showBtn.parentElement = descSection;
      descSection.children.push(showBtn);
    }
  });

  const collapseBtn = makeElement({
    tagName: 'tp-yt-paper-button',
    attrs: { id: 'collapse' },
    textContent: 'Show less',
    visible: true,
    onClick: () => { descExpanded = false; }
  });

  const root = makeElement({ tagName: 'body', children: [expandBtn, collapseBtn, descSection, panel] });
  const content = loadContentScriptWithMockDom(root);
  const res = await content.send({ type: 'EXTRACT_TRANSCRIPT_DOM' });

  assert.equal(res.ok, true);
  assert.equal(panelOpened, true);
  assert.equal(panelClosed, true);
  assert.equal(descExpanded, false); // restored collapsed state
  assert.equal(res.segments.length, 2);
  assert.equal(res.segments[0].startSeconds, 5);
  assert.equal(res.segments[1].startSeconds, 22);
});

test('extractTranscriptMainWorld avoids Trusted Types innerHTML/DOMParser and uses ANDROID/get_transcript fallbacks', async () => {
  const harness = loadBackgroundHarness({
    mockScriptingResult: async () => [],
    mockTabMessageHandler: async () => ({ ok: false, reason: 'NO_TRANSCRIPT_BUTTON' })
  });
  const fn = harness.sandbox.extractTranscriptMainWorld;

  // Build Trusted-Types-strict environment where innerHTML & DOMParser throw TypeError!
  const mockDoc = {
    documentElement: { lang: 'en' },
    createElement: () => {
      const fake = {};
      Object.defineProperty(fake, 'innerHTML', {
        set() { throw new TypeError("This document requires 'TrustedHTML' assignment."); }
      });
      return fake;
    },
    getElementById: () => ({
      getPlayerResponse: () => ({
        playabilityStatus: { status: 'OK' },
        videoDetails: { videoId: 'vid12345678', title: 'Trusted Types Test', author: 'Tester', lengthSeconds: '120' },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [{ languageCode: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?v=vid12345678&exp=xpe' }]
          }
        }
      })
    })
  };

  // Case 1: WEB returns JSON3 -> must succeed WITHOUT hitting Trusted Types error!
  let fetchMode = 'json3';
  const mainCtx = {
    URL,
    Math,
    Number,
    String,
    Array,
    Set,
    Object,
    JSON,
    RegExp,
    document: mockDoc,
    DOMParser: class { parseFromString() { throw new TypeError('DOMParser blocked by Trusted Types'); } },
    performance: { getEntriesByType: () => [] },
    window: {
      location: { origin: 'https://www.youtube.com', search: '?v=vid12345678', pathname: '/watch' },
      ytcfg: { get: (k) => (k === 'INNERTUBE_API_KEY' ? 'test-key' : 'WEB') },
      ytInitialData: {
        currentVideoEndpoint: { watchEndpoint: { videoId: 'vid12345678' } },
        engagementPanels: [{
          engagementPanelSectionListRenderer: {
            targetId: 'engagement-panel-searchable-transcript',
            content: { continuationItemRenderer: { continuationEndpoint: { getTranscriptEndpoint: { params: 'ABC_PARAMS' } } } }
          }
        }]
      }
    },
    fetch: async (url, init) => {
      const u = String(url);
      if (fetchMode === 'json3' && u.includes('api/timedtext')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            events: [
              { tStartMs: 1000, segs: [{ utf8: 'Hello &amp; welcome to the test.' }] },
              { tStartMs: 5000, segs: [{ utf8: 'Captions parsed safely.' }] }
            ]
          })
        };
      }
      if (fetchMode === 'android-fallback') {
        if (u.includes('exp=xpe')) {
          // Simulate YouTube PO-token empty 200 OK response!
          return { ok: true, text: async () => '' };
        }
        if (u.includes('/youtubei/v1/player') && init?.body?.includes('ANDROID')) {
          return {
            ok: true,
            json: async () => ({
              captions: {
                playerCaptionsTracklistRenderer: {
                  captionTracks: [{ languageCode: 'en', baseUrl: 'https://www.youtube.com/api/timedtext?v=vid12345678&android=1' }]
                }
              }
            })
          };
        }
        if (u.includes('android=1')) {
          return {
            ok: true,
            text: async () => '<timedtext><body><p t="2000" d="1000"><s>Android</s> <s>client worked!</s></p></body></timedtext>'
          };
        }
      }
      if (fetchMode === 'get-transcript-fallback') {
        if (u.includes('api/timedtext')) return { ok: true, text: async () => '' };
        if (u.includes('/youtubei/v1/player')) return { ok: true, json: async () => ({}) };
        if (u.includes('/youtubei/v1/get_transcript')) {
          return {
            ok: true,
            json: async () => ({
              actions: [{
                updateEngagementPanelAction: {
                  content: {
                    transcriptRenderer: {
                      content: {
                        transcriptSearchPanelRenderer: {
                          body: {
                            transcriptSegmentListRenderer: {
                              initialSegments: [
                                { transcriptSegmentRenderer: { startMs: '3000', snippet: { runs: [{ text: 'Get transcript fallback works!' }] } } }
                              ]
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }]
            })
          };
        }
      }
      return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
    }
  };
  vm.createContext(mainCtx);
  const runMain = vm.runInContext(`(${fn.toString()})`, mainCtx);

  // 1) JSON3 under strict Trusted Types
  const r1 = await runMain('vid12345678', 'auto');
  assert.equal(r1.ok, true);
  assert.equal(r1.segments[0].text, 'Hello & welcome to the test.');
  assert.equal(r1.isAutoGenerated, true);

  // 2) WEB empty (exp=xpe PO-token) -> ANDROID client srv3 XML fallback
  fetchMode = 'android-fallback';
  const r2 = await runMain('vid12345678', 'auto');
  assert.equal(r2.ok, true);
  assert.equal(r2.source, 'innertube-android-srv3');
  assert.equal(r2.segments[0].text, 'Android client worked!');

  // 3) Both WEB & ANDROID empty -> /youtubei/v1/get_transcript fallback
  fetchMode = 'get-transcript-fallback';
  const r3 = await runMain('vid12345678', 'auto');
  assert.equal(r3.ok, true);
  assert.equal(r3.source, 'innertube-get-transcript');
  assert.equal(r3.segments[0].text, 'Get transcript fallback works!');
});

test('End-to-end: DOM fallback passes complete transcript to backend and generates summary, points, topics, and timestamps', async () => {
  let receivedTranscript = null;
  const app = createApp({
    apiKey: 'mock-key',
    rateLimitMax: 20,
    generateJson: async ({ input }) => {
      receivedTranscript = input;
      return {
        summary: 'The video demonstrates reliable YouTube transcript extraction using DOM and API fallbacks.',
        keyPoints: ['Reads modern transcript-segment-view-model nodes.', 'Scrolls virtualized panels to collect all cues.'],
        keyTopics: [{ topic: 'Transcript Extraction', description: 'Reliable multi-tier caption reading.' }],
        timestamps: [{ seconds: 0, topic: 'Intro', detail: 'Overview of extraction.' }, { seconds: 42, topic: 'Scrolling', detail: 'Collecting all segments.' }],
        studyNotes: {
          overview: 'Summary notes.',
          sections: [{ heading: 'Methods', bullets: ['API tiers + DOM fallback.'] }],
          keyTerms: [{ term: 'PO Token', definition: 'Anti-bot token required by timedtext.' }],
          takeaways: ['Always verify real transcript extraction.']
        }
      };
    }
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const harness = loadBackgroundHarness({
      mockScriptingResult: async () => ([{
        result: {
          ok: false,
          code: 'TRANSCRIPT_FETCH_EMPTY',
          message: 'Caption tracks were listed, but their text could not be fetched directly.',
          attempts: ['movie-player-timedtext:empty']
        }
      }]),
      mockTabMessageHandler: async (_, msg) => {
        if (msg.type === 'PING') return { ok: true };
        if (msg.type === 'EXTRACT_TRANSCRIPT_DOM') {
          return {
            ok: true,
            source: 'dom-panel-scroll:transcript-segment-view-model',
            language: 'en',
            languageName: 'English (auto-generated)',
            isAutoGenerated: true,
            segments: [
              { startMs: 0, startSeconds: 0, text: 'Welcome everyone to our engineering walkthrough.' },
              { startMs: 42000, startSeconds: 42, text: 'Here we scroll through every single transcript segment.' }
            ]
          };
        }
        return { ok: false };
      }
    });

    harness.sandbox.chrome.storage.sync.get = async (d) => ({ ...d, backendUrl: baseUrl });

    // Step 1: Extract transcript (falls back to DOM panel!)
    const txRes = await harness.send({
      type: 'EXTRACT_TRANSCRIPT',
      tabId: 1,
      videoId: 'vid12345678'
    });
    assert.equal(txRes.ok, true);
    assert.equal(txRes.transcript.source, 'dom-panel-scroll:transcript-segment-view-model');
    assert.equal(txRes.transcript.isAutoGenerated, true);
    assert.equal(txRes.transcript.segments.length, 2);

    // Step 2: Send complete transcript to backend for AI summary
    const sumRes = await harness.send({
      type: 'SUMMARIZE_TRANSCRIPT',
      video: { videoId: 'vid12345678', title: 'Extraction Walkthrough', durationSeconds: 120 },
      transcript: txRes.transcript,
      length: 'medium',
      force: true
    });
    assert.equal(sumRes.ok, true);
    assert.ok(receivedTranscript.includes('Welcome everyone to our engineering walkthrough.'));
    assert.ok(receivedTranscript.includes('Here we scroll through every single transcript segment.'));
    assert.ok(receivedTranscript.includes('[00:42 | 42s]'));
    assert.ok(sumRes.data.summary.length > 0);
    assert.equal(sumRes.data.keyPoints.length, 2);
    assert.equal(sumRes.data.keyTopics.length, 1);
    assert.equal(sumRes.data.timestamps[1].time, '00:42');
  } finally {
    server.close();
  }
});
