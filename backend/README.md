# YouTube Video Summarizer — Backend API

Companion Node.js backend that keeps your `GEMINI_API_KEY` secure and off the Chrome extension frontend. Uses the official `@google/genai` SDK (Interactions API) with `gemini-helium` and structured JSON output.

## Setup

```powershell
npm.cmd install
copy .env.example .env
# Add your GEMINI_API_KEY inside .env
npm.cmd start
```

## Endpoints

### `GET /api/health`
Returns server status without exposing secrets:

```json
{
  "status": "ok",
  "service": "youtube-video-summarizer-backend",
  "version": "1.0.0",
  "model": "gemini-helium",
  "configured": true,
  "authRequired": false
}
```

### `POST /api/summarize`
Accepts `{ videoId, title, channelName, durationSeconds, language, length, transcriptSegments }` (or `transcriptText`).

- `length`: `"short" | "medium" | "detailed"`
- Returns structured JSON with `summary`, `keyPoints`, `keyTopics`, `timestamps`, `studyNotes`, and `meta`.
- Enforces `store: false` so transcript data is not stored server-side by the API.
- Enforces CORS (allows `chrome-extension://*`, `localhost`, `127.0.0.1`, plus any origins listed in `ALLOWED_ORIGINS`).
- Enforces in-memory rate limiting (`30 requests / 15 min` per IP) and a `2 MB` body cap.

## Deploying Publicly

If deploying to Render, Railway, Fly.io, or Google Cloud Run:
1. Set `GEMINI_API_KEY` in the platform's secret environment variables.
2. Set a strong random `BACKEND_AUTH_TOKEN` so only your extension can call the endpoint.
3. In the extension **Settings** page, enter your deployed `https://...` backend URL and the matching **Backend Access Token**.
4. Chrome will prompt once for host permission to your backend domain.
