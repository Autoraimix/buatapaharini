(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cleanText = (s) => String(s || '').trim();

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      parseFloat(style.opacity || '1') <= 0.02
    ) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled || btn.hasAttribute('disabled')) return false;
    if (String(btn.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return false;
    const cls = String(btn.className || '').toLowerCase();
    if (cls.includes('mat-mdc-button-disabled') || /\bdisabled\b/.test(cls)) return false;
    const style = window.getComputedStyle(btn);
    if (style.pointerEvents === 'none') return false;
    return true;
  }

  function findPromptInput() {
    return (
      document.querySelector('rich-textarea div.ql-editor[contenteditable="true"]') ||
      document.querySelector('div.ql-editor[contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"][role="textbox"]') ||
      document.querySelector('textarea')
    );
  }

  function getComposerContainer(inputEl) {
    if (!inputEl) return null;
    let cur = inputEl.parentElement;
    let best = null;
    const vh = window.innerHeight || 0;
    for (let depth = 0; cur && depth < 10; depth++) {
      if (cur === document.body || cur === document.documentElement) break;
      if (
        cur.querySelector(
          'model-response, [data-message-author-role="model"], user-query, [data-message-author-role="user"]'
        )
      ) {
        break;
      }
      const rect = cur.getBoundingClientRect();
      if (vh > 0 && rect.height > vh * 0.75) break;
      if (cur.querySelector('button, [role="button"]')) {
        best = cur;
      }
      cur = cur.parentElement;
    }
    return best;
  }

  function getButtonMeta(btn) {
    const aria = String(btn.getAttribute('aria-label') || '');
    const tooltip = String(
      btn.getAttribute('mattooltip') || btn.getAttribute('data-tooltip') || ''
    );
    const title = String(btn.getAttribute('title') || '');
    const testId = String(
      btn.getAttribute('data-testid') || btn.getAttribute('data-test-id') || ''
    );
    const cls = String(btn.className || '');
    const parentCls = String(btn.parentElement?.className || '');
    const text = cleanText(btn.innerText || btn.textContent || '');
    const iconTokens = [];
    for (const iconEl of btn.querySelectorAll(
      'mat-icon, [fonticon], [data-mat-icon-name], .google-symbols, .material-icons, .google-material-icons'
    )) {
      for (const raw of [
        iconEl.getAttribute('fonticon'),
        iconEl.getAttribute('data-mat-icon-name'),
        iconEl.textContent,
      ]) {
        const tok = cleanText(raw).toLowerCase();
        if (tok) iconTokens.push(tok);
      }
    }
    const combinedLabels = `${aria} ${tooltip} ${title} ${testId}`.trim();
    return {
      aria,
      tooltip,
      title,
      testId,
      cls,
      parentCls,
      text,
      iconTokens,
      combinedLabels,
    };
  }

  function isStopButtonEl(btn) {
    if (!btn || !isElementVisible(btn)) return false;
    const { combinedLabels, cls, iconTokens } = getButtonMeta(btn);
    if (/\bstop\b|henti|cancel generation/i.test(`${combinedLabels} ${cls}`)) return true;
    const stopIcon = btn.querySelector('.stop-icon, [class*="stop-icon"]');
    if (stopIcon && isElementVisible(stopIcon)) return true;
    return iconTokens.some((tok) => tok === 'stop' || tok === 'stop_circle' || tok === 'square');
  }

  function findComposerStopButton(inputEl) {
    const composer = getComposerContainer(inputEl);
    if (composer) {
      for (const btn of composer.querySelectorAll('button, [role="button"]')) {
        if (isStopButtonEl(btn)) return btn;
      }
    }
    const globalStop = document.querySelectorAll(
      'button[aria-label*="Stop" i], button[mattooltip*="Stop" i], [data-testid="stop-button"], button.stop-button'
    );
    for (const btn of globalStop) {
      if (isElementVisible(btn)) return btn;
    }
    return null;
  }

  function isNonSubmitComposerButton(btn) {
    if (isStopButtonEl(btn)) return true;
    const { combinedLabels, cls, text, iconTokens } = getButtonMeta(btn);
    const hasIcon = (list) => iconTokens.some((tok) => list.includes(tok));

    // Microphone / Voice / Live
    if (
      /\b(mic|microphone|voice|speech|dictate|live|audio|suara|mikrofon)\b/i.test(
        `${combinedLabels} ${cls}`
      ) ||
      hasIcon(['mic', 'mic_none', 'graphic_eq', 'waveform'])
    ) {
      return true;
    }

    // Add / Upload / Tools / Plus
    if (
      /\b(add|upload|attach|file|image|photo|drive|camera|plus|tool|canvas|research|import|insert|tambah|muat naik)\b/i.test(
        combinedLabels
      ) ||
      hasIcon(['add', 'add_circle', 'attach_file', 'upload', 'tune']) ||
      text === '+'
    ) {
      return true;
    }

    // Expand / Collapse editor
    if (
      /\b(expand|collapse|fullscreen|maximize|minimize|resize)\b/i.test(
        `${combinedLabels} ${cls}`
      ) ||
      hasIcon(['open_in_full', 'close_fullscreen', 'fullscreen', 'unfold_more'])
    ) {
      return true;
    }

    // Model / Mode picker dropdown (e.g. "Neon")
    const hasPopup = String(btn.getAttribute('aria-haspopup') || '').toLowerCase();
    if (
      ['menu', 'listbox', 'true', 'dialog'].includes(hasPopup) ||
      /\b(model|mode|picker|switch model|select model|neon|flash|pro|thinking)\b/i.test(
        combinedLabels
      ) ||
      hasIcon(['arrow_drop_down', 'expand_more', 'keyboard_arrow_down']) ||
      /^(neon|flash|pro|2\.5|2\.0|1\.5|fast|thinking|deep)\b/i.test(text)
    ) {
      return true;
    }

    // Response / Chrome UI buttons
    if (
      /\b(feedback|thumb|like|dislike|copy|share|export|modify|more|menu|settings|history|new chat|sidebar)\b/i.test(
        combinedLabels
      )
    ) {
      return true;
    }

    return false;
  }

  function scoreSubmitCandidate(btn, composer, composerRect, hasPromptText) {
    if (!isElementVisible(btn) || !isButtonEnabled(btn)) return 0;
    if (isNonSubmitComposerButton(btn)) return 0;

    const { aria, tooltip, title, testId, cls, parentCls, text, iconTokens } = getButtonMeta(btn);
    const labelText = `${aria} ${tooltip} ${title}`;

    if (
      btn.matches(
        'button.send-button, button.submit-button, button.submit, .send-button-container button'
      ) ||
      /send-button|submit-button|send-button-container/i.test(`${cls} ${parentCls}`) ||
      /\b(send|submit)\b/i.test(testId)
    ) {
      return 100;
    }

    if (
      /\b(send|submit|run prompt|ask gemini|hantar|kirim)\b/i.test(labelText) &&
      !/feedback/i.test(labelText)
    ) {
      return 90;
    }

    if (
      iconTokens.some((tok) =>
        ['arrow_upward', 'arrow_upward_alt', 'send', 'north', 'near_me'].includes(tok)
      )
    ) {
      return 80;
    }

    if (composer && String(btn.getAttribute('type') || '').toLowerCase() === 'submit') {
      return 70;
    }

    if (composer && composerRect && hasPromptText) {
      const noMultiWordLabel = text.length === 0 || (!/\s/.test(text) && text.length <= 24);
      if (noMultiWordLabel) {
        const r = btn.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const inRightHalf = cx > composerRect.left + composerRect.width * 0.55;
        const inBottomBar =
          composerRect.height < 70 || cy >= composerRect.top + composerRect.height * 0.45;
        if (inRightHalf && inBottomBar) {
          return 50;
        }
      }
    }

    return 0;
  }

  function findComposerSubmitButton(inputEl, hasPromptText = true) {
    const composer = getComposerContainer(inputEl);
    const composerRect = composer ? composer.getBoundingClientRect() : null;
    const candidates = [];

    if (composer) {
      for (const btn of composer.querySelectorAll('button, [role="button"]')) {
        const score = scoreSubmitCandidate(btn, composer, composerRect, hasPromptText);
        if (score > 0) {
          candidates.push({ btn, score, right: btn.getBoundingClientRect().right });
        }
      }
    } else {
      // Document fallback restricted to high-confidence Tiers 1-2
      for (const btn of document.querySelectorAll('button, [role="button"]')) {
        const score = scoreSubmitCandidate(btn, null, null, hasPromptText);
        if (score >= 90) {
          candidates.push({ btn, score, right: btn.getBoundingClientRect().right });
        }
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score || b.right - a.right);
    return candidates[0].btn;
  }

  function isInsideThoughts(el, root) {
    let cur = el;
    while (cur && cur !== root) {
      const tag = String(cur.tagName || '').toLowerCase();
      const cls = String(cur.className || '').toLowerCase();
      const testId = String(
        cur.getAttribute?.('data-test-id') || cur.getAttribute?.('data-testid') || ''
      ).toLowerCase();
      if (
        tag === 'model-thoughts' ||
        tag.includes('thought') ||
        /\bthought(s)?\b|thinking-process|thoughts-content|thoughts-container/.test(cls) ||
        testId.includes('thought')
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function extractAnswerTextFromContainer(container) {
    if (!container) return '';

    // 1. Prefer <message-content> (explicitly excluding <model-thoughts>)
    const msgContents = [...container.querySelectorAll('message-content')].filter(
      (el) => !isInsideThoughts(el, container)
    );
    let answerRoots = msgContents;

    // 2. Fallback to .markdown / .model-response-text outside <model-thoughts>
    if (answerRoots.length === 0) {
      const rawNodes = [
        ...container.querySelectorAll('.markdown, .model-response-text'),
      ].filter((el) => !isInsideThoughts(el, container));
      // Keep top-level matches only so nested nodes are not duplicated
      answerRoots = rawNodes.filter(
        (el) => !rawNodes.some((other) => other !== el && other.contains(el))
      );
    }

    // If thoughts exist but the actual answer node has not rendered yet, return empty so we keep waiting
    if (answerRoots.length === 0) {
      const hasThoughts = Boolean(
        container.querySelector(
          'model-thoughts, [class*="thought"], [data-test-id*="thought"], [data-testid*="thought"]'
        )
      );
      if (hasThoughts) return '';
      return cleanText(container.innerText);
    }

    // If Gemini rendered a JSON <code-block> containing our story payload, read raw code textContent cleanly
    for (const root of answerRoots) {
      const codeBlocks = [...root.querySelectorAll('pre code, code-block code, pre')].filter(
        (el) => !isInsideThoughts(el, container)
      );
      for (const codeEl of codeBlocks) {
        const rawCode = cleanText(codeEl.textContent);
        if (
          rawCode.length >= 40 &&
          /[\{\[]/.test(rawCode) &&
          /"(?:posts|threads|sahabahName|content)"\s*:/i.test(rawCode)
        ) {
          return rawCode;
        }
      }
    }

    const parts = answerRoots
      .map((root) => {
        const md = root.querySelector('.markdown');
        const target = md && !isInsideThoughts(md, container) ? md : root;
        return cleanText(target.innerText);
      })
      .filter(Boolean);

    return cleanText(parts.join('\n\n'));
  }

  function isTransientThinkingText(text) {
    const t = cleanText(text);
    if (!t || t.length > 140) return false;
    return /^(?:show thinking|hide thinking|thinking\.{0,3}|just a second\.{0,3}|analyzing\.{0,3}|loading\.{0,3}|generating\.{0,3}|working on it\.{0,3}|sedang berfikir\.{0,3}|menjana\.{0,3})$/i.test(
      t
    );
  }

  function hasActiveResponseSpinner(container) {
    if (!container) return false;
    if (String(container.getAttribute('aria-busy') || '').toLowerCase() === 'true') return true;
    const busyNodes = container.querySelectorAll(
      '[aria-busy="true"], mat-progress-spinner, [role="progressbar"], .loading-indicator, .avatar_spinner_animation, [class*="thought-spinner"], [class*="thinking-indicator"]'
    );
    for (const node of busyNodes) {
      if (isElementVisible(node)) return true;
    }
    return false;
  }

  function hasResponseActionBar(container) {
    if (!container) return false;
    const candidates = container.querySelectorAll(
      'message-actions, [data-test-id*="copy"], [data-testid*="copy"], button[aria-label*="Copy" i], button[mattooltip*="Copy" i], button[aria-label*="Good response" i], button[aria-label*="Salin" i]'
    );
    for (const el of candidates) {
      if (el.closest('code-block, .code-block, pre')) continue;
      if (isElementVisible(el)) return true;
    }
    return false;
  }

  function looksLikeIncompleteJson(text) {
    const t = cleanText(text);
    if (!t) return false;
    const startIdx = t.indexOf('{');
    if (startIdx === -1) return false;
    const looksStructured =
      t.startsWith('{') ||
      t.startsWith('```') ||
      /"(?:posts|threads|sahabahName)"\s*:/i.test(t);
    if (!looksStructured) return false;

    let braceDepth = 0;
    let bracketDepth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < t.length; i++) {
      const ch = t[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
    }
    return inString || braceDepth > 0 || bracketDepth > 0;
  }

  function getTurnResponses() {
    const containers = [
      ...document.querySelectorAll('model-response, [data-message-author-role="model"]'),
    ];
    if (containers.length > 0) {
      return containers.map((c) => ({
        container: c,
        text: extractAnswerTextFromContainer(c),
      }));
    }
    return [...document.querySelectorAll('.model-response-text')]
      .filter((el) => !isInsideThoughts(el, document.body))
      .map((el) => ({
        container: el,
        text: cleanText(el.innerText),
      }));
  }

  function getUserQueries() {
    return [
      ...document.querySelectorAll(
        'user-query, [data-message-author-role="user"], .user-query-container'
      ),
    ];
  }

  function getEditorText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      return cleanText(el.value);
    }
    return cleanText(el.innerText);
  }

  function fillComposerInput(inputEl, promptText) {
    inputEl.focus();
    if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
      const proto =
        inputEl.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement?.prototype
          : window.HTMLInputElement?.prototype;
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (descriptor?.set) {
        descriptor.set.call(inputEl, promptText);
      } else {
        inputEl.value = promptText;
      }
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }

    let insertedOk = false;
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      sel.removeAllRanges();
      sel.addRange(range);
      insertedOk = document.execCommand('insertText', false, promptText);
    } catch {
      insertedOk = false;
    }

    const minExpected = Math.min(10, cleanText(promptText).length);
    if (!insertedOk || getEditorText(inputEl).length < minExpected) {
      inputEl.replaceChildren();
      const lines = String(promptText || '').split(/\r?\n/);
      for (const line of lines) {
        const p = document.createElement('p');
        if (line.length === 0) {
          p.appendChild(document.createElement('br'));
        } else {
          p.textContent = line;
        }
        inputEl.appendChild(p);
      }
    }
    inputEl.classList.remove('ql-blank');

    try {
      inputEl.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: 'insertText',
          data: promptText,
        })
      );
    } catch {
      // Ignore if InputEvent constructor rejects options
    }
    inputEl.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertText',
        data: promptText,
      })
    );
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function clickSubmitButton(sendBtn, usePointerSequence) {
    if (!sendBtn) return;
    sendBtn.focus?.();
    if (usePointerSequence) {
      const evInit = { bubbles: true, cancelable: true, composed: true, button: 0 };
      for (const type of ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        const Ctor = type.startsWith('pointer') && typeof PointerEvent === 'function'
          ? PointerEvent
          : MouseEvent;
        sendBtn.dispatchEvent(new Ctor(type, evInit));
      }
    }
    sendBtn.click();
  }

  async function submitComposerPrompt(inputEl, promptText, { prevRespCount, prevUserCount }) {
    const hasSubmitted = () => {
      const liveInput = findPromptInput() || inputEl;
      if (findComposerStopButton(liveInput)) return true;
      if (getTurnResponses().length > prevRespCount) return true;
      if (getUserQueries().length > prevUserCount) return true;
      if (liveInput && liveInput.isConnected) {
        const txt = getEditorText(liveInput);
        if (txt.length === 0 || liveInput.classList.contains('ql-blank')) return true;
      }
      return false;
    };

    const submitDeadline = Date.now() + 15000;
    let attempt = 0;

    await sleep(450);
    if (hasSubmitted()) return { ok: true };

    while (Date.now() < submitDeadline && attempt < 12) {
      attempt++;
      const liveInput = findPromptInput() || inputEl;
      if (hasSubmitted()) return { ok: true };

      const sendBtn = findComposerSubmitButton(liveInput, true);
      if (sendBtn) {
        clickSubmitButton(sendBtn, attempt > 1);

        const pollEnd = Date.now() + 1200;
        while (Date.now() < pollEnd) {
          await sleep(200);
          if (hasSubmitted()) return { ok: true };
        }
      } else {
        await sleep(300);
      }

      if (hasSubmitted()) return { ok: true };

      // Re-verify editor still holds prompt text and trigger Angular/Quill listeners
      const currentInput = findPromptInput() || liveInput;
      if (currentInput && getEditorText(currentInput).length === 0 && !hasSubmitted()) {
        fillComposerInput(currentInput, promptText);
      } else if (currentInput) {
        currentInput.focus();
        currentInput.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            composed: true,
            inputType: 'insertText',
            data: promptText,
          })
        );
      }

      if (attempt >= 4) {
        const form = (findComposerSubmitButton(currentInput, true) || currentInput)?.closest?.('form');
        if (form?.requestSubmit) {
          try {
            form.requestSubmit();
          } catch {
            // Ignore form requestSubmit errors
          }
        } else if (currentInput) {
          for (const evType of ['keydown', 'keypress', 'keyup']) {
            currentInput.dispatchEvent(
              new KeyboardEvent(evType, {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
              })
            );
          }
        }
      }
    }

    if (hasSubmitted()) return { ok: true };
    return {
      ok: false,
      error:
        'Could not click the Submit button on Gemini Web. Make sure Gemini finished loading and reload the Chrome extension.',
    };
  }

  async function waitUntilNotStreaming(inputEl, maxMs = 12000) {
    const start = Date.now();
    while (Date.now() - start < maxMs) {
      if (!findComposerStopButton(findPromptInput() || inputEl)) return;
      await sleep(300);
    }
  }

  async function sendPromptToGeminiTab(promptText) {
    const href = location.href.toLowerCase();
    const bodySnippet = (document.body?.innerText || '').slice(0, 1200).toLowerCase();
    if (
      href.includes('accounts.google.com') ||
      (bodySnippet.includes('sign in') && !document.querySelector('[contenteditable="true"]'))
    ) {
      return {
        ok: false,
        needsLogin: true,
        error: 'Please sign in to your Google account in Gemini (gemini.google.com/u/1/app) first.',
      };
    }

    let inputEl = null;
    for (let i = 0; i < 30; i++) {
      inputEl = findPromptInput();
      if (inputEl) break;
      await sleep(500);
    }
    if (!inputEl) {
      return {
        ok: false,
        error: 'Could not locate the prompt box on Gemini Web. Make sure Gemini finished loading.',
      };
    }

    await waitUntilNotStreaming(inputEl, 12000);
    inputEl = findPromptInput() || inputEl;

    const prevTurns = getTurnResponses();
    const prevCount = prevTurns.length;
    const prevLastText = prevCount > 0 ? prevTurns[prevCount - 1].text : '';
    const prevUserCount = getUserQueries().length;

    fillComposerInput(inputEl, promptText);

    const submitRes = await submitComposerPrompt(inputEl, promptText, {
      prevRespCount: prevCount,
      prevUserCount,
    });
    if (!submitRes.ok) {
      return submitRes;
    }

    // Wait for Gemini response to appear and finish streaming (up to 180s for thinking models)
    const deadline = Date.now() + 180000;
    let lastSeenText = '';
    let stableTicks = 0;

    while (Date.now() < deadline) {
      await sleep(800);
      const list = getTurnResponses();
      if (list.length === 0) continue;

      // Require a brand-new response turn when previous turns exist so Agent 2 never grabs Agent 1's turn
      const isNewTurn = list.length > prevCount;
      if (!isNewTurn) continue;

      const latest = list[list.length - 1];
      const currentText = latest.text;
      if (!currentText || currentText.length < 20 || isTransientThinkingText(currentText)) {
        stableTicks = 0;
        continue;
      }

      const stopBtn = findComposerStopButton(findPromptInput() || inputEl);
      const stillGenerating = Boolean(stopBtn) || hasActiveResponseSpinner(latest.container);

      if (currentText === lastSeenText && !stillGenerating) {
        stableTicks++;
        const incompleteJson = looksLikeIncompleteJson(currentText);
        const actionBarReady = hasResponseActionBar(latest.container);
        const requiredTicks = incompleteJson ? 12 : actionBarReady ? 3 : 5;
        if (stableTicks >= requiredTicks) {
          return { ok: true, text: currentText };
        }
      } else {
        lastSeenText = currentText;
        stableTicks = 0;
      }
    }

    if (lastSeenText.length > 40) {
      return { ok: true, text: lastSeenText };
    }
    return { ok: false, error: 'Timed out waiting for Gemini Web response.' };
  }

  window.sendPromptToGeminiTab = sendPromptToGeminiTab;

  async function dataUrlToFile(dataUrl, filename = 'storyteller-reference.png') {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    const ext = blob.type.includes('jpeg') || blob.type.includes('jpg') ? 'jpg' : 'png';
    return new File([blob], filename.replace(/\.\w+$/, `.${ext}`), {
      type: blob.type || 'image/png',
    });
  }

  async function attachReferenceImageToGemini(inputEl, referenceDataUrl) {
    if (!referenceDataUrl || !inputEl) return false;
    try {
      const file = await dataUrlToFile(referenceDataUrl);

      const dt = new DataTransfer();
      dt.items.add(file);
      inputEl.focus();
      const pasteEv = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      inputEl.dispatchEvent(pasteEv);
      await sleep(1200);

      if (document.querySelector('img[src^="blob:"], .file-preview, [data-testid*="preview"]')) {
        return true;
      }

      const fileInput = document.querySelector('input[type="file"]');
      if (fileInput) {
        const dt2 = new DataTransfer();
        dt2.items.add(file);
        fileInput.files = dt2.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(1200);
        return true;
      }
    } catch {
      // Proceed even if reference upload fails — text prompt carries complete character description
    }
    return false;
  }

  async function blobOrImageToDataUrl(imgEl) {
    const src = imgEl?.currentSrc || imgEl?.src || '';
    if (!src) return null;
    if (src.startsWith('data:image/')) return src;

    try {
      const res = await fetch(src, { credentials: 'include' });
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 1500 && blob.type.startsWith('image/')) {
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(blob);
          });
        }
      }
    } catch {
      // Ignore CORS failure — background script with host_permissions will fetch src directly
    }
    return null;
  }

  async function generateImageInGeminiTab(promptText, referenceDataUrl = null) {
    const href = location.href.toLowerCase();
    const bodySnippet = (document.body?.innerText || '').slice(0, 1200).toLowerCase();
    if (
      href.includes('accounts.google.com') ||
      (bodySnippet.includes('sign in') && !document.querySelector('[contenteditable="true"]'))
    ) {
      return {
        ok: false,
        needsLogin: true,
        error: 'Please sign in to your Google account in Gemini (gemini.google.com/app) first.',
      };
    }

    let inputEl = null;
    for (let i = 0; i < 30; i++) {
      inputEl = findPromptInput();
      if (inputEl) break;
      await sleep(500);
    }
    if (!inputEl) {
      return {
        ok: false,
        error: 'Could not locate the prompt box on Gemini Web.',
      };
    }

    await waitUntilNotStreaming(inputEl, 12000);
    inputEl = findPromptInput() || inputEl;

    const getModelResponses = () => [
      ...document.querySelectorAll('model-response, [data-message-author-role="model"]'),
    ];
    const getLargeImages = () =>
      [...document.querySelectorAll('model-response img, [data-message-author-role="model"] img')].filter(
        (img) => {
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          const src = String(img.src || '');
          return w >= 220 && h >= 220 && !src.includes('avatar') && !src.includes('profile');
        }
      );

    const prevResponseCount = getModelResponses().length;
    const prevUserCount = getUserQueries().length;
    const prevImageSrcs = new Set(getLargeImages().map((img) => img.currentSrc || img.src));

    if (referenceDataUrl) {
      await attachReferenceImageToGemini(inputEl, referenceDataUrl);
    }

    fillComposerInput(inputEl, promptText);

    const submitRes = await submitComposerPrompt(inputEl, promptText, {
      prevRespCount: prevResponseCount,
      prevUserCount,
    });
    if (!submitRes.ok) {
      return submitRes;
    }

    // Wait up to 120s for a new generated image to render & stabilize
    const deadline = Date.now() + 120000;
    let textStableTicks = 0;
    let lastSeenText = '';

    while (Date.now() < deadline) {
      await sleep(1000);
      const stopBtn = findComposerStopButton(findPromptInput() || inputEl);

      const freshImgs = getLargeImages().filter((img) => {
        const src = img.currentSrc || img.src || '';
        return src && !prevImageSrcs.has(src) && img.complete && img.naturalWidth >= 256;
      });

      if (freshImgs.length > 0 && !stopBtn) {
        await sleep(1200);
        const settledImgs = getLargeImages().filter((img) => {
          const src = img.currentSrc || img.src || '';
          return src && !prevImageSrcs.has(src) && img.complete && img.naturalWidth >= 256;
        });
        const targetImg =
          settledImgs[settledImgs.length - 1] || freshImgs[freshImgs.length - 1];
        const imageUrl = targetImg.currentSrc || targetImg.src || '';
        const dataUrl = await blobOrImageToDataUrl(targetImg);
        return {
          ok: true,
          imageUrl,
          dataUrl,
        };
      }

      const responses = getModelResponses();
      if (responses.length > prevResponseCount && !stopBtn) {
        const latestResp = responses[responses.length - 1];
        const hasLoadingSpinner = Boolean(
          latestResp.querySelector(
            'mat-progress-spinner, [role="progressbar"], .loading-indicator, .image-loader, [class*="loading"]'
          )
        );
        const latestText = cleanText(latestResp.innerText);
        const isTransientStatusText =
          latestText.length < 160 &&
          /\b(creating|generating|making|loading|rendering|working on|menjana|sedang)\b/i.test(
            latestText
          );

        if (hasLoadingSpinner || isTransientStatusText) {
          textStableTicks = 0;
        } else if (latestText && latestText === lastSeenText) {
          textStableTicks++;
          if (textStableTicks >= 10 && freshImgs.length === 0) {
            return {
              ok: false,
              error: `Gemini answered with text instead of an image: "${latestText.slice(0, 140)}"`,
            };
          }
        } else {
          lastSeenText = latestText;
          textStableTicks = 0;
        }
      }
    }

    return { ok: false, error: 'Timed out waiting for Gemini Web image generation.' };
  }

  window.generateImageInGeminiTab = generateImageInGeminiTab;
})();
