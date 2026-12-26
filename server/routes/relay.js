import { spawn } from 'node:child_process';
import express from 'express';

const START = /^BAH_(GEMINI_STORY|GEMINI_IMAGES|FLOW_CLIP)_START$/;
const PICKUP_MS = 50_000;
const KEEP_MS = 60 * 60 * 1000;

// Runs in a normal Chrome tab on the PC, where the extension's bridge.js is active
const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>BuatApaHarini remote</title>
<body style="font:16px/1.5 system-ui;background:#0b0a09;color:#f6f4ef;display:grid;place-content:center;min-height:90vh;text-align:center">
<h1 style="font-size:22px">BuatApaHarini remote</h1><p id="s" role="status">Looking for the Chrome extension</p>
<p style="color:#b9b6ae">Leave this tab open. Gemini and Flow jobs you start from Raimi's PC run here.</p>
<script>
const say = (t) => (document.getElementById('s').textContent = t);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (path, opt = {}) => fetch('/api/relay/' + path, { ...opt, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (localStorage.getItem('hja_admin_token') || '') } });
let ready = false, sending = Promise.resolve();
async function send(body) {
  for (let i = 0; i < 5; i++) { try { if ((await call('events', { method: 'POST', body })).ok) return; } catch {} await wait(1000); }
}
addEventListener('message', (e) => {
  if (e.source !== window || !e.data) return;
  if (e.data.type === 'BAH_EXTENSION_PONG') ready = true;
  if (/_(PROGRESS|RESULT)$/.test(e.data.type)) { const body = JSON.stringify(e.data); sending = sending.then(() => send(body)); }
});
(async () => {
  while (!ready) { postMessage({ type: 'BAH_EXTENSION_PING' }, '*'); await wait(1000); if (!ready) say('The BuatApaHarini extension is not active in this Chrome profile'); }
  for (;;) {
    try {
      const r = await call('next');
      if (r.status === 401) { say('Log in to BuatApaHarini admin on this PC, then come back to this tab'); await wait(5000); continue; }
      say('Ready');
      if (r.status === 200) { postMessage(await r.json(), '*'); say('Working on a job'); }
    } catch { say('Waiting for the BuatApaHarini server'); await wait(3000); }
  }
})();
</script></body></html>`;

// The admin page inside Raimi's PC has no extension, so its messages travel through a tab that does
export function createRelayRouter({ requireAdmin }) {
  const router = express.Router();
  const jobs = new Map();
  const queue = [];
  const waiting = [];

  router.get('/', (_req, res) => res.type('html').send(PAGE));

  router.get('/next', requireAdmin, (_req, res) => {
    if (queue.length) return res.json(queue.shift());
    const timer = setTimeout(() => res.status(204).end(), 50_000);
    waiting.push(res);
    res.on('close', () => {
      clearTimeout(timer);
      const i = waiting.indexOf(res);
      if (i >= 0) waiting.splice(i, 1);
    });
  });

  router.post('/jobs', requireAdmin, (req, res) => {
    const { type, requestId, payload } = req.body || {};
    if (!START.test(type) || typeof requestId !== 'string' || !requestId || jobs.has(requestId)) {
      return res.status(400).json({ error: 'Invalid remote job.' });
    }
    for (const [id, job] of jobs) if (Date.now() - job.at > KEEP_MS) jobs.delete(id);
    const job = { at: Date.now(), events: [] };
    const message = { type, requestId, payload };
    jobs.set(requestId, job);
    const tab = waiting.shift();
    if (tab) tab.json(message);
    else {
      queue.push(message);
      const url = `http://localhost:${req.socket.localPort}/api/relay`;
      spawn('cmd', ['/c', 'start', '', 'chrome', url], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
      setTimeout(() => {
        const i = queue.indexOf(message);
        if (i < 0) return;
        queue.splice(i, 1);
        job.events.push({
          type: type.replace(/START$/, 'RESULT'),
          requestId,
          ok: false,
          error: `Chrome on the PC did not pick this up. Open ${url} there, with the extension on and admin logged in.`,
        });
      }, PICKUP_MS).unref();
    }
    res.status(202).json({ ok: true });
  });

  router.get('/jobs/:id', requireAdmin, (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'The server restarted before this job finished.' });
    res.json({ events: job.events.slice(Number(req.query.after) || 0) });
  });

  router.post('/events', requireAdmin, (req, res) => {
    jobs.get(req.body?.requestId)?.events.push(req.body);
    res.sendStatus(204);
  });

  return router;
}
