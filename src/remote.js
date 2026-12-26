// Only runs when the admin is shown inside Raimi's PC. That frame has no Chrome extension, so extension
// messages go to a tab on the PC through /api/relay (see server/routes/relay.js).
import { getStoredToken } from './api';
import './remote.css';

if (window.parent !== window) {
  document.documentElement.classList.add('embed');

  const active = () => window.parent.postMessage('bah-active', '*');
  for (const e of ['pointerdown', 'keydown', 'scroll']) window.addEventListener(e, active, { capture: true, passive: true });

  // Uploads are stored as http://localhost:3001/..., which on a phone means the phone itself
  document.addEventListener(
    'error',
    (e) => {
      const local = /^http:\/\/localhost:\d+(\/.+)/.exec(e.target.src || '');
      if (local) e.target.src = local[1];
    },
    true
  );

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const call = (path, body) =>
    fetch(`/api/relay/jobs${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getStoredToken()}` },
      body: body && JSON.stringify(body),
    });

  const run = async (message) => {
    const { type, requestId } = message;
    const fail = (error) => window.postMessage({ type: type.replace(/START$/, 'RESULT'), requestId, ok: false, error }, '*');
    // A phone that sleeps pauses this page, and the page is what saves the result
    const lock = await navigator.wakeLock?.request('screen').catch(() => null);
    try {
      const sent = await call('', message);
      if (!sent.ok) return fail((await sent.json()).error);
      for (let seen = 0; ; ) {
        active();
        await wait(1500);
        const res = await call(`/${encodeURIComponent(requestId)}?after=${seen}`).catch(() => null);
        if (res?.status === 404 || res?.status === 401) return fail((await res.json()).error);
        if (!res?.ok) continue; // connection dropped or the dashboard is locked: pick up where it stopped
        const { events } = await res.json();
        for (const event of events) window.postMessage(event, '*');
        if (events.some((e) => e.type.endsWith('_RESULT'))) return undefined;
        seen += events.length;
      }
    } catch (err) {
      return fail(err.message);
    } finally {
      lock?.release();
    }
  };

  window.addEventListener('message', ({ source, data }) => {
    if (source !== window || !data) return;
    if (data.type === 'BAH_EXTENSION_PING') {
      window.postMessage(
        { type: 'BAH_EXTENSION_PONG', requestId: data.requestId, version: ' PC', capabilities: ['clipper', 'gemini-web-story', 'gemini-web-images', 'flow-video'] },
        '*'
      );
    } else if (/^BAH_.+_START$/.test(data.type)) run(data);
  });
}
