import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import {
  MAX_TRANSCRIPT_CHARS,
  SummarizerError,
  buildFormattedTranscript,
  chunkTranscriptByLines,
  formatTimestamp,
  normalizeSummaryResult,
  safeJsonParse,
  summarizeVideoTranscript
} from '../lib/summarizer.js';
import { createApp } from '../server.js';

function makeMockResult(overrides = {}) {
  return {
    summary: 'This video explains how modern web extensions stay secure using Manifest V3 and a backend proxy.',
    keyPoints: [
      'Never expose secret AI API keys in frontend extension code.',
      'Use Manifest V3 service workers for background orchestration.',
      'Cache generated summaries locally to save latency and API quota.'
    ],
    keyTopics: [
      { topic: 'Extension Security', description: 'Keeping API credentials off the client.' },
      { topic: 'Performance', description: 'Caching and efficient transcript parsing.' }
    ],
    timestamps: [
      { seconds: 12, topic: 'Introduction', detail: 'Overview of the architecture.' },
      { seconds: 95, topic: 'Backend Proxy', detail: 'Why keys stay on the server.' }
    ],
    studyNotes: {
      overview: 'Core principles for building secure AI Chrome extensions.',
      sections: [
        { heading: 'Architecture', bullets: ['Separate popup UI from AI API calls.'] }
      ],
      keyTerms: [
        { term: 'Manifest V3', definition: 'Current Chrome extension platform standard.' }
      ],
      takeaways: ['Always validate transcripts before summarizing.']
    },
    ...overrides
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('formatTimestamp formats seconds, minutes, and hours', () => {
  assert.equal(formatTimestamp(0), '00:00');
  assert.equal(formatTimestamp(65), '01:05');
  assert.equal(formatTimestamp(3661), '1:01:01');
  assert.equal(formatTimestamp(-10), '00:00');
});

test('buildFormattedTranscript prefers timestamped segments', () => {
  const formatted = buildFormattedTranscript({
    transcriptSegments: [
      { startSeconds: 5, text: 'Hello everyone' },
      { startSeconds: 70, text: 'Welcome to the guide' }
    ],
    transcriptText: 'Fallback text'
  });
  assert.equal(formatted, '[00:05 | 5s] Hello everyone\n[01:10 | 70s] Welcome to the guide');
});

test('chunkTranscriptByLines splits cleanly at line boundaries', () => {
  const text = Array.from({ length: 10 }, (_, i) => `[00:0${i}] Line number ${i} content here`).join('\n');
  const chunks = chunkTranscriptByLines(text, 85);
  assert.ok(chunks.length >= 4);
  assert.equal(chunks.join('\n'), text);
});

test('safeJsonParse handles raw JSON, fenced JSON, and rejects invalid output', () => {
  assert.deepEqual(safeJsonParse('{"ok":true}'), { ok: true });
  assert.deepEqual(safeJsonParse('```json\n{"ok":true}\n```'), { ok: true });
  assert.throws(() => safeJsonParse('not json at all'), SummarizerError);
  assert.throws(() => safeJsonParse(''), SummarizerError);
});

test('normalizeSummaryResult clamps, deduplicates, and sorts timestamps', () => {
  const normalized = normalizeSummaryResult(
    makeMockResult({
      timestamps: [
        { seconds: 200, topic: 'Past End', detail: 'Should clamp' },
        { seconds: 30, topic: 'First', detail: 'At 30s' },
        { seconds: 30, topic: 'Duplicate', detail: 'Should drop' }
      ]
    }),
    {
      videoId: 'dQw4w9WgXcQ',
      title: 'Test Video',
      channelName: 'Test Channel',
      length: 'medium',
      language: 'en',
      durationSeconds: 120
    }
  );
  assert.equal(normalized.timestamps.length, 2);
  assert.equal(normalized.timestamps[0].seconds, 30);
  assert.equal(normalized.timestamps[0].time, '00:30');
  assert.equal(normalized.timestamps[1].seconds, 120);
  assert.equal(normalized.timestamps[1].time, '02:00');
});

test('summarizeVideoTranscript handles errors and direct/chunked flows', async () => {
  await assert.rejects(
    () => summarizeVideoTranscript({ videoId: 'abc12345', transcriptText: '' }, { apiKey: 'test' }),
    (err) => err.code === 'TRANSCRIPT_EMPTY'
  );

  await assert.rejects(
    () =>
      summarizeVideoTranscript(
        { videoId: 'abc12345', transcriptText: 'a'.repeat(MAX_TRANSCRIPT_CHARS + 5) },
        { generateJson: async () => makeMockResult() }
      ),
    (err) => err.code === 'TRANSCRIPT_TOO_LONG'
  );

  await assert.rejects(
    () =>
      summarizeVideoTranscript(
        { videoId: 'abc12345', transcriptText: 'This is a valid transcript with enough characters.' },
        { apiKey: '' }
      ),
    (err) => err.code === 'MISSING_API_KEY'
  );

  // Direct flow
  let calls = 0;
  const direct = await summarizeVideoTranscript(
    {
      videoId: 'abc12345',
      title: 'Direct Test',
      length: 'short',
      transcriptSegments: [{ startSeconds: 0, text: 'Short educational video transcript about Manifest V3.' }]
    },
    {
      generateJson: async () => {
        calls += 1;
        return makeMockResult();
      }
    }
  );
  assert.equal(calls, 1);
  assert.equal(direct.meta.chunked, false);

  // Long transcript map-reduce chunked flow
  let chunkCalls = 0;
  const longText = Array.from(
    { length: 2800 },
    (_, i) => `[00:00 | ${i}s] Detailed educational explanation segment number ${i} about distributed systems.`
  ).join('\n');
  const chunked = await summarizeVideoTranscript(
    { videoId: 'abc12345', title: 'Long Test', length: 'detailed', transcriptText: longText },
    {
      generateJson: async ({ input }) => {
        chunkCalls += 1;
        if (input.includes('<part_digests>')) {
          return makeMockResult();
        }
        return {
          chunkSummary: 'Segment summary.',
          factsAndPoints: ['Point from chunk.'],
          topics: ['Systems'],
          keyTerms: [{ term: 'Node', definition: 'A machine in the cluster.' }],
          timestamps: [{ seconds: 10, topic: 'Chunk Start', detail: 'Starts explaining.' }]
        };
      }
    }
  );
  assert.equal(chunked.meta.chunked, true);
  assert.ok(chunkCalls >= 3);
});

test('HTTP API validates requests, enforces auth/CORS/rate-limit, and never leaks secrets', async () => {
  const secretKey = 'SUPER_SECRET_TEST_KEY_999';
  const authToken = 'my-backend-token-xyz';
  const app = createApp({
    apiKey: secretKey,
    authToken,
    rateLimitMax: 2,
    generateJson: async () => makeMockResult()
  });

  const { server, baseUrl } = await listen(app);
  try {
    // 1. Health check never leaks apiKey or authToken
    const healthResp = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthResp.status, 200);
    const healthText = await healthResp.text();
    assert.ok(!healthText.includes(secretKey));
    assert.ok(!healthText.includes(authToken));
    const health = JSON.parse(healthText);
    assert.equal(health.configured, true);
    assert.equal(health.authRequired, true);

    // 2. Unauthorized without bearer token
    const unauth = await fetch(`${baseUrl}/api/summarize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId: 'dQw4w9WgXcQ', length: 'medium', transcriptText: 'Hello world transcript text.' })
    });
    assert.equal(unauth.status, 401);

    // 3. Invalid origin rejected by CORS
    const badOrigin = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil-example.com' }
    });
    assert.equal(badOrigin.status, 403);

    // 4. chrome-extension:// origin allowed
    const extOrigin = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' }
    });
    assert.equal(extOrigin.status, 200);
    assert.equal(extOrigin.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');

    // 5. Validation errors (400)
    const badId = await fetch(`${baseUrl}/api/summarize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({ videoId: '!!', length: 'medium', transcriptText: 'Some valid transcript text.' })
    });
    assert.equal(badId.status, 400);

    // 6. Valid summarize request succeeds (200) — note badId consumed 1 of 2 rate limit slots? No, wait limiter runs first!
    // Use rateLimitMax check explicitly after verifying 400/429 behavior:
    const rateLimited = await fetch(`${baseUrl}/api/summarize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({
        videoId: 'dQw4w9WgXcQ',
        title: 'Test',
        length: 'short',
        transcriptSegments: [{ startSeconds: 12, text: 'Valid transcript segment for API test.' }]
      })
    });
    assert.equal(rateLimited.status, 429);
  } finally {
    server.close();
  }

  // Fresh app to test full 200 success path cleanly
  const okApp = createApp({
    apiKey: secretKey,
    authToken,
    rateLimitMax: 10,
    generateJson: async () => makeMockResult()
  });
  const okServer = await listen(okApp);
  try {
    const resp = await fetch(`${okServer.baseUrl}/api/summarize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({
        videoId: 'dQw4w9WgXcQ',
        title: 'Security Architecture',
        length: 'medium',
        transcriptSegments: [{ startSeconds: 12, text: 'Valid transcript segment for API test.' }]
      })
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.videoId, 'dQw4w9WgXcQ');
    assert.equal(body.keyPoints.length, 3);
    assert.equal(body.timestamps[0].time, '00:12');
    assert.ok(body.studyNotes.sections.length > 0);
  } finally {
    okServer.server.close();
  }
});
