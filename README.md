# YouTube Video Summarizer — AI Chrome Extension (Manifest V3)

A modern, privacy-focused Google Chrome extension that analyzes YouTube video transcripts and generates structured summaries, key points, key topics, clickable timestamps, and downloadable study notes — without leaving YouTube and without exposing secret AI API keys in frontend code.

## Project Structure

```text
.
├── manifest.json              # Chrome Extension Manifest V3 configuration
├── popup.html                 # Extension popup markup (5-tab results UI)
├── popup.css                  # Light & dark theme styling (modern cards)
├── popup.js                   # Popup logic, caching, progress, copy/download
├── background.js              # Service worker (transcript bridge, cache, backend API)
├── content.js                 # YouTube SPA metadata, DOM transcript fallback & seeking
├── options.html               # Settings page (backend URL, defaults, cache, privacy)
├── options.css                # Settings page styling (light & dark themes)
├── options.js                 # Settings persistence & backend health check
├── lib/
│   └── transcript-utils.js    # Shared URL, JSON3/XML, overlap & TXT export utilities
├── icons/
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   └── icon128.png
└── backend/
    ├── server.js              # Express API proxy (CORS, rate limiting, optional auth)
    ├── lib/
    │   └── summarizer.js      # Gemini Interactions API structured output & chunking
    ├── tests/                 # Automated unit & API integration tests
    ├── package.json
    ├── .env.example
    └── README.md
```

## Features

- **Automatic YouTube Detection:** Works on `/watch`, `/shorts`, `/live`, and `/embed` pages, including YouTube's single-page navigation.
- **Multi-Tier Transcript Extraction:** Reads live caption tracks (`json3` / XML timedtext) via the page's MAIN world, falls back to YouTube's Innertube API and watch HTML, and finally checks YouTube's native transcript panel in the DOM. Deduplicates rolling auto-captions and coalesces lines into clean timestamped chunks.
- **AI Summarization via Secure Backend:** Uses `gemini-helium` through the official `@google/genai` SDK (`store: false` for privacy). API keys stay strictly inside `backend/.env` — never in extension files.
- **Long Video Support:** Transcripts up to 120,000 characters are summarized directly; longer transcripts (up to 500,000 characters) use map-reduce chunked summarization across timestamp boundaries.
- **5 Result Tabs:**
  1. **Summary** (Short / Medium / Detailed)
  2. **Key Points**
  3. **Key Topics**
  4. **Timestamps** (click any timestamp to jump the YouTube player immediately)
  5. **Study Notes** (overview, structured sections, key terms, takeaways)
- **Copy & Download:** One-click copy for Summary and Key Points, plus TXT download for organized study notes.
- **Caching & Performance:** Caches up to 40 summaries in `chrome.storage.local` for 7 days (LRU eviction) to avoid redundant API calls.
- **Error Handling:** Gracefully handles non-YouTube tabs, unavailable/private videos, missing captions, extraction failures, offline/unreachable backend, rate limits, auth issues, and overly long transcripts. Never generates fake summaries.
- **Light & Dark Themes:** Matches system preference by default, with a one-click theme toggle in the popup header and theme selector in Settings.

## Quick Start

### 1. Start the Secure Backend

```powershell
cd backend
npm install
copy .env.example .env
```

Edit `backend/.env` and add your Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey):

```env
GEMINI_API_KEY=your_actual_gemini_api_key
GEMINI_MODEL=gemini-helium
PORT=3000
```

Start the server:

```powershell
npm start
```

> **Windows PowerShell tip:** If script execution policy blocks `npm`, use `npm.cmd install` and `npm.cmd start`.

You should see:

```text
[YouTube Summarizer Backend] Listening on http://127.0.0.1:3000
[YouTube Summarizer Backend] Model: gemini-helium | API key configured: true
```

### 2. Install the Chrome Extension (Load Unpacked)

1. Open Chrome and go to `chrome://extensions/`.
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select this project root folder (`youtube video summerizer`).
5. Pin **YouTube Video Summarizer** from the puzzle-piece extensions menu for quick access.

### 3. Verify & Use

1. Open the extension's **Settings** (gear icon) and click **Test Connection** to confirm the backend is reachable and your API key is configured.
2. Open any YouTube video with captions.
3. Click the extension icon, choose **Short**, **Medium**, or **Detailed**, and click **Generate Summary**.
4. Explore all 5 tabs, click timestamps to jump in the video, copy results, or download TXT notes.

## Running Automated Tests

```powershell
cd backend
npm.cmd test
```

The test suite verifies URL detection, JSON3/XML transcript parsing, rolling caption deduplication, balanced-brace HTML JSON extraction, caption track selection, TXT formatting, direct & chunked summarization, timestamp normalization, CORS, Bearer authentication, rate limiting, and secret-leak prevention.

## Privacy Notes

- Only the currently active YouTube video is processed when you open the popup or click **Generate Summary**.
- Unrelated browsing history is never accessed or stored.
- Transcript text is sent to your configured backend only on demand, and the backend calls Gemini with `store: false` and never logs transcripts to disk or console.
- No Gemini API key is ever bundled inside the extension.
