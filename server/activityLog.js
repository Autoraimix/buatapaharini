import db from './db.js';

let insertCounter = 0;

function normalizeTimestamp(raw) {
  if (!raw) return new Date().toISOString();
  const str = String(raw).trim();
  if (!str) return new Date().toISOString();
  // Convert SQLite datetime('now') "YYYY-MM-DD HH:MM:SS" to ISO UTC
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
    return `${str.replace(' ', 'T')}.000Z`;
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function scrubMetadata(val, depth = 0) {
  if (val === null || val === undefined) return val;
  if (depth > 3) return '[truncated]';
  if (typeof val === 'string') {
    if (val.startsWith('data:image/') || val.startsWith('data:video/')) {
      return `[media data URL (${val.length} chars)]`;
    }
    return val.length > 240 ? `${val.slice(0, 240)}...` : val;
  }
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (Array.isArray(val)) {
    return val.slice(0, 12).map((item) => scrubMetadata(item, depth + 1));
  }
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (/password|token|secret|api_?key|authorization/i.test(k)) {
        out[k] = '[REDACTED]';
        continue;
      }
      if (/^(data|dataUrl|referenceDataUrl|files)$/i.test(k)) {
        if (Array.isArray(v)) out[k] = `[${v.length} file(s)]`;
        else if (typeof v === 'string') out[k] = `[omitted (${v.length} chars)]`;
        else out[k] = '[omitted]';
        continue;
      }
      if (k === 'content' && typeof v === 'string' && v.length > 240) {
        out[k] = `${v.slice(0, 240)}...`;
        continue;
      }
      out[k] = scrubMetadata(v, depth + 1);
    }
    return out;
  }
  return String(val).slice(0, 240);
}

function serializeMetadata(metadata) {
  if (metadata === null || metadata === undefined) return null;
  try {
    const scrubbed = scrubMetadata(metadata);
    const json = JSON.stringify(scrubbed);
    if (!json) return null;
    if (json.length <= 2000) return json;
    return JSON.stringify({ truncated: true, preview: json.slice(0, 1900) });
  } catch {
    return null;
  }
}

export function recordActivityLog({
  status = 'success',
  category = 'system',
  action,
  message = '',
  actor = 'system',
  method = null,
  path = null,
  httpStatus = null,
  durationMs = null,
  metadata = null,
  createdAt = null,
} = {}) {
  try {
    const normalizedStatus =
      status === 'error' || (Number.isFinite(httpStatus) && httpStatus >= 400)
        ? 'error'
        : 'success';
    const normalizedCategory = String(category || 'system').trim().toLowerCase() || 'system';
    const normalizedAction = String(action || 'System Activity').trim().slice(0, 180);
    const normalizedMessage = String(message || '').trim().slice(0, 1000);
    const normalizedActor = String(actor || 'system').trim().slice(0, 80);
    const serializedMeta = serializeMetadata(metadata);
    const isoTime = normalizeTimestamp(createdAt);

    const info = db
      .prepare(
        `INSERT INTO activity_logs
          (status, category, action, message, actor, method, path, http_status, duration_ms, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        normalizedStatus,
        normalizedCategory,
        normalizedAction,
        normalizedMessage,
        normalizedActor,
        method ? String(method).slice(0, 16) : null,
        path ? String(path).slice(0, 240) : null,
        Number.isFinite(httpStatus) ? httpStatus : null,
        Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : null,
        serializedMeta,
        isoTime
      );

    insertCounter++;
    if (insertCounter % 50 === 0) {
      db.prepare(
        'DELETE FROM activity_logs WHERE id NOT IN (SELECT id FROM activity_logs ORDER BY id DESC LIMIT 5000)'
      ).run();
    }

    return {
      id: Number(info.lastInsertRowid),
      status: normalizedStatus,
      category: normalizedCategory,
      action: normalizedAction,
      message: normalizedMessage,
      actor: normalizedActor,
      method,
      path,
      http_status: Number.isFinite(httpStatus) ? httpStatus : null,
      duration_ms: Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : null,
      metadata: serializedMeta ? JSON.parse(serializedMeta) : null,
      created_at: isoTime,
    };
  } catch {
    return null;
  }
}

export function backfillHistoricalActivityLogs() {
  try {
    const done = db
      .prepare("SELECT value FROM settings WHERE key = 'activity_logs_backfilled_v1'")
      .get();
    if (done?.value === '1') return;

    const entries = [];

    // 1. Catalog notifications
    try {
      const notifs = db
        .prepare('SELECT product_id, code, title, message, kind, created_at FROM notifications ORDER BY id ASC LIMIT 200')
        .all();
      for (const n of notifs) {
        entries.push({
          status: 'success',
          category: 'catalog',
          action: n.title || 'Catalog Updated',
          message: n.message || '',
          actor: 'admin',
          metadata: { source: 'notifications', kind: n.kind, code: n.code, productId: n.product_id },
          createdAt: n.created_at,
        });
      }
    } catch {
      // Ignore missing table during partial setup
    }

    // 2. Sahabah story history
    try {
      const stories = db
        .prepare('SELECT id, sahabah_name, story_title, promo_placement, thread_count, engine_used, status, created_at FROM sahabah_story_history ORDER BY id ASC LIMIT 200')
        .all();
      for (const s of stories) {
        entries.push({
          status: s.status === 'failed' ? 'error' : 'success',
          category: s.engine_used === 'gemini-extension' ? 'ai' : 'threads',
          action: `Sahabah Story (${s.engine_used || 'ai'}) • ${s.sahabah_name}`,
          message: `${s.story_title} (${s.thread_count} threads, promo: ${s.promo_placement}, status: ${s.status})`,
          actor: 'admin',
          metadata: { source: 'sahabah_story_history', id: s.id, engine: s.engine_used, status: s.status },
          createdAt: s.created_at,
        });
      }
    } catch {
      // Ignore
    }

    // 3. Published / failed Threads posts
    try {
      const posts = db
        .prepare("SELECT id, topic, personas, post_type, status, error_message, threads_post_id, published_at, created_at FROM threads_posts WHERE is_draft = 'false' ORDER BY id ASC LIMIT 200")
        .all();
      for (const p of posts) {
        const isErr = p.status === 'failed' || p.status === 'error';
        entries.push({
          status: isErr ? 'error' : 'success',
          category: 'threads',
          action: isErr ? `Threads Post Failed • ${p.topic}` : `Threads Post Published • ${p.topic}`,
          message: isErr
            ? p.error_message || 'Threads publish failed'
            : `Published ${p.post_type || 'post'} (${p.personas || 'default'})${p.threads_post_id ? ` • ID: ${p.threads_post_id}` : ''}`,
          actor: 'threads-worker',
          metadata: { source: 'threads_posts', id: p.id, postType: p.post_type, threadsPostId: p.threads_post_id },
          createdAt: p.published_at || p.created_at,
        });
      }
    } catch {
      // Ignore
    }

    // 4. Automation events
    try {
      const events = db
        .prepare('SELECT id, type, severity, error_message, error_code, fix_applied, fix_outcome, created_at FROM automation_events ORDER BY id ASC LIMIT 200')
        .all();
      for (const ev of events) {
        entries.push({
          status: 'error',
          category: 'threads',
          action: `Automation Event • ${ev.type}`,
          message: ev.error_message || 'Automation error recorded',
          actor: 'automation',
          metadata: {
            source: 'automation_events',
            id: ev.id,
            severity: ev.severity,
            errorCode: ev.error_code,
            fixApplied: ev.fix_applied,
            fixOutcome: ev.fix_outcome,
          },
          createdAt: ev.created_at,
        });
      }
    } catch {
      // Ignore
    }

    // 5. AI cost logs
    try {
      const aiLogs = db
        .prepare('SELECT id, model, module, prompt_tokens, completion_tokens, estimated_cost_usd, created_at FROM ai_cost_logs ORDER BY id ASC LIMIT 200')
        .all();
      for (const a of aiLogs) {
        entries.push({
          status: 'success',
          category: 'ai',
          action: `OpenRouter AI • ${a.module || 'task'}`,
          message: `Model ${a.model} (${(a.prompt_tokens || 0) + (a.completion_tokens || 0)} tokens)`,
          actor: 'openrouter',
          metadata: {
            source: 'ai_cost_logs',
            id: a.id,
            model: a.model,
            module: a.module,
            estimatedCostUsd: a.estimated_cost_usd,
          },
          createdAt: a.created_at,
        });
      }
    } catch {
      // Ignore
    }

    // 6. Storefront outbound clicks (latest 200)
    try {
      const clicks = db
        .prepare(
          `SELECT c.id, c.product_id, c.platform, c.created_at, p.code, p.title
           FROM click_events c
           LEFT JOIN products p ON p.id = c.product_id
           ORDER BY c.id DESC LIMIT 200`
        )
        .all();
      for (const c of clicks) {
        entries.push({
          status: 'success',
          category: 'storefront',
          action: `Outbound Store Click${c.code ? ` • ${c.code}` : ''}`,
          message: `${String(c.platform || '').toUpperCase()} click on ${c.title || `Product #${c.product_id}`}`,
          actor: 'shopper',
          metadata: { source: 'click_events', id: c.id, productId: c.product_id, platform: c.platform },
          createdAt: c.created_at,
        });
      }
    } catch {
      // Ignore
    }

    entries.sort((a, b) => normalizeTimestamp(a.createdAt).localeCompare(normalizeTimestamp(b.createdAt)));

    const insertStmt = db.prepare(
      `INSERT INTO activity_logs
        (status, category, action, message, actor, method, path, http_status, duration_ms, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const tx = db.transaction((rows) => {
      for (const r of rows) {
        insertStmt.run(
          r.status,
          r.category,
          r.action,
          r.message,
          r.actor,
          null,
          null,
          null,
          null,
          serializeMetadata(r.metadata),
          normalizeTimestamp(r.createdAt)
        );
      }
      db.prepare(
        "INSERT INTO settings (key, value) VALUES ('activity_logs_backfilled_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
      ).run();
    });

    tx(entries);
  } catch {
    // Non-fatal backfill safeguard
  }
}

function inferFallbackCategory(reqPath) {
  if (reqPath.includes('/chrome')) return 'chrome';
  if (reqPath.includes('/personas') || reqPath.includes('/ai/') || reqPath.includes('/sahabah')) return 'ai';
  if (reqPath.includes('/threads')) return 'threads';
  if (reqPath.includes('/admin/login') || reqPath.includes('/admin/logout') || reqPath.includes('/admin/change-password')) return 'auth';
  if (reqPath.includes('/products') || reqPath.includes('/import') || reqPath.includes('/export') || reqPath.includes('/upload') || reqPath.includes('/sync')) return 'catalog';
  return 'system';
}

function describeApiActivity({ req, res, reqPath, durationMs, capturedBody }) {
  const method = req.method;
  const statusCode = res.statusCode;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const errMsg = capturedBody?.error || capturedBody?.message || '';
  const redirectLoc = String(res.getHeader('Location') || '');

  const isFetchMetaFail =
    reqPath === '/api/admin/fetch-meta' && ['error', 'blocked'].includes(capturedBody?.status);
  const isOAuthFail =
    reqPath === '/api/threads/oauth/callback' && redirectLoc.includes('oauth=error');
  const isError = statusCode >= 400 || isFetchMetaFail || isOAuthFail;
  const status = isError ? 'error' : 'success';

  const defaultActor = req.adminUser || (reqPath.includes('/chrome-extension/') ? 'extension' : 'system');

  // Auth
  if (reqPath === '/api/admin/login') {
    const userLabel = body.username || capturedBody?.username || 'admin';
    return {
      status,
      category: 'auth',
      actor: String(userLabel),
      action: isError ? 'Admin Sign-In Failed' : 'Admin Signed In',
      message: isError ? errMsg || `Invalid login attempt for "${userLabel}"` : `Signed in as "${userLabel}"`,
      metadata: { username: userLabel },
    };
  }
  if (reqPath === '/api/admin/logout') {
    return {
      status,
      category: 'auth',
      actor: defaultActor,
      action: isError ? 'Admin Sign-Out Failed' : 'Admin Signed Out',
      message: isError ? errMsg : `Signed out (${defaultActor})`,
    };
  }
  if (reqPath === '/api/admin/change-password') {
    return {
      status,
      category: 'auth',
      actor: defaultActor,
      action: isError ? 'Password Change Failed' : 'Admin Credentials Updated',
      message: isError ? errMsg : `Updated credentials for "${capturedBody?.username || body.username || defaultActor}"`,
    };
  }

  // Catalog
  if (reqPath === '/api/admin/products' && method === 'POST') {
    const p = capturedBody?.product;
    return {
      status,
      category: 'catalog',
      actor: defaultActor,
      action: isError ? 'Product Creation Failed' : `Product Created${p?.code ? ` • ${p.code}` : ''}`,
      message: isError ? errMsg : `${p?.title || body.title || 'New product'} added to catalog`,
      metadata: p ? { id: p.id, code: p.code, category: p.category_slug } : { title: body.title },
    };
  }
  if (/^\/api\/admin\/products\/\d+$/.test(reqPath) && method === 'PUT') {
    const p = capturedBody?.product;
    return {
      status,
      category: 'catalog',
      actor: defaultActor,
      action: isError ? 'Product Update Failed' : `Product Updated${p?.code ? ` • ${p.code}` : ''}`,
      message: isError ? errMsg : `${p?.title || body.title || 'Product'} updated`,
      metadata: p ? { id: p.id, code: p.code, reliability: p.reliability_score } : undefined,
    };
  }
  if (/^\/api\/admin\/products\/\d+$/.test(reqPath) && method === 'DELETE') {
    return {
      status,
      category: 'catalog',
      actor: defaultActor,
      action: isError ? 'Product Deletion Failed' : 'Product Deleted',
      message: isError ? errMsg : `Deleted product ${reqPath.split('/').pop()}`,
    };
  }
  if (reqPath === '/api/admin/import') {
    return {
      status,
      category: 'catalog',
      actor: defaultActor,
      action: isError ? 'Bulk Catalog Import Failed' : 'Bulk Catalog Import',
      message: isError
        ? errMsg
        : `Imported ${capturedBody?.importedCount ?? 0} product(s)${capturedBody?.skipped?.length ? `, skipped ${capturedBody.skipped.length}` : ''}`,
      metadata: { format: body.format, importedCount: capturedBody?.importedCount, skippedCount: capturedBody?.skipped?.length || 0 },
    };
  }
  if (reqPath === '/api/admin/export') {
    const fmt = String(req.query?.format || 'json').toUpperCase();
    return {
      status,
      category: 'catalog',
      actor: defaultActor,
      action: isError ? `Catalog Export (${fmt}) Failed` : `Catalog Exported (${fmt})`,
      message: isError ? errMsg : `Exported catalog in ${fmt} format`,
    };
  }
  if (reqPath === '/api/admin/upload') {
    return {
      status,
      category: 'catalog',
      actor: defaultActor,
      action: isError ? 'Image Upload Failed' : 'Product Image Uploaded',
      message: isError ? errMsg : `Uploaded ${capturedBody?.url || 'product image'}`,
    };
  }
  if (reqPath === '/api/admin/sync-all') {
    return {
      status,
      category: 'catalog',
      actor: defaultActor,
      action: isError ? 'Sync All Prices Failed' : 'Sync All Prices',
      message: isError
        ? errMsg
        : `Checked ${capturedBody?.total ?? 0} product(s): ${capturedBody?.syncedProducts ?? 0} refreshed, ${capturedBody?.blockedPlatforms ?? 0} blocked`,
      metadata: capturedBody,
    };
  }
  if (reqPath === '/api/admin/fetch-meta') {
    return {
      status,
      category: 'catalog',
      actor: defaultActor,
      action: isError ? 'Store Metadata Fetch Failed' : 'Store Metadata Fetched',
      message: isError
        ? capturedBody?.message || errMsg || `Could not fetch metadata (${capturedBody?.status || statusCode})`
        : `Fetched metadata for ${body.url || 'product URL'}`,
      metadata: { url: body.url, fetchStatus: capturedBody?.status, price: capturedBody?.price },
    };
  }

  // Storefront
  if (/^\/api\/products\/\d+\/click$/.test(reqPath) && method === 'POST') {
    const p = capturedBody?.product;
    const plat = String(body.platform || '').toUpperCase();
    return {
      status,
      category: 'storefront',
      actor: 'shopper',
      action: isError ? 'Outbound Click Failed' : `Outbound Store Click${p?.code ? ` • ${p.code}` : ''}`,
      message: isError ? errMsg : `${plat || 'Store'} click on ${p?.title || `Product #${reqPath.split('/')[3]}`}`,
      metadata: { platform: body.platform, productId: p?.id, code: p?.code },
    };
  }
  if (/^\/api\/products\/\d+\/sync-prices$/.test(reqPath) && method === 'POST') {
    const p = capturedBody?.product;
    return {
      status,
      category: 'storefront',
      actor: 'shopper',
      action: isError ? 'Live Price Sync Failed' : `Live Product Price Sync${p?.code ? ` • ${p.code}` : ''}`,
      message: isError ? errMsg : `Refreshed live storefront prices for ${p?.title || 'product'}`,
    };
  }

  // Chrome & Extension
  if (reqPath === '/api/admin/chrome/launch') {
    return {
      status,
      category: 'chrome',
      actor: defaultActor,
      action: isError ? 'Real Chrome Launch Failed' : 'Real Chrome Launched',
      message: isError ? errMsg : capturedBody?.message || 'Real Chrome ready on CDP port 9222',
    };
  }
  if (reqPath === '/api/admin/chrome/sync-start') {
    const count = Array.isArray(body.urls)
      ? body.urls.length
      : String(body.urls || '').split(/\r?\n/).filter((u) => /^https?:\/\//i.test(u.trim())).length;
    return {
      status,
      category: 'chrome',
      actor: defaultActor,
      action: isError ? 'Chrome Bulk Sync Start Failed' : 'Chrome Bulk Sync Started',
      message: isError ? errMsg : `Queued ${capturedBody?.total || count} link(s) (${body.headless ? 'Headless' : 'Visible Chrome'})`,
      metadata: { total: capturedBody?.total || count, headless: Boolean(body.headless), category: body.categorySlug },
    };
  }
  if (reqPath === '/api/admin/chrome/sync-stop') {
    return {
      status,
      category: 'chrome',
      actor: defaultActor,
      action: isError ? 'Chrome Sync Stop Failed' : 'Chrome Bulk Sync Stopped',
      message: isError ? errMsg : `Stopped (${capturedBody?.completed ?? 0}/${capturedBody?.total ?? 0} completed)`,
    };
  }
  if (reqPath === '/api/admin/chrome/sync-clear') {
    return {
      status,
      category: 'chrome',
      actor: defaultActor,
      action: isError ? 'Chrome Queue Clear Failed' : 'Chrome Sync Queue Cleared',
      message: isError ? errMsg : 'Cleared Chrome bulk sync queue',
    };
  }
  if (reqPath === '/api/admin/chrome/extract-one') {
    const d = capturedBody?.data;
    return {
      status,
      category: 'chrome',
      actor: defaultActor,
      action: isError ? 'Chrome Extract Failed' : 'Chrome Single-Link Extract',
      message: isError
        ? errMsg
        : `Extracted ${d?.title || body.url || 'product'} (${String(d?.platform || '').toUpperCase()}${d?.price ? ` • RM ${d.price}` : ''})`,
      metadata: { url: body.url, headless: Boolean(body.headless), platform: d?.platform, price: d?.price },
    };
  }
  if (reqPath === '/api/admin/chrome-extension/import') {
    const p = capturedBody?.product;
    const act = capturedBody?.action === 'updated' ? 'Attached' : 'Saved';
    return {
      status,
      category: 'chrome',
      actor: 'extension',
      action: isError
        ? 'Extension Clipper Import Failed'
        : `Extension Clipper ${act}${p?.code ? ` • ${p.code}` : ''}`,
      message: isError
        ? errMsg
        : `${act} ${p?.title || body.title || body.url} (${String(body.platform || 'store').toUpperCase()}, ${capturedBody?.savedImageCount ?? 0} images)`,
      metadata: { url: body.url, platform: body.platform, action: capturedBody?.action, code: p?.code },
    };
  }

  // Gemini & AI
  if (reqPath.startsWith('/api/personas')) {
    return {
      status,
      category: 'ai',
      actor: defaultActor,
      action: isError ? 'Persona Action Failed' : `Persona ${method === 'DELETE' ? 'Deleted' : method === 'PUT' ? 'Updated' : 'Saved'}`,
      message: isError ? errMsg : `${body.name || reqPath}`,
    };
  }
  if (reqPath === '/api/ai/generate-threads') {
    return {
      status,
      category: 'ai',
      actor: defaultActor,
      action: isError ? 'AI Threads Generation Failed' : 'AI Threads Generated',
      message: isError ? errMsg : `Generated ${capturedBody?.posts?.length ?? 0} post(s) for "${body.topic || 'topic'}"`,
    };
  }
  if (reqPath === '/api/threads/sahabah/prompts') {
    return {
      status,
      category: 'ai',
      actor: defaultActor,
      action: isError ? 'Sahabah Prompts Build Failed' : 'Sahabah 2-Agent Prompts Prepared',
      message: isError ? errMsg : `Prepared ${capturedBody?.targetThreads ?? body.targetThreads ?? 14}-thread prompts for ${body.personaName || 'default voice'}`,
    };
  }
  if (reqPath === '/api/threads/sahabah/draft') {
    return {
      status,
      category: 'ai',
      actor: body.engineUsed === 'gemini-extension' ? 'extension' : defaultActor,
      action: isError ? 'Sahabah Draft Save Failed' : 'Sahabah Story Draft Saved',
      message: isError
        ? errMsg
        : `Saved "${capturedBody?.draft?.topic || capturedBody?.storyMeta?.storyTitle || 'Sahabah story'}" (${capturedBody?.draft?.posts?.length ?? 0} threads via ${body.engineUsed || 'gemini-extension'})`,
      metadata: { engineUsed: body.engineUsed, promoPlacement: body.promoPlacement, threadCount: capturedBody?.draft?.posts?.length },
    };
  }
  if (reqPath === '/api/threads/sahabah/generate') {
    return {
      status,
      category: 'ai',
      actor: 'openrouter',
      action: isError ? 'Sahabah OpenRouter Story Failed' : 'Sahabah Story Generated (OpenRouter)',
      message: isError
        ? errMsg
        : `Generated "${capturedBody?.draft?.topic || 'Sahabah story'}" (${capturedBody?.draft?.posts?.length ?? 0} threads)`,
    };
  }
  if (reqPath === '/api/threads/sahabah/image-prompts') {
    return {
      status,
      category: 'ai',
      actor: defaultActor,
      action: isError ? 'Sahabah Image Prompts Failed' : 'Sahabah Image Prompts Built',
      message: isError ? errMsg : `Built ${capturedBody?.prompts?.length ?? 0} visual prompt(s) for "${body.topic || 'story'}"`,
    };
  }
  if (reqPath === '/api/threads/suggest-topics') {
    return {
      status,
      category: 'ai',
      actor: defaultActor,
      action: isError ? 'AI Topic Suggestion Failed' : 'AI Topics Suggested',
      message: isError ? errMsg : 'Generated topic suggestions via OpenRouter',
    };
  }
  if (reqPath === '/api/threads/content-edits' || reqPath.startsWith('/api/threads/topic-templates')) {
    return {
      status,
      category: 'ai',
      actor: defaultActor,
      action: isError ? 'AI Template / Edit Save Failed' : 'AI Template / Edit Updated',
      message: isError ? errMsg : `${method} ${reqPath}`,
    };
  }

  // Threads
  if (reqPath === '/api/media/upload') {
    return {
      status,
      category: 'threads',
      actor: defaultActor,
      action: isError ? 'Threads Media Upload Failed' : 'Threads Media Uploaded',
      message: isError ? errMsg : `Uploaded ${capturedBody?.files?.length ?? 1} media file(s)`,
    };
  }
  if (reqPath.startsWith('/api/threads/drafts')) {
    return {
      status,
      category: 'threads',
      actor: defaultActor,
      action: isError ? 'Threads Draft Action Failed' : `Threads Draft ${method === 'DELETE' ? 'Deleted' : method === 'PATCH' ? 'Updated' : 'Saved'}`,
      message: isError ? errMsg : `${body.topic || capturedBody?.topic || reqPath}`,
    };
  }
  if (reqPath === '/api/threads/sahabah/publish-drip') {
    return {
      status,
      category: 'threads',
      actor: defaultActor,
      action: isError ? 'Sahabah Drip Publish Start Failed' : 'Sahabah Story Drip Started',
      message: isError
        ? errMsg
        : `Started drip publish (${capturedBody?.job?.total ?? 0} threads) to ${capturedBody?.job?.accountUsername || 'Threads'}`,
    };
  }
  if (reqPath === '/api/threads/sahabah/stop-drip') {
    return {
      status,
      category: 'threads',
      actor: defaultActor,
      action: isError ? 'Sahabah Drip Stop Failed' : 'Sahabah Story Drip Stop Requested',
      message: isError ? errMsg : `Stop requested for "${capturedBody?.job?.topic || 'story'}"`,
    };
  }
  if (reqPath === '/api/threads/oauth/callback') {
    let msg = 'Connected Threads account via OAuth';
    try {
      const u = new URL(redirectLoc, 'http://localhost');
      if (isOAuthFail) msg = u.searchParams.get('message') || 'Threads OAuth authorization failed';
      else if (u.searchParams.get('username')) msg = `Connected Threads account @${u.searchParams.get('username')}`;
    } catch {
      // Keep default message
    }
    return {
      status,
      category: 'threads',
      actor: 'oauth',
      action: isOAuthFail ? 'Threads OAuth Failed' : 'Threads OAuth Connected',
      message: msg,
    };
  }
  if (reqPath.startsWith('/api/threads/')) {
    return {
      status,
      category: 'threads',
      actor: defaultActor,
      action: isError ? `Threads Action Failed (${method})` : `Threads ${method} ${reqPath.replace('/api/threads/', '')}`,
      message: isError ? errMsg : capturedBody?.message || body.topic || `Completed in ${durationMs}ms`,
    };
  }

  return {
    status,
    category: inferFallbackCategory(reqPath),
    actor: defaultActor,
    action: `${method} ${reqPath}`,
    message: isError ? errMsg || `Request failed (${statusCode})` : capturedBody?.message || 'Completed',
  };
}

export function createActivityLoggerMiddleware() {
  return (req, res, next) => {
    const reqPath = req.path || '';
    if (!reqPath.startsWith('/api/')) return next();

    // Exclude recursive log endpoints and UI banner dismiss
    if (
      reqPath.startsWith('/api/admin/activity-logs') ||
      reqPath.startsWith('/api/relay') ||
      reqPath === '/api/threads/sahabah/dismiss-drip'
    ) {
      return next();
    }

    const startMs = Date.now();
    let capturedBody = null;

    const origJson = res.json.bind(res);
    res.json = (payload) => {
      if (payload && typeof payload === 'object') {
        capturedBody = payload;
      }
      return origJson(payload);
    };

    const origSend = res.send.bind(res);
    res.send = (payload) => {
      if (capturedBody === null && typeof payload === 'string' && payload.startsWith('{')) {
        try {
          capturedBody = JSON.parse(payload);
        } catch {
          // Ignore non-JSON body
        }
      }
      return origSend(payload);
    };

    res.on('finish', () => {
      const method = req.method;
      const statusCode = res.statusCode;
      const isReadMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

      if (isReadMethod) {
        const isTrackedGet =
          reqPath === '/api/admin/export' || reqPath === '/api/threads/oauth/callback';
        const isVerify401 = reqPath === '/api/admin/verify' && statusCode === 401;
        if (!isTrackedGet && (statusCode < 400 || isVerify401)) {
          return;
        }
      }

      // Skip pure TTL cache hit on storefront product price sync
      if (
        method === 'POST' &&
        /^\/api\/products\/\d+\/sync-prices$/.test(reqPath) &&
        statusCode < 400 &&
        capturedBody?.syncReport?.cached === true
      ) {
        return;
      }

      const durationMs = Date.now() - startMs;
      const described = describeApiActivity({ req, res, reqPath, durationMs, capturedBody });

      recordActivityLog({
        status: described.status,
        category: described.category,
        action: described.action,
        message: described.message,
        actor: described.actor,
        method,
        path: reqPath,
        httpStatus: statusCode,
        durationMs,
        metadata: described.metadata,
      });
    });

    next();
  };
}

export function queryActivityLogs({
  status = 'all',
  category = 'all',
  q = '',
  page = 1,
  limit = 25,
} = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 25));
  const safePage = Math.max(1, Number(page) || 1);

  const where = [];
  const params = [];

  if (status === 'success' || status === 'error') {
    where.push('status = ?');
    params.push(status);
  }
  if (category && category !== 'all') {
    where.push('category = ?');
    params.push(String(category).toLowerCase());
  }
  const trimmedQ = String(q || '').trim();
  if (trimmedQ) {
    const like = `%${trimmedQ}%`;
    where.push(
      '(action LIKE ? OR message LIKE ? OR actor LIKE ? OR COALESCE(path, \'\') LIKE ? OR COALESCE(metadata, \'\') LIKE ?)'
    );
    params.push(like, like, like, like, like);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM activity_logs ${whereSql}`)
    .get(...params);
  const total = totalRow?.cnt || 0;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const offset = (clampedPage - 1) * safeLimit;

  const rawItems = db
    .prepare(
      `SELECT id, status, category, action, message, actor, method, path, http_status, duration_ms, metadata, created_at
       FROM activity_logs
       ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, safeLimit, offset);

  const items = rawItems.map((row) => {
    let parsedMeta = null;
    if (row.metadata) {
      try {
        parsedMeta = JSON.parse(row.metadata);
      } catch {
        parsedMeta = row.metadata;
      }
    }
    return {
      ...row,
      metadata: parsedMeta,
    };
  });

  const totalsRow = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successCount,
         SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errorCount
       FROM activity_logs`
    )
    .get();

  const todayPrefix = `${new Date().toISOString().slice(0, 10)}%`;
  const todayRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM activity_logs WHERE created_at LIKE ?')
    .get(todayPrefix);

  const catRows = db
    .prepare('SELECT category, COUNT(*) AS cnt FROM activity_logs GROUP BY category')
    .all();
  const byCategory = Object.fromEntries(catRows.map((r) => [r.category, r.cnt]));

  return {
    items,
    total,
    page: clampedPage,
    limit: safeLimit,
    totalPages,
    summary: {
      total: totalsRow?.total || 0,
      successCount: totalsRow?.successCount || 0,
      errorCount: totalsRow?.errorCount || 0,
      todayCount: todayRow?.cnt || 0,
      byCategory,
    },
  };
}

export function clearActivityLogs({ status = 'all' } = {}) {
  let info;
  if (status === 'success' || status === 'error') {
    info = db.prepare('DELETE FROM activity_logs WHERE status = ?').run(status);
  } else {
    info = db.prepare('DELETE FROM activity_logs').run();
  }
  return info?.changes || 0;
}
