// motion.isthishenry — side panel
//
// Who's signed in to codex-motion (as a codex-motion tab says, through
// app-bridge.js), where saves go, and the last saves. The background worker
// holds all of it; the panel shows it and sends back the choices made here.
// Everything shown comes from pages and the app, so it's set as text, never
// as markup.

(() => {
  const $ = (id) => document.getElementById(id);
  let state = null;
  // What the account and destination were last drawn from: redrawing the
  // same thing every few seconds would close an open menu.
  let drawn = '';

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    node.append(...children.filter(Boolean));
    return node;
  }

  const send = (msg) => chrome.runtime.sendMessage(msg);

  async function refresh() {
    try {
      state = await send({ type: 'motion:panel-state' });
    } catch (err) {
      state = { ok: false, error: err?.message ?? String(err) };
    }
    render();
  }

  function render() {
    const { recent, ...rest } = state ?? {};
    const key = JSON.stringify(rest);
    if (key !== drawn) {
      drawn = key;
      renderAccount();
      renderWhere();
    }
    renderRecent(recent ?? []);
  }

  function openButton(label) {
    return el('button', { class: 'primary', text: label, onclick: () => send({ type: 'motion:open-app' }).then(refresh) });
  }

  function avatar(user) {
    if (user.avatarUrl) return el('img', { class: 'avatar', src: user.avatarUrl, alt: '' });
    const a = el('span', { class: 'avatar', text: (user.name || '?').trim().charAt(0).toUpperCase() });
    a.style.background = user.color || '#4f7cff';
    return a;
  }

  function renderAccount() {
    const box = $('account');
    box.replaceChildren();
    if (!state?.ok) {
      box.append(el('p', { class: 'error', text: `The extension isn’t answering: ${state?.error ?? 'reload it in chrome://extensions'}` }));
      return;
    }
    const { app, user, remembered } = state;
    if (user) {
      const via = app && new URL(app.origin).host !== 'motion.isthishenry.com' ? ` (${new URL(app.origin).host})` : '';
      box.append(
        el('div', { class: 'who' }, avatar(user), el('div', {}, el('b', { text: user.name || 'Signed in' }), el('p', { class: 'hint', text: `Saves go into codex-motion${via}.` }))),
      );
      return;
    }
    if (app && !app.answered) {
      box.append(el('p', { text: 'Your codex-motion tab isn’t answering. Reload it, then come back.' }), openButton('Show codex-motion'));
      return;
    }
    if (app?.loading) {
      box.append(el('p', { text: 'codex-motion is loading…' }));
      return;
    }
    if (!app && remembered) {
      box.append(
        el('div', { class: 'who' }, avatar(remembered), el('div', {}, el('b', { text: remembered.name || 'Signed in before' }), el('p', { class: 'hint', text: 'Saves open codex-motion in a background tab and go in there.' }))),
        openButton('Open codex-motion'),
      );
      return;
    }
    box.append(
      el('p', { text: 'Sign in to codex-motion to put saves straight into your collections, with their details filled in.' }),
      el('p', { class: 'hint', text: 'Signed out, saves go to ~/Downloads/motion.isthishenry.' }),
      openButton(app ? 'Sign in on codex-motion' : 'Open codex-motion'),
    );
  }

  function renderWhere() {
    const box = $('where');
    const user = state?.user;
    box.hidden = !user;
    if (!user) return;
    const select = $('destination');
    const today = state.today ? `Today · ${state.today.folder} › ${state.today.name}` : 'Today';
    const options = [el('option', { value: 'today', text: today })];
    const others = state.collections.filter((c) => !(state.today && c.folder === state.today.folder && c.name === state.today.name));
    if (others.length) {
      options.push(el('optgroup', { label: 'Your collections' }, ...others.map((c) => el('option', { value: c.id, text: c.folder ? `${c.folder} › ${c.name}` : c.name }))));
    }
    select.replaceChildren(...options);
    select.value = state.collections.some((c) => c.id === state.destination) ? state.destination : 'today';
    select.onchange = () => send({ type: 'motion:panel-settings', userId: user.id, destination: select.value });
    const feed = $('feed');
    const hint = () => {
      $('feed-hint').textContent = feed.checked
        ? 'Everyone signed in to codex-motion sees your saves in the Feed and search.'
        : 'Saves stay in your collections; share one to the Feed from its details.';
    };
    feed.checked = !!state.inFeed;
    feed.onchange = () => {
      hint();
      send({ type: 'motion:panel-settings', userId: user.id, inFeed: feed.checked }).then(refresh);
    };
    hint();
  }

  function ago(at) {
    const s = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    return `${Math.floor(s / 3600)} h ago`;
  }

  function renderRecent(recent) {
    $('recent-wrap').hidden = !recent.length;
    $('recent').replaceChildren(
      ...recent.map((r) =>
        el('li', { class: `save ${r.status}` }, el('span', { class: 'dot' }), el('div', {}, el('b', { text: r.name }), el('p', { class: 'hint', text: `${r.detail} · ${ago(r.at)}` }))),
      ),
    );
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'motion:recent') return;
    if (state) state.recent = msg.recent;
    renderRecent(msg.recent);
  });

  // Signing in happens in the codex-motion tab, so look again now and then while the panel shows.
  setInterval(() => document.visibilityState === 'visible' && refresh(), 4000);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && refresh());
  refresh();
})();
