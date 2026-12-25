const DEFAULT_SERVER = 'http://localhost:3001';

const el = (id) => document.getElementById(id);

const authSignedIn = el('auth-signed-in');
const authLabel = el('auth-label');
const loginForm = el('login-form');
const serverUrlInput = el('server-url');
const loginUserInput = el('login-user');
const loginPassInput = el('login-pass');
const banner = el('banner');
const emptyCard = el('empty-card');
const productForm = el('product-form');

const heroThumb = el('hero-thumb');
const platformBadge = el('platform-badge');
const imgCountBadge = el('img-count-badge');
const catHintEl = el('cat-hint');
const thumbsStrip = el('thumbs-strip');

const targetSearchInput = el('target-search');
const targetSelect = el('prod-target');
const suggestAttachBtn = el('btn-suggest-attach');
const targetAttachedInfo = el('target-attached-info');
const categoryField = el('category-field');

const titleInput = el('prod-title');
const priceInput = el('prod-price');
const ratingInput = el('prod-rating');
const soldInput = el('prod-sold');
const urlInput = el('prod-url');
const categorySelect = el('prod-category');
const saveBtn = el('btn-save');

let state = {
  serverUrl: DEFAULT_SERVER,
  token: '',
  username: '',
  extracted: null,
  products: [],
  suggestedTargetId: null,
};

function cleanServerUrl(raw) {
  return String(raw || DEFAULT_SERVER).trim().replace(/\/+$/, '');
}

function showBanner(type, text) {
  banner.className = `banner ${type}`;
  banner.textContent = text;
  banner.classList.remove('hidden');
}

function hideBanner() {
  banner.classList.add('hidden');
}

async function saveAuthStorage() {
  await chrome.storage.local.set({
    serverUrl: state.serverUrl,
    token: state.token,
    username: state.username,
  });
}

function getAttachedStoresSummary(prod) {
  if (!prod) return [];
  const stores = [];
  if (prod.shopee_url) stores.push(`Shopee${prod.shopee_price ? ` RM${Number(prod.shopee_price).toFixed(2)}` : ''}`);
  if (prod.lazada_url) stores.push(`Lazada${prod.lazada_price ? ` RM${Number(prod.lazada_price).toFixed(2)}` : ''}`);
  if (prod.tiktok_url) stores.push(`TikTok${prod.tiktok_price ? ` RM${Number(prod.tiktok_price).toFixed(2)}` : ''}`);
  if (prod.pinduoduo_url) stores.push(`PDD${prod.pinduoduo_price ? ` RM${Number(prod.pinduoduo_price).toFixed(2)}` : ''}`);
  return stores;
}

function computeTitleSimilarity(a, b) {
  const stop = new Set(['the', 'and', 'for', 'with', 'ori', 'original', 'official', 'malaysia', 'ready', 'stock']);
  const tokens = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !stop.has(w));
  const ta = new Set(tokens(a));
  const tb = new Set(tokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let common = 0;
  for (const w of ta) {
    if (tb.has(w)) common++;
  }
  return common / Math.min(ta.size, tb.size);
}

function renderTargetOptions() {
  const prevVal = targetSelect.value || 'new';
  const filterQ = String(targetSearchInput.value || '').trim().toLowerCase();
  const currentTitle = titleInput.value || state.extracted?.title || '';
  const currentPlatform = state.extracted?.platform || 'shopee';

  const ranked = state.products
    .map((p) => ({
      p,
      sim: currentTitle ? computeTitleSimilarity(currentTitle, p.title) : 0,
      hasCurrentPlatform: Boolean(p[`${currentPlatform}_url`]),
    }))
    .filter(({ p }) => {
      if (!filterQ) return true;
      return (
        String(p.code || '').toLowerCase().includes(filterQ) ||
        String(p.title || '').toLowerCase().includes(filterQ)
      );
    })
    .sort((a, b) => b.sim - a.sim || Number(b.p.id) - Number(a.p.id));

  targetSelect.innerHTML = '<option value="new">+ Create New Product</option>';
  for (const { p } of ranked.slice(0, 60)) {
    const stores = getAttachedStoresSummary(p);
    const opt = document.createElement('option');
    opt.value = String(p.id);
    const shortTitle = String(p.title || '').slice(0, 38);
    opt.textContent = `Attach to ${p.code} • ${shortTitle} (${stores.join(', ') || 'No link'})`;
    targetSelect.appendChild(opt);
  }

  if ([...targetSelect.options].some((o) => o.value === prevVal)) {
    targetSelect.value = prevVal;
  } else {
    targetSelect.value = 'new';
  }

  const bestMatch = ranked.find((r) => r.sim >= 0.45 && !r.hasCurrentPlatform) || ranked.find((r) => r.sim >= 0.55);
  if (bestMatch) {
    state.suggestedTargetId = String(bestMatch.p.id);
    suggestAttachBtn.textContent = `Match ${bestMatch.p.code}: Attach ${currentPlatform.toUpperCase()}`;
    suggestAttachBtn.classList.remove('hidden');
  } else {
    state.suggestedTargetId = null;
    suggestAttachBtn.classList.add('hidden');
  }

  updateTargetSelectionUi();
}

function updateTargetSelectionUi() {
  const val = targetSelect.value;
  const currentPlatform = (state.extracted?.platform || 'shopee').toUpperCase();
  if (val && val !== 'new') {
    const prod = state.products.find((p) => String(p.id) === String(val));
    categoryField.classList.add('hidden');
    if (prod) {
      const stores = getAttachedStoresSummary(prod);
      const alreadyHas = Boolean(prod[`${(state.extracted?.platform || 'shopee')}_url`]);
      targetAttachedInfo.textContent = `Attached: ${stores.join(' • ') || 'None'} — ${alreadyHas ? `will update ${currentPlatform}` : `will add ${currentPlatform} for comparison`}`;
      targetAttachedInfo.classList.remove('hidden');
      saveBtn.textContent = alreadyHas
        ? `Update ${currentPlatform} on ${prod.code}`
        : `Attach ${currentPlatform} to ${prod.code}`;
      return;
    }
  }
  categoryField.classList.remove('hidden');
  targetAttachedInfo.classList.add('hidden');
  saveBtn.textContent = 'Save Product to BuatApaHarini';
}

async function loadCatalogAndCategories() {
  try {
    const [infoRes, prodRes] = await Promise.all([
      fetch(`${state.serverUrl}/api/store-info`),
      fetch(`${state.serverUrl}/api/products`),
    ]);
    if (infoRes.ok) {
      const data = await infoRes.json();
      const cats = (data.categories || []).filter((c) => c.slug !== 'all');
      categorySelect.innerHTML = '<option value="auto">Auto-detect from product</option>';
      for (const c of cats) {
        const opt = document.createElement('option');
        opt.value = c.slug;
        opt.textContent = c.name;
        categorySelect.appendChild(opt);
      }
    }
    if (prodRes.ok) {
      const pData = await prodRes.json();
      state.products = Array.isArray(pData.products) ? pData.products : [];
      renderTargetOptions();
    }
  } catch {
    // Ignore if server offline
  }
}

async function verifySession() {
  if (!state.token) return false;
  try {
    const res = await fetch(`${state.serverUrl}/api/admin/verify`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (!res.ok) {
      state.token = '';
      state.username = '';
      await saveAuthStorage();
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function renderAuthUi(connected) {
  if (connected) {
    authSignedIn.classList.remove('hidden');
    loginForm.classList.add('hidden');
    authLabel.textContent = `Connected (${state.username || 'admin'})`;
  } else {
    authSignedIn.classList.add('hidden');
    loginForm.classList.remove('hidden');
  }
}

function renderExtracted(data) {
  state.extracted = data;
  emptyCard.classList.add('hidden');
  productForm.classList.remove('hidden');

  platformBadge.textContent = (data.platform || 'store').toUpperCase();
  const imgs = Array.isArray(data.images) ? data.images : [];
  imgCountBadge.textContent = `${imgs.length} HD image${imgs.length === 1 ? '' : 's'}`;
  heroThumb.src = imgs[0] || 'icons/icon128.png';
  catHintEl.textContent = data.categoryHint ? `Detected: ${data.categoryHint}` : 'Category: Auto-detect on save';

  thumbsStrip.innerHTML = '';
  for (const src of imgs.slice(0, 12)) {
    const img = document.createElement('img');
    img.src = src;
    thumbsStrip.appendChild(img);
  }

  titleInput.value = data.title || '';
  priceInput.value = data.price !== null && data.price !== undefined ? String(data.price) : '';
  ratingInput.value = data.rating !== null && data.rating !== undefined ? String(data.rating) : '4.8';
  soldInput.value = data.soldCount !== null && data.soldCount !== undefined ? String(data.soldCount) : '0';
  urlInput.value = data.finalUrl || '';
  targetSelect.value = 'new';
  renderTargetOptions();
}

async function scanActiveTab() {
  hideBanner();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
      emptyCard.classList.remove('hidden');
      productForm.classList.add('hidden');
      return;
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['extractor.js'],
    });
    const res = results?.[0]?.result;
    if (!res || !res.ok) {
      emptyCard.classList.remove('hidden');
      productForm.classList.add('hidden');
      return;
    }
    renderExtracted(res);
  } catch (err) {
    emptyCard.classList.remove('hidden');
    productForm.classList.add('hidden');
    showBanner('error', `Could not read active tab: ${err.message}`);
  }
}

targetSearchInput.addEventListener('input', renderTargetOptions);
targetSelect.addEventListener('change', updateTargetSelectionUi);
suggestAttachBtn.addEventListener('click', () => {
  if (!state.suggestedTargetId) return;
  targetSelect.value = state.suggestedTargetId;
  updateTargetSelectionUi();
});

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  hideBanner();
  const nextServer = cleanServerUrl(serverUrlInput.value);
  const username = loginUserInput.value.trim();
  const password = loginPassInput.value;

  const btn = el('btn-login');
  btn.disabled = true;
  btn.textContent = 'Signing in...';
  try {
    const res = await fetch(`${nextServer}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `Login failed (${res.status})`);

    state.serverUrl = nextServer;
    state.token = json.token;
    state.username = json.username || username;
    await saveAuthStorage();
    renderAuthUi(true);
    await loadCatalogAndCategories();
    showBanner('success', 'Signed in! Ready to save or attach store links.');
  } catch (err) {
    showBanner('error', err.message || 'Could not reach BuatApaHarini server.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign In to BuatApaHarini';
  }
});

el('btn-sign-out').addEventListener('click', async () => {
  state.token = '';
  state.username = '';
  await saveAuthStorage();
  renderAuthUi(false);
  showBanner('success', 'Signed out from extension.');
});

el('btn-open-admin').addEventListener('click', () => {
  chrome.tabs.create({ url: `${state.serverUrl}/admin` });
});

el('btn-rescan').addEventListener('click', () => {
  scanActiveTab();
});

productForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  hideBanner();
  if (!state.token) {
    showBanner('error', 'Please sign in to your BuatApaHarini server above first.');
    return;
  }

  const targetVal = targetSelect.value;
  const isAttach = targetVal && targetVal !== 'new';
  saveBtn.disabled = true;
  saveBtn.textContent = isAttach ? 'Attaching store link...' : 'Downloading HD images & saving...';
  try {
    const payload = {
      url: urlInput.value.trim(),
      finalUrl: state.extracted?.finalUrl || urlInput.value.trim(),
      platform: state.extracted?.platform || 'shopee',
      title: titleInput.value.trim(),
      price: priceInput.value !== '' ? Number(priceInput.value) : null,
      rating: ratingInput.value !== '' ? Number(ratingInput.value) : 4.8,
      soldCount: soldInput.value !== '' ? Number(soldInput.value) : 0,
      categoryHint: state.extracted?.categoryHint || '',
      categorySlug: categorySelect.value || 'auto',
      images: state.extracted?.images || [],
      ...(isAttach ? { targetProductId: Number(targetVal) } : {}),
    };

    const res = await fetch(`${state.serverUrl}/api/admin/chrome-extension/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${state.token}`,
      },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401) {
      state.token = '';
      await saveAuthStorage();
      renderAuthUi(false);
      throw new Error('Admin session expired. Please sign in again above.');
    }
    if (!res.ok) throw new Error(json.error || `Save failed (${res.status})`);

    const prod = json.product || {};
    await loadCatalogAndCategories();
    if (prod.id) {
      targetSelect.value = String(prod.id);
      updateTargetSelectionUi();
    }
    showBanner(
      'success',
      `${json.action === 'updated' ? 'Attached & Updated' : 'Saved'} ${prod.code || ''} (${getAttachedStoresSummary(prod).join(', ')})!`
    );
  } catch (err) {
    showBanner('error', err.message || 'Could not save product.');
  } finally {
    saveBtn.disabled = false;
    updateTargetSelectionUi();
  }
});

(async function init() {
  const stored = await chrome.storage.local.get(['serverUrl', 'token', 'username']);
  state.serverUrl = cleanServerUrl(stored.serverUrl || DEFAULT_SERVER);
  state.token = stored.token || '';
  state.username = stored.username || '';
  serverUrlInput.value = state.serverUrl;
  if (state.username) loginUserInput.value = state.username;

  const ok = await verifySession();
  renderAuthUi(ok);
  await loadCatalogAndCategories();
  await scanActiveTab();
})();
