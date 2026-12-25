import { executeAiTaskWithMeta } from './openrouter.js';

export const VIDEO_CAMERA_OPTIONS = ['push-in', 'pull-out', 'pan-left', 'pan-right', 'pan-up'];
export const VIDEO_EFFECT_OPTIONS = [
  'dust',
  'sand',
  'holy-glow',
  'stars',
  'dawn-shimmer',
  'lamp-flicker',
  'lightning-flash',
];

export const PAPER_CRAFT_STYLE_ANCHOR =
  'Generate a vertical 9:16 portrait image matching the exact handcrafted paper-craft diorama style, layered torn kraft paper and corrugated cardboard edges with visible paper fibres, miniature stop-motion set, warm sepia and golden desert lighting, soft volumetric dust haze, and shallow depth of field. Strictly faceless: every human figure must be seen ONLY from behind, in silhouette, or with pure pitch-black void shadow inside a deep hood — NEVER show any human face or facial profile. Never depict Rasulullah s.a.w., any prophet, or the Prophet\'s family in any human form (use warm golden light through a humble mud-brick doorway only). Zero text, zero letters, zero writing, zero logos.';

// Scenes narrating Rasulullah s.a.w. stay a still of light: an AI video model could put a figure in it.
export function mentionsProphet(shot) {
  return /rasul|baginda|s\.a\.w|\bnabi\b/i.test(`${shot?.raw_text || ''} ${shot?.tts_text || ''}`);
}

export function withClipDefaults(shot) {
  return {
    ...shot,
    keep_still: typeof shot.keep_still === 'boolean' ? shot.keep_still : mentionsProphet(shot),
    video_prompt:
      String(shot.video_prompt || '').trim() ||
      'Paper cloth sways lightly in the breeze, faint dust drifts through the light, the figures make small, gentle movements. Slow, smooth camera push-in.',
  };
}

export function slugifyProject(input) {
  const base = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `episod-${Date.now().toString(36)}`;
}

export function buildVideoStoryboardPrompts({
  title = '',
  subtitle = '',
  rawStory = '',
  targetShots = 22,
  visualStyle = 'paper-craft',
}) {
  const safeTarget = Math.min(34, Math.max(12, Number(targetShots) || 22));
  const styleNote =
    visualStyle === 'paper-craft'
      ? 'Handcrafted 9:16 paper-craft diorama (torn kraft paper, corrugated cardboard edges, warm golden sepia stop-motion set, strictly faceless from behind/deep hood shadows, zero text, zero depiction of Prophets).'
      : `Visual style requested: ${visualStyle} (vertical 9:16, strictly faceless for Islamic historical figures, zero depiction of Prophets, zero text).`;

  const agent1Prompt = `Bertindak sebagai Penyelidik Sirah & Penyemak Fakta Hadis untuk saluran video penceritaan "Cerita Apa Harini?" (Bahasa Melayu Malaysia).

TAJUK CADANGAN: ${title || '(Auto-tentukan daripada cerita)'}
SUBTAJUK: ${subtitle || '(Auto-tentukan)'}

SUMBER / DRAF CERITA PENGGUNA:
${rawStory || 'Pilih satu kisah benar sahabat Nabi s.a.w. yang jarang diceritakan, menyentuh hati atau penuh ibrah daripada sumber sahih.'}

TUGASAN AGEN 1 (SEMAKAN FAKTA & HADIS):
1. Semak ketepatan nama tokoh, latar tempat, tahun/peristiwa, dan susunan plot berdasarkan riwayat muktabar (contoh: Sahih al-Bukhari, Sahih Muslim, Sunan Ibn Majah, Sunan al-Tirmidhi, Sirah Ibn Hisham, Tafsir Ibn Kathir, Siyar A'lam an-Nubala).
2. WAJIB: Jangan sekali-kali reka atau ringkaskan sabda Rasulullah s.a.w. dengan sewenang-wenangnya. Jika ada ayat al-Quran atau hadis sahih yang tepat untuk dipaparkan di skrin, sertakan teks Arab berbaris lengkap (Rasm Uthmani untuk Quran / matan tepat untuk hadis), nombor rujukan tepat, dan terjemahan Bahasa Melayu yang sahih.
3. Jika kisah itu ialah riwayat perbuatan/reaksi (hadis fi'li/taqriri) tanpa lafaz sabda khusus, nyatakan dengan jelas supaya Agen 2 tidak mereka-reka dialog Baginda.
4. Senaraikan 3–4 rujukan muktabar ringkas yang disahkan untuk kad penutup (RUJUKAN).

Tulis ringkasan semakan fakta yang padat dan tepat dalam Bahasa Melayu.`;

  const agent2Prompt = `Sekarang bertindak sebagai Penulis Skrip & Pengarah Storyboard Video Menegak 9:16 untuk saluran **"Cerita Apa Harini?"**.

Berdasarkan semakan fakta Agen 1 di atas dan sumber asal pengguna, hasilkan JSON storyboard lengkap mengikut semua peraturan ketat berikut:

PERATURAN BAHASA & NARASI (WAJIB):
1. Guna **Bahasa Melayu Malaysia** yang santai, hidup, hormat, dan sedap didengar (macam penceritaan lisan Malaysia — guna "korang", "tak", "dah", "lepas tu" secara semula jadi bila sesuai). HARAM guna slanga Indonesia (jangan guna "kaleng-kaleng", "gue/lo", "banget", "nggak").
2. Ikut struktur 9-beat: Cold Open Hook -> Title Card -> Context -> Rising Action -> Turning Point -> Climax -> Consequence -> Ending -> Lesson (dengan Hadith/Quran jika ada) -> Closing Question.
3. Sasaran jumlah babak narasi: sekitar **${safeTarget} babak** (setiap babak 1–2 ayat pendek, 12–28 patah perkataan, mudah dibaca dalam 4–9 saat).
4. Sediakan DUA medan teks bagi setiap babak:
   - "raw_text": Teks paparan kapsyen (ejaan kemas termasuk apostrof/tanda petik, contoh: "Nu'ayman", "s.a.w.").
   - "tts_text": Teks fonetik untuk enjin suara VoxCPM2 Malaysia (tukar "s.a.w." -> "sallallahu alaihi wasallam", "r.a." -> "radiallahu anhu/anha", "Nu'ayman" -> "Nuaiman", buang tanda sengkang/petik yang memotong nada, guna tanda koma/noktah/seru/tanya yang hidup).
5. Pilih "voice_mode": "warm" (penceritaan mesra/tenang/reflektif) atau "dramatic" (klimaks/terkejut/tegang/kejar-mengejar).

PERATURAN VISUAL 1 BABAK = 1 GAMBAR UNIK (WAJIB):
- Gaya visual: ${styleNote}
- SETIAP SATU babak (1 hingga akhir) MESTI mempunyai "image_prompt" Bahasa Inggeris yang **100% UNIK & BERBEZA** (sudut kamera berbeza, komposisi berbeza, aksi berbeza mengikut ayat babak itu — JANGAN ulang adegan yang sama).
- Setiap "image_prompt" WAJIB bermula dengan: "Generate a vertical 9:16 portrait image matching the exact handcrafted paper-craft diorama style..." dan menegaskan: strictly faceless (back view, silhouette, or pitch-black void inside deep hoods), zero text/letters/logos.
- LARANGAN KERAS AGAMA: JANGAN sekali-kali gambarkan Rasulullah s.a.w., mana-mana Nabi, atau isteri/keluarga Baginda dalam bentuk manusia/siluet/tangan. Untuk babak melibatkan Baginda, gambarkan hanya cahaya keemasan lembut yang keluar dari pintu rumah bata lumpur yang sederhana ("warm golden light glowing softly from a humble mud-brick doorway, empty courtyard, zero human figures").

PERATURAN GERAKAN KLIP VIDEO (WAJIB):
- Setiap babak mesti ada "video_prompt" Bahasa Inggeris (1-3 ayat) yang menghidupkan gambar babak ITU selama 8 saat mengikut ceritanya: siapa/apa bergerak, bagaimana, dan SATU gerakan kamera perlahan. Contoh: "The camel caravan walks slowly forward, ropes and cloth sway, faint dust drifts. Slow push-in."
- Gerakan kecil dan realistik sahaja. Jangan minta watak berpaling ke kamera, watak baharu masuk, teks, atau pertukaran adegan.
- "keep_still": true untuk SEMUA babak yang gambarnya melibatkan Rasulullah s.a.w., mana-mana Nabi, atau keluarga Baginda (babak cahaya). Selain itu false.

PULANGKAN JSON SAH SAHAJA (dalam satu blok \`\`\`json ... \`\`\`, tanpa teks luar):
\`\`\`json
{
  "title": "Tajuk Pendek Episod",
  "subtitle": "Subtajuk Ringkas (cth: Dua Veteran Perang Badar r.a.)",
  "kicker": "KISAH SAHABAT NABI",
  "references": [
    "Rujukan Sahih 1 (Kitab, no. hadis / surah)",
    "Rujukan Sahih 2",
    "Rujukan Sahih 3"
  ],
  "shots": [
    {
      "id": 1,
      "arc": "Cold Open Hook",
      "raw_text": "Ayat kapsyen Bahasa Melayu Malaysia...",
      "tts_text": "Ayat fonetik lancar untuk VoxCPM2...",
      "voice_mode": "warm",
      "camera": "push-in",
      "scaleFrom": 1.0,
      "scaleTo": 1.12,
      "effects": ["dust", "sand"],
      "titleCard": null,
      "placeLabel": null,
      "arabicQuote": null,
      "sfxFile": "",
      "image_prompt": "Generate a vertical 9:16 portrait image matching the exact handcrafted paper-craft diorama style, torn kraft paper and corrugated cardboard edges, warm sepia lighting... Scene: ... Strictly faceless, zero text, zero logos.",
      "video_prompt": "What moves in this exact scene, then one slow camera move.",
      "keep_still": false
    }
  ]
}
\`\`\`

Nota medan pilihan:
- Pada babak "Title Card" (biasanya babak 3): isi "titleCard": { "kicker": "KISAH SAHABAT NABI", "title": "...", "subtitle": "..." } dan "sfxFile": "audio/sfx-whoosh.mp3".
- Pada babak pengenalan lokasi utama (1–2 babak sahaja): isi "placeLabel": { "title": "NAMA LOKASI", "subtitle": "KONTEKS RINGKAS" }.
- Pada babak ayat Quran / Hadis sahih (jika ada, 1–2 babak sahaja): isi "arabicQuote": { "arabic": "teks Arab berbaris penuh", "reference": "Sumber tepat", "translation": "Terjemahan Melayu tepat" }.`;

  return { agent1Prompt, agent2Prompt };
}

function extractBalancedJson(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return null;

  // Prefer fenced ```json block
  const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  candidates.push(raw);

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Try slicing first { to last }
      const first = cand.indexOf('{');
      const last = cand.lastIndexOf('}');
      if (first !== -1 && last > first) {
        try {
          const parsed = JSON.parse(cand.slice(first, last + 1));
          if (parsed && typeof parsed === 'object') return parsed;
        } catch {
          // Continue
        }
      }
    }
  }
  return null;
}

export function normalizeShotList(rawShots = []) {
  const list = Array.isArray(rawShots) ? rawShots : [];
  return list.map((s, idx) => {
    const id = idx + 1;
    const rawText = String(s?.raw_text || s?.rawText || s?.text || '').trim();
    const ttsText = String(s?.tts_text || s?.ttsText || rawText)
      .replace(/\bs\.a\.w\.?\b/gi, 'sallallahu alaihi wasallam')
      .replace(/\bSAW\b/g, 'sallallahu alaihi wasallam')
      .replace(/\br\.a\.?\b/gi, 'radiallahu anhu')
      .replace(/[""«»]/g, '')
      .replace(/\s*—\s*/g, ', ')
      .replace(/\s+/g, ' ')
      .trim();

    const cam = VIDEO_CAMERA_OPTIONS.includes(s?.camera)
      ? s.camera
      : idx % 3 === 0
        ? 'push-in'
        : idx % 3 === 1
          ? 'pull-out'
          : 'pan-right';

    const scaleFrom = Number.isFinite(Number(s?.scaleFrom))
      ? Number(s.scaleFrom)
      : cam === 'pull-out'
        ? 1.12
        : 1.0;
    const scaleTo = Number.isFinite(Number(s?.scaleTo))
      ? Number(s.scaleTo)
      : cam === 'pull-out'
        ? 1.0
        : 1.12;

    const effects = Array.isArray(s?.effects)
      ? s.effects.filter((e) => VIDEO_EFFECT_OPTIONS.includes(e))
      : ['dust'];
    if (effects.length === 0) effects.push('dust');

    const voiceMode = String(s?.voice_mode || s?.voiceMode || 'warm').toLowerCase() === 'dramatic'
      ? 'dramatic'
      : 'warm';

    let imagePrompt = String(s?.image_prompt || s?.imagePrompt || '').trim();
    if (!imagePrompt) {
      imagePrompt = `${PAPER_CRAFT_STYLE_ANCHOR} Scene ${id}: Atmospheric desert storytelling frame illustrating "${rawText.slice(0, 120)}".`;
    }

    const titleCard =
      s?.titleCard && typeof s.titleCard === 'object' && s.titleCard.title
        ? {
            kicker: String(s.titleCard.kicker || 'KISAH SAHABAT NABI').trim(),
            title: String(s.titleCard.title || '').trim(),
            subtitle: String(s.titleCard.subtitle || '').trim(),
          }
        : null;

    const placeLabel =
      s?.placeLabel && typeof s.placeLabel === 'object' && s.placeLabel.title
        ? {
            title: String(s.placeLabel.title || '').trim(),
            subtitle: String(s.placeLabel.subtitle || '').trim(),
          }
        : null;

    const arabicQuote =
      s?.arabicQuote && typeof s.arabicQuote === 'object' && s.arabicQuote.arabic
        ? {
            arabic: String(s.arabicQuote.arabic || '').trim(),
            reference: String(s.arabicQuote.reference || '').trim(),
            translation: String(s.arabicQuote.translation || '').trim(),
          }
        : null;

    return withClipDefaults({
      id,
      arc: String(s?.arc || (id <= 2 ? 'Cold Open Hook' : 'Story')).trim(),
      raw_text: rawText,
      tts_text: ttsText,
      voice_mode: voiceMode,
      image_prompt: imagePrompt,
      image_rel: String(s?.image_rel || s?.image || '').trim(),
      video_prompt: s?.video_prompt,
      // This path gets deleted when a clip is replaced, so accept only names the server made
      video_rel: /^scenes\/clip-[\d-]+\.mp4$/.test(s?.video_rel) ? s.video_rel : '',
      keep_still: s?.keep_still,
      camera: cam,
      scaleFrom,
      scaleTo,
      effects,
      colorFilter: String(s?.colorFilter || (arabicQuote ? 'brightness(0.68) contrast(1.08)' : '')).trim(),
      puppetMotion: String(s?.puppetMotion || 'none').trim(),
      sfxFile: String(s?.sfxFile || '').trim(),
      sfxVolume: Number.isFinite(Number(s?.sfxVolume)) ? Number(s.sfxVolume) : s?.sfxFile ? 0.2 : null,
      titleCard,
      placeLabel,
      arabicQuote,
      audio_rel: String(s?.audio_rel || '').trim(),
      audio_duration: Number.isFinite(Number(s?.audio_duration)) ? Number(s.audio_duration) : null,
      spectral_hz: Number.isFinite(Number(s?.spectral_hz)) ? Number(s.spectral_hz) : null,
      audio_status: String(s?.audio_status || '').trim(),
    });
  });
}

export function parseVideoStoryboardOutput(rawOutput, fallbackMeta = {}) {
  const parsed = extractBalancedJson(rawOutput);
  if (!parsed || !Array.isArray(parsed.shots) || parsed.shots.length === 0) {
    throw new Error(
      'Gagal mengurai JSON storyboard daripada jawapan AI. Pastikan jawapan mengandungi array "shots".'
    );
  }
  // The AI may only add stills; a false from it must not override the narration check.
  const shots = normalizeShotList(
    parsed.shots.map((s) => ({ ...s, keep_still: s?.keep_still === true ? true : undefined }))
  );
  const references = Array.isArray(parsed.references)
    ? parsed.references.map((r) => String(r || '').trim()).filter(Boolean).slice(0, 6)
    : [];

  return {
    title: String(parsed.title || fallbackMeta.title || 'Episod Baharu').trim(),
    subtitle: String(parsed.subtitle || fallbackMeta.subtitle || '').trim(),
    kicker: String(parsed.kicker || fallbackMeta.kicker || 'KISAH SAHABAT NABI').trim(),
    references,
    shots,
  };
}

export async function generateStoryboardViaOpenRouter(opts) {
  const { agent1Prompt, agent2Prompt } = buildVideoStoryboardPrompts(opts);
  const a1 = await executeAiTaskWithMeta(
    'Anda ialah penyelidik sirah & hadis sahih Bahasa Melayu Malaysia yang sangat teliti dan tidak pernah mereka-reka lafaz hadis.',
    agent1Prompt,
    false,
    { module: 'video-generator-agent1' }
  );
  const a2 = await executeAiTaskWithMeta(
    'Anda ialah pengarah skrip & storyboard video 9:16 Bahasa Melayu Malaysia untuk "Cerita Apa Harini?". Pulangkan JSON sah sahaja.',
    `RINGKASAN SEMAKAN FAKTA AGEN 1:\n${a1.content}\n\n${agent2Prompt}`,
    true,
    { module: 'video-generator-agent2' }
  );
  const storyboard = parseVideoStoryboardOutput(a2.content, opts);
  return {
    storyboard,
    agent1Summary: a1.content.slice(0, 800),
    model: a2.model,
  };
}
