/* Vaisha is deliberately isolated from the messenger's rooms, keys and stores. */
(() => {
  'use strict';
  const MAX_USER_CHARS = 4000;
  let panel, list, composer, input, send, stop, errorBox, infoBox, statusLine;
  let bridge, owner = null, turns = [], controller = null, configured = false;
  let generation = 0, statusController = null, paintQueued = false;
  const identity = () => bridge?.getAccount?.();
  const usable = () => {
    const account = identity();
    return account?.accountId === owner && !bridge?.isLocked?.() && panel && !panel.hidden;
  };

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setup() {
    if (panel) return;
    const style = document.createElement('link');
    style.rel = 'stylesheet'; style.href = '/vaisha.css?v=4';
    document.head.appendChild(style);
    panel = element('section', 'vaisha-panel');
    panel.id = 'vaisha-panel'; panel.hidden = true;
    panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', 'Vaisha AI chat');
    panel.innerHTML = `<header class="vaisha-head">
      <button type="button" data-action="close" aria-label="Back to chats">‹</button>
      <span class="vaisha-avatar" aria-hidden="true"><svg viewBox="0 0 40 40" aria-hidden="true"><path d="M20 5c2.4 9 6 12.6 15 15-9 2.4-12.6 6-15 15-2.4-9-6-12.6-15-15 9-2.4 12.6-6 15-15Z" fill="currentColor"/><path d="m32 3 1.2 3.8L37 8l-3.8 1.2L32 13l-1.2-3.8L27 8l3.8-1.2Z" fill="#FFD6E9"/></svg></span>
      <div class="vaisha-heading"><h1>Vaisha</h1><span>AI assistant · Powered by OpenAI</span></div>
      <button type="button" data-action="info" aria-label="About Vaisha" aria-expanded="false">ⓘ</button>
      <button type="button" data-action="new" class="vaisha-new">New chat</button>
    </header>
    <div class="vaisha-info" hidden><strong>You choose what to share</strong>
      <p>Only text you send here goes through Vaultlix’s server to OpenAI. Vaisha cannot read your private chats, hidden chats or contacts.</p>
      <p>Vaultlix does not save these AI messages to your account. They stay in memory until you start a new chat, lock or reload the app, or sign out. Clearing here does not delete any records OpenAI may retain under its policies.</p>
      <a href="https://openai.com/policies/privacy-policy/" target="_blank" rel="noopener noreferrer">OpenAI privacy policy</a>
    </div>
    <div class="vaisha-status" role="status"></div>
    <div class="vaisha-messages" aria-label="AI conversation" tabindex="0"></div>
    <div class="vaisha-error" role="alert" hidden></div>
    <form class="vaisha-composer"><label class="vaisha-sr" for="vaisha-input">Message Vaisha</label>
      <textarea id="vaisha-input" rows="1" maxlength="4000" placeholder="Ask Vaisha…" autocomplete="off" enterkeyhint="send"></textarea>
      <button type="submit" aria-label="Send to Vaisha">↑</button>
      <button type="button" data-action="stop" hidden>Stop</button>
    </form>
    <footer class="vaisha-footer">AI can make mistakes. Check important information.</footer>`;
    list = panel.querySelector('.vaisha-messages');
    composer = panel.querySelector('form'); input = panel.querySelector('textarea');
    send = composer.querySelector('[type="submit"]'); stop = panel.querySelector('[data-action="stop"]');
    errorBox = panel.querySelector('.vaisha-error');
    infoBox = panel.querySelector('.vaisha-info'); statusLine = panel.querySelector('.vaisha-status');
    composer.addEventListener('submit', event => { event.preventDefault(); submit(); });
    input.addEventListener('focus', () => { panel._updateViewport(); scrollToLatest(); });
    input.addEventListener('input', () => {
      input.style.height = 'auto'; input.style.height = `${Math.min(132, input.scrollHeight)}px`;
      updateControls();
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); }
    });
    panel.addEventListener('click', event => {
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (action === 'close') close();
      if (action === 'new' && (!turns.length || confirm('Clear this Vaisha conversation and start a new chat?'))) {
        cancelReply(); turns = []; errorBox.hidden = true; render();
      }
      if (action === 'stop') { cancelReply(); render(); }
      if (action === 'info') {
        setInfoOpen(infoBox.hidden);
      } else if (!infoBox.hidden && !infoBox.contains(event.target)) {
        setInfoOpen(false);
      }
    });
    panel.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key !== 'Tab') return;
      const focusable = [...panel.querySelectorAll('button,textarea,a,[tabindex="0"]')]
        .filter(node => !node.disabled && node.getClientRects().length);
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    });
    document.body.appendChild(panel);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { cancelReply(); if (panel && !panel.hidden) render(); }
    });
    const viewport = () => {
      if (!panel || panel.hidden) return;
      const followLatest = document.activeElement === input || list.scrollHeight - list.scrollTop - list.clientHeight < 90;
      const vv = window.visualViewport;
      panel.style.height = vv ? `${vv.height}px` : '';
      panel.style.top = vv ? `${vv.offsetTop}px` : '';
      if (followLatest) scrollToLatest();
    };
    window.visualViewport?.addEventListener('resize', viewport);
    window.visualViewport?.addEventListener('scroll', viewport);
    window.addEventListener('resize', viewport);
    panel._updateViewport = viewport;
    // Native keyboard resizing and a growing composer can change the message
    // area independently of visualViewport. Follow after the layout settles.
    if (window.ResizeObserver) new ResizeObserver(() => {
      if (document.activeElement === input) scrollToLatest();
    }).observe(list);
  }

  function scrollToLatest() {
    requestAnimationFrame(() => {
      if (panel && !panel.hidden) list.scrollTop = list.scrollHeight;
    });
  }

  function setInfoOpen(open) {
    infoBox.hidden = !open;
    panel.querySelector('.vaisha-head [data-action="info"]').setAttribute('aria-expanded', String(open));
  }

  function updateControls() {
    input.disabled = !configured || !!controller;
    send.hidden = !!controller; stop.hidden = !controller;
    send.disabled = !usable() || !configured || !input.value.trim() || !!controller;
  }

  function render() {
    if (!panel || panel.hidden) return;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
    list.replaceChildren();
    if (!turns.length) {
      const welcome = element('div', 'vaisha-welcome');
      const welcomeMark = element('span', 'vaisha-welcome-mark');
      welcomeMark.setAttribute('aria-hidden', 'true');
      welcomeMark.innerHTML = '<svg viewBox="0 0 40 40" aria-hidden="true"><path d="M20 5c2.4 9 6 12.6 15 15-9 2.4-12.6 6-15 15-2.4-9-6-12.6-15-15 9-2.4 12.6-6 15-15Z" fill="currentColor"/><path d="m32 3 1.2 3.8L37 8l-3.8 1.2L32 13l-1.2-3.8L27 8l3.8-1.2Z" fill="#FFD6E9"/></svg>';
      welcome.append(welcomeMark, element('h2', '', 'A little help, from Vaisha.'),
        element('p', '', 'Questions, words, ideas—where shall we start?'));
      list.appendChild(welcome);
    }
    for (const turn of turns) {
      const user = element('article', 'vaisha-message vaisha-user', turn.user);
      user.setAttribute('aria-label', 'You'); list.appendChild(user);
      const reply = element('article', 'vaisha-message vaisha-assistant');
      reply.setAttribute('aria-label', 'Vaisha');
      reply.appendChild(element('span', 'vaisha-reply-label', 'Vaisha'));
      reply.appendChild(element('div', 'vaisha-reply-text', turn.assistant || (turn.state === 'pending' ? 'Thinking…' : 'No reply received.')));
      if (turn.state === 'stopped') reply.appendChild(element('small', 'vaisha-turn-note', 'Stopped'));
      if (turn.state === 'error') reply.appendChild(element('small', 'vaisha-turn-note', 'Reply incomplete · send your question again to retry'));
      if (turn.truncated) reply.appendChild(element('small', 'vaisha-turn-note', 'Reply shortened · ask Vaisha to continue'));
      list.appendChild(reply);
    }
    list.setAttribute('aria-busy', String(!!controller));
    if (nearBottom || controller) list.scrollTop = list.scrollHeight;
    updateControls();
  }

  function queueRender() {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(() => { paintQueued = false; render(); });
  }

  // Send only complete turns typed in Vaisha. Bound by pairs, so truncation
  // cannot leave an assistant answer without the question that preceded it.
  function contextFor(text) {
    const pairs = turns.filter(turn => turn.state === 'complete').slice(-9);
    while (pairs.length && pairs.reduce((sum, turn) => sum + turn.user.length + turn.assistant.length, text.length) > 24000) pairs.shift();
    return [...pairs.flatMap(turn => [{ role:'user', content:turn.user }, { role:'assistant', content:turn.assistant }]),
      { role:'user', content:text }];
  }

  function cancelReply() {
    generation++;
    controller?.abort(); controller = null;
    const last = turns[turns.length - 1];
    if (last?.state === 'pending') last.state = 'stopped';
    if (statusLine && configured) statusLine.textContent = 'Ready';
    if (panel) updateControls();
  }

  async function submit() {
    if (!usable() || controller || !configured) return;
    const text = input.value.trim();
    if (!text || text.length > MAX_USER_CHARS) return;
    const account = identity(), messages = contextFor(text);
    const turn = { user:text, assistant:'', state:'pending' };
    turns.push(turn);
    // Bound in-memory history as well as the upstream context.
    if (turns.length > 30) turns.splice(0, turns.length - 30);
    input.value = ''; input.style.height = 'auto'; errorBox.hidden = true;
    const requestGeneration = ++generation;
    const requestController = controller = new AbortController();
    const timeout = setTimeout(() => requestController.abort(), 70000);
    statusLine.textContent = 'Vaisha is replying…';
    render(); list.scrollTop = list.scrollHeight;
    let reader;
    try {
      const response = await fetch('/api/vaisha/chat', {
        method:'POST', cache:'no-store', credentials:'same-origin', signal:requestController.signal,
        headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ accountId:account.accountId, sessionToken:account.sessionToken, messages }),
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        throw new Error(typeof failure.error === 'string' ? failure.error : 'Vaisha could not respond. Try again later.');
      }
      if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body?.getReader) throw new Error('Vaisha returned an unreadable reply.');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '', finished = false;
      for (;;) {
        const chunk = await reader.read();
        if (requestGeneration !== generation || !usable()) return;
        buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream:true });
        if (buffer.length > 128 * 1024) throw new Error('Vaisha’s reply was too large.');
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const event = JSON.parse(data);
          if (event.type === 'delta' && typeof event.text === 'string') {
            if (turn.assistant.length + event.text.length > 16000) throw new Error('Vaisha’s reply was too large.');
            turn.assistant += event.text; queueRender();
          } else if (event.type === 'error') throw new Error(event.error || 'Vaisha’s reply was interrupted.');
          else if (event.type === 'done') { finished = true; turn.truncated = !!event.truncated; }
        }
        if (finished || chunk.done) break;
      }
      if (!finished || !turn.assistant) throw new Error('Vaisha’s reply was interrupted. Send your question again.');
      turn.state = 'complete';
      statusLine.textContent = 'Ready';
    } catch (error) {
      if (requestGeneration !== generation) return;
      turn.state = 'error';
      statusLine.textContent = 'Ready to try again';
      errorBox.textContent = error.name === 'AbortError' ? 'Vaisha took too long. Send your question again.' : error.message;
      errorBox.hidden = false;
    } finally {
      clearTimeout(timeout);
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
      if (requestGeneration === generation) { controller = null; render(); }
    }
  }

  async function open(options) {
    bridge = options;
    const account = identity();
    if (!account || bridge.isLocked()) return;
    if (owner !== account.accountId) reset();
    owner = account.accountId;
    setup();
    panel.hidden = false; panel._updateViewport();
    panel._background = document.querySelector('.screen.active');
    if (panel._background) panel._background.inert = true;
    document.body.classList.add('vaisha-open');
    errorBox.hidden = true; setInfoOpen(false);
    configured = false; statusLine.textContent = 'Connecting to Vaisha…'; render();
    panel.querySelector('[data-action="close"]').focus({ preventScroll:true });
    statusController?.abort();
    const request = statusController = new AbortController();
    const timer = setTimeout(() => request.abort(), 10000);
    try {
      const response = await fetch('/api/vaisha/status', {
        method:'POST', cache:'no-store', credentials:'same-origin', signal:request.signal,
        headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ accountId:account.accountId, sessionToken:account.sessionToken }),
      });
      const data = await response.json();
      if (!usable() || statusController !== request) return;
      if (!response.ok) throw new Error(data.error || 'Sign in again to use Vaisha.');
      configured = data.configured === true;
      statusLine.textContent = configured ? `Up to ${Number(data.dailyLimit) || 50} requests per 24 hours · Text only` : 'Vaisha is temporarily unavailable. Please try again later.';
    } catch (error) {
      if (usable() && statusController === request) statusLine.textContent = error.name === 'AbortError' ? 'Vaisha could not connect. Close and reopen to retry.' : 'Vaisha is unavailable. Check your connection or sign in again.';
    } finally { clearTimeout(timer); if (usable()) updateControls(); }
  }

  function close() {
    cancelReply(); statusController?.abort(); statusController = null;
    if (panel) { input.value = ''; input.blur(); panel.hidden = true; }
    if (panel?._background) { panel._background.inert = false; panel._background = null; }
    document.body.classList.remove('vaisha-open');
    document.getElementById('vaisha-launch')?.focus({ preventScroll:true });
  }

  function reset() {
    close(); turns = []; owner = null; configured = false;
    if (list) list.replaceChildren();
    if (errorBox) { errorBox.textContent = ''; errorBox.hidden = true; }
  }

  window.VaultlixVaisha = { open, close, reset };
})();
