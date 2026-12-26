// Offline regression tests: temp DB, every external HTTP call stubbed. Run: npm test
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bah-regression-'));
const PORT = 3097;
const BASE = `http://127.0.0.1:${PORT}`;

process.env.DB_PATH = path.join(TMP, 'unit.db');
process.env.OPENROUTER_API_KEY = 'fake';
process.env.THREADS_API_KEY = '';

// Workers wait 5-90s between posts to look human; keep the ordering, drop the wait.
const realSetTimeout = globalThis.setTimeout;
const realFetch = globalThis.fetch;
let publishCalls = 0;
let productHtml = '';
const uploads = [];
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith(BASE)) return realFetch(url, opts);
  if (u === 'https://shop.test/p') return new Response(productHtml);
  if (u.includes('litterbox.catbox.moe')) {
    uploads.push(opts.body.get('fileToUpload'));
    return new Response('https://litter.catbox.moe/qa.mp4');
  }
  if (u === 'https://litter.catbox.moe/qa.mp4') {
    return new Response('x', { headers: { 'content-type': 'video/mp4' } });
  }
  if (u.includes('openrouter.ai')) {
    return Response.json({ choices: [{ message: { content: 'Pagi yang tenang.' } }] });
  }
  if (u.endsWith('/threads_publish')) publishCalls++;
  return Response.json({ id: 'fake', status: 'FINISHED' });
};

const { default: db } = await import('../../server/db.js');
const { classifyError } = await import('../../server/ai/errorClassifier.js');
const { processThreadsQueue } = await import('../../server/ai/threadsQueue.js');
const { processReplyQueue } = await import('../../server/ai/threadsReplies.js');
const { catchUpDailyAutoPosts, generateDailyAutoPosts } = await import('../../server/ai/autoPost.js');

const accountId = Number(
  db
    .prepare("INSERT INTO thread_accounts (username, password, api_key) VALUES ('qa', 'x', 'token')")
    .run().lastInsertRowid
);
const PAST = '2020-01-01T00:00:00.000Z';

function addPost(content) {
  return Number(
    db
      .prepare(
        "INSERT INTO threads_scheduled_posts (account_id, topic, content, scheduled_at) VALUES (?, 'qa', ?, ?)"
      )
      .run(accountId, content, PAST).lastInsertRowid
  );
}

async function withFastTimers(fn) {
  publishCalls = 0;
  globalThis.setTimeout = (cb, ms, ...args) => realSetTimeout(cb, Math.min(ms, 30), ...args);
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

test('Meta rate-limit errors are not mistaken for expired tokens', () => {
  const metaError = (code, message) =>
    JSON.stringify({ error: { message, type: 'OAuthException', code } });
  assert.equal(classifyError(metaError(4, 'Application request limit reached')).type, 'rate_limited');
  assert.equal(classifyError(metaError(190, 'Error validating access token')).type, 'token_expired');
  assert.notEqual(classifyError(metaError(4279009, 'Media not found')).type, 'rate_limited');
});

test('overlapping queue runs publish each post and reply once', async () => {
  addPost('once');
  await withFastTimers(() => Promise.all([processThreadsQueue(), processThreadsQueue()]));
  assert.equal(publishCalls, 1);

  db.prepare(
    `INSERT INTO threads_reply_jobs (batch_id, target_url, target_media_id, account_id, reply_text, status, scheduled_at)
     VALUES ('b', 'u', 'm', ?, 'hi', 'scheduled', ?)`
  ).run(accountId, PAST);
  await withFastTimers(() => Promise.all([processReplyQueue(), processReplyQueue()]));
  assert.equal(publishCalls, 1);
});

test('posts and replies removed during the human delay are not published', async () => {
  const id = addPost('deleted');
  await withFastTimers(async () => {
    const run = processThreadsQueue();
    db.prepare('DELETE FROM threads_scheduled_posts WHERE id = ?').run(id);
    await run;
  });
  assert.equal(publishCalls, 0);

  const jobId = db
    .prepare(
      `INSERT INTO threads_reply_jobs (batch_id, target_url, target_media_id, account_id, reply_text, status, scheduled_at)
       VALUES ('c', 'u', 'm', ?, 'hi', 'scheduled', ?)`
    )
    .run(accountId, PAST).lastInsertRowid;
  await withFastTimers(async () => {
    const run = processReplyQueue();
    db.prepare("UPDATE threads_reply_jobs SET status = 'cancelled' WHERE id = ?").run(jobId);
    await run;
  });
  assert.equal(publishCalls, 0);
});

test('daily auto-post runs on consecutive Malaysian midnights, once per local day', async () => {
  db.prepare("UPDATE thread_accounts SET auto_post_enabled = 'true' WHERE id = ?").run(accountId);
  const localDays = () =>
    db
      .prepare("SELECT scheduled_at FROM threads_scheduled_posts WHERE source = 'auto' ORDER BY scheduled_at")
      .all()
      .map((r) => new Date(r.scheduled_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' }));
  try {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-20T16:00:00Z') });
    await generateDailyAutoPosts();
    await generateDailyAutoPosts();
    assert.deepEqual(localDays(), ['2026-12-21']);
    mock.timers.setTime(new Date('2026-12-21T16:00:00Z').getTime());
    await generateDailyAutoPosts();
    assert.deepEqual(localDays(), ['2026-12-21', '2026-12-22']);
  } finally {
    mock.timers.reset();
  }
});

test('catch-up generates missed auto-posts once per day and retries after an error', async () => {
  const count = () =>
    db.prepare("SELECT COUNT(*) AS n FROM threads_scheduled_posts WHERE source = 'auto'").get().n;
  const start = count();
  const stubbedFetch = globalThis.fetch;
  try {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-28T02:00:00Z') });
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    assert.equal((await catchUpDailyAutoPosts()).errors, 1);
    globalThis.fetch = stubbedFetch;
    await Promise.all([catchUpDailyAutoPosts(), catchUpDailyAutoPosts()]);
    assert.equal(count(), start + 1);
    // Deleting today's post must not bring a replacement on the next start
    db.prepare("DELETE FROM threads_scheduled_posts WHERE source = 'auto' AND scheduled_at > '2026-12-28'").run();
    assert.equal(await catchUpDailyAutoPosts(), null);
  } finally {
    globalThis.fetch = stubbedFetch;
    mock.timers.reset();
  }
});

test('local videos are staged to a public URL unconverted', async () => {
  const { ensurePublicMediaUrl } = await import('../../server/ai/mediaHosting.js');
  fs.writeFileSync(path.join(TMP, 'clip.mp4'), 'not really a video');
  assert.equal(
    await ensurePublicMediaUrl('http://localhost:3001/api/uploads/clip.mp4', { uploadsDir: TMP }),
    'https://litter.catbox.moe/qa.mp4'
  );
  assert.equal(uploads[0].type, 'video/mp4');
  assert.equal(await uploads[0].text(), 'not really a video');
});

test('product page parser reads price, rating, title and image', async () => {
  const { fetchProductMetadata } = await import('../../server/priceFetcher.js');
  productHtml = `<html><head><title>Fallback</title><meta property="og:title" content="Kipas &amp; Lampu">
    <meta property="og:image" content="https://img.test/a.jpg">
    <script type="application/ld+json">{"aggregateRating":{"ratingValue":"4.7"},"offers":{"price":"99"}}</script></head>
    <body><span class="pdp-price_type_normal pdp-price_type_deleted">RM734.00</span>
    <span class="pdp-price pdp-price_type_normal">RM1,343.06</span></body></html>`;
  const meta = await fetchProductMetadata('https://shop.test/p');
  assert.deepEqual(
    [meta.price, meta.rating, meta.title, meta.image],
    [1343.06, 4.7, 'Kipas & Lampu', 'https://img.test/a.jpg']
  );
});

// ---------- HTTP server ----------

const SERVER_DB = path.join(TMP, 'server.db');
const CERITA_ROOT = path.join(TMP, 'cerita');
const stub = path.join(TMP, 'stub.mjs');
let server;
let headers;

async function startServer() {
  server = spawn(process.execPath, ['--import', `file:///${stub.replace(/\\/g, '/')}`, 'server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH: SERVER_DB,
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'qa_password_123',
      OPENROUTER_API_KEY: '',
      THREADS_API_KEY: 'fake',
      CERITA_ROOT,
      CERITA_SKILL_ROOT: path.join(TMP, 'no-skill'),
      APPDATA: TMP, // hides VoiceStudio so no GPU daemon starts
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    if (await realFetch(`${BASE}/api/health`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => realSetTimeout(r, 200));
  }
  throw new Error('server did not start');
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise((r) => server.once('exit', r));
  server.kill();
  await exited;
}

async function api(method, url, body) {
  const res = await realFetch(`${BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text.startsWith('{') ? JSON.parse(text) : null };
}

const alive = () => realFetch(`${BASE}/api/health`).then((r) => r.ok, () => false);

before(async () => {
  fs.writeFileSync(
    stub,
    `import fs from 'node:fs';
     // 15-45s drip gaps become instant
     const wait = globalThis.setTimeout;
     globalThis.setTimeout = (cb, ms, ...args) => wait(cb, ms >= 15000 && ms <= 45000 ? 1 : ms, ...args);
     globalThis.fetch = async (url, opts) => {
       if (String(url).includes('graph.threads.net')) {
         await new Promise((r) => setTimeout(r, 200));
         const body = opts?.body ? JSON.parse(opts.body) : {};
         if (body.text === 'dua' && !fs.existsSync(${JSON.stringify(path.join(TMP, 'dua-ok'))})) {
           return new Response('rejected', { status: 400 });
         }
         if (body.text) fs.appendFileSync(${JSON.stringify(path.join(TMP, 'sent.log'))}, JSON.stringify(body) + '\\n');
         return Response.json({ id: 'id-' + (body.text || body.creation_id), username: 'qa', status: 'FINISHED' });
       }
       throw new Error('network disabled in tests');
     };`
  );
  await startServer();
  const login = await api('POST', '/api/admin/login', { username: 'admin', password: 'qa_password_123' });
  headers = { Authorization: `Bearer ${login.json.token}` };
});

after(async () => {
  await stopServer();
  db.close();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const PRODUCT = {
  code: '#900',
  title: 'Regression Item',
  image_url: '/icons/icon-512.svg',
  gallery_images: ['/icons/icon-512.svg', '/icons/icon-192.svg'],
  shopee_url: 'https://shopee.com.my/r',
  shopee_price: 10,
  shopee_rating: 4.8,
  tiktok_url: 'https://tiktok.com/r',
  tiktok_price: 12,
  tiktok_rating: 4.8,
  lazada_url: 'https://lazada.com.my/r',
  lazada_price: 11,
  lazada_rating: 4.2,
  is_featured: false,
  reliability_verified: false,
};

test('public store-info exposes only store_* settings', async () => {
  await api('POST', '/api/admin/chrome/sync-clear');
  const { json } = await api('GET', '/api/store-info');
  assert.deepEqual(Object.keys(json.settings).sort(), ['store_handle', 'store_name', 'store_tagline']);
});

test('CSV export then import keeps gallery and off flags; cleared prices stay cleared', async () => {
  const created = (await api('POST', '/api/admin/products', PRODUCT)).json.product;
  const csv = (await api('GET', '/api/admin/export?format=csv')).text;
  assert.equal((await api('POST', '/api/admin/import', { format: 'csv', content: csv })).status, 200);
  let p = (await api('GET', `/api/products/${created.id}`)).json.product;
  assert.deepEqual(JSON.parse(p.gallery_images), PRODUCT.gallery_images);
  assert.equal(p.is_featured, 0);
  assert.equal(p.reliability_verified, 0);

  p = (await api('PUT', `/api/admin/products/${created.id}`, { shopee_price: null })).json.product;
  assert.equal(p.shopee_price, null);
  assert.equal(p.tiktok_price, 12);
});

test('ratings survive a server restart', async () => {
  await stopServer();
  await startServer();
  const p = (await api('GET', '/api/products?q=%23900')).json.products[0];
  assert.deepEqual([p.shopee_rating, p.tiktok_rating, p.lazada_rating], [4.8, 4.8, 4.2]);
});

test('double-clicking drip publish starts one job', async () => {
  const body = { topic: 'QA', posts: [{ content: 'satu' }] };
  const res = await Promise.all([
    api('POST', '/api/threads/sahabah/publish-drip', body),
    api('POST', '/api/threads/sahabah/publish-drip', body),
  ]);
  assert.deepEqual(res.map((r) => r.status).sort(), [202, 409]);
});

test('a failed drip resumes after the posts already sent, also across a restart', async () => {
  const dripDone = async () => {
    for (let i = 0; i < 100; i++) {
      const { json } = await api('GET', '/api/threads/sahabah/drip-status');
      if (!json.running) return json;
      await new Promise((r) => realSetTimeout(r, 200));
    }
    throw new Error('drip did not finish');
  };
  await dripDone();
  const posts = ['satu', 'dua', 'tiga'].map((content) => ({ content }));
  const draft = (await api('POST', '/api/threads/drafts', { topic: 'Resume', posts, postType: 'thread' })).json;
  const publish = (list = posts) =>
    api('POST', '/api/threads/sahabah/publish-drip', { topic: 'Resume', posts: list, draftId: draft.id });
  const log = path.join(TMP, 'sent.log');
  fs.rmSync(log, { force: true });

  await publish();
  assert.equal((await dripDone()).status, 'failed');
  await stopServer();
  await startServer();
  assert.equal((await publish(posts.slice(1))).status, 409);

  fs.writeFileSync(path.join(TMP, 'dua-ok'), '');
  assert.equal((await publish()).json.job.current, 1);
  assert.equal((await dripDone()).status, 'completed');
  const sent = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(sent.map((s) => s.text), ['satu', 'dua', 'tiga']);
  assert.equal(sent[1].reply_to_id, 'id-id-satu');
});

test('changed script text sets aside the old narration block', async () => {
  const refs = path.join(CERITA_ROOT, 'abu-lubabah', 'narasi_v5');
  fs.mkdirSync(refs, { recursive: true });
  for (const f of ['ref_warm.wav', 'ref_dramatic.wav']) fs.writeFileSync(path.join(refs, f), 'x');
  const shots = (first) => [
    { raw_text: first, voice_mode: 'warm' },
    { raw_text: 'Babak kedua kekal.', voice_mode: 'dramatic' },
    { raw_text: 'Babak ketiga kekal.', voice_mode: 'warm' },
  ];
  const { project } = (await api('POST', '/api/video/projects', { title: 'QA', shots: shots('Lama.') })).json;
  const url = `/api/video/projects/${project.id}`;
  const blocks = path.join(CERITA_ROOT, project.slug, 'narasi', 'blocks');
  const generate = async () => {
    assert.equal((await api('POST', `${url}/audio/generate`, {})).status, 200);
    for (let i = 0; i < 40 && (await api('GET', url)).json.project.job.running; i++) {
      await new Promise((r) => realSetTimeout(r, 250));
    }
  };
  await generate();
  for (const b of ['b01', 'b02', 'b03']) fs.writeFileSync(path.join(blocks, `${b}.wav`), 'old');
  await api('PUT', url, { shots: shots('Baharu.') });
  await generate();
  assert.deepEqual(fs.readdirSync(blocks).sort(), ['b01.wav.bak', 'b02.wav', 'b03.wav']);
});

test('Flow clips: Prophet scenes stay stills, replaced clips are removed, paths are jailed', async () => {
  const { parseVideoStoryboardOutput } = await import('../../server/ai/videoStoryboard.js');
  const parsed = parseVideoStoryboardOutput(
    JSON.stringify({
      shots: [
        { raw_text: 'Baginda s.a.w. tersenyum.', keep_still: false },
        { raw_text: 'Kafilah berjalan.', keep_still: false },
        { raw_text: 'Rumah itu sunyi.', keep_still: true },
      ],
    })
  );
  assert.deepEqual(parsed.shots.map((s) => s.keep_still), [true, false, true]);

  const { project } = (await api('POST', '/api/video/projects', { title: 'Klip', shots: parsed.shots })).json;
  const url = `/api/video/projects/${project.id}`;
  const pub = path.join(CERITA_ROOT, project.slug, 'film2', 'public');
  const upload = async (bytes) => {
    const body = new FormData();
    body.append('file', new Blob([bytes]), 'k.mp4');
    const res = await realFetch(`${BASE}${url}/shots/2/video`, { method: 'POST', headers, body });
    return { status: res.status, json: await res.json() };
  };
  assert.equal((await upload('not a video at all')).status, 400);
  const first = (await upload('\0\0\0\x18ftypmp42')).json.project.shots[1];
  assert.ok(first.hasVideo);
  const second = (await upload('\0\0\0\x18ftypmp42')).json.project.shots[1];
  assert.ok(!fs.existsSync(path.join(pub, first.video_rel)), 'replaced clip left on disk');
  assert.ok(fs.existsSync(path.join(pub, second.video_rel)));

  // A user can open a still scene, and that choice survives a save
  const opened = parsed.shots.map((s) => ({ ...s, keep_still: false, video_rel: '../../../secret.mp4' }));
  const saved = (await api('PUT', url, { shots: opened })).json.project.shots;
  assert.deepEqual(saved.map((s) => s.keep_still), [false, false, false]);
  assert.deepEqual(saved.map((s) => s.video_rel), ['', '', '']);
});

test('bad input and aborted downloads do not crash the server', async () => {
  const bad = await api('POST', '/api/threads/publish', { topic: 'x', posts: '{bad' }).catch(() => null);
  assert.ok(await alive(), 'server died on malformed posts JSON');
  assert.equal(bad.status, 500);
  assert.ok(bad.json.error);

  const name = `qa_abort_${Date.now()}.png`;
  const file = path.join(ROOT, 'public', 'uploads', 'threads', name);
  fs.writeFileSync(file, Buffer.alloc(30 * 1024 * 1024));
  try {
    await new Promise((resolve) => {
      const req = http.get(`${BASE}/api/uploads/${name}`, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => {});
    });
    await new Promise((r) => realSetTimeout(r, 500));
    assert.ok(await alive(), 'server died on aborted download');
  } finally {
    fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('video dialog lists draft and published Sahabah stories without promo posts', async () => {
  const sdb = new Database(SERVER_DB);
  const add = (topic, type, draft) =>
    Number(
      sdb
        .prepare('INSERT INTO threads_posts (topic, posts, post_type, is_draft) VALUES (?, ?, ?, ?)')
        .run(topic, JSON.stringify([{ content: 'Babak satu.' }, { content: 'Try beli dekat sini https://s.shopee.com.my/x' }, 'Babak dua.']), type, draft)
        .lastInsertRowid
    );
  const history = sdb.prepare("INSERT INTO sahabah_story_history (sahabah_name, story_title, draft_id, status, created_at) VALUES ('x', ?, ?, ?, ?)");
  const draft = add('Tajuk diedit', 'thread', 'true');
  history.run('Tajuk asal', draft, 'draft', PAST);
  const published = add('Kisah publish', 'thread', 'false');
  history.run('Kisah publish', 999999, 'published', PAST);
  add('Bukan sahabah', 'thread', 'true');
  sdb.close();

  const { json } = await api('GET', '/api/video/stories');
  assert.deepEqual(json.stories.map((s) => [s.id, s.isDraft]), [[published, false], [draft, true]]);
  assert.equal(json.stories[1].title, 'Tajuk diedit');
  assert.equal(json.stories[1].text, 'Babak satu.\n\nBabak dua.');
});

test('remote job goes to the waiting PC tab and its result comes back once', async () => {
  const bad = await api('POST', '/api/relay/jobs', { type: 'BAH_ANYTHING_START', requestId: 'r0' });
  assert.equal(bad.status, 400);
  assert.equal((await realFetch(`${BASE}/api/relay/next`)).status, 401);

  const tab = api('GET', '/api/relay/next');
  await new Promise((r) => realSetTimeout(r, 300)); // the tab must be waiting, or the server opens Chrome
  const job = { type: 'BAH_GEMINI_STORY_START', requestId: 'r1', payload: { a: 1 } };
  assert.equal((await api('POST', '/api/relay/jobs', job)).status, 202);
  assert.deepEqual((await tab).json, job);

  await api('POST', '/api/relay/events', { type: 'BAH_GEMINI_STORY_PROGRESS', requestId: 'r1', message: 'x' });
  await api('POST', '/api/relay/events', { type: 'BAH_GEMINI_STORY_RESULT', requestId: 'r1', ok: true });
  const { json } = await api('GET', '/api/relay/jobs/r1?after=1');
  assert.deepEqual(json.events.map((e) => e.type), ['BAH_GEMINI_STORY_RESULT']);
  assert.equal((await api('GET', '/api/relay/jobs/missing')).status, 404);
});
