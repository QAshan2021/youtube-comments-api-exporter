(() => {
  if (window.__YTCE_CONTENT_INSTALLED__) return;
  window.__YTCE_CONTENT_INSTALLED__ = true;

  const state = {
    running: false,
    cancelled: false,
    statusText: 'Ready',
    progressPercent: 0,
    topLevelComments: 0,
    replies: 0,
    apiRequests: 0,
    reportedCommentCount: null,
    detail: 'No extraction has started.',
    message: '',
    error: '',
    result: null,
    abortControllers: new Set(),
    options: null,
    startedAt: null,
    partial: null,
    throttleUntil: 0
  };

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const safeSend = (message) => {
    try {
      const p = chrome.runtime.sendMessage(message);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {}
  };

  function snapshot() {
    return {
      running: state.running,
      statusText: state.statusText,
      progressPercent: state.progressPercent,
      topLevelComments: state.topLevelComments,
      replies: state.replies,
      apiRequests: state.apiRequests,
      reportedCommentCount: state.reportedCommentCount,
      detail: state.detail,
      message: state.message,
      error: state.error,
      hasResult: Boolean(state.result),
      replyConcurrency: state.options?.concurrency || 6
    };
  }

  function publish() {
    safeSend({ type: 'YTCE_PROGRESS', state: snapshot() });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return false;

    if (message.type === 'YTCE_GET_STATUS') {
      sendResponse(snapshot());
      return false;
    }

    if (message.type === 'YTCE_START') {
      if (state.running) {
        sendResponse({ ok: true, state: snapshot(), alreadyRunning: true });
        return false;
      }
      const options = message.options || {};
      state.running = true;
      state.cancelled = false;
      state.statusText = 'Preparing YouTube API request…';
      state.progressPercent = 0;
      state.topLevelComments = 0;
      state.replies = 0;
      state.apiRequests = 0;
      state.reportedCommentCount = null;
      state.detail = 'Reading the video page configuration. The page will not be scrolled.';
      state.message = '';
      state.error = '';
      state.result = null;
      state.abortControllers = new Set();
      state.partial = null;
      state.throttleUntil = 0;
      state.options = {
        format: ['json', 'csv', 'txt'].includes(options.format) ? options.format : 'json',
        includeReplies: options.includeReplies !== false,
        maxComments: Number.isFinite(options.maxComments) && options.maxComments > 0 ? Math.floor(options.maxComments) : null,
        concurrency: Number.isFinite(options.concurrency) ? Math.max(1, Math.min(8, Math.floor(options.concurrency))) : 6
      };
      state.startedAt = new Date().toISOString();
      publish();
      runExtraction().catch((error) => finishWithError(error));
      sendResponse({ ok: true, state: snapshot() });
      return false;
    }

    if (message.type === 'YTCE_STOP') {
      if (state.running) {
        state.cancelled = true;
        state.statusText = 'Stopping…';
        state.detail = 'Stop requested. Any active API request is being cancelled.';
        for (const controller of state.abortControllers) controller.abort();
        publish();
      }
      sendResponse({ ok: true, state: snapshot() });
      return false;
    }

    if (message.type === 'YTCE_DOWNLOAD') {
      try {
        if (!state.result) throw new Error('No completed extraction is available in this tab yet.');
        const format = ['json', 'csv', 'txt'].includes(message.format) ? message.format : 'json';
        downloadFormat(format);
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: error.message || String(error) });
      }
      return false;
    }

    return false;
  });

  function parseJsonAt(source, position) {
    let start = position;
    while (start < source.length && /\s/.test(source[start])) start++;
    if (source[start] !== '{' && source[start] !== '[') return null;
    const open = source[start];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(source.slice(start, i + 1)); }
          catch (_) { return null; }
        }
      }
    }
    return null;
  }

  function extractAssignedJson(html, expression) {
    const match = expression.exec(html);
    if (!match) return null;
    return parseJsonAt(html, match.index + match[0].length);
  }

  function readPageBootstrap() {
    const html = document.documentElement?.innerHTML || '';
    if (!html) throw new Error('Could not read the YouTube watch page HTML. Reload the video and try again.');

    const config = {};
    const configRegex = /ytcfg\.set\(/g;
    let match;
    while ((match = configRegex.exec(html)) !== null) {
      const parsed = parseJsonAt(html, match.index + match[0].length);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.assign(config, parsed);
      }
    }

    const initialData = extractAssignedJson(html, /(?:var\s+)?ytInitialData\s*=\s*/);
    const playerResponse = extractAssignedJson(html, /(?:var\s+)?ytInitialPlayerResponse\s*=\s*/);
    const context = config.INNERTUBE_CONTEXT;
    const apiKey = config.INNERTUBE_API_KEY;

    if (!apiKey || !context || !context.client) {
      throw new Error('YouTube API configuration was not found in this page. Reload the video page, make sure YouTube has finished loading, and try again.');
    }
    if (!initialData) {
      throw new Error('YouTube comment continuation data was not found. Open the normal video watch page, wait for it to finish loading, then retry.');
    }

    return {
      apiKey,
      context,
      clientVersion: config.INNERTUBE_CLIENT_VERSION || context.client.clientVersion || '',
      visitorData: context.client.visitorData || '',
      initialData,
      playerResponse,
      config
    };
  }

  function decodeContinuation(token) {
    try {
      const normalized = decodeURIComponent(token).replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
      const binary = atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    } catch (_) {
      return '';
    }
  }

  function walkObject(value, visitor, path = '') {
    if (!value || typeof value !== 'object') return;
    visitor(value, path);
    if (Array.isArray(value)) {
      value.forEach((item, index) => walkObject(item, visitor, `${path}[${index}]`));
    } else {
      for (const [key, child] of Object.entries(value)) {
        walkObject(child, visitor, path ? `${path}.${key}` : key);
      }
    }
  }

  function findInitialCommentsToken(initialData) {
    const candidates = [];
    walkObject(initialData, (node, path) => {
      const token = node?.continuationCommand?.token;
      if (!token) return;
      const decoded = decodeContinuation(token);
      if (decoded.includes('comments-section') && !decoded.includes('engagement-panel-comments-section')) {
        candidates.push({ token, path });
      }
    });
    return candidates[0]?.token || null;
  }

  function getVideoId() {
    const url = new URL(location.href);
    return url.searchParams.get('v') || '';
  }

  function parseNumber(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (!text) return null;
    const match = text.match(/(\d[\d,.]*)\s*([KMB])?/i);
    if (!match) return null;

    let numeric = match[1];
    const suffix = (match[2] || '').toUpperCase();
    if (numeric.includes(',') && numeric.includes('.')) {
      numeric = numeric.replace(/,/g, '');
    } else if (suffix && /,\d{1,2}$/.test(numeric)) {
      // Some locales use a comma as the decimal separator (for example, 1,2K).
      numeric = numeric.replace(',', '.');
    } else {
      numeric = numeric.replace(/,/g, '');
    }

    const parsed = Number(numeric);
    if (!Number.isFinite(parsed)) return null;
    const multiplier = suffix === 'K' ? 1e3 : suffix === 'M' ? 1e6 : suffix === 'B' ? 1e9 : 1;
    return Math.round(parsed * multiplier);
  }

  function extractCountFromHeader(response) {
    let result = null;
    walkObject(response, (node) => {
      if (result !== null || !node.commentsHeaderRenderer) return;
      const runs = node.commentsHeaderRenderer.countText?.runs || [];
      const text = runs.map((run) => run.text || '').join(' ');
      const number = parseNumber(text);
      if (number !== null) result = number;
    });
    return result;
  }

  function findEntityPayloads(response) {
    const byKey = new Map();
    const byId = new Map();
    const mutations = response?.frameworkUpdates?.entityBatchUpdate?.mutations || [];
    for (const mutation of mutations) {
      const payload = mutation?.payload?.commentEntityPayload;
      if (!payload) continue;
      if (payload.key) byKey.set(payload.key, payload);
      const id = payload.properties?.commentId;
      if (id) byId.set(id, payload);
    }
    return { byKey, byId };
  }

  function getActionItems(response) {
    const items = [];
    const seenObjects = new Set();
    const seenTokens = new Set();

    const pushItem = (item) => {
      if (!item || typeof item !== 'object') return;
      const hasContinuationShape = Boolean(
        item.continuationItemRenderer ||
        item.continuationEndpoint ||
        item.button?.buttonRenderer?.command?.continuationCommand ||
        item.button?.buttonRenderer?.command?.command?.continuationCommand ||
        item.buttonRenderer?.command?.continuationCommand ||
        item.buttonRenderer?.command?.command?.continuationCommand
      );
      const token = hasContinuationShape ? continuationTokenFromItem(item) : '';
      if (token) {
        if (seenTokens.has(token)) return;
        seenTokens.add(token);
      } else {
        if (seenObjects.has(item)) return;
        seenObjects.add(item);
      }
      items.push(item);
    };
    const pushItems = (list) => {
      if (Array.isArray(list)) list.forEach(pushItem);
    };

    // YouTube can return continuation items in either array (and sometimes both).
    for (const key of ['onResponseReceivedEndpoints', 'onResponseReceivedActions', 'onResponseReceivedCommands']) {
      const containers = response?.[key];
      if (!Array.isArray(containers)) continue;
      for (const container of containers) {
        for (const actionName of [
          'reloadContinuationItemsCommand',
          'appendContinuationItemsAction',
          'reloadContinuationItemsAction',
          'appendContinuationItemsCommand'
        ]) {
          const action = container?.[actionName];
          pushItems(action?.continuationItems);
          pushItems(action?.contents);
        }
      }
    }

    // Newer response shapes may put comment continuation data here instead.
    const continuationContents = response?.continuationContents || {};
    for (const branch of Object.values(continuationContents)) {
      pushItems(branch?.contents);
      pushItems(branch?.items);
      pushItems(branch?.continuationItems);
    }

    // Some YouTube builds nest continuationItemRenderer outside the arrays above.
    // Always discover those tokens as a supplement; do not rely on an empty-array fallback.
    walkObject(response, (node) => {
      if (node?.continuationItemRenderer) {
        pushItem({ continuationItemRenderer: node.continuationItemRenderer });
      }
    });

    return items;
  }

  function getCommentModel(thread) {
    return thread?.commentViewModel?.commentViewModel ||
      thread?.commentViewModel?.commentViewModel?.commentViewModel ||
      thread?.commentViewModel || null;
  }

  function getAuthorUrl(author) {
    const endpoint = author?.channelPageEndpoint?.innertubeCommand;
    const path = endpoint?.commandMetadata?.webCommandMetadata?.url ||
      endpoint?.browseEndpoint?.canonicalBaseUrl ||
      author?.channelCommand?.innertubeCommand?.commandMetadata?.webCommandMetadata?.url || '';
    if (path) {
      try { return new URL(path, 'https://www.youtube.com').href; } catch (_) {}
    }
    return author?.channelId ? `https://www.youtube.com/channel/${author.channelId}` : '';
  }

  function countFromReplyRenderer(thread) {
    const renderer = thread?.replies?.commentRepliesRenderer;
    const text = renderer?.viewReplies?.buttonRenderer?.text?.runs?.map((run) => run.text || '').join(' ') || '';
    return parseNumber(text);
  }

  function buildCommentRecord(thread, parentId, entities, videoId, commentMap) {
    const model = getCommentModel(thread);
    const entity = (model?.commentKey && entities.byKey.get(model.commentKey)) ||
      (model?.commentId && entities.byId.get(model.commentId)) || null;
    const properties = entity?.properties || {};
    const author = entity?.author || {};
    const toolbar = entity?.toolbar || {};
    const id = properties.commentId || model?.commentId || '';
    if (!id) return null;

    let record = commentMap.get(id);
    if (!record) {
      record = {
        id,
        parentId: parentId || null,
        level: parentId ? 1 : 0,
        author: '',
        authorUrl: '',
        channelId: '',
        publishedTime: '',
        likes: null,
        likesText: '',
        replyCount: 0,
        replyCountText: '',
        text: '',
        commentUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&lc=${encodeURIComponent(id)}`,
        avatarUrl: '',
        isVerified: false,
        isCreator: false,
        isPinned: Boolean(thread?.pinnedCommentBadgeRenderer || thread?.pinnedCommentBadge),
        replies: []
      };
      commentMap.set(id, record);
    } else if (parentId && !record.parentId) {
      record.parentId = parentId;
      record.level = 1;
    }

    record.author = author.displayName || properties.authorButtonA11y || record.author;
    record.authorUrl = getAuthorUrl(author) || record.authorUrl;
    record.channelId = author.channelId || record.channelId;
    record.publishedTime = properties.publishedTime || record.publishedTime;
    record.text = properties.content?.content ?? record.text;
    record.avatarUrl = author.avatarThumbnailUrl || record.avatarUrl;
    record.isVerified = Boolean(author.isVerified);
    record.isCreator = Boolean(author.isCreator);
    record.isPinned = record.isPinned || Boolean(thread?.pinnedCommentBadgeRenderer || thread?.pinnedCommentBadge);

    const likeText = toolbar.likeCountA11y || toolbar.likeCountNotliked || toolbar.likeCountLiked;
    record.likesText = likeText || record.likesText;
    const likes = parseNumber(likeText);
    if (likes !== null) record.likes = likes;

    const replyText = toolbar.replyCountA11y || '';
    const replyCount = parseNumber(toolbar.replyCount) ?? parseNumber(replyText) ?? countFromReplyRenderer(thread);
    if (replyCount !== null) record.replyCount = replyCount;
    record.replyCountText = replyText || (record.replyCount ? `${record.replyCount} replies` : '0 replies');

    if (parentId && record.level === 0) record.level = 1;
    if (properties.replyLevel !== undefined && properties.replyLevel !== null) {
      record.level = parentId ? Math.max(1, Number(properties.replyLevel) || 1) : Number(properties.replyLevel) || 0;
    }

    return record;
  }

  function continuationTokenFromItem(item) {
    const renderer = item?.continuationItemRenderer || item;
    const command = renderer?.continuationEndpoint?.continuationCommand ||
      renderer?.button?.buttonRenderer?.command?.continuationCommand ||
      renderer?.button?.buttonRenderer?.command?.command?.continuationCommand ||
      renderer?.buttonRenderer?.command?.continuationCommand ||
      renderer?.buttonRenderer?.command?.command?.continuationCommand ||
      renderer?.command?.continuationCommand ||
      renderer?.command?.command?.continuationCommand ||
      renderer?.continuationCommand;
    if (command?.token) return command.token;

    // Defensive fallback for schema variants where the command is nested elsewhere,
    // including a command attached directly to the "View replies" button.
    let found = '';
    walkObject(renderer, (node) => {
      if (!found && node?.continuationCommand?.token) found = node.continuationCommand.token;
    });
    return found;
  }

  function isReplyContinuation(token) {
    const decoded = decodeContinuation(token);
    return decoded.includes('comment-replies-item-') || decoded.includes('get_comment_with_replies_stream');
  }

  function isMainCommentsContinuation(token) {
    const decoded = decodeContinuation(token);
    return decoded.includes('get_ranked_streams') || decoded.includes('comments-section') || decoded.includes('get_comments');
  }

  function extractReplyParentId(token) {
    const decoded = decodeContinuation(token);
    const match = decoded.match(/comment-replies-item-([A-Za-z0-9._-]+)/);
    if (match?.[1]) return match[1];
    // Newer get_comment_with_replies_stream tokens embed the parent ID in the payload.
    const embeddedId = decoded.match(/(Ug[A-Za-z0-9._-]{10,}AaABAg)/);
    return embeddedId?.[1] || '';
  }

  function targetParentIdFromItem(item) {
    const target = item?.__replyParentId || item?._replyParentId ||
      item?.continuationItemRenderer?.targetId || item?.targetId || '';
    const text = String(target);
    const marker = 'comment-replies-item-';
    const index = text.indexOf(marker);
    return index >= 0 ? text.slice(index + marker.length) : text;
  }

  // A reply thread has two distinct API actions: the initial "View replies / N replies"
  // expansion and one or more subsequent "Show more replies" continuations. Keep the
  // parent ID from the enclosing commentRepliesRenderer so nested reply streams are not
  // accidentally attached to the top-level comment.
  function collectReplyContinuationJobs(response, fallbackParentId = '') {
    const jobs = [];
    const seen = new Set();

    const add = (token, scopedParentId, item, hasLocalScope = false) => {
      if (!token || !isReplyContinuation(token) || seen.has(token)) return;
      const parentId = targetParentIdFromItem(item) ||
        (hasLocalScope ? scopedParentId : '') ||
        extractReplyParentId(token) || scopedParentId || fallbackParentId;
      if (!parentId) return;
      seen.add(token);
      jobs.push({ token, parentId });
    };

    const visit = (value, inheritedParentId = '') => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (const child of value) visit(child, inheritedParentId);
        return;
      }

      let scopedParentId = inheritedParentId;
      let hasLocalScope = false;
      if (value.commentRepliesRenderer) {
        const targetId = targetParentIdFromItem(value.commentRepliesRenderer);
        if (targetId) {
          scopedParentId = targetId;
          hasLocalScope = true;
        }
      }

      if (value.continuationItemRenderer) {
        const wrapper = { continuationItemRenderer: value.continuationItemRenderer };
        add(continuationTokenFromItem(wrapper), scopedParentId, wrapper, hasLocalScope);
      }
      if (value.buttonRenderer) {
        const wrapper = { buttonRenderer: value.buttonRenderer };
        add(continuationTokenFromItem(wrapper), scopedParentId, wrapper, hasLocalScope);
      }
      if (value.continuationEndpoint || value.continuationCommand || value.command) {
        add(continuationTokenFromItem(value), scopedParentId, value, hasLocalScope);
      }

      for (const child of Object.values(value)) visit(child, scopedParentId);
    };

    visit(response, fallbackParentId);
    return jobs;
  }

  function getReplyItems(thread, expectedParentId) {
    const renderer = thread?.replies?.commentRepliesRenderer;
    if (!renderer) return [];
    const items = [];
    const seenObjects = new Set();
    const seenTokens = new Set();

    const pushItem = (item) => {
      if (!item || typeof item !== 'object') return;
      const hasContinuationShape = Boolean(
        item.continuationItemRenderer ||
        item.continuationEndpoint ||
        item.button?.buttonRenderer?.command?.continuationCommand ||
        item.button?.buttonRenderer?.command?.command?.continuationCommand ||
        item.buttonRenderer?.command?.continuationCommand ||
        item.buttonRenderer?.command?.command?.continuationCommand
      );
      const token = hasContinuationShape ? continuationTokenFromItem(item) : '';
      if (token) {
        if (seenTokens.has(token)) return;
        seenTokens.add(token);
      } else {
        if (seenObjects.has(item)) return;
        seenObjects.add(item);
      }
      items.push(item);
    };

    for (const key of ['subThreads', 'contents', 'items', 'continuationItems']) {
      const list = renderer[key];
      if (Array.isArray(list)) list.forEach(pushItem);
    }

    // Some builds attach the initial expansion command directly to viewReplies.buttonRenderer
    // rather than exposing it as a continuationItemRenderer. Capture both shapes.
    const directButton = renderer.viewReplies?.buttonRenderer;
    if (directButton) {
      const token = continuationTokenFromItem({ buttonRenderer: directButton });
      if (token && isReplyContinuation(token)) {
        const resolvedParentId = targetParentIdFromItem(renderer) || extractReplyParentId(token) || expectedParentId;
        if (!expectedParentId || !resolvedParentId || resolvedParentId === expectedParentId) {
          pushItem({ buttonRenderer: directButton, __replyParentId: resolvedParentId });
        }
      }
    }

    // Do not recursively scan descendants here: nested commentRepliesRenderer nodes
    // belong to child comments and are handled by their own parseThread call. The
    // response-level contextual scanner handles all continuation tokens with scope.

    return items;
  }

  function countReplies(comments) {
    let count = 0;
    const stack = [...comments];
    while (stack.length) {
      const item = stack.pop();
      const replies = Array.isArray(item.replies) ? item.replies : [];
      count += replies.length;
      stack.push(...replies);
    }
    return count;
  }

  function collectReplyCoverage(comments, replyPageDiagnostics = []) {
    // The count displayed on a comment's own "N replies" button refers to that
    // comment's immediate replies. Every nested comment must be checked separately;
    // comparing a root count with all descendants hides missing nested reply threads.
    const result = {
      incompleteThreads: 0,
      missingReplies: 0,
      checkedComments: 0,
      incompleteWithoutRequest: 0,
      missingWithoutRequest: 0,
      examples: []
    };
    const requestedParents = new Set((replyPageDiagnostics || []).map((item) => item.parentId).filter(Boolean));
    const stack = [...comments];
    while (stack.length) {
      const comment = stack.pop();
      if (!comment || typeof comment !== 'object') continue;
      const replies = Array.isArray(comment.replies) ? comment.replies : [];
      const expected = Number.isFinite(comment.replyCount) ? Math.max(0, comment.replyCount) : 0;
      const fetched = replies.length;
      result.checkedComments++;
      if (expected > fetched) {
        const missing = expected - fetched;
        const requestAttempted = requestedParents.has(comment.id);
        result.incompleteThreads++;
        result.missingReplies += missing;
        if (!requestAttempted) {
          result.incompleteWithoutRequest++;
          result.missingWithoutRequest += missing;
        }
        result.examples.push({
          commentId: comment.id,
          parentId: comment.parentId || null,
          level: comment.level || 0,
          author: comment.author,
          expectedDirectReplies: expected,
          fetchedDirectReplies: fetched,
          missingDirectReplies: missing,
          requestAttempted,
          commentUrl: comment.commentUrl
        });
      }
      stack.push(...replies);
    }
    result.examples.sort((a, b) => b.missingDirectReplies - a.missingDirectReplies);
    result.examples = result.examples.slice(0, 50);
    return result;
  }

  function buildResult(partial, flags = {}) {
    const repliesFetched = countReplies(partial.comments);
    const replyCoverage = partial.includeReplies
      ? collectReplyCoverage(partial.comments, partial.replyPageDiagnostics)
      : null;
    const warnings = [...(partial.warnings || [])];
    if (replyCoverage && replyCoverage.incompleteThreads > 0) {
      warnings.push(
        `Per-comment reply counts indicate ${replyCoverage.missingReplies.toLocaleString()} direct replies are still unaccounted for across ${replyCoverage.incompleteThreads.toLocaleString()} comment thread(s). ${replyCoverage.incompleteWithoutRequest.toLocaleString()} incomplete comments had no reply-page request recorded. Check summary.replyCoverageExamples and reply-page diagnostics.`
      );
    }
    if (flags.reason) warnings.push(`Extraction ended early: ${flags.reason}`);
    const complete = Boolean(flags.complete) && !flags.stoppedByUser && warnings.length === 0 &&
      Boolean(partial.topLevelExhausted) && !partial.maxReached &&
      (!replyCoverage || replyCoverage.incompleteThreads === 0) &&
      (partial.replyQueuePending || 0) === 0;

    return {
      video: partial.videoInfo,
      metadata: {
        capturedAt: new Date().toISOString(),
        source: 'YouTube internal web endpoint: /youtubei/v1/next',
        method: 'API pagination; the page is not scrolled',
        commentSort: 'The sort/order represented by the current YouTube watch page',
        commentsCountDisplayedByYouTube: partial.reportedCommentCount,
        replyConcurrency: partial.replyConcurrency
      },
      summary: {
        complete,
        stoppedByUser: Boolean(flags.stoppedByUser),
        topLevelCommentsFetched: partial.comments.length,
        repliesFetched,
        totalCommentRecordsFetched: partial.comments.length + repliesFetched,
        topLevelPagesFetched: partial.topLevelPages,
        topLevelExhausted: Boolean(partial.topLevelExhausted),
        replyRequestsFetched: partial.replyRequests,
        replyPagesCompleted: partial.replyPagesCompleted || 0,
        replyContinuationTokensQueued: partial.replyContinuationTokensQueued || 0,
        apiRequests: partial.apiRequests,
        replyConcurrency: partial.replyConcurrency,
        pendingReplyRequests: partial.replyQueuePending || 0,
        failedReplyRequests: (partial.failedReplyJobs || []).length,
        commentsCountDisplayedByYouTube: partial.reportedCommentCount,
        maxTopLevelComments: partial.maxComments,
        repliesIncluded: partial.includeReplies,
        incompleteReplyThreads: replyCoverage?.incompleteThreads ?? null,
        incompleteReplyComments: replyCoverage?.incompleteThreads ?? null,
        missingRepliesByTopLevelThread: replyCoverage?.missingReplies ?? null,
        missingDirectRepliesByComment: replyCoverage?.missingReplies ?? null,
        commentsCheckedForReplyCoverage: replyCoverage?.checkedComments ?? null,
        incompleteCommentsWithoutReplyRequest: replyCoverage?.incompleteWithoutRequest ?? null,
        missingRepliesWithoutReplyRequest: replyCoverage?.missingWithoutRequest ?? null,
        replyCountComparison: 'Each comment replyCount is compared with its immediate child replies; nested comments are checked independently.',
        replyCoverageExamples: replyCoverage?.examples ?? [],
        replyThreadDiscoveryDiagnostics: partial.replyThreadDiscoveryDiagnostics || [],
        replyPageDiagnostics: partial.replyPageDiagnostics || [],
        failedReplyExamples: (partial.failedReplyJobs || []).slice(0, 20),
        interruptionReason: flags.reason || null
      },
      comments: partial.comments,
      warnings
    };
  }

  async function runExtraction() {
    const videoId = getVideoId();
    if (!videoId) throw new Error('Could not find a video ID in the current YouTube URL.');

    state.statusText = 'Reading video configuration…';
    state.detail = 'No scrolling is used. Reading the watch-page data and continuation token.';
    publish();

    const bootstrap = readPageBootstrap();
    const initialToken = findInitialCommentsToken(bootstrap.initialData);
    if (!initialToken) {
      throw new Error('Could not find the comments-section API token. Make sure this is a normal YouTube watch page with comments enabled, then reload and retry.');
    }

    const videoDetails = bootstrap.playerResponse?.videoDetails || {};
    if (videoDetails.videoId && videoDetails.videoId !== videoId) {
      throw new Error('The YouTube tab changed videos without a full reload. Reload the current video page and start again.');
    }
    const metaTitle = document.querySelector('meta[property="og:title"]')?.content || document.title.replace(/\s+-\s+YouTube$/, '');
    const videoInfo = {
      id: videoId,
      title: videoDetails.title || metaTitle || '',
      channel: videoDetails.author || '',
      url: `https://www.youtube.com/watch?v=${videoId}`,
      durationSeconds: Number(videoDetails.lengthSeconds || 0) || null
    };

    const comments = [];
    const commentMap = new Map();
    const topLevelIds = new Set();
    const attachedChildren = new Map();
    const replyQueue = [];
    let replyQueueHead = 0;
    const seenTopTokens = new Set();
    const seenReplyTokens = new Set();
    const warnings = [];
    const failedReplyJobs = [];
    const replyPageDiagnostics = [];
    const replyThreadDiscoveryDiagnostics = [];
    const replyThreadDiscoverySeen = new Set();
    let topToken = initialToken;
    let topLevelPages = 0;
    let replyRequests = 0;
    let topLevelExhausted = false;
    let maxReached = false;
    let activeReplyWorkers = 0;
    let replyPagesCompleted = 0;
    let reportedCommentCount = null;
    const maxComments = state.options.maxComments;
    const includeReplies = state.options.includeReplies;
    const replyConcurrency = state.options.concurrency || 6;

    const partial = {
      videoInfo, comments, warnings, failedReplyJobs, replyPageDiagnostics, replyThreadDiscoveryDiagnostics,
      topLevelPages: 0, replyRequests: 0, replyPagesCompleted: 0, apiRequests: 0,
      topLevelExhausted: false, maxReached: false,
      replyQueuePending: 0, reportedCommentCount: null,
      maxComments, includeReplies, replyConcurrency
    };
    state.partial = partial;

    const queueReply = (token, parentId) => {
      if (!includeReplies || !token || !isReplyContinuation(token)) return;
      const resolvedParentId = parentId || extractReplyParentId(token);
      if (!resolvedParentId || seenReplyTokens.has(token)) return;
      seenReplyTokens.add(token);
      replyQueue.push({ token, parentId: resolvedParentId });
      partial.replyQueuePending = replyQueue.length - replyQueueHead;
      partial.replyContinuationTokensQueued = seenReplyTokens.size;
    };

    const queueReplyContinuationsFromResponse = (response, fallbackParentId = '') => {
      if (!includeReplies) return;
      for (const job of collectReplyContinuationJobs(response, fallbackParentId)) {
        queueReply(job.token, job.parentId);
      }
    };

    const attachReply = (parent, child) => {
      if (!parent || !child || parent.id === child.id) return;
      let childIds = attachedChildren.get(parent.id);
      if (!childIds) {
        childIds = new Set(parent.replies.map((item) => item.id));
        attachedChildren.set(parent.id, childIds);
      }
      if (!childIds.has(child.id)) {
        childIds.add(child.id);
        parent.replies.push(child);
      }
      if (!child.parentId) child.parentId = parent.id;
      if (!child.level || child.level < 1) child.level = parent.level + 1;
    };

    const rootCommentIdFor = (commentId) => {
      let current = commentMap.get(commentId);
      let guard = 0;
      while (current?.parentId && guard++ < 100) {
        const parent = commentMap.get(current.parentId);
        if (!parent) break;
        current = parent;
      }
      return current?.id || commentId;
    };

    const parseThread = (thread, parentId, entities) => {
      const record = buildCommentRecord(thread, parentId, entities, videoId, commentMap);
      if (!record) return null;
      if (!parentId) {
        if (!topLevelIds.has(record.id)) {
          topLevelIds.add(record.id);
          comments.push(record);
        }
      } else if (!record.parentId) {
        record.parentId = parentId;
      }

      if (includeReplies) {
        const replyRenderer = thread?.replies?.commentRepliesRenderer || null;
        const replyItems = getReplyItems(thread, record.id);
        if (record.replyCount > 0 && !replyThreadDiscoverySeen.has(record.id)) {
          replyThreadDiscoverySeen.add(record.id);
          const discovered = collectReplyContinuationJobs(
            replyRenderer ? { commentRepliesRenderer: replyRenderer } : {},
            record.id
          );
          replyThreadDiscoveryDiagnostics.push({
            commentId: record.id,
            parentId: record.parentId || null,
            level: record.level || 0,
            author: record.author,
            expectedDirectReplies: record.replyCount,
            hasReplyRenderer: Boolean(replyRenderer),
            hasViewRepliesButton: Boolean(replyRenderer?.viewReplies?.buttonRenderer),
            inlineReplyThreads: replyItems.filter((item) => Boolean(item?.commentThreadRenderer || item?.commentViewModel)).length,
            continuationTokensFound: discovered.length,
            continuationParentIds: [...new Set(discovered.map((job) => job.parentId))]
          });
        }

        for (const subThread of replyItems) {
          const childThread = subThread?.commentThreadRenderer ||
            (subThread?.commentViewModel ? subThread : null);
          if (childThread) {
            const child = parseThread(childThread, record.id, entities);
            attachReply(record, child);
          } else {
            const token = continuationTokenFromItem(subThread);
            if (token) queueReply(token, targetParentIdFromItem(subThread) || record.id);
          }
        }
      }
      return record;
    };

    const apiUrl = `https://www.youtube.com/youtubei/v1/next?key=${encodeURIComponent(bootstrap.apiKey)}&prettyPrint=false`;
    const apiContext = JSON.parse(JSON.stringify(bootstrap.context));
    if (apiContext.client) apiContext.client.originalUrl = location.href;
    const headers = {
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': '1'
    };
    if (bootstrap.clientVersion) headers['X-YouTube-Client-Version'] = bootstrap.clientVersion;
    if (bootstrap.visitorData) headers['X-Goog-Visitor-Id'] = bootstrap.visitorData;

    const waitForThrottle = async () => {
      while (!state.cancelled && Date.now() < state.throttleUntil) {
        await wait(Math.min(500, Math.max(50, state.throttleUntil - Date.now())));
      }
      if (state.cancelled) throw new Error('Extraction stopped by user.');
    };

    async function fetchNext(token, phaseLabel) {
      if (state.cancelled) throw new Error('Extraction stopped by user.');
      const body = JSON.stringify({ context: apiContext, continuation: token });
      let attempt = 0;
      while (true) {
        if (state.cancelled) throw new Error('Extraction stopped by user.');
        await waitForThrottle();
        attempt++;
        const controller = new AbortController();
        state.abortControllers.add(controller);
        state.apiRequests++;
        partial.apiRequests = state.apiRequests;
        if (state.apiRequests % 5 === 1) publish();
        let response;
        try {
          response = await fetch(apiUrl, {
            method: 'POST',
            credentials: 'include',
            headers,
            body,
            signal: controller.signal
          });
        } catch (error) {
          if (state.cancelled || error?.name === 'AbortError') throw new Error('Extraction stopped by user.');
          if (attempt < 4) {
            const delay = Math.min(5000, 400 * Math.pow(2, attempt - 1));
            state.statusText = `${phaseLabel}: retrying connection…`;
            state.detail = `Temporary network error. Retry ${attempt} of 3 in ${Math.ceil(delay / 1000)}s.`;
            publish();
            await wait(delay);
            continue;
          }
          throw new Error(`YouTube API network request failed after retries: ${error.message || error}`);
        } finally {
          state.abortControllers.delete(controller);
        }

        if (response.status === 429 || response.status >= 500) {
          if (attempt < 5) {
            const retryHeader = response.headers.get('Retry-After');
            const retrySeconds = Number(retryHeader);
            const delay = Number.isFinite(retrySeconds) && retrySeconds > 0
              ? Math.min(60000, retrySeconds * 1000)
              : Math.min(30000, 700 * Math.pow(2, attempt - 1));
            state.throttleUntil = Math.max(state.throttleUntil, Date.now() + delay);
            state.statusText = `${phaseLabel}: temporary YouTube limit…`;
            state.detail = `YouTube returned HTTP ${response.status}. Pausing requests for ${Math.ceil(delay / 1000)}s, then retrying.`;
            publish();
            await wait(delay);
            continue;
          }
          throw new Error(`YouTube returned HTTP ${response.status} after retries. The partial data will be saved.`);
        }

        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new Error(`YouTube API returned HTTP ${response.status}${text ? `: ${text.slice(0, 240)}` : ''}`);
        }

        const data = await response.json();
        if (data?.error) {
          const apiMessage = data.error.message || data.error.status || 'Unknown API error';
          throw new Error(`YouTube API error: ${apiMessage}`);
        }
        return data;
      }
    }

    function syncPartial() {
      state.topLevelComments = comments.length;
      state.replies = Math.max(0, commentMap.size - comments.length);
      partial.topLevelPages = topLevelPages;
      partial.replyRequests = replyRequests;
      partial.replyPagesCompleted = replyPagesCompleted;
      partial.apiRequests = state.apiRequests;
      partial.topLevelExhausted = topLevelExhausted;
      partial.maxReached = maxReached;
      partial.replyQueuePending = Math.max(0, replyQueue.length - replyQueueHead);
      partial.reportedCommentCount = reportedCommentCount;
    }

    function updateProgress(phase) {
      syncPartial();
      if (phase === 'top') {
        const denominator = reportedCommentCount || 0;
        const topProgress = denominator
          ? Math.min(48, comments.length / denominator * 48)
          : Math.min(45, topLevelPages * 0.6);
        state.progressPercent = Math.max(state.progressPercent, topProgress);
        state.statusText = `Fetching main comments — page ${topLevelPages}`;
        state.detail = `${comments.length.toLocaleString()} main comments + ${state.replies.toLocaleString()} replies collected; ${replyQueue.length - replyQueueHead} reply page(s) queued; ${activeReplyWorkers} worker(s) active.`;
      } else {
        const pending = Math.max(0, replyQueue.length - replyQueueHead);
        const completedRatio = replyRequests / Math.max(1, replyRequests + pending + activeReplyWorkers);
        const replyProgress = Math.min(99, 50 + completedRatio * 48);
        state.progressPercent = Math.max(state.progressPercent, replyProgress);
        state.statusText = replyProducerDone
          ? `Fetching replies — ${replyPagesCompleted.toLocaleString()} page(s) completed`
          : `Fetching comments and replies — ${replyPagesCompleted.toLocaleString()} reply page(s) completed`;
        state.detail = `${comments.length.toLocaleString()} main comments + ${state.replies.toLocaleString()} replies; ${pending.toLocaleString()} reply page(s) queued; ${activeReplyWorkers} worker(s) active.`;
      }
      publish();
    }

    // Reply workers run while top-level pagination is still collecting threads.
    // This overlaps the sequential main-comment stream with bounded reply requests.
    let replyProducerDone = false;

    async function replyWorker() {
      while (!state.cancelled) {
        if (replyQueueHead >= replyQueue.length) {
          if (replyProducerDone && activeReplyWorkers === 0) return;
          await wait(15);
          continue;
        }

        const job = replyQueue[replyQueueHead++];
        activeReplyWorkers++;
        replyRequests++;
        syncPartial();

        const recordsBefore = commentMap.size;
        const continuationsBefore = seenReplyTokens.size;
        const rootCommentId = rootCommentIdFor(job.parentId);

        try {
          const response = await fetchNext(job.token, 'Replies');
          const entities = findEntityPayloads(response);
          const items = getActionItems(response);
          const parent = commentMap.get(job.parentId);
          let receivedThreads = 0;

          for (const item of items) {
            if (item?.commentThreadRenderer) {
              const child = parseThread(item.commentThreadRenderer, job.parentId, entities);
              attachReply(parent, child);
              if (child) receivedThreads++;
            } else {
              const token = continuationTokenFromItem(item);
              if (token && isReplyContinuation(token)) {
                queueReply(token, targetParentIdFromItem(item) || extractReplyParentId(token) || job.parentId);
              } else if (token) {
                warnings.push(`Unrecognized continuation token in reply stream for ${job.parentId}; it was not followed.`);
              }
            }
          }

          // Discover initial reply expansions and all "Show more replies" tokens
          // only after records from this page have been created in commentMap.
          queueReplyContinuationsFromResponse(response, job.parentId);

          if (!items.length) {
            warnings.push(`Reply request for ${job.parentId} returned no comment items.`);
          } else if (!receivedThreads && !items.some((item) => continuationTokenFromItem(item))) {
            warnings.push(`Reply request for ${job.parentId} returned no recognizable reply continuation or comment.`);
          }
          replyPagesCompleted++;
          replyPageDiagnostics.push({
            parentId: job.parentId,
            rootCommentId,
            responseItems: items.length,
            commentThreadsReturned: receivedThreads,
            newCommentRecords: commentMap.size - recordsBefore,
            newContinuationTokensQueued: seenReplyTokens.size - continuationsBefore
          });
        } catch (error) {
          if (state.cancelled) break;
          const failure = { parentId: job.parentId, error: error.message || String(error) };
          failedReplyJobs.push(failure);
          warnings.push(`Could not load a reply page for comment ${job.parentId}: ${failure.error}`);
        } finally {
          activeReplyWorkers--;
          syncPartial();
          if (replyRequests % 4 === 0 || (replyProducerDone && replyQueueHead >= replyQueue.length && activeReplyWorkers === 0)) {
            updateProgress('replies');
          }
        }
      }
    }

    const replyWorkersPromise = includeReplies
      ? Promise.all(Array.from({ length: replyConcurrency }, () => replyWorker()))
      : Promise.resolve();

    // Main-comment pagination remains sequential because each page supplies the next token.
    let mainPaginationError = null;
    try {
      while (topToken && !state.cancelled) {
        if (seenTopTokens.has(topToken)) {
          warnings.push('A repeated top-level continuation token was returned; pagination was stopped to prevent a loop.');
          topLevelExhausted = false;
          break;
        }
        seenTopTokens.add(topToken);
        topLevelPages++;
        state.statusText = `Fetching main comments — page ${topLevelPages}`;
        state.detail = 'Requesting the next comment page directly from YouTube.';
        publish();

        let response;
        try {
          response = await fetchNext(topToken, 'Main comments');
        } catch (error) {
          if (state.cancelled) break;
          throw error;
        }
        const reported = extractCountFromHeader(response);
        if (reported !== null) {
          reportedCommentCount = reported;
          state.reportedCommentCount = reported;
        }
        const entities = findEntityPayloads(response);
        const items = getActionItems(response);
        const previousTopCount = comments.length;
        let nextTop = null;
        if (!items.length) {
          warnings.push(`YouTube returned no recognizable continuation items on main-comment page ${topLevelPages}; pagination cannot be verified.`);
          topLevelExhausted = false;
          topToken = null;
          syncPartial();
          break;
        }

        for (const item of items) {
          if (item?.commentThreadRenderer) {
            if (!maxComments || comments.length < maxComments) parseThread(item.commentThreadRenderer, null, entities);
            else maxReached = true;
          } else {
            const token = continuationTokenFromItem(item);
            if (!token) continue;
            if (isReplyContinuation(token)) {
              queueReply(token, targetParentIdFromItem(item) || extractReplyParentId(token));
            } else if (isMainCommentsContinuation(token)) {
              nextTop = token;
            } else {
              warnings.push(`Unrecognized continuation token in main-comment page ${topLevelPages}; pagination may be incomplete.`);
            }
          }
        }

        queueReplyContinuationsFromResponse(response);

        if (comments.length === previousTopCount && items.some((item) => item?.commentThreadRenderer)) {
          warnings.push(`Main-comment page ${topLevelPages} contained comment threads but no new parseable top-level comments.`);
        }
        updateProgress('top');
        if (maxComments && comments.length >= maxComments) {
          maxReached = true;
          topToken = null;
          break;
        }
        topToken = nextTop;
        if (!topToken) topLevelExhausted = true;
      }
    } catch (error) {
      mainPaginationError = error;
    } finally {
      replyProducerDone = true;
    }

    if (includeReplies) await replyWorkersPromise;
    if (mainPaginationError) throw mainPaginationError;

    syncPartial();
    const result = buildResult(partial, {
      complete: topLevelExhausted && !maxReached && !state.cancelled,
      stoppedByUser: state.cancelled
    });
    state.result = result;
    state.running = false;
    state.abortControllers.clear();
    state.progressPercent = state.cancelled ? Math.min(99, state.progressPercent) : 100;
    state.statusText = result.summary.complete ? 'Extraction finished' : (state.cancelled ? 'Stopped — partial export ready' : 'Finished with warnings');
    const coverageDetail = result.summary.incompleteReplyThreads
      ? ` ${result.summary.missingDirectRepliesByComment.toLocaleString()} direct replies remain unaccounted for across ${result.summary.incompleteReplyThreads.toLocaleString()} comment thread(s); ${result.summary.incompleteCommentsWithoutReplyRequest.toLocaleString()} incomplete thread(s) had no reply-page request.`
      : '';
    state.detail = `${result.summary.topLevelCommentsFetched.toLocaleString()} main comments + ${result.summary.repliesFetched.toLocaleString()} replies = ${result.summary.totalCommentRecordsFetched.toLocaleString()} records.${coverageDetail} ${result.summary.complete ? 'All detected pages were exhausted.' : 'Review the summary and warnings; YouTube may withhold unavailable comments.'}`;
    state.message = result.summary.complete
      ? 'Extraction finished. Your selected file is being downloaded.'
      : (state.cancelled ? 'Partial export created and downloaded. You can continue later with a fresh run.' : 'Export created with warnings. The JSON includes pagination and reply-coverage diagnostics.');
    state.partial = null;
    publish();

    try {
      downloadFormat(state.options.format);
    } catch (error) {
      state.message = `Extraction finished, but automatic download failed: ${error.message || error}. Use the download buttons.`;
      publish();
    }
  }

  function finishWithError(error) {
    const message = error?.message || String(error);
    state.running = false;
    for (const controller of state.abortControllers) controller.abort();
    state.abortControllers.clear();

    if (state.partial && !state.result) {
      const partial = state.partial;
      state.topLevelComments = partial.comments.length;
      state.replies = countReplies(partial.comments);
      state.result = buildResult(partial, {
        complete: false,
        stoppedByUser: state.cancelled,
        reason: message
      });
      state.partial = null;
      state.statusText = state.cancelled ? 'Stopped — partial export ready' : 'Interrupted — partial export ready';
      state.message = 'The extraction did not finish, but the comments already collected have been saved automatically. Check the JSON summary for the interruption reason.';
      state.error = state.cancelled ? '' : message;
      try {
        downloadFormat(state.options?.format || 'json');
      } catch (downloadError) {
        state.message = `Partial data is still in this tab, but automatic download failed: ${downloadError.message || downloadError}. Use the download buttons.`;
      }
    } else if (state.cancelled || /stopped by user/i.test(message)) {
      state.statusText = 'Stopped';
      state.message = 'Extraction was stopped before any export data was available.';
    } else {
      state.statusText = 'Extraction failed';
      state.error = message;
      state.message = '';
    }
    state.detail = `${state.topLevelComments.toLocaleString()} main comments and ${state.replies.toLocaleString()} replies collected so far.`;
    publish();
  }

  function flattenComments(comments, parentId = '', level = 0, output = []) {
    for (const comment of comments || []) {
      output.push({ ...comment, parentId: comment.parentId || parentId || '', level: Number(comment.level ?? level) || 0 });
      flattenComments(comment.replies || [], comment.id, level + 1, output);
    }
    return output;
  }

  function csvEscape(value) {
    const text = value === null || value === undefined ? '' : String(value);
    return `"${text.replace(/"/g, '""')}"`;
  }

  function makeCsv(result) {
    const headers = [
      'level', 'parentCommentId', 'commentId', 'author', 'authorUrl', 'channelId', 'avatarUrl',
      'publishedTime', 'likes', 'likesText', 'replyCount', 'replyCountText', 'isVerified', 'isCreator', 'isPinned',
      'text', 'commentUrl'
    ];
    const rows = [headers.map(csvEscape).join(',')];
    for (const c of flattenComments(result.comments)) {
      rows.push([
        c.level, c.parentId, c.id, c.author, c.authorUrl, c.channelId, c.avatarUrl,
        c.publishedTime, c.likes ?? '', c.likesText || '', c.replyCount ?? 0, c.replyCountText || '',
        c.isVerified, c.isCreator, c.isPinned, c.text, c.commentUrl
      ].map(csvEscape).join(','));
    }
    return '\uFEFF' + rows.join('\r\n');
  }

  function makeTxt(result) {
    const lines = [];
    lines.push(`VIDEO: ${result.video.title}`);
    lines.push(`VIDEO URL: ${result.video.url}`);
    lines.push(`VIDEO ID: ${result.video.id}`);
    lines.push(`CHANNEL: ${result.video.channel || ''}`);
    lines.push(`YOUTUBE COMMENT COUNT DISPLAYED: ${result.summary.commentsCountDisplayedByYouTube ?? 'unknown'}`);
    lines.push(`EXTRACTED: ${result.metadata.capturedAt}`);
    lines.push(`MAIN COMMENTS: ${result.summary.topLevelCommentsFetched}`);
    lines.push(`REPLIES: ${result.summary.repliesFetched}`);
    lines.push(`TOTAL RECORDS: ${result.summary.totalCommentRecordsFetched}`);
    lines.push(`COMPLETE: ${result.summary.complete ? 'YES' : 'NO / PARTIAL'}`);
    lines.push('');

    function write(items, depth) {
      for (let i = 0; i < (items || []).length; i++) {
        const c = items[i];
        const indent = '  '.repeat(depth);
        lines.push(`${indent}${depth === 0 ? `COMMENT ${i + 1}` : 'REPLY'} | ${c.author || 'Unknown author'}`);
        lines.push(`${indent}Published: ${c.publishedTime || 'Unknown'}`);
        lines.push(`${indent}Likes: ${(c.likesText || c.likes) ?? 'Unknown'} | Replies: ${(c.replyCountText || c.replyCount) ?? 0}`);
        lines.push(`${indent}Author profile: ${c.authorUrl || 'Unknown'}`);
        lines.push(`${indent}Channel ID: ${c.channelId || 'Unknown'}`);
        lines.push(`${indent}Avatar: ${c.avatarUrl || 'Unknown'}`);
        lines.push(`${indent}Flags: verified=${Boolean(c.isVerified)}, creator=${Boolean(c.isCreator)}, pinned=${Boolean(c.isPinned)}`);
        if (c.parentId) lines.push(`${indent}Parent comment ID: ${c.parentId}`);
        lines.push(`${indent}Comment link: ${c.commentUrl}`);
        lines.push(`${indent}Comment ID: ${c.id}`);
        lines.push(`${indent}Text: ${c.text || ''}`);
        lines.push('');
        if (c.replies?.length) write(c.replies, depth + 1);
      }
    }
    write(result.comments, 0);
    if (result.warnings?.length) {
      lines.push('WARNINGS');
      for (const warning of result.warnings) lines.push(`- ${warning}`);
    }
    return lines.join('\r\n');
  }

  function downloadFormat(format) {
    if (!state.result) throw new Error('No extraction data is available.');
    let content;
    let mime;
    if (format === 'csv') {
      content = makeCsv(state.result);
      mime = 'text/csv;charset=utf-8';
    } else if (format === 'txt') {
      content = makeTxt(state.result);
      mime = 'text/plain;charset=utf-8';
    } else {
      content = JSON.stringify(state.result, null, 2);
      mime = 'application/json;charset=utf-8';
      format = 'json';
    }

    const videoId = state.result.video.id || 'video';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
    const filename = `youtube-comments-${videoId}-${stamp}.${format}`;
    const blob = new Blob([content], { type: mime });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.style.display = 'none';
    (document.body || document.documentElement).appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
  }
})();
