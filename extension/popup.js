const el = (id) => document.getElementById(id);
let activeTabId = null;
let refreshTimer = null;

function setMessage(text, isError = false) {
  const node = el('message');
  node.textContent = text || '';
  node.classList.toggle('error', Boolean(isError));
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString();
}

function renderState(s) {
  if (!s) return;
  el('statusText').textContent = s.statusText || (s.running ? 'Working…' : 'Ready');
  const pct = Math.max(0, Math.min(100, Number(s.progressPercent || 0)));
  el('percentText').textContent = `${Math.round(pct)}%`;
  el('progressBar').style.width = `${pct}%`;
  el('mainCount').textContent = formatNumber(s.topLevelComments || 0);
  el('replyCount').textContent = formatNumber(s.replies || 0);
  el('requestCount').textContent = formatNumber(s.apiRequests || 0);
  el('reportedCount').textContent = `YouTube displayed count (may include replies): ${s.reportedCommentCount == null ? '—' : formatNumber(s.reportedCommentCount)}`;
  el('detailText').textContent = s.detail || 'No extraction has started.';
  el('startBtn').disabled = Boolean(s.running) || !activeTabId;
  el('stopBtn').disabled = !s.running;
  el('downloadSection').classList.toggle('hidden', !s.hasResult);
  if (s.error) setMessage(s.error, true);
  else if (s.message) setMessage(s.message, false);
}

async function sendToTab(message) {
  if (!activeTabId) throw new Error('Open a YouTube video page first.');
  return await chrome.tabs.sendMessage(activeTabId, message);
}

async function loadActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  const url = tab?.url || '';
  if (!/^https:\/\/www\.youtube\.com\/watch\?/.test(url)) {
    el('videoTitle').textContent = 'Open a YouTube video page first';
    el('videoId').textContent = 'The extension works on youtube.com/watch pages.';
    el('startBtn').disabled = true;
    el('stopBtn').disabled = true;
    return;
  }
  const u = new URL(url);
  el('videoId').textContent = `Video ID: ${u.searchParams.get('v') || 'unknown'}`;
  el('videoTitle').textContent = tab.title?.replace(/\s+-\s+YouTube$/, '') || 'YouTube video';
  try {
    const status = await sendToTab({ type: 'YTCE_GET_STATUS' });
    renderState(status);
  } catch (err) {
    el('videoTitle').textContent = 'Reload this YouTube tab once';
    el('videoId').textContent = 'The extension content script is not available on this page yet.';
    el('startBtn').disabled = true;
    setMessage('After installing the extension, reload the YouTube video tab and reopen this popup.', true);
  }
}

el('startBtn').addEventListener('click', async () => {
  setMessage('Starting API extraction…');
  const rawLimit = el('maxComments').value.trim();
  const maxComments = rawLimit ? Math.max(1, parseInt(rawLimit, 10) || 1) : null;
  try {
    const response = await sendToTab({
      type: 'YTCE_START',
      options: {
        format: el('format').value,
        includeReplies: el('includeReplies').checked,
        maxComments,
        concurrency: parseInt(el('concurrency').value, 10) || 6
      }
    });
    if (!response?.ok) throw new Error(response?.error || 'Could not start extraction.');
    renderState(response.state);
    setMessage('Extraction started. You can leave this popup open or reopen it to check progress.');
  } catch (err) {
    setMessage(err.message || String(err), true);
  }
});

el('stopBtn').addEventListener('click', async () => {
  try {
    const response = await sendToTab({ type: 'YTCE_STOP' });
    renderState(response?.state);
    setMessage('Stop requested. The current API request will finish or be cancelled.');
  } catch (err) {
    setMessage(err.message || String(err), true);
  }
});

document.querySelectorAll('[data-download]').forEach((button) => {
  button.addEventListener('click', async () => {
    try {
      const format = button.dataset.download;
      const response = await sendToTab({ type: 'YTCE_DOWNLOAD', format });
      if (!response?.ok) throw new Error(response?.error || 'Download failed.');
      setMessage(`Preparing ${format.toUpperCase()} download…`);
    } catch (err) {
      setMessage(err.message || String(err), true);
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === 'YTCE_PROGRESS' && sender?.tab?.id === activeTabId) {
    renderState(message.state);
  }
});

loadActiveTab();
refreshTimer = setInterval(async () => {
  if (!activeTabId) return;
  try {
    const state = await sendToTab({ type: 'YTCE_GET_STATUS' });
    renderState(state);
  } catch (_) {
    // The tab may have navigated away or been closed.
  }
}, 1200);

window.addEventListener('unload', () => {
  if (refreshTimer) clearInterval(refreshTimer);
});
