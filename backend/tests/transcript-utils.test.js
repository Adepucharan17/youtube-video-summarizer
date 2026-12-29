import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const TranscriptUtils = require('../../lib/transcript-utils.js');

test('parseVideoIdFromUrl extracts IDs from all YouTube video formats and rejects non-video pages', () => {
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://m.youtube.com/watch?v=abcDEF_1234&t=42s'), 'abcDEF_1234');
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://www.youtube.com/shorts/shortID1234'), 'shortID1234');
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://www.youtube.com/live/liveID_5678?feature=share'), 'liveID_5678');
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://www.youtube.com/embed/embedID9012'), 'embedID9012');
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://youtu.be/shareID3456?t=10'), 'shareID3456');

  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://www.youtube.com/'), null);
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://www.youtube.com/results?search_query=ai'), null);
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(TranscriptUtils.parseVideoIdFromUrl('not-a-url'), null);
});

test('parseJson3Transcript parses events and decodes HTML entities', () => {
  const sample = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 2500, segs: [{ utf8: 'Welcome to ' }, { utf8: 'R&amp;D &#39;26!' }] },
      { tStartMs: 3000, dDurationMs: 1000, segs: [{ utf8: '\n' }] },
      { tStartMs: 4200, dDurationMs: 2000, segs: [{ utf8: 'Second line here.' }] }
    ]
  });
  const segments = TranscriptUtils.parseJson3Transcript(sample);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, "Welcome to R&D '26!");
  assert.equal(segments[0].startSeconds, 0);
  assert.equal(segments[1].startSeconds, 4);
});

test('parseXmlTranscript parses both <text> and srv3 <p> formats', () => {
  const xmlA = `<transcript><text start="1.5" dur="2.0">Hello &amp; welcome</text><text start="4.2" dur="2.5">To this video.</text></transcript>`;
  const segA = TranscriptUtils.parseXmlTranscript(xmlA);
  assert.equal(segA.length, 2);
  assert.equal(segA[0].text, 'Hello & welcome');
  assert.equal(segA[0].startMs, 1500);

  const xmlB = `<timedtext><body><p t="2000" d="3000"><s>First</s> <s>part</s></p><p t="5500" d="1000">Second part</p></body></timedtext>`;
  const segB = TranscriptUtils.parseXmlTranscript(xmlB);
  assert.equal(segB.length, 2);
  assert.equal(segB[0].text, 'First part');
  assert.equal(segB[0].startSeconds, 2);
});

test('removeRollingOverlap and coalesceSegments clean auto-generated captions', () => {
  assert.equal(
    TranscriptUtils.removeRollingOverlap('today we are going to build', 'are going to build an extension'),
    'an extension'
  );
  const grouped = TranscriptUtils.coalesceSegments([
    { startMs: 0, text: 'today we are going to build' },
    { startMs: 2000, text: 'are going to build a fast extension.' },
    { startMs: 9000, text: 'Next we wire the backend.' }
  ]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].text, 'today we are going to build a fast extension.');
  assert.equal(grouped[1].startSeconds, 9);
});

test('extractJsonObjectAfterMarker safely handles braces and escaped quotes inside strings', () => {
  const html = `<script>var ytInitialPlayerResponse = {"videoDetails":{"title":"Code {v2} \\"Test\\"","videoId":"abc12345"},"ok":true}; var other = {};</script>`;
  const parsed = TranscriptUtils.extractJsonObjectAfterMarker(html, 'var ytInitialPlayerResponse = ');
  assert.equal(parsed.videoDetails.title, 'Code {v2} "Test"');
  assert.equal(parsed.videoDetails.videoId, 'abc12345');
  assert.equal(parsed.ok, true);
});

test('selectBestCaptionTrack prefers manual tracks and requested language', () => {
  const tracks = [
    { languageCode: 'en', kind: 'asr', baseUrl: 'https://yt/en-asr' },
    { languageCode: 'es', kind: 'asr', baseUrl: 'https://yt/es-asr' },
    { languageCode: 'en-US', baseUrl: 'https://yt/en-manual' },
    { languageCode: 'fr', baseUrl: 'https://yt/fr-manual' }
  ];
  assert.equal(TranscriptUtils.selectBestCaptionTrack(tracks, 'auto').baseUrl, 'https://yt/en-manual');
  assert.equal(TranscriptUtils.selectBestCaptionTrack(tracks, 'es').baseUrl, 'https://yt/es-asr');
  assert.equal(TranscriptUtils.selectBestCaptionTrack(tracks, 'fr').baseUrl, 'https://yt/fr-manual');
  assert.equal(TranscriptUtils.selectBestCaptionTrack(tracks, 'de').baseUrl, 'https://yt/en-manual');
  assert.equal(TranscriptUtils.selectBestCaptionTrack([], 'en'), null);
});

test('formatNotesAsTxt produces clean downloadable study notes text', () => {
  const txt = TranscriptUtils.formatNotesAsTxt({
    videoId: 'dQw4w9WgXcQ',
    title: 'Sample Talk',
    channelName: 'Tech Channel',
    length: 'medium',
    summary: 'Concise overview text.',
    keyPoints: ['Point one', 'Point two'],
    keyTopics: [{ topic: 'Topic A', description: 'Details A' }],
    timestamps: [{ seconds: 75, time: '01:15', topic: 'Demo', detail: 'Live walkthrough' }],
    studyNotes: {
      overview: 'Study overview.',
      sections: [{ heading: 'Core Concepts', bullets: ['Concept 1'] }],
      keyTerms: [{ term: 'API', definition: 'Application Programming Interface' }],
      takeaways: ['Practice often.']
    }
  });
  assert.ok(txt.includes('SAMPLE TALK'));
  assert.ok(txt.includes('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
  assert.ok(txt.includes('[01:15] Demo'));
  assert.ok(txt.includes('Core Concepts'));
  assert.ok(txt.includes('API: Application Programming Interface'));
});

test('parseTimestampTextToSeconds strictly parses M:SS, MM:SS, H:MM:SS and rejects invalid values', () => {
  assert.equal(TranscriptUtils.parseTimestampTextToSeconds('0:00'), 0);
  assert.equal(TranscriptUtils.parseTimestampTextToSeconds(' 05:12\u00a0'), 312);
  assert.equal(TranscriptUtils.parseTimestampTextToSeconds('1:02:03'), 3723);
  assert.equal(TranscriptUtils.parseTimestampTextToSeconds(''), null);
  assert.equal(TranscriptUtils.parseTimestampTextToSeconds('No timestamp here'), null);
});

test('parseVttTranscript parses WebVTT cues and strips inline tags', () => {
  const vtt = [
    'WEBVTT',
    '',
    'NOTE sample note',
    '',
    '00:00:01.200 --> 00:00:04.000',
    '<c>Hello</c> <00:00:02.000><c>world &amp; friends</c>',
    '',
    '00:01:05.500 --> 00:01:08.000 align:start',
    'Second cue line.'
  ].join('\n');

  const segs = TranscriptUtils.parseVttTranscript(vtt);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].startMs, 1200);
  assert.equal(segs[0].text, 'Hello world & friends');
  assert.equal(segs[1].startSeconds, 65);
  assert.equal(segs[1].text, 'Second cue line.');
});

test('findTranscriptParamsInData and parseGetTranscriptResponse handle all YouTube shapes', () => {
  const initialData = {
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          targetId: 'engagement-panel-searchable-transcript',
          content: {
            continuationItemRenderer: {
              continuationEndpoint: {
                getTranscriptEndpoint: { params: 'CgtnQk12M1hZ' }
              }
            }
          }
        }
      }
    ]
  };
  assert.equal(TranscriptUtils.findTranscriptParamsInData(initialData), 'CgtnQk12M1hZ');
  assert.equal(TranscriptUtils.findTranscriptParamsInData({ engagementPanels: [] }), null);

  // Classic transcriptSegmentRenderer + auto-generated label
  const classic = TranscriptUtils.parseGetTranscriptResponse({
    actions: [{
      updateEngagementPanelAction: {
        content: {
          transcriptRenderer: {
            content: {
              transcriptSearchPanelRenderer: {
                body: {
                  transcriptSegmentListRenderer: {
                    initialSegments: [
                      { transcriptSegmentRenderer: { startMs: '5000', snippet: { runs: [{ text: 'First spoken line.' }] } } },
                      { transcriptSegmentRenderer: { startTimeText: { simpleText: '0:12' }, snippet: { simpleText: 'Second line &amp; more.' } } }
                    ]
                  }
                },
                footer: {
                  transcriptFooterRenderer: {
                    languageMenu: {
                      sortFilterSubMenuRenderer: {
                        subMenuItems: [{ title: 'English (auto-generated)', selected: true }]
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }]
  });
  assert.equal(classic.segments.length, 2);
  assert.equal(classic.segments[0].startSeconds, 5);
  assert.equal(classic.segments[1].startSeconds, 12);
  assert.equal(classic.segments[1].text, 'Second line & more.');
  assert.equal(classic.isAutoGenerated, true);

  // Modern transcriptSegmentViewModel shape
  const modern = TranscriptUtils.parseGetTranscriptResponse({
    segments: [
      { transcriptSegmentViewModel: { timestampText: { content: '0:03' }, text: { content: 'Modern view model line.' } } }
    ]
  });
  assert.equal(modern.segments.length, 1);
  assert.equal(modern.segments[0].startSeconds, 3);
  assert.equal(modern.segments[0].text, 'Modern view model line.');
  assert.equal(modern.isAutoGenerated, false);

  // Legacy cueGroups shape
  const cue = TranscriptUtils.parseGetTranscriptResponse({
    cueGroups: [
      { transcriptCueGroupRenderer: { cues: [{ transcriptCueRenderer: { startOffsetMs: '45000', cue: { runs: [{ text: 'Legacy cue text.' }] } } }] } }
    ]
  });
  assert.equal(cue.segments.length, 1);
  assert.equal(cue.segments[0].startSeconds, 45);
});

test('coalesceSegments sorts out-of-order scroll segments and deduplicates exact matches', () => {
  const coalesced = TranscriptUtils.coalesceSegments([
    { startMs: 12000, text: 'Second part of the video.' },
    { startMs: 2000, text: 'First part of the video.' },
    { startMs: 2000, text: 'First part of the video.' }
  ]);
  assert.equal(coalesced.length, 2);
  assert.equal(coalesced[0].startSeconds, 2);
  assert.equal(coalesced[0].text, 'First part of the video.');
  assert.equal(coalesced[1].startSeconds, 12);
});
