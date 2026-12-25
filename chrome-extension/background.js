const GEMINI_TARGET_URL = 'https://gemini.google.com/u/1/app?pageId=none&pli=1';

function sendProgress(adminTabId, requestId, stage, message, eventType = 'BAH_GEMINI_STORY_PROGRESS') {
  if (!adminTabId) return;
  chrome.tabs.sendMessage(adminTabId, {
    type: eventType,
    requestId,
    stage,
    message,
  }).catch(() => {});
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function fetchUrlAsDataUrl(url) {
  if (!url) return null;
  if (url.startsWith('data:image/')) return url;
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob || blob.size < 1500) return null;
    const b64 = await blobToBase64(blob);
    const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png';
    return `data:${mime};base64,${b64}`;
  } catch {
    return null;
  }
}

async function waitForTabComplete(tabId, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && tab.status === 'complete') return tab;
    await new Promise((r) => setTimeout(r, 350));
  }
  return null;
}

async function ensureGeminiRunnerReady(tabId) {
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  const checkRes = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () =>
        typeof window.sendPromptToGeminiTab === 'function' &&
        typeof window.generateImageInGeminiTab === 'function',
    })
    .catch(() => null);
  const ready = Boolean(checkRes?.[0]?.result);
  if (!ready) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['gemini_runner.js'],
    });
  }
}

async function runGeminiTwoAgentStory({ adminTabId, requestId, payload }) {
  const targetUrl = payload?.geminiUrl || GEMINI_TARGET_URL;
  sendProgress(adminTabId, requestId, 'opening_gemini', 'Opening fresh Gemini Web chat...');

  // Open a fresh Gemini chat tab so previous conversations do not pollute Sahabah history
  const geminiTab = await chrome.tabs.create({ url: targetUrl, active: true });
  await waitForTabComplete(geminiTab.id, 20000);
  await new Promise((r) => setTimeout(r, 1500));

  // Inject helper script once
  await chrome.scripting.executeScript({
    target: { tabId: geminiTab.id },
    files: ['gemini_runner.js'],
  });

  // Agent 1: Scholar & Hayatus Sahabah Fact-Checker
  await ensureGeminiRunnerReady(geminiTab.id);
  sendProgress(
    adminTabId,
    requestId,
    'agent_1',
    'Agent 1 (Scholar): Selecting rare verified Hayatus Sahabah story...'
  );
  const res1 = await chrome.scripting.executeScript({
    target: { tabId: geminiTab.id },
    func: (prompt) => window.sendPromptToGeminiTab(prompt),
    args: [payload.agent1Prompt],
  });
  const out1 = res1?.[0]?.result;
  if (!out1?.ok) {
    return {
      ok: false,
      needsLogin: Boolean(out1?.needsLogin),
      error: out1?.error || 'Agent 1 failed inside Gemini Web.',
    };
  }

  // Agent 2: Storyteller in chosen voice/persona inside SAME Gemini chat
  await ensureGeminiRunnerReady(geminiTab.id);
  sendProgress(
    adminTabId,
    requestId,
    'agent_2',
    'Agent 2 (Storyteller): Crafting 10-20 natural threads + references + promo...'
  );
  const res2 = await chrome.scripting.executeScript({
    target: { tabId: geminiTab.id },
    func: (prompt) => window.sendPromptToGeminiTab(prompt),
    args: [payload.agent2Prompt],
  });
  const out2 = res2?.[0]?.result;
  if (!out2?.ok) {
    return {
      ok: false,
      error: out2?.error || 'Agent 2 failed inside Gemini Web.',
    };
  }

  // Switch focus cleanly back to Admin tab so user sees Draft immediately
  if (adminTabId) {
    chrome.tabs.update(adminTabId, { active: true }).catch(() => {});
  }

  return {
    ok: true,
    rawOutput: out2.text,
    agent1Summary: out1.text.slice(0, 500),
  };
}

async function runGeminiImagesBatch({ adminTabId, requestId, payload }) {
  const targetUrl = payload?.geminiUrl || 'https://gemini.google.com/app';
  const items = Array.isArray(payload?.items) ? payload.items : [];
  if (items.length === 0) {
    return { ok: false, error: 'No image prompts supplied.' };
  }

  sendProgress(
    adminTabId,
    requestId,
    'opening_gemini',
    `Opening Gemini Web (${targetUrl}) for image testing...`,
    'BAH_GEMINI_IMAGES_PROGRESS'
  );

  const geminiTab = await chrome.tabs.create({ url: targetUrl, active: true });
  await waitForTabComplete(geminiTab.id, 20000);
  await new Promise((r) => setTimeout(r, 1500));

  await chrome.scripting.executeScript({
    target: { tabId: geminiTab.id },
    files: ['gemini_runner.js'],
  });

  const results = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    sendProgress(
      adminTabId,
      requestId,
      'generating_image',
      `Generating visual ${i + 1}/${items.length} (Thread #${item.index + 1}) on Gemini Web...`,
      'BAH_GEMINI_IMAGES_PROGRESS'
    );

    const refToAttach = i === 0 ? payload?.referenceDataUrl || null : null;
    await ensureGeminiRunnerReady(geminiTab.id);
    const execRes = await chrome.scripting.executeScript({
      target: { tabId: geminiTab.id },
      func: (prompt, refUrl) => window.generateImageInGeminiTab(prompt, refUrl),
      args: [item.prompt, refToAttach],
    });

    const out = execRes?.[0]?.result;
    if (!out?.ok) {
      results.push({
        index: item.index,
        ok: false,
        needsLogin: Boolean(out?.needsLogin),
        error: out?.error || `Failed generating image for Thread #${item.index + 1}`,
      });
      if (out?.needsLogin) break;
      continue;
    }

    let finalDataUrl = out.dataUrl || null;
    if (!finalDataUrl && out.imageUrl) {
      finalDataUrl = await fetchUrlAsDataUrl(out.imageUrl);
    }

    if (!finalDataUrl) {
      results.push({
        index: item.index,
        ok: false,
        error: `Image appeared on Gemini for Thread #${item.index + 1} but download failed.`,
      });
      continue;
    }

    results.push({
      index: item.index,
      ok: true,
      dataUrl: finalDataUrl,
    });
  }

  if (adminTabId) {
    chrome.tabs.update(adminTabId, { active: true }).catch(() => {});
  }

  const successCount = results.filter((r) => r.ok).length;
  return {
    ok: successCount > 0,
    images: results,
    error:
      successCount === 0
        ? results[0]?.error || 'No images could be generated or downloaded from Gemini Web.'
        : undefined,
  };
}

const FLOW_CLIP_TIMEOUT_MS = 6 * 60 * 1000;

async function flowStep(tabId, step, arg = null) {
  await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['flow_runner.js'] });
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (s, a) => window.__bahFlow(s, a),
    args: [step, arg],
  });
  if (!res?.result?.ok) throw new Error(res?.result?.error || 'Google Flow tidak memberi respons.');
  return res.result.value;
}

// One clip per request: the admin page saves each clip before it asks for (and pays for) the next.
async function runFlowClip({ adminTabId, requestId, payload }) {
  const { projectUrl, dataUrl, name, prompt } = payload;
  const progress = (message) =>
    sendProgress(adminTabId, requestId, 'flow_clip', message, 'BAH_FLOW_CLIP_PROGRESS');

  progress('Membuka Google Flow...');
  let [tab] = projectUrl ? await chrome.tabs.query({ url: `${projectUrl}*` }) : [];
  // Flow does not draw results in a hidden tab
  if (tab) await chrome.tabs.update(tab.id, { active: true });
  else tab = await chrome.tabs.create({ url: projectUrl || 'https://flow.google.com/', active: true });
  await waitForTabComplete(tab.id, 30000);
  if (!projectUrl) await flowStep(tab.id, 'newProject');
  const flowUrl = (await chrome.tabs.get(tab.id)).url.split(/[?#]/)[0];

  progress('Memasukkan gambar, prompt dan tetapan 10 kredit...');
  const before = await flowStep(tab.id, 'prepare', { dataUrl, name, prompt });
  await flowStep(tab.id, 'generate');

  const spent = 'Kredit mungkin dah dipakai: semak projek dalam Flow dan muat naik klip itu secara manual kalau dah siap.';
  const start = Date.now();
  let nudged = false;
  while (Date.now() - start < FLOW_CLIP_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 5000));
    const state = await flowStep(tab.id, 'poll', before);
    if (state.failed) throw new Error(state.failed);
    if (state.url) {
      progress('Memuat turun klip...');
      const res = await fetch(state.url, { credentials: 'include' });
      const blob = await res.blob();
      if (!res.ok || blob.type !== 'video/mp4') throw new Error(`Klip siap tetapi gagal dimuat turun (${res.status}). ${spent}`);
      return { ok: true, projectUrl: flowUrl, dataUrl: `data:video/mp4;base64,${await blobToBase64(blob)}` };
    }
    progress(`Google Flow sedang menjana klip... ${state.pct}`);
    if (!nudged && Date.now() - start > FLOW_CLIP_TIMEOUT_MS / 2) {
      nudged = true;
      await chrome.tabs.update(tab.id, { active: true });
    }
  }
  throw new Error(`Google Flow mengambil masa terlalu lama. ${spent}`);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== 'BAH_FLOW_CLIP_START') return false;
  const adminTabId = sender.tab.id;
  const { requestId, payload } = msg;
  sendResponse({ accepted: true, requestId });
  runFlowClip({ adminTabId, requestId, payload })
    .catch((err) => ({ ok: false, error: err.message }))
    .then(async (result) => {
      if (payload.isLast || !result.ok) await chrome.tabs.update(adminTabId, { active: true });
      await chrome.tabs.sendMessage(adminTabId, { type: 'BAH_FLOW_CLIP_RESULT', requestId, ...result });
    })
    .catch(() => {});
  return false;
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || (msg.type !== 'BAH_GEMINI_STORY_START' && msg.type !== 'BAH_GEMINI_IMAGES_START')) {
    return false;
  }
  const adminTabId = sender?.tab?.id || null;
  const requestId = msg.requestId;
  const isImages = msg.type === 'BAH_GEMINI_IMAGES_START';
  const progressType = isImages ? 'BAH_GEMINI_IMAGES_PROGRESS' : 'BAH_GEMINI_STORY_PROGRESS';
  const resultType = isImages ? 'BAH_GEMINI_IMAGES_RESULT' : 'BAH_GEMINI_STORY_RESULT';

  // Acknowledge immediately so MV3 sendResponse channel never times out during 1-3+ min Gemini streaming
  sendResponse({ accepted: true, requestId });

  const keepAlive = setInterval(() => {
    if (adminTabId) {
      sendProgress(
        adminTabId,
        requestId,
        'working',
        isImages
          ? 'Gemini Web is generating & downloading your story visuals...'
          : 'Gemini Web is still crafting your story...',
        progressType
      );
    }
  }, 15000);

  const runner = isImages
    ? runGeminiImagesBatch({ adminTabId, requestId, payload: msg.payload || {} })
    : runGeminiTwoAgentStory({ adminTabId, requestId, payload: msg.payload || {} });

  runner
    .then((result) => {
      clearInterval(keepAlive);
      if (adminTabId) {
        chrome.tabs
          .sendMessage(adminTabId, {
            type: resultType,
            requestId,
            ...(result || { ok: false, error: 'Empty response from Gemini.' }),
          })
          .catch(() => {});
      }
    })
    .catch((err) => {
      clearInterval(keepAlive);
      if (adminTabId) {
        chrome.tabs
          .sendMessage(adminTabId, {
            type: resultType,
            requestId,
            ok: false,
            error: err?.message || 'Unexpected Gemini bridge error.',
          })
          .catch(() => {});
      }
    });

  return false;
});
