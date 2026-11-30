// motion.isthishenry — the bridge in a codex-motion tab
//
// Content script on the codex-motion site (manifest content_scripts; the
// background injects it into tabs opened before the extension loaded). It
// relays between the extension and the page: the app's side is
// src/app/extension.ts, which answers on window.postMessage.
//
//   motion:app-hello   who's signed in, their collections, whether they're an admin
//   motion:app-chunk   one piece of a saved file, as base64 (they arrive in order)
//   motion:app-save    the pieces so far make the file: add it to a collection
//   motion:app-drop    forget a file whose pieces stopped coming

(() => {
  if (window.__motionBridge) return;
  window.__motionBridge = true;

  // Requests to the page awaiting its answer, by id.
  const waiting = new Map();
  // Files being sent, by transfer id: their pieces so far.
  const transfers = new Map();

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const msg = e.data;
    if (!msg || msg.source !== 'motion-app' || typeof msg.id !== 'string') return;
    const done = waiting.get(msg.id);
    if (done) {
      waiting.delete(msg.id);
      done(msg);
    }
  });

  // Asks the page; a page that doesn't answer (still loading, or an old
  // build without the bridge) resolves as { ok: false, noApp: true }.
  function ask(type, body, timeoutMs) {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve({ ok: false, noApp: true, error: 'codex-motion didn’t answer' });
      }, timeoutMs);
      waiting.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      window.postMessage({ source: 'motion-extension', id, type, ...body }, location.origin);
    });
  }

  function decode(base64) {
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64);
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'motion:app-hello':
        ask('hello', {}, 5000).then(sendResponse);
        return true;
      case 'motion:app-chunk': {
        if (!transfers.has(msg.transfer)) transfers.set(msg.transfer, []);
        transfers.get(msg.transfer).push(decode(msg.data));
        sendResponse({ ok: true });
        return false;
      }
      case 'motion:app-save': {
        const parts = transfers.get(msg.transfer) || [];
        transfers.delete(msg.transfer);
        const file = new File(parts, msg.name, { type: msg.mime || '' });
        // The page answers once the file is identified and placed; its
        // proxies, upload and enrichment carry on in that tab.
        ask('save', { file, destination: msg.destination, inFeed: !!msg.inFeed, capture: msg.capture ?? null }, 120_000).then(sendResponse);
        return true;
      }
      case 'motion:app-drop':
        transfers.delete(msg.transfer);
        return false;
      default:
        return false;
    }
  });
})();
