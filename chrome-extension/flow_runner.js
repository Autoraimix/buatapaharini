// Runs in the page's MAIN world on flow.google.com: one paper-craft still in, one Veo clip out.
(() => {
  const MAX_CREDITS_PER_CLIP = 10;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const labelOf = (el) =>
    `${el.getAttribute('aria-label') || ''} ${el.innerText || ''}`.replace(/\s+/g, ' ').trim();
  const isVisible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const find = (re) =>
    [
      ...document.querySelectorAll(
        'button, [role="button"], [role="tab"], [role="radio"], [role="option"], [role^="menuitem"], [role="combobox"]'
      ),
    ].find((el) => isVisible(el) && re.test(labelOf(el)));

  async function waitFor(fn, what, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(250);
    }
    throw new Error(`Google Flow: ${what} tidak dijumpai. Mungkin UI Flow dah berubah atau perlu log masuk.`);
  }

  function press(el) {
    const init = { bubbles: true, cancelable: true, composed: true, button: 0, pointerId: 1, isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
    el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', init));
    el.dispatchEvent(new MouseEvent('mouseup', init));
    el.click();
  }

  const creditCost = () => document.body.innerText.match(/will use\s+([\d,]+)\s+credits?/i)?.[1];
  const settingsChip = () => find(/^Settings trigger/);

  async function newProject() {
    press(await waitFor(() => find(/New project$/), 'butang New project', 30000));
    await waitFor(() => location.pathname.startsWith('/project/'), 'projek baharu', 30000);
  }

  async function configure() {
    const agent = await waitFor(() => find(/^Flow Agent/), 'kotak prompt', 30000);
    if (!settingsChip()) press(agent);
    if (!creditCost()) {
      press(await waitFor(settingsChip, 'butang tetapan model'));
      await waitFor(creditCost, 'panel tetapan');
    }
    for (const [re, what] of [
      [/(^|\s)Video$/, 'tab Video'],
      [/(^|\s)Frames$/, 'tab Frames'],
      [/(^|\s)9:16$/, 'nisbah 9:16'],
    ]) {
      press(await waitFor(() => find(re), what));
      await sleep(500);
    }
    if (!find(/Veo 3\.1 - Lite/)) {
      press(await waitFor(() => find(/(Omni|Veo).*arrow_drop_down$/), 'senarai model'));
      press(await waitFor(() => find(/Veo 3\.1 - Lite/), 'model Veo 3.1 Lite'));
      await sleep(600);
    }
    press(await waitFor(() => find(/^x1$/), 'pilihan x1'));
    await sleep(600);
    if (!/Video.*\b8s\b.*9_16.*x1$/.test(labelOf(settingsChip()))) {
      throw new Error(`Google Flow: tetapan tidak ikut 9:16, 8s, x1 (${labelOf(settingsChip())}).`);
    }
    const cost = creditCost();
    if (!(Number(cost) <= MAX_CREDITS_PER_CLIP)) {
      throw new Error(`Google Flow mahu guna ${cost || '?'} kredit (had ${MAX_CREDITS_PER_CLIP}). Dihentikan sebelum generate.`);
    }
  }

  async function attachStartFrame(dataUrl, name) {
    const blob = await (await fetch(dataUrl)).blob();
    press(await waitFor(() => find(/^Start$/), 'slot Start'));
    // Flow clicks a detached <input type=file>; catch it so the native file dialog never opens.
    let input = null;
    const nativeClick = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (this.type === 'file') input = this;
      else nativeClick.call(this);
    };
    try {
      press(await waitFor(() => find(/Upload media$/), 'butang Upload media'));
      await waitFor(() => input || (input = document.querySelector('input[type="file"]')), 'input fail', 5000);
    } finally {
      HTMLInputElement.prototype.click = nativeClick;
    }
    const dt = new DataTransfer();
    dt.items.add(new File([blob], name, { type: blob.type }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // Long wait: Flow can show an image-rights notice here, and only the account owner may accept it.
    const option = await waitFor(
      () => [...document.querySelectorAll('[role="option"]')].find((o) => labelOf(o).endsWith(name)),
      'gambar yang dimuat naik (kalau Flow tanya hak gambar, klik "I agree" sendiri)',
      120000
    );
    // Flow keeps an earlier scene's picture selected
    press(option);
    await waitFor(() => document.querySelector(`img[alt="Preview of ${name}"]`), `pratonton ${name}`);
    press(await waitFor(() => find(/^Add to prompt$/), 'butang Add to prompt'));
    await waitFor(() => document.querySelector('img[alt="Ingredient image"]'), 'start frame');
  }

  async function setPrompt(text) {
    const box = () => document.querySelector('[role="textbox"][aria-label="What do you want to create?"]');
    (await waitFor(box, 'kotak prompt')).focus();
    document.execCommand('selectAll');
    document.execCommand('insertText', false, text);
    await sleep(800);
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    if (norm(box().innerText) !== norm(text)) throw new Error('Google Flow: prompt tidak masuk dengan betul.');
  }

  // Asset path, without the size suffix: the same for a clip's thumbnail and its video, and across reloads.
  const clipIds = () =>
    [...document.querySelectorAll('flow-video-tile :is(video, img)[src]')].map((m) => m.src.split('=')[0]);
  const problems = () =>
    document.body.innerText.match(/[^\n]*(failed|went wrong|unusual activity|not enough|out of credits|violat)[^\n]*/gi) || [];

  async function prepare({ dataUrl, name, prompt }) {
    // Leftovers from an earlier failed scene must not ride along
    for (let i = 0, old; i < 5 && (old = find(/^(Image ingredient cancel|Clear prompt close|Close close)$/)); i++, await sleep(400)) press(old);
    await configure();
    await attachStartFrame(dataUrl, name);
    await setPrompt(prompt);
    await configure();
    return { seen: clipIds(), oldProblems: problems().length };
  }

  // Spends credits: pressed once, never retried.
  async function generate() {
    const btn = await waitFor(() => find(/^Start generation/), 'butang generate');
    if (btn.disabled) throw new Error('Google Flow: butang generate tidak aktif.');
    press(btn);
  }

  function poll({ seen, oldProblems }) {
    const id = clipIds().find((c) => !seen.includes(c));
    if (id) return { url: `${id}=mm,22,18,15` };
    const found = problems();
    if (found.length > oldProblems) return { failed: `Google Flow: ${found[0].trim()}` };
    return { pct: document.body.innerText.match(/\b\d{1,2}%/)?.[0] || '' };
  }

  const steps = { newProject, prepare, generate, poll };
  window.__bahFlow = async (step, arg) => {
    try {
      return { ok: true, value: await steps[step](arg) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };
})();
