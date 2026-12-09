'use strict';

const VERSION = '2.5.2';
const BUBBLE_KEY = 'airsignBubbleState';
const RESTORE_KEY = 'airsignRestorePending';
const PAUSED_KEY = 'airsignPausedSites';
const OFFSCREEN_URL = 'offscreen.html';
const SANDBOX_PATH = 'sandbox.html';

let cachedBubble;
let pausedSites = new Set();
let pausedRevision = 0;
let bubblePauseTimer = 0;
let bubbleVisibility = 0;

function configureSidePanel() {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.warn('AirSign side panel setup failed:', error));
}

chrome.runtime.onInstalled.addListener(async ({ reason } = {}) => {
  configureSidePanel();
  try {
    if (reason !== 'install') {
      // A new version closes the offscreen tracker Chrome kept from the last
      // one. The bubble itself stays where it is: it is rendered by the page,
      // the page hands it back on the next frame, and tearing it down here
      // would take the camera away from a session that is still running.
      if (await hasOffscreen()) await closeOffscreen();
      // The tracker that just went away was not paused by the user, and no tab
      // will hide and show again to wake the next one, so the page is asked to
      // bring the camera back on the bubble it still has.
      const live = await getBubble();
      if (live && !live.paused) {
        // The page brings the bubble back from the copy it keeps in the store:
        // the one Chrome injected is gone with the update.
        if (!live.shown) {
          await sendToPage(live, { type: 'AIRSIGN_BUBBLE_RESTORE' });
          await markBubbleShown(live, true);
        }
        sendToPage(live, { type: 'AIRSIGN_BUBBLE_REVIVE' });
      }
      return;
    }
    await chrome.storage.session.remove([BUBBLE_KEY, RESTORE_KEY]);
    cachedBubble = undefined;
  } catch (_) {}
});
chrome.runtime.onStartup.addListener(configureSidePanel);
configureSidePanel();

function explain(error) {
  if (!error) return 'Unknown error';
  return error.message || String(error);
}

function isWebUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function isSandboxUrl(url) {
  return typeof url === 'string' && url.startsWith(chrome.runtime.getURL(SANDBOX_PATH));
}

function siteOrigin(url) {
  if (!isWebUrl(url)) return null;
  try {
    return new URL(url).origin;
  } catch (_) {
    return null;
  }
}

function siteHost(url) {
  const origin = siteOrigin(url);
  if (!origin) return 'this site';
  try {
    return new URL(origin).host.replace(/^www\./, '');
  } catch (_) {
    return origin;
  }
}

function isPausedUrl(url) {
  const origin = siteOrigin(url);
  return Boolean(origin && pausedSites.has(origin));
}

function normalizePausedSites(value) {
  const sites = new Set();
  if (!Array.isArray(value)) return sites;
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    try {
      const url = new URL(entry);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === entry) {
        sites.add(entry);
      }
    } catch (_) {}
  }
  return sites;
}

async function loadPausedSites() {
  const revision = pausedRevision;
  try {
    const stored = await chrome.storage.local.get(PAUSED_KEY);
    if (revision !== pausedRevision) return;
    pausedSites = normalizePausedSites(stored && stored[PAUSED_KEY]);
  } catch (_) {
    if (revision === pausedRevision) pausedSites = new Set();
  }
}

function pausedStatusMessage(url) {
  return `Paused on ${siteHost(url)}. Open the panel to resume.`;
}

async function syncBubblePause() {
  await pausedReady;
  const state = await getBubble();
  if (!state || state.kind !== 'web') return;
  const paused = isPausedUrl(state.url);
  if (paused === Boolean(state.paused)) return;
  state.paused = paused;
  await setBubble(state);
  if (paused) {
    await sendToPage(state, { type: 'AIRSIGN_BUBBLE_STATUS', state: 'paused', message: pausedStatusMessage(state.url) });
  } else {
    await sendToPage(state, { type: 'AIRSIGN_BUBBLE_SHOW' });
    await sendToPage(state, { type: 'AIRSIGN_BUBBLE_STATUS', state: 'live' });
  }
}

const pausedReady = loadPausedSites();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[PAUSED_KEY]) return;
  pausedRevision += 1;
  pausedSites = normalizePausedSites(changes[PAUSED_KEY].newValue);
  syncBubblePause();
});

async function getBubble() {
  if (cachedBubble !== undefined) return cachedBubble;
  try {
    const stored = await chrome.storage.session.get(BUBBLE_KEY);
    cachedBubble = stored && stored[BUBBLE_KEY] ? stored[BUBBLE_KEY] : null;
  } catch (_) {
    cachedBubble = null;
  }
  return cachedBubble;
}

async function setBubble(value) {
  cachedBubble = value || null;
  try {
    if (value) await chrome.storage.session.set({ [BUBBLE_KEY]: value });
    else await chrome.storage.session.remove(BUBBLE_KEY);
  } catch (_) {}
}

async function isBubbleShown() {
  const state = await getBubble();
  return Boolean(state && state.shown);
}

async function setRestorePending(value) {
  try {
    if (value) await chrome.storage.session.set({ [RESTORE_KEY]: true });
    else await chrome.storage.session.remove(RESTORE_KEY);
  } catch (_) {}
}

async function getRestorePending() {
  try {
    const stored = await chrome.storage.session.get(RESTORE_KEY);
    return Boolean(stored && stored[RESTORE_KEY]);
  } catch (_) {
    return false;
  }
}

function setBadge(text) {
  chrome.action.setBadgeText({ text }).catch(() => {});
  if (text) chrome.action.setBadgeBackgroundColor({ color: '#10b981' }).catch(() => {});
}

async function hasOffscreen() {
  try {
    return Boolean(chrome.offscreen && chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument());
  } catch (_) {
    return false;
  }
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: 'AirSign keeps camera-based hand tracking running while the side panel is minimized to the in-page camera bubble.'
  });
}

async function startOffscreen(settings) {
  await ensureOffscreen();
  let lastError = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    let reply = null;
    try {
      reply = await chrome.runtime.sendMessage({
        type: 'AIRSIGN_OFFSCREEN_START',
        settings: settings || {}
      });
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 120));
      continue;
    }
    if (reply && reply.ok) return;
    if (reply && reply.error) throw new Error(reply.error);
    lastError = new Error('The background tracker is still starting.');
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw lastError || new Error('The background tracker did not start.');
}

async function stopOffscreen() {
  clearTimeout(bubblePauseTimer);
  bubblePauseTimer = 0;
  if (!(await hasOffscreen())) return;
  try {
    await chrome.runtime.sendMessage({ type: 'AIRSIGN_OFFSCREEN_STOP' });
  } catch (_) {}
  try {
    await chrome.offscreen.closeDocument();
  } catch (_) {}
}

async function sendToPage(state, message) {
  if (!state) return;
  try {
    if (state.kind === 'sandbox') {
      await chrome.runtime.sendMessage(message);
    } else {
      await chrome.tabs.sendMessage(state.tabId, message);
    }
  } catch (_) {}
}

async function ensureBubbleScripts(state) {
  if (!state || state.kind === 'sandbox') return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: state.tabId },
      files: ['content.js', 'bubble.js']
    });
  } catch (error) {
    throw new Error('This page cannot host the AirSign bubble. Switch to a normal http:// or https:// page.');
  }
}

// Remembers that the page is showing the bubble, so a document that comes back
// through its page bridge can ask for the bubble without asking for a reload.
async function markBubbleShown(state, shown) {
  if (!state) return;
  const current = await getBubble();
  if (!current || current.tabId !== state.tabId) return;
  if (Boolean(current.shown) === shown) return;
  await setBubble({ ...current, shown });
}

// The page reports its own URL as it navigates. Holding the pause sites to the
// page means a navigation is never judged against the address the tab had a
// moment ago.
async function setPageUrl(tabId, url) {
  await pausedReady;
  if (!isWebUrl(url)) return;
  const state = await getBubble();
  if (!state || state.kind !== 'web' || state.tabId !== tabId) return;
  const paused = isPausedUrl(url);
  if (state.url === url && Boolean(state.paused) === paused) return;
  // A new address is a new document, and the bubble on the old one went with
  // it; the new document asks for it again through a bubble hello.
  const current = await chrome.tabs.get(tabId).catch(() => null);
  const loading = Boolean(current && current.status === 'loading');
  await setBubble({ ...state, url, paused, shown: loading ? false : state.shown });
}

// One bubble, one path: the page is given the scripts it needs, told to show
// the bubble, and told what state to show, in that order.
async function showBubble(state, { inject = true, status = 'live', message = '' } = {}) {
  await markBubbleShown(state, false);
  if (inject) await ensureBubbleScripts(state);
  await sendToPage(state, { type: 'AIRSIGN_BUBBLE_SHOW' });
  await markBubbleShown(state, true);
  if (status) await sendToPage(state, { type: 'AIRSIGN_BUBBLE_STATUS', state: status, message });
}

async function idleOffscreen() {
  if (!(await hasOffscreen())) return false;
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'AIRSIGN_OFFSCREEN_IDLE' });
    return Boolean(reply && reply.ok && reply.idle);
  } catch (_) {
    return false;
  }
}

// A reload can wipe the bubble off the page without the bubble state changing,
// leaving the tracker "live" while nothing is rendered. The page that comes
// back announces itself through the page bridge (AIRSIGN_PAGE_READY), or the
// bubble asks through AIRSIGN_BUBBLE_HELLO, and the bubble is put back on the
// page once. A page that still shows it is left alone, so the per-frame traffic
// never re-injects scripts.
async function recoverBubbleForPage(tabId) {
  const state = await getBubble();
  if (!state || state.kind !== 'web' || state.tabId !== tabId || (await isBubbleShown())) return;
  const paused = state.paused || isPausedUrl(state.url);
  try {
    await showBubble(state, paused
      ? { status: 'paused', message: pausedStatusMessage(state.url) }
      : { status: 'live' });
  } catch (_) {}
}

// Injected page scripts (content.js and bubble.js) are registered with
// chrome.scripting, which Chrome forgets when the extension is reloaded. A
// frame that nobody answers means the page lost its bridge, so both scripts go
// on again and the frame is resent.
async function reinjectBubbleScripts(state) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId: state.tabId },
      files: ['content.js', 'bubble.js']
    });
    // The bubble that just started answers with its own handshake; this flag
    // only keeps the recovery path from showing it a second time.
    await markBubbleShown(state, true);
    return true;
  } catch (_) {
    return false;
  }
}

async function forwardFrame(payload) {
  await pausedReady;
  const state = await getBubble();
  if (!state) return;
  if (state.paused || (state.kind === 'web' && isPausedUrl(state.url))) return;
  if (state.kind !== 'web') {
    sendToPage(state, { type: 'AIRSIGN_FRAME', payload });
    return;
  }
  try {
    const reply = await chrome.tabs.sendMessage(state.tabId, { type: 'AIRSIGN_FRAME', payload });
    if (reply && reply.ok) return;
  } catch (_) {}
  if (!(await reinjectBubbleScripts(state))) return;
  sendToPage(state, { type: 'AIRSIGN_FRAME', payload });
}

async function forwardPreview(message) {
  await pausedReady;
  const state = await getBubble();
  if (!state) return;
  if (state.paused || (state.kind === 'web' && isPausedUrl(state.url))) return;
  sendToPage(state, {
    type: 'AIRSIGN_BUBBLE_PREVIEW',
    dataUrl: message.dataUrl,
    pose: message.pose,
    handPresent: message.handPresent
  });
}

async function forwardStatus(message) {
  await pausedReady;
  const state = await getBubble();
  if (!state) return;
  const paused = state.paused || (state.kind === 'web' && isPausedUrl(state.url));
  if (paused && message.state !== 'error') return;
  // A page that just reloaded is still being given its bubble; the recovery
  // path asks for it and then reports the state itself.
  if (state.kind === 'web' && !state.shown) {
    await recoverBubbleForPage(state.tabId);
    return;
  }
  sendToPage(state, {
    type: 'AIRSIGN_BUBBLE_STATUS',
    state: message.state,
    message: message.message || ''
  });
}

async function enterBubble(message) {
  const tab = message.tab;
  if (!tab || !Number.isInteger(tab.tabId)) throw new Error('No page is selected for the bubble.');
  const sandbox = isSandboxUrl(tab.url);
  if (!sandbox && !isWebUrl(tab.url)) {
    throw new Error('This page cannot host the AirSign bubble. Switch to a normal website.');
  }

  await pausedReady;
  if (await getBubble()) await stopBubble({ hide: true, notify: false });

  const state = {
    tabId: tab.tabId,
    windowId: Number.isInteger(tab.windowId) ? tab.windowId : null,
    kind: sandbox ? 'sandbox' : 'web',
    url: tab.url,
    title: tab.title || '',
    settings: message.settings || {},
    paused: !sandbox && isPausedUrl(tab.url),
    startedAt: Date.now()
  };
  await setBubble(state);
  await setRestorePending(false);

  try {
    try {
      await startOffscreen(message.settings || {});
      await showBubble(state, state.paused
        ? { status: 'paused', message: pausedStatusMessage(state.url) }
        : { status: 'live' });
    } catch (error) {
      // The panel only releases the camera once it has handed tracking over, so
      // the first attempt can lose the device to it. Keep the bubble and let it
      // retry when the page first becomes visible instead of dropping back.
      if (!(await idleOffscreen())) throw error;
      // The page already has the scripts from the attempt above.
      await showBubble(state, { inject: false, status: 'waiting', message: 'Waiting for the camera to free up.' });
    }
  } catch (error) {
    await stopOffscreen();
    await setBubble(null);
    throw error;
  }

  setBadge('ON');
  return { ok: true };
}

async function stopBubble({ hide = true, notify = true } = {}) {
  const state = await getBubble();
  if (state && hide) await sendToPage(state, { type: 'AIRSIGN_BUBBLE_HIDE' });
  await setBubble(null);
  await setRestorePending(false);
  await stopOffscreen();
  setBadge('');
  if (notify) chrome.runtime.sendMessage({ type: 'AIRSIGN_BUBBLE_STOPPED' }).catch(() => {});
  return { ok: true };
}

async function exitBubble(opening) {
  const state = await getBubble();
  if (!state) {
    setBadge('');
    return { ok: true, restored: false };
  }

  // Mark the handoff before opening so a freshly loaded panel always knows to
  // take tracking back, even if it becomes visible before this call returns.
  await setRestorePending(true);

  let opened = false;
  try {
    opened = opening
      ? await opening
      : await chrome.sidePanel.open({ windowId: state.windowId ?? chrome.windows.WINDOW_ID_CURRENT }).then(() => true);
  } catch (error) {
    console.warn('AirSign could not open the side panel:', error);
  }

  if (!opened) {
    return {
      ok: false,
      error: 'Your browser did not open the side panel. Click the AirSign toolbar icon to restore it.'
    };
  }

  await sendToPage(state, { type: 'AIRSIGN_BUBBLE_HIDE' });
  await setBubble(null);
  await stopOffscreen();
  setBadge('');
  chrome.runtime.sendMessage({ type: 'AIRSIGN_RESTORE_PANEL' }).catch(() => {});
  return { ok: true, restored: true };
}

async function panelTakeover(windowId) {
  const state = await getBubble();
  const pending = await getRestorePending();
  if (state && Number.isInteger(windowId) && Number.isInteger(state.windowId) && state.windowId !== windowId) {
    return { restore: false, activeElsewhere: true };
  }
  if (state) {
    await sendToPage(state, { type: 'AIRSIGN_BUBBLE_HIDE' });
    await setBubble(null);
    await stopOffscreen();
  }
  await setRestorePending(false);
  setBadge('');
  return { restore: Boolean(state) || pending };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return;

  if (message.source === 'offscreen') {
    if (message.type === 'AIRSIGN_TRACKER_FRAME') {
      forwardFrame(message.payload);
    } else if (message.type === 'AIRSIGN_BUBBLE_PREVIEW') {
      forwardPreview(message);
    } else if (message.type === 'AIRSIGN_TRACKER_STATUS') {
      forwardStatus(message);
    }
    return;
  }

  if (message.type === 'AIRSIGN_ENTER_BUBBLE') {
    enterBubble(message)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: explain(error) }));
    return true;
  }

  if (message.type === 'AIRSIGN_BUBBLE_PAGELOADING') {
    // The controlled page is unloading, so whatever it was showing is gone.
    // The flags drop now, but the tracker keeps the camera until the new
    // document shows or a tab switch pauses it; stopping it here would cost a
    // whole camera teardown on every reload.
    if (sender.tab && sender.tab.id) {
      (async () => {
        const state = await getBubble();
        if (!state || state.tabId !== sender.tab.id) return;
        await markBubbleShown(state, false);
      })();
    }
    sendResponse({ ok: true });
    return;
  }

  if (message.type === 'AIRSIGN_PAGE_URL') {
    if (sender.tab && sender.tab.id && typeof message.href === 'string') {
      setPageUrl(sender.tab.id, message.href).catch(() => {});
    }
    sendResponse({ ok: true });
    return;
  }

  if (message.type === 'AIRSIGN_PAGE_READY') {
    // A freshly loaded document says hello through its page bridge. Nothing of
    // its own is on the page yet, so the bubble is put back before it is
    // missed; recoverBubbleForPage leaves a page that still shows it alone.
    if (sender.tab && sender.tab.id) {
      recoverBubbleForPage(sender.tab.id).catch(() => {});
    }
    sendResponse({ ok: true });
    return;
  }

  if (message.type === 'AIRSIGN_BUBBLE_HELLO') {
    (async () => {
      await pausedReady;
      // bubble.js asks before it renders. If the bubble is not on this page it
      // has just been injected or restored, so it is asked for once more; if it
      // is already shown the reply is answered straight away.
      const tabId = sender.tab && sender.tab.id;
      const fromScript = Boolean(tabId) && !['chrome-error:', 'data:', 'blob:', 'about:'].some((scheme) => String(sender.url || '').startsWith(scheme));
      if (fromScript) await recoverBubbleForPage(tabId);
      const state = await getBubble();
      if (!state) {
        sendResponse({ show: false, version: VERSION });
        return;
      }
      const fromSandbox = isSandboxUrl(sender.url);
      const show = fromSandbox
        ? state.kind === 'sandbox'
        : Boolean(sender.tab && sender.tab.id === state.tabId);
      const paused = state.kind === 'web' && (state.paused || isPausedUrl(state.url));
      sendResponse({
        show,
        version: VERSION,
        // Tracking is on for this page even though no bubble is on it, which is
        // the one case where the page has to bring the bubble back itself.
        tracking: !show && !paused,
        paused,
        message: paused ? pausedStatusMessage(state.url) : ''
      });
    })();
    return true;
  }

  if (message.type === 'AIRSIGN_BUBBLE_STOP') {
    stopBubble({ hide: true }).then(sendResponse);
    return true;
  }

  if (message.type === 'AIRSIGN_BUBBLE_EXIT') {
    // sidePanel.open() needs a user gesture, so start it synchronously while
    // the click's synthesized gesture is still active instead of after awaits.
    const windowId = sender.tab && Number.isInteger(sender.tab.windowId) ? sender.tab.windowId : null;
    const opening = windowId === null
      ? null
      : chrome.sidePanel.open({ windowId }).then(() => true, (error) => {
        console.warn('AirSign could not open the side panel:', error);
        return false;
      });
    exitBubble(opening).then(sendResponse);
    return true;
  }

  if (message.type === 'AIRSIGN_BUBBLE_VISIBILITY') {
    const revision = (bubbleVisibility += 1);
    (async () => {
      const state = await getBubble();
      if (!state) {
        sendResponse({ ok: true });
        return;
      }
      try {
        if (message.visible) {
          clearTimeout(bubblePauseTimer);
          bubblePauseTimer = 0;
          await ensureOffscreen();
          let reply = null;
          // The camera can still be in the side panel's hands when the page
          // comes back, and the panel takes about a second to let go. A resume
          // that finds the device busy is retried for a few seconds, and never
          // past the tab hiding again.
          const waits = [250, 750, 1500, 3000];
          for (const wait of waits) {
            reply = await chrome.runtime.sendMessage({ type: 'AIRSIGN_OFFSCREEN_RESUME' });
            if (!reply || !reply.ok || !reply.paused) break;
            if (revision !== bubbleVisibility) break;
            await new Promise((resolve) => setTimeout(resolve, wait));
          }
          setBadge(reply && reply.ok && !reply.paused ? 'ON' : 'II');
          if (reply && !reply.ok) {
            forwardStatus({ state: 'error', message: reply.error || 'The camera could not resume.' });
          }
        } else {
          // Navigating hides the old page a moment before the new one shows;
          // pausing immediately would stop the camera the successor needs.
          clearTimeout(bubblePauseTimer);
          const senderUrl = sender.url || state.url;
          bubblePauseTimer = setTimeout(async () => {
            bubblePauseTimer = 0;
            const latest = await getBubble();
            if (!latest || latest.tabId !== state.tabId || latest.url !== senderUrl) return;
            if (revision !== bubbleVisibility) return;
            try {
              await chrome.runtime.sendMessage({ type: 'AIRSIGN_OFFSCREEN_PAUSE' });
            } catch (_) {}
            setBadge('II');
          }, 1000);
        }
      } catch (_) {}
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'AIRSIGN_PANEL_TAKEOVER') {
    panelTakeover(message.windowId).then(sendResponse);
    return true;
  }

  if (message.type === 'AIRSIGN_PANEL_STOP_BUBBLE') {
    stopBubble({ hide: true }).then(sendResponse);
    return true;
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getBubble();
  if (state && state.tabId === tabId) {
    await stopBubble({ hide: false });
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const state = await getBubble();
  if (!state || state.tabId !== tabId) return;
  await pausedReady;

  // The page reports its own address as it navigates, including for single page
  // apps, and the document that actually finishes loading reports it again with
  // the title that page shows. Nothing here asks for the bubble: the document
  // does that itself through its hello.
  const url = changeInfo.url || (changeInfo.status === 'complete' ? tab.url : null);
  if (url) {
    await setPageUrl(tabId, url);
    await syncBubblePause();
  }
  if (changeInfo.status !== 'complete') return;

  if (state.kind === 'sandbox' ? !isSandboxUrl(tab.url || url) : !isWebUrl(tab.url || url)) {
    await stopBubble({ hide: false });
    return;
  }
  if (changeInfo.title) {
    state.title = changeInfo.title;
    await setBubble(state);
  }
  // A document that has finished loading is the moment a registered content
  // script would arrive, and the one moment every page is guaranteed to reach.
  // Whatever the page held is gone with the old document, so a page that has
  // not asked for its bubble by now is given one here.
  if (state.kind === 'web') {
    await markBubbleShown(state, false);
    await recoverBubbleForPage(tabId);
  }
});
