#!/usr/bin/env python3
"""
Real Chrome CDP Product Extractor for BuatApaHarini.

Connects to an existing desktop Google Chrome instance started with
--remote-debugging-port=9222 (non-incognito persistent profile where the admin
is already signed in), opens product links sequentially with gentle scrolling
and polite delays, extracts price, sold count, rating, title, and gallery
images, and pauses cleanly if login or verification is required.
"""

import argparse
import hashlib
import json
import os
import random
import re
import sys
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

EXTRACT_JS = r"""
() => {
  const cleanText = (s) => (s || '').replace(/\s+/g, ' ').trim();

  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  // Detect verification / login screen so caller can pause safely for human action
  const hrefLower = (window.location.href || '').toLowerCase();
  const bodyText = cleanText(document.body?.innerText || '').slice(0, 3000);
  const bodyLower = bodyText.toLowerCase();
  const verificationPatterns = [
    'verify to continue',
    'slide to verify',
    'security verification',
    'log in to shopee',
    'login to continue',
    'traffic limit',
    'please complete the security check',
    'are you a human',
  ];
  const isLoginUrl = /\/buyer\/login|\/verify\/|captcha|challenge/.test(hrefLower);

  // 1. Parse JSON-LD if available
  let ldProduct = null;
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const parsed = JSON.parse(script.textContent || '{}');
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item && (item['@type'] === 'Product' || String(item['@type'] || '').includes('Product'))) {
          ldProduct = item;
          break;
        }
      }
    } catch {}
    if (ldProduct) break;
  }

  // 2. Price Extraction (Shopee .nt0EaI / .pyzxvq + Lazada v2 separate sign/amount spans + resilient PDP heuristics)
  const parsePriceNumber = (text, allowBareNumber = false) => {
    if (!text) return null;
    // Ignore installment snippets like "12x RM305.50"
    const scrubbed = text.replace(/\d+\s*x\s*(?:RM|MYR|¥|￥)?\s*[\d,]+(?:\.\d{1,2})?/gi, ' ');
    const m = scrubbed.match(/(?:RM|MYR|¥|￥)\s*([\d,]+(?:\.\d{1,2})?)/i);
    if (m) {
      const num = Number(m[1].replace(/,/g, ''));
      return Number.isFinite(num) && num > 0 && num < 500000 ? Number(num.toFixed(2)) : null;
    }
    if (allowBareNumber) {
      const bare = scrubbed.match(/\b([\d,]+\.\d{1,2})\b/) || scrubbed.match(/\b([\d,]{1,6})\b/);
      if (bare) {
        const num = Number(bare[1].replace(/,/g, ''));
        return Number.isFinite(num) && num > 0 && num < 500000 ? Number(num.toFixed(2)) : null;
      }
    }
    return null;
  };

  const isSlashedPriceEl = (el) => {
    if (!el) return true;
    if (el.closest('del, s, strike')) return true;
    let cur = el;
    for (let depth = 0; cur && depth < 5; depth++) {
      const cls = String(cur.className || '').toLowerCase();
      if (
        cls.includes('deleted') ||
        cls.includes('originalprice') ||
        cls.includes('origin-price') ||
        cls.includes('original-price') ||
        cls.includes('pdp-price_type_deleted') ||
        cls.includes('slash') ||
        cls.includes('crossed') ||
        cls.includes('line-through')
      ) {
        return true;
      }
      const st = window.getComputedStyle(cur);
      if ((st.textDecorationLine || '').includes('line-through')) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  let price = null;
  const priceSelectors = [
    { sel: '.nt0EaI .pyzxvq', bare: false },
    { sel: '.pyzxvq.pw3J3G', bare: false },
    { sel: '.nt0EaI', bare: false },
    { sel: '[class*="product-briefing"] .pyzxvq', bare: false },
    { sel: '.pqTWkA', bare: false },
    { sel: '.pdp-v2-product-price-content-salePrice', bare: true },
    { sel: '.pdp-v2-product-price-content-salePrice-amount', bare: true },
    { sel: '.pdp-mod-product-price-v2 [class*="salePrice"]', bare: true },
    { sel: '.pdp-product-price .pdp-price_type_normal', bare: true },
    { sel: '.pdp-price_type_normal', bare: true },
    { sel: '.pdp-price_color_orange', bare: true },
    { sel: '.pdp-product-price .pdp-price:not(.pdp-price_type_deleted)', bare: true },
    { sel: '.pdp-price:not(.pdp-price_type_deleted)', bare: true },
  ];

  for (const { sel, bare } of priceSelectors) {
    for (const el of document.querySelectorAll(sel)) {
      if (!isVisible(el) || isSlashedPriceEl(el)) continue;
      const txt = cleanText(el.innerText || el.textContent);
      const val = parsePriceNumber(txt, bare);
      if (val !== null) {
        price = val;
        break;
      }
    }
    if (price !== null) break;
  }

  // Fallback: scan visible elements in upper PDP area ranked by fontSize & "After Voucher" context
  if (price === null) {
    const candidates = [];
    for (const el of document.querySelectorAll('div, span, p, strong')) {
      if (el.children.length > 3) continue;
      if (!isVisible(el) || isSlashedPriceEl(el)) continue;
      const txt = cleanText(el.innerText || '');
      if (!txt || txt.length > 48) continue;
      if (!/(?:RM|MYR|¥|￥)\s*\d/.test(txt)) continue;
      if (/\d+\s*x\s*(?:RM|MYR)/i.test(txt) || /installment/i.test(txt)) continue;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || rect.top > 950) continue;
      const val = parsePriceNumber(txt);
      if (val !== null) {
        const fs = parseFloat(style.fontSize) || 14;
        candidates.push({ val, fs, top: rect.top });
      }
    }
    candidates.sort((a, b) => b.fs - a.fs || a.top - b.top);
    if (candidates.length > 0) {
      price = candidates[0].val;
    }
  }

  if (price === null && ldProduct?.offers) {
    const offerList = Array.isArray(ldProduct.offers) ? ldProduct.offers : [ldProduct.offers];
    const offerPrices = offerList
      .map((o) => Number(o?.lowPrice ?? o?.price))
      .filter((n) => Number.isFinite(n) && n > 0 && n < 500000);
    if (offerPrices.length > 0) {
      price = Number(Math.min(...offerPrices).toFixed(2));
    }
  }

  // Fallback for Lazada embedded tracking/module JSON when DOM price is delayed
  if (price === null && hrefLower.includes('lazada.')) {
    try {
      const trackRaw = window.pdpTrackingData;
      if (typeof trackRaw === 'string' && trackRaw.includes('pdt_price')) {
        const parsedTrack = JSON.parse(trackRaw);
        const pdtPrice = parsePriceNumber(String(parsedTrack?.pdt_price || ''), true);
        if (pdtPrice !== null) price = pdtPrice;
      }
    } catch {}
    if (price === null) {
      for (const s of document.querySelectorAll('script:not([src])')) {
        const st = s.textContent || '';
        if (!st.includes('salePrice') && !st.includes('pdt_price')) continue;
        const m =
          st.match(/"salePrice"\s*:\s*\{\s*"value"\s*:\s*([\d.]+)/) ||
          st.match(/"pdt_price"\s*:\s*"?(?:RM|MYR)?\s*([\d,.]+)"?/i);
        if (m) {
          const val = Number(String(m[1]).replace(/,/g, ''));
          if (Number.isFinite(val) && val > 0 && val < 500000) {
            price = Number(val.toFixed(2));
            break;
          }
        }
      }
    }
  }

  // 3. Sold Count Extraction (Shopee .Ocv3B8 / .PfWbfd first, then visible "10k+ Sold" regex)
  const parseCompactCount = (raw) => {
    if (!raw) return null;
    const m = String(raw).replace(/,/g, '').match(/([\d.]+)\s*([kKmM])?/);
    if (!m) return null;
    let num = Number(m[1]);
    if (!Number.isFinite(num)) return null;
    const unit = (m[2] || '').toLowerCase();
    if (unit === 'k') num *= 1000;
    else if (unit === 'm') num *= 1000000;
    return Math.max(0, Math.round(num));
  };

  let soldCount = null;
  let soldRaw = '';
  for (const sel of ['.Ocv3B8 .PfWbfd', '.Ocv3B8']) {
    for (const el of document.querySelectorAll(sel)) {
      const txt = cleanText(el.innerText || el.textContent);
      const m = txt.match(/([\d.,]+\s*[kKmM]?\+?)/);
      if (m) {
        const parsed = parseCompactCount(m[1]);
        if (parsed !== null) {
          soldCount = parsed;
          soldRaw = txt;
          break;
        }
      }
    }
    if (soldCount !== null) break;
  }

  if (soldCount === null) {
    for (const el of document.querySelectorAll('div, span')) {
      const txt = cleanText(el.innerText || '');
      if (!txt || txt.length > 32) continue;
      const m = txt.match(/^([\d.,]+\s*[kKmM]?\+?)\s*(?:sold|terjual)$/i);
      if (m) {
        const rect = el.getBoundingClientRect();
        if (rect.top >= 0 && rect.top < 900) {
          soldCount = parseCompactCount(m[1]);
          soldRaw = txt;
          break;
        }
      }
    }
  }

  // Fallback for Lazada v2 (.container-star-v2-count e.g. "(1396)") when explicit sold text is absent
  if (soldCount === null) {
    for (const el of document.querySelectorAll('.container-star-v2-count, .pdp-review-summary__link')) {
      const txt = cleanText(el.innerText || el.textContent);
      const m = txt.match(/([\d.,]+\s*[kKmM]?\+?)/);
      if (m) {
        const parsed = parseCompactCount(m[1]);
        if (parsed !== null) {
          soldCount = parsed;
          soldRaw = txt;
          break;
        }
      }
    }
  }

  // 4. Rating Extraction (Shopee .product-rating-overview__rating-score + Lazada v2 + PDP fallback)
  let rating = null;
  const ratingSelectors = [
    '.product-rating-overview__rating-score',
    '.product-rating-overview__score-wrapper',
    '.shopee-product-rating__rating',
    '[class*="rating-score"]',
    '.container-star-v2-score',
    '.summary .score-average',
  ];
  for (const sel of ratingSelectors) {
    for (const el of document.querySelectorAll(sel)) {
      const txt = cleanText(el.innerText || el.textContent);
      const m = txt.match(/([1-5](?:\.\d+)?)/);
      if (m) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val >= 1 && val <= 5) {
          rating = Number(val.toFixed(1));
          break;
        }
      }
    }
    if (rating !== null) break;
  }
  if (rating === null && ldProduct?.aggregateRating?.ratingValue) {
    const r = Number(ldProduct.aggregateRating.ratingValue);
    if (Number.isFinite(r) && r >= 1 && r <= 5) rating = Number(r.toFixed(1));
  }
  if (rating === null) {
    for (const el of document.querySelectorAll('div, span, button')) {
      const txt = cleanText(el.innerText || '');
      if (/^[1-5]\.\d$/.test(txt)) {
        const grandTxt = cleanText(el.parentElement?.parentElement?.innerText || '');
        if (/ratings?|sold|reviews?|★|out of 5/i.test(grandTxt) || el.parentElement?.querySelector('svg')) {
          const rect = el.getBoundingClientRect();
          if (rect.top >= 0 && rect.top < 1200) {
            rating = Number(Number(txt).toFixed(1));
            break;
          }
        }
      }
    }
  }

  // 5. Title Extraction
  let title = '';
  const heading = document.querySelector(
    'h1.pdp-mod-product-badge-title-v2, h1, [class*="product-briefing"] span, [data-testid="pdp-product-title"]'
  );
  if (heading) {
    title = cleanText(heading.innerText || heading.textContent).replace(/^(?:Mall|Preferred\+?)\s+/i, '');
  }
  if (!title || title.length < 3) {
    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
    title = cleanText(ogTitle) || cleanText(document.title);
  }
  title = title
    .replace(/\s*\|\s*Shopee Malaysia.*$/i, '')
    .replace(/\s*\|\s*Lazada.*$/i, '')
    .replace(/\s*-\s*Shopee Malaysia.*$/i, '')
    .trim();

  // 5b. Category / Breadcrumb Hint Extraction (for auto-selecting product category)
  const categoryParts = [];
  const pushCatPart = (raw) => {
    const clean = cleanText(raw);
    if (!clean || clean.length < 2 || clean.length > 80) return;
    if (/^(?:home|all categories?|shopee|lazada|tiktok|pinduoduo)$/i.test(clean)) return;
    if (title && clean.toLowerCase() === title.toLowerCase()) return;
    if (!categoryParts.includes(clean)) categoryParts.push(clean);
  };
  if (ldProduct?.category) {
    const rawCat = Array.isArray(ldProduct.category)
      ? ldProduct.category.join(' > ')
      : String(ldProduct.category || '');
    for (const seg of rawCat.split(/[>/|]/)) pushCatPart(seg);
  }
  const breadcrumbSelectors = [
    '#J_breadcrumb li',
    '.breadcrumb_item',
    '.breadcrumb a',
    '[class*="breadcrumb"] a',
    'nav[aria-label*="breadcrumb" i] a',
  ];
  for (const sel of breadcrumbSelectors) {
    for (const el of document.querySelectorAll(sel)) {
      pushCatPart(el.innerText || el.textContent);
    }
  }
  const categoryHint = categoryParts.slice(0, 6).join(' > ');

  // 6. Gallery Images Extraction (Shopee section.C21rQm + Lazada v1 & v2 + full-res normalization)
  const normalizeImageUrl = (rawUrl) => {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    let u = rawUrl.trim();
    if (u.startsWith('//')) u = 'https:' + u;
    if (!/^https?:\/\//i.test(u)) return '';
    if (/^data:/i.test(u)) return '';
    const lower = u.toLowerCase();
    if (
      lower.includes('deo.shopeemobile.com') ||
      lower.includes('.svg') ||
      lower.includes('badge') ||
      lower.includes('icon') ||
      lower.includes('/tps/') ||
      lower.includes('spacer') ||
      lower.includes('placeholder')
    ) {
      return '';
    }
    if (lower.includes('susercontent.com/file/')) {
      // Convert Shopee resize/thumbnail URLs to full original high-res image URL
      u = u.replace(/@resize_w\d+_nl(?:\.webp)?$/i, '');
      u = u.replace(/_tn$/i, '');
    } else if (
      lower.includes('lazcdn.com/') ||
      lower.includes('slatic.net/') ||
      lower.includes('alicdn.com/')
    ) {
      // Strip Lazada / Alibaba thumbnail size suffixes (_80x80q80.jpg_.webp, _720x720q80.jpg_.webp, _120x120.png_.webp, etc.)
      u = u.replace(
        /(?:_\d+x\d+(?:q\d+)?\.(?:jpg|jpeg|png|webp)(?:_\.webp)?|_\d+x\d+q\d+\.webp)$/i,
        ''
      );
      // Also strip Alibaba _Q90.jpg / _.webp style suffixes when paired with dimensions
      u = u.replace(/\.(jpg|jpeg|png)_\.webp$/i, '.$1');
    }
    return u;
  };

  const getImgSrc = (el) =>
    el?.getAttribute('src') ||
    el?.getAttribute('data-src') ||
    el?.getAttribute('data-ks-lazyload') ||
    el?.getAttribute('data-lazy-src') ||
    el?.currentSrc ||
    '';

  const primaryImages = [];
  const secondaryImages = [];
  const seen = new Set();

  const pushImg = (rawUrl, isSecondary = false) => {
    const norm = normalizeImageUrl(rawUrl);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    if (isSecondary) secondaryImages.push(norm);
    else primaryImages.push(norm);
  };

  // Hero main image inside Shopee section.C21rQm (.e3bgiU / .VmNEQ6 img)
  for (const el of document.querySelectorAll('section.C21rQm .VmNEQ6 img, section.C21rQm img.e3bgiU')) {
    pushImg(getImgSrc(el), false);
  }

  // Gallery thumbnails inside Shopee section.C21rQm (.qIctnQ)
  for (const thumb of document.querySelectorAll('section.C21rQm .qIctnQ')) {
    const hasVideoOverlay = Boolean(thumb.querySelector('.emXGWZ, img[alt*="video"]'));
    const imgEl = thumb.querySelector('picture img, img.P39yUt, img');
    const src = getImgSrc(imgEl);
    if (src) {
      // Put video cover thumbnails after actual product photos so hero image is clean
      pushImg(src, hasVideoOverlay || /_cover(?:@|$)/i.test(src));
    }
  }

  // Lazada v1 & v2 PDP gallery (hero preview + all slick carousel thumbnails)
  for (const el of document.querySelectorAll(
    '.gallery-preview-panel-v2__image, #module_item_gallery_1 .gallery-preview-panel-v2 img, .gallery-preview-panel__image, #module_item_gallery_1 .gallery-preview-panel img'
  )) {
    pushImg(getImgSrc(el), false);
  }
  for (const el of document.querySelectorAll(
    '.item-gallery-v2__thumbnail-image, #module_item_gallery_1 .item-gallery-v2__thumbnail img, .item-gallery__thumbnail-image, .item-gallery__image-wrapper img, #module_item_gallery_1 .next-slick-slide img, #module_item_gallery_1 .item-gallery__thumbnail img'
  )) {
    const thumbWrap = el.closest('.next-slick-slide, .item-gallery__thumbnail, .item-gallery-v2__thumbnail');
    const isVideoThumb = Boolean(thumbWrap?.querySelector('[class*="video"], .lazada-ic-Video'));
    pushImg(getImgSrc(el), isVideoThumb);
  }

  // Lazada embedded JSON / JSON-LD gallery fallback to capture slides not yet mounted in DOM
  if (hrefLower.includes('lazada.')) {
    if (ldProduct?.image) {
      const ldImgs = Array.isArray(ldProduct.image) ? ldProduct.image : [ldProduct.image];
      for (const u of ldImgs) pushImg(String(u || ''), false);
    }
    for (const s of document.querySelectorAll('script:not([src])')) {
      const st = s.textContent || '';
      if (!st.includes('lazcdn.com/') && !st.includes('slatic.net/')) continue;
      if (!/gallery|galleries|media|module_item_gallery/i.test(st)) continue;
      const galleryMatches = st.matchAll(
        /(?:https?:)?\/\/(?:[a-z0-9-]+\.)*(?:lazcdn\.com|slatic\.net)\/(?:g\/p|g\/ff|p)\/[A-Za-z0-9_./-]+\.(?:jpg|jpeg|png|webp)(?:_[0-9x]+q?\d*\.(?:jpg|jpeg|png|webp)(?:_\.webp)?)?/gi
      );
      for (const m of galleryMatches) {
        pushImg(m[0], false);
        if (primaryImages.length >= 12) break;
      }
      if (primaryImages.length >= 12) break;
    }
  }

  // Fallback for generic Shopee or TikTok/Lazada/Pinduoduo pages
  if (primaryImages.length === 0 && secondaryImages.length === 0) {
    for (const el of document.querySelectorAll('img')) {
      const src = getImgSrc(el);
      if (!src) continue;
      if (src.includes('susercontent.com/file/')) {
        const isCover = /_cover(?:@|$)/i.test(src);
        pushImg(src, isCover);
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width >= 150 && rect.height >= 150 && rect.top < 950) {
        pushImg(src, false);
      }
    }
  }

  const images = [...primaryImages, ...secondaryImages].slice(0, 12);

  const blockedByGate =
    price === null &&
    (isLoginUrl || verificationPatterns.some((pat) => bodyLower.includes(pat)));

  return {
    finalUrl: window.location.href,
    title,
    categoryHint,
    price,
    soldCount,
    soldRaw,
    rating,
    images,
    blockedByGate,
    isGateUrl: isLoginUrl,
  };
}
"""


def detect_platform(url: str) -> str:
    lower = (url or "").lower()
    if "tiktok.com" in lower:
        return "tiktok"
    if "lazada." in lower:
        return "lazada"
    if "pinduoduo.com" in lower or "yangkeduo.com" in lower:
        return "pinduoduo"
    return "shopee"


def emit(payload: dict) -> None:
    # ensure_ascii=True keeps stdout 100% safe on any Windows console/pipe encoding
    print(json.dumps(payload, ensure_ascii=True), flush=True)


def download_images_via_context(context, image_urls, uploads_dir: Path, limit: int = 12):
    if not uploads_dir:
        return list(image_urls[:limit])
    uploads_dir.mkdir(parents=True, exist_ok=True)
    saved_paths = []
    deadline = time.time() + 18.0
    for raw_url in image_urls[:limit]:
        try:
            digest = hashlib.sha1(raw_url.encode("utf-8")).hexdigest()[:12]
            existing = list(uploads_dir.glob(f"chrome_{digest}.*"))
            if existing:
                saved_paths.append(f"/uploads/{existing[0].name}")
                continue
            if time.time() >= deadline:
                saved_paths.append(raw_url)
                continue
            resp = context.request.get(raw_url, timeout=5000)
            if resp.ok:
                ctype = (resp.headers.get("content-type") or "").lower()
                ext = ".webp" if "webp" in ctype else ".png" if "png" in ctype else ".jpg"
                filename = f"chrome_{digest}{ext}"
                target = uploads_dir / filename
                target.write_bytes(resp.body())
                saved_paths.append(f"/uploads/{filename}")
                continue
        except Exception:
            pass
        # Keep original URL if local download fails
        saved_paths.append(raw_url)
    return saved_paths


def safe_evaluate(page, script: str, retries: int = 6):
    last_err = None
    for _ in range(retries):
        try:
            return page.evaluate(script)
        except Exception as exc:
            msg = str(exc).lower()
            if (
                "execution context was destroyed" in msg
                or "cannot find context" in msg
                or "most likely because of a navigation" in msg
            ):
                last_err = exc
                try:
                    page.wait_for_load_state("domcontentloaded", timeout=8000)
                except Exception:
                    pass
                time.sleep(0.6)
                continue
            raise
    raise last_err


def extract_from_page(page, context, uploads_dir: Path | None):
    data = safe_evaluate(page, EXTRACT_JS)
    if data.get("blockedByGate"):
        return data
    raw_images = data.get("images") or []
    if uploads_dir and raw_images:
        data["localImages"] = download_images_via_context(context, raw_images, uploads_dir, limit=12)
    else:
        data["localImages"] = raw_images[:12]
    return data


def run_test_html(html_path: str):
    html_content = Path(html_path).read_text(encoding="utf-8")
    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(
                executable_path=r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                headless=True,
            )
        except Exception:
            browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.set_content(html_content, wait_until="domcontentloaded")
        result = extract_from_page(page, page.context, None)
        browser.close()
        print(json.dumps(result, ensure_ascii=True))


def format_gate_reason(headless: bool, final_url: str, single_item: bool = False) -> str:
    short_dest = (final_url or "")[:90]
    if headless:
        return (
            f"Headless Chrome ran invisibly in the background and storefront requested login/verification ({short_dest}). "
            "Uncheck 'Run in Headless Chrome', click 'Open Real Chrome' to sign in visibly, then try again."
        )
    next_action = "click Chrome Sync again" if single_item else "click Resume Remaining"
    return (
        f"Shopee/storefront showed a login or verification check in the Real Chrome window ({short_dest}). "
        f"Complete the check or sign in inside that Real Chrome tab, then {next_action}."
    )


def process_url_queue(
    page,
    context,
    urls,
    delay_seconds: float,
    uploads_dir: Path | None,
    headless: bool = False,
    wait_user_seconds: float = 180.0,
):
    for idx, url in enumerate(urls):
        emit(
            {
                "event": "progress",
                "index": idx,
                "total": len(urls),
                "url": url,
                "stage": "opening",
            }
        )
        try:
            if not headless:
                try:
                    page.bring_to_front()
                except Exception:
                    pass

            page.goto(url, wait_until="domcontentloaded", timeout=25000)

            # Wait across client-side shortlink / affiliate redirects (Shopee, Lazada, TikTok)
            hop_deadline = time.time() + 10.0
            while time.time() < hop_deadline:
                cur = (page.url or "").lower()
                if (
                    "s.shopee." not in cur
                    and "s.lazada." not in cur
                    and "vt.tiktok." not in cur
                    and "/opaanlp/" not in cur
                    and "universal-link" not in cur
                ):
                    break
                time.sleep(0.25)

            try:
                page.wait_for_load_state("domcontentloaded", timeout=8000)
            except Exception:
                pass
            time.sleep(0.3)

            # Wait naturally for SPA price or sold text to render (up to ~18s), surviving extra redirects
            start_wait = time.time()
            deadline = start_wait + 18.0
            snapshot = None
            while time.time() < deadline:
                snapshot = safe_evaluate(page, EXTRACT_JS)
                if snapshot.get("price") is not None and (
                    len(snapshot.get("images") or []) >= 4
                    or ((snapshot.get("images") or snapshot.get("soldCount") is not None) and (time.time() - start_wait) >= 2.2)
                ):
                    break
                # Fail fast if URL explicitly redirected to /verify/ or /buyer/login
                gate_grace = 1.2 if snapshot.get("isGateUrl") else 2.5
                if snapshot.get("blockedByGate") and (time.time() - start_wait) >= gate_grace:
                    break
                time.sleep(0.35)

            # In visible bulk Chrome mode, give the user up to wait_user_seconds directly in Chrome;
            # in single-item extract-one mode (wait_user_seconds == 0), fail fast and bring Chrome to focus.
            if snapshot and snapshot.get("blockedByGate") and not headless and wait_user_seconds > 0:
                try:
                    page.bring_to_front()
                except Exception:
                    pass
                emit(
                    {
                        "event": "waiting_user",
                        "index": idx,
                        "total": len(urls),
                        "url": url,
                        "reason": (
                            f"Verification or login open in Real Chrome ({(snapshot.get('finalUrl') or page.url)[:85]}). "
                            "Take your time to complete it inside that Chrome tab — sync will continue automatically (waiting up to 3 mins)."
                        ),
                    }
                )
                wait_user_deadline = time.time() + wait_user_seconds
                while time.time() < wait_user_deadline:
                    time.sleep(1.2)
                    try:
                        snapshot = safe_evaluate(page, EXTRACT_JS)
                    except Exception:
                        continue
                    cur_lower = (snapshot.get("finalUrl") or page.url or "").lower()
                    still_gated_url = bool(re.search(r"/buyer/login|/verify/|captcha|challenge", cur_lower))
                    if not snapshot.get("blockedByGate") and not still_gated_url:
                        # Give newly unlocked product page a moment to render price/gallery
                        time.sleep(1.5)
                        hyd_end = time.time() + 12.0
                        while time.time() < hyd_end:
                            snapshot = safe_evaluate(page, EXTRACT_JS)
                            if snapshot.get("price") is not None:
                                break
                            time.sleep(0.5)
                        break

            if snapshot and snapshot.get("blockedByGate"):
                if not headless:
                    try:
                        page.bring_to_front()
                    except Exception:
                        pass
                emit(
                    {
                        "event": "paused_verification",
                        "index": idx,
                        "total": len(urls),
                        "url": url,
                        "reason": format_gate_reason(
                            headless,
                            snapshot.get("finalUrl") or page.url,
                            single_item=(wait_user_seconds <= 0),
                        ),
                    }
                )
                sys.exit(2)

            # Only scroll & re-scan DOM when ratings or gallery images still need lazy-load hydration
            needs_scroll = (
                not snapshot
                or not snapshot.get("title")
                or snapshot.get("price") is None
                or snapshot.get("rating") is None
                or (uploads_dir is not None and len(snapshot.get("images") or []) < 4)
            )
            if needs_scroll:
                safe_evaluate(page, "() => window.scrollBy({ top: 240, behavior: 'smooth' })")
                time.sleep(0.35)
                safe_evaluate(page, "() => window.scrollBy({ top: 240, behavior: 'smooth' })")
                time.sleep(0.35)
                safe_evaluate(page, "() => window.scrollTo({ top: 0, behavior: 'smooth' })")
                time.sleep(0.25)
                extracted = extract_from_page(page, context, uploads_dir)
            else:
                extracted = dict(snapshot)
                raw_images = extracted.get("images") or []
                if uploads_dir and raw_images:
                    extracted["localImages"] = download_images_via_context(
                        context, raw_images, uploads_dir, limit=12
                    )
                else:
                    extracted["localImages"] = raw_images[:12]
            if extracted.get("blockedByGate"):
                if not headless:
                    try:
                        page.bring_to_front()
                    except Exception:
                        pass
                emit(
                    {
                        "event": "paused_verification",
                        "index": idx,
                        "total": len(urls),
                        "url": url,
                        "reason": format_gate_reason(
                            headless,
                            extracted.get("finalUrl") or page.url,
                            single_item=(wait_user_seconds <= 0),
                        ),
                    }
                )
                sys.exit(2)

            emit(
                {
                    "event": "result",
                    "index": idx,
                    "total": len(urls),
                    "url": url,
                    "platform": detect_platform(extracted.get("finalUrl") or url),
                    "ok": True,
                    "data": extracted,
                }
            )
        except Exception as exc:
            emit(
                {
                    "event": "result",
                    "index": idx,
                    "total": len(urls),
                    "url": url,
                    "platform": detect_platform(url),
                    "ok": False,
                    "error": str(exc),
                }
            )

        # Polite human-paced pause before opening the next link
        if idx < len(urls) - 1 and delay_seconds > 0:
            jitter = delay_seconds * random.uniform(0.85, 1.25)
            time.sleep(jitter)

    emit({"event": "done", "processed": len(urls)})


def run_cdp_batch(cdp_url: str, input_json_path: str):
    cfg = json.loads(Path(input_json_path).read_text(encoding="utf-8"))
    urls = [str(u).strip() for u in (cfg.get("urls") or []) if str(u).strip()]
    delay_seconds = float(cfg.get("delaySeconds", 5.0))
    uploads_dir = Path(cfg["uploadsDir"]) if cfg.get("uploadsDir") else None
    headless = bool(cfg.get("headless", False))
    close_on_complete = bool(cfg.get("closeOnComplete", True))
    wait_user_seconds = float(cfg.get("waitUserSeconds", 180.0))
    skip_images = bool(cfg.get("skipImages", False))
    if skip_images:
        uploads_dir = None
    profile_dir = cfg.get("profileDir")

    if not urls:
        emit({"event": "done", "processed": 0})
        return

    with sync_playwright() as p:
        if headless:
            if not profile_dir:
                emit({"event": "error", "error": "Missing Chrome profileDir for headless mode."})
                sys.exit(1)
            Path(profile_dir).mkdir(parents=True, exist_ok=True)
            chrome_exe = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
            launch_kwargs = {
                "headless": True,
                "viewport": {"width": 1440, "height": 900},
                "args": ["--no-first-run"],
            }
            if Path(chrome_exe).exists():
                launch_kwargs["executable_path"] = chrome_exe
            try:
                context = p.chromium.launch_persistent_context(profile_dir, **launch_kwargs)
            except Exception as exc:
                emit(
                    {
                        "event": "error",
                        "error": f"Could not start Headless Chrome with saved profile (make sure visible Real Chrome window is closed first): {exc}",
                    }
                )
                sys.exit(1)
            try:
                page = context.pages[0] if context.pages else context.new_page()
                process_url_queue(
                    page,
                    context,
                    urls,
                    delay_seconds,
                    uploads_dir,
                    headless=True,
                    wait_user_seconds=wait_user_seconds,
                )
            finally:
                context.close()
            return

        try:
            browser = p.chromium.connect_over_cdp(cdp_url)
        except Exception as exc:
            emit(
                {
                    "event": "error",
                    "error": f"Could not connect to real Chrome at {cdp_url}. Click 'Open Real Chrome' first ({exc}).",
                }
            )
            sys.exit(1)

        if not browser.contexts:
            emit({"event": "error", "error": "No open browser context found in Chrome."})
            sys.exit(1)

        # Always open a fresh New Tab inside the currently open Chrome window (or reuse an empty about:blank / newtab tab)
        # so existing tabs stay untouched and we extract cleanly from the newly opened tab.
        context = browser.contexts[0]
        blank_tabs = [
            pg
            for pg in context.pages
            if (pg.url or "").lower() in ("about:blank", "chrome://newtab/", "chrome://new-tab-page/")
        ]
        page = blank_tabs[0] if blank_tabs else context.new_page()
        try:
            cdp_win = context.new_cdp_session(page)
            win_info = cdp_win.send("Browser.getWindowForTarget")
            win_id = win_info.get("windowId")
            if win_id and win_info.get("bounds", {}).get("windowState") == "minimized":
                cdp_win.send("Browser.setWindowBounds", {"windowId": win_id, "bounds": {"windowState": "normal"}})
        except Exception:
            pass
        try:
            page.bring_to_front()
        except Exception:
            pass
        process_url_queue(
            page,
            context,
            urls,
            delay_seconds,
            uploads_dir,
            headless=False,
            wait_user_seconds=wait_user_seconds,
        )

        if close_on_complete:
            has_local_admin_tab = any(
                "localhost" in (pg.url or "").lower() or "127.0.0.1" in (pg.url or "").lower()
                for pg in context.pages
            )
            try:
                if has_local_admin_tab:
                    page.close()
                else:
                    cdp = browser.new_browser_cdp_session()
                    cdp.send("Browser.close")
            except Exception:
                pass


def main():
    parser = argparse.ArgumentParser(description="Real Chrome CDP product sync worker")
    parser.add_argument("--cdp-url", default="http://127.0.0.1:9222")
    parser.add_argument("--input-json", help="Path to JSON batch specification")
    parser.add_argument("--test-html", help="Run DOM extractor test against local HTML file")
    args = parser.parse_args()

    if args.test_html:
        run_test_html(args.test_html)
    elif args.input_json:
        run_cdp_batch(args.cdp_url, args.input_json)
    else:
        parser.error("Provide either --input-json or --test-html")


if __name__ == "__main__":
    main()
