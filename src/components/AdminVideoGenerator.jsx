import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Mic,
  Music,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
  Wand2,
  X,
} from 'lucide-react';
import { getStoredToken } from '../api';
import { ConfirmDialog } from './ActionModals';

const CAMERA_OPTIONS = ['push-in', 'pull-out', 'pan-left', 'pan-right', 'pan-up'];

const CREDITS_PER_CLIP = 10;
const CLIP_RULES =
  'Handmade paper-craft diorama with a stop-motion feel. Keep every figure exactly as in the first frame, seen from the same angle; nobody turns toward the camera and no face is ever shown. No new people, no text, no scene cut.';

async function apiFetch(url, opts = {}) {
  const token = getStoredToken();
  const isFormData = opts.body instanceof FormData;
  const res = await fetch(url, {
    ...opts,
    headers: {
      ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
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

function mediaUrl(projectId, rel, download = false, cacheBust = '') {
  if (!projectId || !rel) return '';
  const token = getStoredToken() || '';
  const params = new URLSearchParams({ rel, token });
  if (download) params.set('download', '1');
  if (cacheBust) params.set('v', String(cacheBust));
  return `/api/video/projects/${projectId}/media?${params.toString()}`;
}

export function AdminVideoGenerator({ onStatusBanner, onApiError }) {
  const [envInfo, setEnvInfo] = useState(null);
  const [projects, setProjects] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [project, setProject] = useState(null);
  const [loading, setLoading] = useState(true);
  const [step, setStep] = useState(1); // 1=Script, 2=Audio, 3=Visuals, 4=Render, 5=Final

  // Chrome extension bridge state
  const [extReady, setExtReady] = useState(false);
  const [extVersion, setExtVersion] = useState('');
  const [extHasFlow, setExtHasFlow] = useState(false);

  // Editable project fields
  const [title, setTitle] = useState('');
  const [subtitle, setSubtitle] = useState('');
  const [kicker, setKicker] = useState('KISAH SAHABAT NABI');
  const [rawStory, setRawStory] = useState('');
  const [bgmPreset, setBgmPreset] = useState('calm-relaxing');
  const [bgmVolume, setBgmVolume] = useState(0.16);
  const [geminiUrl, setGeminiUrl] = useState('https://gemini.google.com/app');
  const [targetShots, setTargetShots] = useState(22);
  const [shots, setShots] = useState([]);
  const [references, setReferences] = useState([]);
  const [dirty, setDirty] = useState(false);

  // Action busy flags
  const [saving, setSaving] = useState(false);
  const [togglingVS, setTogglingVS] = useState(false);
  const [genScriptBusy, setGenScriptBusy] = useState(false);
  const [genScriptMsg, setGenScriptMsg] = useState('');
  const [genImgBusy, setGenImgBusy] = useState(false);
  const [genImgMsg, setGenImgMsg] = useState('');
  const [clipMsg, setClipMsg] = useState(''); // non-empty while Flow clips are being made
  const [clipTargets, setClipTargets] = useState(null); // shot ids waiting for the credit confirmation
  const stopClipsRef = useRef(false);
  const flowProjectUrls = useRef({}); // one Flow project per episode, per visit
  const openProjectId = useRef(null);
  const [syncingRemotion, setSyncingRemotion] = useState(false);
  const [syncSummary, setSyncSummary] = useState(null);
  const [imgBust, setImgBust] = useState(Date.now());
  const [expandedShotId, setExpandedShotId] = useState(null);
  const [lightboxUrl, setLightboxUrl] = useState('');
  const [showNewModal, setShowNewModal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newStory, setNewStory] = useState('');
  const [stories, setStories] = useState([]);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [showLogs, setShowLogs] = useState(false);
  const [uploadingBgm, setUploadingBgm] = useState(false);

  const pollTimerRef = useRef(null);
  openProjectId.current = project?.id ?? null;

  // Ping BuatApaHarini Chrome Extension bridge
  useEffect(() => {
    const reqId = `video_ping_${Date.now()}`;
    const onMsg = (ev) => {
      if (ev.source !== window || !ev.data || ev.data.type !== 'BAH_EXTENSION_PONG') return;
      setExtReady(true);
      setExtVersion(ev.data.version || '');
      setExtHasFlow(Boolean(ev.data.capabilities?.includes('flow-video')));
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ type: 'BAH_EXTENSION_PING', requestId: reqId }, '*');
    const t = setTimeout(() => {
      window.postMessage({ type: 'BAH_EXTENSION_PING', requestId: `${reqId}_2` }, '*');
    }, 900);
    return () => {
      clearTimeout(t);
      window.removeEventListener('message', onMsg);
    };
  }, []);

  const hydrateEditor = useCallback((proj) => {
    if (!proj) return;
    setProject(proj);
    setTitle(proj.title || '');
    setSubtitle(proj.subtitle || '');
    setKicker(proj.kicker || 'KISAH SAHABAT NABI');
    setRawStory(proj.raw_story || '');
    setBgmPreset(proj.bgm_preset || 'calm-relaxing');
    setBgmVolume(Number(proj.bgm_volume ?? 0.16));
    setGeminiUrl(proj.gemini_url || 'https://gemini.google.com/app');
    setShots(Array.isArray(proj.shots) ? proj.shots : []);
    setReferences(Array.isArray(proj.references) ? proj.references : []);
    setDirty(false);
  }, []);

  const loadEnvAndProjects = useCallback(
    async (preferId = null) => {
      try {
        const [envRes, listRes] = await Promise.all([
          apiFetch('/api/video/env'),
          apiFetch('/api/video/projects'),
        ]);
        setEnvInfo(envRes);
        const list = Array.isArray(listRes.projects) ? listRes.projects : [];
        setProjects(list);
        const target =
          (preferId && list.find((p) => p.id === preferId)) ||
          (selectedId && list.find((p) => p.id === selectedId)) ||
          list[0] ||
          null;
        if (target) {
          setSelectedId(target.id);
          hydrateEditor(target);
        } else {
          setSelectedId(null);
          setProject(null);
        }
      } catch (err) {
        onApiError?.(err);
      } finally {
        setLoading(false);
      }
    },
    [selectedId, hydrateEditor, onApiError]
  );

  useEffect(() => {
    loadEnvAndProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll project while background audio or render job is running
  useEffect(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (!project?.id || !project?.job?.running) return;

    pollTimerRef.current = setInterval(async () => {
      try {
        const res = await apiFetch(`/api/video/projects/${project.id}`);
        if (res?.project) {
          setProject(res.project);
          if (!dirty) {
            setShots(res.project.shots || []);
          }
          if (!res.project.job?.running) {
            setImgBust(Date.now());
            const envRes = await apiFetch('/api/video/env').catch(() => null);
            if (envRes) setEnvInfo(envRes);
            if (res.project.job?.stage === 'done') {
              onStatusBanner?.({ type: 'success', text: res.project.job.message });
              if (res.project.job.kind === 'render' && res.project.stats?.hasFinalVideo) {
                setStep(5);
              }
            } else if (res.project.job?.error) {
              onStatusBanner?.({ type: 'error', text: res.project.job.error });
            }
          }
        }
      } catch {
        // Ignore transient poll error
      }
    }, 2500);

    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [project?.id, project?.job?.running, dirty, onStatusBanner]);

  async function selectProject(id) {
    try {
      const res = await apiFetch(`/api/video/projects/${id}`);
      if (res?.project) {
        setSelectedId(id);
        hydrateEditor(res.project);
        setSyncSummary(null);
      }
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function openNewModal() {
    setShowNewModal(true);
    try {
      setStories((await apiFetch('/api/video/stories')).stories);
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function handleCreateProject(e) {
    e.preventDefault();
    if (!newTitle.trim()) return;
    try {
      const res = await apiFetch('/api/video/projects', {
        method: 'POST',
        body: JSON.stringify({
          title: newTitle.trim(),
          raw_story: newStory.trim(),
          bgm_preset: 'calm-relaxing',
        }),
      });
      setShowNewModal(false);
      setNewTitle('');
      setNewStory('');
      await loadEnvAndProjects(res.project.id);
      setStep(1);
      onStatusBanner?.({ type: 'success', text: `Projek "${res.project.title}" dicipta.` });
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function handleImportExisting(slug) {
    try {
      const res = await apiFetch('/api/video/projects/import-existing', {
        method: 'POST',
        body: JSON.stringify({ slug }),
      });
      await loadEnvAndProjects(res.project.id);
      onStatusBanner?.({
        type: 'success',
        text: `Episod "${res.project.title}" berjaya diimport ke papan pemuka.`,
      });
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function handleDeleteProject() {
    if (!deleteTarget) return;
    try {
      await apiFetch(`/api/video/projects/${deleteTarget.id}`, { method: 'DELETE' });
      setDeleteTarget(null);
      await loadEnvAndProjects();
      onStatusBanner?.({ type: 'success', text: 'Projek video telah dipadam daripada senarai.' });
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function handleSaveProject(silent = false) {
    if (!project?.id) return null;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/video/projects/${project.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          title,
          subtitle,
          kicker,
          raw_story: rawStory,
          bgm_preset: bgmPreset,
          bgm_volume: Number(bgmVolume),
          gemini_url: geminiUrl,
          shots,
          references,
        }),
      });
      hydrateEditor(res.project);
      setProjects((prev) => prev.map((p) => (p.id === res.project.id ? res.project : p)));
      if (!silent) {
        onStatusBanner?.({ type: 'success', text: 'Perubahan storyboard & tetapan disimpan.' });
      }
      return res.project;
    } catch (err) {
      onApiError?.(err);
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleVoiceStudio() {
    setTogglingVS(true);
    try {
      const online = Boolean(envInfo?.voiceStudioOnline);
      const res = await apiFetch(`/api/video/voicestudio/${online ? 'stop' : 'start'}`, {
        method: 'POST',
      });
      setEnvInfo((prev) => ({ ...(prev || {}), voiceStudioOnline: Boolean(res.voiceStudioOnline) }));
      onStatusBanner?.({
        type: 'success',
        text: res.voiceStudioOnline
          ? 'VoiceStudio (VoxCPM2 :3900) berjaya dimulakan.'
          : 'VoiceStudio telah dihentikan (VRAM GPU dibebaskan).',
      });
    } catch (err) {
      onApiError?.(err);
    } finally {
      setTogglingVS(false);
    }
  }

  // Extension helper: run 2-agent Gemini Web story/storyboard generation
  function runGeminiStoryExtension(payload) {
    return new Promise((resolve, reject) => {
      const requestId = `vid_story_${Date.now()}`;
      const onMsg = (ev) => {
        if (ev.source !== window || !ev.data || ev.data.requestId !== requestId) return;
        if (ev.data.type === 'BAH_GEMINI_STORY_PROGRESS') {
          setGenScriptMsg(ev.data.message || 'Menjana skrip & storyboard di Gemini Web...');
        } else if (ev.data.type === 'BAH_GEMINI_STORY_RESULT') {
          window.removeEventListener('message', onMsg);
          if (ev.data.ok) resolve(ev.data);
          else reject(new Error(ev.data.error || 'Gemini Web gagal menjana storyboard.'));
        }
      };
      window.addEventListener('message', onMsg);
      window.postMessage({ type: 'BAH_GEMINI_STORY_START', requestId, payload }, '*');
    });
  }

  // Extension helper: run Gemini Web image batch
  function runGeminiImagesExtension(payload) {
    return new Promise((resolve, reject) => {
      const requestId = `vid_imgs_${Date.now()}`;
      const onMsg = (ev) => {
        if (ev.source !== window || !ev.data || ev.data.requestId !== requestId) return;
        if (ev.data.type === 'BAH_GEMINI_IMAGES_PROGRESS') {
          setGenImgMsg(ev.data.message || 'Menjana visual paper-craft di Gemini Web...');
        } else if (ev.data.type === 'BAH_GEMINI_IMAGES_RESULT') {
          window.removeEventListener('message', onMsg);
          resolve(ev.data);
        }
      };
      window.addEventListener('message', onMsg);
      window.postMessage({ type: 'BAH_GEMINI_IMAGES_START', requestId, payload }, '*');
    });
  }

  async function handleGenerateStoryboard(engine = 'gemini-extension') {
    if (clipsBusy()) return;
    if (!project?.id) return;
    if (!rawStory.trim()) {
      onStatusBanner?.({ type: 'error', text: 'Sila tampal teks cerita atau topik kisah dahulu.' });
      return;
    }
    if (engine === 'gemini-extension' && !extReady) {
      onStatusBanner?.({
        type: 'error',
        text: 'Chrome Extension BuatApaHarini tidak dikesan. Pastikan extension aktif atau guna OpenRouter Fallback.',
      });
      return;
    }

    setGenScriptBusy(true);
    setGenScriptMsg(
      engine === 'openrouter'
        ? 'Menjana & menyemak fakta storyboard melalui OpenRouter...'
        : 'Menyediakan prompt 2-Agen untuk Gemini Web...'
    );
    try {
      const prep = await apiFetch(`/api/video/projects/${project.id}/storyboard/prepare-prompts`, {
        method: 'POST',
        body: JSON.stringify({
          title,
          subtitle,
          raw_story: rawStory,
          targetShots,
          engine,
        }),
      });

      if (engine === 'openrouter') {
        hydrateEditor(prep.project);
        onStatusBanner?.({
          type: 'success',
          text: `Storyboard siap (${prep.project.shots.length} babak unik) via ${prep.model}!`,
        });
        return;
      }

      setGenScriptMsg('Membuka Gemini Web (Agen 1 Semak Fakta → Agen 2 Skrip & Prompt Unik)...');
      const extOut = await runGeminiStoryExtension({
        geminiUrl: prep.geminiUrl || geminiUrl,
        agent1Prompt: prep.agent1Prompt,
        agent2Prompt: prep.agent2Prompt,
      });

      setGenScriptMsg('Mengurai JSON storyboard & menyimpan ke pangkalan data...');
      const parsed = await apiFetch(`/api/video/projects/${project.id}/storyboard/parse`, {
        method: 'POST',
        body: JSON.stringify({ rawOutput: extOut.rawOutput }),
      });
      hydrateEditor(parsed.project);
      onStatusBanner?.({
        type: 'success',
        text: `Storyboard berjaya dijana (${parsed.project.shots.length} babak unik) — semak setiap babak di bawah sebelum Gate 2!`,
      });
    } catch (err) {
      onApiError?.(err);
    } finally {
      setGenScriptBusy(false);
      setGenScriptMsg('');
    }
  }

  async function handleGenerateAudio(shotIds = [], forceAll = false) {
    if (!project?.id) return;
    if (dirty) {
      const saved = await handleSaveProject(true);
      if (!saved) return;
    }
    try {
      await apiFetch(`/api/video/projects/${project.id}/audio/generate`, {
        method: 'POST',
        body: JSON.stringify({ shotIds, forceAll }),
      });
      const res = await apiFetch(`/api/video/projects/${project.id}`);
      if (res?.project) setProject(res.project);
      onStatusBanner?.({
        type: 'success',
        text:
          shotIds.length > 0
            ? `Menjana semula audio bagi babak #${shotIds.join(', #')}...`
            : 'Penjanaan audio VoxCPM2 dimulakan — pantau kemajuan langsung di bawah.',
      });
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function handleStopJob() {
    if (!project?.id) return;
    try {
      await apiFetch(`/api/video/projects/${project.id}/job/stop`, { method: 'POST' });
      const res = await apiFetch(`/api/video/projects/${project.id}`);
      if (res?.project) setProject(res.project);
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function handleGenerateVisuals(targetShotIds = null) {
    if (clipsBusy()) return;
    if (!project?.id) return;
    if (!extReady) {
      onStatusBanner?.({
        type: 'error',
        text: 'Chrome Extension BuatApaHarini tidak dikesan pada tab ini.',
      });
      return;
    }
    if (dirty) {
      const saved = await handleSaveProject(true);
      if (!saved) return;
    }

    const targets = targetShotIds
      ? shots.filter((s) => targetShotIds.includes(s.id))
      : shots.filter((s) => !s.hasImage);

    if (targets.length === 0) {
      onStatusBanner?.({
        type: 'success',
        text: 'Semua babak sudah mempunyai gambar! Klik "Jana Semula" pada mana-mana kad untuk tukar gambar tertentu.',
      });
      return;
    }

    setGenImgBusy(true);
    setGenImgMsg('Memuat gambar rujukan gaya paper-craft...');
    try {
      const refRes = await apiFetch(`/api/video/projects/${project.id}/ref-image`);
      const refDataUrl = refRes?.dataUrl || null;

      // Chunk cleanly in batches of 6 images per Gemini Web chat tab
      const CHUNK_SIZE = 6;
      let savedCount = 0;
      for (let start = 0; start < targets.length; start += CHUNK_SIZE) {
        const chunk = targets.slice(start, start + CHUNK_SIZE);
        const batchNum = Math.floor(start / CHUNK_SIZE) + 1;
        const totalBatches = Math.ceil(targets.length / CHUNK_SIZE);
        setGenImgMsg(
          `Kumpulan ${batchNum}/${totalBatches}: Menjana ${chunk.length} visual di Gemini Web...`
        );

        const items = chunk.map((s, idx) => ({
          index: idx,
          shotId: s.id,
          prompt: s.image_prompt,
        }));

        const extOut = await runGeminiImagesExtension({
          geminiUrl: geminiUrl || 'https://gemini.google.com/app',
          referenceDataUrl: refDataUrl,
          items: items.map(({ index, prompt }) => ({ index, prompt })),
        });

        if (!extOut?.ok || !Array.isArray(extOut.images)) {
          throw new Error(extOut?.error || `Kumpulan ${batchNum} gagal di Gemini Web.`);
        }

        for (const imgItem of extOut.images) {
          const matched = items.find((it) => it.index === imgItem.index);
          if (!matched || !imgItem.ok || !imgItem.dataUrl) continue;
          setGenImgMsg(`Menyimpan & memotong kemas Babak #${matched.shotId} (1080×1920)...`);
          const upRes = await apiFetch(
            `/api/video/projects/${project.id}/shots/${matched.shotId}/image`,
            {
              method: 'POST',
              body: JSON.stringify({ dataUrl: imgItem.dataUrl, trimWatermark: true }),
            }
          );
          if (upRes?.project) {
            hydrateEditor(upRes.project);
            setImgBust(Date.now());
            savedCount++;
          }
        }
      }

      onStatusBanner?.({
        type: 'success',
        text: `Berjaya menjana & menyimpan ${savedCount}/${targets.length} visual 1080×1920 unik!`,
      });
    } catch (err) {
      onApiError?.(err);
    } finally {
      setGenImgBusy(false);
      setGenImgMsg('');
    }
  }

  // Leaving this screen ends the run after the current clip, since its Stop button is gone
  useEffect(() => () => { stopClipsRef.current = true; }, []);

  function clipsBusy() {
    if (clipMsg) {
      onStatusBanner?.({ type: 'error', text: 'Klip Flow sedang dijana. Tekan Berhenti dan tunggu klip semasa siap dahulu.' });
    }
    return Boolean(clipMsg);
  }

  function runFlowClipExtension(payload) {
    return new Promise((resolve, reject) => {
      const requestId = `vid_clip_${Date.now()}`;
      const onMsg = (ev) => {
        if (ev.source !== window || ev.data?.requestId !== requestId) return;
        if (ev.data.type === 'BAH_FLOW_CLIP_PROGRESS') {
          setClipMsg(`Babak #${payload.shotId}: ${ev.data.message}`);
        } else if (ev.data.type === 'BAH_FLOW_CLIP_RESULT') {
          window.removeEventListener('message', onMsg);
          if (ev.data.ok) resolve(ev.data);
          else reject(new Error(ev.data.error || 'Google Flow gagal menjana klip.'));
        }
      };
      window.addEventListener('message', onMsg);
      window.postMessage({ type: 'BAH_FLOW_CLIP_START', requestId, payload }, '*');
    });
  }

  // Only touches the clip, so prompt edits typed while clips are being made survive
  async function saveClip(projectId, shotId, blob) {
    const opts = { method: 'DELETE' };
    if (blob) {
      opts.method = 'POST';
      opts.body = new FormData();
      opts.body.append('file', blob, 'klip.mp4');
    }
    const res = await apiFetch(`/api/video/projects/${projectId}/shots/${shotId}/video`, opts);
    if (openProjectId.current !== projectId) return;
    const { video_rel, hasVideo } = res.project.shots.find((s) => s.id === shotId);
    setProject(res.project);
    setShots((prev) => prev.map((s) => (s.id === shotId ? { ...s, video_rel, hasVideo } : s)));
  }

  async function handleClipChange(shotId, blob) {
    try {
      // Unsaved deletes renumber the shots, so the server must have the same numbering first
      if (dirty && !(await handleSaveProject(true))) return;
      await saveClip(project.id, shotId, blob);
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function handleGenerateClips() {
    const targets = shots.filter((s) => clipTargets.includes(s.id));
    const projectId = project.id;
    setClipTargets(null);
    if (dirty && !(await handleSaveProject(true))) return;

    stopClipsRef.current = false;
    setClipMsg('Menyediakan klip pertama...');
    let done = 0;
    try {
      for (const s of targets) {
        if (stopClipsRef.current) break;
        const img = await fetch(mediaUrl(projectId, `film2/public/${s.image_rel}`));
        if (!img.ok) throw new Error(`Gambar Babak #${s.id} tidak dapat dibaca.`);
        const imgBlob = await img.blob();
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(imgBlob);
        });
        const out = await runFlowClipExtension({
          shotId: s.id,
          projectUrl: flowProjectUrls.current[projectId] || '',
          dataUrl,
          name: `babak-${s.id}-${Date.now()}.png`,
          prompt: `${s.video_prompt} ${CLIP_RULES}`,
          isLast: s === targets[targets.length - 1],
        });
        flowProjectUrls.current[projectId] = out.projectUrl;
        await saveClip(projectId, s.id, await (await fetch(out.dataUrl)).blob());
        done++;
      }
      onStatusBanner?.({
        type: 'success',
        text: `${done}/${targets.length} klip Google Flow disimpan. Tonton setiap satu sebelum render.`,
      });
    } catch (err) {
      // Stop at the first failure: carrying on could burn credits on the same fault
      onApiError?.(new Error(`Klip dihentikan selepas ${done}/${targets.length} siap. ${err.message}`));
    } finally {
      setClipMsg('');
    }
  }

  async function handleManualShotUpload(shotId, file) {
    if (clipsBusy()) return;
    if (!project?.id || !file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await apiFetch(`/api/video/projects/${project.id}/shots/${shotId}/image`, {
        method: 'POST',
        body: fd,
      });
      if (res?.project) {
        hydrateEditor(res.project);
        setImgBust(Date.now());
        onStatusBanner?.({ type: 'success', text: `Gambar Babak #${shotId} berjaya dimuat naik.` });
      }
    } catch (err) {
      onApiError?.(err);
    }
  }

  async function handleCustomBgmUpload(file) {
    if (!project?.id || !file) return;
    setUploadingBgm(true);
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await apiFetch(`/api/video/projects/${project.id}/bgm-upload`, {
        method: 'POST',
        body: fd,
      });
      if (res?.project) {
        hydrateEditor(res.project);
        onStatusBanner?.({ type: 'success', text: 'Muzik latar khas berjaya dimuat naik.' });
      }
    } catch (err) {
      onApiError?.(err);
    } finally {
      setUploadingBgm(false);
    }
  }

  async function handleSyncRemotion() {
    if (!project?.id) return;
    if (dirty) {
      const saved = await handleSaveProject(true);
      if (!saved) return;
    }
    setSyncingRemotion(true);
    try {
      const res = await apiFetch(`/api/video/projects/${project.id}/sync`, { method: 'POST' });
      setSyncSummary(res.syncReport || null);
      if (res?.project) hydrateEditor(res.project);
      onStatusBanner?.({
        type: 'success',
        text: `Remotion disegerakkan! ${res.syncReport?.unique_scene_images}/${res.syncReport?.narration_shots} babak unik (${res.syncReport?.total_duration_sec}s, ${res.syncReport?.total_frames} bingkai).`,
      });
    } catch (err) {
      onApiError?.(err);
    } finally {
      setSyncingRemotion(false);
    }
  }

  async function handleRenderMp4() {
    if (!project?.id) return;
    if (dirty) {
      const saved = await handleSaveProject(true);
      if (!saved) return;
    }
    try {
      await apiFetch(`/api/video/projects/${project.id}/render`, { method: 'POST' });
      const res = await apiFetch(`/api/video/projects/${project.id}`);
      if (res?.project) setProject(res.project);
      onStatusBanner?.({
        type: 'success',
        text: 'Render Full HD 1080×1920 dimulakan — VoiceStudio dihentikan automatik untuk kelajuan maksimum.',
      });
    } catch (err) {
      onApiError?.(err);
    }
  }

  function updateShot(idx, patch) {
    setShots((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
    setDirty(true);
  }

  function addBlankShot() {
    const nextId = shots.length + 1;
    setShots((prev) => [
      ...prev,
      {
        id: nextId,
        arc: 'Story',
        raw_text: '',
        tts_text: '',
        voice_mode: 'warm',
        image_prompt:
          'Generate a vertical 9:16 portrait image matching the exact handcrafted paper-craft diorama style, torn kraft paper and corrugated cardboard edges, warm sepia desert lighting. Scene: ... Strictly faceless, zero text, zero logos.',
        image_rel: '',
        camera: 'push-in',
        scaleFrom: 1.0,
        scaleTo: 1.12,
        effects: ['dust'],
        hasImage: false,
        hasAudio: false,
      },
    ]);
    setExpandedShotId(nextId);
    setDirty(true);
  }

  function removeShot(idx) {
    if (clipsBusy()) return;
    setShots((prev) =>
      prev.filter((_, i) => i !== idx).map((s, i) => ({ ...s, id: i + 1 }))
    );
    setDirty(true);
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-[28px] bg-white p-12 text-sm font-semibold text-[#6E655D]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-[#F58C56]" />
        Memuatkan modul Video Generator...
      </div>
    );
  }

  const stats = project?.stats || {
    totalShots: 0,
    imagesReady: 0,
    uniqueImages: 0,
    duplicateImages: [],
    audioReady: 0,
    audioOutliers: 0,
    hasPreviewAudio: false,
    hasFinalVideo: false,
  };
  const job = project?.job;
  const clipShots = shots.filter((s) => !s.keep_still);
  const missingClips = clipShots.filter((s) => s.hasImage && !s.hasVideo);
  const isUniqueComplete =
    stats.totalShots > 0 &&
    stats.imagesReady === stats.totalShots &&
    stats.duplicateImages.length === 0;

  return (
    <div className="space-y-4">
      {/* Top Studio Control Header */}
      <section className="rounded-[28px] border border-[#ECE5DC] bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-extrabold text-[#1D1C1A]">
              <Film className="h-5 w-5 text-[#F58C56]" />
              Cerita Apa Harini? — Video Generator Studio
            </h2>
            <p className="mt-0.5 text-xs text-[#6E655D]">
              Pipeline penuh 9:16 menegak: Skrip Melayu Malaysia → VoxCPM2 → Visual 1-Babak-1-Gambar (Gemini Web) → Remotion Full HD MP4.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Extension badge */}
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold ${
                extReady
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-amber-50 text-amber-700'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${extReady ? 'bg-emerald-500' : 'bg-amber-500'}`}
              />
              {extReady ? `Extension v${extVersion || 'OK'}` : 'Extension Tidak Dikesan'}
            </span>

            {/* VoiceStudio toggle */}
            <button
              type="button"
              onClick={handleToggleVoiceStudio}
              disabled={togglingVS}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold transition ${
                envInfo?.voiceStudioOnline
                  ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                  : 'bg-[#FAF7F2] text-[#6E655D] hover:bg-[#F2ECE3]'
              }`}
              title="Klik untuk hidup/matikan pelayan VoiceStudio VoxCPM2 (port 3900)"
            >
              {togglingVS ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Mic className="h-3 w-3" />
              )}
              VoiceStudio: {envInfo?.voiceStudioOnline ? 'Online (Matikan)' : 'Offline (Hidupkan)'}
            </button>

            <button
              type="button"
              onClick={openNewModal}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#1D1C1A] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-black"
            >
              <Plus className="h-3.5 w-3.5" />
              Projek Baru
            </button>
          </div>
        </div>

        {/* Project selector pills + Import existing disk episodes */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[#F2ECE3] pt-3">
          {projects.map((p) => {
            const active = p.id === project?.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => selectProject(p.id)}
                className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
                  active
                    ? 'bg-[#F58C56] text-white shadow-sm'
                    : 'bg-[#FAF7F2] text-[#6E655D] hover:bg-[#F2ECE3]'
                }`}
              >
                <span>{p.title}</span>
                {p.stats?.hasFinalVideo && <CheckCircle2 className="h-3.5 w-3.5 opacity-90" />}
              </button>
            );
          })}

          {(envInfo?.importableEpisodes || [])
            .filter((ep) => !ep.alreadyImported)
            .map((ep) => (
              <button
                key={ep.slug}
                type="button"
                onClick={() => handleImportExisting(ep.slug)}
                className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-[#D8CEC2] bg-white px-3 py-1.5 text-xs font-semibold text-[#6E655D] hover:border-[#F58C56] hover:text-[#1D1C1A]"
              >
                <FolderOpen className="h-3.5 w-3.5 text-[#F58C56]" />
                Import: {ep.slug}
              </button>
            ))}
        </div>
      </section>

      {/* Live Background Job Banner */}
      {job && (job.running || job.stage === 'error' || job.stage === 'done') && (
        <section
          className={`rounded-[24px] border p-4 ${
            job.stage === 'error'
              ? 'border-rose-200 bg-rose-50'
              : job.stage === 'done'
                ? 'border-emerald-200 bg-emerald-50'
                : 'border-amber-200 bg-amber-50'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-[#1D1C1A]">
              {job.running ? (
                <Loader2 className="h-4 w-4 animate-spin text-[#F58C56]" />
              ) : job.stage === 'error' ? (
                <AlertCircle className="h-4 w-4 text-rose-600" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              )}
              <span>
                [{job.kind === 'audio' ? 'VoxCPM2 Audio' : 'Remotion Render'}] {job.message}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowLogs((v) => !v)}
                className="rounded-full bg-white/80 px-2.5 py-1 text-[11px] font-bold text-[#6E655D] hover:bg-white"
              >
                {showLogs ? 'Sembunyi Log' : 'Lihat Log'}
              </button>
              {job.running && (
                <button
                  type="button"
                  onClick={handleStopJob}
                  className="inline-flex items-center gap-1 rounded-full bg-rose-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-rose-700"
                >
                  <Square className="h-3 w-3" />
                  Henti
                </button>
              )}
            </div>
          </div>
          {job.running && (
            <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-white/80">
              <div
                className="h-full rounded-full bg-[#F58C56] transition-all duration-500"
                style={{ width: `${Math.max(4, job.progressPct || 0)}%` }}
              />
            </div>
          )}
          {showLogs && job.logs?.length > 0 && (
            <pre className="mt-2.5 max-h-48 overflow-auto rounded-xl bg-[#1D1C1A] p-3 font-mono text-[11px] text-[#EFE6DA]">
              {job.logs.join('\n')}
            </pre>
          )}
        </section>
      )}

      {!project ? (
        <section className="rounded-[28px] border border-dashed border-[#DFD5C8] bg-white p-10 text-center">
          <Film className="mx-auto h-10 w-10 text-[#F58C56]" />
          <h3 className="mt-3 text-sm font-extrabold text-[#1D1C1A]">
            Belum ada projek video dipilih
          </h3>
          <p className="mt-1 text-xs text-[#6E655D]">
            Klik <strong>Projek Baru</strong> untuk mula dari skrip cerita baharu, atau import episod sedia ada dari folder CeritaApaHarini.
          </p>
        </section>
      ) : (
        <>
          {/* 5-Stage Pipeline Stepper */}
          <section className="flex flex-wrap items-center justify-between gap-2 rounded-[24px] border border-[#ECE5DC] bg-white p-3">
            <div className="flex flex-wrap gap-1.5">
              {[
                { id: 1, label: '1. Skrip & Storyboard', badge: `${stats.totalShots}` },
                {
                  id: 2,
                  label: '2. Audio VoxCPM2',
                  badge: `${stats.audioReady}/${stats.totalShots}`,
                },
                {
                  id: 3,
                  label: '3. Visual 1-Babak-1-Gambar',
                  badge: `${stats.uniqueImages}/${stats.totalShots}`,
                },
                { id: 4, label: '4. Sync & Render MP4', badge: '' },
                {
                  id: 5,
                  label: '5. Video Akhir',
                  badge: stats.hasFinalVideo ? 'SIAP' : '',
                },
              ].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setStep(s.id)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-bold transition ${
                    step === s.id
                      ? 'bg-[#1D1C1A] text-white'
                      : 'bg-[#FAF7F2] text-[#6E655D] hover:bg-[#F2ECE3]'
                  }`}
                >
                  <span>{s.label}</span>
                  {s.badge && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                        step === s.id ? 'bg-[#F58C56] text-white' : 'bg-white text-[#6E655D]'
                      }`}
                    >
                      {s.badge}
                    </span>
                  )}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              {dirty && (
                <button
                  type="button"
                  onClick={() => handleSaveProject(false)}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-700"
                >
                  {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                  Simpan
                </button>
              )}
              <button
                type="button"
                onClick={() => setDeleteTarget(project)}
                className="rounded-full p-2 text-[#8C837A] hover:bg-rose-50 hover:text-rose-600"
                title="Padam projek daripada senarai"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          </section>

          {/* STEP 1: SCRIPT & STORYBOARD */}
          {step === 1 && (
            <div className="space-y-4">
              <section className="rounded-[28px] border border-[#ECE5DC] bg-white p-5 space-y-4">
                <div className="grid gap-3 md:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-xs font-bold text-[#6E655D]">Tajuk Episod</label>
                    <input
                      type="text"
                      value={title}
                      onChange={(e) => {
                        setTitle(e.target.value);
                        setDirty(true);
                      }}
                      className="w-full rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-semibold text-[#1D1C1A]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-[#6E655D]">Subtajuk (Kad Tajuk)</label>
                    <input
                      type="text"
                      value={subtitle}
                      onChange={(e) => {
                        setSubtitle(e.target.value);
                        setDirty(true);
                      }}
                      placeholder="cth: Dua Veteran Perang Badar r.a."
                      className="w-full rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-semibold text-[#1D1C1A]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-bold text-[#6E655D]">Kicker Atas Tajuk</label>
                    <input
                      type="text"
                      value={kicker}
                      onChange={(e) => {
                        setKicker(e.target.value);
                        setDirty(true);
                      }}
                      className="w-full rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-semibold text-[#1D1C1A]"
                    />
                  </div>
                </div>

                {/* BGM & Gemini URL */}
                <div className="grid gap-3 md:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-xs font-bold text-[#6E655D]">
                      Muzik Latar (BGM CC0)
                    </label>
                    <div className="flex gap-2">
                      <select
                        value={bgmPreset}
                        onChange={(e) => {
                          setBgmPreset(e.target.value);
                          setDirty(true);
                        }}
                        className="flex-1 rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-semibold text-[#1D1C1A]"
                      >
                        {(envInfo?.bgmPresets || []).map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.label}
                          </option>
                        ))}
                        <option value="custom">Muzik Khas (Muat Naik)</option>
                      </select>
                      <label className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-[#FAF7F2] px-2.5 py-2 text-xs font-bold text-[#6E655D] hover:bg-[#F2ECE3]">
                        {uploadingBgm ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Music className="h-3.5 w-3.5" />
                        )}
                        <input
                          type="file"
                          accept="audio/*"
                          className="hidden"
                          onChange={(e) => handleCustomBgmUpload(e.target.files?.[0])}
                        />
                      </label>
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-bold text-[#6E655D]">
                      Kelantangan Muzik ({Math.round(bgmVolume * 100)}%)
                    </label>
                    <input
                      type="range"
                      min="0.05"
                      max="0.35"
                      step="0.01"
                      value={bgmVolume}
                      onChange={(e) => {
                        setBgmVolume(Number(e.target.value));
                        setDirty(true);
                      }}
                      className="mt-2 w-full accent-[#F58C56]"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-bold text-[#6E655D]">
                      URL Gemini Web (Chrome Extension)
                    </label>
                    <input
                      type="text"
                      value={geminiUrl}
                      onChange={(e) => {
                        setGeminiUrl(e.target.value);
                        setDirty(true);
                      }}
                      className="w-full rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-semibold text-[#1D1C1A]"
                    />
                  </div>
                </div>

                {/* Raw Story Input + Auto Generate */}
                <div>
                  <label className="mb-1 block text-xs font-bold text-[#6E655D]">
                    Teks Cerita / Sumber Kisah Asal (untuk dijana menjadi Storyboard 1-Babak-1-Gambar)
                  </label>
                  <textarea
                    rows={5}
                    value={rawStory}
                    onChange={(e) => {
                      setRawStory(e.target.value);
                      setDirty(true);
                    }}
                    placeholder="Tampal kisah sahabat / cerita penuh di sini beserta rujukan hadis jika ada..."
                    className="w-full rounded-2xl bg-[#FAF7F2] p-3 text-xs leading-relaxed text-[#1D1C1A]"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#6E655D]">
                    <span>Sasaran Babak:</span>
                    <input
                      type="number"
                      min={12}
                      max={34}
                      value={targetShots}
                      onChange={(e) => setTargetShots(Number(e.target.value) || 22)}
                      className="w-16 rounded-xl bg-[#FAF7F2] px-2.5 py-1 text-center font-bold text-[#1D1C1A]"
                    />
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => handleGenerateStoryboard('openrouter')}
                      disabled={genScriptBusy}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[#FAF7F2] px-4 py-2 text-xs font-bold text-[#1D1C1A] hover:bg-[#F2ECE3] disabled:opacity-50"
                    >
                      <Wand2 className="h-3.5 w-3.5 text-[#F58C56]" />
                      Jana via OpenRouter
                    </button>
                    <button
                      type="button"
                      onClick={() => handleGenerateStoryboard('gemini-extension')}
                      disabled={genScriptBusy}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[#F58C56] px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-[#e37942] disabled:opacity-50"
                    >
                      {genScriptBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      Jana Skrip & Prompt Unik (Gemini Web)
                    </button>
                  </div>
                </div>

                {genScriptMsg && (
                  <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">
                    {genScriptMsg}
                  </p>
                )}
              </section>

              {/* Storyboard Editor List */}
              <section className="rounded-[28px] border border-[#ECE5DC] bg-white p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-extrabold text-[#1D1C1A]">
                    Senarai Babak Storyboard ({shots.length} Babak)
                  </h3>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={addBlankShot}
                      className="inline-flex items-center gap-1 rounded-full bg-[#FAF7F2] px-3 py-1.5 text-xs font-bold text-[#1D1C1A] hover:bg-[#F2ECE3]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Tambah Babak
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSaveProject(false)}
                      disabled={saving}
                      className="inline-flex items-center gap-1 rounded-full bg-[#1D1C1A] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-black"
                    >
                      <Save className="h-3.5 w-3.5" />
                      Simpan Storyboard
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  {shots.map((s, idx) => {
                    const isOpen = expandedShotId === s.id;
                    return (
                      <div
                        key={s.id}
                        className="rounded-2xl border border-[#ECE5DC] bg-[#FAF7F2]/60 p-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => setExpandedShotId(isOpen ? null : s.id)}
                            className="flex flex-1 items-start gap-2.5 text-left"
                          >
                            <span className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#1D1C1A] text-[11px] font-extrabold text-white">
                              {s.id}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-bold text-[#6E655D]">
                                  {s.arc}
                                </span>
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                    s.voice_mode === 'dramatic'
                                      ? 'bg-amber-100 text-amber-800'
                                      : 'bg-emerald-50 text-emerald-700'
                                  }`}
                                >
                                  {s.voice_mode === 'dramatic' ? 'Dramatic' : 'Warm'}
                                </span>
                                {s.arabicQuote?.arabic && (
                                  <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-700">
                                    Hadis/Quran Arab
                                  </span>
                                )}
                              </div>
                              <p className="mt-1 text-xs font-semibold text-[#1D1C1A]">
                                {s.raw_text || '(Tiada teks skrip lagi)'}
                              </p>
                            </div>
                            {isOpen ? (
                              <ChevronUp className="h-4 w-4 shrink-0 text-[#8C837A]" />
                            ) : (
                              <ChevronDown className="h-4 w-4 shrink-0 text-[#8C837A]" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => removeShot(idx)}
                            className="rounded-lg p-1 text-[#8C837A] hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        {isOpen && (
                          <div className="mt-3 space-y-2.5 border-t border-[#E6DDD1] pt-3">
                            <div className="grid gap-2 md:grid-cols-3">
                              <div>
                                <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
                                  Arc Babak
                                </label>
                                <input
                                  type="text"
                                  value={s.arc || ''}
                                  onChange={(e) => updateShot(idx, { arc: e.target.value })}
                                  className="w-full rounded-xl bg-white px-2.5 py-1.5 text-xs font-semibold"
                                />
                              </div>
                              <div>
                                <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
                                  Nada Suara VoxCPM2
                                </label>
                                <select
                                  value={s.voice_mode || 'warm'}
                                  onChange={(e) => updateShot(idx, { voice_mode: e.target.value })}
                                  className="w-full rounded-xl bg-white px-2.5 py-1.5 text-xs font-semibold"
                                >
                                  <option value="warm">Warm (Mesra & Santai)</option>
                                  <option value="dramatic">Dramatic (Tegang / Terkejut)</option>
                                </select>
                              </div>
                              <div>
                                <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
                                  Gerakan Kamera
                                </label>
                                <select
                                  value={s.camera || 'push-in'}
                                  onChange={(e) => updateShot(idx, { camera: e.target.value })}
                                  className="w-full rounded-xl bg-white px-2.5 py-1.5 text-xs font-semibold"
                                >
                                  {CAMERA_OPTIONS.map((c) => (
                                    <option key={c} value={c}>
                                      {c}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            </div>

                            <div>
                              <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
                                Teks Kapsyen (Paparan Skrin)
                              </label>
                              <textarea
                                rows={2}
                                value={s.raw_text || ''}
                                onChange={(e) => updateShot(idx, { raw_text: e.target.value })}
                                className="w-full rounded-xl bg-white p-2 text-xs text-[#1D1C1A]"
                              />
                            </div>

                            <div>
                              <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
                                Teks Fonetik TTS (Untuk Sebutan Tepat VoxCPM2)
                              </label>
                              <textarea
                                rows={2}
                                value={s.tts_text || ''}
                                onChange={(e) => updateShot(idx, { tts_text: e.target.value })}
                                className="w-full rounded-xl bg-white p-2 text-xs text-[#1D1C1A]"
                              />
                            </div>

                            <div>
                              <label className="mb-1 block text-[11px] font-bold text-[#6E655D]">
                                Prompt Gambar Unik (Gemini Web — 1 Babak = 1 Gambar)
                              </label>
                              <textarea
                                rows={3}
                                value={s.image_prompt || ''}
                                onChange={(e) => updateShot(idx, { image_prompt: e.target.value })}
                                className="w-full rounded-xl bg-white p-2 text-xs text-[#1D1C1A]"
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* End Card References */}
                <div className="border-t border-[#ECE5DC] pt-3">
                  <label className="mb-1 block text-xs font-bold text-[#6E655D]">
                    Senarai RUJUKAN Kad Penutup (1 rujukan setiap baris)
                  </label>
                  <textarea
                    rows={3}
                    value={references.join('\n')}
                    onChange={(e) => {
                      setReferences(e.target.value.split(/\r?\n/));
                      setDirty(true);
                    }}
                    placeholder="Sunan Ibn Majah (Kitab al-Adab, Bab al-Mazah, no. 3719)&#10;Sunan al-Tirmidhi (no. 1990 — Sahih)"
                    className="w-full rounded-2xl bg-[#FAF7F2] p-3 text-xs text-[#1D1C1A]"
                  />
                </div>
              </section>
            </div>
          )}

          {/* STEP 2: VOXCPM2 AUDIO & SPECTRAL QA */}
          {step === 2 && (
            <section className="rounded-[28px] border border-[#ECE5DC] bg-white p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="flex items-center gap-2 text-sm font-extrabold text-[#1D1C1A]">
                    <Volume2 className="h-4 w-4 text-[#F58C56]" />
                    Gate 2: Audio Narasi VoxCPM2 & Audit Spektral
                  </h3>
                  <p className="text-xs text-[#6E655D]">
                    Automatik pecah blok pendek (&le;50 perkataan), buang nafas, normalisasi -18 LUFS, jeda 0.35s & semak konsistensi suara (385–650 Hz).
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => handleGenerateAudio([], true)}
                    disabled={job?.running || shots.length === 0}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#FAF7F2] px-3.5 py-2 text-xs font-bold text-[#1D1C1A] hover:bg-[#F2ECE3] disabled:opacity-50"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Jana Semula Semua
                  </button>
                  <button
                    type="button"
                    onClick={() => handleGenerateAudio([], false)}
                    disabled={job?.running || shots.length === 0}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#F58C56] px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-[#e37942] disabled:opacity-50"
                  >
                    <Mic className="h-3.5 w-3.5" />
                    Jana Audio VoxCPM2
                  </button>
                </div>
              </div>

              {/* Full Stitched Preview.mp3 Player */}
              {project.preview_audio_rel && (
                <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-extrabold text-emerald-800">
                      Pratonton Audio Penuh (Preview.mp3 — Dengar untuk kelulusan Gate 2)
                    </span>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                        stats.audioOutliers === 0
                          ? 'bg-emerald-600 text-white'
                          : 'bg-rose-600 text-white'
                      }`}
                    >
                      {stats.audioOutliers === 0
                        ? `${stats.audioReady}/${stats.totalShots} LULUS (0 Outlier)`
                        : `${stats.audioOutliers} Outlier Dikesan`}
                    </span>
                  </div>
                  <audio
                    controls
                    key={imgBust}
                    src={mediaUrl(project.id, project.preview_audio_rel, false, imgBust)}
                    className="w-full"
                  />
                </div>
              )}

              {/* Per-line Audio QA & 1-Click Line Regeneration */}
              <div className="space-y-2">
                {shots.map((s, idx) => {
                  const isOutlier = s.audio_status && s.audio_status !== 'ok';
                  return (
                    <div
                      key={s.id}
                      className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-3 ${
                        isOutlier
                          ? 'border-rose-200 bg-rose-50/60'
                          : 'border-[#ECE5DC] bg-[#FAF7F2]/60'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#1D1C1A] text-[10px] font-extrabold text-white">
                            {s.id}
                          </span>
                          <select
                            value={s.voice_mode || 'warm'}
                            onChange={(e) => updateShot(idx, { voice_mode: e.target.value })}
                            className="rounded-full bg-white px-2 py-0.5 text-[10px] font-bold text-[#6E655D]"
                          >
                            <option value="warm">Warm</option>
                            <option value="dramatic">Dramatic</option>
                          </select>
                          {s.audio_duration && (
                            <span className="text-[11px] font-semibold text-[#6E655D]">
                              {s.audio_duration}s
                            </span>
                          )}
                          {s.spectral_hz && (
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                isOutlier
                                  ? 'bg-rose-100 text-rose-700'
                                  : 'bg-emerald-100 text-emerald-700'
                              }`}
                            >
                              {s.spectral_hz} Hz {isOutlier ? `(${s.audio_status})` : 'OK'}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-xs text-[#1D1C1A]">{s.raw_text}</p>
                      </div>

                      <div className="flex items-center gap-2">
                        {s.hasAudio && (
                          <audio
                            controls
                            preload="none"
                            src={mediaUrl(project.id, s.audio_rel, false, imgBust)}
                            className="h-8 w-44"
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => handleGenerateAudio([s.id], false)}
                          disabled={job?.running}
                          className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1.5 text-[11px] font-bold text-[#1D1C1A] shadow-sm hover:bg-[#FAF7F2] disabled:opacity-50"
                        >
                          <RefreshCw className="h-3 w-3 text-[#F58C56]" />
                          Jana Semula
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* STEP 3: 1-SCENE-1-UNIQUE-IMAGE VISUALS VIA GEMINI WEB EXTENSION */}
          {step === 3 && (
            <section className="rounded-[28px] border border-[#ECE5DC] bg-white p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="flex items-center gap-2 text-sm font-extrabold text-[#1D1C1A]">
                    <ImageIcon className="h-4 w-4 text-[#F58C56]" />
                    Gate 3: Visual Diorama (Peraturan 1 Babak = 1 Gambar Unik)
                  </h3>
                  <p className="text-xs text-[#6E655D]">
                    Dijana automatik di Gemini Web melalui Chrome Extension dengan rujukan gaya terkunci, buang bucu bintang (5%), dan ubah saiz 1080×1920 PNG.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded-full px-3 py-1 text-xs font-bold ${
                      isUniqueComplete
                        ? 'bg-emerald-50 text-emerald-700'
                        : 'bg-amber-50 text-amber-800'
                    }`}
                  >
                    {stats.uniqueImages}/{stats.totalShots} Unik
                    {stats.duplicateImages.length > 0
                      ? ` (${stats.duplicateImages.length} Ulangan!)`
                      : ''}
                  </span>

                  <button
                    type="button"
                    onClick={() => handleGenerateVisuals(null)}
                    disabled={genImgBusy || shots.length === 0}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#F58C56] px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-[#e37942] disabled:opacity-50"
                  >
                    {genImgBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    Jana Semua Visual Belum Siap (Gemini Web)
                  </button>

                  <button
                    type="button"
                    onClick={() => setClipTargets(missingClips.map((s) => s.id))}
                    disabled={!extHasFlow || genImgBusy || Boolean(clipMsg) || missingClips.length === 0}
                    title={extHasFlow ? '' : 'Reload extension BuatApaHarini (v1.3.0) di chrome://extensions, kemudian refresh halaman ini.'}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#1E1D1B] px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-black disabled:opacity-50"
                  >
                    <Film className="h-3.5 w-3.5 text-[#F58C56]" />
                    Jana Klip (Flow) · {clipShots.filter((s) => s.hasVideo).length}/{clipShots.length}
                  </button>
                </div>
              </div>

              {genImgMsg && (
                <div className="flex items-center gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs font-bold text-amber-900">
                  <Loader2 className="h-4 w-4 animate-spin text-[#F58C56]" />
                  <span>{genImgMsg}</span>
                </div>
              )}

              {clipMsg && (
                <div className="flex items-center gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs font-bold text-amber-900">
                  <Loader2 className="h-4 w-4 animate-spin text-[#F58C56]" />
                  <span className="flex-1">{clipMsg} Biarkan tab Flow terbuka di depan.</span>
                  <button
                    type="button"
                    onClick={() => {
                      stopClipsRef.current = true;
                      setClipMsg('Berhenti selepas klip ini siap.');
                    }}
                    className="rounded-full bg-white px-3 py-1 text-[11px] font-bold text-rose-700"
                  >
                    Berhenti
                  </button>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {shots.map((s, idx) => {
                  const thumb = s.hasImage
                    ? mediaUrl(project.id, `film2/public/${s.image_rel}`, false, imgBust)
                    : '';
                  return (
                    <div
                      key={s.id}
                      className="flex flex-col overflow-hidden rounded-2xl border border-[#ECE5DC] bg-[#FAF7F2]"
                    >
                      <div className="relative aspect-[9/16] w-full bg-[#241A13]">
                        {s.hasVideo && !s.keep_still ? (
                          <video
                            controls
                            muted
                            preload="none"
                            poster={thumb}
                            aria-label={`Klip babak ${s.id}`}
                            src={mediaUrl(project.id, `film2/public/${s.video_rel}`)}
                            className="h-full w-full object-cover"
                          />
                        ) : thumb ? (
                          <button
                            type="button"
                            onClick={() => setLightboxUrl(thumb)}
                            className="h-full w-full"
                          >
                            <img
                              src={thumb}
                              alt={`Babak ${s.id}`}
                              loading="lazy"
                              className="h-full w-full object-cover"
                            />
                          </button>
                        ) : (
                          <div className="flex h-full flex-col items-center justify-center p-3 text-center text-[11px] font-semibold text-[#A39A91]">
                            <ImageIcon className="mb-1.5 h-6 w-6 opacity-50" />
                            Belum dijana
                          </div>
                        )}
                        <span className="absolute left-2 top-2 rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-extrabold text-white">
                          #{s.id} · {s.arc}
                        </span>
                      </div>

                      <div className="flex flex-1 flex-col justify-between p-2.5">
                        <p className="line-clamp-2 text-[11px] font-semibold text-[#1D1C1A]">
                          {s.raw_text || '(Tiada kapsyen)'}
                        </p>
                        <div className="mt-2 flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleGenerateVisuals([s.id])}
                            disabled={genImgBusy}
                            className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl bg-white py-1.5 text-[11px] font-bold text-[#1D1C1A] shadow-sm hover:bg-[#F2ECE3] disabled:opacity-50"
                          >
                            <RefreshCw className="h-3 w-3 text-[#F58C56]" />
                            {s.hasImage ? 'Jana Semula' : 'Jana'}
                          </button>
                          <label
                            className="inline-flex cursor-pointer items-center justify-center rounded-xl bg-white p-1.5 text-[#6E655D] shadow-sm hover:bg-[#F2ECE3]"
                            title="Muat naik gambar manual (PNG/JPG)"
                          >
                            <Upload className="h-3.5 w-3.5" />
                            <input
                              type="file"
                              accept="image/*"
                              className="hidden"
                              onChange={(e) => handleManualShotUpload(s.id, e.target.files?.[0])}
                            />
                          </label>
                        </div>

                        <label className="mt-2 flex items-center gap-1.5 text-[11px] font-bold text-[#6E655D]">
                          <input
                            type="checkbox"
                            checked={Boolean(s.keep_still)}
                            disabled={Boolean(clipMsg)}
                            onChange={(e) => updateShot(idx, { keep_still: e.target.checked })}
                          />
                          Kekal gambar (tiada klip)
                        </label>
                        {!s.keep_still && (
                          <>
                            <textarea
                              rows={3}
                              value={s.video_prompt || ''}
                              disabled={Boolean(clipMsg)}
                              onChange={(e) => updateShot(idx, { video_prompt: e.target.value })}
                              aria-label={`Prompt gerakan babak ${s.id}`}
                              className="mt-1.5 w-full rounded-xl border border-[#ECE5DC] bg-white p-2 text-[11px] text-[#1D1C1A]"
                            />
                            <div className="mt-1.5 flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setClipTargets([s.id])}
                                disabled={!extHasFlow || !s.hasImage || genImgBusy || Boolean(clipMsg)}
                                className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl bg-white py-1.5 text-[11px] font-bold text-[#1D1C1A] shadow-sm hover:bg-[#F2ECE3] disabled:opacity-50"
                              >
                                <Film className="h-3 w-3 text-[#F58C56]" />
                                {s.hasVideo ? 'Klip Semula' : 'Jana Klip'}
                              </button>
                              <label
                                className="inline-flex cursor-pointer items-center justify-center rounded-xl bg-white p-1.5 text-[#6E655D] shadow-sm hover:bg-[#F2ECE3]"
                                title="Muat naik klip MP4 (contoh: yang dimuat turun sendiri dari Flow)"
                              >
                                <Upload className="h-3.5 w-3.5" />
                                <input
                                  type="file"
                                  accept="video/mp4"
                                  className="hidden"
                                  disabled={Boolean(clipMsg)}
                                  onChange={(e) => e.target.files?.[0] && handleClipChange(s.id, e.target.files[0])}
                                />
                              </label>
                              {s.hasVideo && (
                                <button
                                  type="button"
                                  onClick={() => handleClipChange(s.id, null)}
                                  disabled={Boolean(clipMsg)}
                                  aria-label={`Buang klip babak ${s.id}`}
                                  className="rounded-xl bg-white p-1.5 text-rose-600 shadow-sm hover:bg-rose-50 disabled:opacity-50"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* STEP 4: SYNC REMOTION & FULL HD RENDER */}
          {step === 4 && (
            <section className="rounded-[28px] border border-[#ECE5DC] bg-white p-5 space-y-4">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-extrabold text-[#1D1C1A]">
                  <Layers className="h-4 w-4 text-[#F58C56]" />
                  Segerak Remotion & Render Video Full HD (1080×1920)
                </h3>
                <p className="text-xs text-[#6E655D]">
                  Segerakkan kapsyen, logo penjuru kanan atas, rujukan kad penutup, hadis/Quran Arab, dan muzik latar CC0 ke Remotion sebelum render H.264 CRF 18.
                </p>
              </div>

              {/* Pre-flight Checklist */}
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-2xl bg-[#FAF7F2] p-3.5">
                  <div className="text-[11px] font-bold text-[#6E655D]">1. Audio Narasi</div>
                  <div className="mt-1 flex items-center gap-1.5 text-sm font-extrabold text-[#1D1C1A]">
                    {stats.audioReady === stats.totalShots && stats.totalShots > 0 ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    ) : (
                      <AlertCircle className="h-4 w-4 text-amber-600" />
                    )}
                    {stats.audioReady}/{stats.totalShots} Baris
                  </div>
                </div>

                <div className="rounded-2xl bg-[#FAF7F2] p-3.5">
                  <div className="text-[11px] font-bold text-[#6E655D]">2. Visual 1-Babak-1-Gambar</div>
                  <div className="mt-1 flex items-center gap-1.5 text-sm font-extrabold text-[#1D1C1A]">
                    {isUniqueComplete ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    ) : (
                      <AlertCircle className="h-4 w-4 text-rose-600" />
                    )}
                    {stats.uniqueImages}/{stats.totalShots} Unik
                  </div>
                </div>

                <div className="rounded-2xl bg-[#FAF7F2] p-3.5">
                  <div className="text-[11px] font-bold text-[#6E655D]">3. Muzik Latar & Logo</div>
                  <div className="mt-1 flex items-center gap-1.5 text-sm font-extrabold text-[#1D1C1A]">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    {bgmPreset} ({Math.round(bgmVolume * 100)}%)
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap gap-2.5">
                <button
                  type="button"
                  onClick={handleSyncRemotion}
                  disabled={syncingRemotion || job?.running}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#FAF7F2] px-4 py-2.5 text-xs font-bold text-[#1D1C1A] hover:bg-[#F2ECE3] disabled:opacity-50"
                >
                  {syncingRemotion ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Check className="h-4 w-4 text-emerald-600" />
                  )}
                  Segerak & Sahkan Remotion
                </button>

                <button
                  type="button"
                  onClick={handleRenderMp4}
                  disabled={job?.running || !isUniqueComplete || stats.audioReady < stats.totalShots}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#F58C56] px-5 py-2.5 text-xs font-extrabold text-white shadow-sm hover:bg-[#e37942] disabled:opacity-50"
                >
                  <Play className="h-4 w-4" />
                  Render Full HD MP4 (1080×1920)
                </button>
              </div>

              {syncSummary && (
                <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs font-semibold text-emerald-800">
                  Disegerakkan: {syncSummary.shots_count} jumlah babak ({syncSummary.unique_scene_images}/{syncSummary.narration_shots} gambar narasi unik, 0 ulangan), {syncSummary.total_frames} bingkai ({syncSummary.total_duration_sec} saat).
                </div>
              )}
            </section>
          )}

          {/* STEP 5: FINAL VIDEO PLAYER & DOWNLOAD */}
          {step === 5 && (
            <section className="rounded-[28px] border border-[#ECE5DC] bg-white p-5">
              {!stats.hasFinalVideo ? (
                <div className="py-10 text-center">
                  <Film className="mx-auto h-10 w-10 text-[#A39A91]" />
                  <p className="mt-2 text-sm font-bold text-[#1D1C1A]">
                    Video MP4 akhir belum dirender lagi.
                  </p>
                  <button
                    type="button"
                    onClick={() => setStep(4)}
                    className="mt-3 rounded-full bg-[#F58C56] px-4 py-2 text-xs font-bold text-white"
                  >
                    Pergi ke Langkah 4 (Render)
                  </button>
                </div>
              ) : (
                <div className="grid gap-6 md:grid-cols-[320px_1fr]">
                  <div className="overflow-hidden rounded-[24px] bg-black shadow-lg">
                    <video
                      controls
                      key={project.final_video_rel + imgBust}
                      src={mediaUrl(project.id, project.final_video_rel, false, imgBust)}
                      className="aspect-[9/16] w-full"
                    />
                  </div>

                  <div className="space-y-4">
                    <div>
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-[11px] font-bold text-emerald-700">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Lulus Pengesahan Akhir MP4
                      </span>
                      <h3 className="mt-2 text-lg font-extrabold text-[#1D1C1A]">
                        {project.title}
                      </h3>
                      {project.subtitle && (
                        <p className="text-xs font-semibold text-[#6E655D]">{project.subtitle}</p>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                      <div className="rounded-2xl bg-[#FAF7F2] p-3">
                        <div className="text-[10px] font-bold text-[#8C837A]">Resolusi</div>
                        <div className="mt-0.5 text-xs font-extrabold text-[#1D1C1A]">
                          {project.render_meta?.video?.width || 1080}×
                          {project.render_meta?.video?.height || 1920}
                        </div>
                      </div>
                      <div className="rounded-2xl bg-[#FAF7F2] p-3">
                        <div className="text-[10px] font-bold text-[#8C837A]">Durasi</div>
                        <div className="mt-0.5 text-xs font-extrabold text-[#1D1C1A]">
                          {project.render_meta?.video?.duration_sec
                            ? `${Math.floor(project.render_meta.video.duration_sec / 60)}m ${Math.round(
                                project.render_meta.video.duration_sec % 60
                              )}s`
                            : '—'}
                        </div>
                      </div>
                      <div className="rounded-2xl bg-[#FAF7F2] p-3">
                        <div className="text-[10px] font-bold text-[#8C837A]">Saiz Fail</div>
                        <div className="mt-0.5 text-xs font-extrabold text-[#1D1C1A]">
                          {project.render_meta?.size_mb ? `${project.render_meta.size_mb} MB` : '—'}
                        </div>
                      </div>
                    </div>

                    {project.final_video_abs && (
                      <div className="rounded-2xl bg-[#FAF7F2] p-3 text-[11px]">
                        <div className="font-bold text-[#6E655D]">Lokasi Fail di PC:</div>
                        <div className="mt-0.5 break-all font-mono text-[#1D1C1A]">
                          {project.final_video_abs}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2.5">
                      <a
                        href={mediaUrl(project.id, project.final_video_rel, true, imgBust)}
                        className="inline-flex items-center gap-2 rounded-full bg-[#1D1C1A] px-5 py-2.5 text-xs font-extrabold text-white hover:bg-black"
                      >
                        <Download className="h-4 w-4" />
                        Muat Turun MP4
                      </a>
                      <button
                        type="button"
                        onClick={() => setStep(4)}
                        className="inline-flex items-center gap-1.5 rounded-full bg-[#FAF7F2] px-4 py-2.5 text-xs font-bold text-[#1D1C1A] hover:bg-[#F2ECE3]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        Render Semula
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>
          )}
        </>
      )}

      {/* New Project Modal */}
      {showNewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleCreateProject}
            className="w-full max-w-lg space-y-4 rounded-[28px] bg-white p-6 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-sm font-extrabold text-[#1D1C1A]">
                <Film className="h-4 w-4 text-[#F58C56]" />
                Cipta Projek Video Baharu
              </h3>
              <button
                type="button"
                onClick={() => setShowNewModal(false)}
                className="rounded-full p-1 text-[#8C837A] hover:bg-[#FAF7F2]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {stories.length > 0 && (
              <div>
                <label htmlFor="video-story-pick" className="mb-1 block text-xs font-bold text-[#6E655D]">
                  Ambil dari Sahabah Stories
                </label>
                <select
                  id="video-story-pick"
                  defaultValue=""
                  onChange={(e) => {
                    const story = stories.find((s) => String(s.id) === e.target.value);
                    setNewTitle(story.title);
                    setNewStory(story.text);
                  }}
                  className="w-full rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-semibold text-[#1D1C1A]"
                >
                  <option value="" disabled>
                    Pilih cerita, teks terus ditampal di bawah
                  </option>
                  {stories.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title} {s.isDraft ? '(Draf)' : '(Dah publish)'}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="mb-1 block text-xs font-bold text-[#6E655D]">Tajuk Episod *</label>
              <input
                type="text"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="cth: Kisah Mus'ab bin Umair r.a."
                className="w-full rounded-xl bg-[#FAF7F2] px-3 py-2 text-xs font-semibold text-[#1D1C1A]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-bold text-[#6E655D]">
                Teks Cerita / Nota Rujukan (Pilihan — boleh tampal kemudian)
              </label>
              <textarea
                rows={5}
                value={newStory}
                onChange={(e) => setNewStory(e.target.value)}
                placeholder="Tampal draf kisah atau topik untuk dijana menjadi storyboard 1-babak-1-gambar..."
                className="w-full rounded-2xl bg-[#FAF7F2] p-3 text-xs text-[#1D1C1A]"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewModal(false)}
                className="rounded-full bg-[#FAF7F2] px-4 py-2 text-xs font-bold text-[#6E655D]"
              >
                Batal
              </button>
              <button
                type="submit"
                className="rounded-full bg-[#F58C56] px-5 py-2 text-xs font-extrabold text-white hover:bg-[#e37942]"
              >
                Cipta Projek
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Lightbox Full Image Preview */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setLightboxUrl('')}
        >
          <img
            src={lightboxUrl}
            alt="Preview"
            className="max-h-[90vh] rounded-2xl shadow-2xl"
          />
        </div>
      )}

      <ConfirmDialog
        open={Boolean(clipTargets)}
        title="Jana klip di Google Flow?"
        description="Satu klip 8 saat dibuat pada satu masa dan setiap satu guna kredit akaun Google kau. Pastikan gambar dan prompt gerakan dah disemak. Ralat pertama akan hentikan semuanya."
        confirmLabel="Ya, Jana Klip"
        cancelLabel="Batal"
        details={[
          { label: 'Jumlah klip', value: String(clipTargets?.length || 0) },
          { label: 'Anggaran kredit', value: `${(clipTargets?.length || 0) * CREDITS_PER_CLIP} kredit Flow` },
        ]}
        onConfirm={handleGenerateClips}
        onCancel={() => setClipTargets(null)}
      />
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Padam Projek Video?"
        message={`Padam "${deleteTarget?.title || ''}" daripada senarai papan pemuka? (Fail video di folder CeritaApaHarini tidak akan dipadam secara kekal.)`}
        confirmLabel="Ya, Padam"
        tone="danger"
        onConfirm={handleDeleteProject}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
