# YouTube Comments & Replies API Exporter v1.3.0

Chrome Manifest V3 extension for exporting a YouTube video's top-level comments and nested replies through the page's YouTube internal `/youtubei/v1/next` endpoint. It does not scroll the comments page.

## Install

1. Extract `youtube-comments-api-exporter-v1.3.0.zip` into a normal folder.
2. Open `chrome://extensions/`.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted extension folder.
5. Open a normal `https://www.youtube.com/watch?v=VIDEO_ID` page and reload that tab.
6. Open the extension, leave **Include replies** enabled, choose a speed, and click **Start full extraction**.
7. Wait for the final status and download JSON for the most complete audit trail.

## Reply-loading model

YouTube exposes two separate reply actions:

- The initial **N replies / View replies** expansion for a particular comment.
- One or more **Show more replies** continuation pages.

Each reply can itself have a reply thread. The extractor therefore has to preserve the exact parent comment ID at every depth and follow each comment's own reply continuation until no further token is returned. v1.3.0 collects continuation commands from both the `commentRepliesRenderer.subThreads` form and a command attached directly to `viewReplies.buttonRenderer`, and scopes continuation tokens to their enclosing `commentRepliesRenderer.targetId` when available.

The API requests are made directly; the extension does not need to click the visible buttons or scroll the page. The API continuation tokens are the programmatic equivalent of those UI actions.

## Speed

- Careful: 2 concurrent reply requests
- Fast: 4
- Very fast: 6 (default)
- Maximum: 8 (more likely to trigger YouTube rate limits)

Temporary network errors, HTTP 429 and server errors use retry/backoff. Higher concurrency is not guaranteed to be faster if YouTube throttles the session.

## Exports

- **JSON** preserves the nested comment/reply structure and includes page diagnostics, request failures, per-comment reply-count comparisons, and incomplete-thread examples.
- **CSV** flattens comments and replies into rows while retaining `parentCommentId` and `level`.
- **TXT** produces a readable indented discussion.

## Completion checks

The extension compares each comment's own `replyCount` with its number of directly attached replies. Nested comments are checked independently. A run is not marked complete if top-level pagination is not exhausted, requests failed, or any comment's direct reply count remains unaccounted for.

The displayed YouTube comment total is not a reliable expected top-level count because YouTube may display a combined total or omit comments from the current session. It is shown as context, not used as proof of completeness.

## Limitations

This uses an undocumented YouTube web endpoint and the current signed-in browser session. YouTube can change its response schema, limit requests, or withhold deleted, moderated, restricted, or otherwise unavailable comments. A zero-gap result means all counts visible to this session were reconciled; it cannot prove that YouTube has no additional hidden records.

## v1.3.0 changes

- Explicitly detects the initial **View replies / N replies** continuation command, including the direct `viewReplies.buttonRenderer` variant.
- Detects **Show more replies** continuation tokens at every nested comment depth.
- Carries the exact parent ID from the enclosing reply renderer to avoid attaching nested replies to the wrong comment.
- Corrects the coverage audit: `replyCount` is compared with immediate child replies for every comment, rather than comparing a top-level count with all descendants.
- Reports incomplete comments that had no reply-page request, making missed expansion actions visible.
- Adds an 8-worker speed option while retaining 6 as the default.

## Validation performed for v1.3.0

- JavaScript syntax check passed.
- ZIP integrity check passed.
- Offline HAR fixture test found 18 initial reply-expansion tokens in a captured comments response and two separate **Show more replies** tokens in a reply response: one belonging to the root comment and one belonging to a nested reply.
- Synthetic direct `viewReplies.buttonRenderer.command.continuationCommand` test passed.
- Re-audit of the latest supplied GgWZDvgW9OA JSON found 5,165 comment records; 633 comment nodes had fewer direct replies than their own `replyCount`, a total direct-reply gap of 6,194. Of those incomplete nodes, 370 had no reply-page request recorded. This confirms the previous export was incomplete and that the earlier 769 figure was an incorrect aggregate-descendant comparison.

No authenticated live extraction was run during this offline validation. Test results validate parsing and diagnostics against the supplied HAR/export fixtures, not the completeness of a new live YouTube run.
