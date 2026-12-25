import db from '../db.js';
import { executeAiTask } from './openrouter.js';
import { getPersonaPrompt } from './personas.js';

const MAX_POST_CHARS = 490;

const STORE_LABELS = [
  { id: 'shopee', label: 'Shopee' },
  { id: 'lazada', label: 'Lazada' },
  { id: 'tiktok', label: 'TikTok' },
  { id: 'pinduoduo', label: 'Pinduoduo' },
];

export function extractProductStoreLinks(product) {
  if (!product) return [];
  return STORE_LABELS.map((st) => {
    const url = String(product[`${st.id}_url`] || '').trim();
    if (!url) return null;
    return { platform: st.id, label: st.label, url };
  }).filter(Boolean);
}

export function formatAttachedLinksLine(storeLinks = []) {
  if (!Array.isArray(storeLinks) || storeLinks.length === 0) return '';
  return storeLinks.map((l) => `${l.label}: ${l.url}`).join(' ');
}

export function pickRandomPromoPlacement(requested = 'random') {
  if (requested === 'mid' || requested === 'end') return requested;
  return Math.random() < 0.5 ? 'mid' : 'end';
}

export function getCoveredSahabahList(limit = 50) {
  try {
    return db
      .prepare('SELECT id, sahabah_name, story_title, promo_placement, engine_used, status, created_at FROM sahabah_story_history ORDER BY id DESC LIMIT ?')
      .all(limit);
  } catch {
    return [];
  }
}

export function resolveDefaultThreadsAccount() {
  const accounts = db
    .prepare('SELECT id, username, api_key, persona, timezone FROM thread_accounts ORDER BY id ASC')
    .all();
  const withKey = accounts.find((a) => String(a.api_key || '').trim().length > 0);
  if (withKey) return withKey;
  if (accounts.length > 0) return accounts[0];
  return null;
}

export function buildSahabahAgentPrompts({
  personaName = 'Aku (Default Storyteller)',
  customPersonaPrompt = '',
  coveredSahabah = [],
  product = null,
  promoPlacement = 'end',
  targetThreads = 14,
} = {}) {
  const count = Math.min(20, Math.max(10, Number(targetThreads) || 14));
  const excludedNames = coveredSahabah.map((r) => r.sahabah_name).filter(Boolean);
  const storeLinks = extractProductStoreLinks(product);
  const linksInline = formatAttachedLinksLine(storeLinks);
  const shortProductTitle = String(product?.title || '').trim();

  const personaGuide = customPersonaPrompt
    ? `You are a persona named ${personaName}. Follow these persona traits strictly:\n${customPersonaPrompt}`
    : getPersonaPrompt(personaName);

  const agent1Prompt = `ROLE: Agent 1 — Islamic History & Hayatus Sahabah Research Scholar.
TASK: Select ONE inspiring, lesser-known/rare authentic story about a Companion (Sahabah/Sahabiyat) of Prophet Muhammad s.a.w. that is NOT widely viral on social media.

STRICT AUTHENTICITY RULES:
1. NEVER pick any of these already-covered Sahabah: ${excludedNames.length > 0 ? excludedNames.join(', ') : '(None yet)'}.
2. Story MUST be historically authentic (Sahih/Hasan/well-established in classical Seerah & Sahabah books such as Hayatus Sahabah by Maulana Yusuf Kandhlawi, Siyar A'lam an-Nubala by Imam al-Dhahabi, Al-Isabah fi Tamyiz al-Sahabah by Ibn Hajar al-Asqalani, Sahih al-Bukhari, Sahih Muslim, or Musnad Ahmad).
3. NEVER invent fake hadith numbers or fabricated (maudu') stories. Cite the real kitab/book name and chapter/narrator accurately.
4. Provide:
   - Sahabah Name & brief background
   - Hook angle (why this story hits emotionally or feels relatable today)
   - Chronological verified story beats (enough rich detail for ${count} short social media thread posts)
   - Exact authentic Kitab / Hadith References list at the bottom.

Write clearly in English/Malay notes so Agent 2 can adapt it accurately.`;

  const promoInstruction = product && storeLinks.length > 0
    ? promoPlacement === 'mid'
      ? `AFFILIATE PROMO PLUG (PLACEMENT: MIDDLE OF STORY — around Thread #${Math.max(4, Math.floor(count / 2))}):
- Pause smoothly right before the climax with a natural casual break like:
  "Pause iklan kejap geng — sebelum aku sambung part paling epik kisah ni, siapa tengah cari ${shortProductTitle}, korang boleh lah try beli dekat sini, ${linksInline}"
- Keep the exact URL(s) untouched! Attach ALL ${storeLinks.length} store link(s): ${linksInline}
- Immediately start the VERY NEXT thread after the promo with:
  "Okay back to the story..." and finish the climax smoothly.`
      : `AFFILIATE PROMO PLUG (PLACEMENT: END OF THREAD — final post or right before/with closing):
- Keep the whole story uninterrupted, put the verified References, and then close with a soft casual promo post mentioning ${shortProductTitle}:
  "By the way geng, alang-alang aku share kisah ni, siapa tengah cari ${shortProductTitle}, korang boleh lah try beli dekat sini, ${linksInline}"
- Keep every URL exact! Include ALL ${storeLinks.length} store link(s): ${linksInline}`
    : 'NO affiliate promo link is needed for this story.';

  const agent2Prompt = `ROLE: Agent 2 — Malaysian Threads Storyteller & Viral Thread Architect.
PERSONA & VOICE:
${personaGuide}

TASK: Using the verified Hayatus Sahabah facts and references from Agent 1 above, write a connected Meta Threads series of ${count} posts (STRICTLY between 10 and 20 posts total, TEXT ONLY — no image placeholders).

STYLE & RULES (CRITICAL):
1. Default tone rules: Natural Malaysian daily storytelling mixing casual Bahasa Melayu + natural English words ("aku", "korang", "geng", "honestly", "plot twist", "bayangkan"). NO stiff/skema textbook Malay, NO Indonesian words ("kalian", "fisik", "cek"), NO preachy lecture tone, and NEVER use the cliché phrase "bukan kaleng-kaleng" or "kaleng kaleng".
2. Thread #1 MUST grab attention immediately like the user's real voice (e.g. starting warmly like "Assalamualaikum geng, harini aku macam nak bercerita sikit, tentang kisah sahabat nabi yang jarang kita dengar..." or a curiosity hook).
3. EVERY SINGLE post MUST be <= 460 characters so it never hits Threads' 500-character limit. Break long paragraphs into clean suspenseful beats across threads.
4. Do NOT add hashtags unless genuinely needed (zero spam hashtags).
5. ${promoInstruction}
6. Put the verified References (kitab/hadis sahih from Agent 1) cleanly in the final Reference thread at the end.

OUTPUT FORMAT — Return ONLY valid JSON (no markdown commentary outside JSON if possible). Inside JSON string values, use single quotes ('...') for dialogue or escape double quotes as \" so the JSON stays strictly valid:
{
  "sahabahName": "Exact Name of Sahabah",
  "storyTitle": "Short descriptive title of story",
  "referencesText": "Kitab/Hadith references summary",
  "posts": [
    { "content": "Thread 1 text (<= 460 chars)" },
    { "content": "Thread 2 text (<= 460 chars)" }
  ]
}`;

  return {
    agent1Prompt,
    agent2Prompt,
    promoPlacement,
    targetThreads: count,
    storeLinks,
  };
}

function splitLongText(text, maxLen = MAX_POST_CHARS) {
  const clean = String(text || '').replace(/\s+\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const chunks = [];
  let remaining = clean;
  while (remaining.length > maxLen) {
    let splitIdx = -1;
    const windowText = remaining.slice(0, maxLen);
    // Prefer sentence/newline breaks, else space (avoid breaking URLs)
    const sentenceMatch = Math.max(
      windowText.lastIndexOf('. '),
      windowText.lastIndexOf('! '),
      windowText.lastIndexOf('? '),
      windowText.lastIndexOf('\n')
    );
    if (sentenceMatch >= Math.floor(maxLen * 0.45)) {
      splitIdx = sentenceMatch + 1;
    } else {
      const spaceIdx = windowText.lastIndexOf(' ');
      if (spaceIdx >= Math.floor(maxLen * 0.4)) {
        splitIdx = spaceIdx;
      } else {
        splitIdx = maxLen;
      }
    }
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

function extractPostsFromParsedObject(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;

  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.posts)
      ? parsed.posts
      : Array.isArray(parsed.threads)
        ? parsed.threads
        : Array.isArray(parsed.thread)
          ? parsed.thread
          : Array.isArray(parsed.items)
            ? parsed.items
            : Array.isArray(parsed.parts)
              ? parsed.parts
              : null;

  if (!rawList || rawList.length === 0) return null;

  const posts = rawList
    .map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p === 'object') {
        return String(
          p.content ?? p.text ?? p.post ?? p.thread ?? p.body ?? p.message ?? ''
        );
      }
      return '';
    })
    .map((c) => c.trim())
    .filter(Boolean);

  if (posts.length === 0) return null;

  const refVal = parsed.referencesText ?? parsed.references_text ?? parsed.references ?? '';
  const referencesText = Array.isArray(refVal)
    ? refVal.map((r) => String(r || '').trim()).filter(Boolean).join('\n')
    : String(refVal || '').trim();

  return {
    sahabahName: String(
      parsed.sahabahName ?? parsed.sahabah_name ?? parsed.sahabah ?? ''
    ).trim(),
    storyTitle: String(
      parsed.storyTitle ?? parsed.story_title ?? parsed.title ?? ''
    ).trim(),
    referencesText,
    posts,
  };
}

function isValidJsonNextToken(str, startIdx) {
  let idx = startIdx;
  while (idx < str.length && /\s/.test(str[idx])) idx++;
  if (idx >= str.length) return true;
  const ch = str[idx];
  if (ch === '"' || ch === '{' || ch === '[' || ch === '}' || ch === ']') return true;
  if (ch === '-' || (ch >= '0' && ch <= '9')) return true;
  const rest = str.slice(idx);
  return /^(?:true|false|null)(?:[\s,}\]]|$)/.test(rest);
}

function repairJsonString(input) {
  let text = String(input || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();

  // Only convert curly quotes if curly quotes are being used as JSON structural keys
  if (/[“”](?:posts|threads|content|sahabahName|storyTitle)[“”]\s*:/.test(text)) {
    text = text.replace(/[“”]/g, '"');
  }

  // Strip trailing commas before closing } or ]
  text = text.replace(/,(\s*[}\]])/g, '$1');

  // Escape literal newlines/tabs and unescaped inner quotes inside JSON string literals
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }

    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }

    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      continue;
    }

    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      const next = text[j];
      const closesString =
        next === undefined ||
        next === ':' ||
        next === '}' ||
        next === ']' ||
        (next === ',' && isValidJsonNextToken(text, j + 1));

      if (closesString) {
        inString = false;
        out += '"';
      } else {
        out += '\\"';
      }
      continue;
    }

    out += ch;
  }

  return out;
}

function tryParseJsonCandidate(candidate) {
  const trimmed = String(candidate || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/^(?:json\s*\n)?(?:copy code\s*\n)?/i, '')
    .trim();
  if (!trimmed) return null;

  const attempts = [trimmed, repairJsonString(trimmed)];

  // Salvage truncated JSON arrays/objects (e.g. cut off near the end of posts array)
  if (/"(?:posts|threads|thread|items)"\s*:\s*\[/i.test(trimmed)) {
    const lastObjEnd = trimmed.lastIndexOf('}');
    if (lastObjEnd > 0) {
      const salvaged = `${trimmed.slice(0, lastObjEnd + 1)}]}`;
      attempts.push(salvaged, repairJsonString(salvaged));
    }
  }

  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      const extracted = extractPostsFromParsedObject(parsed);
      if (extracted && extracted.posts.length > 0) {
        return extracted;
      }
    } catch {
      // Try next repair strategy
    }
  }

  return null;
}

function extractBalancedObjectFrom(text, openIdx) {
  if (openIdx < 0 || text[openIdx] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(openIdx, i + 1);
      }
    }
  }
  return text.slice(openIdx);
}

function unescapeJsonFragment(str) {
  return String(str || '')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}

function extractPostsFromBrokenJsonText(rawText) {
  const keyRe = /"(?:content|text|post|body|message)"\s*:\s*"/gi;
  const posts = [];
  let m;

  while ((m = keyRe.exec(rawText)) !== null) {
    let i = m.index + m[0].length;
    let buf = '';
    let escaped = false;

    while (i < rawText.length) {
      const ch = rawText[i];
      if (escaped) {
        buf += `\\${ch}`;
        escaped = false;
        i++;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i++;
        continue;
      }
      if (ch === '"') {
        let j = i + 1;
        while (j < rawText.length && /\s/.test(rawText[j])) j++;
        const next = rawText[j];
        if (
          next === undefined ||
          next === '}' ||
          next === ']' ||
          (next === ',' && isValidJsonNextToken(rawText, j + 1))
        ) {
          i++;
          break;
        }
      }
      buf += ch;
      i++;
    }

    const cleaned = unescapeJsonFragment(buf);
    if (cleaned.length >= 10) {
      posts.push(cleaned);
    }
    keyRe.lastIndex = Math.max(keyRe.lastIndex, i);
  }

  if (posts.length < 2) return null;

  const grabMeta = (fieldRe) => {
    const match = rawText.match(fieldRe);
    return match ? unescapeJsonFragment(match[1]) : '';
  };

  return {
    sahabahName: grabMeta(/"(?:sahabahName|sahabah_name|sahabah)"\s*:\s*"((?:[^"\\]|\\.)*)"/i),
    storyTitle: grabMeta(/"(?:storyTitle|story_title|title)"\s*:\s*"((?:[^"\\]|\\.)*)"/i),
    referencesText: grabMeta(/"(?:referencesText|references_text|references)"\s*:\s*"((?:[^"\\]|\\.)*)"/i),
    posts,
  };
}

export function parseRawStoryOutput(rawText) {
  const raw = String(rawText || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!raw) {
    return { sahabahName: '', storyTitle: '', referencesText: '', posts: [] };
  }

  // Stage 1 & 2: Collect JSON candidates (fenced code blocks, balanced objects around "posts", outer braces)
  const candidates = [];
  for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (match[1]) candidates.push(match[1]);
  }

  const postsKeyIdx = raw.search(/"(?:posts|threads|thread|items)"\s*:\s*\[/i);
  if (postsKeyIdx !== -1) {
    const openIdx = raw.lastIndexOf('{', postsKeyIdx);
    if (openIdx !== -1) {
      const balanced = extractBalancedObjectFrom(raw, openIdx);
      if (balanced) candidates.push(balanced);
    }
  }

  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(raw.slice(firstBrace, lastBrace + 1));
  } else if (firstBrace !== -1) {
    candidates.push(raw.slice(firstBrace));
  }

  const firstBracket = raw.indexOf('[');
  const lastBracket = raw.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(raw.slice(firstBracket, lastBracket + 1));
  }

  candidates.push(raw);

  const seen = new Set();
  for (const cand of candidates) {
    const key = cand.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const extracted = tryParseJsonCandidate(key);
    if (extracted && extracted.posts.length >= 2) {
      return extracted;
    }
  }

  // Stage 3: Recover posts from heavily malformed JSON containing multiple "content"/"text" fields
  const recovered = extractPostsFromBrokenJsonText(raw);
  if (recovered && recovered.posts.length >= 2) {
    return recovered;
  }

  // Stage 4: Plaintext multi-thread parsing (numbered threads, horizontal rules, or paragraphs)
  const cleanedPlain = raw
    .replace(/^(?:json\s*\n)?(?:copy code\s*\n)?/i, '')
    .trim();

  const headerLinePattern =
    /(?:^|\n)(?=(?:[\u{1F300}-\u{1FAFF}\s#*\[\(]*)(?:(?:Thread|Post|Part|Tweet|Siri)\s*#?\s*\d{1,2}(?:\s*\/\s*\d{1,2})?|\d{1,2}\s*\/\s*\d{1,2}|\d{1,2}[.\)\]:])(?:\*{0,2}[\]\)]?)(?:\s*[:.\-—]?\s+|\s*\n))/iu;
  const headerStripPattern =
    /^(?:[\u{1F300}-\u{1FAFF}\s#*\[\(]*)(?:(?:Thread|Post|Part|Tweet|Siri)\s*#?\s*\d{1,2}(?:\s*\/\s*\d{1,2})?|\d{1,2}\s*\/\s*\d{1,2}|\d{1,2}[.\)\]:])(?:\*{0,2}[\]\)]?)\s*[:.\-—]?\s*/iu;

  const numberedSplits = cleanedPlain
    .split(headerLinePattern)
    .map((block) => block.replace(headerStripPattern, '').trim())
    .filter((b) => b.length >= 15);

  if (numberedSplits.length >= 2) {
    return {
      sahabahName: '',
      storyTitle: '',
      referencesText: '',
      posts: numberedSplits,
    };
  }

  const ruleSplits = cleanedPlain
    .split(/\n\s*(?:---+|\*\*\*+|___+)\s*\n/)
    .map((b) => b.replace(headerStripPattern, '').trim())
    .filter((b) => b.length >= 15);

  if (ruleSplits.length >= 2) {
    return {
      sahabahName: '',
      storyTitle: '',
      referencesText: '',
      posts: ruleSplits,
    };
  }

  const paragraphSplits = cleanedPlain
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter((b) => b.length >= 15 && !/^[\{\}\[\],]+$/.test(b));

  return {
    sahabahName: '',
    storyTitle: '',
    referencesText: '',
    posts: paragraphSplits,
  };
}

export function finalizeSahabahThreadPosts({
  posts = [],
  product = null,
  promoPlacement = 'end',
  referencesText = '',
} = {}) {
  const storeLinks = extractProductStoreLinks(product);
  const linksLine = formatAttachedLinksLine(storeLinks);
  const prodTitle = String(product?.title || '').trim();

  // 1. Clean & ensure every post <= MAX_POST_CHARS without breaking words/URLs
  const normalized = [];
  for (const item of posts) {
    const raw = typeof item === 'string' ? item : String(item?.content || '');
    const clean = raw.trim();
    if (!clean) continue;
    for (const part of splitLongText(clean, MAX_POST_CHARS)) {
      normalized.push(part);
    }
  }

  // 2. Verify whether all selected store URLs are already included in the thread
  if (product && storeLinks.length > 0 && normalized.length > 0) {
    const joined = normalized.join('\n');
    const missingAnyUrl = storeLinks.some((l) => !joined.includes(l.url));
    if (missingAnyUrl) {
      // Remove partial promo line if any and insert a clean promo post matching exact style
      const promoBase =
        promoPlacement === 'mid'
          ? `Pause iklan kejap geng — sebelum aku sambung part paling epik kisah ni, siapa tengah cari ${prodTitle.slice(0, 80)}, korang boleh lah try beli dekat sini, ${linksLine}`
          : `By the way geng, siapa yang tengah cari ${prodTitle.slice(0, 80)}, korang boleh lah try beli dekat sini, ${linksLine}`;
      const promoParts = splitLongText(promoBase, MAX_POST_CHARS);

      if (promoPlacement === 'mid' && normalized.length >= 4) {
        const midIdx = Math.max(2, Math.floor(normalized.length / 2));
        const resumeIdx = midIdx;
        if (normalized[resumeIdx] && !/^okay\s+back\s+to\s+the\s+story/i.test(normalized[resumeIdx])) {
          const prefixed = `Okay back to the story...\n\n${normalized[resumeIdx]}`;
          if (prefixed.length <= MAX_POST_CHARS) {
            normalized[resumeIdx] = prefixed;
          } else {
            promoParts.push('Okay back to the story...');
          }
        }
        normalized.splice(midIdx, 0, ...promoParts);
      } else {
        normalized.push(...promoParts);
      }
    }
  }

  // 3. Ensure References appear cleanly at the end if provided separately and missing
  const hasRef = normalized.some((p) => /rujukan|reference|hayatus sahabah|siyar|bukhari|muslim|al-isabah/i.test(p));
  if (!hasRef && referencesText) {
    for (const part of splitLongText(`References:\n${referencesText}`, MAX_POST_CHARS)) {
      normalized.push(part);
    }
  }

  return normalized.map((content) => ({ content, hashtags: [], cta: '' }));
}

export async function generateSahabahStoryViaOpenRouter({
  personaName = 'Aku (Default Storyteller)',
  customPersonaPrompt = '',
  coveredSahabah = [],
  product = null,
  promoPlacement = 'random',
  targetThreads = 14,
} = {}) {
  const chosenPlacement = pickRandomPromoPlacement(promoPlacement);
  const { agent1Prompt, agent2Prompt, targetThreads: count } = buildSahabahAgentPrompts({
    personaName,
    customPersonaPrompt,
    coveredSahabah,
    product,
    promoPlacement: chosenPlacement,
    targetThreads,
  });

  // Step 1: Agent 1 — Research & verify rare authentic Sahabah story
  const scholarNotes = await executeAiTask(
    'You are Agent 1, a rigorous Islamic History & Hayatus Sahabah researcher. Provide strictly authentic, cited facts only.',
    agent1Prompt,
    false,
    { module: 'sahabah-scholar' }
  );

  // Step 2: Agent 2 — Craft 10-20 conversational Threads posts in chosen persona/voice
  const storytellerRaw = await executeAiTask(
    getPersonaPrompt(personaName),
    `VERIFIED RESEARCH FROM AGENT 1:\n${scholarNotes}\n\n---\n${agent2Prompt}`,
    true,
    { module: 'sahabah-storyteller' }
  );

  const parsed = parseRawStoryOutput(storytellerRaw);
  const finalPosts = finalizeSahabahThreadPosts({
    posts: parsed.posts,
    product,
    promoPlacement: chosenPlacement,
    referencesText: parsed.referencesText,
  });

  if (finalPosts.length < 4) {
    throw new Error('AI did not return enough thread parts. Please try generating again.');
  }

  return {
    sahabahName: parsed.sahabahName || `Kisah Sahabat (${new Date().toLocaleDateString('en-CA')})`,
    storyTitle: parsed.storyTitle || `Kisah Sahabat: ${parsed.sahabahName || 'Hayatus Sahabah'}`,
    referencesText: parsed.referencesText || 'Hayatus Sahabah / Siyar A\'lam an-Nubala',
    promoPlacement: chosenPlacement,
    targetThreads: count,
    posts: finalPosts,
    engineUsed: 'openrouter',
  };
}

export const STORYTELLER_CHARACTER_PROMPT =
  'A digital 2D anime-cartoon illustration with bold crisp line art and a subtle white sticker rim, ' +
  'featuring the exact same recurring young Malaysian male storyteller in every image: ' +
  'medium-long wavy curly black hair parted in the middle reaching the neck, warm medium-tan skin tone, ' +
  'expressive dark eyes, a neat soul patch under the lower lip, and a short chin beard along the jawline. ' +
  'He wears a plain, blank white crewneck t-shirt (zero text or logos) under a dark grey open zip-up hoodie, ' +
  'dark cargo pants, and STRICTLY ONLY ONE black digital smartwatch on his LEFT wrist (his right wrist is completely bare with NO watch or bracelet).';

const COMPOSITION_SLOTS = [
  'CAMERA & POSITION: Place the storyteller STANDING on the LEFT THIRD of the frame, angled slightly right as he welcomes the viewer and gestures toward the rich historical scene filling the right two-thirds of the canvas.',
  'CAMERA & POSITION: Place the storyteller SEATED on a low wooden bench or stone ledge on the RIGHT THIRD of the frame, leaning forward thoughtfully as the main historical scene unfolds across the left and center.',
  'CAMERA & POSITION: Place the storyteller STANDING slightly LEFT-OF-CENTER inside the environment (medium shot), visibly reacting to the dramatic objects/setting around him.',
  'CAMERA & POSITION: Place the storyteller SITTING OR KNEELING calmly on the LEFT THIRD of the frame beside antique manuscripts/artifacts while gesturing across to the right side of the scene.',
  'CAMERA & POSITION: Place the storyteller STANDING on the RIGHT THIRD of the frame near a carved archway, looking toward the center/left where the dramatic story moment is illuminated.',
  'CAMERA & POSITION: Place the storyteller SEATED AT A WOODEN DESK near the CENTER-RIGHT foreground, immersed in reading or explaining the historic scroll with warm lantern light.',
];

const DANGLING_END_WORDS = new Set([
  'yang', 'dan', 'atau', 'di', 'ke', 'dari', 'daripada', 'untuk', 'kepada',
  'pada', 'dengan', 'dalam', 'bila', 'masa', 'ketika', 'kalau', 'jika',
  'sebab', 'kerana', 'tapi', 'tetapi', 'lepas', 'selepas', 'sebelum', 'macam',
  'seperti', 'oleh', 'akan', 'telah', 'sudah', 'tengah', 'sedang', 'adalah',
  'ialah', 'bahawa', 'pun', 'juga', 'lagi', 'masih', 'ini', 'itu', 'yg', 'utk',
  'dgn', 'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'that',
  'which', 'with',
]);

function stripDanglingWords(words) {
  const out = [...words];
  while (out.length > 0) {
    const lastClean = out[out.length - 1].toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!lastClean || DANGLING_END_WORDS.has(lastClean)) {
      out.pop();
    } else {
      break;
    }
  }
  return out;
}

export function sanitizeShortMalayText(text, maxWords = 6, fallback = 'KISAH SAHABAT NABI') {
  const cleaned = String(text || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/["'`\n\r]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;

  // Prefer the first complete sentence/clause when it fits cleanly within maxWords
  const firstClauseMatch = cleaned.match(/^([^.!?\n;—]+[.!?]?)/);
  if (firstClauseMatch) {
    const clause = firstClauseMatch[1].replace(/[,:;—-]+$/g, '').trim();
    const clauseWords = clause.split(' ').filter(Boolean);
    if (clauseWords.length >= 2 && clauseWords.length <= maxWords) {
      const trimmed = stripDanglingWords(clauseWords);
      if (trimmed.length >= 2) {
        return trimmed.join(' ');
      }
    }
  }

  const sliced = cleaned.split(' ').filter(Boolean).slice(0, maxWords);
  const completeWords = stripDanglingWords(sliced);
  if (completeWords.length < 2) return fallback;
  return completeWords.join(' ').replace(/[,:;—-]+$/g, '').trim() || fallback;
}

export function summarizeThreadBeatForTornNote(postText, fallback = 'BABAK PENTING KISAH') {
  const stripped = String(postText || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/^(?:okay\s+back\s+to\s+the\s+story[.!\s]*|thread\s*#?\d+\s*[:\-]?\s*|part\s*#?\d+\s*[:\-]?\s*)/i, '')
    .replace(/["'`\n\r]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) return fallback;

  // If the opening sentence itself is a crisp 2-5 word complete thought, keep it intact
  const firstSentenceMatch = stripped.match(/^([^.!?]+[.!?])/);
  if (firstSentenceMatch) {
    const sentence = firstSentenceMatch[1].trim();
    const sWords = sentence.split(' ').filter(Boolean);
    if (sWords.length >= 2 && sWords.length <= 5) {
      const cleanedWords = stripDanglingWords(sWords);
      if (cleanedWords.length >= 2) {
        return cleanedWords.join(' ').replace(/[,:;—-]+$/g, '').trim();
      }
    }
  }

  const low = stripped.toLowerCase();
  if (/ekonomi|boikot|sekatan|kebulur|dagang|perniagaan/.test(low)) return 'TEKANAN EKONOMI MAKKAH';
  if (/syarat|perjanjian|ugut|halang|larang/.test(low)) return 'SYARAT BERAT DIKENAKAN';
  if (/hijrah|madinah|berangkat|melarikan|keluar dari makkah/.test(low)) return 'PERJALANAN HIJRAH BERMULA';
  if (/perang|pedang|panah|musuh|battle|uhud|badar|rom|parsi|benteng/.test(low)) return 'DETIK PERJUANGAN SAHABAT';
  if (/menangis|air mata|sedih|doa|sujud|masjid|solat|azan/.test(low)) return 'DOA MENYENTUH HATI';
  if (/umar|khalifah|gabenor|harta|dinar|dirham|istana|pasar|miskin|sedekah/.test(low)) return 'KEADILAN & AMANAH PEMIMPIN';
  if (/syahid|gugur|wafat|terkorban|akhir hayat/.test(low)) return 'PENGORBANAN HINGGA AKHIR';
  if (/peluk islam|syahadah|iman|dakwah|tauhid/.test(low)) return 'TEGUH MEMPERTAHAN IMAN';

  return sanitizeShortMalayText(stripped, 4, fallback);
}

export function isPromoSellingPost(post) {
  const text = typeof post === 'string' ? post : String(post?.content || '');
  const low = text.toLowerCase();
  return (
    /https?:\/\/\S+/i.test(text) ||
    /\b(shopee|lazada|tiktok\s*shop|tiktok|pinduoduo|yangkeduo)\b\s*[:\-]/i.test(low) ||
    /\b(s\.shopee|shopee\.com|s\.lazada|lazada\.com|vt\.tiktok|shop\.tiktok|mobile\.yangkeduo|pinduoduo\.com)\b/i.test(low) ||
    /pause iklan|try beli dekat sini|boleh lah try beli|beli dekat sini|link produk|shopping link|affiliate/i.test(low)
  );
}

function inferDeterministicVisualSpec(postText, index, total, topic, sahabahName) {
  const low = String(postText || '').toLowerCase();
  const isPromo = isPromoSellingPost(postText);

  if (index === 0) {
    return {
      action:
        'He stands in a welcoming, enthusiastic storytelling pose with a warm friendly smile, holding a classic ornate historic Islamic manuscript against his chest with his right hand while gesturing openly with his left hand wrapped with dark prayer beads (misbaha).',
      setting:
        'A cozy warm indoor library with wooden bookshelves, soft hanging lamp lighting, and indoor plants; on the right an ornate Islamic arched window overlooks an ancient desert city and mosque silhouette at sunset.',
      headline: 'KISAH SAHABAT NABI',
      tornNote: sanitizeShortMalayText(topic || sahabahName || 'JARANG DIDENGAR TAPI SAHIH!', 6),
    };
  }

  if (isPromo) {
    return {
      action:
        'He flashes a cheerful playful grin holding up one finger playfully like calling a brief ad break, with his black digital smartwatch visible on his wrist.',
      setting:
        'A bright warm modern-meets-heritage desk corner with soft pastel notebook paper backdrop, subtle shopping bag icons drawn as clean doodles, warm cozy lighting.',
      headline: 'PAUSE IKLAN KEJAP GENG',
      tornNote: 'LINK PRODUK DEKAT BAWAH 👇',
    };
  }

  if (index >= total - 1 || /rujukan|reference|hayatus sahabah|siyar/i.test(low)) {
    return {
      action:
        'He sits calmly with a warm grateful expression, holding an open classical leather-bound kitab manuscript while pointing gently toward a verified reference note.',
      setting:
        'A peaceful sunlit study room with stacked classic Islamic history books, brass oil lamp, geometric wooden mashrabiya window glowing softly.',
      headline: 'IBRAH & RUJUKAN SAHIH',
      tornNote: sanitizeShortMalayText(sahabahName || 'HAYATUS SAHABAH & SIYAR', 6),
    };
  }

  if (/perang|pedang|panah|musuh|battle|uhud|badar|rom|parsi/i.test(low)) {
    return {
      action:
        'He looks intensely focused and moved, leaning forward with clenched fist near his chest as if recounting a heroic historic turning point.',
      setting:
        'Dramatic dusk desert valley horizon viewed beyond a stone fortress parapet, distant torches and dusty golden clouds in moody cinematic lighting — zero faces or human figures in the historical background.',
      headline: 'DETIK PERJUANGAN',
      tornNote: summarizeThreadBeatForTornNote(postText, 'DETIK PALING MENDEBARKAN!'),
    };
  }

  if (/menangis|air mata|sedih|doa|sujud|masjid|solat|azan/i.test(low)) {
    return {
      action:
        'He has a deeply touched, contemplative expression with one hand resting softly over his heart and his left hand holding dark prayer beads (misbaha).',
      setting:
        'Inside a tranquil antique stone courtyard mosque corridor with warm lantern light casting soft arches across sandstone walls at dawn, subtle ink sketches of calligraphy borders — strictly empty of other people.',
      headline: 'SAAT MENYENTUH HATI',
      tornNote: summarizeThreadBeatForTornNote(postText, 'HATI TERUS TERSENTUH'),
    };
  }

  if (/umar|khalifah|gabenor|harta|dinar|dirham|istana|pasar|miskin|sedekah/i.test(low)) {
    return {
      action:
        'He looks surprised and intrigued with raised eyebrows, gesturing toward a rolled parchment scroll and a few antique gold coins / simple clay vessel resting on a wooden table.',
      setting:
        'Warm lantern-lit classical stone hall and desert archive desk with brass inkwell, rolled parchment records, and carved Islamic arches in the background — no background faces.',
      headline: 'PLOT TWIST KISAH NI',
      tornNote: summarizeThreadBeatForTornNote(postText, 'TAK SANGKA MACAM NI'),
    };
  }

  const beatSummary = summarizeThreadBeatForTornNote(postText, 'BABAK PENENTU KISAH');
  const semanticHeadline = /ekonomi|boikot|sekatan|dagang/i.test(low)
    ? 'TEKANAN EKONOMI QURAISY'
    : /syarat|perjanjian|ugut/i.test(low)
      ? 'UJIAN & SYARAT BERAT'
      : /hijrah|madinah/i.test(low)
        ? 'LANGKAH MENUJU HIJRAH'
        : 'TITIK PERUBAHAN KISAH';

  return {
    action:
      'He is in an expressive mid-storytelling gesture, slightly leaning forward with bright curious eyes as he explains the next twist clearly with one hand raised.',
    setting:
      'Warm textured archival study backdrop with faint vintage desert map lines, lantern glow, and antique stone arch silhouette in the distance.',
    headline: semanticHeadline,
    tornNote: beatSummary,
  };
}

export function composeThreadImagePrompt({
  positionSpec = '',
  action,
  setting,
  headline,
  tornNote,
  hasReferenceImage = false,
}) {
  const refNote = hasReferenceImage
    ? 'Use the uploaded reference photo ONLY for his face, hair, beard, hoodie, white tee, cargo pants, and single left-wrist smartwatch — DO NOT copy the centered pose or identical outer frame from the reference photo; draw a completely fresh posture and camera framing.'
    : '';

  return (
    `Generate a 4:5 vertical portrait image: ${STORYTELLER_CHARACTER_PROMPT} ${refNote}` +
    `\n\n${positionSpec || COMPOSITION_SLOTS[0]}` +
    `\n\nAction & Situational Storytelling: ${action} Make his body language actively illustrate what is happening in the story right now. Strictly NEVER depict Prophet Muhammad s.a.w., any Sahabah faces, or any distant human crowd silhouettes anywhere in the background — only our modern Malaysian storyteller appears as a human figure.` +
    `\n\nSetting & Props: ${setting}` +
    `\n\nText & Scrapbook Style: Editorial Meta Threads collage style with varied torn paper accents, subtle masking tape, hand-drawn doodle arrows/sparkles, bold condensed Malay headline at the top reading "${String(headline || 'KISAH SAHABAT NABI').toUpperCase()}", ` +
    `and a torn paper note in a clear corner (away from the character) reading "${String(tornNote || '').toUpperCase()}". Crisp 2D anime-cartoon art, warm cinematic lighting, ONLY 1 smartwatch on his left wrist.`
  );
}

export async function generateTailoredImagePrompts({
  topic = '',
  sahabahName = '',
  posts = [],
  indices = [],
  hasReferenceImage = false,
  excludePromo = true,
} = {}) {
  const normalizedPosts = (Array.isArray(posts) ? posts : []).map((p) =>
    typeof p === 'string' ? p : String(p?.content || '')
  );
  const rawIndices = (Array.isArray(indices) && indices.length > 0
    ? indices
    : normalizedPosts.map((_, i) => i)
  ).filter((i) => Number.isInteger(i) && i >= 0 && i < normalizedPosts.length);

  const targetIndices = excludePromo
    ? rawIndices.filter((i) => !isPromoSellingPost(normalizedPosts[i]))
    : rawIndices;

  if (targetIndices.length === 0) return [];

  const total = normalizedPosts.length;
  let aiSpecsByIndex = {};

  // Use OpenRouter in parallel chunks to craft tightly story-matched Malay summaries & dynamic camera framing
  if (process.env.OPENROUTER_API_KEY) {
    try {
      const chunks = [];
      for (let i = 0; i < targetIndices.length; i += 6) {
        chunks.push(targetIndices.slice(i, i + 6));
      }
      const sys =
        'You are an Islamic History Art Director designing illustrated 4:5 Meta Threads storyboard panels in Bahasa Melayu. Return strict JSON only.';

      const chunkResults = await Promise.all(
        chunks.map(async (chunkIndices) => {
          const threadsInput = chunkIndices
            .map(
              (idx) =>
                `Thread ${idx + 1}/${total} (Assigned framing slot: ${COMPOSITION_SLOTS[idx % COMPOSITION_SLOTS.length]}): ${normalizedPosts[idx]}`
            )
            .join('\n\n');
          const usr = `Story Topic: ${topic}\nSahabah: ${sahabahName}\n\nFor EACH requested thread index below, return a JSON object mapping thread index (0-based integer string) to:\n- "positionSpec": follow the assigned framing slot (e.g. standing on left, sitting on right, standing center-left, seated at desk, kneeling left) so consecutive slides NEVER look identical\n- "action": expressive situational pose & gesture depicting that exact moment in the thread (NO Prophet/Sahabah faces)\n- "setting": concrete historical environment & props matching that thread beat (ZERO background human silhouettes)\n- "headline": 2 to 4 complete uppercase Bahasa Melayu words for top banner summarizing the theme (NEVER generic "SAMBUNGAN #16")\n- "tornNote": a COMPLETE, grammatically self-contained 2 to 5 word uppercase Bahasa Melayu summary of that thread's key point (NEVER copy cut-off text mid-sentence, NEVER end with dangling words like YANG, DAN, UNTUK, BILA, DI, KE, DARI, TAPI, SEBAB; NO URLs)\n\nThreads:\n${threadsInput}\n\nReturn ONLY JSON like {"0":{"positionSpec":"...","action":"...","setting":"...","headline":"...","tornNote":"..."}}`;
          const raw = await Promise.race([
            executeAiTask(sys, usr, true, { module: 'sahabah-art-director' }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Art director timeout')), 25000)),
          ]);
          const jsonMatch = String(raw || '').match(/\{[\s\S]*\}/)?.[0];
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch);
            return parsed && typeof parsed === 'object' ? parsed : {};
          }
          return {};
        })
      );

      for (const parsedChunk of chunkResults) {
        Object.assign(aiSpecsByIndex, parsedChunk);
      }
    } catch {
      // Fall back cleanly to deterministic story-beat art direction
    }
  }

  return targetIndices.map((idx) => {
    const postText = normalizedPosts[idx];
    const fallback = inferDeterministicVisualSpec(postText, idx, total, topic, sahabahName);
    const slotPosition = COMPOSITION_SLOTS[idx % COMPOSITION_SLOTS.length];
    const aiSpec = aiSpecsByIndex[String(idx)] || aiSpecsByIndex[idx] || null;
    const extraPos = aiSpec?.positionSpec ? ` (${String(aiSpec.positionSpec).trim()})` : '';
    const positionSpec = `${slotPosition}${extraPos}`;
    const action = String(aiSpec?.action || fallback.action).trim();
    const setting = String(aiSpec?.setting || fallback.setting).trim();
    const headline = sanitizeShortMalayText(aiSpec?.headline || fallback.headline, 4, fallback.headline).toUpperCase();
    const tornNote = sanitizeShortMalayText(aiSpec?.tornNote || fallback.tornNote, 5, fallback.tornNote).toUpperCase();

    return {
      index: idx,
      headline,
      tornNote,
      prompt: composeThreadImagePrompt({
        positionSpec,
        action,
        setting,
        headline,
        tornNote,
        hasReferenceImage,
      }),
    };
  });
}
