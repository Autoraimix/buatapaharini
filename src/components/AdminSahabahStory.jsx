import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Bot,
  Check,
  Clock,
  Film,
  Globe,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Send,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { getStoredToken, recordClientActivityLog } from '../api';
import { ConfirmDialog, ResultDialog } from './ActionModals';
import { PersonaVoiceDropdown } from './PersonaVoiceDropdown';
import { ProductPromoDropdown } from './ProductPromoDropdown';

async function apiFetch(url, opts = {}) {
  const token = getStoredToken();
  const res = await fetch(url, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = res.status === 204 ? null : await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.message || data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function isPromoSellingPost(post) {
  const text = typeof post === 'string' ? post : String(post?.content || '');
  const low = text.toLowerCase();
  return (
    /https?:\/\/\S+/i.test(text) ||
    /\b(shopee|lazada|tiktok\s*shop|tiktok|pinduoduo|yangkeduo)\b\s*[:\-]/i.test(low) ||
    /\b(s\.shopee|shopee\.com|s\.lazada|lazada\.com|vt\.tiktok|shop\.tiktok|mobile\.yangkeduo|pinduoduo\.com)\b/i.test(low) ||
    /pause iklan|try beli dekat sini|boleh lah try beli|beli dekat sini|link produk|shopping link|affiliate/i.test(low)
  );
}

export function AdminSahabahStory({
  personas = [],
  initialDraft = null,
  onClearInitialDraft,
  onDraftsChanged,
  onVideoProjectCreated,
  onStatusBanner,
  onApiError,
}) {
  const [context, setContext] = useState({ defaultAccount: null, products: [], history: [] });
  const [extReady, setExtReady] = useState(false);
  const [extVersion, setExtVersion] = useState('');

  const [personaName, setPersonaName] = useState('Aku (Default Storyteller)');
  const [productId, setProductId] = useState('');
  const [pendingProductConfirm, setPendingProductConfirm] = useState(null);
  const [confirmedRePromoIds, setConfirmedRePromoIds] = useState({});
  const [backendOutdated, setBackendOutdated] = useState(false);
  const [promoPlacement, setPromoPlacement] = useState('random');
  const [targetThreads, setTargetThreads] = useState(14);
  const [allowOpenRouterFallback, setAllowOpenRouterFallback] = useState(true);
  const [includeStoryImages, setIncludeStoryImages] = useState(false);

  const [generating, setGenerating] = useState(false);
  const [genProgress, setGenProgress] = useState('');
  const [activeDraft, setActiveDraft] = useState(initialDraft);
  const [storyMeta, setStoryMeta] = useState(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [creatingVideo, setCreatingVideo] = useState(false);
  const [confirmSaveOpen, setConfirmSaveOpen] = useState(false);

  const [generatingImages, setGeneratingImages] = useState(false);
  const [imageGenProgress, setImageGenProgress] = useState('');
  const [imageBatchLimit, setImageBatchLimit] = useState('all');
  const [geminiImageUrlTarget, setGeminiImageUrlTarget] = useState('https://gemini.google.com/app');
  const [expandedPromptIdx, setExpandedPromptIdx] = useState(null);
  const [lightboxImageUrl, setLightboxImageUrl] = useState('');
  const [referenceCharDataUrl, setReferenceCharDataUrl] = useState(() => {
    try {
      return localStorage.getItem('bah_sahabah_ref_char_v1') || '';
    } catch {
      return '';
    }
  });

  const [dripJob, setDripJob] = useState(null);
  const [confirmDripOpen, setConfirmDripOpen] = useState(false);
  const [confirmStopDripOpen, setConfirmStopDripOpen] = useState(false);
  const [stoppingDrip, setStoppingDrip] = useState(false);
  const [startingDrip, setStartingDrip] = useState(false);
  const [resultModal, setResultModal] = useState(null);

  const loadContext = useCallback(async () => {
    try {
      const data = await apiFetch('/api/threads/sahabah/context');
      setBackendOutdated(false);
      setContext({
        defaultAccount: data.defaultAccount || null,
        products: Array.isArray(data.products) ? data.products : [],
        history: Array.isArray(data.history) ? data.history : [],
      });
    } catch (err) {
      if (err?.status === 401) {
        onApiError?.(err);
      } else if (err?.status === 404) {
        setBackendOutdated(true);
      }
    }
  }, [onApiError]);

  const pollDripStatus = useCallback(async () => {
    try {
      const st = await apiFetch('/api/threads/sahabah/drip-status');
      setDripJob(st);
      if (!st.running && ['completed', 'failed', 'stopped'].includes(st.status)) {
        onDraftsChanged?.();
        loadContext();
      }
      return st;
    } catch {
      return null;
    }
  }, [loadContext, onDraftsChanged]);

  useEffect(() => {
    loadContext();
    pollDripStatus();
  }, [loadContext, pollDripStatus]);

  useEffect(() => {
    if (initialDraft) {
      const hasImgs = (initialDraft.posts || []).some(
        (p) => typeof p === 'object' && Boolean(p?.imageUrl)
      );
      setActiveDraft(initialDraft);
      setIncludeStoryImages(hasImgs);
      setStoryMeta((prev) => prev || { storyTitle: initialDraft.topic });
      onClearInitialDraft?.();
    }
  }, [initialDraft, onClearInitialDraft]);

  // Detect Chrome Extension Bridge via window.postMessage
  useEffect(() => {
    const reqId = `ping_${Date.now()}`;
    const onMessage = (event) => {
      if (event.source !== window || !event.data || typeof event.data !== 'object') return;
      if (event.data.type === 'BAH_EXTENSION_PONG') {
        setExtReady(true);
        setExtVersion(event.data.version || '1.1.0');
      }
    };
    window.addEventListener('message', onMessage);
    window.postMessage({ type: 'BAH_EXTENSION_PING', requestId: reqId }, '*');
    const timer = setTimeout(
      () => window.postMessage({ type: 'BAH_EXTENSION_PING', requestId: `${reqId}_retry` }, '*'),
      600
    );
    return () => {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
    };
  }, []);

  // Poll live background drip progress while active
  useEffect(() => {
    if (!dripJob?.running) return undefined;
    const id = setInterval(() => {
      pollDripStatus();
    }, 2000);
    return () => clearInterval(id);
  }, [dripJob?.running, pollDripStatus]);

  const defaultAccountDisplay = context.defaultAccount?.hasToken
    ? context.defaultAccount.isEnvToken
      ? 'Connected (.env THREADS_API_KEY)'
      : `@${context.defaultAccount.username}`
    : context.defaultAccount?.username
      ? `@${context.defaultAccount.username} (Missing Token)`
      : 'No account configured';

  const selectedProductObj =
    productId && productId !== 'none'
      ? context.products.find((p) => String(p.id) === String(productId))
      : null;

  function handleSelectProduct(nextValue) {
    if (!nextValue || nextValue === 'none') {
      setConfirmedRePromoIds({});
      setProductId(nextValue);
      return;
    }
    const prod = context.products.find((p) => String(p.id) === String(nextValue));
    if (prod?.hasBeenPromoted) {
      setPendingProductConfirm(prod);
      return;
    }
    setConfirmedRePromoIds({});
    setProductId(nextValue);
  }

  function runGeminiWebExtension(promptsPayload) {
    return new Promise((resolve) => {
      const requestId = `gemini_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const onMsg = (event) => {
        if (event.source !== window || !event.data || typeof event.data !== 'object') return;
        if (event.data.requestId !== requestId) return;
        if (event.data.type === 'BAH_GEMINI_STORY_PROGRESS') {
          setGenProgress(event.data.message || 'Running Gemini Web...');
        } else if (event.data.type === 'BAH_GEMINI_STORY_RESULT') {
          window.removeEventListener('message', onMsg);
          resolve(event.data);
        }
      };
      window.addEventListener('message', onMsg);
      window.postMessage(
        { type: 'BAH_GEMINI_STORY_START', requestId, payload: promptsPayload },
        '*'
      );
      setTimeout(() => {
        window.removeEventListener('message', onMsg);
        resolve({ ok: false, error: 'Chrome Extension Gemini Web timed out.' });
      }, 360000);
    });
  }

  function runGeminiImagesExtension(imagesPayload) {
    return new Promise((resolve) => {
      const requestId = `gemini_img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const itemCount = Array.isArray(imagesPayload?.items) ? imagesPayload.items.length : 1;
      const inactivityMs = 210000;
      const hardCapMs = Math.max(600000, Math.min(2400000, itemCount * 180000));
      let settled = false;
      let inactivityTimer = null;
      let hardCapTimer = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (inactivityTimer) clearTimeout(inactivityTimer);
        if (hardCapTimer) clearTimeout(hardCapTimer);
        window.removeEventListener('message', onMsg);
        resolve(result);
      };

      const resetInactivityTimer = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        inactivityTimer = setTimeout(() => {
          finish({
            ok: false,
            error: 'Chrome Extension Gemini image generation timed out waiting for next visual.',
          });
        }, inactivityMs);
      };

      const onMsg = (event) => {
        if (event.source !== window || !event.data || typeof event.data !== 'object') return;
        if (event.data.requestId !== requestId) return;
        if (event.data.type === 'BAH_GEMINI_IMAGES_PROGRESS') {
          resetInactivityTimer();
          setImageGenProgress(event.data.message || 'Generating image on Gemini Web...');
        } else if (event.data.type === 'BAH_GEMINI_IMAGES_RESULT') {
          finish(event.data);
        }
      };

      window.addEventListener('message', onMsg);
      resetInactivityTimer();
      hardCapTimer = setTimeout(() => {
        finish({ ok: false, error: 'Chrome Extension Gemini image generation reached max batch timeout.' });
      }, hardCapMs);

      window.postMessage(
        { type: 'BAH_GEMINI_IMAGES_START', requestId, payload: imagesPayload },
        '*'
      );
    });
  }

  async function resizeImageFileToDataUrl(file, maxDim = 768) {
    const rawDataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read selected file.'));
      reader.readAsDataURL(file);
    });
    return await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.88));
      };
      img.onerror = () => resolve(rawDataUrl);
      img.src = rawDataUrl;
    });
  }

  async function handleSelectReferencePhoto(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const dataUrl = await resizeImageFileToDataUrl(file, 768);
      setReferenceCharDataUrl(dataUrl);
      try {
        localStorage.setItem('bah_sahabah_ref_char_v1', dataUrl);
      } catch {
        // Ignore storage quota if oversized
      }
      onStatusBanner?.({
        type: 'success',
        text: 'Character reference photo loaded — Gemini will keep this exact storyteller look across slides.',
      });
    } catch (err) {
      onStatusBanner?.({ type: 'error', text: err.message });
    }
  }

  async function handleManualThreadImageUpload(idx, file) {
    if (!file) return;
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result || ''));
        r.onerror = () => reject(new Error('Could not read image file.'));
        r.readAsDataURL(file);
      });
      const uploadRes = await apiFetch('/api/media/upload', {
        method: 'POST',
        body: JSON.stringify({
          files: [{ name: file.name || `thread_${idx + 1}.png`, type: file.type || 'image/png', data: dataUrl }],
        }),
      });
      const uploadedUrl = uploadRes?.files?.[0]?.url;
      if (!uploadedUrl) throw new Error('Image upload returned no URL.');
      setActiveDraft((prev) => ({
        ...prev,
        posts: prev.posts.map((item, i) =>
          i === idx ? { ...(typeof item === 'object' ? item : { content: item }), imageUrl: uploadedUrl } : item
        ),
      }));
      onStatusBanner?.({ type: 'success', text: `Attached image cleanly to Thread #${idx + 1}.` });
    } catch (err) {
      if (err?.status === 401) onApiError?.(err);
      else onStatusBanner?.({ type: 'error', text: err.message });
    }
  }

  function handleLoadVisualTestDraft() {
    setActiveDraft({
      id: null,
      topic: "Kisah Gabenor Kena 4 Aduan Rasmi (Sa'id bin Amir al-Jumahi r.a.)",
      posts: [
        {
          content:
            "Assalamualaikum geng, harini aku macam nak bercerita sikit tentang kisah sahabat nabi yang jarang kita dengar. Nanti dekat akhir threads ni aku letak references untuk korang refer jugak.\n\nKisah pasal seorang gabenor yang kena 4 aduan rasmi depan Khalifah Umar—masuk kerja lambat, hilang sehari sebulan, tak layan orang waktu malam, dan tiba-tiba pengsan. Tapi bila dia buka mulut bela diri, Umar terus menangis.",
        },
        {
          content:
            "Nama sahabat ni Sa'id ibn Amir al-Jumahi r.a. Sebelum kita pergi dekat part dia jadi gabenor, kita kena rewind dulu zaman dia belum masuk Islam dekat Makkah.\n\nWaktu tu dia masih muda, seorang pemuda Quraisy. Satu hari dia berdiri dalam lautan manusia dekat Tan'im, tengok sendiri hukuman bunuh ke atas seorang tawanan Muslim—Khubayb ibn Adi r.a.",
        },
        {
          content:
            "Saat Khubayb r.a. sempat tunaikan solat 2 rakaat dan berdoa sebelum menghembuskan nafas terakhir, Sa'id terpaku. Kata-kata Khubayb terus melekat dalam kepala dia sampai tak boleh tidur malam, dan akhirnya jadi punca dia peluk Islam secara terbuka.\n\nReferences: Hayatus Sahabah (Jilid 2); Siyar A'lam an-Nubala (Imam al-Dhahabi).",
        },
      ],
    });
    setIncludeStoryImages(true);
    setStoryMeta({
      sahabahName: "Sa'id bin Amir al-Jumahi r.a.",
      storyTitle: "Kisah Gabenor Kena 4 Aduan Rasmi (Sa'id bin Amir al-Jumahi r.a.)",
      promoPlacement: 'end',
    });
    onStatusBanner?.({
      type: 'success',
      text: 'Loaded 3-thread Visual Test Draft. Click "Generate Story Images via Gemini" inside the draft editor to test image generation without posting!',
    });
  }

  async function handleGenerateImagesViaGemini(
    onlyIndices = null,
    draftOverride = null,
    storyMetaOverride = null
  ) {
    const targetDraft = draftOverride || activeDraft;
    const targetMeta = storyMetaOverride || storyMeta;
    if (!targetDraft?.posts?.length) {
      return { ok: false, error: 'No active draft posts.' };
    }
    if (!extReady) {
      const msg =
        'Chrome Extension bridge not detected. Reload BuatApaHarini Quick Clipper (v1.2.4) in chrome://extensions and refresh this page.';
      onStatusBanner?.({
        type: 'error',
        text: msg,
      });
      return { ok: false, error: msg };
    }

    const total = targetDraft.posts.length;
    const isExplicitSelection = Array.isArray(onlyIndices) && onlyIndices.length > 0;
    const eligibleStoryIndices = [];
    const excludedPromoIndices = [];
    for (let i = 0; i < total; i += 1) {
      if (isPromoSellingPost(targetDraft.posts[i])) {
        excludedPromoIndices.push(i);
      } else {
        eligibleStoryIndices.push(i);
      }
    }

    let indices = [];
    if (isExplicitSelection) {
      indices = onlyIndices.filter(
        (i) => Number.isInteger(i) && i >= 0 && i < total && !isPromoSellingPost(targetDraft.posts[i])
      );
      if (indices.length === 0) {
        const msg = 'Promo/selling threads (Shopee/Lazada links) are excluded from AI story visuals.';
        onStatusBanner?.({ type: 'error', text: msg });
        return { ok: false, error: msg };
      }
    } else if (imageBatchLimit === 'all') {
      indices = eligibleStoryIndices;
    } else if (imageBatchLimit === 'missing') {
      indices = eligibleStoryIndices.filter((i) => {
        const p = targetDraft.posts[i];
        return !(typeof p === 'object' && Boolean(p?.imageUrl));
      });
    } else {
      const limitNum = Number(imageBatchLimit) || eligibleStoryIndices.length;
      indices = eligibleStoryIndices.slice(0, Math.min(eligibleStoryIndices.length, limitNum));
    }

    if (indices.length === 0) {
      const msg =
        imageBatchLimit === 'missing'
          ? 'All non-promo story threads already have images attached.'
          : 'No non-promo story threads available for image generation.';
      onStatusBanner?.({ type: 'success', text: msg });
      return { ok: true, attachedCount: 0, draft: targetDraft };
    }

    setGeneratingImages(true);
    setImageGenProgress('Designing tailored story-matched image prompts...');
    try {
      // Allow custom edited prompt when regenerating a single thread that already has imagePrompt edited
      let promptItems = [];
      if (indices.length === 1 && targetDraft.posts[indices[0]]?.imagePrompt?.trim()) {
        promptItems = [
          {
            index: indices[0],
            prompt: targetDraft.posts[indices[0]].imagePrompt.trim(),
          },
        ];
      } else {
        const promptRes = await apiFetch('/api/threads/sahabah/image-prompts', {
          method: 'POST',
          body: JSON.stringify({
            topic: targetDraft.topic,
            sahabahName: targetMeta?.sahabahName || targetDraft.topic,
            posts: targetDraft.posts,
            indices,
            hasReferenceImage: Boolean(referenceCharDataUrl),
            excludePromo: true,
            geminiUrl: geminiImageUrlTarget,
          }),
        });
        promptItems = promptRes?.prompts || [];
      }

      if (promptItems.length === 0) {
        throw new Error('No image prompts generated.');
      }

      // Store prompts on posts immediately so user can inspect/tweak them
      setActiveDraft((prev) => {
        const base = prev || targetDraft;
        return {
          ...base,
          posts: (base.posts || []).map((item, i) => {
            const found = promptItems.find((p) => p.index === i);
            if (!found) return item;
            return {
              ...(typeof item === 'object' ? item : { content: item }),
              imagePrompt: found.prompt,
            };
          }),
        };
      });

      setImageGenProgress(`Opening ${geminiImageUrlTarget} to generate ${promptItems.length} visual(s)...`);
      const extOut = await runGeminiImagesExtension({
        geminiUrl: geminiImageUrlTarget,
        referenceDataUrl: referenceCharDataUrl || null,
        items: promptItems,
      });

      const succeededPreview = Array.isArray(extOut?.images)
        ? extOut.images.filter((r) => r.ok && r.dataUrl).length
        : 0;
      recordClientActivityLog({
        status: extOut?.ok && succeededPreview > 0 ? 'success' : 'error',
        category: 'ai',
        action:
          extOut?.ok && succeededPreview > 0
            ? 'Gemini Web Story Visuals Generated'
            : 'Gemini Web Story Visuals Failed',
        message:
          extOut?.ok && succeededPreview > 0
            ? `Generated ${succeededPreview}/${promptItems.length} visual(s) via Gemini Web`
            : extOut?.error || 'Could not generate images inside Gemini Web.',
        path: '/client/gemini-images',
        metadata: { requested: promptItems.length, succeeded: succeededPreview, geminiUrl: geminiImageUrlTarget },
      }).catch(() => {});

      if (!extOut?.ok || !Array.isArray(extOut.images)) {
        throw new Error(extOut?.error || 'Could not generate images inside Gemini Web.');
      }

      const succeeded = extOut.images.filter((r) => r.ok && r.dataUrl);
      if (succeeded.length === 0) {
        throw new Error(extOut?.error || 'Gemini did not return downloadable image files.');
      }

      setImageGenProgress(`Uploading ${succeeded.length} downloaded Gemini image(s) into BuatApaHarini...`);
      const uploadedByIdx = new Map();
      for (const item of succeeded) {
        const isWebp = item.dataUrl.includes('image/webp');
        const isJpeg = item.dataUrl.includes('image/jpeg') || item.dataUrl.includes('image/jpg');
        const ext = isWebp ? 'webp' : isJpeg ? 'jpg' : 'png';
        const mime = isWebp ? 'image/webp' : isJpeg ? 'image/jpeg' : 'image/png';
        const uploadRes = await apiFetch('/api/media/upload', {
          method: 'POST',
          body: JSON.stringify({
            files: [
              {
                name: `sahabah_thread_${item.index + 1}_${Date.now()}.${ext}`,
                type: mime,
                data: item.dataUrl,
              },
            ],
          }),
        });
        if (uploadRes?.files?.[0]?.url) {
          uploadedByIdx.set(item.index, uploadRes.files[0].url);
        }
      }

      const updatedPosts = targetDraft.posts.map((item, i) => {
        const obj = typeof item === 'object' ? { ...item } : { content: item };
        const pItem = promptItems.find((x) => x.index === i);
        if (pItem && !obj.imagePrompt) obj.imagePrompt = pItem.prompt;
        if (uploadedByIdx.has(i)) obj.imageUrl = uploadedByIdx.get(i);
        return obj;
      });

      // Persist updated draft with images attached when draftId already exists
      setIncludeStoryImages(true);
      let savedDraft = { ...targetDraft, posts: updatedPosts };
      if (targetDraft.id) {
        const saved = await apiFetch(`/api/threads/drafts/${targetDraft.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ topic: targetDraft.topic, posts: updatedPosts }),
        });
        savedDraft = saved;
        setActiveDraft(saved);
        onDraftsChanged?.();
      } else {
        setActiveDraft((prev) => ({ ...(prev || targetDraft), posts: updatedPosts }));
      }

      const failedCount = extOut.images.length - uploadedByIdx.size;
      const promoNote =
        excludedPromoIndices.length > 0
          ? ` ${excludedPromoIndices.length} selling/promo thread(s) were automatically excluded.`
          : '';
      const details = [
        { label: 'Visuals Attached', value: `${uploadedByIdx.size} image(s)` },
        { label: 'Character Consistency', value: referenceCharDataUrl ? 'Reference Photo + Spec' : 'Canonical Text Spec' },
        { label: 'Storage', value: 'Saved in /api/uploads' },
      ];
      if (excludedPromoIndices.length > 0) {
        details.push({
          label: 'Promo Excluded',
          value: `${excludedPromoIndices.length} selling thread(s) skipped`,
        });
      }
      setResultModal({
        status: 'success',
        title: 'Gemini Story Visuals Ready',
        message: `Generated and attached ${uploadedByIdx.size} custom 4:5 visual(s) inside your draft${failedCount > 0 ? ` (${failedCount} skipped/timed out)` : ''}.${promoNote} Review them below before deciding to save or publish.`,
        details,
      });
      return { ok: true, attachedCount: uploadedByIdx.size, draft: savedDraft };
    } catch (err) {
      if (err?.status === 401) {
        onApiError?.(err);
      } else {
        onStatusBanner?.({ type: 'error', text: err.message });
        setResultModal({
          status: 'error',
          title: 'Image Generation Incomplete',
          message: err.message,
        });
      }
      return { ok: false, error: err.message };
    } finally {
      setGeneratingImages(false);
      setImageGenProgress('');
    }
  }

  async function handleGenerateStory(forceOpenRouter = false) {
    if (!productId) {
      onStatusBanner?.({
        type: 'error',
        text: 'Please choose a product from the catalog list (or select "No Product Promo") before generating your story.',
      });
      return;
    }

    if (
      selectedProductObj?.hasBeenPromoted &&
      !confirmedRePromoIds[String(selectedProductObj.id)]
    ) {
      setPendingProductConfirm(selectedProductObj);
      return;
    }

    setGenerating(true);
    setGenProgress('');
    let geminiExtError = '';
    try {
      let savedRes = null;

      if (extReady && !forceOpenRouter) {
        setGenProgress('Preparing Agent 1 & Agent 2 prompts...');
        const promptSpec = await apiFetch('/api/threads/sahabah/prompts', {
          method: 'POST',
          body: JSON.stringify({
            personaName,
            productId,
            promoPlacement,
            targetThreads,
          }),
        });

        const extRes = await runGeminiWebExtension(promptSpec);
        recordClientActivityLog({
          status: extRes?.ok && extRes.rawOutput ? 'success' : 'error',
          category: 'ai',
          action:
            extRes?.ok && extRes.rawOutput
              ? 'Gemini Web 2-Agent Story Generated'
              : 'Gemini Web 2-Agent Story Failed',
          message:
            extRes?.ok && extRes.rawOutput
              ? `Generated story via Gemini Web for "${promptSpec.productTitle || 'story'}"`
              : extRes?.error || 'Gemini Web extension could not generate the story.',
          path: '/client/gemini-story',
          metadata: { personaName, promoPlacement: promptSpec.promoPlacement, targetThreads },
        }).catch(() => {});
        if (extRes?.ok && extRes.rawOutput) {
          setGenProgress('Validating <= 490 chars per post & saving Draft...');
          savedRes = await apiFetch('/api/threads/sahabah/draft', {
            method: 'POST',
            body: JSON.stringify({
              rawOutput: extRes.rawOutput,
              personaName,
              productId: promptSpec.productId,
              promoPlacement: promptSpec.promoPlacement,
              engineUsed: 'gemini-extension',
            }),
          });
        } else if (!allowOpenRouterFallback) {
          throw new Error(extRes?.error || 'Gemini Web extension could not generate the story.');
        } else {
          geminiExtError = extRes?.error || 'Gemini Web unavailable';
          setGenProgress(
            `${geminiExtError} — switching to OpenRouter AI fallback...`
          );
        }
      }

      if (!savedRes) {
        if (!extReady && !allowOpenRouterFallback && !forceOpenRouter) {
          throw new Error(
            'Chrome Extension bridge was not detected. Open /admin in Chrome PC with BuatApaHarini Quick Clipper installed, or enable OpenRouter fallback.'
          );
        }
        setGenProgress('Generating 2-Agent Hayatus Sahabah story via OpenRouter...');
        savedRes = await apiFetch('/api/threads/sahabah/generate', {
          method: 'POST',
          body: JSON.stringify({
            personaName,
            productId,
            promoPlacement,
            targetThreads,
          }),
        });
      }

      setActiveDraft(savedRes.draft);
      setStoryMeta(savedRes.storyMeta);
      onDraftsChanged?.();
      await loadContext();

      if (includeStoryImages) {
        if (extReady && !forceOpenRouter) {
          setGenProgress('Story saved to Drafts — generating story visuals via Gemini Web...');
          const imgRes = await handleGenerateImagesViaGemini(
            null,
            savedRes.draft,
            savedRes.storyMeta
          );
          if (imgRes?.ok) {
            onStatusBanner?.({
              type: 'success',
              text: `Draft created (${savedRes.draft?.posts?.length || 0} threads + ${imgRes.attachedCount} visual(s) attached). Saved to Drafts!`,
            });
          }
        } else {
          onStatusBanner?.({
            type: 'success',
            text: `Draft created (${savedRes.draft?.posts?.length || 0} threads). Connect Chrome Extension (v1.2.3) and click "Generate Story Images via Gemini" below to attach visuals.`,
          });
        }
      } else {
        onStatusBanner?.({
          type: 'success',
          text: `Draft created (${savedRes.draft?.posts?.length || 0} threads, promo: ${savedRes.storyMeta?.promoPlacement || 'end'}). Review & edit below before publishing!`,
        });
      }
    } catch (err) {
      if (err?.status === 401) {
        onApiError?.(err);
      } else if (err?.status === 404) {
        setBackendOutdated(true);
        onStatusBanner?.({
          type: 'error',
          text: 'Backend API routes not loaded yet (404). Please restart npm start in your terminal, then refresh this page.',
        });
      } else {
        const combinedError = geminiExtError
          ? `Gemini Web: ${geminiExtError} | OpenRouter fallback: ${err.message}`
          : err.message;
        onStatusBanner?.({ type: 'error', text: combinedError });
      }
    } finally {
      setGenerating(false);
      setGenProgress('');
    }
  }

  async function executeSaveDraftEdits() {
    if (!activeDraft) return;
    setSavingDraft(true);
    try {
      let updated;
      if (activeDraft.id) {
        updated = await apiFetch(`/api/threads/drafts/${activeDraft.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            topic: activeDraft.topic,
            posts: activeDraft.posts,
          }),
        });
      } else {
        updated = await apiFetch('/api/threads/drafts', {
          method: 'POST',
          body: JSON.stringify({
            topic: activeDraft.topic || 'Hayatus Sahabah Story',
            posts: activeDraft.posts,
            personas: [personaName],
            postType: 'thread',
          }),
        });
      }
      setActiveDraft(updated);
      setConfirmSaveOpen(false);
      onDraftsChanged?.();
      onStatusBanner?.({ type: 'success', text: 'Your story draft changes have been saved.' });
      setResultModal({
        status: 'success',
        title: 'Draft Changes Saved',
        message:
          'Your updated Hayatus Sahabah story title and thread posts have been saved cleanly to Drafts.',
        details: [
          { label: 'Story Title', value: updated?.topic || activeDraft.topic || '-' },
          { label: 'Connected Threads', value: `${updated?.posts?.length || activeDraft.posts?.length || 0} posts` },
          { label: 'Saved At', value: new Date().toLocaleTimeString() },
        ],
      });
    } catch (err) {
      setConfirmSaveOpen(false);
      if (err?.status === 401) {
        onApiError?.(err);
      } else {
        onStatusBanner?.({ type: 'error', text: err.message });
        setResultModal({
          status: 'error',
          title: 'Could Not Save Draft',
          message:
            err?.message ||
            'An unexpected error occurred while saving your draft edits. Please try again.',
        });
      }
    } finally {
      setSavingDraft(false);
    }
  }

  async function executeStopDripPublish() {
    setStoppingDrip(true);
    try {
      const res = await apiFetch('/api/threads/sahabah/stop-drip', { method: 'POST' });
      setDripJob(res.job);
      setConfirmStopDripOpen(false);
      onDraftsChanged?.();
      setResultModal({
        status: 'success',
        title: 'Drip Publishing Stopped',
        message:
          'Remaining unposted thread replies have been cancelled. Any parts already published remain live on Threads, and your draft stays saved.',
        details: [
          { label: 'Story Topic', value: res.job?.topic || dripJob?.topic || '-' },
          {
            label: 'Threads Published',
            value: `${res.job?.current ?? dripJob?.current ?? 0} of ${res.job?.total ?? dripJob?.total ?? 0}`,
          },
        ],
      });
    } catch (err) {
      setConfirmStopDripOpen(false);
      if (err?.status === 401) {
        onApiError?.(err);
      } else {
        setResultModal({
          status: 'error',
          title: 'Could Not Stop Publishing',
          message: err?.message || 'Unable to stop the active drip publishing job.',
        });
      }
    } finally {
      setStoppingDrip(false);
    }
  }

  async function handleMakeVideo() {
    const story = (activeDraft.posts || [])
      .filter((p) => !isPromoSellingPost(p))
      .map((p) => (typeof p === 'string' ? p : String(p?.content || '')).trim())
      .filter(Boolean)
      .join('\n\n');
    setCreatingVideo(true);
    try {
      const res = await apiFetch('/api/video/projects', {
        method: 'POST',
        body: JSON.stringify({ title: activeDraft.topic || 'Kisah Sahabah', raw_story: story }),
      });
      onStatusBanner?.({ type: 'success', text: `Projek video "${res.project.title}" dicipta daripada cerita ini.` });
      onVideoProjectCreated?.();
    } catch (err) {
      onApiError?.(err);
    } finally {
      setCreatingVideo(false);
    }
  }

  async function handleDismissDripStatus() {
    try {
      const res = await apiFetch('/api/threads/sahabah/dismiss-drip', { method: 'POST' });
      setDripJob(res.job);
    } catch {
      setDripJob(null);
    }
  }

  const attachedImagesCount = (activeDraft?.posts || []).filter(
    (p) => typeof p === 'object' && Boolean(p?.imageUrl)
  ).length;
  const storyEligibleIndices = (activeDraft?.posts || [])
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => !isPromoSellingPost(p))
    .map(({ i }) => i);
  const promoExcludedCount = (activeDraft?.posts?.length || 0) - storyEligibleIndices.length;
  const missingStoryImagesCount = storyEligibleIndices.filter((i) => {
    const p = activeDraft?.posts?.[i];
    return !(typeof p === 'object' && Boolean(p?.imageUrl));
  }).length;

  async function executeStartDripPublish() {
    if (!activeDraft) return;
    setStartingDrip(true);
    try {
      const postsToPublish = (activeDraft.posts || []).map((item) => {
        const obj = typeof item === 'object' ? { ...item } : { content: item };
        if (!includeStoryImages) {
          obj.imageUrl = null;
        }
        return obj;
      });
      // Persist latest edits first if draftId exists
      if (activeDraft.id) {
        await apiFetch(`/api/threads/drafts/${activeDraft.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ topic: activeDraft.topic, posts: activeDraft.posts }),
        });
      }
      const res = await apiFetch('/api/threads/sahabah/publish-drip', {
        method: 'POST',
        body: JSON.stringify({
          draftId: activeDraft.id,
          topic: activeDraft.topic,
          posts: postsToPublish,
          personas: [personaName],
        }),
      });
      setDripJob(res.job);
      setConfirmDripOpen(false);
      setActiveDraft(null);
      onDraftsChanged?.();
      setResultModal({
        status: 'success',
        title: 'Story Drip Publishing Started',
        message: `Posting ${res.job.total} connected threads to ${res.job.accountUsername} with a random 15-45 second delay between replies.`,
        details: [
          { label: 'Story Topic', value: res.job.topic },
          { label: 'Account', value: res.job.accountUsername },
          { label: 'Anti-Ban Timer', value: '15s - 45s random gap per reply' },
        ],
      });
    } catch (err) {
      setConfirmDripOpen(false);
      if (err?.status === 401) onApiError?.(err);
      else {
        onStatusBanner?.({ type: 'error', text: err.message });
        setResultModal({
          status: 'error',
          title: 'Could Not Start Thread Publishing',
          message: err.message,
        });
      }
    } finally {
      setStartingDrip(false);
    }
  }

  return (
    <div className="space-y-4">
      <ConfirmDialog
        open={Boolean(pendingProductConfirm)}
        variant="primary"
        title="Product Previously Promoted"
        description="This product has already been promoted in an earlier post. Are you sure you want to proceed with advertising it again?"
        confirmLabel="Yes, Proceed Anyway"
        cancelLabel="Choose Another Product"
        details={
          pendingProductConfirm
            ? [
                {
                  label: 'Selected Product',
                  value: `${pendingProductConfirm.code} — ${pendingProductConfirm.title}`,
                },
                {
                  label: 'Times Promoted',
                  value: `${pendingProductConfirm.promotedCount} ${pendingProductConfirm.promotedCount === 1 ? 'time' : 'times'}`,
                },
                {
                  label: 'Last Featured In',
                  value: pendingProductConfirm.lastPromotedStory || 'Previous campaign',
                },
                {
                  label: 'Last Promoted On',
                  value: pendingProductConfirm.lastPromotedAt
                    ? new Date(pendingProductConfirm.lastPromotedAt).toLocaleString()
                    : 'Previously recorded',
                },
              ]
            : []
        }
        onConfirm={() => {
          if (pendingProductConfirm) {
            const idStr = String(pendingProductConfirm.id);
            setConfirmedRePromoIds((prev) => ({ ...prev, [idStr]: true }));
            setProductId(idStr);
          }
          setPendingProductConfirm(null);
        }}
        onCancel={() => {
          setPendingProductConfirm(null);
        }}
      />

      <ConfirmDialog
        open={confirmSaveOpen}
        loading={savingDraft}
        variant="primary"
        title="Save Draft Changes?"
        description="Your edits to the story title and connected thread posts will be saved to Drafts so you can review or publish them anytime."
        confirmLabel="Yes, Save Draft"
        cancelLabel="Keep Editing"
        details={[
          { label: 'Story Title', value: activeDraft?.topic || '-' },
          {
            label: 'Connected Threads',
            value: `${activeDraft?.posts?.length || 0} text posts`,
          },
          ...((activeDraft?.posts || []).some(
            (p) => (typeof p === 'string' ? p : String(p?.content || '')).length > 500
          )
            ? [
                {
                  label: 'Character Limit Notice',
                  value: 'One or more posts exceed 500 chars — shorten before publishing.',
                },
              ]
            : []),
        ]}
        onConfirm={executeSaveDraftEdits}
        onCancel={() => setConfirmSaveOpen(false)}
      />

      <ConfirmDialog
        open={confirmStopDripOpen}
        loading={stoppingDrip}
        variant="danger"
        title="Stop Drip Publishing?"
        description="Are you sure you want to stop publishing the remaining thread replies? Posts already sent will remain live on Threads, and your draft will stay saved."
        confirmLabel="Yes, Stop Publishing"
        cancelLabel="Continue Publishing"
        details={[
          { label: 'Story Title', value: dripJob?.topic || '-' },
          { label: 'Target Account', value: dripJob?.accountUsername || defaultAccountDisplay },
          {
            label: 'Current Progress',
            value: `${dripJob?.current || 0} / ${dripJob?.total || 0} sent`,
          },
        ]}
        onConfirm={executeStopDripPublish}
        onCancel={() => setConfirmStopDripOpen(false)}
      />

      <ConfirmDialog
        open={confirmDripOpen}
        loading={startingDrip}
        variant="success"
        title="Publish Hayatus Sahabah Thread"
        description="This will publish your connected story thread sequentially with a random 15-45 second anti-ban pause between each reply."
        confirmLabel="Yes, Start 15-45s Drip Publish"
        details={[
          { label: 'Story Title', value: activeDraft?.topic || '-' },
          {
            label: 'Target Account',
            value: defaultAccountDisplay,
          },
          {
            label: 'Total Threads',
            value: `${activeDraft?.posts?.length || 0} posts${
              activeDraft?.dripPublishedCount ? ` (${activeDraft.dripPublishedCount} already sent, continuing)` : ''
            }`,
          },
          {
            label: 'Visual Mode',
            value:
              includeStoryImages && attachedImagesCount > 0
                ? `Text + ${attachedImagesCount} Attached Image(s)`
                : 'Text Only (No Images)',
          },
        ]}
        onConfirm={executeStartDripPublish}
        onCancel={() => setConfirmDripOpen(false)}
      />

      <ResultDialog
        open={Boolean(resultModal)}
        status={resultModal?.status || 'success'}
        title={resultModal?.title}
        message={resultModal?.message}
        details={resultModal?.details || []}
        onClose={() => setResultModal(null)}
      />

      {/* Generator Control Card */}
      {backendOutdated && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-900">
          Your backend server needs a restart to load the new Sahabah Storyteller endpoints (404).
          In your terminal, press <span className="font-mono font-bold">Ctrl + C</span>, run{' '}
          <span className="font-mono font-bold">npm start</span>, then refresh this page.
        </div>
      )}

      <section className="rounded-[24px] bg-white p-4 shadow-sm sm:p-5">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-2.5">
          <div>
            <h4 className="flex items-center gap-2 text-sm font-extrabold text-[#1D1C1A]">
              <BookOpen className="h-4 w-4 text-[#F58C56]" />
              Hayatus Sahabah Storyteller (10–20 Threads + Promo)
            </h4>
            <p className="mt-0.5 text-xs text-[#8C837A]">
              Uses 2-Agent Gemini Web (or OpenRouter fallback) to craft rare authentic Sahabah
              stories with kitab references, store links, and 15–45s drip posting.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold ${
                extReady ? 'bg-emerald-50 text-emerald-700' : 'bg-[#FAF7F2] text-[#6E655D]'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${extReady ? 'bg-emerald-500' : 'bg-amber-500'}`}
              />
              {extReady
                ? `Gemini Extension Ready (v${extVersion})`
                : 'Extension Offline (OpenRouter Ready)'}
            </span>

            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold ${
                context.defaultAccount?.hasToken
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-[#FAF7F2] text-[#6E655D]'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  context.defaultAccount?.hasToken ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
              Default: {defaultAccountDisplay}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
              Storyteller Voice / Persona
            </label>
            <PersonaVoiceDropdown
              personas={personas}
              value={personaName}
              onChange={setPersonaName}
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
              Attach Product Promo (All Active Links)
            </label>
            <ProductPromoDropdown
              products={context.products}
              value={productId}
              onSelect={handleSelectProduct}
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
              Promo Position Inside Story
            </label>
            <select
              value={promoPlacement}
              onChange={(e) => setPromoPlacement(e.target.value)}
              className="w-full rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-bold text-[#1D1C1A]"
            >
              <option value="random">Random (Middle or End)</option>
              <option value="mid">Middle Pause ("Pause iklan kejap geng...")</option>
              <option value="end">End of Thread</option>
            </select>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
              Target Thread Length (10–20)
            </label>
            <input
              type="number"
              min={10}
              max={20}
              value={targetThreads}
              onChange={(e) => setTargetThreads(Number(e.target.value || 14))}
              className="w-full rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-bold text-[#1D1C1A]"
            />
          </div>
        </div>

        {selectedProductObj && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#FFF9F4] px-3 py-2 text-[11px] text-[#6E655D]">
            <div>
              <span className="font-bold text-[#C85A21]">Attached Links:</span>{' '}
              {selectedProductObj.storeLinks.map((l) => `${l.label}: ${l.url}`).join(' • ')}
            </div>
            {selectedProductObj.hasBeenPromoted && (
              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[10px] font-extrabold text-amber-800">
                Previously promoted ({selectedProductObj.promotedCount}x) — confirmed
              </span>
            )}
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex rounded-xl bg-[#FAF7F2] p-0.5 text-[11px] font-bold">
              <button
                type="button"
                aria-pressed={!includeStoryImages}
                onClick={() => setIncludeStoryImages(false)}
                className={`rounded-lg px-2.5 py-1 transition ${
                  !includeStoryImages ? 'bg-[#1E1D1B] text-white shadow-xs' : 'text-[#6E655D]'
                }`}
              >
                Text Only (No Images)
              </button>
              <button
                type="button"
                aria-pressed={includeStoryImages}
                onClick={() => setIncludeStoryImages(true)}
                className={`rounded-lg px-2.5 py-1 transition ${
                  includeStoryImages ? 'bg-[#F58C56] text-white shadow-xs' : 'text-[#6E655D]'
                }`}
              >
                With Story Visuals (Gemini)
              </button>
            </div>

            {includeStoryImages && (
              <select
                value={imageBatchLimit}
                onChange={(e) => setImageBatchLimit(e.target.value)}
                aria-label="Select initial visual batch size"
                className="max-w-full rounded-xl bg-[#FAF7F2] px-2.5 py-1 text-[11px] font-bold text-[#1D1C1A]"
              >
                <option value="all">Auto Visuals: All Story Threads (Excl. Promo)</option>
                <option value="5">Auto Visuals: First 5 Story Threads</option>
                <option value="3">Auto Visuals: First 3 Story Threads</option>
                <option value="2">Auto Visuals: First 2 Story Threads</option>
                <option value="1">Auto Visuals: Thread 1 Only</option>
              </select>
            )}

            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-[#6E655D]">
              <input
                type="checkbox"
                checked={allowOpenRouterFallback}
                onChange={(e) => setAllowOpenRouterFallback(e.target.checked)}
                className="accent-[#F58C56]"
              />
              <span>Auto-fallback to OpenRouter AI when Gemini extension is unavailable (e.g. mobile)</span>
            </label>

            {!activeDraft && (
              <button
                type="button"
                onClick={handleLoadVisualTestDraft}
                className="inline-flex items-center gap-1 rounded-xl bg-[#FAF7F2] px-2.5 py-1 text-[11px] font-bold text-[#C85A21] hover:bg-[#FFF0E6]"
              >
                <ImageIcon className="h-3 w-3" />
                Load 3-Thread Visual Test Draft
              </button>
            )}
          </div>

          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            {extReady && (
              <button
                type="button"
                disabled={generating}
                onClick={() => handleGenerateStory(true)}
                className="flex-1 rounded-2xl bg-[#FAF7F2] px-3.5 py-2.5 text-xs font-bold text-[#6E655D] hover:bg-[#EFE9E0] disabled:opacity-60 sm:flex-initial"
              >
                Use OpenRouter Server Instead
              </button>
            )}
            <button
              type="button"
              disabled={generating}
              onClick={() => handleGenerateStory(false)}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-2xl bg-[#F58C56] px-5 py-2.5 text-xs font-extrabold text-white shadow-sm transition hover:bg-[#e57c45] disabled:opacity-60 sm:flex-initial"
            >
              {generating ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {genProgress || 'Generating Story Draft...'}
                </>
              ) : (
                <>
                  <Sparkles className="h-4 w-4" />
                  {extReady ? 'Generate Story Draft via Gemini' : 'Generate Story Draft via AI'}
                </>
              )}
            </button>
          </div>
        </div>
      </section>

      {/* Live Background Drip Progress Monitor */}
      {dripJob && dripJob.status !== 'idle' && (
        <section
          className={`rounded-[24px] border p-4 shadow-sm ${
            dripJob.status === 'failed'
              ? 'border-rose-200 bg-rose-50/60'
              : dripJob.status === 'stopped'
                ? 'border-amber-200 bg-amber-50/60'
                : dripJob.status === 'completed'
                  ? 'border-emerald-200 bg-emerald-50/60'
                  : 'border-[#F58C56]/40 bg-white'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-extrabold text-[#1D1C1A]">
              <Clock
                className={`h-4 w-4 ${
                  dripJob.running
                    ? 'animate-spin text-[#F58C56]'
                    : dripJob.status === 'completed'
                      ? 'text-emerald-600'
                      : dripJob.status === 'stopped'
                        ? 'text-amber-600'
                        : 'text-rose-600'
                }`}
              />
              <span>
                {dripJob.running
                  ? `Drip Publishing to ${dripJob.accountUsername}: ${dripJob.current}/${dripJob.total} sent`
                  : dripJob.status === 'completed'
                    ? `Published all ${dripJob.total} threads cleanly to ${dripJob.accountUsername}!`
                    : dripJob.status === 'stopped'
                      ? `Drip Publishing Stopped Safely (${dripJob.current}/${dripJob.total} sent to ${dripJob.accountUsername}). Publish it again from Drafts to continue.`
                      : `Drip Publish Failed (${dripJob.current}/${dripJob.total} sent). Publish it again from Drafts to continue. ${dripJob.error}`}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {dripJob.running && dripJob.nextDelaySec > 0 && (
                <span className="rounded-full bg-[#FFF0E6] px-2.5 py-1 text-[11px] font-bold text-[#C85A21]">
                  Next reply in ~{dripJob.nextDelaySec}s (anti-ban gap)
                </span>
              )}
              {dripJob.running && (
                <button
                  type="button"
                  disabled={stoppingDrip}
                  onClick={() => setConfirmStopDripOpen(true)}
                  className="inline-flex items-center gap-1 rounded-xl bg-rose-600 px-3 py-1.5 text-[11px] font-extrabold text-white transition hover:bg-rose-700 disabled:opacity-60"
                >
                  <Square className="h-3 w-3 fill-current" />
                  Stop Drip
                </button>
              )}
              {!dripJob.running && (
                <button
                  type="button"
                  onClick={handleDismissDripStatus}
                  className="inline-flex items-center gap-1 rounded-xl bg-white/80 px-2.5 py-1 text-[11px] font-bold text-[#6E655D] hover:bg-white"
                  title="Dismiss status banner"
                >
                  <X className="h-3.5 w-3.5" />
                  Dismiss
                </button>
              )}
            </div>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#EFE9E0]">
            <div
              className="h-full bg-[#F58C56] transition-all"
              style={{
                width: `${dripJob.total > 0 ? Math.round((dripJob.current / dripJob.total) * 100) : 0}%`,
              }}
            />
          </div>
        </section>
      )}

      {/* Multi-Thread Draft Editor */}
      {activeDraft && (
        <section className="rounded-[24px] bg-white p-4 shadow-sm sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-sm font-extrabold text-[#1D1C1A]">
                  Review &amp; Edit Story Draft ({activeDraft.posts?.length || 0} connected threads)
                </h4>
                {storyMeta?.promoPlacement && (
                  <span className="rounded-full bg-[#FFF0E6] px-2.5 py-0.5 text-[10px] font-extrabold text-[#C85A21]">
                    Promo: {storyMeta.promoPlacement === 'mid' ? 'Middle Pause' : 'End of Thread'}
                  </span>
                )}
              </div>
              <input
                type="text"
                value={activeDraft.topic || ''}
                onChange={(e) => setActiveDraft({ ...activeDraft, topic: e.target.value })}
                className="mt-2 w-full rounded-xl bg-[#FAF7F2] px-3 py-1.5 text-xs font-bold text-[#1D1C1A]"
                placeholder="Story Title"
              />
            </div>
            <button
              type="button"
              disabled={creatingVideo || generating}
              onClick={handleMakeVideo}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#F58C56] px-3.5 py-2 text-xs font-extrabold text-white hover:bg-[#e37942] disabled:opacity-60"
            >
              {creatingVideo ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Film className="h-3.5 w-3.5" />}
              Buat Video
            </button>
          </div>

          {/* Gemini Web Visual Testing & Attachment Studio */}
          <div className="mb-3 rounded-2xl border border-[#EFE9E0] bg-[#FFFDF9] p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[#EFE9E0] pb-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-extrabold text-[#1D1C1A]">
                <input
                  type="checkbox"
                  checked={includeStoryImages}
                  onChange={(e) => setIncludeStoryImages(e.target.checked)}
                  className="accent-[#F58C56]"
                />
                <span>Include Story Images When Publishing ({attachedImagesCount} attached)</span>
              </label>

              {attachedImagesCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setActiveDraft((prev) => ({
                      ...prev,
                      posts: (prev?.posts || []).map((item) =>
                        typeof item === 'object' ? { ...item, imageUrl: null } : { content: item, imageUrl: null }
                      ),
                    }));
                    setIncludeStoryImages(false);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-50 px-2.5 py-1 text-[10px] font-bold text-rose-700 hover:bg-rose-100"
                >
                  <Trash2 className="h-3 w-3" />
                  Clear All Images (Text Only)
                </button>
              )}
            </div>

            {includeStoryImages && (
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-2">
                  {referenceCharDataUrl ? (
                    <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-xl border border-[#F58C56]">
                      <img
                        src={referenceCharDataUrl}
                        alt="Storyteller reference"
                        className="h-full w-full object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setReferenceCharDataUrl('');
                          try {
                            localStorage.removeItem('bah_sahabah_ref_char_v1');
                          } catch {}
                        }}
                        aria-label="Clear reference character photo"
                        className="absolute right-0 top-0 rounded-bl-lg bg-black/70 p-0.5 text-white hover:bg-black"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  ) : null}
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-[#FAF7F2] px-3 py-2 text-[11px] font-bold text-[#1D1C1A] hover:bg-[#EFE9E0]">
                    <Upload className="h-3.5 w-3.5 text-[#F58C56]" />
                    <span>{referenceCharDataUrl ? 'Change Mascot Ref' : 'Upload Mascot Ref Photo'}</span>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={handleSelectReferencePhoto}
                      className="hidden"
                    />
                  </label>
                </div>

                <select
                  value={imageBatchLimit}
                  onChange={(e) => setImageBatchLimit(e.target.value)}
                  aria-label="Select visual batch size"
                  className="max-w-full rounded-xl bg-[#FAF7F2] px-2.5 py-2 text-[11px] font-bold text-[#1D1C1A]"
                >
                  <option value="all">
                    All Story Threads ({storyEligibleIndices.length} visuals{promoExcludedCount > 0 ? `, excl. ${promoExcludedCount} promo` : ''})
                  </option>
                  <option value="missing">
                    Missing Story Visuals Only ({missingStoryImagesCount} left)
                  </option>
                  <option value="5">Key Beats: First 5 Story Threads</option>
                  <option value="3">Test: First 3 Story Threads</option>
                  <option value="2">Test: First 2 Story Threads</option>
                  <option value="1">Test: Thread 1 Only</option>
                </select>

                <select
                  value={geminiImageUrlTarget}
                  onChange={(e) => setGeminiImageUrlTarget(e.target.value)}
                  aria-label="Select Gemini Web target URL"
                  className="rounded-xl bg-[#FAF7F2] px-2.5 py-2 text-[11px] font-bold text-[#1D1C1A]"
                >
                  <option value="https://gemini.google.com/app">gemini.google.com/app</option>
                  <option value="https://gemini.google.com/u/1/app?pageId=none&pli=1">
                    gemini.google.com/u/1/app
                  </option>
                </select>
              </div>

              <button
                type="button"
                disabled={generatingImages || generating}
                onClick={() => handleGenerateImagesViaGemini()}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#1E1D1B] px-3.5 py-2 text-xs font-extrabold text-white transition hover:bg-black disabled:opacity-60 sm:w-auto"
              >
                {generatingImages ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#F58C56]" />
                    <span>{imageGenProgress || 'Generating Visuals...'}</span>
                  </>
                ) : (
                  <>
                    <ImageIcon className="h-3.5 w-3.5 text-[#F58C56]" />
                    <span>Generate Story Images via Gemini</span>
                  </>
                )}
              </button>
            </div>
            )}
          </div>

          <div className="max-h-[55vh] space-y-2.5 overflow-y-auto pr-1">
            {(activeDraft.posts || []).map((p, idx) => {
              const content = typeof p === 'string' ? p : String(p?.content || '');
              const imgUrl = typeof p === 'object' ? p?.imageUrl || '' : '';
              const imgPrompt = typeof p === 'object' ? p?.imagePrompt || '' : '';
              const tooLong = content.length > 500;
              const isPromo = isPromoSellingPost(p);
              return (
                <div
                  key={idx}
                  data-testid="sahabah-thread-card"
                  data-is-promo={isPromo ? 'true' : 'false'}
                  className={`rounded-2xl border p-3 ${
                    isPromo
                      ? 'border-[#F58C56]/50 bg-[#FFF9F4]'
                      : 'border-[#EFE9E0] bg-[#FAF7F2]'
                  }`}
                >
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full bg-[#1E1D1B] px-2 py-0.5 text-[10px] font-extrabold text-white">
                        Thread {idx + 1}/{activeDraft.posts.length}
                      </span>
                      {imgUrl && (
                        <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-extrabold text-emerald-800">
                          Image Attached
                        </span>
                      )}
                      {isPromo && (
                        <>
                          <span className="rounded-full bg-[#F58C56] px-2 py-0.5 text-[10px] font-extrabold text-white">
                            Promo Links
                          </span>
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-extrabold text-amber-800">
                            No Auto-Image
                          </span>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`text-[10px] font-bold ${
                          tooLong ? 'text-rose-600' : 'text-[#8C837A]'
                        }`}
                      >
                        {content.length}/500
                      </span>
                      {activeDraft.posts.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setActiveDraft((prev) => ({
                              ...prev,
                              posts: prev.posts.filter((_, i) => i !== idx),
                            }))
                          }
                          className="rounded-lg p-1 text-rose-600 hover:bg-rose-50"
                          title="Remove this thread part"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className={`grid gap-2.5 ${imgUrl ? 'grid-cols-1 sm:grid-cols-[1fr_140px]' : 'grid-cols-1'}`}>
                    <textarea
                      rows={3}
                      value={content}
                      onChange={(e) => {
                        const val = e.target.value;
                        setActiveDraft((prev) => ({
                          ...prev,
                          posts: prev.posts.map((item, i) =>
                            i === idx ? { ...(typeof item === 'object' ? item : {}), content: val } : item
                          ),
                        }));
                      }}
                      className="w-full rounded-xl bg-white p-2.5 text-xs leading-relaxed text-[#1D1C1A] focus:outline-none focus:ring-2 focus:ring-[#F58C56]"
                    />

                    {imgUrl && (
                      <div className="group relative aspect-[4/5] w-32 overflow-hidden rounded-xl border border-[#EFE9E0] bg-white sm:w-full">
                        <img
                          src={imgUrl}
                          alt={`Thread ${idx + 1} visual`}
                          onClick={() => setLightboxImageUrl(imgUrl)}
                          className="h-full w-full cursor-pointer object-cover transition group-hover:scale-[1.02]"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setActiveDraft((prev) => ({
                              ...prev,
                              posts: prev.posts.map((item, i) =>
                                i === idx ? { ...(typeof item === 'object' ? item : { content: item }), imageUrl: null } : item
                              ),
                            }))
                          }
                          className="absolute right-1 top-1 rounded-lg bg-black/70 p-1 text-white hover:bg-rose-600"
                          title="Remove attached image"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {!isPromo ? (
                      <>
                        <button
                          type="button"
                          disabled={generatingImages}
                          onClick={() => handleGenerateImagesViaGemini([idx])}
                          className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[10px] font-bold text-[#1D1C1A] shadow-xs hover:bg-[#FFF0E6] disabled:opacity-50"
                        >
                          <RefreshCw className="h-3 w-3 text-[#F58C56]" />
                          {imgUrl ? 'Regenerate Image' : 'Generate Image'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setExpandedPromptIdx(expandedPromptIdx === idx ? null : idx)}
                          className="rounded-lg bg-white px-2.5 py-1 text-[10px] font-bold text-[#6E655D] hover:bg-[#EFE9E0]"
                        >
                          {expandedPromptIdx === idx ? 'Hide Image Prompt' : 'View / Edit Image Prompt'}
                        </button>
                      </>
                    ) : (
                      <span className="rounded-lg bg-amber-50 px-2.5 py-1 text-[10px] font-bold text-amber-800">
                        Selling/promo thread — auto-excluded from AI story visuals
                      </span>
                    )}
                    <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[10px] font-bold text-[#6E655D] hover:bg-[#EFE9E0]">
                      <Upload className="h-3 w-3" />
                      Upload
                      <input
                        type="file"
                        accept="image/*"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = '';
                          handleManualThreadImageUpload(idx, f);
                        }}
                        className="hidden"
                      />
                    </label>
                  </div>

                  {expandedPromptIdx === idx && (
                    <textarea
                      rows={4}
                      value={imgPrompt}
                      onChange={(e) => {
                        const val = e.target.value;
                        setActiveDraft((prev) => ({
                          ...prev,
                          posts: prev.posts.map((item, i) =>
                            i === idx ? { ...(typeof item === 'object' ? item : { content: item }), imagePrompt: val } : item
                          ),
                        }));
                      }}
                      placeholder="Custom Gemini image prompt for this thread (leave blank to auto-craft from thread story text)..."
                      className="mt-2 w-full rounded-xl border border-[#EFE9E0] bg-white p-2 text-[11px] leading-relaxed text-[#4E463F] focus:outline-none focus:ring-2 focus:ring-[#F58C56]"
                    />
                  )}
                </div>
              );
            })}
          </div>

          {lightboxImageUrl && (
            <div
              className="fixed inset-0 z-[70] flex items-center justify-center bg-black/75 p-4"
              onClick={() => setLightboxImageUrl('')}
            >
              <div className="relative max-h-[90vh] max-w-md overflow-hidden rounded-2xl bg-white p-2 shadow-2xl" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  onClick={() => setLightboxImageUrl('')}
                  className="absolute right-3 top-3 rounded-full bg-black/70 p-1.5 text-white hover:bg-black"
                  aria-label="Close image preview"
                >
                  <X className="h-4 w-4" />
                </button>
                <img src={lightboxImageUrl} alt="Full visual preview" className="max-h-[84vh] w-full rounded-xl object-contain" />
              </div>
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#EFE9E0] pt-3">
            <button
              type="button"
              onClick={() =>
                setActiveDraft((prev) => ({
                  ...prev,
                  posts: [...(prev.posts || []), { content: '' }],
                }))
              }
              className="inline-flex items-center gap-1 rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-bold text-[#1D1C1A] hover:bg-[#EFE9E0]"
            >
              <Plus className="h-3.5 w-3.5" /> Add Thread Part
            </button>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={savingDraft}
                onClick={() => setConfirmSaveOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-2xl bg-[#1E1D1B] px-4 py-2.5 text-xs font-bold text-white hover:bg-black disabled:opacity-60"
              >
                {savingDraft ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                Save Draft Edits
              </button>
              <button
                type="button"
                disabled={Boolean(dripJob?.running) || !activeDraft.posts?.length}
                onClick={() => setConfirmDripOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-2xl bg-emerald-600 px-4 py-2.5 text-xs font-extrabold text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                <Send className="h-3.5 w-3.5" />
                {activeDraft.dripPublishedCount
                  ? `Resume Thread (${activeDraft.dripPublishedCount}/${activeDraft.posts?.length || 0} sent)`
                  : 'Publish Thread (15–45s Drip)'}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Anti-Repeat Sahabah History */}
      {context.history.length > 0 && (
        <section className="rounded-[24px] bg-white p-4 shadow-sm">
          <div className="mb-2 flex items-center justify-between">
            <h4 className="text-xs font-extrabold text-[#1D1C1A]">
              Covered Sahabah History (Auto-Excluded Next Time · {context.history.length})
            </h4>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {context.history.map((h) => (
              <span
                key={h.id}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold ${
                  h.status === 'published'
                    ? 'bg-emerald-50 text-emerald-700'
                    : 'bg-[#FAF7F2] text-[#6E655D]'
                }`}
              >
                {h.status === 'published' && <Check className="h-3 w-3" />}
                {h.sahabah_name} ({h.thread_count}t · {h.promo_placement})
              </span>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
