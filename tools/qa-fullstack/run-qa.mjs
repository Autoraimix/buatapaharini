#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inferCategorySlug } from '../../src/utils/autoTags.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');
const QA_DB = path.join(ROOT, 'data', 'qa-test.db');
const QA_PORT = '3098';
const BASE_URL = `http://localhost:${QA_PORT}`;

let passed = 0;
let failed = 0;

function assert(cond, label, detail = '') {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${label}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${label}${detail ? ` -> ${detail}` : ''}`);
  }
}

function cleanupQaDb() {
  for (const suffix of ['', '-wal', '-shm']) {
    const f = QA_DB + suffix;
    if (fs.existsSync(f)) {
      try {
        fs.unlinkSync(f);
      } catch {
        // Ignore locked file during exit
      }
    }
  }
}

async function waitForServer(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return true;
    } catch {
      // Retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function run() {
  console.log('\n=== BuatApaHarini Full-Stack QA Suite ===\n');

  // 1. Production Build & PWA Check
  console.log('1. Checking Vite Production Build & PWA assets...');
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const build = spawnSync(npmBin, ['run', 'build'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert(build.status === 0, 'npm run build exits with code 0', build.stderr);
  assert(fs.existsSync(path.join(ROOT, 'dist', 'index.html')), 'dist/index.html generated');
  assert(
    fs.existsSync(path.join(ROOT, 'dist', 'manifest.webmanifest')),
    'dist/manifest.webmanifest generated'
  );
  assert(fs.existsSync(path.join(ROOT, 'dist', 'sw.js')), 'dist/sw.js generated');

  // 2. Backend API & SQLite Integration Checks
  console.log('\n2. Running Express + SQLite API Integration Tests...');
  cleanupQaDb();

  const srv = spawn('node', ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: QA_PORT,
      DB_PATH: QA_DB,
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'qa_password_123',
    },
    stdio: 'pipe',
  });

  try {
    const ready = await waitForServer(BASE_URL);
    assert(ready, 'QA Express server started cleanly');

    // Public endpoints & /admin SPA route
    const storeInfo = await fetch(`${BASE_URL}/api/store-info`).then((r) => r.json());
    assert(storeInfo.categories?.length >= 7, 'Store info returns categories');

    const adminHtml = await fetch(`${BASE_URL}/admin`).then((r) => r.text());
    assert(adminHtml.includes('<div id="root"></div>'), 'GET /admin serves SPA HTML');

    // Smart Search & Sorts
    const smart = await fetch(`${BASE_URL}/api/products?q=earbuds+under+80`).then((r) => r.json());
    assert(
      smart.products.some((p) => p.code === '#001'),
      'Smart search "earbuds under 80" matches #001'
    );
    const syn = await fetch(`${BASE_URL}/api/products?q=kipas`).then((r) => r.json());
    assert(syn.products.some((p) => p.code === '#009'), 'Synonym search "kipas" matches #009');
    const pdd = await fetch(`${BASE_URL}/api/products?platform=pinduoduo`).then((r) => r.json());
    assert(pdd.products.some((p) => p.code === '#001'), 'Platform filter pinduoduo matches #001');

    // Auth checks: unauthenticated must return AUTH_REQUIRED (never SESSION_EXPIRED)
    const unauthRes = await fetch(`${BASE_URL}/api/admin/verify`);
    const unauthJson = await unauthRes.json();
    assert(
      unauthRes.status === 401 && unauthJson.code === 'AUTH_REQUIRED',
      'Missing token returns AUTH_REQUIRED (not SESSION_EXPIRED)'
    );

    // Login
    const badLogin = await fetch(`${BASE_URL}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong' }),
    });
    assert(badLogin.status === 401, 'Invalid password rejected with 401');

    const loginJson = await fetch(`${BASE_URL}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'qa_password_123' }),
    }).then((r) => r.json());
    assert(Boolean(loginJson.token), 'Valid login returns session token');

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${loginJson.token}`,
    };

    // Change Password confirmation mismatch check
    const mismatchRes = await fetch(`${BASE_URL}/api/admin/change-password`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        username: 'admin',
        currentPassword: 'qa_password_123',
        newPassword: 'newpassword1',
        confirmPassword: 'newpassword2',
      }),
    });
    assert(mismatchRes.status === 400, 'Change Password rejects mismatched confirmation');

    // 1-4 link constraints
    const zeroLink = await fetch(`${BASE_URL}/api/admin/products`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Zero Link Item', image_url: '/icons/icon-512.svg' }),
    });
    assert(zeroLink.status === 400, '0-link product rejected with 400');

    const oneLinkRes = await fetch(`${BASE_URL}/api/admin/products`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Lazada Only Test Item',
        image_url: '/icons/icon-512.svg',
        lazada_url: 'https://www.lazada.com.my/qa-test',
        lazada_price: 55.5,
        lazada_rating: 4.6,
      }),
    });
    const oneLinkJson = await oneLinkRes.json();
    assert(oneLinkRes.status === 201, '1-link Lazada product created (201)');

    // Update to 4 links and verify combined reliability score
    const fourLinkJson = await fetch(`${BASE_URL}/api/admin/products/${oneLinkJson.product.id}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Four Link Test Item',
        image_url: '/icons/icon-512.svg',
        shopee_url: 'https://shopee.com.my/qa',
        shopee_price: 60,
        shopee_rating: 4.8,
        tiktok_url: 'https://www.tiktok.com/qa',
        tiktok_price: 58,
        tiktok_rating: 4.6,
        lazada_url: 'https://www.lazada.com.my/qa',
        lazada_price: 55,
        lazada_rating: 5.0,
        pinduoduo_url: 'https://mobile.yangkeduo.com/qa',
        pinduoduo_price: 50,
        pinduoduo_rating: 4.4,
      }),
    }).then((r) => r.json());
    assert(
      fourLinkJson.product.reliability_score === 4.7,
      '4-link combined reliability averages (4.8+4.6+5.0+4.4)/4 = 4.7',
      `got ${fourLinkJson.product.reliability_score}`
    );

    // Click tracking for Lazada & Pinduoduo
    const clickPdd = await fetch(
      `${BASE_URL}/api/products/${oneLinkJson.product.id}/click`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'pinduoduo' }),
      }
    ).then((r) => r.json());
    assert(clickPdd.product.pinduoduo_clicks === 1, 'Pinduoduo click tracked');

    // CSV bulk import (including RM price & blank codes) + JSON export roundtrip
    const csvSample = [
      'code,title,category_slug,image_url,shopee_url,shopee_price,shopee_rating',
      ',QA CSV Item One,tech,/icons/icon-512.svg,https://shopee.com.my/csv1,RM 29.90,4.9',
      ',QA CSV Item Two,home,/icons/icon-512.svg,https://shopee.com.my/csv2,RM 39.90,4.7',
    ].join('\n');
    const csvImport = await fetch(`${BASE_URL}/api/admin/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ format: 'csv', content: csvSample }),
    }).then((r) => r.json());
    assert(
      csvImport.importedCount === 2,
      'CSV import with RM prices and blank codes imports both rows cleanly',
      JSON.stringify(csvImport)
    );

    const exportedJson = await fetch(`${BASE_URL}/api/admin/export`, { headers: authHeaders }).then(
      (r) => r.json()
    );
    assert(
      exportedJson.products?.length >= 12,
      'Export JSON returns all products including imported CSV items'
    );

    const exportedCsv = await fetch(`${BASE_URL}/api/admin/export?format=csv`, {
      headers: authHeaders,
    }).then((r) => r.text());
    assert(exportedCsv.includes('QA CSV Item One'), 'Export CSV includes imported rows');

    // Re-import exported object format { products: [...] }
    const reimportRes = await fetch(`${BASE_URL}/api/admin/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ format: 'json', content: JSON.stringify(exportedJson) }),
    }).then((r) => r.json());
    assert(reimportRes.importedCount >= 12, 'JSON import accepts exported { products } format');

    // Bulk Sync All Prices endpoint (requires auth)
    const unauthSyncAll = await fetch(`${BASE_URL}/api/admin/sync-all`, { method: 'POST' });
    assert(unauthSyncAll.status === 401, 'Sync All Prices rejects unauthenticated requests');
    const syncAllRes = await fetch(`${BASE_URL}/api/admin/sync-all`, {
      method: 'POST',
      headers: authHeaders,
    });
    const syncAllJson = await syncAllRes.json();
    assert(
      syncAllRes.ok && typeof syncAllJson.total === 'number' && syncAllJson.total >= 12,
      'Sync All Prices endpoint processes catalog cleanly',
      JSON.stringify(syncAllJson)
    );

    // Real Chrome Bulk Sync API & gallery_images persistence checks
    const unauthChrome = await fetch(`${BASE_URL}/api/admin/chrome/status`);
    assert(unauthChrome.status === 401, 'Chrome status endpoint requires admin auth');
    const chromeStatus = await fetch(`${BASE_URL}/api/admin/chrome/status`, {
      headers: authHeaders,
    }).then((r) => r.json());
    assert(
      typeof chromeStatus.connected === 'boolean' && chromeStatus.cdpPort === 9222,
      'Chrome status endpoint returns CDP status cleanly'
    );

    const syncClearRes = await fetch(`${BASE_URL}/api/admin/chrome/sync-clear`, {
      method: 'POST',
      headers: authHeaders,
    }).then((r) => r.json());
    const syncStateCheck = await fetch(`${BASE_URL}/api/admin/chrome/sync-status`, {
      headers: authHeaders,
    }).then((r) => r.json());
    assert(
      syncClearRes.ok === true && Array.isArray(syncStateCheck.remainingUrls),
      'Chrome sync-status and sync-clear endpoints work cleanly'
    );

    const unauthExtractOne = await fetch(`${BASE_URL}/api/admin/chrome/extract-one`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://s.lazada.com.my/s.ZpKPiT' }),
    });
    assert(unauthExtractOne.status === 401, 'Chrome extract-one rejects unauthenticated requests');
    const badExtractOne = await fetch(`${BASE_URL}/api/admin/chrome/extract-one`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ url: 'not-a-url' }),
    });
    assert(badExtractOne.status === 400, 'Chrome extract-one validates http/https URLs');

    const unauthExtImport = await fetch(`${BASE_URL}/api/admin/chrome-extension/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://s.shopee.com.my/qa-ext' }),
    });
    assert(unauthExtImport.status === 401, 'Chrome Extension import requires admin authentication');

    const extManifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'chrome-extension', 'manifest.json'), 'utf8')
    );
    const extIconsExist =
      fs.existsSync(path.join(ROOT, 'chrome-extension', 'icons', 'icon16.png')) &&
      fs.existsSync(path.join(ROOT, 'chrome-extension', 'icons', 'icon48.png')) &&
      fs.existsSync(path.join(ROOT, 'chrome-extension', 'icons', 'icon128.png')) &&
      fs.existsSync(path.join(ROOT, 'chrome-extension', 'extractor.js')) &&
      fs.existsSync(path.join(ROOT, 'chrome-extension', 'popup.js'));
    assert(
      extManifest.manifest_version === 3 && extIconsExist,
      'Chrome Extension Manifest V3 bundle & PNG icons are valid'
    );

    const extImportRes = await fetch(`${BASE_URL}/api/admin/chrome-extension/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        url: 'https://s.shopee.com.my/qa-ext-case',
        platform: 'shopee',
        title: 'UNIQ MagClick iPhone 18 Pro Magsafe Phone Case',
        price: 89.9,
        rating: 4.9,
        soldCount: 420,
        categorySlug: 'auto',
        images: ['/icons/icon-512.svg'],
      }),
    });
    const extImportJson = await extImportRes.json();
    assert(
      extImportRes.status === 201 &&
        extImportJson.ok === true &&
        extImportJson.product?.category_slug === 'mobile-accessories' &&
        extImportJson.product?.tags?.split(',').filter((t) => t.trim()).length >= 5,
      'Chrome Extension import creates SQLite product with auto-detected category and 5+ smart tags'
    );

    const extAttachRes = await fetch(`${BASE_URL}/api/admin/chrome-extension/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        targetProductId: extImportJson.product.id,
        url: 'https://s.lazada.com.my/qa-ext-case-lazada',
        platform: 'lazada',
        title: 'UNIQ MagClick iPhone 18 Pro Magsafe Phone Case Lazada',
        price: 79.9,
        rating: 4.5,
        soldCount: 600,
        images: [],
      }),
    });
    const extAttachJson = await extAttachRes.json();
    assert(
      extAttachRes.status === 200 &&
        extAttachJson.action === 'updated' &&
        extAttachJson.product?.id === extImportJson.product.id &&
        extAttachJson.product?.shopee_url === 'https://s.shopee.com.my/qa-ext-case' &&
        extAttachJson.product?.lazada_url === 'https://s.lazada.com.my/qa-ext-case-lazada' &&
        extAttachJson.product?.shopee_price === 89.9 &&
        extAttachJson.product?.lazada_price === 79.9 &&
        extAttachJson.product?.reliability_score === 4.7,
      'Chrome Extension attach merges Lazada store onto existing Shopee product cleanly'
    );

    // Test Sahabah Stories multi-thread context, 2-Agent prompts, draft creation with multi-links & drip-status
    const sahabahCtxRes = await fetch(`${BASE_URL}/api/threads/sahabah/context`, {
      headers: authHeaders,
    }).then((r) => r.json());
    const ctxCodes = (sahabahCtxRes.products || []).map((p) =>
      Number.parseInt(String(p.code || '').replace(/[^0-9]/g, ''), 10)
    );
    const codesSortedAsc = ctxCodes.every((num, idx) => idx === 0 || ctxCodes[idx - 1] <= num);
    const sahabahPrompts = await fetch(`${BASE_URL}/api/threads/sahabah/prompts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        personaName: 'Aku (Default Storyteller)',
        productId: extImportJson.product.id,
        promoPlacement: 'mid',
        targetThreads: 12,
      }),
    }).then((r) => r.json());
    assert(
      Array.isArray(sahabahCtxRes.products) &&
        codesSortedAsc &&
        sahabahPrompts.agent1Prompt?.includes('Hayatus Sahabah') &&
        sahabahPrompts.agent2Prompt?.includes('Aku (Default Storyteller)') &&
        sahabahPrompts.agent2Prompt?.includes('https://s.shopee.com.my/qa-ext-case') &&
        sahabahPrompts.agent2Prompt?.includes('https://s.lazada.com.my/qa-ext-case-lazada') &&
        sahabahPrompts.geminiUrl?.includes('gemini.google.com/u/1/app'),
      'Sahabah Stories builds 2-Agent Gemini prompts with Aku default voice and ALL attached store links'
    );

    const sampleTenThreads = JSON.stringify({
      sahabahName: 'Saidina Abdullah bin Hudhafah al-Sahmi r.a.',
      storyTitle: 'Kisah Sahabat: Abdullah bin Hudhafah & Surat Rasullah',
      referencesText: 'Hayatus Sahabah, Jilid 1; Siyar A\'lam an-Nubala, Imam al-Dhahabi',
      posts: Array.from({ length: 11 }, (_, i) => ({
        content:
          i === 0
            ? 'Assalamualaikum geng, harini aku macam nak bercerita sikit, tentang kisah sahabat nabi yang jarang kita dengar.'
            : `Bahagian ${i + 1}: Kisah keberanian dan keteguhan iman yang buat kita termenung panjang bila ingat balik sejarah sebenar.`,
      })),
    });
    const sahabahDraftRes = await fetch(`${BASE_URL}/api/threads/sahabah/draft`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        rawOutput: sampleTenThreads,
        personaName: 'Aku (Default Storyteller)',
        productId: extImportJson.product.id,
        promoPlacement: 'mid',
        engineUsed: 'gemini-extension',
      }),
    });
    const sahabahDraftJson = await sahabahDraftRes.json();
    const dripStatusCheck = await fetch(`${BASE_URL}/api/threads/sahabah/drip-status`, {
      headers: authHeaders,
    }).then((r) => r.json());
    const ctxAfterDraft = await fetch(`${BASE_URL}/api/threads/sahabah/context`, {
      headers: authHeaders,
    }).then((r) => r.json());
    const promotedItemCtx = ctxAfterDraft.products?.find(
      (p) => Number(p.id) === Number(extImportJson.product.id)
    );
    const stopDripIdleRes = await fetch(`${BASE_URL}/api/threads/sahabah/stop-drip`, {
      method: 'POST',
      headers: authHeaders,
    });
    const joinedPosts = (sahabahDraftJson.draft?.posts || []).map((p) => p.content).join('\n');
    assert(
      sahabahDraftRes.status === 201 &&
        sahabahDraftJson.draft?.isDraft === true &&
        sahabahDraftJson.draft?.posts?.length >= 12 &&
        sahabahDraftJson.draft?.posts?.every((p) => p.content.length <= 495) &&
        joinedPosts.includes('https://s.shopee.com.my/qa-ext-case') &&
        joinedPosts.includes('https://s.lazada.com.my/qa-ext-case-lazada') &&
        joinedPosts.includes('Pause iklan kejap geng') &&
        joinedPosts.includes('Okay back to the story') &&
        joinedPosts.includes('Hayatus Sahabah') &&
        promotedItemCtx?.hasBeenPromoted === true &&
        promotedItemCtx?.promotedCount >= 1 &&
        dripStatusCheck.status === 'idle' &&
        stopDripIdleRes.status === 400,
      'Sahabah draft endpoint saves 10-20 threads (<= 495 chars), flags previously promoted product in context, and drip-status/stop-drip works'
    );

    const imgPromptsRes = await fetch(`${BASE_URL}/api/threads/sahabah/image-prompts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        topic: 'Kisah Gabenor Kena 4 Aduan Rasmi',
        sahabahName: "Sa'id bin Amir al-Jumahi r.a.",
        posts: sahabahDraftJson.draft?.posts || [],
        indices: [0, 1],
        hasReferenceImage: true,
        geminiUrl: 'https://gemini.google.com/app',
      }),
    }).then((r) => r.json());
    assert(
      imgPromptsRes.ok === true &&
        Array.isArray(imgPromptsRes.prompts) &&
        imgPromptsRes.prompts.length === 2 &&
        imgPromptsRes.prompts[0].prompt.includes('medium-long wavy curly black hair parted in the middle') &&
        imgPromptsRes.prompts[0].prompt.includes('dark grey open zip-up hoodie') &&
        imgPromptsRes.prompts[0].prompt.includes('ONLY ONE black digital smartwatch on his LEFT wrist') &&
        imgPromptsRes.prompts[0].prompt.includes('right wrist is completely bare') &&
        imgPromptsRes.prompts[0].prompt.includes('NEVER depict Prophet Muhammad') &&
        imgPromptsRes.prompts[0].prompt !== imgPromptsRes.prompts[1].prompt,
      'Sahabah image-prompts API builds consistent storyteller character prompts (1 watch left wrist + varied positions) for Gemini Web'
    );

    const extBridgeFilesExist =
      fs.existsSync(path.join(ROOT, 'chrome-extension', 'bridge.js')) &&
      fs.existsSync(path.join(ROOT, 'chrome-extension', 'background.js')) &&
      fs.existsSync(path.join(ROOT, 'chrome-extension', 'gemini_runner.js'));
    assert(extBridgeFilesExist, 'Chrome Extension Gemini Web 2-Agent bridge scripts exist');

    const galleryCreate = await fetch(`${BASE_URL}/api/admin/products`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'PS5 Gallery QA Item',
        image_url: '/icons/icon-512.svg',
        gallery_images: ['/icons/icon-512.svg', '/icons/icon-192.svg'],
        shopee_url: 'https://s.shopee.com.my/2LaBxwfjZT',
        shopee_price: 3666,
        shopee_rating: 4.9,
        purchase_count: 10000,
      }),
    }).then((r) => r.json());
    assert(
      galleryCreate.product?.gallery_images?.includes('/icons/icon-192.svg'),
      'gallery_images persists in SQLite across creates'
    );

    // Public notifications must record admin updates cleanly without mentioning Shopee/TikTok
    const notifRes = await fetch(`${BASE_URL}/api/notifications`).then((r) => r.json());
    const notifText = JSON.stringify(notifRes.items || []).toLowerCase();
    assert(
      notifRes.latestId > 0 &&
        notifRes.items.some((n) => n.message.includes('PS5 Gallery QA Item')) &&
        !notifText.includes('shopee') &&
        !notifText.includes('tiktok'),
      'Public /api/notifications logs admin updates without platform names'
    );

    // Test chrome_sync.py DOM extractor against exact Shopee PDP HTML (.nt0EaI, .Ocv3B8, .C21rQm, .product-rating-overview__rating-score)
    const sampleHtmlPath = path.join(ROOT, 'data', 'qa_shopee_sample.html');
    fs.writeFileSync(
      sampleHtmlPath,
      `<!doctype html><html><head><title>PS5 Pro | Shopee Malaysia</title></head><body>
      <h1>Mall 【11.11 SALE】 PS5 Playstation 5</h1>
      <div><div class="Ocv3B8"><span class="PfWbfd">10k+</span> Sold</div></div>
      <div class="nt0EaI"><div class="pyzxvq pw3J3G">RM3,666.00</div><p class="RKwYtD">After Voucher</p></div>
      <div>Installment 12x RM305.50</div>
      <section class="C21rQm">
        <div class="VmNEQ6"><img class="e3bgiU" src="https://down-my.img.susercontent.com/file/my-11134207-820li-mvojwrl9o5q9d0_tn"></div>
        <div class="qIctnQ"><picture><img class="P39yUt" src="https://down-my.img.susercontent.com/file/my-11110105-6v6x7-mfdt94c9e9e16f_cover"></picture><img class="emXGWZ" src="https://deo.shopeemobile.com/shopee/421d93895226dfa2.svg"></div>
        <div class="qIctnQ"><picture><img class="P39yUt" src="https://down-my.img.susercontent.com/file/my-11134207-820li-mvojwrl9o5q9d0"></picture></div>
        <div class="qIctnQ"><picture><img class="P39yUt" src="https://down-my.img.susercontent.com/file/my-11134207-820lc-mfdt3srigqhaf1"></picture></div>
        <div class="qIctnQ"><picture><img class="P39yUt" src="https://down-my.img.susercontent.com/file/my-11134207-7rash-m29ek9d67ifz59"></picture></div>
      </section>
      <div class="product-rating-overview__briefing"><div class="product-rating-overview__score-wrapper"><span class="product-rating-overview__rating-score">4.9</span><span class="product-rating-overview__rating-score-out-of"> out of 5 </span></div></div>
      </body></html>`,
      'utf8'
    );
    const chromeExtractRun = spawnSync(
      'python',
      ['tools/chrome_sync.py', '--test-html', sampleHtmlPath],
      { cwd: ROOT, encoding: 'utf8' }
    );
    try {
      fs.unlinkSync(sampleHtmlPath);
    } catch {}
    const extractedSample = JSON.parse((chromeExtractRun.stdout || '{}').trim() || '{}');
    assert(
      chromeExtractRun.status === 0 &&
        extractedSample.price === 3666 &&
        extractedSample.soldCount === 10000 &&
        extractedSample.rating === 4.9 &&
        Array.isArray(extractedSample.images) &&
        extractedSample.images[0] === 'https://down-my.img.susercontent.com/file/my-11134207-820li-mvojwrl9o5q9d0' &&
        extractedSample.images.length >= 4,
      'chrome_sync.py extracts RM3,666.00 (ignoring 12x RM305.50), 10k+ sold, 4.9 rating, and C21rQm gallery images',
      chromeExtractRun.stdout + chromeExtractRun.stderr
    );

    // Test chrome_sync.py DOM extractor against exact Lazada v2 PDP HTML
    const lazadaSamplePath = path.join(ROOT, 'data', 'qa_lazada_sample.html');
    fs.writeFileSync(
      lazadaSamplePath,
      `<!doctype html><html><head><title>UGREEN 65W | Lazada</title>
      <script type="application/ld+json">{"@type":"Product","name":"UGREEN 65W","category":"Mobile & Tablet > Mobile Accessories > Wall Chargers"}</script>
      </head><body>
      <h1 class="pdp-mod-product-badge-title-v2"><img src="https://img.lazcdn.com/g/tps/imgextra/i4/O1CN01YxEyp41Pm0TSbDFdc_!!6000000001882-2-tps-130-40.png" class="pdp-mod-product-badge" alt="LazMall">【SIRIM Certificate】UGREEN 3 Ports 65W GaN Charger</h1>
      <div class="pdp-review-summary-v2"><span class="container-star-v2-score">5</span><span class="container-star-v2-count">(1396)</span></div>
      <div class="pdp-v2-product-price-content"><div class="pdp-v2-product-price-content-salePrice"><span class="pdp-v2-product-price-content-salePrice-sign">RM</span><span class="pdp-v2-product-price-content-salePrice-amount">60.03</span></div><div class="pdp-v2-product-price-content-originalPrice"><span class="pdp-v2-product-price-content-originalPrice-amount">RM159.00</span></div></div>
      <div id="module_item_gallery_1"><div class="item-gallery-v2">
        <div class="gallery-preview-panel-v2"><img class="gallery-preview-panel-v2__image" src="https://img.lazcdn.com/g/p/f5aecef1b2f751ce38b5ec8670031c28.jpg_720x720q80.jpg_.webp"></div>
        <div class="item-gallery-v2__thumbnail"><img class="item-gallery-v2__thumbnail-image" src="https://img.lazcdn.com/g/p/f5aecef1b2f751ce38b5ec8670031c28.jpg_80x80q80.jpg_.webp"></div>
        <div class="item-gallery-v2__thumbnail"><img class="item-gallery-v2__thumbnail-image" src="https://img.lazcdn.com/g/p/6032ab2b113df1f7e0986df0fc0a3b69.jpg_80x80q80.jpg_.webp"></div>
        <div class="item-gallery-v2__thumbnail"><img class="item-gallery-v2__thumbnail-image" src="https://img.lazcdn.com/g/p/71ecad0e80ebb84402c047ab232dcc38.jpg_80x80q80.jpg_.webp"></div>
      </div></div>
      </body></html>`,
      'utf8'
    );
    const lazadaExtractRun = spawnSync(
      'python',
      ['tools/chrome_sync.py', '--test-html', lazadaSamplePath],
      { cwd: ROOT, encoding: 'utf8' }
    );
    try {
      fs.unlinkSync(lazadaSamplePath);
    } catch {}
    const extractedLazada = JSON.parse((lazadaExtractRun.stdout || '{}').trim() || '{}');
    assert(
      lazadaExtractRun.status === 0 &&
        extractedLazada.title?.includes('UGREEN 3 Ports 65W GaN Charger') &&
        extractedLazada.categoryHint?.includes('Mobile Accessories') &&
        extractedLazada.price === 60.03 &&
        extractedLazada.rating === 5 &&
        extractedLazada.soldCount === 1396 &&
        Array.isArray(extractedLazada.images) &&
        extractedLazada.images.length === 3 &&
        extractedLazada.images[0] === 'https://img.lazcdn.com/g/p/f5aecef1b2f751ce38b5ec8670031c28.jpg',
      'chrome_sync.py extracts Lazada v2 sale price (RM60.03), categoryHint, rating 5.0, count 1396, title, and deduplicated lazcdn gallery',
      lazadaExtractRun.stdout + lazadaExtractRun.stderr
    );

    // Test Lazada v1 LazFlash Extra PDP: ensure slashed RM734.00 is ignored in favor of active RM343.06 + ALL full-res gallery images extracted
    const lazadaV1Path = path.join(ROOT, 'data', 'qa_lazada_v1_sample.html');
    fs.writeFileSync(
      lazadaV1Path,
      `<!doctype html><html><head><title>OKDO HS6X | Lazada</title>
      <script type="application/ld+json">{"@type":"Product","name":"OKDO HS6X Electric Standing Desk","offers":{"@type":"Offer","price":734,"lowPrice":343.06}}</script>
      </head><body>
      <h1 class="pdp-mod-product-badge-title">OKDO HS6X Electric Standing Desk</h1>
      <div class="pdp-product-price">
        <span class="pdp-price pdp-price_type_deleted pdp-price_color_lightgray pdp-price_size_xs" style="text-decoration: line-through;">RM734.00</span>
        <span class="pdp-price pdp-price_type_normal pdp-price_color_orange pdp-price_size_xl">RM343.06</span>
      </div>
      <div id="module_item_gallery_1">
        <div class="gallery-preview-panel"><img class="gallery-preview-panel__image" src="https://my-live-01.slatic.net/p/img1.jpg_720x720q80.jpg_.webp"></div>
        <div class="next-slick-track">
          <div class="next-slick-slide"><div class="item-gallery__thumbnail"><img class="item-gallery__thumbnail-image" src="https://my-live-01.slatic.net/p/img1.jpg_80x80q80.jpg_.webp"></div></div>
          <div class="next-slick-slide"><div class="item-gallery__thumbnail"><img class="item-gallery__thumbnail-image" src="https://img.lazcdn.com/g/ff/kf/img2.jpg_80x80q80.jpg_.webp"></div></div>
          <div class="next-slick-slide"><div class="item-gallery__thumbnail"><img class="item-gallery__thumbnail-image" data-src="https://img.lazcdn.com/g/p/img3.png_120x120q80.png_.webp"></div></div>
          <div class="next-slick-slide"><div class="item-gallery__thumbnail"><img class="item-gallery__thumbnail-image" src="https://my-test-11.slatic.net/p/img4.jpg_80x80q80.webp"></div></div>
          <div class="next-slick-slide"><div class="item-gallery__thumbnail"><img class="item-gallery__thumbnail-image" src="https://img.lazcdn.com/g/p/img5.jpg_360x360q75.jpg"></div></div>
          <div class="next-slick-slide"><div class="item-gallery__thumbnail"><img class="item-gallery__thumbnail-image" src="https://img.lazcdn.com/g/p/img6.jpg_80x80q80.jpg_.webp"></div></div>
        </div>
      </div>
      </body></html>`,
      'utf8'
    );
    const lazadaV1Run = spawnSync(
      'python',
      ['tools/chrome_sync.py', '--test-html', lazadaV1Path],
      { cwd: ROOT, encoding: 'utf8' }
    );
    try {
      fs.unlinkSync(lazadaV1Path);
    } catch {}
    const extractedV1 = JSON.parse((lazadaV1Run.stdout || '{}').trim() || '{}');
    assert(
      lazadaV1Run.status === 0 &&
        extractedV1.price === 343.06 &&
        Array.isArray(extractedV1.images) &&
        extractedV1.images.length === 6 &&
        extractedV1.images.every((u) => !/_\d+x\d+/i.test(u)),
      `chrome_sync.py ignores Lazada v1 slashed RM734.00 and extracts all 6 full-res gallery images (got ${extractedV1.price}, ${extractedV1.images?.length} imgs)`,
      lazadaV1Run.stdout + lazadaV1Run.stderr
    );

    assert(
      inferCategorySlug({
        title: 'UNIQ MagClick Lyden iPhone 18 Pro Series Magsafe Phone Case',
        sourceCategory: 'Mobile & Tablet > Phone Cases',
      }) === 'mobile-accessories' &&
        inferCategorySlug({ title: 'Sony WF-1000XM5 Wireless ANC Earbuds' }) === 'audio' &&
        inferCategorySlug({ title: 'Dumex Dugro 4 - Fruit & Veg (750g x 3)' }) === 'baby-kids' &&
        inferCategorySlug({ title: 'PS5 Playstation 5 Disc Edition Console' }) === 'gaming' &&
        inferCategorySlug({ title: 'Baseus 70mai Pro Plus Dash Cam', sourceCategory: 'Automotive > Car Electronics' }) === 'automotive',
      'inferCategorySlug auto-selects accurate category slug from product title & breadcrumb categoryHint'
    );

    // Test Headless mode + safe_evaluate surviving mid-load client JS redirect + fast /verify/ gate exit
    const http = await import('node:http');
    const redirectSrv = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/short') {
        res.end('<html><body>Redirecting...<script>setTimeout(()=>location.replace("/pdp"), 120)</script></body></html>');
      } else if (req.url?.startsWith('/verify/captcha')) {
        res.end('<html><head><title>Shopee Verification</title></head><body><div>Security Verification - Verify to continue</div></body></html>');
      } else {
        res.end('<html><head><title>【11.11 SALE】 QA Redirect Product | Shopee Malaysia</title></head><body><h1>Mall 【11.11 SALE】 QA Redirect Product</h1><div class="nt0EaI"><div class="pyzxvq">RM199.00</div></div><div class="Ocv3B8"><span class="PfWbfd">2.5k+</span> Sold</div><span class="product-rating-overview__rating-score">4.8</span></body></html>');
      }
    });
    await new Promise((r) => redirectSrv.listen(3096, '127.0.0.1', r));
    const headlessJobPath = path.join(ROOT, 'data', 'qa_headless_job.json');
    const qaHeadlessProfile = path.join(ROOT, 'data', 'qa_chrome_profile');
    fs.writeFileSync(
      headlessJobPath,
      JSON.stringify({
        urls: ['http://127.0.0.1:3096/short'],
        delaySeconds: 0,
        waitUserSeconds: 0,
        headless: true,
        profileDir: qaHeadlessProfile,
      }),
      'utf8'
    );
    const headlessRun = await new Promise((resolve) => {
      const child = spawn('python', ['tools/chrome_sync.py', '--input-json', headlessJobPath], {
        cwd: ROOT,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    const gateStart = Date.now();
    fs.writeFileSync(
      headlessJobPath,
      JSON.stringify({
        urls: ['http://127.0.0.1:3096/verify/captcha'],
        delaySeconds: 0,
        waitUserSeconds: 0,
        headless: true,
        profileDir: qaHeadlessProfile,
      }),
      'utf8'
    );
    const gateRun = await new Promise((resolve) => {
      const child = spawn('python', ['tools/chrome_sync.py', '--input-json', headlessJobPath], {
        cwd: ROOT,
      });
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.on('close', (status) => resolve({ status, stdout, elapsedMs: Date.now() - gateStart }));
    });
    assert(
      gateRun.status === 2 &&
        gateRun.stdout.includes('paused_verification') &&
        gateRun.elapsedMs < 15000,
      `chrome_sync.py fails fast on verification/CAPTCHA gate (${gateRun.elapsedMs}ms)`
    );
    redirectSrv.close();
    try {
      fs.unlinkSync(headlessJobPath);
      fs.rmSync(qaHeadlessProfile, { recursive: true, force: true });
    } catch {}
    const headlessLines = (headlessRun.stdout || '')
      .trim()
      .split(/\r?\n/)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const headlessResult = headlessLines.find((e) => e.event === 'result');
    assert(
      headlessRun.status === 0 &&
        headlessResult?.ok === true &&
        headlessResult.data?.price === 199 &&
        headlessResult.data?.soldCount === 2500 &&
        headlessResult.data?.rating === 4.8,
      'chrome_sync.py Headless mode survives client JS redirect without "Execution context was destroyed"',
      headlessRun.stdout + headlessRun.stderr
    );

    // Activity Log API checks (auth, history summary, status filtering, client activity logging)
    const unauthLogs = await fetch(`${BASE_URL}/api/admin/activity-logs`);
    assert(unauthLogs.status === 401, 'Activity logs endpoint requires admin auth');

    const logsRes = await fetch(`${BASE_URL}/api/admin/activity-logs?limit=100`, {
      headers: authHeaders,
    }).then((r) => r.json());
    assert(
      logsRes.summary?.total > 10 &&
        logsRes.summary?.successCount > 0 &&
        logsRes.summary?.errorCount > 0 &&
        !JSON.stringify(logsRes).includes('qa_password_123'),
      'Activity logs record both success and error events without leaking raw passwords',
      JSON.stringify(logsRes.summary)
    );

    const successLogsRes = await fetch(`${BASE_URL}/api/admin/activity-logs?status=success&limit=50`, {
      headers: authHeaders,
    }).then((r) => r.json());
    const errorLogsRes = await fetch(`${BASE_URL}/api/admin/activity-logs?status=error&limit=50`, {
      headers: authHeaders,
    }).then((r) => r.json());
    assert(
      successLogsRes.items?.length > 0 &&
        successLogsRes.items.every((it) => it.status === 'success') &&
        errorLogsRes.items?.length > 0 &&
        errorLogsRes.items.every((it) => it.status === 'error'),
      'Activity logs ?status=success and ?status=error filters return matching statuses only'
    );

    const clientLogRes = await fetch(`${BASE_URL}/api/admin/activity-logs/client`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        status: 'success',
        category: 'ai',
        action: 'QA Gemini Client Activity',
        message: 'Simulated Gemini extension run recorded cleanly',
      }),
    });
    const aiLogsRes = await fetch(`${BASE_URL}/api/admin/activity-logs?category=ai&limit=20`, {
      headers: authHeaders,
    }).then((r) => r.json());
    assert(
      clientLogRes.status === 201 &&
        aiLogsRes.items?.some((it) => it.action === 'QA Gemini Client Activity'),
      'Client activity log endpoint records AI/Gemini events into category=ai'
    );

    // Media Hosting unit tests (public HTTPS URL validation, WebP->JPEG conversion, PUBLIC_BASE_URL & customUploader staging)
    const { isPublicHttpsUrl, normalizeImageBufferForThreads, ensurePublicMediaUrl } = await import(
      '../../server/ai/mediaHosting.js'
    );
    assert(
      !isPublicHttpsUrl('http://localhost:3001/api/uploads/a.jpg') &&
        !isPublicHttpsUrl('http://127.0.0.1:3001/uploads/a.jpg') &&
        !isPublicHttpsUrl('/api/uploads/a.jpg') &&
        isPublicHttpsUrl('https://files.catbox.moe/abc.jpg'),
      'isPublicHttpsUrl rejects localhost/relative paths and accepts public HTTPS URLs'
    );

    const webpGen = spawnSync(
      'python',
      ['-c', 'import io, sys; from PIL import Image; b=io.BytesIO(); Image.new("RGB",(32,32),(245,140,86)).save(b,format="WEBP"); sys.stdout.buffer.write(b.getvalue())'],
      { encoding: null }
    );
    const normWebp = normalizeImageBufferForThreads(webpGen.stdout, 'test-gemini.png');
    assert(
      webpGen.status === 0 &&
        normWebp.converted === true &&
        normWebp.mime === 'image/jpeg' &&
        normWebp.buffer[0] === 0xff &&
        normWebp.buffer[1] === 0xd8 &&
        normWebp.buffer[2] === 0xff,
      'normalizeImageBufferForThreads converts WebP bytes into Threads-compatible JPEG'
    );

    const qaThreadsDir = path.join(ROOT, 'public', 'uploads', 'threads');
    fs.mkdirSync(qaThreadsDir, { recursive: true });
    const qaTmpImgName = `qa_stage_${Date.now()}.png`;
    const qaTmpImgPath = path.join(qaThreadsDir, qaTmpImgName);
    fs.writeFileSync(qaTmpImgPath, webpGen.stdout);
    const prevPubBase = process.env.PUBLIC_BASE_URL;
    try {
      process.env.PUBLIC_BASE_URL = 'https://example.com';
      const rewritten = await ensurePublicMediaUrl(`http://localhost:3001/api/uploads/${qaTmpImgName}`, {
        uploadsDir: path.join(ROOT, 'public', 'uploads'),
      });
      delete process.env.PUBLIC_BASE_URL;
      let uploaderMeta = null;
      const staged = await ensurePublicMediaUrl(`http://localhost:3001/api/uploads/${qaTmpImgName}`, {
        uploadsDir: path.join(ROOT, 'public', 'uploads'),
        customUploader: async (info) => {
          uploaderMeta = info;
          return 'https://cdn.example.com/staged-qa.jpg';
        },
      });
      assert(
        rewritten === `https://example.com/api/uploads/${qaTmpImgName}` &&
          staged === 'https://cdn.example.com/staged-qa.jpg' &&
          uploaderMeta?.mime === 'image/jpeg' &&
          uploaderMeta?.converted === true,
        'ensurePublicMediaUrl supports PUBLIC_BASE_URL rewrite and customUploader staging with WebP->JPEG conversion'
      );
    } finally {
      if (prevPubBase === undefined) delete process.env.PUBLIC_BASE_URL;
      else process.env.PUBLIC_BASE_URL = prevPubBase;
      try {
        fs.unlinkSync(qaTmpImgPath);
      } catch {}
    }

    // Sahabah Full-Story Visuals + Promo Exclusion API/Unit checks
    const { isPromoSellingPost, sanitizeShortMalayText, summarizeThreadBeatForTornNote } = await import(
      '../../server/ai/sahabahStory.js'
    );
    const cleanTorn1 = summarizeThreadBeatForTornNote(
      'Ekonomi Makkah terus tercekik! Syarat yang dikenakan oleh pembesar Quraisy terlalu berat.'
    );
    const cleanTorn2 = sanitizeShortMalayText(
      'Keberanian luar biasa bila beliau terus melangkah dan',
      6,
      'KEBERANIAN LUAR BIASA'
    );
    assert(
      cleanTorn1 === 'Ekonomi Makkah terus tercekik!' &&
        !/\b(yang|dan|untuk|bila|di|ke|dari)\b$/i.test(cleanTorn1) &&
        !/\b(yang|dan|untuk|bila|di|ke|dari)\b$/i.test(cleanTorn2),
      `tornNote summary & sanitizer never leave hanging words like "SYARAT YANG" (got "${cleanTorn1}" / "${cleanTorn2}")`
    );
    assert(
      isPromoSellingPost('Pause iklan kejap geng, beli dekat sini') === true &&
        isPromoSellingPost('Shopee: https://s.shopee.com.my/5AuVnjKY6y') === true &&
        isPromoSellingPost('Lazada: https://s.lazada.com.my/s.abc123') === true &&
        isPromoSellingPost('Thread 4: Saidina Umar membuka pintu rumah gabenor Homs.') === false &&
        isPromoSellingPost('References: Hayatus Sahabah (Jilid 2)') === false,
      'isPromoSellingPost detects Shopee/Lazada/promo threads while preserving normal story & reference posts'
    );

    const fifteenPosts = Array.from({ length: 15 }, (_, idx) => ({
      content:
        idx === 6
          ? 'Pause iklan kejap geng — korang boleh lah try beli dekat sini Shopee: https://s.shopee.com.my/abc123 Lazada: https://s.lazada.com.my/xyz789'
          : `Thread ${idx + 1}: Kisah Saidina al-Bara bin Malik menggempur benteng Musaylimah.`,
    }));
    const fullPromptsRes = await fetch(`${BASE_URL}/api/threads/sahabah/image-prompts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        topic: 'Kisah Sahabat',
        sahabahName: "Al-Bara' ibn Malik",
        posts: fifteenPosts,
        hasReferenceImage: false,
      }),
    }).then((r) => r.json());
    assert(
      fullPromptsRes.ok === true &&
        Array.isArray(fullPromptsRes.prompts) &&
        fullPromptsRes.prompts.length === 14 &&
        fullPromptsRes.prompts.every((p) => p.index !== 6) &&
        Array.isArray(fullPromptsRes.excludedPromoIndices) &&
        fullPromptsRes.excludedPromoIndices.includes(6),
      `image-prompts generates 14/15 prompts and excludes selling/promo thread #7 (got ${fullPromptsRes.prompts?.length}, excluded=${JSON.stringify(fullPromptsRes.excludedPromoIndices)})`
    );

    // Logout test
    const logoutRes = await fetch(`${BASE_URL}/api/admin/logout`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert(logoutRes.ok, 'Admin logout revokes token');
    const postLogoutVerify = await fetch(`${BASE_URL}/api/admin/verify`, { headers: authHeaders });
    assert(postLogoutVerify.status === 401, 'Revoked token rejected after logout');

    // Smart Extract & Bookmarklet unit tests
    const { parseCopiedProductText, buildSyncBookmarkletHref } = await import(
      '../../src/utils/smartExtract.js'
    );
    const parsedRaw = parseCopiedProductText(
      'Anker Soundcore Earbuds\nRM79.90\n★ 4.9\n14.8k sold'
    );
    assert(
      parsedRaw.ok && parsedRaw.price === 79.9 && parsedRaw.rating === 4.9 && parsedRaw.sold === 14800,
      'Smart Quick-Paste extracts RM price, rating, and k-sold count'
    );
    const parsedBm = parseCopiedProductText(
      JSON.stringify({ __hja: 1, title: 'BM Item', price: 35.5, rating: 4.8, sold: 920 })
    );
    assert(
      parsedBm.ok && parsedBm.source === 'bookmarklet' && parsedBm.price === 35.5 && parsedBm.rating === 4.8,
      'Bookmarklet JSON payload parses accurately'
    );
    assert(
      buildSyncBookmarkletHref().startsWith('javascript:'),
      'Bookmarklet href generates valid javascript: URI'
    );

    // 3. Headless Browser E2E UI & Layout Audit
    console.log('\n3. Running Headless Browser E2E UI Audit (PC + Mobile)...');
    const pyScript = `
import json
from playwright.sync_api import sync_playwright

errors = []
with sync_playwright() as p:
    try:
        b = p.chromium.launch(executable_path=r"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless=True)
    except Exception:
        b = p.chromium.launch(headless=True)

    # PC Viewport (1440x860)
    ctx = b.new_context(viewport={"width": 1440, "height": 860})
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
    page.on("console", lambda m: errors.append("console.error: " + m.text) if m.type == "error" else None)

    page.goto("${BASE_URL}/", wait_until="domcontentloaded", timeout=15000)
    page.locator("article").first.wait_for(timeout=10000)
    page.wait_for_timeout(400)

    admin_btn_count = page.locator("aside").get_by_text("Admin").count()
    assert admin_btn_count == 0, f"Admin button should be hidden on PC sidebar, found {admin_btn_count}"
    assert page.locator("aside").get_by_text("BuatApaHarini").is_visible(), "Brand name BuatApaHarini must appear in sidebar"
    assert "BuatApaHarini" in page.title(), f"Page title must include BuatApaHarini, got {page.title()}"

    cols = page.eval_on_selector("main .grid", "el => getComputedStyle(el).gridTemplateColumns.split(' ').length")
    assert cols == 5, f"PC Home should have 5 products per row, got {cols}"

    broken_imgs = page.evaluate("Array.from(document.querySelectorAll('img')).filter(i => i.complete && i.naturalWidth === 0).length")
    assert broken_imgs == 0, f"Found {broken_imgs} broken images on PC Home"

    # Category carousel scroll arrows + View All toggle + Smart Search Category filter
    assert page.get_by_role("button", name="Scroll categories right").is_enabled(), "Categories right scroll arrow must be enabled"
    page.get_by_role("button", name="Scroll categories right").click()
    page.wait_for_function("() => { const b = document.querySelector('[aria-label*=left][aria-label*=categories]'); return Boolean(b && !b.disabled); }", timeout=3000)
    assert page.get_by_role("button", name="Scroll categories left").is_enabled(), "Categories left scroll arrow must enable after scrolling right"
    page.get_by_role("button", name="View All").click()
    page.wait_for_timeout(150)
    assert page.get_by_role("button", name="Gifts & Festive").is_visible(), "All 31 categories including last item must show in View All"
    page.get_by_role("button", name="Slider View").click()
    page.wait_for_timeout(150)
    page.get_by_role("button", name="Open smart filters").click()
    page.wait_for_timeout(150)
    assert page.get_by_role("button", name="Select category").is_visible(), "Smart Search modal must include Category selector"
    page.get_by_role("button", name="Select category").click()
    page.wait_for_timeout(100)
    assert page.get_by_role("listbox", name="Category options").get_by_text("All Categories").is_visible(), "Smart Search category dropdown must include All Categories"
    page.keyboard.press("Escape")
    page.keyboard.press("Escape")
    page.locator(".fixed.inset-0").first.click(position={"x": 5, "y": 5})
    page.wait_for_timeout(150)

    # Bell notification panel shows live admin updates without mentioning Shopee/TikTok
    assert page.get_by_label("Unread updates").is_visible(), "Unread notification dot must appear when admin updates exist"
    page.get_by_role("button", name="Store updates").click()
    page.get_by_text("Latest Store Updates").wait_for(timeout=5000)
    assert page.get_by_text("New Deal Added").first.is_visible(), "Admin updates should list in Latest Store Updates"
    assert page.get_by_label("Unread updates").count() == 0, "Unread dot should clear once opened"
    page.get_by_role("button", name="Close updates").click()

    # Open first product modal, verify Full view zoom lightbox covers true full viewport & Refresh Prices
    page.locator("article").first.click()
    page.get_by_role("button", name="View full product picture").click()
    assert page.get_by_role("button", name="Close full image").is_visible(), "Full image lightbox must open on click"
    dlg_box = page.get_by_role("dialog", name="Full product image").bounding_box()
    assert dlg_box and dlg_box["width"] >= 1400, f"Full image lightbox must span full viewport, got {dlg_box}"
    page.get_by_role("button", name="Close full image").click()
    page.get_by_role("button", name="Refresh Prices").wait_for(timeout=10000)
    page.get_by_role("button", name="Refresh Prices").click()
    page.get_by_text("Verified catalog prices are up to date.").or_(page.get_by_text("Live price metadata refreshed.")).wait_for(timeout=10000)
    assert page.get_by_text("Storefront blocked").count() == 0, "Public modal must not show alarming Storefront blocked error when SQLite prices exist"
    page.get_by_role("button", name="Close product details").click()

    # Also verify Next/Previous gallery arrows on multi-image product ("PS5 Gallery QA Item")
    page.locator("article", has_text="PS5 Gallery QA Item").first.click()
    page.get_by_role("button", name="View full product picture").click()
    assert page.get_by_role("button", name="Next image").is_visible(), "Next image arrow must appear for multi-image products"
    assert page.get_by_role("button", name="Previous image").is_visible(), "Previous image arrow must appear for multi-image products"
    assert page.get_by_text("1 / 2").is_visible(), "Gallery counter 1 / 2 must show in lightbox"
    page.get_by_role("button", name="Next image").click()
    assert page.get_by_text("2 / 2").is_visible(), "Next image arrow must advance to 2 / 2"
    page.get_by_role("button", name="Previous image").click()
    assert page.get_by_text("1 / 2").is_visible(), "Previous image arrow must return to 1 / 2"
    page.get_by_role("button", name="Close full image").click()
    page.get_by_role("button", name="Close product details").click()
    page.wait_for_timeout(200)

    # Navigate directly to /admin
    page.goto("${BASE_URL}/admin", wait_until="networkidle")
    page.wait_for_timeout(400)
    assert page.get_by_role("heading", name="Admin Sign In").is_visible(), "Admin Sign In should show at /admin"
    assert page.get_by_text("Session expired").count() == 0, "Fresh /admin visit must not show Session expired"

    page.get_by_placeholder("Enter username").fill("admin")
    page.get_by_placeholder("Enter password").fill("qa_password_123")
    page.get_by_role("button", name="Sign In", exact=True).click()
    page.wait_for_timeout(600)

    assert page.get_by_role("heading", name="Admin Dashboard").is_visible(), "Admin heading must say Admin Dashboard"
    assert page.get_by_text("Auto-locks after 10 mins idle").count() == 0, "Idle subtitle must be removed from Admin page"
    assert page.get_by_role("button", name="Store updates").count() == 0, "Bell notifications button must be hidden on Admin page"
    assert page.get_by_text("Latest Store Updates").count() == 0, "Notifications panel must be hidden on Admin page"
    assert page.get_by_role("button", name="Log Out").is_visible(), "Log Out button must be visible"
    assert page.get_by_role("button", name="Sync All Prices").is_visible(), "Sync All Prices button must be visible"
    assert page.get_by_role("button", name="Real Chrome Bulk Sync").is_visible(), "Real Chrome Bulk Sync button must be visible"

    # Open Real Chrome Bulk Sync panel
    page.get_by_role("button", name="Real Chrome Bulk Sync").click()
    page.wait_for_timeout(200)
    assert page.get_by_role("button", name="Open Real Chrome").is_visible(), "Open Real Chrome button must be visible"
    assert page.get_by_role("button", name="Start Bulk Chrome Sync").is_visible(), "Start Bulk Chrome Sync button must be visible"
    assert page.get_by_text("Run in Headless Chrome").is_visible(), "Headless Chrome toggle option must be visible"
    assert page.get_by_text("Auto-close Chrome window").is_visible(), "Auto-close Chrome window toggle option must be visible"

    # Verify SQLite Catalog 10/page pagination, Next/Previous, See All Products & Smart Search
    row_count_p1 = page.locator("[data-testid='admin-catalog-row']").count()
    assert row_count_p1 == 10, f"SQLite Catalog Page 1 must show 10 products, got {row_count_p1}"
    assert page.get_by_role("button", name="Next", exact=False).is_enabled(), "Next button must be enabled when > 10 products"
    page.get_by_role("button", name="Next", exact=False).click()
    page.wait_for_timeout(150)
    assert page.get_by_text("Page 2 /").is_visible(), "Clicking Next should go to Page 2"
    page.get_by_role("button", name="Previous", exact=False).click()
    page.wait_for_timeout(150)
    assert page.get_by_text("Page 1 /").is_visible(), "Clicking Previous should return to Page 1"
    page.get_by_role("button", name="See All Products", exact=False).click()
    page.wait_for_timeout(150)
    assert page.locator("[data-testid='admin-catalog-row']").count() > 10, "See All Products must display all catalog items"
    page.get_by_role("button", name="Show 10 / Page").click()
    page.wait_for_timeout(150)
    page.get_by_placeholder("Smart search (e.g. ps5, under 80, kipas, #011)").fill("earbuds under 80")
    page.get_by_role("button", name="Smart Search").click()
    page.wait_for_timeout(400)
    assert page.locator("[data-testid='admin-catalog-row']").count() >= 1 and page.locator("[data-testid='admin-catalog-row']").get_by_text("Anker Soundcore").first.is_visible(), "Admin Smart Search must filter matching products"
    page.get_by_role("button", name="Clear catalog search").click()
    page.wait_for_timeout(150)

    # Check Change Password menu field order
    page.get_by_role("button", name="Change Password").click()
    page.wait_for_timeout(200)
    labels = page.locator("form label").all_inner_texts()
    assert labels == ["Username *", "Current Password *", "New Password", "Confirmation Password"], f"Unexpected Change Password labels: {labels}"

    # Check Add Product dialog box: asks user to choose Use Chrome Sync or Add Manually first
    page.get_by_role("button", name="Catalog").click()
    page.get_by_role("button", name="Add Product").click()
    page.wait_for_timeout(200)
    assert page.get_by_role("dialog").is_visible(), "Add Product must open inside a modal dialog box"
    assert page.get_by_role("button", name="Use Chrome Sync", exact=False).is_visible(), "Add Product dialog must offer Use Chrome Sync option first"
    assert page.get_by_role("button", name="Add Manually", exact=False).is_visible(), "Add Product dialog must offer Add Manually option first"
    page.get_by_role("button", name="Add Manually", exact=False).click()
    page.wait_for_timeout(150)
    page.get_by_role("button", name="Select category").click()
    page.wait_for_timeout(150)
    cat_opts = page.locator("[role='listbox'][aria-label='Category options'] [role='option']").all_inner_texts()
    assert len(cat_opts) >= 26, f"Expected 26+ categories, got {len(cat_opts)}"
    assert all(opt.isascii() for opt in cat_opts), f"Category dropdown still contains icons/emojis: {cat_opts}"
    assert page.get_by_placeholder("Smart search category...").is_visible(), "Category smart search input must be visible inside dropdown"
    page.get_by_placeholder("Smart search category...").fill("automotive")
    page.wait_for_timeout(150)
    assert page.get_by_role("listbox", name="Category options").get_by_text("Automotive & Motor").is_visible(), "Category smart search must filter matching category"
    page.get_by_role("listbox", name="Category options").get_by_text("Automotive & Motor").click()
    page.wait_for_timeout(100)
    page.get_by_placeholder("e.g. Baseus MagSafe Powerbank 10000mAh").fill("Baseus Wireless Earbuds Pro")
    page.wait_for_timeout(150)
    auto_tags_val = page.locator("textarea[placeholder*='Auto-generated']").input_value()
    auto_tags_list = [t.strip() for t in auto_tags_val.split(",") if t.strip()]
    assert len(auto_tags_list) >= 5, f"Expected >= 5 auto-generated smart search tags, got {auto_tags_list}"
    assert page.get_by_placeholder("https://... or /uploads/...").count() == 0, "Image URL input should be removed"
    assert page.locator("input[type='file'][accept='image/*']").count() == 1, "Image file upload input must exist"
    assert page.get_by_role("button", name="Chrome Sync", exact=True).first.is_visible(), "Chrome Sync button must appear on store cards"
    assert page.get_by_role("button", name="Open Browser", exact=True).get_attribute("aria-pressed") == "true", "Open Browser must be selected by default for Chrome Sync"
    assert page.get_by_role("button", name="Headless", exact=True).get_attribute("aria-pressed") == "false", "Headless must start unselected"
    page.get_by_role("button", name="Headless", exact=True).click()
    assert page.get_by_role("button", name="Headless", exact=True).get_attribute("aria-pressed") == "true", "Admin can toggle Chrome Sync to Headless mode"
    page.get_by_role("button", name="Open Browser", exact=True).click()
    assert page.get_by_role("button", name="Open Browser", exact=True).get_attribute("aria-pressed") == "true", "Admin can toggle Chrome Sync back to Open Browser mode"
    assert page.get_by_role("button", name="Bookmarklet Sync").count() == 0, "Bookmarklet Sync must be removed"
    assert page.get_by_role("button", name="Paste Sync").count() == 0, "Paste Sync must be removed"
    assert page.get_by_role("button", name="Quick Paste").count() == 0, "Quick Paste must be removed"
    assert page.get_by_role("button", name="Auto-Fetch").count() == 0, "Auto-Fetch must be removed"
    page.get_by_role("button", name="Cancel").click()
    page.wait_for_timeout(150)

    # Check Edit Product image gallery delete & add controls on multi-image item
    page.locator("[data-testid='admin-catalog-row']", has_text="PS5 Gallery QA Item").first.get_by_role("button", name="Edit").click()
    page.wait_for_timeout(200)
    assert page.get_by_role("button", name="Delete product image 1").is_visible(), "Edit Product form must show Delete button on image thumbnails"
    assert page.get_by_role("button", name="Delete product image 2").is_visible(), "Edit Product form must show gallery image 2 with Delete button"
    page.get_by_role("button", name="Delete product image 2").click()
    page.wait_for_timeout(150)
    assert page.get_by_role("button", name="Delete product image 2").count() == 0, "Deleting gallery image 2 must remove it from the form"
    page.get_by_role("button", name="Cancel").click()
    page.wait_for_timeout(150)

    # Check AI Posting -> Sahabah Stories full Playwright E2E flow (product list, repeat-promo dialog, Gemini extension bridge -> Draft editor + Visuals)
    page.evaluate("""() => {
      window.__qaGeminiCalls = [];
      window.__qaGeminiImageCalls = [];
      const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      window.addEventListener('message', (ev) => {
        if (ev.source !== window || !ev.data || typeof ev.data !== 'object') return;
        if (ev.data.type === 'BAH_EXTENSION_PING') {
          window.postMessage({ type: 'BAH_EXTENSION_PONG', requestId: ev.data.requestId, version: '1.2.2', capabilities: ['clipper', 'gemini-web-story', 'gemini-web-images'] }, '*');
        } else if (ev.data.type === 'BAH_GEMINI_STORY_START') {
          window.__qaGeminiCalls.push(ev.data.payload);
          const mockThreads = {
            sahabahName: "Saidina Sa'id bin Amir al-Jumahi r.a.",
            storyTitle: "Kisah Sahabat: Sa'id bin Amir & Gabenor Yang Paling Zuhud",
            referencesText: "Hayatus Sahabah, Jilid 2; Siyar A'lam an-Nubala, Imam al-Dhahabi",
            posts: Array.from({ length: 11 }, (_, idx) => ({
              content: idx === 0
                ? "Assalamualaikum geng, harini aku macam nak bercerita sikit, tentang kisah sahabat nabi yang jarang kita dengar."
                : "Thread " + (idx + 1) + ": Saidina Umar terkejut bila penduduk Homs senaraikan gabenor mereka sendiri sebagai orang miskin."
            }))
          };
          setTimeout(() => {
            window.postMessage({ type: 'BAH_GEMINI_STORY_RESULT', requestId: ev.data.requestId, ok: true, rawOutput: JSON.stringify(mockThreads) }, '*');
          }, 80);
        } else if (ev.data.type === 'BAH_GEMINI_IMAGES_START') {
          window.__qaGeminiImageCalls.push(ev.data.payload);
          const items = Array.isArray(ev.data.payload?.items) ? ev.data.payload.items : [];
          setTimeout(() => {
            window.postMessage({
              type: 'BAH_GEMINI_IMAGES_RESULT',
              requestId: ev.data.requestId,
              ok: true,
              images: items.map((it) => ({ index: it.index, ok: true, dataUrl: tinyPng })),
            }, '*');
          }, 80);
        }
      });
    }""")
    page.get_by_label("Admin sidebar").get_by_role("button", name="AI Posting").click()
    page.wait_for_timeout(200)
    page.get_by_role("button", name="Sahabah Stories").click()
    page.wait_for_timeout(400)
    assert page.get_by_text("Hayatus Sahabah Storyteller").is_visible(), "Sahabah Stories heading must appear in AI Posting"
    assert page.get_by_text("Gemini Extension Ready (v1.2.2)").is_visible(), "Extension Ready pill must detect bridge"
    assert page.get_by_text("endpoints (404)").count() == 0, "Backend Sahabah endpoints must NOT return 404"
    page.get_by_role("button", name="Select storyteller voice").click()
    page.wait_for_timeout(150)
    voice_listbox = page.get_by_role("listbox", name="Storyteller voice options")
    assert voice_listbox.is_visible(), "Scrollable Smart Search persona voice dropdown must open"
    page.get_by_placeholder("Smart search voice", exact=False).fill("cikgu")
    page.wait_for_timeout(150)
    assert voice_listbox.get_by_text("Cikgu Azizah", exact=False).is_visible(), "Smart search voice must match synonym/persona"
    page.get_by_label("Clear voice search").click()
    voice_listbox.get_by_text("Aku (Default Storyteller)").first.click()
    page.wait_for_timeout(100)
    page.get_by_role("button", name="Select product promo").click()
    page.wait_for_timeout(150)
    prod_listbox = page.get_by_role("listbox", name="Product promo options")
    assert prod_listbox.is_visible(), "Scrollable Smart Search product dropdown must open"
    assert prod_listbox.get_by_text("Auto-Pick").count() == 0, "Auto-Pick option must be removed from product selector"
    assert prod_listbox.locator("[role='option']").count() >= 5, "Product selector must list real catalog products"
    page.get_by_placeholder("Smart search product", exact=False).fill("UNIQ")
    page.wait_for_timeout(150)
    prod_listbox.locator("[data-product-id='${extImportJson.product.id}']").click()
    page.wait_for_timeout(200)
    assert page.get_by_role("heading", name="Product Previously Promoted").is_visible(), "Re-promoting a product must prompt confirmation dialog"
    page.get_by_role("button", name="Yes, Proceed Anyway").click()
    page.wait_for_timeout(150)
    assert page.get_by_text("Previously promoted (1x)").is_visible(), "Confirmed previously promoted badge must show"
    page.get_by_role("button", name="Generate Story Draft via Gemini").click()
    page.wait_for_timeout(700)
    assert page.get_by_text("Review & Edit Story Draft").is_visible(), "Gemini Web result must create and display editable multi-thread Story Draft"
    gemini_payloads = page.evaluate("() => window.__qaGeminiCalls")
    assert len(gemini_payloads) == 1 and "gemini.google.com/u/1/app" in gemini_payloads[0].get("geminiUrl", ""), "Extension bridge must receive Gemini URL & prompts"
    assert page.get_by_role("button", name="Save Draft Edits").is_visible(), "Draft editor must allow saving edits"
    assert page.get_by_role("button", name="Publish Thread (15–45s Drip)").is_visible(), "Draft editor must expose 15-45s drip publish button"
    page.get_by_placeholder("Story Title").fill("Kisah Sahabat Updated QA Title")
    page.get_by_role("button", name="Save Draft Edits").click()
    page.wait_for_timeout(150)
    assert page.get_by_role("heading", name="Save Draft Changes?").is_visible(), "Save Draft Edits must open confirmation modal"
    page.get_by_role("button", name="Yes, Save Draft").click()
    page.wait_for_timeout(300)
    assert page.get_by_role("heading", name="Draft Changes Saved").is_visible(), "Save Draft Edits must show success result modal"
    page.get_by_role("button", name="Done").click()
    page.wait_for_timeout(150)
    assert page.get_by_role("button", name="Text Only (No Images)").get_attribute("aria-pressed") == "true", "Text Only option must be selectable by default"
    page.get_by_role("button", name="With Story Visuals (Gemini)").click()
    page.wait_for_timeout(150)
    page.get_by_role("button", name="Generate Story Images via Gemini").click()
    page.get_by_role("heading", name="Gemini Story Visuals Ready").wait_for(timeout=30000)
    assert page.get_by_role("heading", name="Gemini Story Visuals Ready").is_visible(), "Gemini Web visual batch must attach images and show completion modal"
    page.get_by_role("button", name="Done").click()
    page.wait_for_timeout(150)
    promo_cards = page.locator("[data-testid='sahabah-thread-card'][data-is-promo='true']")
    story_cards = page.locator("[data-testid='sahabah-thread-card'][data-is-promo='false']")
    assert promo_cards.count() >= 1, f"Draft must include at least 1 promo thread card, found {promo_cards.count()}"
    assert story_cards.count() >= 10, f"Draft must include >= 10 non-promo story cards, found {story_cards.count()}"
    assert page.get_by_text("Image Attached").count() == story_cards.count(), f"Every non-promo story thread ({story_cards.count()}) must receive an image, got {page.get_by_text('Image Attached').count()}"
    assert promo_cards.first.get_by_text("Image Attached").count() == 0, "Promo/selling thread must NOT receive an AI image"
    assert promo_cards.first.get_by_text("No Auto-Image").is_visible(), "Promo/selling thread must show No Auto-Image badge"
    gemini_img_calls = page.evaluate("() => window.__qaGeminiImageCalls")
    assert len(gemini_img_calls) >= 1 and len(gemini_img_calls[-1].get("items", [])) == story_cards.count(), f"Default All Story Threads batch must send all {story_cards.count()} non-promo items to Gemini (sent {len(gemini_img_calls[-1].get('items', [])) if gemini_img_calls else 0})"
    page.get_by_role("button", name="Clear All Images (Text Only)").click()
    page.wait_for_timeout(150)
    assert page.get_by_text("Image Attached").count() == 0, "Clear All Images must revert draft cleanly to Text Only"

    # Verify 1-click Story + Visuals auto-chaining -> Drafts preview -> Reopen in Sahabah Stories editor
    page.get_by_role("button", name="With Story Visuals (Gemini)").click()
    page.wait_for_timeout(150)
    assert page.get_by_label("Select initial visual batch size").is_visible(), "Initial visual batch size selector must show when With Story Visuals is selected"
    page.get_by_role("button", name="Generate Story Draft via Gemini").click()
    page.get_by_role("heading", name="Gemini Story Visuals Ready").wait_for(timeout=30000)
    page.get_by_role("button", name="Done").click()
    page.wait_for_timeout(200)
    page.get_by_role("button", name="Drafts").click()
    page.wait_for_timeout(300)
    draft_card = page.locator("[data-testid='draft-card']").first
    assert draft_card.is_visible(), "Saved Sahabah draft must appear in Drafts tab"
    assert draft_card.get_by_text("visual(s)").is_visible(), "Draft card must display attached visual(s) badge"
    assert draft_card.locator("img").count() >= 1, "Draft card must display generated image thumbnails"
    draft_card.get_by_role("button", name="Edit").click()
    page.wait_for_timeout(300)
    assert page.get_by_text("Image Attached").count() >= 2, "Reopening draft from Drafts must preserve attached images"
    assert page.get_by_label("Include Story Images When Publishing").is_checked(), "Reopening draft with visuals must auto-enable Include Story Images"

    # Check Admin Activity Log page (Green = Success, Red = Error, status filter)
    page.get_by_label("Admin sidebar").get_by_role("button", name="Activity Log").click()
    page.get_by_role("heading", name="Activity Log").wait_for(timeout=5000)
    page.wait_for_timeout(300)
    assert page.get_by_text("Green = Success").is_visible(), "Activity Log must show Green = Success legend"
    assert page.get_by_text("Red = Error").is_visible(), "Activity Log must show Red = Error legend"
    assert page.locator("[data-testid='activity-log-row'][data-log-status='success']").count() >= 1, "Activity Log must display green success entries"
    page.get_by_role("group", name="Filter by status").get_by_role("button", name="Error", exact=False).click()
    page.wait_for_timeout(300)
    err_rows = page.locator("[data-testid='activity-log-row'][data-log-status='error']")
    assert err_rows.count() >= 1 and page.locator("[data-testid='activity-log-row'][data-log-status='success']").count() == 0, "Activity Log must display red error entries and Error filter must show only red error rows"
    page.get_by_role("group", name="Filter by status").get_by_role("button", name="All", exact=False).click()
    page.wait_for_timeout(200)

    # Log out cleanly via confirmation + result modal
    page.get_by_role("button", name="Log Out").click()
    page.wait_for_timeout(200)
    assert page.get_by_role("heading", name="Confirm Sign Out").is_visible(), "Logout confirmation modal must appear"
    page.get_by_role("button", name="Yes, Log Out").click()
    page.wait_for_timeout(300)
    assert page.get_by_role("heading", name="Signed Out Successfully").is_visible(), "Logout success modal must appear"
    page.get_by_role("button", name="Done").click()
    page.wait_for_timeout(200)
    assert page.get_by_role("heading", name="Admin Sign In").is_visible(), "Should return to Admin Sign In on Log Out"

    # Mobile PWA Viewport (420x860)
    mctx = b.new_context(viewport={"width": 420, "height": 860})
    mpage = mctx.new_page()
    mpage.goto("${BASE_URL}/", wait_until="domcontentloaded", timeout=15000)
    mpage.locator("article").first.wait_for(timeout=10000)
    mpage.wait_for_timeout(300)
    m_admin = mpage.locator("nav").get_by_text("Admin").count()
    assert m_admin == 0, f"Admin button should be hidden on Mobile nav, found {m_admin}"
    mcols = mpage.eval_on_selector("main .grid", "el => getComputedStyle(el).gridTemplateColumns.split(' ').length")
    assert mcols == 1, f"Mobile Home should have 1 product per row, got {mcols}"
    smart_nav = mpage.locator("nav").get_by_role("button", name="Smart Search")
    assert smart_nav.is_visible(), "Mobile bottom nav must label Smart Search button"
    assert smart_nav.get_attribute("aria-pressed") == "false", "Smart Search must NOT be selected by default on Home"
    smart_nav.click()
    mpage.wait_for_timeout(150)
    assert smart_nav.get_attribute("aria-pressed") == "true", "Smart Search must highlight when clicked"

    # Mobile Admin Dashboard E2E Audit (420x860)
    mpage.goto("${BASE_URL}/admin", wait_until="networkidle")
    mpage.wait_for_timeout(300)
    mpage.get_by_placeholder("Enter username").fill("admin")
    mpage.get_by_placeholder("Enter password").fill("qa_password_123")
    mpage.get_by_role("button", name="Sign In", exact=True).click()
    mpage.wait_for_timeout(500)
    assert mpage.get_by_role("heading", name="Admin Dashboard").is_visible(), "Mobile Admin Dashboard heading must show"
    assert mpage.locator("nav[aria-label='Admin mobile navigation']").is_visible(), "Mobile Admin bottom dock must be visible"
    assert mpage.locator("nav[aria-label='Primary navigation']").count() == 0, "Shopper bottom dock must stay hidden on mobile /admin"
    has_overflow = mpage.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth")
    assert not has_overflow, "Mobile Admin Dashboard must have zero horizontal overflow"
    mpage.get_by_role("button", name="Chrome Sync", exact=True).click()
    mpage.wait_for_timeout(200)
    assert mpage.get_by_role("button", name="Open Real Chrome").is_visible(), "Mobile Admin must show Open Real Chrome button"
    assert mpage.get_by_role("button", name="Start Bulk Chrome Sync").is_visible(), "Mobile Admin must show Start Bulk Chrome Sync button"
    mpage.get_by_role("button", name="Add Product").click()
    mpage.wait_for_timeout(200)
    assert mpage.get_by_role("dialog").is_visible(), "Mobile Add Product must open inside modal dialog box"
    assert mpage.get_by_role("button", name="Use Chrome Sync", exact=False).is_visible(), "Mobile dialog must show Use Chrome Sync card"
    assert mpage.get_by_role("button", name="Add Manually", exact=False).is_visible(), "Mobile dialog must show Add Manually card"
    mpage.get_by_role("button", name="Use Chrome Sync", exact=False).click()
    mpage.wait_for_timeout(150)
    assert mpage.get_by_role("button", name="Fetch Product via Chrome Sync").is_visible(), "Mobile Chrome Sync step must show Fetch button"
    assert not mpage.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth"), "Mobile Chrome Sync dialog must have zero horizontal overflow"
    mpage.get_by_role("button", name="Back to add method selection").click()
    mpage.wait_for_timeout(150)
    mpage.get_by_role("button", name="Add Manually", exact=False).click()
    mpage.wait_for_timeout(150)
    assert not mpage.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth"), "Mobile Manual form dialog must have zero horizontal overflow"
    assert mpage.get_by_role("button", name="Open Browser", exact=True).get_attribute("aria-pressed") == "true", "Mobile Add Product form must default to Open Browser"
    assert mpage.get_by_role("button", name="Chrome Sync", exact=True).last.is_visible(), "Mobile Add Product form must show Chrome Sync button"
    mpage.get_by_role("button", name="Cancel").click()
    mpage.wait_for_timeout(150)
    mpage.locator("nav[aria-label='Admin mobile navigation']").get_by_role("button", name="AI Posting").click()
    mpage.wait_for_timeout(200)
    mpage.get_by_role("button", name="Sahabah Stories").click()
    mpage.wait_for_timeout(250)
    mpage.get_by_role("button", name="Select storyteller voice").click()
    mpage.wait_for_timeout(150)
    assert mpage.get_by_role("listbox", name="Storyteller voice options").is_visible(), "Mobile Smart Search persona dropdown must open cleanly"
    assert not mpage.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth"), "Mobile Sahabah voice dropdown must have zero horizontal overflow"
    mpage.get_by_role("button", name="Select storyteller voice").click()
    mpage.wait_for_timeout(100)
    mpage.get_by_role("button", name="Select product promo").click()
    mpage.wait_for_timeout(150)
    assert mpage.get_by_role("listbox", name="Product promo options").is_visible(), "Mobile Smart Search product dropdown must open cleanly"
    assert not mpage.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth"), "Mobile Sahabah Smart Search dropdown must have zero horizontal overflow"
    mpage.get_by_role("button", name="Select storyteller voice").click()
    mpage.wait_for_timeout(150)
    assert mpage.get_by_role("listbox", name="Storyteller voice options").is_visible(), "Mobile Smart Search persona dropdown must open cleanly"
    assert not mpage.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth"), "Mobile Sahabah voice dropdown must have zero horizontal overflow"
    mpage.get_by_role("button", name="Select storyteller voice").click()
    mpage.wait_for_timeout(100)
    mpage.get_by_role("button", name="Select product promo").click()
    mpage.wait_for_timeout(100)
    mpage.get_by_role("button", name="Select product promo").click()
    mpage.wait_for_timeout(100)
    mpage.locator("nav[aria-label='Admin mobile navigation']").get_by_role("button", name="Activity Log").click()
    mpage.get_by_role("heading", name="Activity Log").wait_for(timeout=5000)
    mpage.wait_for_timeout(250)
    assert not mpage.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth"), "Mobile Activity Log must have zero horizontal overflow"
    mpage.get_by_role("button", name="Log Out").click()
    mpage.wait_for_timeout(150)
    mpage.get_by_role("button", name="Yes, Log Out").click()
    mpage.wait_for_timeout(250)
    mpage.get_by_role("button", name="Done").click()

    # Gemini Web "Neon" Composer Submit Regression Test (Turn 2 with decoy Send feedback, delayed aria-disabled="false", and Submit arrow_upward)
    gpage = ctx.new_page()
    gpage.on("pageerror", lambda e: errors.append("gemini pageerror: " + str(e)))
    gpage.set_content("""<!doctype html><html><body style="margin:0;padding:24px;height:820px;display:flex;flex-direction:column;justify-content:space-between;">
      <div id="chat-history">
        <user-query><div class="query-text">ROLE: Agent 1 — Islamic History Research Scholar.</div></user-query>
        <model-response>
          <div class="markdown">1. Sahabiyah Profile: Umm Haram bint Milhan r.a. authentic story notes with references.</div>
          <div><button id="decoy-feedback" aria-label="Send feedback">Send feedback</button></div>
        </model-response>
      </div>
      <input-area-v2 id="composer" style="display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid #ccc;border-radius:16px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;">
          <rich-textarea style="flex:1;"><div class="ql-editor ql-blank" contenteditable="true" role="textbox" style="min-height:48px;"></div></rich-textarea>
          <button id="btn-expand" aria-label="Expand"><span class="google-symbols">open_in_full</span></button>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <button id="btn-plus" aria-label="Upload file">+</button>
          <div style="display:flex;gap:8px;align-items:center;">
            <button id="btn-model" aria-haspopup="menu">Neon</button>
            <button id="btn-mic" aria-label="Microphone"><span class="google-symbols">mic</span></button>
            <button id="btn-submit" aria-label="Submit" aria-disabled="true"><span class="google-symbols">arrow_upward</span></button>
          </div>
        </div>
      </input-area-v2>
      <script>
        window.__clicks = { feedback: 0, expand: 0, plus: 0, model: 0, mic: 0, submit: 0 };
        document.getElementById('decoy-feedback').addEventListener('click', () => window.__clicks.feedback++);
        document.getElementById('btn-expand').addEventListener('click', () => window.__clicks.expand++);
        document.getElementById('btn-plus').addEventListener('click', () => window.__clicks.plus++);
        document.getElementById('btn-model').addEventListener('click', () => window.__clicks.model++);
        document.getElementById('btn-mic').addEventListener('click', () => window.__clicks.mic++);
        const editor = document.querySelector('.ql-editor');
        const submitBtn = document.getElementById('btn-submit');
        editor.addEventListener('input', () => {
          // Simulate delayed Angular/Quill enablement (>450ms)
          setTimeout(() => {
            if ((editor.innerText || '').trim().length > 0) {
              submitBtn.setAttribute('aria-disabled', 'false');
            }
          }, 800);
        });
        submitBtn.addEventListener('click', () => {
          if (submitBtn.getAttribute('aria-disabled') === 'true') return;
          window.__clicks.submit++;
          const uq = document.createElement('user-query');
          uq.textContent = editor.innerText;
          document.getElementById('chat-history').appendChild(uq);
          editor.innerHTML = '';
          editor.classList.add('ql-blank');
          submitBtn.setAttribute('aria-disabled', 'true');
          const stop = document.createElement('button');
          stop.id = 'btn-stop';
          stop.setAttribute('aria-label', 'Stop response');
          stop.textContent = 'Stop';
          submitBtn.parentElement.appendChild(stop);
          setTimeout(() => {
            stop.remove();
            const mr = document.createElement('model-response');
            mr.innerHTML = '<div class="markdown">{"sahabahName":"Umm Haram bint Milhan r.a.","posts":[{"content":"Thread 1"}]}</div>';
            document.getElementById('chat-history').appendChild(mr);
          }, 400);
        });
      </script>
    </body></html>""")
    with open(${JSON.stringify(path.join(ROOT, 'chrome-extension', 'gemini_runner.js'))}, "r", encoding="utf-8") as gf:
        gpage.add_script_tag(content=gf.read())
    g_res = gpage.evaluate("""async () => {
      const out = await window.sendPromptToGeminiTab("ROLE: Agent 2 — Malaysian Threads Storyteller");
      return { out, clicks: window.__clicks };
    }""")
    assert g_res["out"]["ok"] is True, f"Gemini Neon submit regression failed: {g_res}"
    assert "Umm Haram bint Milhan" in g_res["out"]["text"], f"Expected Turn 2 response, got: {g_res['out']}"
    assert g_res["clicks"]["submit"] == 1, f"Submit button must be clicked once, got {g_res['clicks']}"
    assert g_res["clicks"]["feedback"] == 0 and g_res["clicks"]["model"] == 0 and g_res["clicks"]["mic"] == 0 and g_res["clicks"]["plus"] == 0 and g_res["clicks"]["expand"] == 0, f"Non-submit buttons must not be clicked: {g_res['clicks']}"
    gpage.close()

    b.close()
assert len(errors) == 0, f"Console/Page errors: {errors}"
print("PLAYWRIGHT_QA_OK")
`;
    const py = spawnSync('python', ['-'], { input: pyScript, encoding: 'utf8' });
    assert(
      py.status === 0 && (py.stdout || '').includes('PLAYWRIGHT_QA_OK'),
      'Headless Playwright E2E UI & layout checks pass',
      py.error?.message || py.stderr || py.stdout
    );

    // 4. Persistent admin session check (no inactivity auto-logout)
    await waitForServer(BASE_URL);
    const freshLogin = await fetch(`${BASE_URL}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ username: 'admin', password: 'qa_password_123' }),
    }).then((r) => r.json());
    const verifyRes = await fetch(`${BASE_URL}/api/admin/verify`, {
      headers: { Authorization: `Bearer ${freshLogin.token}`, Connection: 'close' },
    });
    const verifyJson = await verifyRes.json();
    assert(
      verifyRes.ok && verifyJson.ok === true,
      'Admin session remains valid without inactivity timeout'
    );
  } finally {
    srv.kill();
    await new Promise((r) => setTimeout(r, 400));
    cleanupQaDb();
  }

  console.log(`\n=== QA Summary: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  cleanupQaDb();
  process.exit(1);
});
