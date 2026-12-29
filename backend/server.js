import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import {
  DEFAULT_MODEL,
  SummarizerError,
  VALID_LENGTHS,
  summarizeVideoTranscript
} from './lib/summarizer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '.env') });

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{6,20}$/;

function parseAllowedOrigins(extraOriginsEnv) {
  const extras = String(extraOriginsEnv || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return new Set(extras);
}

function isOriginAllowed(origin, extraOrigins) {
  if (!origin) return true; // curl / non-browser health checks
  if (origin.startsWith('chrome-extension://')) return true;
  if (origin.startsWith('moz-extension://')) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  return extraOrigins.has(origin);
}

function verifyBearerToken(headerValue, expectedToken) {
  if (!expectedToken) return true;
  const raw = String(headerValue || '');
  if (!raw.startsWith('Bearer ')) return false;
  const provided = raw.slice('Bearer '.length).trim();
  const a = Buffer.from(provided);
  const b = Buffer.from(expectedToken);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createRateLimiter({ windowMs = 15 * 60 * 1000, maxRequests = 30 } = {}) {
  const buckets = new Map();
  return function rateLimit(req, res, next) {
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const record = buckets.get(key);
    if (!record || now >= record.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (record.count >= maxRequests) {
      const retryAfter = Math.ceil((record.resetAt - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: `Too many summarization requests. Please wait ${retryAfter} seconds and try again.`
        }
      });
    }
    record.count += 1;
    return next();
  };
}

export function createApp(options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? '';
  const model = options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_MODEL;
  const authToken = options.authToken ?? process.env.BACKEND_AUTH_TOKEN ?? '';
  const extraOrigins = parseAllowedOrigins(options.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? '');
  const generateJson = options.generateJson;
  const rateLimitMax = options.rateLimitMax ?? 30;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 15 * 60 * 1000;

  const isApiKeyConfigured = Boolean(
    generateJson || (apiKey && apiKey !== 'your_gemini_api_key_here')
  );

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Basic hardening headers
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(
    cors({
      origin(origin, callback) {
        if (isOriginAllowed(origin, extraOrigins)) {
          return callback(null, true);
        }
        return callback(new SummarizerError('ORIGIN_NOT_ALLOWED', 'Origin not allowed by CORS policy.', 403));
      },
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization']
    })
  );

  app.use(express.json({ limit: '2mb' }));

  app.get('/', (req, res) => {
    res.json({
      status: 'ok',
      service: 'youtube-video-summarizer-backend',
      version: '1.0.0',
      health: '/api/health',
      summarize: '/api/summarize'
    });
  });

  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'youtube-video-summarizer-backend',
      version: '1.0.0',
      model,
      configured: isApiKeyConfigured,
      authRequired: Boolean(authToken)
    });
  });

  const limiter = createRateLimiter({
    windowMs: rateLimitWindowMs,
    maxRequests: rateLimitMax
  });

  app.post('/api/summarize', limiter, async (req, res) => {
    if (!verifyBearerToken(req.headers.authorization, authToken)) {
      return res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid or missing backend access token. Check your extension Settings.'
        }
      });
    }

    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Request body must be a valid JSON object.'
        }
      });
    }

    const videoId = String(body.videoId || '').trim();
    if (!VIDEO_ID_PATTERN.test(videoId)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'A valid YouTube videoId is required.'
        }
      });
    }

    const length = String(body.length || 'medium').toLowerCase();
    if (!VALID_LENGTHS.has(length)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Summary length must be one of: short, medium, or detailed.'
        }
      });
    }

    const hasSegments = Array.isArray(body.transcriptSegments) && body.transcriptSegments.length > 0;
    const hasText = typeof body.transcriptText === 'string' && body.transcriptText.trim().length > 0;
    if (!hasSegments && !hasText) {
      return res.status(400).json({
        error: {
          code: 'TRANSCRIPT_EMPTY',
          message: 'No transcript text was provided for summarization.'
        }
      });
    }

    try {
      const result = await summarizeVideoTranscript(
        {
          videoId,
          title: body.title,
          channelName: body.channelName,
          durationSeconds: body.durationSeconds,
          language: body.language,
          length,
          transcriptSegments: body.transcriptSegments,
          transcriptText: body.transcriptText
        },
        {
          apiKey: isApiKeyConfigured ? apiKey : '',
          model,
          generateJson
        }
      );

      return res.json(result);
    } catch (err) {
      if (err instanceof SummarizerError) {
        return res.status(err.status).json({
          error: {
            code: err.code,
            message: err.message
          }
        });
      }
      return res.status(500).json({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected server error occurred while summarizing the video.'
        }
      });
    }
  });

  // Error handler (including CORS errors and malformed JSON body)
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof SummarizerError) {
      return res.status(err.status).json({
        error: { code: err.code, message: err.message }
      });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({
        error: {
          code: 'TRANSCRIPT_TOO_LONG',
          message: 'The submitted transcript payload exceeds the 2 MB server limit.'
        }
      });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: 'Invalid JSON request body.' }
      });
    }
    return res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error.' }
    });
  });

  return app;
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  app.listen(port, '127.0.0.1', () => {
    const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
    const configured = Boolean(
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here'
    );
    console.log(`[YouTube Summarizer Backend] Listening on http://127.0.0.1:${port}`);
    console.log(`[YouTube Summarizer Backend] Model: ${model} | API key configured: ${configured}`);
    if (!configured) {
      console.log('[YouTube Summarizer Backend] Add GEMINI_API_KEY to backend/.env to enable AI summaries.');
    }
  });
}
