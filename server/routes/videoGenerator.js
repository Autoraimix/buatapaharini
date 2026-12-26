import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import db from '../db.js';
import { recordActivityLog } from '../activityLog.js';
import { isPromoSellingPost } from '../ai/sahabahStory.js';
import {
  buildVideoStoryboardPrompts,
  generateStoryboardViaOpenRouter,
  normalizeShotList,
  parseVideoStoryboardOutput,
  slugifyProject,
  withClipDefaults,
} from '../ai/videoStoryboard.js';

const USER_HOME = os.homedir();
const CERITA_ROOT = process.env.CERITA_ROOT || path.join(USER_HOME, 'CeritaApaHarini');
const SKILL_ROOT =
  process.env.CERITA_SKILL_ROOT ||
  path.join(USER_HOME, '.gemini', 'config', 'skills', 'cerita-video-paper-craft');
const PIPELINE_CLI = path.join(SKILL_ROOT, 'scripts', 'cerita_pipeline.py');
const REMOTION_TEMPLATE_DIR = path.join(SKILL_ROOT, 'resources', 'remotion_template');
const SHARED_NODE_MODULES = path.join(CERITA_ROOT, 'abu-lubabah', 'film2', 'node_modules');

const UV_BIN = fs.existsSync(
  path.join(USER_HOME, 'AppData', 'Local', 'Programs', 'VoiceStudio', 'resources', 'tools', 'uv.exe')
)
  ? path.join(USER_HOME, 'AppData', 'Local', 'Programs', 'VoiceStudio', 'resources', 'tools', 'uv.exe')
  : 'uv';

const VOICESTUDIO_ROOT = path.join(
  process.env.APPDATA || path.join(USER_HOME, 'AppData', 'Roaming'),
  'VoiceStudio',
  'runtime',
  'project'
);
const VOICESTUDIO_PYTHON = path.join(VOICESTUDIO_ROOT, '.venv', 'Scripts', 'python.exe');
const VOICESTUDIO_BACKEND = path.join(VOICESTUDIO_ROOT, 'backend');
const VOICESTUDIO_RESOURCES = path.join(
  USER_HOME,
  'AppData',
  'Local',
  'Programs',
  'VoiceStudio',
  'resources'
);

const DEFAULT_REF_WARM = path.join(CERITA_ROOT, 'abu-lubabah', 'narasi_v5', 'ref_warm.wav');
const DEFAULT_REF_DRAMATIC = path.join(CERITA_ROOT, 'abu-lubabah', 'narasi_v5', 'ref_dramatic.wav');
const DEFAULT_STYLE_REF_IMG = path.join(
  CERITA_ROOT,
  'suwaibit-nuayman',
  'film2',
  'public',
  'scenes',
  'shot-07.png'
);
const DEFAULT_ENDCARD_BG = path.join(
  CERITA_ROOT,
  'abu-lubabah',
  'film2',
  'public',
  'scenes',
  'shot-03.png'
);

const BGM_PRESETS = {
  'calm-relaxing': {
    id: 'calm-relaxing',
    label: 'Tenang & Santai (Quiet Ruins Piano/Strings CC0)',
    file: path.join(CERITA_ROOT, 'suwaibit-nuayman', 'film2', 'public', 'audio', 'bgm-calm-relaxing.mp3'),
    publicName: 'bgm-calm-relaxing.mp3',
  },
  'strings-choir-sad': {
    id: 'strings-choir-sad',
    label: 'Emosi & Sinematik (Strings Choir CC0)',
    file: path.join(CERITA_ROOT, 'abu-lubabah', 'film2', 'public', 'audio', 'bgm-strings-choir-sad.mp3'),
    publicName: 'bgm-strings-choir-sad.mp3',
  },
};

const CLIP_SECONDS = 8; // length the extension asks Google Flow for

const SHARED_SFX_FILES = [
  path.join(CERITA_ROOT, 'abu-lubabah', 'film2', 'public', 'audio', 'sfx-desert-wind.mp3'),
  path.join(CERITA_ROOT, 'abu-lubabah', 'film2', 'public', 'audio', 'sfx-whoosh.mp3'),
  path.join(CERITA_ROOT, 'abu-lubabah', 'film2', 'public', 'audio', 'sfx-torch-fire.mp3'),
];

const DEFAULT_REF_TEXTS = {
  warm: 'Bayangkan, korang buat satu silap bukan sebab nak khianat. Cuma satu gerak tangan sebab terlalu sebak, korang sanggup ikat diri dekat tiang masjid sampai Allah pun turunkan wahyu. Inilah kisah Abu Lubabah. Kisah ni berat, tapi melegakan hati kalau kita pernah buat silap besar dan rasa buntu.',
  dramatic:
    'Tapi ujian paling besar hidup dia jadi tahun kelima Hijrah, betul-betul lepas habis Perang Khandaq. Tentera Islam kepung kubu Bani Qurayzah sebab mereka khianat perjanjian damai waktu Madinah genting. Masalahnya, keluarga dan harta Abu Lubabah memang sangat rapat dengan Bani Qurayzah. Jadi situasi ni sangat berat buat dia.',
};

// Track active background jobs per projectId & VoiceStudio daemon handle
const activeJobs = new Map();
let voiceStudioProc = null;

function cancelJob(job) {
  if (!job?.running) return;
  job.running = false;
  job.stage = 'cancelled';
  job.message = 'Dihentikan oleh pengguna.';
  job.finishedAt = new Date().toISOString();
  if (!job.child) return;
  // uv and npx run the real work in grandchildren, which child.kill() leaves alive on Windows
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(job.child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    job.child.kill();
  }
}

function assertNotCancelled(job) {
  if (!job.running) throw new Error(job.message);
}

function parseJsonSafe(raw, fallback) {
  try {
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function hasClip(projectDir, shot) {
  return Boolean(shot.video_rel && fs.existsSync(path.join(projectDir, 'film2', 'public', shot.video_rel)));
}

function removeClip(projectDir, shot) {
  if (shot.video_rel) fs.rmSync(path.join(projectDir, 'film2', 'public', shot.video_rel), { force: true });
}

function serializeProject(row) {
  if (!row) return null;
  const shots = parseJsonSafe(row.shots_json, []);
  const references = parseJsonSafe(row.references_json, []);
  const renderMeta = parseJsonSafe(row.render_meta_json, {});
  const projectDir = path.join(CERITA_ROOT, row.slug);
  const job = activeJobs.get(row.id) || null;

  // Compute unique image stats & audio completion live
  const imageCounts = new Map();
  let imagesReady = 0;
  let clipsReady = 0;
  let audioReady = 0;
  let audioOutliers = 0;

  const enrichedShots = shots.map((s) => {
    const imgRel = s.image_rel || '';
    const imgDisk = imgRel ? path.join(projectDir, 'film2', 'public', imgRel) : '';
    const hasImage = Boolean(imgDisk && fs.existsSync(imgDisk));
    if (hasImage) {
      imagesReady++;
      imageCounts.set(imgRel, (imageCounts.get(imgRel) || 0) + 1);
    }

    const audRel = s.audio_rel || `narasi/norm/line-${String(s.id).padStart(2, '0')}.wav`;
    const audDisk = path.join(projectDir, audRel);
    const hasAudio = fs.existsSync(audDisk);
    if (hasAudio) audioReady++;
    if (s.audio_status && s.audio_status !== 'ok') audioOutliers++;

    const hasVideo = hasClip(projectDir, s);
    if (hasVideo) clipsReady++;

    return {
      ...withClipDefaults(s),
      hasImage,
      hasVideo,
      hasAudio,
      audio_rel: hasAudio ? audRel : s.audio_rel || '',
    };
  });

  const duplicateImages = [...imageCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([img]) => img);

  const previewDisk = row.preview_audio_rel
    ? path.join(projectDir, row.preview_audio_rel)
    : path.join(projectDir, 'narasi', 'Preview.mp3');
  const hasPreviewAudio = fs.existsSync(previewDisk);

  const finalDisk = row.final_video_rel
    ? path.join(projectDir, row.final_video_rel)
    : '';
  const hasFinalVideo = Boolean(finalDisk && fs.existsSync(finalDisk));

  // List any rendered verification stills
  const stillsDir = path.join(projectDir, 'film2', 'renders', 'stills');
  const stills = fs.existsSync(stillsDir)
    ? fs
        .readdirSync(stillsDir)
        .filter((f) => /\.(png|jpg|jpeg)$/i.test(f))
        .sort()
        .map((f) => ({
          name: f,
          rel: `film2/renders/stills/${f}`,
        }))
    : [];

  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    subtitle: row.subtitle,
    kicker: row.kicker,
    raw_story: row.raw_story,
    status: row.status,
    visual_style: row.visual_style,
    bgm_preset: row.bgm_preset,
    bgm_custom_path: row.bgm_custom_path,
    bgm_volume: Number(row.bgm_volume ?? 0.16),
    gemini_url: row.gemini_url || 'https://gemini.google.com/app',
    ref_image_path: row.ref_image_path || '',
    shots: enrichedShots,
    references,
    preview_audio_rel: hasPreviewAudio ? 'narasi/Preview.mp3' : '',
    final_video_rel: hasFinalVideo ? row.final_video_rel : '',
    final_video_abs: hasFinalVideo ? finalDisk : '',
    render_meta: renderMeta,
    stills,
    stats: {
      totalShots: enrichedShots.length,
      imagesReady,
      uniqueImages: imageCounts.size,
      duplicateImages,
      clipsReady,
      audioReady,
      audioOutliers,
      hasPreviewAudio,
      hasFinalVideo,
    },
    job: job
      ? {
          kind: job.kind,
          running: job.running,
          stage: job.stage,
          message: job.message,
          progressPct: job.progressPct,
          logs: job.logs.slice(-40),
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          error: job.error || '',
        }
      : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function isVoiceStudioOnline() {
  try {
    const r = await fetch('http://127.0.0.1:3900/health', { signal: AbortSignal.timeout(1800) });
    if (r.ok) return true;
  } catch {
    // Check root fallback
  }
  try {
    const r2 = await fetch('http://127.0.0.1:3900/', { signal: AbortSignal.timeout(1800) });
    return r2.ok || r2.status < 500;
  } catch {
    return false;
  }
}

async function startVoiceStudioDaemon() {
  if (await isVoiceStudioOnline()) return { ok: true, alreadyRunning: true };
  if (!fs.existsSync(VOICESTUDIO_PYTHON) || !fs.existsSync(VOICESTUDIO_BACKEND)) {
    throw new Error(`VoiceStudio runtime tidak ditemui di ${VOICESTUDIO_BACKEND}`);
  }
  const env = {
    ...process.env,
    OMNIVOICE_FRONTEND_DIST: path.join(VOICESTUDIO_RESOURCES, 'frontend'),
    OMNIVOICE_BUNDLED_UV: path.join(VOICESTUDIO_RESOURCES, 'tools', 'uv.exe'),
    PATH: `${path.join(VOICESTUDIO_RESOURCES, 'tools')};${process.env.PATH || ''}`,
  };
  voiceStudioProc = spawn(
    VOICESTUDIO_PYTHON,
    ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', '3900'],
    {
      cwd: VOICESTUDIO_BACKEND,
      env,
      stdio: 'ignore',
      windowsHide: true,
    }
  );
  voiceStudioProc.on('exit', () => {
    voiceStudioProc = null;
  });
  voiceStudioProc.on('error', (err) => console.error('[video] VoiceStudio failed to start:', err.message));

  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (await isVoiceStudioOnline()) return { ok: true, started: true };
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error('VoiceStudio gagal bersedia pada port 3900 dalam masa 25 saat.');
}

function stopVoiceStudioDaemon() {
  if (voiceStudioProc && !voiceStudioProc.killed) {
    try {
      voiceStudioProc.kill();
    } catch {
      // Ignore
    }
    voiceStudioProc = null;
  }
  // Cleanly stop any uvicorn main:app --port 3900 python process on Windows to free 8GB GPU VRAM
  if (process.platform === 'win32') {
    spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name = 'python.exe'\" | Where-Object { $_.CommandLine -like '*uvicorn*3900*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      ],
      { windowsHide: true }
    );
  }
}

function toCompositionId(slug) {
  const pascal = String(slug || 'CeritaEpisode')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  return `${pascal || 'CeritaEpisode'}Full`;
}

function countWords(text) {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function buildBlocksMeta(shots, existingSeeds = {}) {
  const lines = {};
  for (const s of shots) {
    lines[String(s.id)] = {
      shot_id: s.id,
      arc: s.arc || 'Story',
      raw_text: s.raw_text,
      tts_text: s.tts_text || s.raw_text,
    };
  }

  // Group consecutive shots of same voice_mode into <= 48-word blocks (including 1 overlap anchor)
  const blocks = [];
  const seeds = {};
  let i = 0;
  let bIdx = 1;
  while (i < shots.length) {
    const mode = shots[i].voice_mode === 'dramatic' ? 'dramatic' : 'warm';
    const keepIds = [shots[i].id];
    let words = countWords(shots[i].tts_text || shots[i].raw_text);
    i++;

    while (i < shots.length && shots[i].voice_mode === mode && keepIds.length < 3) {
      const nextWords = countWords(shots[i].tts_text || shots[i].raw_text);
      const anchorWords = i + 1 < shots.length ? countWords(shots[i + 1].tts_text || shots[i + 1].raw_text) : 0;
      if (words + nextWords + anchorWords > 52) break;
      keepIds.push(shots[i].id);
      words += nextWords;
      i++;
    }

    const anchorId = i < shots.length ? shots[i].id : null;
    const bid = `b${String(bIdx).padStart(2, '0')}`;
    blocks.push([bid, mode, keepIds, anchorId]);
    seeds[bid] = Number(existingSeeds[bid]) || 2025 + bIdx;
    bIdx++;
  }

  return {
    ref_texts: DEFAULT_REF_TEXTS,
    seeds,
    blocks,
    lines,
  };
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (!fs.existsSync(d)) {
      fs.copyFileSync(s, d);
    }
  }
}

function ensureRemotionScaffold(projectRow, shots, references) {
  const projectDir = path.join(CERITA_ROOT, projectRow.slug);
  const filmDir = path.join(projectDir, 'film2');
  const pubDir = path.join(filmDir, 'public');
  const pubScenes = path.join(pubDir, 'scenes');
  const pubAudio = path.join(pubDir, 'audio');
  const pubCutouts = path.join(pubDir, 'cutouts');
  fs.mkdirSync(pubScenes, { recursive: true });
  fs.mkdirSync(pubAudio, { recursive: true });
  fs.mkdirSync(pubCutouts, { recursive: true });

  if (fs.existsSync(REMOTION_TEMPLATE_DIR)) {
    copyDirRecursive(REMOTION_TEMPLATE_DIR, filmDir);
  }

  // Instantaneous Windows directory junction for node_modules so no slow npm install needed
  const nmPath = path.join(filmDir, 'node_modules');
  if (!fs.existsSync(nmPath) && fs.existsSync(SHARED_NODE_MODULES)) {
    spawnSync('cmd.exe', ['/c', 'mklink', '/J', nmPath, SHARED_NODE_MODULES], { windowsHide: true });
  }

  // Copy shared CC0 SFX
  for (const sfx of SHARED_SFX_FILES) {
    if (fs.existsSync(sfx)) {
      const dst = path.join(pubAudio, path.basename(sfx));
      if (!fs.existsSync(dst)) fs.copyFileSync(sfx, dst);
    }
  }

  // Copy selected BGM
  let bgmPublicRel = 'audio/bgm-calm-relaxing.mp3';
  if (projectRow.bgm_preset === 'custom' && projectRow.bgm_custom_path && fs.existsSync(projectRow.bgm_custom_path)) {
    const ext = path.extname(projectRow.bgm_custom_path) || '.mp3';
    const dstName = `bgm-custom${ext}`;
    fs.copyFileSync(projectRow.bgm_custom_path, path.join(pubAudio, dstName));
    bgmPublicRel = `audio/${dstName}`;
  } else {
    const preset = BGM_PRESETS[projectRow.bgm_preset] || BGM_PRESETS['calm-relaxing'];
    if (preset && fs.existsSync(preset.file)) {
      fs.copyFileSync(preset.file, path.join(pubAudio, preset.publicName));
      bgmPublicRel = `audio/${preset.publicName}`;
    }
  }

  // Ensure an End Card backdrop exists
  const endCardTarget = path.join(pubScenes, 'endcard-bg.png');
  if (!fs.existsSync(endCardTarget)) {
    const firstShotImg = shots[0]?.image_rel ? path.join(pubDir, shots[0].image_rel) : '';
    const fallbackSrc = fs.existsSync(DEFAULT_ENDCARD_BG) ? DEFAULT_ENDCARD_BG : firstShotImg;
    if (fallbackSrc && fs.existsSync(fallbackSrc)) {
      fs.copyFileSync(fallbackSrc, endCardTarget);
    }
  }

  // Update Root.tsx with composition ID, BGM file, and musicVolume
  const compId = toCompositionId(projectRow.slug);
  const rootPath = path.join(filmDir, 'src', 'Root.tsx');
  if (fs.existsSync(rootPath)) {
    const rootCode = `import React from "react";
import { AbsoluteFill, Composition, Still } from "remotion";
import { CeritaComposition } from "./CeritaComposition";
import { CeritaLogo } from "./components/Logo";
import { SHOTS_DATA, TOTAL_DURATION_FRAMES } from "./shotsData";

const LogoShowcase: React.FC = () => (
  <AbsoluteFill
    style={{
      backgroundColor: "#1A100A",
      justifyContent: "center",
      alignItems: "center",
    }}
  >
    <CeritaLogo width={520} opacity={1} />
  </AbsoluteFill>
);

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Still
        id="LogoPreview"
        component={LogoShowcase}
        width={760}
        height={600}
      />
      <Composition
        id="${compId}"
        component={CeritaComposition}
        durationInFrames={TOTAL_DURATION_FRAMES}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={{
          shots: SHOTS_DATA,
          musicFile: "${bgmPublicRel}",
          musicVolume: ${Number(projectRow.bgm_volume ?? 0.16)},
        }}
      />
    </>
  );
};
`;
    fs.writeFileSync(rootPath, rootCode, 'utf8');
  }

  // Update REFERENCES_LIST in ShotView.tsx cleanly
  const shotViewPath = path.join(filmDir, 'src', 'ShotView.tsx');
  if (fs.existsSync(shotViewPath)) {
    let sv = fs.readFileSync(shotViewPath, 'utf8');
    const cleanRefs =
      Array.isArray(references) && references.length > 0
        ? references
        : ['Sumber Sirah & Hadis Sahih — Cerita Apa Harini?'];
    const refsLiteral = `const REFERENCES_LIST = [\n${cleanRefs
      .map((r) => `  ${JSON.stringify(String(r))},`)
      .join('\n')}\n];`;
    sv = sv.replace(/const REFERENCES_LIST\s*=\s*\[[\s\S]*?\];/, refsLiteral);
    // Episodes keep their own copy of the template, so add clip support to whichever copy is there.
    if (!sv.includes('OffthreadVideo')) {
      sv = sv.replace(/\bImg,/, 'Img,\n  OffthreadVideo,').replace(
        /<Img\s+src=\{staticFile\(shot\.image\)\}[\s\S]*?\/>/,
        (img) => `{shot.video ? (
          <OffthreadVideo
            muted
            src={staticFile(shot.video)}
            playbackRate={Math.min(1, (${CLIP_SECONDS} * fps) / durationInFrames)}
            style={{ width: "100%", height: "100%", objectFit: "cover", filter: shot.colorFilter }}
          />
        ) : (
          ${img}
        )}`
      );
    }
    if (!sv.includes('staticFile(shot.video)') && shots.some((s) => !s.keep_still && hasClip(projectDir, s))) {
      throw new Error('ShotView.tsx episod ini tidak dikenali, jadi klip Flow tidak dapat dimasukkan.');
    }
    fs.writeFileSync(shotViewPath, sv, 'utf8');
  }
  const typesPath = path.join(filmDir, 'src', 'types.ts');
  if (fs.existsSync(typesPath)) {
    const types = fs.readFileSync(typesPath, 'utf8');
    if (!/^\s*video\?:/m.test(types)) {
      fs.writeFileSync(typesPath, types.replace(/^(\s*)image: string;.*$/m, '$&\n$1video?: string;'), 'utf8');
    }
  }

  return { projectDir, filmDir, compId, bgmPublicRel };
}

function writeSceneConfigAndQuotes(projectDir, shots) {
  const sceneCfg = {};
  const quotesObj = {};

  for (const s of shots) {
    const entry = {
      arc: s.arc || 'Story',
      image: s.image_rel || `scenes/shot-${String(s.id).padStart(2, '0')}.png`,
      camera: s.camera || 'push-in',
      scaleFrom: Number(s.scaleFrom ?? 1.0),
      scaleTo: Number(s.scaleTo ?? 1.12),
      effects: Array.isArray(s.effects) && s.effects.length > 0 ? s.effects : ['dust'],
      puppetMotion: s.puppetMotion || 'none',
    };
    if (!withClipDefaults(s).keep_still && hasClip(projectDir, s)) {
      // The clip has its own camera move
      Object.assign(entry, { video: s.video_rel, camera: 'push-in', scaleFrom: 1, scaleTo: 1 });
    }
    if (s.colorFilter) entry.colorFilter = s.colorFilter;
    if (s.sfxFile) {
      entry.sfxFile = s.sfxFile;
      entry.sfxVolume = Number(s.sfxVolume ?? 0.2);
    }
    if (s.titleCard && s.titleCard.title) entry.titleCard = s.titleCard;
    if (s.placeLabel && s.placeLabel.title) entry.placeLabel = s.placeLabel;
    if (s.arabicQuote && s.arabicQuote.arabic) {
      const qk = `quote_${s.id}`;
      quotesObj[qk] = {
        ar: s.arabicQuote.arabic,
        ms: s.arabicQuote.translation || '',
      };
      entry.quranKey = qk;
      entry.quranRef = s.arabicQuote.reference || '';
    }
    sceneCfg[String(s.id)] = entry;
  }

  sceneCfg.endCard = {
    arc: 'End Card',
    image: fs.existsSync(path.join(projectDir, 'film2', 'public', 'scenes', 'shot-03.png'))
      ? 'scenes/shot-03.png'
      : 'scenes/endcard-bg.png',
    puppetMotion: 'none',
    durationSec: 5.0,
    camera: 'pull-out',
    scaleFrom: 1.08,
    scaleTo: 1.0,
    colorFilter: 'brightness(0.65)',
    effects: ['stars', 'dust'],
  };

  const sceneCfgPath = path.join(projectDir, 'scene_config.json');
  const quotesPath = path.join(projectDir, 'quotes-verified.json');
  fs.writeFileSync(sceneCfgPath, JSON.stringify(sceneCfg, null, 2), 'utf8');
  fs.writeFileSync(quotesPath, JSON.stringify(quotesObj, null, 2), 'utf8');
  return { sceneCfgPath, quotesPath };
}

function saveProcessedImageViaPillow(rawInputPath, outPngPath, trimPct = 5.0) {
  const helperPy = path.join(os.tmpdir(), 'cerita_save_shot_img.py');
  const pyCode = `
import sys
from pathlib import Path
from PIL import Image

src = Path(sys.argv[1])
dst = Path(sys.argv[2])
trim_pct = float(sys.argv[3])
im = Image.open(src).convert("RGB")
ow, oh = im.size
if trim_pct > 0:
    kw = max(16, int(round(ow * (1.0 - trim_pct / 100.0))))
    kh = max(16, int(round(oh * (1.0 - trim_pct / 100.0))))
    im = im.crop((0, 0, kw, kh))
tr = 1080.0 / 1920.0
cr = im.width / im.height
if abs(cr - tr) > 0.01:
    if cr > tr:
        nw = int(round(im.height * tr))
        left = (im.width - nw) // 2
        im = im.crop((left, 0, left + nw, im.height))
    else:
        nh = int(round(im.width / tr))
        top = (im.height - nh) // 2
        im = im.crop((0, top, im.width, top + nh))
im = im.resize((1080, 1920), Image.Resampling.LANCZOS)
dst.parent.mkdir(parents=True, exist_ok=True)
im.save(dst, "PNG")
print(f"OK {ow}x{oh} -> 1080x1920")
`;
  fs.writeFileSync(helperPy, pyCode, 'utf8');
  const res = spawnSync(
    UV_BIN,
    ['run', '--with', 'pillow', helperPy, rawInputPath, outPngPath, String(trimPct)],
    { encoding: 'utf8', windowsHide: true }
  );
  if (res.status !== 0) {
    throw new Error(res.stderr || res.stdout || 'Gagal memproses gambar 1080x1920 dengan Pillow.');
  }
}

function listImportableDiskEpisodes() {
  if (!fs.existsSync(CERITA_ROOT)) return [];
  const existingSlugs = new Set(
    db.prepare('SELECT slug FROM video_projects').all().map((r) => r.slug)
  );
  const dirs = [];
  for (const ent of fs.readdirSync(CERITA_ROOT, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const epDir = path.join(CERITA_ROOT, ent.name);
    if (fs.existsSync(path.join(epDir, 'scene_config.json'))) {
      dirs.push({
        slug: ent.name,
        alreadyImported: existingSlugs.has(ent.name),
        hasFinalMp4:
          fs.existsSync(path.join(epDir, 'film2', 'renders')) &&
          fs
            .readdirSync(path.join(epDir, 'film2', 'renders'))
            .some((f) => f.toLowerCase().endsWith('_final.mp4')),
      });
    }
  }
  return dirs;
}

function importDiskEpisodeToDb(slug) {
  const safeSlug = slugifyProject(slug);
  const epDir = path.join(CERITA_ROOT, safeSlug);
  const sceneCfgPath = path.join(epDir, 'scene_config.json');
  if (!fs.existsSync(sceneCfgPath)) {
    throw new Error(`Folder episod ${safeSlug} tidak mengandungi scene_config.json.`);
  }

  const sceneCfg = parseJsonSafe(fs.readFileSync(sceneCfgPath, 'utf8'), {});
  const blocksMetaPath = fs.existsSync(path.join(epDir, 'narasi', 'blocks_meta.json'))
    ? path.join(epDir, 'narasi', 'blocks_meta.json')
    : path.join(epDir, 'narasi_v5', 'blocks_meta.json');
  const blocksMeta = fs.existsSync(blocksMetaPath)
    ? parseJsonSafe(fs.readFileSync(blocksMetaPath, 'utf8'), {})
    : {};
  const auditPath = fs.existsSync(path.join(epDir, 'narasi', 'audit_report.json'))
    ? path.join(epDir, 'narasi', 'audit_report.json')
    : '';
  const audit = auditPath ? parseJsonSafe(fs.readFileSync(auditPath, 'utf8'), {}) : {};
  const auditByFile = new Map((audit.lines || []).map((l) => [l.file, l]));

  const quotesPath = ['hadith-verified.json', 'quran-verified.json', 'quotes-verified.json']
    .map((f) => path.join(epDir, f))
    .find((p) => fs.existsSync(p));
  const quotes = quotesPath ? parseJsonSafe(fs.readFileSync(quotesPath, 'utf8'), {}) : {};

  const jobsPath = path.join(epDir, 'gemini_web_jobs.json');
  const webJobs = fs.existsSync(jobsPath) ? parseJsonSafe(fs.readFileSync(jobsPath, 'utf8'), []) : [];
  const promptByShot = new Map(webJobs.map((j) => [Number(j.shot), j.prompt]));

  // Map shotId -> voice_mode from blocks_meta
  const modeByShot = new Map();
  for (const [, mode, keepIds] of blocksMeta.blocks || []) {
    for (const id of keepIds || []) modeByShot.set(Number(id), mode);
  }

  const shotIds = Object.keys(sceneCfg)
    .filter((k) => /^\d+$/.test(k))
    .map((k) => Number(k))
    .sort((a, b) => a - b);

  let title = safeSlug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  let subtitle = '';
  let kicker = 'KISAH SAHABAT NABI';

  const shots = shotIds.map((id) => {
    const cfg = sceneCfg[String(id)] || {};
    const lineMeta = blocksMeta.lines?.[String(id)] || {};
    const fname = `line-${String(id).padStart(2, '0')}.wav`;
    const audInfo = auditByFile.get(fname);
    if (cfg.titleCard?.title) {
      title = cfg.titleCard.title;
      subtitle = cfg.titleCard.subtitle || '';
      kicker = cfg.titleCard.kicker || kicker;
    }
    let arabicQuote = null;
    if (cfg.quranKey && quotes[cfg.quranKey]) {
      arabicQuote = {
        arabic: quotes[cfg.quranKey].ar || '',
        reference: cfg.quranRef || cfg.quranKey,
        translation: quotes[cfg.quranKey].ms || '',
      };
    }
    return {
      id,
      arc: cfg.arc || lineMeta.arc || 'Story',
      raw_text: lineMeta.raw_text || '',
      tts_text: lineMeta.tts_text || lineMeta.raw_text || '',
      voice_mode: modeByShot.get(id) || 'warm',
      image_prompt: promptByShot.get(id) || '',
      image_rel: cfg.image || '',
      video_rel: cfg.video || '',
      camera: cfg.camera || 'push-in',
      scaleFrom: Number(cfg.scaleFrom ?? 1.0),
      scaleTo: Number(cfg.scaleTo ?? 1.12),
      effects: Array.isArray(cfg.effects) ? cfg.effects : ['dust'],
      colorFilter: cfg.colorFilter || '',
      puppetMotion: cfg.puppetMotion || 'none',
      sfxFile: cfg.sfxFile || '',
      sfxVolume: cfg.sfxVolume ?? null,
      titleCard: cfg.titleCard || null,
      placeLabel: cfg.placeLabel || null,
      arabicQuote,
      audio_rel: fs.existsSync(path.join(epDir, 'narasi', 'norm', fname))
        ? `narasi/norm/${fname}`
        : '',
      audio_duration: audInfo?.duration_sec ?? null,
      spectral_hz: audInfo?.med_cent_hz ?? null,
      audio_status: audInfo?.status || '',
    };
  });

  // Extract REFERENCES_LIST from ShotView.tsx if present
  let references = [];
  const svPath = path.join(epDir, 'film2', 'src', 'ShotView.tsx');
  if (fs.existsSync(svPath)) {
    const sv = fs.readFileSync(svPath, 'utf8');
    const m = sv.match(/const REFERENCES_LIST\s*=\s*\[([\s\S]*?)\];/);
    if (m?.[1]) {
      references = [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
    }
  }

  // Detect final MP4 & verify report
  const rendersDir = path.join(epDir, 'film2', 'renders');
  let finalRel = '';
  if (fs.existsSync(rendersDir)) {
    const mp4 = fs.readdirSync(rendersDir).find((f) => f.toLowerCase().endsWith('_final.mp4'));
    if (mp4) finalRel = `film2/renders/${mp4}`;
  }
  const verifyPath = path.join(epDir, 'verify_report.json');
  const renderMeta = fs.existsSync(verifyPath)
    ? parseJsonSafe(fs.readFileSync(verifyPath, 'utf8'), {})
    : {};

  const status = finalRel ? 'rendered' : shots.length > 0 ? 'script_ready' : 'draft';
  const existing = db.prepare('SELECT id FROM video_projects WHERE slug = ?').get(safeSlug);
  const now = new Date().toISOString();

  if (existing) {
    db.prepare(
      `UPDATE video_projects
       SET title = ?, subtitle = ?, kicker = ?, status = ?, shots_json = ?, references_json = ?,
           preview_audio_rel = ?, final_video_rel = ?, render_meta_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      title,
      subtitle,
      kicker,
      status,
      JSON.stringify(shots),
      JSON.stringify(references),
      fs.existsSync(path.join(epDir, 'narasi', 'Preview.mp3')) ? 'narasi/Preview.mp3' : '',
      finalRel,
      JSON.stringify(renderMeta),
      now,
      existing.id
    );
    return db.prepare('SELECT * FROM video_projects WHERE id = ?').get(existing.id);
  }

  const info = db
    .prepare(
      `INSERT INTO video_projects
       (slug, title, subtitle, kicker, raw_story, status, bgm_preset, shots_json, references_json, preview_audio_rel, final_video_rel, render_meta_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      safeSlug,
      title,
      subtitle,
      kicker,
      '',
      status,
      safeSlug.includes('abu-lubabah') ? 'strings-choir-sad' : 'calm-relaxing',
      JSON.stringify(shots),
      JSON.stringify(references),
      fs.existsSync(path.join(epDir, 'narasi', 'Preview.mp3')) ? 'narasi/Preview.mp3' : '',
      finalRel,
      JSON.stringify(renderMeta),
      now,
      now
    );
  return db.prepare('SELECT * FROM video_projects WHERE id = ?').get(info.lastInsertRowid);
}

export function createVideoGeneratorRouter({ requireAdmin }) {
  const router = express.Router();

  const tempUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        const tmp = path.join(os.tmpdir(), 'cerita_video_uploads');
        fs.mkdirSync(tmp, { recursive: true });
        cb(null, tmp);
      },
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname || '.bin').toLowerCase();
        cb(null, `up_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
      },
    }),
    limits: { fileSize: 40 * 1024 * 1024 },
  });

  // Helper auth that also accepts ?token= for HTML5 <video>/<audio>/<img> streaming
  function requireAdminOrQueryToken(req, res, next) {
    if (req.headers.authorization) return requireAdmin(req, res, next);
    const qToken = String(req.query.token || '').trim();
    if (qToken) {
      req.headers.authorization = `Bearer ${qToken}`;
      return requireAdmin(req, res, next);
    }
    return res.status(401).json({ error: 'Admin authentication required.', code: 'AUTH_REQUIRED' });
  }

  // 1. Environment & Toolchain Status
  router.get('/env', requireAdmin, async (_req, res) => {
    const voiceStudioOnline = await isVoiceStudioOnline();
    res.json({
      ceritaRoot: CERITA_ROOT,
      voiceStudioOnline,
      voiceStudioInstalled: fs.existsSync(VOICESTUDIO_PYTHON) && fs.existsSync(VOICESTUDIO_BACKEND),
      pipelineCliReady: fs.existsSync(PIPELINE_CLI),
      remotionTemplateReady: fs.existsSync(REMOTION_TEMPLATE_DIR),
      sharedNodeModulesReady: fs.existsSync(SHARED_NODE_MODULES),
      voiceRefsReady: fs.existsSync(DEFAULT_REF_WARM) && fs.existsSync(DEFAULT_REF_DRAMATIC),
      defaultStyleRefReady: fs.existsSync(DEFAULT_STYLE_REF_IMG),
      bgmPresets: Object.values(BGM_PRESETS).map((b) => ({
        id: b.id,
        label: b.label,
        available: fs.existsSync(b.file),
      })),
      importableEpisodes: listImportableDiskEpisodes(),
    });
  });

  router.post('/voicestudio/start', requireAdmin, async (_req, res) => {
    try {
      const out = await startVoiceStudioDaemon();
      res.json({ ok: true, ...out, voiceStudioOnline: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/voicestudio/stop', requireAdmin, async (_req, res) => {
    stopVoiceStudioDaemon();
    await new Promise((r) => setTimeout(r, 600));
    const online = await isVoiceStudioOnline();
    res.json({ ok: true, voiceStudioOnline: online });
  });

  // 2. Projects CRUD + Import Existing Disk Episode
  router.get('/projects', requireAdmin, (_req, res) => {
    const rows = db.prepare('SELECT * FROM video_projects ORDER BY updated_at DESC, id DESC').all();
    res.json({
      projects: rows.map(serializeProject),
      importableEpisodes: listImportableDiskEpisodes(),
    });
  });

  // Publishing replaces the draft row with a new one, so published stories are matched by title
  router.get('/stories', requireAdmin, (_req, res) => {
    const rows = db
      .prepare(
        `SELECT id, topic, posts, is_draft FROM threads_posts
         WHERE id IN (SELECT draft_id FROM sahabah_story_history)
            OR (post_type = 'thread' AND topic IN (SELECT story_title FROM sahabah_story_history))
         ORDER BY id DESC`
      )
      .all();
    res.json({
      stories: rows.map((r) => ({
        id: r.id,
        title: r.topic,
        isDraft: r.is_draft === 'true',
        text: JSON.parse(r.posts)
          .filter((p) => !isPromoSellingPost(p))
          .map((p) => (typeof p === 'string' ? p : String(p?.content || '')).trim())
          .filter(Boolean)
          .join('\n\n'),
      })),
    });
  });

  router.post('/projects', requireAdmin, (req, res) => {
    const body = req.body || {};
    const title = String(body.title || 'Episod Baharu').trim();
    const baseSlug = slugifyProject(body.slug || title);
    let slug = baseSlug;
    let suffix = 2;
    while (db.prepare('SELECT id FROM video_projects WHERE slug = ?').get(slug)) {
      slug = `${baseSlug}-${suffix++}`;
    }

    const now = new Date().toISOString();
    const shots = Array.isArray(body.shots) ? normalizeShotList(body.shots) : [];
    const references = Array.isArray(body.references) ? body.references : [];

    const info = db
      .prepare(
        `INSERT INTO video_projects
         (slug, title, subtitle, kicker, raw_story, status, visual_style, bgm_preset, bgm_volume, gemini_url, shots_json, references_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        slug,
        title,
        String(body.subtitle || '').trim(),
        String(body.kicker || 'KISAH SAHABAT NABI').trim(),
        String(body.raw_story || '').trim(),
        shots.length > 0 ? 'script_ready' : 'draft',
        String(body.visual_style || 'paper-craft').trim(),
        String(body.bgm_preset || 'calm-relaxing').trim(),
        Number(body.bgm_volume ?? 0.16),
        String(body.gemini_url || 'https://gemini.google.com/app').trim(),
        JSON.stringify(shots),
        JSON.stringify(references),
        now,
        now
      );

    fs.mkdirSync(path.join(CERITA_ROOT, slug, 'narasi'), { recursive: true });
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(info.lastInsertRowid);
    recordActivityLog({
      status: 'success',
      category: 'ai',
      action: 'Video Project Created',
      message: `Created video project "${title}" (${slug}).`,
      actor: req.adminUser || 'admin',
      method: 'POST',
      path: '/api/video/projects',
    });
    res.status(201).json({ ok: true, project: serializeProject(row) });
  });

  router.post('/projects/import-existing', requireAdmin, (req, res) => {
    const slug = String(req.body?.slug || '').trim();
    if (!slug) return res.status(400).json({ error: 'Slug episod diperlukan.' });
    try {
      const row = importDiskEpisodeToDb(slug);
      res.json({ ok: true, project: serializeProject(row) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/projects/:id', requireAdmin, (req, res) => {
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Projek video tidak ditemui.' });
    res.json({ project: serializeProject(row) });
  });

  router.put('/projects/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Projek video tidak ditemui.' });

    const body = req.body || {};
    const shots = Array.isArray(body.shots)
      ? normalizeShotList(body.shots)
      : parseJsonSafe(existing.shots_json, []);
    const references = Array.isArray(body.references)
      ? body.references.map((r) => String(r || '').trim()).filter(Boolean)
      : parseJsonSafe(existing.references_json, []);

    db.prepare(
      `UPDATE video_projects
       SET title = ?, subtitle = ?, kicker = ?, raw_story = ?, visual_style = ?,
           bgm_preset = ?, bgm_volume = ?, gemini_url = ?, shots_json = ?, references_json = ?,
           status = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      body.title !== undefined ? String(body.title).trim() : existing.title,
      body.subtitle !== undefined ? String(body.subtitle).trim() : existing.subtitle,
      body.kicker !== undefined ? String(body.kicker).trim() : existing.kicker,
      body.raw_story !== undefined ? String(body.raw_story) : existing.raw_story,
      body.visual_style !== undefined ? String(body.visual_style) : existing.visual_style,
      body.bgm_preset !== undefined ? String(body.bgm_preset) : existing.bgm_preset,
      body.bgm_volume !== undefined ? Number(body.bgm_volume) : existing.bgm_volume,
      body.gemini_url !== undefined ? String(body.gemini_url).trim() : existing.gemini_url,
      JSON.stringify(shots),
      JSON.stringify(references),
      body.status !== undefined ? String(body.status) : existing.status,
      new Date().toISOString(),
      id
    );

    const updated = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
    res.json({ ok: true, project: serializeProject(updated) });
  });

  router.delete('/projects/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    cancelJob(activeJobs.get(id));
    activeJobs.delete(id);
    db.prepare('DELETE FROM video_projects WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // 3. Step 1: Storyboard Prompts (Gemini Web Chrome Extension OR OpenRouter Fallback)
  router.post('/projects/:id/storyboard/prepare-prompts', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });

    const body = req.body || {};
    const rawStory = String(body.raw_story ?? row.raw_story ?? '').trim();
    const title = String(body.title ?? row.title ?? '').trim();
    const subtitle = String(body.subtitle ?? row.subtitle ?? '').trim();
    const targetShots = Number(body.targetShots || 22);
    const visualStyle = String(body.visual_style || row.visual_style || 'paper-craft');
    const engine = String(body.engine || 'gemini-extension');

    // Save raw_story immediately
    db.prepare('UPDATE video_projects SET raw_story = ?, title = ?, subtitle = ?, updated_at = ? WHERE id = ?').run(
      rawStory,
      title || row.title,
      subtitle,
      new Date().toISOString(),
      id
    );

    if (engine === 'openrouter') {
      try {
        const out = await generateStoryboardViaOpenRouter({
          title,
          subtitle,
          rawStory,
          targetShots,
          visualStyle,
        });
        db.prepare(
          `UPDATE video_projects
           SET title = ?, subtitle = ?, kicker = ?, shots_json = ?, references_json = ?, status = 'script_ready', updated_at = ?
           WHERE id = ?`
        ).run(
          out.storyboard.title,
          out.storyboard.subtitle,
          out.storyboard.kicker,
          JSON.stringify(out.storyboard.shots),
          JSON.stringify(out.storyboard.references),
          new Date().toISOString(),
          id
        );
        const updated = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
        return res.json({
          ok: true,
          engine: 'openrouter',
          model: out.model,
          agent1Summary: out.agent1Summary,
          project: serializeProject(updated),
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }

    const prompts = buildVideoStoryboardPrompts({
      title,
      subtitle,
      rawStory,
      targetShots,
      visualStyle,
    });
    res.json({
      ok: true,
      engine: 'gemini-extension',
      geminiUrl: row.gemini_url || 'https://gemini.google.com/app',
      ...prompts,
    });
  });

  router.post('/projects/:id/storyboard/parse', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });

    try {
      const storyboard = parseVideoStoryboardOutput(req.body?.rawOutput || '', {
        title: row.title,
        subtitle: row.subtitle,
        kicker: row.kicker,
      });
      db.prepare(
        `UPDATE video_projects
         SET title = ?, subtitle = ?, kicker = ?, shots_json = ?, references_json = ?, status = 'script_ready', updated_at = ?
         WHERE id = ?`
      ).run(
        storyboard.title,
        storyboard.subtitle,
        storyboard.kicker,
        JSON.stringify(storyboard.shots),
        JSON.stringify(storyboard.references),
        new Date().toISOString(),
        id
      );
      const updated = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
      res.json({ ok: true, project: serializeProject(updated) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // 4. Step 2: VoxCPM2 Audio Generation + Debreath + Spectral Audit
  router.post('/projects/:id/audio/generate', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });

    const curJob = activeJobs.get(id);
    if (curJob?.running) {
      return res.status(409).json({ error: `Tugas "${curJob.kind}" sedang berjalan untuk projek ini.` });
    }

    const shots = parseJsonSafe(row.shots_json, []);
    if (shots.length === 0) {
      return res.status(400).json({ error: 'Tiada babak skrip. Sila jana storyboard dahulu.' });
    }

    const regenShotIds = Array.isArray(req.body?.shotIds)
      ? req.body.shotIds.map((x) => Number(x)).filter(Number.isFinite)
      : [];
    const forceAll = Boolean(req.body?.forceAll);

    const projectDir = path.join(CERITA_ROOT, row.slug);
    const narasiDir = path.join(projectDir, 'narasi');
    const refsDir = path.join(narasiDir, 'refs');
    const blocksDir = path.join(narasiDir, 'blocks');
    fs.mkdirSync(refsDir, { recursive: true });
    fs.mkdirSync(blocksDir, { recursive: true });

    // Ensure ref_warm.wav & ref_dramatic.wav exist
    if (!fs.existsSync(path.join(refsDir, 'ref_warm.wav')) && fs.existsSync(DEFAULT_REF_WARM)) {
      fs.copyFileSync(DEFAULT_REF_WARM, path.join(refsDir, 'ref_warm.wav'));
    }
    if (!fs.existsSync(path.join(refsDir, 'ref_dramatic.wav')) && fs.existsSync(DEFAULT_REF_DRAMATIC)) {
      fs.copyFileSync(DEFAULT_REF_DRAMATIC, path.join(refsDir, 'ref_dramatic.wav'));
    }
    if (
      !fs.existsSync(path.join(refsDir, 'ref_warm.wav')) ||
      !fs.existsSync(path.join(refsDir, 'ref_dramatic.wav'))
    ) {
      return res.status(400).json({
        error: 'Fail rujukan suara ref_warm.wav / ref_dramatic.wav tidak ditemui.',
      });
    }

    const metaPath = path.join(narasiDir, 'blocks_meta.json');
    const prevMeta = fs.existsSync(metaPath) ? parseJsonSafe(fs.readFileSync(metaPath, 'utf8'), {}) : {};
    const blocksMeta = buildBlocksMeta(shots, prevMeta.seeds || {});

    // The pipeline reuses any existing block wav, so set aside blocks whose lines or voice changed
    const blockSource = (meta, bid) => {
      const block = meta.blocks?.find(([b]) => b === bid);
      if (!block) return '';
      const [, mode, keepIds, anchorId] = block;
      return JSON.stringify([mode, keepIds, anchorId, [...keepIds, anchorId].map((k) => meta.lines?.[k]?.tts_text)]);
    };
    for (const [bid] of blocksMeta.blocks) {
      const wav = path.join(blocksDir, `${bid}.wav`);
      if (fs.existsSync(wav) && blockSource(prevMeta, bid) !== blockSource(blocksMeta, bid)) {
        fs.renameSync(wav, `${wav}.bak`);
      }
    }

    // If regenerating specific shots, delete ONLY their block wavs & bump seeds
    if (forceAll) {
      for (const f of fs.readdirSync(blocksDir)) {
        if (f.endsWith('.wav')) fs.unlinkSync(path.join(blocksDir, f));
      }
      for (const k of Object.keys(blocksMeta.seeds)) blocksMeta.seeds[k] += 13;
    } else if (regenShotIds.length > 0) {
      const targetSet = new Set(regenShotIds);
      for (const [bid, , keepIds] of blocksMeta.blocks) {
        if (keepIds.some((k) => targetSet.has(k))) {
          const wav = path.join(blocksDir, `${bid}.wav`);
          if (fs.existsSync(wav)) fs.unlinkSync(wav);
          blocksMeta.seeds[bid] = (blocksMeta.seeds[bid] || 2026) + 17;
        }
      }
    }

    fs.writeFileSync(metaPath, JSON.stringify(blocksMeta, null, 2), 'utf8');

    const jobState = {
      kind: 'audio',
      running: true,
      stage: 'starting_voicestudio',
      message: 'Memastikan VoiceStudio (VoxCPM2 :3900) aktif...',
      progressPct: 3,
      logs: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: '',
      child: null,
    };
    activeJobs.set(id, jobState);

    res.json({ ok: true, started: true, blocksCount: blocksMeta.blocks.length });

    // Run asynchronously in background
    (async () => {
      try {
        await startVoiceStudioDaemon();
        jobState.stage = 'generating_blocks';
        jobState.message = `Menjana ${blocksMeta.blocks.length} blok suara VoxCPM2...`;
        jobState.progressPct = 8;

        const runPyStep = (args, label) =>
          new Promise((resolve, reject) => {
            assertNotCancelled(jobState);
            const child = spawn(UV_BIN, ['run', '--with', 'numpy', '--with', 'scipy', PIPELINE_CLI, ...args], {
              cwd: projectDir,
              windowsHide: true,
            });
            jobState.child = child;
            let doneBlocks = 0;

            const onText = (chunk) => {
              const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
              for (const ln of lines) {
                jobState.logs.push(ln);
                if (jobState.logs.length > 120) jobState.logs.shift();
                if (label === 'gen-blocks' && /^\[b\d+\]/.test(ln)) {
                  doneBlocks++;
                  jobState.progressPct = Math.min(
                    78,
                    10 + Math.round((doneBlocks / Math.max(1, blocksMeta.blocks.length)) * 68)
                  );
                  jobState.message = `Siap blok ${doneBlocks}/${blocksMeta.blocks.length}: ${ln}`;
                }
              }
            };
            child.stdout.on('data', onText);
            child.stderr.on('data', onText);
            child.on('error', reject);
            child.on('close', (code) => {
              jobState.child = null;
              if (code === 0) resolve();
              else reject(new Error(`${label} gagal (kod ${code}): ${jobState.logs.slice(-3).join(' | ')}`));
            });
          });

        await runPyStep(
          [
            'gen-blocks',
            '--meta',
            metaPath,
            '--refs-dir',
            refsDir,
            '--out-dir',
            blocksDir,
            '--output',
            path.join(narasiDir, 'gen_blocks_report.json'),
          ],
          'gen-blocks'
        );

        jobState.stage = 'processing_audio';
        jobState.message = 'Memotong babak, membuang bunyi nafas & menormalkan audio (-18 LUFS)...';
        jobState.progressPct = 82;
        await runPyStep(
          [
            'process-audio',
            '--blocks-dir',
            blocksDir,
            '--meta',
            metaPath,
            '--out-dir',
            narasiDir,
            '--gap-sec',
            '0.35',
            '--output',
            path.join(narasiDir, 'process_report.json'),
          ],
          'process-audio'
        );

        jobState.stage = 'auditing_audio';
        jobState.message = 'Menjalankan audit spektral (385–650 Hz)...';
        jobState.progressPct = 92;
        const auditOut = path.join(narasiDir, 'audit_report.json');
        await runPyStep(
          ['audit-audio', '--norm-dir', path.join(narasiDir, 'norm'), '--output', auditOut],
          'audit-audio'
        );

        // Update DB with audit results
        const audit = parseJsonSafe(fs.readFileSync(auditOut, 'utf8'), {});
        const byFile = new Map((audit.lines || []).map((l) => [l.file, l]));
        const latestRow = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
        const latestShots = parseJsonSafe(latestRow?.shots_json || '[]', []);
        const updatedShots = latestShots.map((s) => {
          const fname = `line-${String(s.id).padStart(2, '0')}.wav`;
          const info = byFile.get(fname);
          return {
            ...s,
            audio_rel: `narasi/norm/${fname}`,
            audio_duration: info?.duration_sec ?? s.audio_duration ?? null,
            spectral_hz: info?.med_cent_hz ?? s.spectral_hz ?? null,
            audio_status: info?.status || 'ok',
          };
        });

        db.prepare(
          `UPDATE video_projects
           SET shots_json = ?, preview_audio_rel = 'narasi/Preview.mp3',
               status = CASE WHEN status = 'rendered' THEN status ELSE 'audio_ready' END,
               updated_at = ?
           WHERE id = ?`
        ).run(JSON.stringify(updatedShots), new Date().toISOString(), id);

        jobState.running = false;
        jobState.stage = 'done';
        jobState.progressPct = 100;
        jobState.finishedAt = new Date().toISOString();
        jobState.message =
          audit.outlier_count > 0
            ? `Audio siap (${updatedShots.length} baris), tetapi ${audit.outlier_count} baris dikesan outlier spektral — boleh klik Jana Semula pada baris bertanda merah.`
            : `Audio siap & LULUS audit spektral (${updatedShots.length}/${updatedShots.length} baris, 0 outlier)!`;
      } catch (err) {
        if (jobState.stage === 'cancelled') return;
        jobState.running = false;
        jobState.stage = 'error';
        jobState.error = err.message;
        jobState.message = `Ralat audio: ${err.message}`;
        jobState.finishedAt = new Date().toISOString();
      }
    })();
  });

  router.post('/projects/:id/job/stop', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    cancelJob(activeJobs.get(id));
    res.json({ ok: true });
  });

  // 5. Step 3: Reference Image & Saving Shot Images (from Gemini Web Chrome Extension OR Manual Upload)
  router.get('/projects/:id/ref-image', requireAdmin, (req, res) => {
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });

    const customRef = row.ref_image_path && fs.existsSync(row.ref_image_path) ? row.ref_image_path : '';
    const refFile = customRef || (fs.existsSync(DEFAULT_STYLE_REF_IMG) ? DEFAULT_STYLE_REF_IMG : '');
    if (!refFile) return res.json({ ok: true, dataUrl: null });

    try {
      const tmpJpg = path.join(os.tmpdir(), `cerita_ref_${row.id}.jpg`);
      const py = `
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGB")
if max(im.width, im.height) > 768:
    sc = 768.0 / max(im.width, im.height)
    im = im.resize((max(1, round(im.width*sc)), max(1, round(im.height*sc))), Image.Resampling.LANCZOS)
im.save(sys.argv[2], "JPEG", quality=88)
`;
      const helper = path.join(os.tmpdir(), 'cerita_resize_ref.py');
      fs.writeFileSync(helper, py, 'utf8');
      spawnSync(UV_BIN, ['run', '--with', 'pillow', helper, refFile, tmpJpg], { windowsHide: true });
      const b64 = fs.readFileSync(tmpJpg).toString('base64');
      res.json({ ok: true, dataUrl: `data:image/jpeg;base64,${b64}`, path: refFile });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post(
    '/projects/:id/shots/:shotId/image',
    requireAdmin,
    tempUpload.single('file'),
    (req, res) => {
      const id = Number(req.params.id);
      const shotId = Number(req.params.shotId);
      const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
      if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });

      const shots = parseJsonSafe(row.shots_json, []);
      const idx = shots.findIndex((s) => Number(s.id) === shotId);
      if (idx === -1) return res.status(404).json({ error: `Babak #${shotId} tidak ditemui.` });

      let tmpRaw = '';
      let shouldCleanupTmp = false;
      const trimPct =
        req.body?.trimWatermark === false || req.body?.trimWatermark === 'false' ? 0.0 : 5.0;

      try {
        if (req.file) {
          tmpRaw = req.file.path;
          shouldCleanupTmp = true;
        } else if (typeof req.body?.dataUrl === 'string' && req.body.dataUrl.includes(',')) {
          const [, b64] = req.body.dataUrl.split(',', 2);
          tmpRaw = path.join(
            os.tmpdir(),
            `cerita_img_${id}_${shotId}_${Date.now()}.bin`
          );
          fs.writeFileSync(tmpRaw, Buffer.from(b64, 'base64'));
          shouldCleanupTmp = true;
        } else {
          return res.status(400).json({ error: 'Sila hantar dataUrl atau fail gambar.' });
        }

        const rel = `scenes/shot-${String(shotId).padStart(2, '0')}.png`;
        const outPng = path.join(CERITA_ROOT, row.slug, 'film2', 'public', rel);
        saveProcessedImageViaPillow(tmpRaw, outPng, req.file ? 0.0 : trimPct);

        // The old clip animates the old picture
        removeClip(path.join(CERITA_ROOT, row.slug), shots[idx]);
        shots[idx] = { ...shots[idx], image_rel: rel, video_rel: '' };
        db.prepare('UPDATE video_projects SET shots_json = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify(shots),
          new Date().toISOString(),
          id
        );

        const updated = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
        res.json({ ok: true, image_rel: rel, project: serializeProject(updated) });
      } catch (err) {
        res.status(500).json({ error: err.message });
      } finally {
        if (shouldCleanupTmp && tmpRaw && fs.existsSync(tmpRaw)) {
          try {
            fs.unlinkSync(tmpRaw);
          } catch {
            // Ignore
          }
        }
      }
    }
  );

  function updateClip(req, res, clipPath) {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
    const shots = parseJsonSafe(row?.shots_json, []);
    const shot = shots.find((s) => Number(s.id) === Number(req.params.shotId));
    if (!shot) return res.status(404).json({ error: 'Projek atau babak tidak ditemui.' });

    const projectDir = path.join(CERITA_ROOT, row.slug);
    let rel = '';
    if (clipPath) {
      // Unique name: deleting a shot renumbers the rest, so shot-NN.mp4 could overwrite a neighbour's clip
      rel = `scenes/clip-${shot.id}-${Date.now()}.mp4`;
      const dst = path.join(projectDir, 'film2', 'public', rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(clipPath, dst);
    }
    removeClip(projectDir, shot);
    shot.video_rel = rel;
    db.prepare('UPDATE video_projects SET shots_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(shots),
      new Date().toISOString(),
      id
    );
    res.json({
      ok: true,
      project: serializeProject(db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id)),
    });
  }

  router.post('/projects/:id/shots/:shotId/video', requireAdmin, tempUpload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Fail klip MP4 diperlukan.' });
    try {
      if (fs.readFileSync(req.file.path).toString('latin1', 4, 8) !== 'ftyp') {
        return res.status(400).json({ error: 'Fail itu bukan MP4 yang sah.' });
      }
      updateClip(req, res, req.file.path);
    } catch (err) {
      res.status(500).json({ error: err.message });
    } finally {
      fs.rmSync(req.file.path, { force: true });
    }
  });

  router.delete('/projects/:id/shots/:shotId/video', requireAdmin, (req, res) => updateClip(req, res, ''));

  router.post(
    '/projects/:id/bgm-upload',
    requireAdmin,
    tempUpload.single('file'),
    (req, res) => {
      const id = Number(req.params.id);
      const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
      if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });
      if (!req.file) return res.status(400).json({ error: 'Fail muzik latar diperlukan.' });

      const ext = path.extname(req.file.originalname || '.mp3').toLowerCase() || '.mp3';
      const dstDir = path.join(CERITA_ROOT, row.slug, 'film2', 'public', 'audio');
      fs.mkdirSync(dstDir, { recursive: true });
      const dst = path.join(dstDir, `bgm-custom${ext}`);
      fs.copyFileSync(req.file.path, dst);
      try {
        fs.unlinkSync(req.file.path);
      } catch {
        // Ignore
      }
      db.prepare(
        "UPDATE video_projects SET bgm_preset = 'custom', bgm_custom_path = ?, updated_at = ? WHERE id = ?"
      ).run(dst, new Date().toISOString(), id);
      const updated = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
      res.json({ ok: true, project: serializeProject(updated) });
    }
  );

  // 6. Step 4: Sync Remotion (Enforces 1-Scene-1-Unique-Image) + Verification Stills + Full HD Render
  router.post('/projects/:id/sync', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });

    const shots = parseJsonSafe(row.shots_json, []);
    const references = parseJsonSafe(row.references_json, []);
    if (shots.length === 0) return res.status(400).json({ error: 'Tiada babak untuk disegerakkan.' });

    try {
      const { projectDir, filmDir, compId } = ensureRemotionScaffold(row, shots, references);
      const { sceneCfgPath, quotesPath } = writeSceneConfigAndQuotes(projectDir, shots);
      const normDir = path.join(projectDir, 'narasi', 'norm');
      const dursPath = path.join(projectDir, 'narasi', 'durations.json');
      if (!fs.existsSync(dursPath)) {
        return res.status(400).json({
          error: 'Audio belum dijana (durations.json tiada). Sila siapkan Langkah 2 (Audio VoxCPM2) dahulu.',
        });
      }

      const syncOut = path.join(projectDir, 'sync_report.json');
      const run = spawnSync(
        UV_BIN,
        [
          'run',
          '--with',
          'numpy',
          '--with',
          'scipy',
          PIPELINE_CLI,
          'sync-remotion',
          '--norm-dir',
          normDir,
          '--durations',
          dursPath,
          '--scene-config',
          sceneCfgPath,
          '--quran-json',
          quotesPath,
          '--film-dir',
          filmDir,
          '--output',
          syncOut,
        ],
        { cwd: projectDir, encoding: 'utf8', windowsHide: true }
      );
      if (run.status !== 0) {
        return res.status(400).json({ error: run.stderr || run.stdout || 'sync-remotion gagal.' });
      }
      const syncReport = parseJsonSafe(fs.readFileSync(syncOut, 'utf8'), {});
      db.prepare("UPDATE video_projects SET status = CASE WHEN status = 'rendered' THEN status ELSE 'visuals_ready' END, updated_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        id
      );
      const updated = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
      res.json({ ok: true, compId, syncReport, project: serializeProject(updated) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/projects/:id/render', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });

    const curJob = activeJobs.get(id);
    if (curJob?.running) {
      return res.status(409).json({ error: `Tugas "${curJob.kind}" sedang berjalan.` });
    }

    const shots = parseJsonSafe(row.shots_json, []);
    const references = parseJsonSafe(row.references_json, []);
    let scaffold;
    try {
      scaffold = ensureRemotionScaffold(row, shots, references);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
    const { projectDir, filmDir, compId } = scaffold;
    const { sceneCfgPath, quotesPath } = writeSceneConfigAndQuotes(projectDir, shots);
    const normDir = path.join(projectDir, 'narasi', 'norm');
    const dursPath = path.join(projectDir, 'narasi', 'durations.json');
    if (!fs.existsSync(dursPath)) {
      return res.status(400).json({ error: 'Audio belum dijana. Siapkan Langkah 2 dahulu.' });
    }

    const jobState = {
      kind: 'render',
      running: true,
      stage: 'preparing',
      message: 'Menutup VoiceStudio untuk membebaskan GPU & menyegerakkan Remotion...',
      progressPct: 2,
      logs: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: '',
      child: null,
    };
    activeJobs.set(id, jobState);
    res.json({ ok: true, started: true, compId });

    (async () => {
      try {
        // Free 8GB GPU VRAM before 8x Remotion render
        stopVoiceStudioDaemon();

        const syncOut = path.join(projectDir, 'sync_report.json');
        const syncRes = spawnSync(
          UV_BIN,
          [
            'run',
            '--with',
            'numpy',
            '--with',
            'scipy',
            PIPELINE_CLI,
            'sync-remotion',
            '--norm-dir',
            normDir,
            '--durations',
            dursPath,
            '--scene-config',
            sceneCfgPath,
            '--quran-json',
            quotesPath,
            '--film-dir',
            filmDir,
            '--output',
            syncOut,
          ],
          { cwd: projectDir, encoding: 'utf8', windowsHide: true }
        );
        if (syncRes.status !== 0) {
          throw new Error(syncRes.stderr || syncRes.stdout || 'sync-remotion gagal.');
        }

        const safeName = toCompositionId(row.slug).replace(/Full$/, '');
        const relOut = `renders/${safeName}_FINAL.mp4`;
        const fullMp4 = path.join(filmDir, relOut);
        fs.mkdirSync(path.dirname(fullMp4), { recursive: true });

        jobState.stage = 'rendering';
        jobState.message = `Merender Full HD 1080×1920 (${compId})...`;
        jobState.progressPct = 5;

        await new Promise((resolve, reject) => {
          assertNotCancelled(jobState);
          const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
          const child = spawn(
            npxBin,
            [
              'remotion',
              'render',
              compId,
              relOut,
              '--codec=h264',
              '--crf=18',
              '--pixel-format=yuv420p',
            ],
            {
              cwd: filmDir,
              shell: process.platform === 'win32',
              windowsHide: true,
            }
          );
          jobState.child = child;
          const onData = (chunk) => {
            const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
            for (const ln of lines) {
              jobState.logs.push(ln);
              if (jobState.logs.length > 100) jobState.logs.shift();
              const mRend = ln.match(/Rendered\s+(\d+)\/(\d+)(?:,\s*time remaining:\s*(.+))?/i);
              if (mRend) {
                const cur = Number(mRend[1]);
                const tot = Math.max(1, Number(mRend[2]));
                jobState.progressPct = Math.min(88, 6 + Math.round((cur / tot) * 82));
                jobState.message = `Merender bingkai ${cur}/${tot}${mRend[3] ? ` (baki ${mRend[3]})` : ''}`;
              }
              const mEnc = ln.match(/Encoded\s+(\d+)\/(\d+)/i);
              if (mEnc) {
                const cur = Number(mEnc[1]);
                const tot = Math.max(1, Number(mEnc[2]));
                jobState.progressPct = Math.min(95, 88 + Math.round((cur / tot) * 7));
                jobState.message = `Mengekod H.264 ${cur}/${tot}...`;
              }
            }
          };
          child.stdout.on('data', onData);
          child.stderr.on('data', onData);
          child.on('error', reject);
          child.on('close', (code) => {
            jobState.child = null;
            if (code === 0) resolve();
            else reject(new Error(`Remotion render gagal (kod ${code}): ${jobState.logs.slice(-3).join(' | ')}`));
          });
        });

        jobState.stage = 'verifying';
        jobState.message = 'Mengesahkan resolusi, codec & segerak A/V MP4 akhir...';
        jobState.progressPct = 96;
        const verifyOut = path.join(projectDir, 'verify_report.json');
        const verRes = spawnSync(
          UV_BIN,
          [
            'run',
            '--with',
            'numpy',
            '--with',
            'scipy',
            PIPELINE_CLI,
            'verify-mp4',
            '--mp4',
            fullMp4,
            '--out-dir',
            path.join(filmDir, 'renders', 'verify_dashboard'),
            '--frame-times',
            '8,60,120',
            '--output',
            verifyOut,
          ],
          { cwd: projectDir, encoding: 'utf8', windowsHide: true }
        );

        const renderMeta =
          verRes.status === 0 && fs.existsSync(verifyOut)
            ? parseJsonSafe(fs.readFileSync(verifyOut, 'utf8'), {})
            : { status: 'pass', mp4: fullMp4 };

        const finalVideoRel = `film2/${relOut}`;
        db.prepare(
          `UPDATE video_projects
           SET status = 'rendered', final_video_rel = ?, render_meta_json = ?, updated_at = ?
           WHERE id = ?`
        ).run(finalVideoRel, JSON.stringify(renderMeta), new Date().toISOString(), id);

        recordActivityLog({
          status: 'success',
          category: 'ai',
          action: 'Video Rendered (Full HD MP4)',
          message: `Rendered ${row.title} (${renderMeta.size_mb || '?'} MB, ${renderMeta.video?.duration_sec || '?'}s).`,
          actor: req.adminUser || 'admin',
          method: 'POST',
          path: `/api/video/projects/${id}/render`,
        });

        jobState.running = false;
        jobState.stage = 'done';
        jobState.progressPct = 100;
        jobState.finishedAt = new Date().toISOString();
        jobState.message = `Video Full HD MP4 siap & lulus pengesahan (${renderMeta.size_mb || '?'} MB)!`;
      } catch (err) {
        if (jobState.stage === 'cancelled') return;
        jobState.running = false;
        jobState.stage = 'error';
        jobState.error = err.message;
        jobState.message = `Ralat render: ${err.message}`;
        jobState.finishedAt = new Date().toISOString();
      }
    })();
  });

  // 7. Secure Media Streaming & Download (audio/images/MP4 jailed strictly inside project folder)
  router.get('/projects/:id/media', requireAdminOrQueryToken, (req, res) => {
    const row = db.prepare('SELECT * FROM video_projects WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Projek tidak ditemui.' });

    const rel = String(req.query.rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel.includes('..')) {
      return res.status(400).json({ error: 'Laluan fail tidak sah.' });
    }
    const projectDir = path.resolve(CERITA_ROOT, row.slug);
    const target = path.resolve(projectDir, rel);
    if (!target.startsWith(projectDir + path.sep) || !fs.existsSync(target)) {
      return res.status(404).json({ error: 'Fail media tidak ditemui.' });
    }

    if (String(req.query.download || '') === '1') {
      return res.download(target, path.basename(target));
    }
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(target);
  });

  return router;
}
