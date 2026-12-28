# YouTube Comments & Replies API Exporter

![Version](https://img.shields.io/badge/version-1.3.0-blue)
![Chrome](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4)
![JavaScript](https://img.shields.io/badge/JavaScript-Vanilla-F7DF1E)
![Formats](https://img.shields.io/badge/export-JSON%20%7C%20CSV%20%7C%20TXT-success)

A lightweight, dependency-free Chrome extension for exporting YouTube comments, replies, and nested reply threads directly through YouTube's internal web API — without automatically scrolling the comments section, clicking reply buttons, or manually supplying an API key.

Built for content creators, researchers, developers, and analysts who need structured YouTube discussion data for legitimate, authorized analysis.

## Features

- **API-based extraction:** Retrieves comment pages through YouTube's internal web endpoint instead of repeatedly scrolling the page.
- **Nested reply support:** Discovers initial reply expansions and subsequent “Show more replies” continuation pages, including nested threads exposed by YouTube.
- **Three export formats:** Structured JSON, spreadsheet-friendly CSV, and human-readable TXT.
- **Parallel reply extraction:** Four speed settings, ranging from 2 to 8 concurrent reply workers.
- **Automatic retries and backoff:** Handles temporary network failures, HTTP 429 responses, and server errors.
- **Rich metadata:** Captures comment text, authors, channel IDs, comment links, timestamps as displayed by YouTube, likes, reply counts, and available verification, creator, and pinned flags.
- **Comment hierarchy:** Preserves parent IDs, nesting levels, and child replies.
- **Completeness diagnostics:** Compares each comment's reported reply count with the directly attached replies and reports detected gaps.
- **Real-time progress:** Shows collected main comments, replies, API request counts, status, and warnings.
- **Optional limits:** Export only top-level comments or choose how many top-level comments to retrieve.
- **Partial exports:** Stop a run or retain data collected before a recoverable interruption.
- **Browser-local processing:** No separate backend, package installation, or third-party data-export service.

## Installation

### Load the unpacked extension

1. Download this repository using **Code → Download ZIP** on GitHub, then extract it.
2. Open Google Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select the extracted folder containing `manifest.json`.
6. Open a YouTube video and reload the tab so the extension's content script can initialize.
7. Pin the extension from Chrome's Extensions menu for easier access.

No npm installation, compilation, external API key configuration, or separate server is required.

## Usage

1. Open a standard YouTube video watch page, such as `https://www.youtube.com/watch?v=VIDEO_ID`.
2. Open the extension popup.
3. Select an export format: **JSON**, **CSV**, or **TXT**.
4. Enable **Include replies** to retrieve available reply threads and nested replies.
5. Choose a reply extraction speed.
6. Optionally enter a maximum number of top-level comments. Leave it blank to request all available top-level comment pages.
7. Click **Start full extraction**.
8. Monitor the extraction progress. You may close and reopen the popup, but keep the video tab open and avoid navigating away.
9. The selected file is downloaded when the extraction finishes or produces an available partial result. Use the export buttons to download other formats from the same result.

> Start with a careful speed setting. YouTube may impose rate limits or restrict access, and a higher concurrency setting does not guarantee a faster or more complete result.

### Extraction speeds

| Setting | Concurrent reply workers |
| --- | ---: |
| Careful | 2 |
| Fast | 4 |
| Very fast (default) | 6 |
| Maximum | 8 |

Top-level comment pagination remains sequential because the next page token is supplied by the preceding API response. Reply pagination is processed by a separate concurrent worker queue.

## Export formats

| Format | Structure | Recommended for |
| --- | --- | --- |
| JSON | Nested comments and replies, video metadata, summary, diagnostics, and warnings | Programming, data processing, auditing |
| CSV | One row per comment or reply, with parent ID and nesting level | Excel, Google Sheets, pandas |
| TXT | Indented, readable discussion with video and comment metadata | Manual review and text analysis |

### JSON structure

The JSON export contains four main sections:

| Section | Contents |
| --- | --- |
| `video` | Video ID, title, channel, URL, and available duration |
| `metadata` | Capture time, source endpoint, extraction method, represented comment order, and reply concurrency |
| `summary` | Counts, completeness status, paging statistics, reply coverage, and failure diagnostics |
| `comments` | Comment records with recursively nested replies |

A separate `warnings` array contains notices relevant to interpreting the results.

### Exported comment fields

| Field | Description |
| --- | --- |
| `id` | Unique comment ID |
| `parentId` | Parent comment ID, or null for a top-level comment |
| `level` | Reply nesting level |
| `author` | Author display name |
| `authorUrl` | Author profile or channel URL |
| `channelId` | Available author channel ID |
| `avatarUrl` | Available avatar image URL |
| `publishedTime` | Publication time as returned by YouTube, often relative text |
| `likes` / `likesText` | Parsed like count and original count text |
| `replyCount` / `replyCountText` | Reported direct reply count and available count text |
| `text` | Comment content |
| `commentUrl` | Direct comment link |
| `isVerified` | Available verification flag |
| `isCreator` | Available video creator flag |
| `isPinned` | Detected pinned-comment flag |
| `replies` | Nested array of child comment records in JSON |

Some fields may be missing, empty, or estimated from YouTube's displayed text. CSV uses the column names `commentId` and `parentCommentId` and flattens the hierarchy into individual rows.

> CSV exports contain user-generated text. Import potentially untrusted text as plain text and review it before opening in applications that interpret spreadsheet formulas.

## How it works

The extension reads the current YouTube watch page's embedded configuration and initial comment continuation data. It then uses the same browser session to request available comment pages from YouTube's internal web endpoint:

```text
POST https://www.youtube.com/youtubei/v1/next
```

The extraction workflow:

1. Read watch-page configuration and initial comment continuation.
2. Fetch top-level comment pages sequentially.
3. Identify reply expansion and pagination continuations.
4. Process available reply pages using a worker queue.
5. Associate replies with their corresponding parents.
6. Deduplicate comment records and continuation tokens.
7. Compare reported direct reply counts with retrieved child replies.
8. Build and download the selected export.

The endpoint is an undocumented YouTube web interface, commonly referred to as InnerTube. This extension does not use the official YouTube Data API v3 or require a developer to enter a separate API key.

## Understanding completeness

A successful file download is not proof that every comment or reply exists in the export.

The JSON summary provides fields such as:

- `complete`: Whether the run passed the extension's supported completion checks.
- `topLevelCommentsFetched`, `repliesFetched`, and `totalCommentRecordsFetched`: Retrieved record counts.
- `topLevelExhausted`: Whether detected top-level pagination was exhausted.
- `failedReplyRequests`: Reply requests that ultimately failed.
- `pendingReplyRequests`: Reply requests remaining when the result was built.
- `incompleteReplyThreads`: Comments with detected direct-reply gaps.
- `missingDirectRepliesByComment`: Total reported direct replies not accounted for.
- `incompleteCommentsWithoutReplyRequest`: Incomplete comments with no successful reply-page diagnostic recorded.
- `replyCoverageExamples`, `replyThreadDiscoveryDiagnostics`, and `replyPageDiagnostics`: Information for investigating gaps.

The coverage audit compares each comment's own reported reply count against its immediate children. Nested comments are checked independently. When replies are disabled, reply coverage is not evaluated.

YouTube's displayed comment count may include replies and may differ from the records visible to the current session. A complete result indicates that detected pagination and supported checks passed for the selected scope, not that deleted, hidden, restricted, or unavailable comments were retrieved.

## Privacy and permissions

The extension declares these Chrome permissions:

| Permission | Purpose |
| --- | --- |
| `activeTab` | Identify and communicate with the active YouTube video tab |
| `https://www.youtube.com/*` | Access YouTube watch pages and the YouTube web endpoint |

The content script runs on matching YouTube watch pages. The supplied implementation sends extraction requests directly to YouTube using the current browser session, keeps the result in the tab's memory, and downloads exports locally. It does not contain a separate backend, analytics service, or code that uploads collected comments to an external server.

Exported author and comment information may contain personal data. Use the extension only for authorized purposes, respect YouTube's terms and access limits, comply with applicable privacy requirements, and handle exported data responsibly.

## Project structure

```text
youtube-comments-api-exporter/
├── manifest.json     # Chrome Manifest V3 registration and permissions
├── content.js        # API requests, parsing, reply queue, diagnostics, exports
├── popup.html        # Extension interface
├── popup.css         # Interface styling
├── popup.js          # Controls, progress display, tab messaging
└── README.md         # Project documentation
```

## Troubleshooting

| Issue | Suggested action |
| --- | --- |
| Extension asks you to reload the tab | Reload the current YouTube watch page and reopen the extension. |
| Comments continuation unavailable | Confirm that you are on a standard watch page with comments enabled and wait for it to load. |
| HTTP 429 or temporary server errors | Allow automatic backoff to run. Stop and lower concurrency or retry later if limits persist. |
| Some replies are missing | Export JSON and inspect the warnings, coverage examples, and page diagnostics. |
| Extraction stopped unexpectedly | Check whether a partial export is available, then review its interruption reason. |
| Download did not start | Use one of the download buttons if an export result is available. |
| The page changed to a different video | Reload the intended video page before starting a fresh run. |

## Limitations

- Designed for standard YouTube watch pages on Google Chrome; other browser types and page layouts have not been comprehensively tested.
- The undocumented endpoint and response schema may change without notice.
- Only comments and replies made available to the current YouTube session can be retrieved.
- The selected speed, network conditions, rate limits, and response format affect performance.
- Large exports may require significant browser memory and time.
- Closing or navigating away from the video tab can interrupt the run and discard in-memory results. There is no persistent resume mechanism.
- Reply counts, timestamps, and engagement metrics reflect the data returned by YouTube at extraction time.

## Development and validation

This project uses plain JavaScript, HTML, CSS, and Chrome Manifest V3. No build tooling is required.

To check JavaScript syntax locally with Node.js:

```bash
node --check content.js
node --check popup.js
```

Both syntax checks passed for the supplied v1.3.0 source, and its manifest parsed successfully as JSON. The existing project documentation also records prior offline fixture validation of reply continuation detection and coverage diagnostics. Those fixtures were not included in this source upload and their results have not been independently reproduced here.

No live authenticated YouTube extraction was performed during this documentation review. A successful static check does not establish live compatibility or complete extraction.

## Changelog

### v1.3.0

- Improved detection of initial reply-expansion commands, including direct button-renderer commands.
- Added detection of subsequent reply-page continuations at nested levels.
- Improved parent-comment association for nested reply threads.
- Corrected coverage calculations to compare immediate child replies rather than all descendants.
- Added diagnostics highlighting incomplete threads without recorded reply requests.
- Added an 8-worker extraction option while retaining 6 as the default.

## Contributing

Bug reports, improvements, and pull requests are welcome.

When reporting a retrieval problem, include:

- Extension version and Chrome version.
- The affected page type and a description of the issue.
- Selected extraction settings.
- Relevant non-sensitive error text or redacted JSON summary diagnostics.
- Steps to reproduce the issue.

Do not upload authentication credentials, cookies, private HAR files, or unredacted exports containing unnecessary personal data.

## License

A license file was not included in the supplied project. A repository owner should add their chosen license before granting redistribution or modification rights.

## Disclaimer

This is an independent, unofficial project and is not affiliated with, sponsored by, or endorsed by YouTube or Google. YouTube is a trademark of Google LLC. The extension depends on an undocumented web endpoint, so continued availability and complete retrieval cannot be guaranteed.
