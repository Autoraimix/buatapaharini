import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const dbPath = path.resolve(process.env.DB_PATH || './data/buatapaharini.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin)).digest('hex');
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  const actualBuf = crypto.scryptSync(String(password), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      emoji TEXT NOT NULL DEFAULT '✨',
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category_slug TEXT NOT NULL DEFAULT 'tech',
      tags TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL,
      gallery_images TEXT NOT NULL DEFAULT '[]',
      shopee_url TEXT NOT NULL DEFAULT '',
      shopee_price REAL,
      shopee_price_status TEXT NOT NULL DEFAULT 'manual',
      tiktok_url TEXT NOT NULL DEFAULT '',
      tiktok_price REAL,
      tiktok_price_status TEXT NOT NULL DEFAULT 'manual',
      lazada_url TEXT NOT NULL DEFAULT '',
      lazada_price REAL,
      lazada_price_status TEXT NOT NULL DEFAULT 'manual',
      lazada_rating REAL,
      lazada_clicks INTEGER NOT NULL DEFAULT 0,
      pinduoduo_url TEXT NOT NULL DEFAULT '',
      pinduoduo_price REAL,
      pinduoduo_price_status TEXT NOT NULL DEFAULT 'manual',
      pinduoduo_rating REAL,
      pinduoduo_clicks INTEGER NOT NULL DEFAULT 0,
      purchase_count INTEGER NOT NULL DEFAULT 0,
      shopee_rating REAL DEFAULT 4.8,
      tiktok_rating REAL DEFAULT 4.8,
      reliability_score REAL NOT NULL DEFAULT 4.8,
      reliability_verified INTEGER NOT NULL DEFAULT 1,
      is_featured INTEGER NOT NULL DEFAULT 0,
      shopee_clicks INTEGER NOT NULL DEFAULT 0,
      tiktok_clicks INTEGER NOT NULL DEFAULT 0,
      last_price_sync TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_slug);
    CREATE INDEX IF NOT EXISTS idx_products_created ON products(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_products_purchases ON products(purchase_count DESC);
    CREATE INDEX IF NOT EXISTS idx_products_reliability ON products(reliability_score DESC);
  `);

  // Safe migration for existing SQLite databases created before shopee_rating/tiktok_rating
  const cols = db.prepare('PRAGMA table_info(products)').all().map((c) => c.name);
  if (!cols.includes('shopee_rating')) {
    db.exec('ALTER TABLE products ADD COLUMN shopee_rating REAL');
    db.exec('UPDATE products SET shopee_rating = reliability_score');
  }
  if (!cols.includes('tiktok_rating')) {
    db.exec('ALTER TABLE products ADD COLUMN tiktok_rating REAL');
    db.exec('UPDATE products SET tiktok_rating = reliability_score');
  }

  const extraCols = [
    ['lazada_url', "TEXT NOT NULL DEFAULT ''"],
    ['lazada_price', 'REAL'],
    ['lazada_price_status', "TEXT NOT NULL DEFAULT 'manual'"],
    ['lazada_rating', 'REAL'],
    ['lazada_clicks', 'INTEGER NOT NULL DEFAULT 0'],
    ['pinduoduo_url', "TEXT NOT NULL DEFAULT ''"],
    ['pinduoduo_price', 'REAL'],
    ['pinduoduo_price_status', "TEXT NOT NULL DEFAULT 'manual'"],
    ['pinduoduo_rating', 'REAL'],
    ['pinduoduo_clicks', 'INTEGER NOT NULL DEFAULT 0'],
    ['gallery_images', "TEXT NOT NULL DEFAULT '[]'"],
  ];
  let addedMultiPlatform = false;
  for (const [colName, colDef] of extraCols) {
    if (!cols.includes(colName)) {
      db.exec(`ALTER TABLE products ADD COLUMN ${colName} ${colDef}`);
      addedMultiPlatform = true;
    }
  }

  if (addedMultiPlatform) {
    // Showcase a 4-link product (#001) and 3-link product (#003) on first migration
    db.prepare(
      `UPDATE products SET
        lazada_url = 'https://www.lazada.com.my/catalog/?q=Anker%20Soundcore%20R50i%20NC',
        lazada_price = 76.50,
        lazada_price_status = 'synced',
        lazada_rating = 4.9,
        pinduoduo_url = 'https://mobile.yangkeduo.com/search_result.html?search_key=Anker%20Soundcore%20R50i',
        pinduoduo_price = 69.90,
        pinduoduo_price_status = 'synced',
        pinduoduo_rating = 4.8
       WHERE code = '#001' AND lazada_url = ''`
    ).run();

    db.prepare(
      `UPDATE products SET
        lazada_url = 'https://www.lazada.com.my/catalog/?q=UGREEN%2065W%20Nexode%20GaN',
        lazada_price = 86.00,
        lazada_price_status = 'synced',
        lazada_rating = 4.9
       WHERE code = '#003' AND lazada_url = ''`
    ).run();
  }

  // Ensure click_events allows all 4 platforms
  const clickTableSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'click_events'")
    .get()?.sql;
  if (clickTableSql && !clickTableSql.includes("'lazada'")) {
    db.exec(`
      ALTER TABLE click_events RENAME TO click_events_old;
      CREATE TABLE click_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL,
        platform TEXT NOT NULL CHECK(platform IN ('shopee', 'tiktok', 'lazada', 'pinduoduo')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
      );
      INSERT INTO click_events (id, product_id, platform, created_at)
      SELECT id, product_id, platform, created_at FROM click_events_old;
      DROP TABLE click_events_old;
    `);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS admin_sessions (
      token TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      last_activity_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS click_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      platform TEXT NOT NULL CHECK(platform IN ('shopee', 'tiktok', 'lazada', 'pinduoduo')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER,
      code TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'update',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS custom_personas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      is_enabled TEXT NOT NULL DEFAULT 'true',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS thread_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      product_key TEXT,
      api_key TEXT,
      persona TEXT NOT NULL DEFAULT 'Professional Marketer',
      posts_per_day INTEGER NOT NULL DEFAULT 1,
      timezone TEXT NOT NULL DEFAULT 'Asia/Kuala_Lumpur',
      rate_limited_until TEXT,
      token_issued_at TEXT,
      proxy_url TEXT,
      strikes INTEGER NOT NULL DEFAULT 0,
      labels TEXT,
      writing_instructions TEXT,
      auto_post_enabled TEXT NOT NULL DEFAULT 'false',
      auto_post_max_per_day TEXT NOT NULL DEFAULT '1',
      auto_post_mode TEXT NOT NULL DEFAULT 'draft',
      auto_post_window_start TEXT NOT NULL DEFAULT '08:00',
      auto_post_window_end TEXT NOT NULL DEFAULT '22:00',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS threads_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      posts TEXT NOT NULL,
      personas TEXT,
      topic TEXT NOT NULL,
      post_type TEXT NOT NULL DEFAULT 'single',
      status TEXT NOT NULL DEFAULT 'draft',
      is_draft TEXT NOT NULL DEFAULT 'true',
      scheduled_at TEXT,
      published_at TEXT,
      error_message TEXT,
      threads_post_id TEXT,
      drip_progress TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS threads_scheduled_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES thread_accounts(id) ON DELETE CASCADE,
      topic TEXT NOT NULL,
      content TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      content_hash TEXT,
      published_at TEXT,
      threads_post_id TEXT,
      error_message TEXT,
      image_url TEXT,
      source TEXT NOT NULL DEFAULT 'scheduled',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS threads_reply_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      target_url TEXT NOT NULL,
      target_media_id TEXT NOT NULL,
      target_owner_account_id INTEGER REFERENCES thread_accounts(id) ON DELETE SET NULL,
      target_text TEXT,
      account_id INTEGER NOT NULL REFERENCES thread_accounts(id) ON DELETE CASCADE,
      persona_snapshot TEXT,
      reply_text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      scheduled_at TEXT,
      published_at TEXT,
      threads_reply_id TEXT,
      error_message TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS content_edits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER REFERENCES thread_accounts(id) ON DELETE SET NULL,
      persona TEXT,
      topic TEXT,
      original_content TEXT NOT NULL,
      edited_content TEXT NOT NULL,
      user_comment TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS post_topic_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      topic TEXT NOT NULL,
      links TEXT,
      post_type TEXT NOT NULL DEFAULT 'single',
      post_length TEXT NOT NULL DEFAULT 'medium',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS automation_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'error',
      error_message TEXT NOT NULL,
      error_code TEXT,
      context TEXT,
      account_id INTEGER REFERENCES thread_accounts(id) ON DELETE SET NULL,
      post_id INTEGER REFERENCES threads_scheduled_posts(id) ON DELETE SET NULL,
      fix_type TEXT,
      fix_applied TEXT,
      fix_outcome TEXT,
      ai_diagnosis TEXT,
      ai_suggestion TEXT,
      ai_confidence TEXT,
      resolved_at TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS ai_cost_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model TEXT NOT NULL,
      module TEXT,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      estimated_cost_usd REAL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS sahabah_story_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sahabah_name TEXT NOT NULL,
      story_title TEXT NOT NULL,
      references_text TEXT,
      promo_placement TEXT NOT NULL DEFAULT 'end',
      product_id INTEGER,
      thread_count INTEGER NOT NULL DEFAULT 0,
      engine_used TEXT NOT NULL DEFAULT 'gemini-extension',
      draft_id INTEGER,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL CHECK(status IN ('success', 'error')),
      category TEXT NOT NULL DEFAULT 'system',
      action TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT 'system',
      method TEXT,
      path TEXT,
      http_status INTEGER,
      duration_ms INTEGER,
      metadata TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_activity_logs_status ON activity_logs(status);
    CREATE INDEX IF NOT EXISTS idx_activity_logs_category ON activity_logs(category);

    CREATE TABLE IF NOT EXISTS video_projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      kicker TEXT NOT NULL DEFAULT 'KISAH SAHABAT NABI',
      raw_story TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      visual_style TEXT NOT NULL DEFAULT 'paper-craft',
      bgm_preset TEXT NOT NULL DEFAULT 'calm-relaxing',
      bgm_custom_path TEXT NOT NULL DEFAULT '',
      bgm_volume REAL NOT NULL DEFAULT 0.16,
      gemini_url TEXT NOT NULL DEFAULT 'https://gemini.google.com/app',
      ref_image_path TEXT NOT NULL DEFAULT '',
      shots_json TEXT NOT NULL DEFAULT '[]',
      references_json TEXT NOT NULL DEFAULT '[]',
      preview_audio_rel TEXT NOT NULL DEFAULT '',
      final_video_rel TEXT NOT NULL DEFAULT '',
      render_meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  const postCols = db.prepare('PRAGMA table_info(threads_posts)').all().map((c) => c.name);
  if (!postCols.includes('drip_progress')) {
    db.exec('ALTER TABLE threads_posts ADD COLUMN drip_progress TEXT');
  }

  const adminCount = db.prepare('SELECT COUNT(*) AS count FROM admin_users').get().count;
  if (adminCount === 0) {
    const defaultUser = process.env.ADMIN_USERNAME || 'admin';
    const defaultPass = process.env.ADMIN_PASSWORD || 'hariniadmin';
    db.prepare('INSERT INTO admin_users (username, password_hash) VALUES (?, ?)').run(
      defaultUser,
      hashPassword(defaultPass)
    );
  }

  const defaults = [
    ['store_name', 'BuatApaHarini'],
    ['store_handle', '@buatapaharini'],
    [
      'store_tagline',
      'Compare prices across online stores and find the best deal in one place.',
    ],
  ];

  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  for (const [k, v] of defaults) {
    insertSetting.run(k, v);
  }

  // Migrate existing SQLite store branding cleanly without touching products/data
  db.prepare(
    "UPDATE settings SET value = 'BuatApaHarini' WHERE key = 'store_name' AND value IN ('HariniJualApa', 'BeliApaHarini')"
  ).run();
  db.prepare(
    "UPDATE settings SET value = '@buatapaharini' WHERE key = 'store_handle' AND value IN ('@harinijualapa', '@beliapaharini')"
  ).run();
  db.prepare(
    "UPDATE settings SET value = 'Compare prices across online stores and find the best deal in one place.' WHERE key = 'store_tagline' AND value LIKE '%Shopee%'"
  ).run();
}

initDatabase();

export default db;
