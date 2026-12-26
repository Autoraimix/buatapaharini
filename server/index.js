import 'dotenv/config';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import cron from 'node-cron';
import Layer from 'express/lib/router/layer.js';
import db, { hashPassword, verifyPassword } from './db.js';
import { seedIfEmpty } from './seed.js';
import { fetchProductMetadata } from './priceFetcher.js';
import { queryProducts } from './search.js';
import { createMarketingRouter } from './routes/marketing.js';
import { createVideoGeneratorRouter } from './routes/videoGenerator.js';
import { createRelayRouter } from './routes/relay.js';
import { generateSmartSearchTags, inferCategorySlug, parseTagList } from '../src/utils/autoTags.js';
import { processThreadsQueue } from './ai/threadsQueue.js';
import { processReplyQueue } from './ai/threadsReplies.js';
import { catchUpDailyAutoPosts } from './ai/autoPost.js';
import { startTokenRefreshSchedule, checkAndRefreshExpiringTokens } from './ai/threadsToken.js';
import {
  backfillHistoricalActivityLogs,
  clearActivityLogs,
  createActivityLoggerMiddleware,
  queryActivityLogs,
  recordActivityLog,
} from './activityLog.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const UPLOADS_DIR = path.join(ROOT_DIR, 'public', 'uploads');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Ensure initial categories & sample products exist if DB is empty
seedIfEmpty({ force: false });
backfillHistoricalActivityLogs();

// Express 4 ignores rejected async handlers, and Node then exits on the unhandled rejection
Layer.prototype.handle_request = function handleRequest(req, res, next) {
  if (this.handle.length > 3) return next();
  try {
    this.handle(req, res, next)?.catch?.(next);
  } catch (err) {
    next(err);
  }
};

const app = express();
const PORT = Number(process.env.PORT || 3001);
const PRICE_SYNC_TTL_MINUTES = Number(process.env.PRICE_SYNC_TTL_MINUTES || 360);

app.use(cors());
app.use(express.json({ limit: '75mb' }));
app.use(createActivityLoggerMiddleware());
app.use('/uploads', express.static(UPLOADS_DIR));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '.png').toLowerCase();
      const safeExt = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) ? ext : '.png';
      cb(null, `prod_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${safeExt}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
});

function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({ error: 'Admin authentication required.', code: 'AUTH_REQUIRED' });
  }
  const session = db
    .prepare('SELECT token, username FROM admin_sessions WHERE token = ?')
    .get(token);

  if (!session) {
    return res.status(401).json({ error: 'Admin authentication required.', code: 'AUTH_REQUIRED' });
  }

  db.prepare('UPDATE admin_sessions SET last_activity_at = ? WHERE token = ?').run(Date.now(), token);

  req.adminUser = session.username;
  req.adminToken = token;
  next();
}

function getNextCodeNumber() {
  const rows = db.prepare("SELECT code FROM products WHERE code LIKE '#%'").all();
  let maxNum = 0;
  for (const r of rows) {
    const num = Number.parseInt(String(r.code).replace('#', ''), 10);
    if (Number.isFinite(num) && num > maxNum) maxNum = num;
  }
  return maxNum + 1;
}

function getNextProductCode() {
  return `#${String(getNextCodeNumber()).padStart(3, '0')}`;
}

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && next === '\n') i++;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) {
    rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((cols) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] ?? '';
    });
    return obj;
  });
}

const PLATFORMS = ['shopee', 'tiktok', 'lazada', 'pinduoduo'];

function computeCombinedReliabilityFromRatings(ratings, fallback = 4.8) {
  const valid = ratings
    .map((r) => (r === '' || r === null || r === undefined ? null : Number(r)))
    .filter((r) => Number.isFinite(r) && r >= 1 && r <= 5);
  if (valid.length === 0) {
    const fb = Number(fallback);
    return Number.isFinite(fb) ? Math.min(5, Math.max(1, Number(fb.toFixed(1)))) : 4.8;
  }
  const avg = valid.reduce((sum, r) => sum + r, 0) / valid.length;
  return Math.min(5, Math.max(1, Number(avg.toFixed(1))));
}

function hasAtLeastOnePlatformLink(product) {
  return PLATFORMS.some((pl) => String(product[`${pl}_url`] || '').trim().length > 0);
}

function sanitizeProductInput(body, existing = null, fallbackCode = null) {
  const toNum = (v, fallback = null) => {
    if (v === '' || v === null || v === undefined) return fallback;
    const cleaned = String(v).replace(/^(?:RM|MYR)\s*/i, '').replace(/,/g, '').trim();
    if (!cleaned) return fallback;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : fallback;
  };

  const clampRating = (v, fallback) => {
    const n = toNum(v, fallback);
    if (n === null) return null;
    return Math.min(5, Math.max(1, Number(n.toFixed(1))));
  };

  // CSV cells arrive as strings, so "0" must count as off
  const toFlag = (v) => (v && !['0', 'false', 'no'].includes(String(v).trim().toLowerCase()) ? 1 : 0);

  const platformFields = {};
  const activeRatings = [];

  for (const pl of PLATFORMS) {
    const url = String(body[`${pl}_url`] ?? existing?.[`${pl}_url`] ?? '').trim();
    const price = url ? toNum(body[`${pl}_price`] === undefined ? existing?.[`${pl}_price`] : body[`${pl}_price`]) : null;
    const status = String(
      body[`${pl}_price_status`] ?? existing?.[`${pl}_price_status`] ?? 'manual'
    );
    const rating = url
      ? clampRating(body[`${pl}_rating`], existing?.[`${pl}_rating`] ?? 4.8)
      : null;

    platformFields[`${pl}_url`] = url;
    platformFields[`${pl}_price`] = price;
    platformFields[`${pl}_price_status`] = status;
    platformFields[`${pl}_rating`] = rating;

    if (url && rating !== null) {
      activeRatings.push(rating);
    }
  }

  const reliability_score = computeCombinedReliabilityFromRatings(
    activeRatings,
    body.reliability_score ?? existing?.reliability_score ?? 4.8
  );

  const cleanTitle = String(body.title ?? existing?.title ?? '').trim();
  const cleanDescription = String(body.description ?? existing?.description ?? '').trim();
  const cleanCategorySlug =
    String(body.category_slug ?? existing?.category_slug ?? 'tech').trim() || 'tech';
  const rawTags = String(body.tags ?? existing?.tags ?? '').trim();
  const finalTags =
    parseTagList(rawTags).length >= 5
      ? rawTags
      : generateSmartSearchTags({
          title: cleanTitle,
          description: cleanDescription,
          categorySlug: cleanCategorySlug,
          existingTags: rawTags,
          minTags: 5,
        });

  return {
    code: String(body.code || existing?.code || fallbackCode || getNextProductCode()).trim(),
    title: cleanTitle,
    description: cleanDescription,
    category_slug: cleanCategorySlug,
    tags: finalTags,
    image_url: String(body.image_url ?? existing?.image_url ?? '').trim(),
    gallery_images: (() => {
      const raw = body.gallery_images ?? existing?.gallery_images ?? '[]';
      if (Array.isArray(raw)) {
        return JSON.stringify(raw.map((u) => String(u || '').trim()).filter(Boolean).slice(0, 12));
      }
      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            return JSON.stringify(parsed.map((u) => String(u || '').trim()).filter(Boolean).slice(0, 12));
          }
        } catch {
          return '[]';
        }
      }
      return '[]';
    })(),
    ...platformFields,
    purchase_count: Math.max(0, Math.round(toNum(body.purchase_count, existing?.purchase_count ?? 0))),
    reliability_score,
    reliability_verified:
      body.reliability_verified === undefined
        ? existing?.reliability_verified ?? 1
        : toFlag(body.reliability_verified),
    is_featured:
      body.is_featured === undefined
        ? existing?.is_featured ?? 0
        : toFlag(body.is_featured),
  };
}

function recordCatalogNotification({ productId = null, code = '', title, message, kind = 'update' }) {
  try {
    db.prepare(
      'INSERT INTO notifications (product_id, code, title, message, kind) VALUES (?, ?, ?, ?, ?)'
    ).run(productId, String(code || ''), String(title || 'Catalog Updated'), String(message || ''), kind);
    // Retain latest 100 notifications
    db.prepare(
      'DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY id DESC LIMIT 100)'
    ).run();
  } catch {
    // Non-fatal notification log safeguard
  }
}

// ---------- Public Endpoints ----------

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

app.get('/api/notifications', (_req, res) => {
  const items = db
    .prepare('SELECT id, product_id, code, title, message, kind, created_at FROM notifications ORDER BY id DESC LIMIT 15')
    .all();
  const latestId = items.length > 0 ? items[0].id : 0;
  res.json({ latestId, items });
});

app.get('/api/store-info', (_req, res) => {
  const rows = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'store_%'").all();
  const settings = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const categories = db.prepare('SELECT * FROM categories ORDER BY sort_order ASC, id ASC').all();
  const stats = db
    .prepare(
      'SELECT COUNT(*) AS totalProducts, COALESCE(SUM(purchase_count), 0) AS totalPurchases, COALESCE(SUM(shopee_clicks + tiktok_clicks + lazada_clicks + pinduoduo_clicks), 0) AS totalClicks FROM products'
    )
    .get();
  res.json({ settings, categories, stats });
});

app.get('/api/products', (req, res) => {
  const allProducts = db.prepare('SELECT * FROM products').all();
  const { q, category, sort, minPrice, maxPrice, platform, verifiedOnly } = req.query;

  const result = queryProducts(allProducts, {
    q: q ? String(q) : '',
    category: category ? String(category) : 'all',
    sort: sort ? String(sort) : q ? 'relevance' : 'latest',
    minPrice: minPrice !== undefined && minPrice !== '' ? Number(minPrice) : null,
    maxPrice: maxPrice !== undefined && maxPrice !== '' ? Number(maxPrice) : null,
    platform: platform ? String(platform) : 'all',
    verifiedOnly: verifiedOnly === '1' || verifiedOnly === 'true',
  });

  res.json({
    products: result.items,
    total: result.items.length,
    appliedFilters: result.appliedFilters,
  });
});

app.get('/api/products/:id', (req, res) => {
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!product) return res.status(404).json({ error: 'Product not found.' });
  res.json({ product });
});

// Track outbound affiliate click
app.post('/api/products/:id/click', (req, res) => {
  const { platform } = req.body || {};
  if (!PLATFORMS.includes(platform)) {
    return res.status(400).json({ error: 'Invalid platform.' });
  }
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  const col = `${platform}_clicks`;
  db.prepare(`UPDATE products SET ${col} = ${col} + 1 WHERE id = ?`).run(product.id);
  db.prepare('INSERT INTO click_events (product_id, platform) VALUES (?, ?)').run(
    product.id,
    platform
  );

  const updated = db.prepare('SELECT * FROM products WHERE id = ?').get(product.id);
  res.json({ product: updated });
});

// Best-effort auto price sync when viewing a product or clicking refresh
async function syncSingleProductPrices(product) {
  const fetchedEntries = await Promise.all(
    PLATFORMS.map(async (pl) => {
      const url = product[`${pl}_url`];
      if (!url) return [pl, null];
      return [pl, await fetchProductMetadata(url)];
    })
  );
  const fetchMap = Object.fromEntries(fetchedEntries);

  const updateValues = { id: product.id };
  const activeRatings = [];
  const syncReport = { cached: false };

  for (const pl of PLATFORMS) {
    const url = product[`${pl}_url`];
    const resMeta = fetchMap[pl];
    if (!url || !resMeta) {
      updateValues[`${pl}_price`] = product[`${pl}_price`];
      updateValues[`${pl}_price_status`] = product[`${pl}_price_status`];
      updateValues[`${pl}_rating`] = product[`${pl}_rating`];
      continue;
    }

    syncReport[pl] = resMeta;
    const prevPrice = product[`${pl}_price`];
    const prevStatus = product[`${pl}_price_status`];
    const nextPrice = resMeta.price !== null ? resMeta.price : prevPrice;
    const nextRating = resMeta.rating !== null ? resMeta.rating : product[`${pl}_rating`];
    const nextStatus =
      resMeta.price !== null
        ? 'synced'
        : prevPrice !== null
          ? prevStatus === 'synced'
            ? 'cached'
            : prevStatus
          : resMeta.status;

    updateValues[`${pl}_price`] = nextPrice;
    updateValues[`${pl}_price_status`] = nextStatus;
    updateValues[`${pl}_rating`] = nextRating;
    if (nextRating !== null) activeRatings.push(nextRating);
  }

  updateValues.reliability_score = computeCombinedReliabilityFromRatings(
    activeRatings,
    product.reliability_score
  );

  db.prepare(
    `UPDATE products
     SET shopee_price = @shopee_price, shopee_price_status = @shopee_price_status, shopee_rating = @shopee_rating,
         tiktok_price = @tiktok_price, tiktok_price_status = @tiktok_price_status, tiktok_rating = @tiktok_rating,
         lazada_price = @lazada_price, lazada_price_status = @lazada_price_status, lazada_rating = @lazada_rating,
         pinduoduo_price = @pinduoduo_price, pinduoduo_price_status = @pinduoduo_price_status, pinduoduo_rating = @pinduoduo_rating,
         reliability_score = @reliability_score,
         last_price_sync = datetime('now'),
         updated_at = datetime('now')
     WHERE id = @id`
  ).run(updateValues);

  const updated = db.prepare('SELECT * FROM products WHERE id = ?').get(product.id);
  return { product: updated, syncReport };
}

app.post('/api/products/:id/sync-prices', async (req, res) => {
  const force = Boolean(req.body?.force);
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  if (!force && product.last_price_sync) {
    const lastSyncMs = new Date(product.last_price_sync + 'Z').getTime();
    const ageMinutes = (Date.now() - lastSyncMs) / 60000;
    if (Number.isFinite(ageMinutes) && ageMinutes < PRICE_SYNC_TTL_MINUTES) {
      const cachedReport = { cached: true };
      for (const pl of PLATFORMS) {
        if (product[`${pl}_url`]) {
          cachedReport[pl] = {
            status: product[`${pl}_price_status`],
            price: product[`${pl}_price`],
          };
        }
      }
      return res.json({ product, syncReport: cachedReport });
    }
  }

  const result = await syncSingleProductPrices(product);
  res.json(result);
});

app.post('/api/admin/sync-all', requireAdmin, async (_req, res) => {
  const products = db.prepare('SELECT * FROM products ORDER BY id ASC').all();
  let syncedProducts = 0;
  let syncedPlatforms = 0;
  let blockedPlatforms = 0;
  let errorPlatforms = 0;

  const BATCH_SIZE = 5;
  for (let i = 0; i < products.length; i += BATCH_SIZE) {
    const batch = products.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(batch.map((p) => syncSingleProductPrices(p)));
    for (const { syncReport } of results) {
      let productSynced = false;
      for (const pl of PLATFORMS) {
        const rep = syncReport[pl];
        if (!rep) continue;
        if (rep.status === 'synced') {
          syncedPlatforms++;
          productSynced = true;
        } else if (rep.status === 'blocked') {
          blockedPlatforms++;
        } else {
          errorPlatforms++;
        }
      }
      if (productSynced) syncedProducts++;
    }
  }

  if (syncedProducts > 0) {
    recordCatalogNotification({
      title: 'Prices Refreshed',
      message: `Updated price comparison details across ${syncedProducts} product(s).`,
      kind: 'sync',
    });
  }

  res.json({
    total: products.length,
    syncedProducts,
    syncedPlatforms,
    blockedPlatforms,
    errorPlatforms,
  });
});

// ---------- Admin Auth & Management ----------

app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  const user = db
    .prepare('SELECT id, username, password_hash FROM admin_users WHERE username = ?')
    .get(String(username).trim());

  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  const token = crypto.randomBytes(24).toString('hex');
  db.prepare(
    'INSERT INTO admin_sessions (token, username, last_activity_at) VALUES (?, ?, ?)'
  ).run(token, user.username, Date.now());
  res.json({ token, username: user.username });
});

app.post('/api/admin/logout', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(req.adminToken);
  res.json({ ok: true });
});

app.get('/api/admin/verify', requireAdmin, (req, res) => {
  res.json({ ok: true, username: req.adminUser });
});

app.post('/api/admin/change-password', requireAdmin, (req, res) => {
  const { username, newUsername, currentPassword, newPassword, confirmPassword } = req.body || {};
  if (!currentPassword) {
    return res.status(400).json({ error: 'Current password is required.' });
  }

  const user = db
    .prepare('SELECT id, username, password_hash FROM admin_users WHERE username = ?')
    .get(req.adminUser);

  if (!user || !verifyPassword(currentPassword, user.password_hash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }

  const nextUsername = String(username || newUsername || user.username).trim();
  if (nextUsername.length < 3) {
    return res.status(400).json({ error: 'Username must be at least 3 characters.' });
  }

  let nextHash = user.password_hash;
  if (newPassword && String(newPassword).trim().length > 0) {
    if (String(newPassword) !== String(confirmPassword || '')) {
      return res.status(400).json({ error: 'New password and confirmation password do not match.' });
    }
    if (String(newPassword).trim().length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }
    nextHash = hashPassword(String(newPassword).trim());
  }

  try {
    db.prepare('UPDATE admin_users SET username = ?, password_hash = ? WHERE id = ?').run(
      nextUsername,
      nextHash,
      user.id
    );
    db.prepare('UPDATE admin_sessions SET username = ? WHERE username = ?').run(
      nextUsername,
      user.username
    );
    res.json({ ok: true, username: nextUsername });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/admin/analytics', requireAdmin, (_req, res) => {
  const summary = db
    .prepare(
      `SELECT
         COUNT(*) AS totalProducts,
         COALESCE(SUM(shopee_clicks), 0) AS totalShopeeClicks,
         COALESCE(SUM(tiktok_clicks), 0) AS totalTiktokClicks,
         COALESCE(SUM(lazada_clicks), 0) AS totalLazadaClicks,
         COALESCE(SUM(pinduoduo_clicks), 0) AS totalPinduoduoClicks,
         COALESCE(SUM(purchase_count), 0) AS totalPurchases,
         ROUND(AVG(reliability_score), 2) AS avgReliability
       FROM products`
    )
    .get();

  const topClicked = db
    .prepare(
      `SELECT id, code, title, shopee_clicks, tiktok_clicks, lazada_clicks, pinduoduo_clicks,
              (shopee_clicks + tiktok_clicks + lazada_clicks + pinduoduo_clicks) AS total_clicks
       FROM products ORDER BY total_clicks DESC LIMIT 5`
    )
    .all();

  res.json({ summary, topClicked });
});

// Best-effort metadata preview for a single URL before saving
app.post('/api/admin/fetch-meta', requireAdmin, async (req, res) => {
  const { url } = req.body || {};
  const result = await fetchProductMetadata(url);
  res.json(result);
});

app.post('/api/admin/upload', requireAdmin, upload.single('image'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No image uploaded.' });
  }
  res.json({ url: `/uploads/${req.file.filename}` });
});

app.post('/api/admin/products', requireAdmin, (req, res) => {
  const data = sanitizeProductInput(req.body || {});
  if (!data.title || !data.image_url || !hasAtLeastOnePlatformLink(data)) {
    return res.status(400).json({
      error: 'Title, image URL, and at least one platform link (Shopee, TikTok, Lazada, or Pinduoduo) are required.',
    });
  }

  try {
    const info = db
      .prepare(
        `INSERT INTO products (
          code, title, description, category_slug, tags, image_url, gallery_images,
          shopee_url, shopee_price, shopee_price_status, shopee_rating,
          tiktok_url, tiktok_price, tiktok_price_status, tiktok_rating,
          lazada_url, lazada_price, lazada_price_status, lazada_rating,
          pinduoduo_url, pinduoduo_price, pinduoduo_price_status, pinduoduo_rating,
          purchase_count, reliability_score, reliability_verified,
          is_featured, last_price_sync
        ) VALUES (
          @code, @title, @description, @category_slug, @tags, @image_url, @gallery_images,
          @shopee_url, @shopee_price, @shopee_price_status, @shopee_rating,
          @tiktok_url, @tiktok_price, @tiktok_price_status, @tiktok_rating,
          @lazada_url, @lazada_price, @lazada_price_status, @lazada_rating,
          @pinduoduo_url, @pinduoduo_price, @pinduoduo_price_status, @pinduoduo_rating,
          @purchase_count, @reliability_score, @reliability_verified,
          @is_featured, datetime('now')
        )`
      )
      .run(data);
    const created = db.prepare('SELECT * FROM products WHERE id = ?').get(info.lastInsertRowid);
    recordCatalogNotification({
      productId: created.id,
      code: created.code,
      title: `New Deal Added • ${created.code}`,
      message: `${created.title} is now available for price comparison.`,
      kind: 'create',
    });
    res.status(201).json({ product: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/admin/products/:id', requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Product not found.' });

  const data = sanitizeProductInput(req.body || {}, existing);
  if (!data.title || !data.image_url || !hasAtLeastOnePlatformLink(data)) {
    return res.status(400).json({
      error: 'Title, image URL, and at least one platform link (Shopee, TikTok, Lazada, or Pinduoduo) are required.',
    });
  }

  try {
    db.prepare(
      `UPDATE products SET
        code = @code,
        title = @title,
        description = @description,
        category_slug = @category_slug,
        tags = @tags,
        image_url = @image_url,
        gallery_images = @gallery_images,
        shopee_url = @shopee_url,
        shopee_price = @shopee_price,
        shopee_price_status = @shopee_price_status,
        shopee_rating = @shopee_rating,
        tiktok_url = @tiktok_url,
        tiktok_price = @tiktok_price,
        tiktok_price_status = @tiktok_price_status,
        tiktok_rating = @tiktok_rating,
        lazada_url = @lazada_url,
        lazada_price = @lazada_price,
        lazada_price_status = @lazada_price_status,
        lazada_rating = @lazada_rating,
        pinduoduo_url = @pinduoduo_url,
        pinduoduo_price = @pinduoduo_price,
        pinduoduo_price_status = @pinduoduo_price_status,
        pinduoduo_rating = @pinduoduo_rating,
        purchase_count = @purchase_count,
        reliability_score = @reliability_score,
        reliability_verified = @reliability_verified,
        is_featured = @is_featured,
        updated_at = datetime('now')
       WHERE id = @id`
    ).run({ ...data, id: existing.id });

    const updated = db.prepare('SELECT * FROM products WHERE id = ?').get(existing.id);
    recordCatalogNotification({
      productId: updated.id,
      code: updated.code,
      title: `Deal Updated • ${updated.code}`,
      message: `${updated.title} prices and details were updated.`,
      kind: 'update',
    });
    res.json({ product: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT id, code, title FROM products WHERE id = ?').get(req.params.id);
  const info = db.prepare('DELETE FROM products WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Product not found.' });
  if (existing) {
    db.prepare('DELETE FROM notifications WHERE product_id = ?').run(existing.id);
    recordCatalogNotification({
      code: existing.code,
      title: `Deal Removed • ${existing.code}`,
      message: `${existing.title} was removed from the catalog.`,
      kind: 'delete',
    });
  }
  res.json({ ok: true });
});

// Bulk CSV or JSON import
app.post('/api/admin/import', requireAdmin, (req, res) => {
  const { format, content } = req.body || {};
  if (!content || typeof content !== 'string') {
    return res.status(400).json({ error: 'Import content is required.' });
  }

  let rawRows = [];
  try {
    const trimmed = content.trim();
    if (format === 'json' || trimmed.startsWith('[') || trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        rawRows = parsed;
      } else if (parsed && Array.isArray(parsed.products)) {
        rawRows = parsed.products;
      } else {
        throw new Error('JSON must be an array of product objects or { "products": [...] }.');
      }
    } else {
      rawRows = parseCsvRows(trimmed);
    }
  } catch (err) {
    return res.status(400).json({ error: `Failed to parse import: ${err.message}` });
  }

  if (rawRows.length === 0) {
    return res.status(400).json({ error: 'No valid rows found in import. Ensure CSV has header + at least 1 data row.' });
  }

  const upsert = db.prepare(`
    INSERT INTO products (
      code, title, description, category_slug, tags, image_url, gallery_images,
      shopee_url, shopee_price, shopee_price_status, shopee_rating,
      tiktok_url, tiktok_price, tiktok_price_status, tiktok_rating,
      lazada_url, lazada_price, lazada_price_status, lazada_rating,
      pinduoduo_url, pinduoduo_price, pinduoduo_price_status, pinduoduo_rating,
      purchase_count, reliability_score, reliability_verified, is_featured, last_price_sync
    ) VALUES (
      @code, @title, @description, @category_slug, @tags, @image_url, @gallery_images,
      @shopee_url, @shopee_price, @shopee_price_status, @shopee_rating,
      @tiktok_url, @tiktok_price, @tiktok_price_status, @tiktok_rating,
      @lazada_url, @lazada_price, @lazada_price_status, @lazada_rating,
      @pinduoduo_url, @pinduoduo_price, @pinduoduo_price_status, @pinduoduo_rating,
      @purchase_count, @reliability_score, @reliability_verified, @is_featured, datetime('now')
    )
    ON CONFLICT(code) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      category_slug = excluded.category_slug,
      tags = excluded.tags,
      image_url = excluded.image_url,
      gallery_images = excluded.gallery_images,
      shopee_url = excluded.shopee_url,
      shopee_price = excluded.shopee_price,
      shopee_rating = excluded.shopee_rating,
      tiktok_url = excluded.tiktok_url,
      tiktok_price = excluded.tiktok_price,
      tiktok_rating = excluded.tiktok_rating,
      lazada_url = excluded.lazada_url,
      lazada_price = excluded.lazada_price,
      lazada_rating = excluded.lazada_rating,
      pinduoduo_url = excluded.pinduoduo_url,
      pinduoduo_price = excluded.pinduoduo_price,
      pinduoduo_rating = excluded.pinduoduo_rating,
      purchase_count = excluded.purchase_count,
      reliability_score = excluded.reliability_score,
      reliability_verified = excluded.reliability_verified,
      is_featured = excluded.is_featured,
      updated_at = datetime('now')
  `);

  let importedCount = 0;
  const skipped = [];
  let nextNum = getNextCodeNumber();

  const findByCode = db.prepare('SELECT * FROM products WHERE code = ?');
  const tx = db.transaction((rows) => {
    for (let i = 0; i < rows.length; i++) {
      const code = String(rows[i]?.code || '').trim();
      const hasCode = code.length > 0;
      const fallbackCode = `#${String(nextNum).padStart(3, '0')}`;
      // Columns missing from the file (the CSV export has no gallery) keep their stored values
      const item = sanitizeProductInput(rows[i], hasCode ? findByCode.get(code) : null, fallbackCode);
      if (!item.title || !hasAtLeastOnePlatformLink(item)) {
        skipped.push({
          row: i + 1,
          reason: 'Missing title or at least one store link (Shopee, TikTok, Lazada, or Pinduoduo)',
        });
        continue;
      }
      if (!item.image_url) {
        item.image_url = '/icons/icon-512.svg';
      }
      if (!hasCode) nextNum++;
      upsert.run(item);
      importedCount++;
    }
  });

  tx(rawRows);
  if (importedCount > 0) {
    recordCatalogNotification({
      title: 'Catalog Updated',
      message: `${importedCount} product deal(s) were added or refreshed.`,
      kind: 'import',
    });
  }
  res.json({ importedCount, skipped });
});

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

app.get('/api/admin/export', requireAdmin, (req, res) => {
  const products = db.prepare('SELECT * FROM products ORDER BY id ASC').all();
  if (req.query.format === 'csv') {
    const headers = [
      'code',
      'title',
      'description',
      'category_slug',
      'tags',
      'image_url',
      'shopee_url',
      'shopee_price',
      'shopee_rating',
      'tiktok_url',
      'tiktok_price',
      'tiktok_rating',
      'lazada_url',
      'lazada_price',
      'lazada_rating',
      'pinduoduo_url',
      'pinduoduo_price',
      'pinduoduo_rating',
      'purchase_count',
      'reliability_score',
      'reliability_verified',
      'is_featured',
    ];
    const lines = [
      headers.join(','),
      ...products.map((p) => headers.map((h) => escapeCsvCell(p[h])).join(',')),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="buatapaharini-export-${new Date().toISOString().slice(0, 10)}.csv"`
    );
    return res.send(lines.join('\n'));
  }
  res.json({ exportedAt: new Date().toISOString(), products });
});

// ---------- Real Chrome CDP Bulk Sync ----------

const CHROME_CDP_PORT = Number(process.env.CHROME_CDP_PORT || 9222);
const CHROME_CDP_URL = `http://127.0.0.1:${CHROME_CDP_PORT}`;
const CHROME_PROFILE_DIR = path.join(ROOT_DIR, 'data', 'chrome-profile');
const CHROME_SYNC_SCRIPT = path.join(ROOT_DIR, 'tools', 'chrome_sync.py');

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

async function getChromeCdpInfo() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${CHROME_CDP_URL}/json/version`, { signal: controller.signal });
    if (!res.ok) return { connected: false, browser: null };
    const json = await res.json();
    return { connected: true, browser: json.Browser || 'Google Chrome' };
  } catch {
    return { connected: false, browser: null };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeUrlBase(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return `${u.origin}${u.pathname}`.replace(/\/+$/, '').toLowerCase();
  } catch {
    return String(raw || '').trim().toLowerCase();
  }
}

function upsertChromeExtractedProduct({
  url,
  platform,
  data,
  categorySlug,
  forceCategory = false,
  targetProductId = null,
}) {
  const pl = PLATFORMS.includes(platform) ? platform : 'shopee';
  const finalUrl = data?.finalUrl || url;
  const targetClean = String(url || '').trim();
  const targetBase = normalizeUrlBase(targetClean);
  const finalBase = normalizeUrlBase(finalUrl);

  const allProducts = db.prepare('SELECT * FROM products').all();
  const existing = targetProductId
    ? allProducts.find((prod) => Number(prod.id) === Number(targetProductId))
    : allProducts.find((prod) => {
        const stored = String(prod[`${pl}_url`] || '').trim();
        if (!stored) return false;
        const storedBase = normalizeUrlBase(stored);
        return (
          stored === targetClean ||
          storedBase === targetBase ||
          (finalBase && storedBase === finalBase)
        );
      });

  if (targetProductId && !existing) {
    return { action: 'not_found', product: null };
  }

  const localImages = Array.isArray(data?.localImages)
    ? data.localImages.filter(Boolean)
    : Array.isArray(data?.images)
      ? data.images.filter(Boolean)
      : [];
  const heroImage = localImages[0] || existing?.image_url || '/icons/icon-512.svg';
  const galleryJson = JSON.stringify(localImages.slice(0, 12));

  const parsedPrice =
    typeof data?.price === 'number' && Number.isFinite(data.price) && data.price > 0
      ? Number(data.price.toFixed(2))
      : null;
  const parsedRating =
    typeof data?.rating === 'number' && Number.isFinite(data.rating) && data.rating >= 1 && data.rating <= 5
      ? Number(data.rating.toFixed(1))
      : null;
  const parsedSold =
    typeof data?.soldCount === 'number' && Number.isFinite(data.soldCount) && data.soldCount >= 0
      ? Math.round(data.soldCount)
      : null;
  const extractedTitle = String(data?.title || '').trim();
  const categoryHint = String(data?.categoryHint || '').trim();

  if (existing) {
    const nextUrl = targetClean || existing[`${pl}_url`];
    const nextPrice = parsedPrice !== null ? parsedPrice : existing[`${pl}_price`];
    const nextStatus = parsedPrice !== null ? 'synced' : existing[`${pl}_price_status`];
    const nextRating =
      parsedRating !== null ? parsedRating : existing[`${pl}_rating`] ?? 4.8;
    const nextSold = Math.max(Number(existing.purchase_count || 0), Number(parsedSold || 0));
    const nextTitle = existing.title || extractedTitle || `Product ${existing.code}`;
    const hasExistingImg =
      Boolean(existing.image_url) && existing.image_url !== '/icons/icon-512.svg';
    const nextImage = hasExistingImg ? existing.image_url : localImages[0] || existing.image_url;
    const nextGallery = hasExistingImg
      ? existing.gallery_images || '[]'
      : localImages.length > 0
        ? galleryJson
        : existing.gallery_images || '[]';

    const ratings = [];
    for (const p of PLATFORMS) {
      const hasUrl = p === pl || String(existing[`${p}_url`] || '').trim().length > 0;
      const r = p === pl ? nextRating : existing[`${p}_rating`];
      if (hasUrl && typeof r === 'number' && Number.isFinite(r)) {
        ratings.push(r);
      }
    }
    const nextReliability = computeCombinedReliabilityFromRatings(
      ratings,
      existing.reliability_score
    );

    db.prepare(
      `UPDATE products
       SET title = ?,
           image_url = ?,
           gallery_images = ?,
           ${pl}_url = ?,
           ${pl}_price = ?,
           ${pl}_price_status = ?,
           ${pl}_rating = ?,
           purchase_count = ?,
           reliability_score = ?,
           last_price_sync = datetime('now'),
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      nextTitle,
      nextImage,
      nextGallery,
      nextUrl,
      nextPrice,
      nextStatus,
      nextRating,
      nextSold,
      nextReliability,
      existing.id
    );

    const updated = db.prepare('SELECT * FROM products WHERE id = ?').get(existing.id);
    recordCatalogNotification({
      productId: updated.id,
      code: updated.code,
      title: `Deal Updated • ${updated.code}`,
      message: `${updated.title} prices and details were updated.`,
      kind: 'update',
    });
    return { action: 'updated', product: updated };
  }

  const nextCode = getNextProductCode();
  const inferredCategorySlug =
    forceCategory && categorySlug && categorySlug !== 'auto'
      ? categorySlug
      : inferCategorySlug({
          title: extractedTitle,
          sourceCategory: categoryHint,
          fallback: categorySlug && categorySlug !== 'auto' ? categorySlug : 'tech',
        });
  const autoTags = generateSmartSearchTags({
    title: extractedTitle,
    description: categoryHint,
    categorySlug: inferredCategorySlug,
    existingTags: pl,
    minTags: 5,
  });
  const payload = sanitizeProductInput(
    {
      code: nextCode,
      title: extractedTitle || `Imported ${pl.toUpperCase()} Item ${nextCode}`,
      description: '',
      category_slug: inferredCategorySlug,
      tags: autoTags,
      image_url: heroImage,
      gallery_images: localImages,
      [`${pl}_url`]: targetClean,
      [`${pl}_price`]: parsedPrice,
      [`${pl}_price_status`]: parsedPrice !== null ? 'synced' : 'manual',
      [`${pl}_rating`]: parsedRating ?? 4.8,
      purchase_count: parsedSold ?? 0,
      reliability_verified: 1,
    },
    null,
    nextCode
  );

  const info = db
    .prepare(
      `INSERT INTO products (
        code, title, description, category_slug, tags, image_url, gallery_images,
        shopee_url, shopee_price, shopee_price_status, shopee_rating,
        tiktok_url, tiktok_price, tiktok_price_status, tiktok_rating,
        lazada_url, lazada_price, lazada_price_status, lazada_rating,
        pinduoduo_url, pinduoduo_price, pinduoduo_price_status, pinduoduo_rating,
        purchase_count, reliability_score, reliability_verified,
        is_featured, last_price_sync
      ) VALUES (
        @code, @title, @description, @category_slug, @tags, @image_url, @gallery_images,
        @shopee_url, @shopee_price, @shopee_price_status, @shopee_rating,
        @tiktok_url, @tiktok_price, @tiktok_price_status, @tiktok_rating,
        @lazada_url, @lazada_price, @lazada_price_status, @lazada_rating,
        @pinduoduo_url, @pinduoduo_price, @pinduoduo_price_status, @pinduoduo_rating,
        @purchase_count, @reliability_score, @reliability_verified,
        @is_featured, datetime('now')
      )`
    )
    .run(payload);

  const created = db.prepare('SELECT * FROM products WHERE id = ?').get(info.lastInsertRowid);
  recordCatalogNotification({
    productId: created.id,
    code: created.code,
    title: `New Deal Added • ${created.code}`,
    message: `${created.title} is now available for price comparison.`,
    kind: 'create',
  });
  return { action: 'created', product: created };
}

let chromeSyncJob = {
  running: false,
  paused: false,
  pauseReason: '',
  waitingUser: false,
  waitMessage: '',
  total: 0,
  completed: 0,
  succeeded: 0,
  failed: 0,
  currentUrl: '',
  remainingUrls: [],
  results: [],
  error: '',
  child: null,
};

function publicChromeJobSnapshot() {
  return {
    running: chromeSyncJob.running,
    paused: chromeSyncJob.paused,
    pauseReason: chromeSyncJob.pauseReason,
    waitingUser: chromeSyncJob.waitingUser,
    waitMessage: chromeSyncJob.waitMessage,
    total: chromeSyncJob.total,
    completed: chromeSyncJob.completed,
    succeeded: chromeSyncJob.succeeded,
    failed: chromeSyncJob.failed,
    currentUrl: chromeSyncJob.currentUrl,
    remainingUrls: chromeSyncJob.remainingUrls,
    results: chromeSyncJob.results.slice(-100),
    error: chromeSyncJob.error,
  };
}

function saveChromeJobState() {
  try {
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run('chrome_sync_job', JSON.stringify(publicChromeJobSnapshot()));
  } catch {
    // Non-fatal persistence safeguard
  }
}

function loadChromeJobState() {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('chrome_sync_job');
    if (!row?.value) return;
    const saved = JSON.parse(row.value);
    if (!saved || typeof saved !== 'object') return;
    const wasRunning = Boolean(saved.running);
    const remaining = Array.isArray(saved.remainingUrls) ? saved.remainingUrls : [];
    chromeSyncJob = {
      ...chromeSyncJob,
      ...saved,
      running: false,
      waitingUser: false,
      waitMessage: '',
      child: null,
      paused: wasRunning && remaining.length > 0 ? true : Boolean(saved.paused),
      pauseReason:
        wasRunning && remaining.length > 0
          ? saved.pauseReason || 'Previous sync interrupted — click Resume Remaining to continue.'
          : saved.pauseReason || '',
    };
  } catch {
    // Ignore corrupt saved job JSON
  }
}

loadChromeJobState();

app.get('/api/admin/chrome/status', requireAdmin, async (_req, res) => {
  const cdp = await getChromeCdpInfo();
  res.json({
    ...cdp,
    cdpPort: CHROME_CDP_PORT,
    profileDir: CHROME_PROFILE_DIR,
    chromeInstalled: Boolean(findChromeExecutable()),
  });
});

function spawnVisibleChrome(exe, startUrl = 'about:blank') {
  fs.mkdirSync(CHROME_PROFILE_DIR, { recursive: true });
  const chromeProc = spawn(
    exe,
    [
      `--remote-debugging-port=${CHROME_CDP_PORT}`,
      `--user-data-dir=${CHROME_PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--new-window',
      startUrl,
    ],
    { detached: true, stdio: 'ignore', windowsHide: false }
  );
  chromeProc.unref();
  return chromeProc;
}

app.post('/api/admin/chrome/launch', requireAdmin, async (_req, res) => {
  const current = await getChromeCdpInfo();
  if (current.connected) {
    try {
      const tabsRes = await fetch(`http://127.0.0.1:${CHROME_CDP_PORT}/json/list`, {
        signal: AbortSignal.timeout(1500),
      });
      const tabs = tabsRes.ok ? await tabsRes.json() : [];
      const hasPage = Array.isArray(tabs) && tabs.some((t) => t.type === 'page');
      if (!hasPage) {
        await fetch(`http://127.0.0.1:${CHROME_CDP_PORT}/json/new?https://shopee.com.my`, {
          method: 'PUT',
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      }
    } catch {
      // Ignore CDP tab lookup fallback
    }
    return res.json({
      ok: true,
      connected: true,
      browser: current.browser,
      message: 'Real Chrome is already connected and ready.',
    });
  }

  const exe = findChromeExecutable();
  if (!exe) {
    return res.status(400).json({
      error: 'Google Chrome executable was not found automatically. Start Chrome manually with --remote-debugging-port=9222.',
    });
  }

  spawnVisibleChrome(exe, 'https://shopee.com.my');

  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 400));
    const check = await getChromeCdpInfo();
    if (check.connected) {
      return res.json({
        ok: true,
        connected: true,
        browser: check.browser,
        message: 'Real Chrome opened! Sign in to Shopee/storefronts in that window if needed, then start sync.',
      });
    }
  }

  res.json({
    ok: true,
    connected: false,
    message: 'Chrome launch started. If port 9222 is not detected yet, click Check Chrome Status after Chrome finishes opening.',
  });
});

app.get('/api/admin/chrome/sync-status', requireAdmin, (_req, res) => {
  res.json(publicChromeJobSnapshot());
});

app.post('/api/admin/chrome/sync-stop', requireAdmin, (_req, res) => {
  if (chromeSyncJob.child && chromeSyncJob.running) {
    try {
      chromeSyncJob.child.kill();
    } catch {
      // Ignore
    }
  }
  chromeSyncJob.running = false;
  chromeSyncJob.waitingUser = false;
  chromeSyncJob.waitMessage = '';
  chromeSyncJob.currentUrl = '';
  if (chromeSyncJob.remainingUrls?.length > 0) {
    chromeSyncJob.paused = true;
    chromeSyncJob.pauseReason = 'Stopped by admin — click Resume Remaining to continue.';
  } else {
    chromeSyncJob.paused = false;
  }
  saveChromeJobState();
  res.json({ ok: true, ...publicChromeJobSnapshot() });
});

app.post('/api/admin/chrome/sync-clear', requireAdmin, (_req, res) => {
  if (chromeSyncJob.running) {
    return res.status(409).json({ error: 'Stop the running sync job before clearing.' });
  }
  chromeSyncJob = {
    running: false,
    paused: false,
    pauseReason: '',
    waitingUser: false,
    waitMessage: '',
    total: 0,
    completed: 0,
    succeeded: 0,
    failed: 0,
    currentUrl: '',
    remainingUrls: [],
    results: [],
    error: '',
    child: null,
  };
  saveChromeJobState();
  res.json({ ok: true, ...publicChromeJobSnapshot() });
});

app.post('/api/admin/chrome/sync-start', requireAdmin, async (req, res) => {
  if (chromeSyncJob.running) {
    return res.status(409).json({ error: 'A Real Chrome sync job is already running.' });
  }

  const rawUrls = req.body?.urls;
  const parsedUrls = (
    Array.isArray(rawUrls)
      ? rawUrls
      : String(rawUrls || '')
          .split(/\r?\n/)
  )
    .map((u) => String(u || '').trim())
    .filter((u) => /^https?:\/\//i.test(u));

  const uniqueUrls = [...new Set(parsedUrls)];
  if (uniqueUrls.length === 0) {
    return res.status(400).json({ error: 'Please paste at least 1 valid http/https product link.' });
  }

  const headless = Boolean(req.body?.headless);
  let cdp = await getChromeCdpInfo();

  if (headless) {
    if (cdp.connected) {
      return res.status(400).json({
        error:
          'Visible Real Chrome window is currently open on port 9222. Please close Chrome first to run in Headless mode, or switch off Headless mode to use your open Chrome window.',
      });
    }
  } else if (!cdp.connected) {
    const exe = findChromeExecutable();
    if (!exe) {
      return res.status(400).json({
        error:
          'Google Chrome executable was not found. Open Real Chrome manually on port 9222 or enable Headless mode.',
      });
    }
    spawnVisibleChrome(exe, 'about:blank');
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 400));
      cdp = await getChromeCdpInfo();
      if (cdp.connected) break;
    }
    if (!cdp.connected) {
      return res.status(400).json({
        error:
          'Real Chrome is not connected on port 9222 yet. Click "Open Real Chrome" first (or enable Headless mode).',
      });
    }
  }

  const categorySlug = String(req.body?.categorySlug || 'tech').trim() || 'tech';
  const delaySeconds = Math.min(60, Math.max(1.5, Number(req.body?.delaySeconds || 4.5)));
  const closeOnComplete = req.body?.closeOnComplete !== false;

  const jobFile = path.join(os.tmpdir(), `hja_chrome_sync_${Date.now()}.json`);
  fs.writeFileSync(
    jobFile,
    JSON.stringify({
      urls: uniqueUrls,
      delaySeconds,
      uploadsDir: UPLOADS_DIR,
      headless,
      closeOnComplete,
      profileDir: CHROME_PROFILE_DIR,
    }),
    'utf8'
  );

  chromeSyncJob = {
    running: true,
    paused: false,
    pauseReason: '',
    waitingUser: false,
    waitMessage: '',
    total: uniqueUrls.length,
    completed: 0,
    succeeded: 0,
    failed: 0,
    currentUrl: uniqueUrls[0],
    remainingUrls: [...uniqueUrls],
    results: [],
    error: '',
    child: null,
  };
  saveChromeJobState();

  const child = spawn('python', [CHROME_SYNC_SCRIPT, '--cdp-url', CHROME_CDP_URL, '--input-json', jobFile], {
    cwd: ROOT_DIR,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  chromeSyncJob.child = child;

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let msg = null;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.event === 'progress') {
      chromeSyncJob.currentUrl = msg.url || '';
      chromeSyncJob.waitingUser = false;
      chromeSyncJob.waitMessage = '';
    } else if (msg.event === 'waiting_user') {
      chromeSyncJob.waitingUser = true;
      chromeSyncJob.waitMessage = msg.reason || 'Waiting for verification in Chrome...';
      saveChromeJobState();
    } else if (msg.event === 'result') {
      chromeSyncJob.waitingUser = false;
      chromeSyncJob.waitMessage = '';
      chromeSyncJob.completed++;
      chromeSyncJob.remainingUrls = uniqueUrls.slice(msg.index + 1);
      if (msg.ok && msg.data) {
        try {
          const saved = upsertChromeExtractedProduct({
            url: msg.url,
            platform: msg.platform,
            data: msg.data,
            categorySlug,
          });
          chromeSyncJob.succeeded++;
          chromeSyncJob.results.push({
            url: msg.url,
            ok: true,
            action: saved.action,
            code: saved.product?.code,
            title: msg.data.title || saved.product?.title,
            price: msg.data.price,
            soldCount: msg.data.soldCount,
            rating: msg.data.rating,
            imageCount: (msg.data.localImages || msg.data.images || []).length,
            heroImage: saved.product?.image_url,
          });
          recordActivityLog({
            status: 'success',
            category: 'chrome',
            actor: 'chrome-sync',
            action: `Chrome Bulk Sync ${saved.action === 'updated' ? 'Updated' : 'Created'}${saved.product?.code ? ` • ${saved.product.code}` : ''}`,
            message: `${msg.data.title || saved.product?.title || msg.url}${msg.data.price ? ` (RM ${msg.data.price})` : ''}`,
            metadata: { url: msg.url, platform: msg.platform, action: saved.action, code: saved.product?.code, price: msg.data.price },
          });
        } catch (dbErr) {
          chromeSyncJob.failed++;
          chromeSyncJob.results.push({ url: msg.url, ok: false, error: dbErr.message });
          recordActivityLog({
            status: 'error',
            category: 'chrome',
            actor: 'chrome-sync',
            action: 'Chrome Bulk Sync Save Failed',
            message: `${msg.url}: ${dbErr.message}`,
            metadata: { url: msg.url, platform: msg.platform },
          });
        }
      } else {
        chromeSyncJob.failed++;
        chromeSyncJob.results.push({
          url: msg.url,
          ok: false,
          error: msg.error || 'Extraction failed',
        });
        recordActivityLog({
          status: 'error',
          category: 'chrome',
          actor: 'chrome-sync',
          action: 'Chrome Bulk Sync Item Failed',
          message: `${msg.url}: ${msg.error || 'Extraction failed'}`,
          metadata: { url: msg.url, platform: msg.platform },
        });
      }
      saveChromeJobState();
    } else if (msg.event === 'paused_verification') {
      chromeSyncJob.paused = true;
      chromeSyncJob.running = false;
      chromeSyncJob.waitingUser = false;
      chromeSyncJob.waitMessage = '';
      chromeSyncJob.pauseReason = msg.reason || 'Verification required in Chrome.';
      chromeSyncJob.remainingUrls = uniqueUrls.slice(msg.index || 0);
      chromeSyncJob.currentUrl = '';
      recordActivityLog({
        status: 'error',
        category: 'chrome',
        actor: 'chrome-sync',
        action: 'Chrome Bulk Sync Paused (Verification)',
        message: chromeSyncJob.pauseReason,
        metadata: { remaining: chromeSyncJob.remainingUrls.length },
      });
      saveChromeJobState();
    } else if (msg.event === 'error') {
      chromeSyncJob.error = msg.error || 'Chrome sync error';
      chromeSyncJob.running = false;
      chromeSyncJob.waitingUser = false;
      chromeSyncJob.waitMessage = '';
      recordActivityLog({
        status: 'error',
        category: 'chrome',
        actor: 'chrome-sync',
        action: 'Chrome Bulk Sync Worker Error',
        message: chromeSyncJob.error,
      });
      saveChromeJobState();
    }
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString();
  });

  child.on('error', (err) => {
    chromeSyncJob.error = `Could not start Python: ${err.message}`;
  });

  child.on('close', (code) => {
    chromeSyncJob.running = false;
    chromeSyncJob.waitingUser = false;
    chromeSyncJob.waitMessage = '';
    chromeSyncJob.child = null;
    if (!chromeSyncJob.paused && code !== 0 && code !== 2 && !chromeSyncJob.error && stderrBuf) {
      chromeSyncJob.error = stderrBuf.trim().slice(0, 300);
    }
    if (!chromeSyncJob.paused && chromeSyncJob.error) {
      recordActivityLog({
        status: 'error',
        category: 'chrome',
        actor: 'chrome-sync',
        action: 'Chrome Bulk Sync Crashed',
        message: chromeSyncJob.error,
      });
    } else if (chromeSyncJob.completed > 0) {
      recordActivityLog({
        status: chromeSyncJob.failed > 0 && chromeSyncJob.succeeded === 0 ? 'error' : 'success',
        category: 'chrome',
        actor: 'chrome-sync',
        action: `Chrome Bulk Sync Finished (${chromeSyncJob.succeeded}/${chromeSyncJob.total} succeeded)`,
        message: `Completed ${chromeSyncJob.completed}/${chromeSyncJob.total} (${chromeSyncJob.succeeded} succeeded, ${chromeSyncJob.failed} failed)`,
        metadata: { total: chromeSyncJob.total, succeeded: chromeSyncJob.succeeded, failed: chromeSyncJob.failed },
      });
    }
    saveChromeJobState();
    try {
      fs.unlinkSync(jobFile);
    } catch {
      // Ignore cleanup errors
    }
  });

  res.json({ ok: true, ...publicChromeJobSnapshot() });
});

app.post('/api/admin/chrome/extract-one', requireAdmin, async (req, res) => {
  if (chromeSyncJob.running) {
    return res.status(409).json({ error: 'A bulk Chrome sync job is currently running. Wait for it to finish first.' });
  }

  const url = String(req.body?.url || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: 'Please enter a valid http/https store link first.' });
  }

  const headless = Boolean(req.body?.headless);
  const skipImages = Boolean(req.body?.skipImages);
  let cdp = await getChromeCdpInfo();
  let autoLaunched = false;

  if (headless) {
    if (cdp.connected) {
      return res.status(400).json({
        error: 'Close the open Real Chrome window before extracting in Headless mode, or turn off Headless mode.',
      });
    }
  } else if (!cdp.connected) {
    const exe = findChromeExecutable();
    if (!exe) {
      return res.status(400).json({
        error: 'Google Chrome executable was not found. Open Real Chrome manually on port 9222.',
      });
    }
    spawnVisibleChrome(exe, 'about:blank');
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 400));
      cdp = await getChromeCdpInfo();
      if (cdp.connected) {
        autoLaunched = true;
        break;
      }
    }
    if (!cdp.connected) {
      return res.status(400).json({
        error: 'Could not connect to Real Chrome on port 9222. Try clicking "Open Real Chrome" first.',
      });
    }
  }

  const jobFile = path.join(os.tmpdir(), `hja_chrome_one_${Date.now()}.json`);
  fs.writeFileSync(
    jobFile,
    JSON.stringify({
      urls: [url],
      delaySeconds: 0,
      waitUserSeconds: 0,
      uploadsDir: skipImages ? null : UPLOADS_DIR,
      skipImages,
      headless,
      closeOnComplete: autoLaunched,
      profileDir: CHROME_PROFILE_DIR,
    }),
    'utf8'
  );

  try {
    const outcome = await new Promise((resolve) => {
      const child = spawn(
        'python',
        [CHROME_SYNC_SCRIPT, '--cdp-url', CHROME_CDP_URL, '--input-json', jobFile],
        {
          cwd: ROOT_DIR,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      let settled = false;
      let resultEvent = null;
      let pausedEvent = null;
      let errorEvent = null;
      let stderrBuf = '';

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        resolve(payload);
      };

      const watchdog = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore kill failure
        }
        finish({
          resultEvent: null,
          pausedEvent: null,
          errorEvent: {
            error:
              'Chrome Sync timed out after 45s. Check the Real Chrome window for any verification/CAPTCHA or login prompt, then try again.',
          },
          stderrBuf,
        });
      }, 45000);

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.event === 'result') resultEvent = msg;
          else if (msg.event === 'paused_verification') pausedEvent = msg;
          else if (msg.event === 'error') errorEvent = msg;
        } catch {
          // Ignore non-JSON lines
        }
      });
      child.stderr.on('data', (c) => {
        stderrBuf += c.toString();
      });
      child.on('error', (err) => {
        errorEvent = { error: `Could not start Python: ${err.message}` };
      });
      child.on('close', () => {
        finish({ resultEvent, pausedEvent, errorEvent, stderrBuf });
      });
    });

    if (outcome.pausedEvent) {
      return res.status(400).json({
        error: outcome.pausedEvent.reason || 'Login or verification required in Chrome.',
      });
    }
    if (outcome.errorEvent) {
      return res.status(400).json({ error: outcome.errorEvent.error });
    }
    if (!outcome.resultEvent?.ok || !outcome.resultEvent?.data) {
      return res.status(400).json({
        error:
          outcome.resultEvent?.error ||
          outcome.stderrBuf?.trim() ||
          'Could not extract product data from Chrome.',
      });
    }

    const d = outcome.resultEvent.data;
    const galleryImages = skipImages
      ? []
      : (Array.isArray(d.localImages) ? d.localImages : d.images || []).filter(Boolean);

    res.json({
      ok: true,
      data: {
        title: String(d.title || '').trim(),
        categoryHint: String(d.categoryHint || '').trim(),
        price: d.price ?? null,
        rating: d.rating ?? null,
        soldCount: d.soldCount ?? null,
        imageUrl: galleryImages[0] || '',
        galleryImages,
        finalUrl: d.finalUrl || url,
        platform: outcome.resultEvent.platform,
      },
    });
  } finally {
    try {
      fs.unlinkSync(jobFile);
    } catch {
      // Ignore cleanup
    }
  }
});

async function downloadExtensionImages(imageUrls = [], refererUrl = '') {
  const cleaned = [...new Set((Array.isArray(imageUrls) ? imageUrls : []).map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 12);
  if (cleaned.length === 0) return [];
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });

  const results = [];
  for (const rawUrl of cleaned) {
    try {
      const digest = crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 12);
      const existingFile = fs
        .readdirSync(UPLOADS_DIR)
        .find((name) => name.startsWith(`ext_${digest}.`));
      if (existingFile) {
        results.push(`/uploads/${existingFile}`);
        continue;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const resp = await fetch(rawUrl, {
          signal: controller.signal,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            ...(refererUrl ? { Referer: refererUrl } : {}),
          },
        });
        if (resp.ok) {
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf.length > 512) {
            const ctype = (resp.headers.get('content-type') || '').toLowerCase();
            const ext = ctype.includes('webp')
              ? '.webp'
              : ctype.includes('png')
                ? '.png'
                : '.jpg';
            const filename = `ext_${digest}${ext}`;
            fs.writeFileSync(path.join(UPLOADS_DIR, filename), buf);
            results.push(`/uploads/${filename}`);
            continue;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Fall back to remote URL when direct download fails
    }
    results.push(rawUrl);
  }
  return results;
}

app.post('/api/admin/chrome-extension/import', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const url = String(body.url || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: 'A valid http/https product URL is required.' });
  }

  const finalUrl = String(body.finalUrl || url).trim();
  const title = String(body.title || '').trim();
  const rawPlatform = String(body.platform || '').toLowerCase();
  const platform = PLATFORMS.includes(rawPlatform)
    ? rawPlatform
    : finalUrl.toLowerCase().includes('tiktok.')
      ? 'tiktok'
      : finalUrl.toLowerCase().includes('lazada.')
        ? 'lazada'
        : finalUrl.toLowerCase().includes('pinduoduo.') || finalUrl.toLowerCase().includes('yangkeduo.')
          ? 'pinduoduo'
          : 'shopee';

  const rawImages = Array.isArray(body.images) ? body.images : [];
  const localImages = await downloadExtensionImages(rawImages, finalUrl);

  const requestedCat = String(body.categorySlug || 'auto').trim();
  const forceCategory = Boolean(requestedCat && requestedCat !== 'auto');
  const rawTargetId = Number(body.targetProductId);
  const targetProductId =
    Number.isInteger(rawTargetId) && rawTargetId > 0 ? rawTargetId : null;

  const saved = upsertChromeExtractedProduct({
    url,
    platform,
    categorySlug: requestedCat,
    forceCategory,
    targetProductId,
    data: {
      finalUrl,
      title,
      categoryHint: String(body.categoryHint || '').trim(),
      price:
        body.price !== null && body.price !== undefined && body.price !== ''
          ? Number(body.price)
          : null,
      rating:
        body.rating !== null && body.rating !== undefined && body.rating !== ''
          ? Number(body.rating)
          : null,
      soldCount:
        body.soldCount !== null && body.soldCount !== undefined && body.soldCount !== ''
          ? Number(body.soldCount)
          : null,
      localImages,
      images: rawImages,
    },
  });

  if (saved.action === 'not_found') {
    return res.status(404).json({ error: 'Selected target product was not found in SQLite.' });
  }

  res.status(saved.action === 'created' ? 201 : 200).json({
    ok: true,
    action: saved.action,
    product: saved.product,
    savedImageCount: localImages.length,
  });
});

app.get('/api/admin/activity-logs', requireAdmin, (req, res) => {
  const result = queryActivityLogs({
    status: req.query.status ? String(req.query.status) : 'all',
    category: req.query.category ? String(req.query.category) : 'all',
    q: req.query.q ? String(req.query.q) : '',
    page: req.query.page ? Number(req.query.page) : 1,
    limit: req.query.limit ? Number(req.query.limit) : 25,
  });
  res.json(result);
});

app.post('/api/admin/activity-logs/client', requireAdmin, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const log = recordActivityLog({
    status: body.status === 'error' ? 'error' : 'success',
    category: body.category || 'ai',
    action: String(body.action || 'Client Activity').slice(0, 160),
    message: String(body.message || '').slice(0, 600),
    actor: req.adminUser || 'extension',
    method: 'CLIENT',
    path: String(body.path || '/client/gemini-extension').slice(0, 200),
    metadata: body.metadata || null,
  });
  res.status(201).json({ ok: true, log });
});

app.delete('/api/admin/activity-logs', requireAdmin, (req, res) => {
  const deleted = clearActivityLogs({
    status: req.query.status ? String(req.query.status) : 'all',
  });
  res.json({ ok: true, deleted });
});

app.use('/api/relay', createRelayRouter({ requireAdmin }));
app.use('/api', createMarketingRouter({ requireAdmin, uploadsDir: UPLOADS_DIR }));
app.use('/api/video', createVideoGeneratorRouter({ requireAdmin }));

app.use('/api', (err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || (err instanceof multer.MulterError ? 400 : 500);
  if (status >= 500) console.error('[api] Unhandled error:', err);
  res.status(status).json({ error: err.message || 'Request failed' });
});

// Serve built PWA frontend in production
if (fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  app.use(
    express.static(DIST_DIR, {
      setHeaders: (res, filePath) => {
        if (
          filePath.endsWith('index.html') ||
          filePath.endsWith('sw.js') ||
          filePath.endsWith('registerSW.js') ||
          filePath.endsWith('manifest.webmanifest')
        ) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
      },
    })
  );
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

// This PC only: phones come in through Raimi's PC, which checks the Tailscale account and PIN.
// Browsers may resolve localhost to either loopback address.
app.listen(PORT, '::1').on('error', () => {});
const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`BuatApaHarini API running on http://localhost:${PORT}`);
  startTokenRefreshSchedule();

  // Hourly scheduled posts queue
  cron.schedule('0 * * * *', () => {
    processThreadsQueue().catch((err) => console.error('[cron] processThreadsQueue error:', err));
  });

  // Reply queue every 10 minutes
  cron.schedule('*/10 * * * *', () => {
    processReplyQueue().catch((err) => console.error('[cron] processReplyQueue error:', err));
  });

  // Daily auto-post generator: runs once per day, at 00:00 or as soon as the PC is back on
  const runAutoPosts = () =>
    catchUpDailyAutoPosts().catch((err) => console.error('[cron] catchUpDailyAutoPosts error:', err));
  runAutoPosts();
  cron.schedule('0 * * * *', runAutoPosts);

  // Daily expiring token check at 08:00
  cron.schedule('0 8 * * *', () => {
    checkAndRefreshExpiringTokens().catch((err) => console.error('[cron] checkAndRefreshExpiringTokens error:', err));
  });
});

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    console.error(
      `\n[ERROR] Port ${PORT} is already in use by an older server process! Close the old terminal or run: taskkill /F /IM node.exe (or kill the PID on port ${PORT}) before running npm start.\n`
    );
    process.exit(1);
  }
  console.error('Server error:', err);
  process.exit(1);
});
