// ../opt/pillowfort/web-kit/platform.ts
var HOST_STORAGE_TIMEOUT_MS = 2e3;
var timedOutStorages = /* @__PURE__ */ new WeakSet();
function getPillowfort() {
  return globalThis.pillowfort;
}
function callHostStorage(storage, fn) {
  if (timedOutStorages.has(storage)) {
    return Promise.reject(new Error("Host storage timed out"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOutStorages.add(storage);
      console.warn(
        "[web-kit] host storage timed out; falling back to localStorage for this session."
      );
      reject(new Error("Host storage timed out"));
    }, HOST_STORAGE_TIMEOUT_MS);
    Promise.resolve().then(fn).then(
      (value) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}
function readLocalStorage(key, defaultValue) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === void 0) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}
function writeLocalStorage(key, value) {
  try {
    if (value === void 0) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== void 0) {
      globalThis.localStorage?.setItem(key, serialized);
    }
  } catch {
  }
}
async function loadState(key, defaultValue) {
  const storage = getPillowfort()?.storage;
  if (storage?.get) {
    try {
      const value = await callHostStorage(
        storage,
        () => storage.get(key, defaultValue)
      );
      return value === null || value === void 0 ? defaultValue : value;
    } catch {
    }
  }
  return readLocalStorage(key, defaultValue);
}
async function saveState(key, value) {
  const storage = getPillowfort()?.storage;
  if (storage?.set) {
    try {
      return await callHostStorage(storage, () => storage.set(key, value));
    } catch {
    }
  }
  writeLocalStorage(key, value);
  return value;
}
function mirrorAutoSaveToLocalStorage(data, options) {
  if (data === void 0 || data === null) return;
  if (options.key) {
    writeLocalStorage(options.key, data);
  } else if (typeof data === "object" && !Array.isArray(data)) {
    for (const [k, v] of Object.entries(data)) {
      if (v !== void 0) writeLocalStorage(k, v);
    }
  }
}
async function persistAutoSaveResult(data, options) {
  if (data === void 0 || data === null) return;
  if (options.key) {
    await saveState(options.key, data);
  } else if (typeof data === "object" && !Array.isArray(data)) {
    await Promise.all(
      Object.entries(data).filter(([, v]) => v !== void 0).map(([k, v]) => saveState(k, v))
    );
  }
}
function registerAutoSave(callback, options = {}) {
  const storage = getPillowfort()?.storage;
  if (storage?.onAutoSave && !timedOutStorages.has(storage)) {
    return storage.onAutoSave(async (reason) => {
      const data = await callback(reason);
      if (timedOutStorages.has(storage)) {
        await persistAutoSaveResult(data, options);
        return void 0;
      }
      mirrorAutoSaveToLocalStorage(data, options);
      return data;
    }, options);
  }
  let disposed = false;
  const run = async (reason) => {
    if (disposed) return;
    try {
      const data = await callback(reason);
      await persistAutoSaveResult(data, options);
    } catch (error) {
      console.error("[web-kit] auto-save:", error);
    }
  };
  const abort = new AbortController();
  const listenerOpts = { signal: abort.signal };
  const doc = globalThis.document;
  const win = globalThis.window;
  doc?.addEventListener(
    "visibilitychange",
    () => {
      if (doc?.visibilityState === "hidden") void run("visibilitychange");
    },
    listenerOpts
  );
  win?.addEventListener("pagehide", () => void run("pagehide"), listenerOpts);
  const rawInterval = options.intervalMs ?? 1e4;
  let timer = null;
  if (Number.isFinite(rawInterval) && rawInterval > 0) {
    const clampedMs = Math.max(1e3, rawInterval);
    timer = setInterval(() => void run("interval"), clampedMs);
  }
  return () => {
    disposed = true;
    abort.abort();
    if (timer !== null) clearInterval(timer);
  };
}

// ../opt/pillowfort/web-kit/audio.ts
function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
async function readSavedMute(key) {
  const val = await loadState(key, null);
  return typeof val === "boolean" ? val : null;
}
function writeSavedMute(key, muted) {
  void saveState(key, muted);
}
function createAudio(options = {}) {
  let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
  let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
  let muted = Boolean(options.muted ?? false);
  const muteStorageKey = options.muteStorageKey;
  const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
  const now = options.now ?? (() => performance.now());
  let ctx = null;
  let masterGain = null;
  let bgmGain = null;
  let sfxGain = null;
  let disposed = false;
  let muteExplicitlySet = false;
  const rawBytes = /* @__PURE__ */ new Map();
  const decoded = /* @__PURE__ */ new Map();
  const pendingLoads = /* @__PURE__ */ new Map();
  const registeredKeys = /* @__PURE__ */ new Set();
  const pendingDecodes = /* @__PURE__ */ new Map();
  const lastSfxAt = /* @__PURE__ */ new Map();
  let currentBgm = null;
  let pendingBgm = null;
  let loadingBgmKey = null;
  let bgmGeneration = 0;
  if (muteStorageKey) {
    void readSavedMute(muteStorageKey).then((saved) => {
      if (!disposed && !muteExplicitlySet && saved !== null) {
        muted = saved;
        syncGains();
      }
    });
  }
  function syncGains() {
    if (masterGain) masterGain.gain.value = muted ? 0 : 1;
    if (bgmGain) bgmGain.gain.value = bgmVolume;
    if (sfxGain) sfxGain.gain.value = sfxVolume;
  }
  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const ctor = options.createContext ?? (() => {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) throw new Error("AudioContext unavailable");
      return new AudioCtx();
    });
    try {
      ctx = ctor();
      masterGain = ctx.createGain();
      bgmGain = ctx.createGain();
      sfxGain = ctx.createGain();
      bgmGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(ctx.destination);
      syncGains();
      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }
  async function fetchBytes(url) {
    try {
      const res = await fetch(String(url));
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }
  async function resolveBuffer(keyOrUrl) {
    if (disposed) return null;
    const cached = decoded.get(keyOrUrl);
    if (cached) return cached;
    const inflight = pendingDecodes.get(keyOrUrl);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const pendingLoad = pendingLoads.get(keyOrUrl);
        if (pendingLoad) {
          await pendingLoad;
          if (disposed) return null;
          const afterLoad = decoded.get(keyOrUrl);
          if (afterLoad) return afterLoad;
        }
        const audioCtx = ensureContext();
        if (!audioCtx) return null;
        let bytes = rawBytes.get(keyOrUrl);
        if (!bytes) {
          if (registeredKeys.has(keyOrUrl)) return null;
          const fetched = await fetchBytes(keyOrUrl);
          if (!fetched || disposed) return null;
          bytes = fetched;
        }
        const buf = await audioCtx.decodeAudioData(bytes.slice(0));
        if (disposed) return null;
        rawBytes.delete(keyOrUrl);
        decoded.set(keyOrUrl, buf);
        return buf;
      } catch {
        rawBytes.delete(keyOrUrl);
        return null;
      } finally {
        pendingDecodes.delete(keyOrUrl);
      }
    })();
    pendingDecodes.set(keyOrUrl, task);
    return task;
  }
  function stopBgm(fadeMs = 0) {
    bgmGeneration++;
    pendingBgm = null;
    loadingBgmKey = null;
    if (!currentBgm) return;
    const active = currentBgm;
    currentBgm = null;
    try {
      if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        active.gain.gain.cancelScheduledValues?.(t);
        active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
        active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
        active.source.stop(t + fadeMs / 1e3);
      } else {
        active.source.stop();
      }
    } catch {
    }
  }
  function startBgmNow(key, opts, gen) {
    loadingBgmKey = key;
    void resolveBuffer(key).then((buffer) => {
      if (gen === bgmGeneration && loadingBgmKey === key) {
        loadingBgmKey = null;
      }
      if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
        return;
      }
      if (ctx.state === "suspended") {
        pendingBgm = { key, opts };
        return;
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const targetVol = clamp01(opts.volume ?? 1);
      source.buffer = buffer;
      source.loop = opts.loop ?? true;
      source.connect(gain);
      gain.connect(bgmGain);
      const fadeMs = Math.max(0, opts.fadeMs ?? 0);
      if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        gain.gain.setValueAtTime?.(0, t);
        gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
      } else {
        gain.gain.value = targetVol;
      }
      source.onended = () => {
        if (currentBgm?.source === source) {
          currentBgm = null;
        }
      };
      source.start();
      currentBgm = { key, source, gain };
    });
  }
  function playBgm(keyOrUrl, opts = {}) {
    if (disposed) return;
    if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
    stopBgm(opts.fadeMs ?? 0);
    const gen = ++bgmGeneration;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === "suspended") {
      pendingBgm = { key: keyOrUrl, opts };
      return;
    }
    startBgmNow(keyOrUrl, opts, gen);
  }
  async function unlock() {
    if (disposed) return;
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return;
      }
    }
    if (audioCtx.state === "running") {
      abort.abort();
      if (pendingBgm && !disposed) {
        const { key, opts } = pendingBgm;
        pendingBgm = null;
        startBgmNow(key, opts, bgmGeneration);
      }
    }
  }
  const abort = new AbortController();
  const win = globalThis.window;
  if (win?.addEventListener) {
    const onGesture = () => {
      void unlock();
    };
    win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
    win.addEventListener("keydown", onGesture, { signal: abort.signal });
  }
  return {
    get context() {
      return ctx;
    },
    get bgmGain() {
      return bgmGain;
    },
    get sfxGain() {
      return sfxGain;
    },
    unlock,
    async load(tracks) {
      if (disposed) return { loaded: [], failed: Object.keys(tracks) };
      const loaded = [];
      const failed = [];
      await Promise.all(
        Object.entries(tracks).map(([key, url]) => {
          registeredKeys.add(key);
          const task = (async () => {
            const bytes = await fetchBytes(url);
            if (!bytes || disposed) {
              failed.push(key);
              return;
            }
            if (ctx) {
              try {
                const buf = await ctx.decodeAudioData(bytes.slice(0));
                if (disposed) {
                  failed.push(key);
                  return;
                }
                decoded.set(key, buf);
                loaded.push(key);
                return;
              } catch {
                failed.push(key);
                return;
              }
            }
            rawBytes.set(key, bytes);
            loaded.push(key);
          })();
          const tracked = task.finally(() => {
            if (pendingLoads.get(key) === tracked) {
              pendingLoads.delete(key);
            }
          });
          pendingLoads.set(key, tracked);
          return tracked;
        })
      );
      return { loaded, failed };
    },
    playBgm,
    stopBgm,
    playSfx(keyOrUrl, opts = {}) {
      if (disposed || muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
      const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
      const t = now();
      const prev = lastSfxAt.get(keyOrUrl);
      if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
      lastSfxAt.set(keyOrUrl, t);
      void resolveBuffer(keyOrUrl).then((buffer) => {
        if (disposed || muted || !buffer || !ctx || !sfxGain) return;
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        source.buffer = buffer;
        const baseRate = opts.rate ?? 1;
        const jitter = opts.jitter ?? 0;
        if (source.playbackRate) {
          source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
        }
        gain.gain.value = clamp01(opts.volume ?? 1);
        source.connect(gain);
        gain.connect(sfxGain);
        source.start();
      });
    },
    setMuted(next) {
      muteExplicitlySet = true;
      muted = Boolean(next);
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
    },
    toggleMute() {
      muteExplicitlySet = true;
      muted = !muted;
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      return muted;
    },
    isMuted: () => muted,
    setBgmVolume(volume) {
      bgmVolume = clamp01(volume);
      syncGains();
    },
    setSfxVolume(volume) {
      sfxVolume = clamp01(volume);
      syncGains();
    },
    dispose() {
      disposed = true;
      stopBgm();
      abort.abort();
      const toClose = ctx;
      ctx = null;
      masterGain = null;
      bgmGain = null;
      sfxGain = null;
      void toClose?.close?.().catch(() => {
      });
    }
  };
}

// src/audio.ts
var SoundEngine = class {
  audio;
  loaded = false;
  currentBgm = "none";
  duckTimeout = null;
  lastStepTime = 0;
  constructor(initialMuted = false) {
    this.audio = createAudio({
      bgmVolume: 0.36,
      sfxVolume: 0.68,
      muted: initialMuted,
      muteStorageKey: "deathtrap_muted"
    });
  }
  async preload() {
    if (this.loaded) return;
    this.loaded = true;
    await this.audio.load({
      bgm_dark: "assets/audio/bgm_dark.mp3",
      bgm_boss: "assets/audio/bgm_boss.mp3"
    });
  }
  unlock() {
    this.audio.unlock();
  }
  isMuted() {
    return this.audio.isMuted();
  }
  toggleMute() {
    return this.audio.toggleMute();
  }
  setMuted(m) {
    this.audio.setMuted(m);
  }
  playMusic(kind) {
    if (this.currentBgm === kind) return;
    this.currentBgm = kind;
    this.audio.playBgm(kind === "boss" ? "bgm_boss" : "bgm_dark", {
      loop: true,
      volume: kind === "boss" ? 0.42 : 0.34,
      fadeMs: 450
    });
  }
  stopMusic() {
    this.currentBgm = "none";
    this.audio.stopBgm();
  }
  /** Eerie silence psychological drop before a sudden scare or trap */
  triggerEerieSilence(durationMs = 1700) {
    this.audio.setBgmVolume(0.03);
    if (this.duckTimeout !== null) window.clearTimeout(this.duckTimeout);
    this.duckTimeout = window.setTimeout(() => {
      this.audio.setBgmVolume(0.36);
      this.duckTimeout = null;
    }, durationMs);
  }
  getCtx() {
    if (this.audio.isMuted()) return null;
    const ctx = this.audio.context;
    const out = this.audio.sfxGain;
    if (!ctx || !out || ctx.state !== "running") return null;
    return { ctx, out };
  }
  tone(freqStart, freqEnd, dur, type, gainVal, delay = 0) {
    const pair = this.getCtx();
    if (!pair) return;
    const { ctx, out } = pair;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, freqStart), now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), now + dur);
    g.gain.setValueAtTime(1e-4, now);
    g.gain.linearRampToValueAtTime(gainVal, now + Math.min(0.015, dur * 0.25));
    g.gain.exponentialRampToValueAtTime(1e-4, now + dur);
    osc.connect(g);
    g.connect(out);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }
  noiseBurst(dur, filterFreq, gainVal, delay = 0) {
    const pair = this.getCtx();
    if (!pair) return;
    const { ctx, out } = pair;
    const now = ctx.currentTime + delay;
    const sampleCount = Math.max(128, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / sampleCount);
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const flt = ctx.createBiquadFilter();
    flt.type = "bandpass";
    flt.frequency.setValueAtTime(filterFreq, now);
    flt.Q.setValueAtTime(1.2, now);
    const g = ctx.createGain();
    g.gain.setValueAtTime(gainVal, now);
    g.gain.exponentialRampToValueAtTime(1e-4, now + dur);
    src.connect(flt);
    flt.connect(g);
    g.connect(out);
    src.start(now);
  }
  playClick() {
    this.tone(540, 290, 0.06, "triangle", 0.22);
  }
  playFootstep(sprinting) {
    const now = performance.now();
    const minGap = sprinting ? 230 : 340;
    if (now - this.lastStepTime < minGap) return;
    this.lastStepTime = now;
    this.noiseBurst(0.05, sprinting ? 480 : 340, sprinting ? 0.16 : 0.1);
    this.tone(110 + Math.random() * 25, 55, 0.045, "sine", 0.12);
  }
  playJump() {
    this.tone(190, 440, 0.14, "triangle", 0.24);
    this.noiseBurst(0.07, 900, 0.08);
  }
  playSlide() {
    this.noiseBurst(0.24, 1100, 0.2);
    this.tone(240, 95, 0.22, "sawtooth", 0.1);
  }
  playCoin(isRelic = false) {
    if (isRelic) {
      this.tone(660, 880, 0.12, "triangle", 0.26, 0);
      this.tone(880, 1320, 0.22, "sine", 0.28, 0.09);
    } else {
      this.tone(820, 1240, 0.1, "sine", 0.2);
      this.tone(1240, 1560, 0.12, "triangle", 0.16, 0.05);
    }
  }
  playCheckpoint() {
    this.tone(440, 440, 0.14, "triangle", 0.25, 0);
    this.tone(554, 554, 0.16, "triangle", 0.25, 0.08);
    this.tone(659, 880, 0.28, "sine", 0.28, 0.16);
  }
  playSwitch() {
    this.tone(320, 620, 0.12, "square", 0.2);
    this.noiseBurst(0.08, 1600, 0.15);
  }
  playTrapTrigger() {
    this.noiseBurst(0.11, 2100, 0.28);
    this.tone(480, 140, 0.14, "sawtooth", 0.26);
  }
  playExplosion() {
    this.noiseBurst(0.55, 220, 0.55);
    this.tone(130, 32, 0.48, "sawtooth", 0.42);
  }
  playHorrorSting() {
    this.tone(920, 870, 0.36, "sawtooth", 0.28);
    this.tone(975, 910, 0.38, "sawtooth", 0.24);
    this.tone(85, 42, 0.45, "triangle", 0.36);
    this.noiseBurst(0.28, 2400, 0.25);
  }
  /** Uncanny warped checkpoint chime that shatters into a ghostly sting */
  playMirageShatter() {
    this.tone(440, 311, 0.26, "triangle", 0.26, 0);
    this.tone(554, 370, 0.32, "sawtooth", 0.2, 0.05);
    this.noiseBurst(0.26, 3200, 0.28, 0.08);
    this.noiseBurst(0.18, 1800, 0.22, 0.14);
    this.tone(110, 38, 0.48, "sine", 0.34, 0.06);
  }
  /** Spectral airy whoosh when an illusory forest wall phases out */
  playIllusionDissolve() {
    this.noiseBurst(0.36, 1450, 0.2, 0);
    this.tone(620, 290, 0.34, "sine", 0.16, 0.02);
    this.tone(930, 440, 0.28, "triangle", 0.1, 0.06);
  }
  playDeath() {
    this.noiseBurst(0.42, 420, 0.45);
    this.tone(240, 45, 0.46, "sawtooth", 0.38);
    this.tone(180, 36, 0.52, "square", 0.25, 0.06);
  }
  playBossHit() {
    this.noiseBurst(0.35, 360, 0.4);
    this.tone(160, 60, 0.34, "sawtooth", 0.35);
    this.tone(520, 780, 0.18, "triangle", 0.24, 0.1);
  }
  playVictory() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, i) => {
      this.tone(n, n * 1.01, 0.26, "triangle", 0.26, i * 0.11);
    });
  }
};

// src/gameEngine.ts
import * as THREE2 from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

// src/worlds.ts
var WORLDS = [
  {
    id: 1,
    name: "Abandoned Laboratory",
    subtitle: "Bio-containment corridors and unstable test chambers",
    bossName: "EXPERIMENT ZERO",
    skyZenith: "#0c1722",
    skyHorizon: "#1d3642",
    skyGround: "#0a0f14",
    fogColor: "#162832",
    fogDensity: 0.017,
    floorTint: 8096918,
    wallTint: 4938083,
    accentColor: 2282478,
    hazardColor: 3800852,
    hemiSky: 9099504,
    hemiGround: 2634812,
    dirColor: 14677759,
    floorTexture: "metal"
  },
  {
    id: 2,
    name: "Haunted Forest",
    subtitle: "Mist-choked ravines, rotted bridges, and lurking shadows",
    bossName: "THE HOLLOW STALKER",
    skyZenith: "#091412",
    skyHorizon: "#1c332d",
    skyGround: "#080e0c",
    fogColor: "#172b26",
    fogDensity: 0.02,
    floorTint: 6057568,
    wallTint: 3753276,
    accentColor: 6220500,
    hazardColor: 10741301,
    hemiSky: 9095608,
    hemiGround: 1977122,
    dirColor: 13630184,
    floorTexture: "stone"
  },
  {
    id: 3,
    name: "Underground Prison",
    subtitle: "Rusted iron cells, crushing ceilings, and blade gantries",
    bossName: "IRON WARDEN",
    skyZenith: "#14100d",
    skyHorizon: "#33251d",
    skyGround: "#0c0908",
    fogColor: "#261d17",
    fogDensity: 0.019,
    floorTint: 8022622,
    wallTint: 5391677,
    accentColor: 16096779,
    hazardColor: 15680580,
    hemiSky: 14264446,
    hemiGround: 2892316,
    dirColor: 16768954,
    floorTexture: "metal"
  },
  {
    id: 4,
    name: "Lava Kingdom",
    subtitle: "Basalt bridges over rising magma tides and explosive vents",
    bossName: "MAGMA COLOSSUS",
    skyZenith: "#1f0b08",
    skyHorizon: "#591e12",
    skyGround: "#1a0704",
    fogColor: "#3d150d",
    fogDensity: 0.018,
    floorTint: 6376520,
    wallTint: 4337709,
    accentColor: 16739115,
    hazardColor: 16724736,
    hemiSky: 16752245,
    hemiGround: 4528656,
    dirColor: 16763042,
    floorTexture: "stone"
  },
  {
    id: 5,
    name: "Frozen Mountains",
    subtitle: "Treacherous glacial ledges, avalanches, and biting whiteout",
    bossName: "FROST REAPER",
    skyZenith: "#0d1b2e",
    skyHorizon: "#375a7f",
    skyGround: "#101d2b",
    fogColor: "#2a4563",
    fogDensity: 0.017,
    floorTint: 10404057,
    wallTint: 6455449,
    accentColor: 3718648,
    hazardColor: 6333946,
    hemiSky: 12772095,
    hemiGround: 3032412,
    dirColor: 15398655,
    floorTexture: "stone"
  },
  {
    id: 6,
    name: "Haunted Mansion",
    subtitle: "Shifting parlors, false doors, and phantom ambushes",
    bossName: "PHANTOM LORD",
    skyZenith: "#140c1f",
    skyHorizon: "#33204a",
    skyGround: "#0d0814",
    fogColor: "#261838",
    fogDensity: 0.02,
    floorTint: 7036024,
    wallTint: 4602450,
    accentColor: 12616956,
    hazardColor: 16007006,
    hemiSky: 13083629,
    hemiGround: 2628662,
    dirColor: 15785215,
    floorTexture: "stone"
  },
  {
    id: 7,
    name: "Dark City",
    subtitle: "Rain-slick rooftops, industrial crushers, and sniper lanes",
    bossName: "SYNDICATE MECH",
    skyZenith: "#0a0d17",
    skyHorizon: "#1e273d",
    skyGround: "#070910",
    fogColor: "#161d2e",
    fogDensity: 0.017,
    floorTint: 6845061,
    wallTint: 4146772,
    accentColor: 16007006,
    hazardColor: 16498468,
    hemiSky: 9480404,
    hemiGround: 1975347,
    dirColor: 14411519,
    floorTexture: "hazard"
  },
  {
    id: 8,
    name: "Impossible Dimension",
    subtitle: "Invisible bridges, spatial illusions, and reality fractures",
    bossName: "VOID ARCHITECT",
    skyZenith: "#170724",
    skyHorizon: "#4d145c",
    skyGround: "#0f0518",
    fogColor: "#330e42",
    fogDensity: 0.018,
    floorTint: 7755151,
    wallTint: 4993633,
    accentColor: 15235577,
    hazardColor: 2282478,
    hemiSky: 14982898,
    hemiGround: 2822973,
    dirColor: 16438527,
    floorTexture: "hazard"
  },
  {
    id: 9,
    name: "Monster Kingdom",
    subtitle: "Predator hunting grounds packed with mimics and chasers",
    bossName: "APEX BEHEMOTH",
    skyZenith: "#1c090d",
    skyHorizon: "#4a1820",
    skyGround: "#140608",
    fogColor: "#361117",
    fogDensity: 0.019,
    floorTint: 7688789,
    wallTint: 5059125,
    accentColor: 16478597,
    hazardColor: 16722474,
    hemiSky: 15244454,
    hemiGround: 3544602,
    dirColor: 16765398,
    floorTexture: "stone"
  },
  {
    id: 10,
    name: "The Final Nightmare",
    subtitle: "Every trap combined in the abyssal crucible of survival",
    bossName: "NIGHTMARE SOVEREIGN",
    skyZenith: "#140406",
    skyHorizon: "#420c14",
    skyGround: "#090203",
    fogColor: "#2e080e",
    fogDensity: 0.019,
    floorTint: 6047564,
    wallTint: 3680300,
    accentColor: 16726832,
    hazardColor: 16436245,
    hemiSky: 14716306,
    hemiGround: 2821650,
    dirColor: 16770244,
    floorTexture: "hazard"
  }
];
function getWorldTheme(worldId) {
  const idx = Math.max(0, Math.min(WORLDS.length - 1, worldId - 1));
  return WORLDS[idx];
}
var SKINS = [
  {
    id: "scout",
    name: "Shadow Runner",
    cost: 0,
    suitColor: 2699325,
    armorColor: 4674145,
    accentColor: 14235684,
    visorColor: 2549503,
    description: "Standard survival tactical rig."
  },
  {
    id: "hazmat",
    name: "Bio-Lab Recon",
    cost: 40,
    suitColor: 4867356,
    armorColor: 12754465,
    accentColor: 2278750,
    visorColor: 4906624,
    description: "Sealed containment suit from World 1."
  },
  {
    id: "crimson",
    name: "Blood Warden",
    cost: 90,
    suitColor: 2822678,
    armorColor: 8002596,
    accentColor: 16729402,
    visorColor: 16752394,
    description: "Forged for relentless trap gauntlets."
  },
  {
    id: "frost",
    name: "Glacier Ghost",
    cost: 150,
    suitColor: 1979725,
    armorColor: 8172502,
    accentColor: 14742270,
    visorColor: 3718648,
    description: "Thermal weave for Frozen Mountains."
  },
  {
    id: "phantom",
    name: "Void Stalker",
    cost: 240,
    suitColor: 1970987,
    armorColor: 5778563,
    accentColor: 15235577,
    visorColor: 15772668,
    description: "Phased armor from the Impossible Dimension."
  },
  {
    id: "gilded",
    name: "Nightmare Champion",
    cost: 400,
    suitColor: 1841431,
    armorColor: 13934628,
    accentColor: 16726832,
    visorColor: 16707722,
    description: "Elite golden harness for master survivors."
  }
];
var ACHIEVEMENTS = [
  { id: "first_clear", title: "First Escape", desc: "Complete Level 1", reward: 20 },
  { id: "first_death", title: "Welcome to the Trap", desc: "Die for the first time", reward: 10 },
  { id: "flawless", title: "Untouchable", desc: "Beat a level with all 3 lives intact", reward: 30 },
  { id: "boss_slayer", title: "Boss Breaker", desc: "Defeat your first World Boss", reward: 60 },
  { id: "world_5", title: "Halfway Through Hell", desc: "Reach Level 50", reward: 100 },
  { id: "collector", title: "Treasure Hunter", desc: "Accumulate 150 Coins", reward: 40 },
  { id: "daily_hero", title: "Daily Survivor", desc: "Complete a Daily Challenge", reward: 50 },
  { id: "skin_buyer", title: "Dressed to Survive", desc: "Unlock a new character skin", reward: 25 }
];

// src/storage.ts
var SAVE_KEY = "deathtrap_3lives_save_v1";
var DEFAULT_SAVE = {
  schemaVersion: 1,
  unlockedLevel: 1,
  currentLevel: 1,
  coins: 25,
  ownedSkins: ["scout"],
  equippedSkin: "scout",
  achievements: [],
  bestTimes: {},
  dailyCompletedDate: "",
  totalDeaths: 0,
  totalTrapsSurvived: 0,
  bossesDefeated: 0,
  leaderboard: [
    { name: "VEX-09", level: 10, timeSec: 48.2, mode: "campaign", date: "2026-12-20" },
    { name: "KIRA", level: 5, timeSec: 34.7, mode: "campaign", date: "2026-12-22" },
    { name: "GHOST", level: 1, timeSec: 21.4, mode: "campaign", date: "2026-12-24" }
  ],
  settings: {
    touchSensitivity: 1,
    cameraSensitivity: 1,
    showTouchControls: "auto",
    muted: false
  }
};
function todayDateKey() {
  const d = /* @__PURE__ */ new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
async function hydrateSave() {
  const raw = await loadState(SAVE_KEY, null);
  if (!raw || typeof raw !== "object") {
    return structuredClone(DEFAULT_SAVE);
  }
  const s = raw.settings && typeof raw.settings === "object" ? raw.settings : DEFAULT_SAVE.settings;
  return {
    ...structuredClone(DEFAULT_SAVE),
    ...raw,
    unlockedLevel: Number.isFinite(raw.unlockedLevel) ? Math.max(1, Math.min(100, Math.floor(raw.unlockedLevel))) : 1,
    currentLevel: Number.isFinite(raw.currentLevel) ? Math.max(1, Math.min(100, Math.floor(raw.currentLevel))) : 1,
    coins: Number.isFinite(raw.coins) ? Math.max(0, Math.floor(raw.coins)) : DEFAULT_SAVE.coins,
    ownedSkins: Array.isArray(raw.ownedSkins) && raw.ownedSkins.length > 0 ? raw.ownedSkins : ["scout"],
    equippedSkin: typeof raw.equippedSkin === "string" ? raw.equippedSkin : "scout",
    achievements: Array.isArray(raw.achievements) ? raw.achievements : [],
    bestTimes: raw.bestTimes && typeof raw.bestTimes === "object" ? raw.bestTimes : {},
    dailyCompletedDate: typeof raw.dailyCompletedDate === "string" ? raw.dailyCompletedDate : "",
    totalDeaths: Number.isFinite(raw.totalDeaths) ? Math.max(0, raw.totalDeaths) : 0,
    totalTrapsSurvived: Number.isFinite(raw.totalTrapsSurvived) ? Math.max(0, raw.totalTrapsSurvived) : 0,
    bossesDefeated: Number.isFinite(raw.bossesDefeated) ? Math.max(0, raw.bossesDefeated) : 0,
    leaderboard: Array.isArray(raw.leaderboard) ? raw.leaderboard.slice(0, 20) : structuredClone(DEFAULT_SAVE.leaderboard),
    settings: {
      touchSensitivity: Number.isFinite(s.touchSensitivity) ? Math.max(0.5, Math.min(2, s.touchSensitivity)) : 1,
      cameraSensitivity: Number.isFinite(s.cameraSensitivity) ? Math.max(0.5, Math.min(2, s.cameraSensitivity)) : 1,
      showTouchControls: s.showTouchControls === "on" || s.showTouchControls === "off" ? s.showTouchControls : "auto",
      muted: Boolean(s.muted)
    }
  };
}
async function persistSave(data) {
  await saveState(SAVE_KEY, data);
}
function bindAutoSave(getSave) {
  return registerAutoSave(() => ({ [SAVE_KEY]: getSave() }), { intervalMs: 12e3 });
}
function grantAchievement(data, id) {
  if (data.achievements.includes(id)) return null;
  const def = ACHIEVEMENTS.find((a) => a.id === id);
  if (!def) return null;
  data.achievements.push(id);
  data.coins += def.reward;
  return `ACHIEVEMENT: ${def.title} (+${def.reward} COINS)`;
}
function recordLeaderboard(data, level, timeSec, mode) {
  const entry = {
    name: "YOU",
    level,
    timeSec: Math.round(timeSec * 10) / 10,
    mode,
    date: todayDateKey()
  };
  data.leaderboard.push(entry);
  data.leaderboard.sort((a, b) => {
    if (b.level !== a.level) return b.level - a.level;
    return a.timeSec - b.timeSec;
  });
  if (data.leaderboard.length > 15) {
    data.leaderboard.length = 15;
  }
}

// src/levelGenerator.ts
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = a + 1831565813 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
var ALL_TRAPS = [
  "collapsing_floor",
  "hidden_spikes",
  "fake_platform",
  "swinging_blade",
  "exploding_barrel",
  "disappearing_door",
  "rolling_boulder",
  "fake_chest",
  "invisible_platform",
  "falling_ceiling",
  "moving_wall",
  "pitfall_hole"
];
var ALL_ENEMIES = ["stalker", "chaser", "ambusher", "mimic", "learner"];
function generateLevel(levelNumber, mode = "campaign") {
  const clampedLevel = Math.max(1, Math.min(100, Math.floor(levelNumber)));
  const isDaily = mode === "daily";
  const isMp = mode === "multiplayer";
  const seed = isDaily ? hashString(`DAILY_${todayDateKey()}`) : isMp ? hashString(`MP_RACE_${clampedLevel}`) : hashString(`DT3L_LVL_${clampedLevel}_W${Math.ceil(clampedLevel / 10)}`);
  const rand = mulberry32(seed);
  const worldId = isDaily ? Math.floor(rand() * 10) + 1 : Math.ceil(clampedLevel / 10);
  const stageInWorld = isDaily ? 7 : (clampedLevel - 1) % 10 + 1;
  const theme = getWorldTheme(worldId);
  const isBoss = !isDaily && !isMp && stageInWorld === 10;
  const diff = isDaily ? 0.55 : isMp ? 0.45 : (clampedLevel - 1) / 99;
  const laneWidth = isMp ? 10 : Math.max(6.4, 8.2 - diff * 1.4);
  const platforms = [];
  const traps = [];
  const enemies = [];
  const checkpoints = [];
  const fakeCheckpoints = [];
  const illusoryWalls = [];
  const coins = [];
  const surprises = [];
  const isHauntedForest = worldId === 2;
  let cursorZ = 0;
  let platId = 0;
  let trapId = 0;
  let enemyId = 0;
  let coinId = 0;
  let cpIdx = 0;
  let fakeCpId = 0;
  let illusoryWallId = 0;
  const addPlat = (x, y, z, w, h, d, kind = "solid", color) => {
    platforms.push({ id: `p_${platId++}`, x, y, z, w, h, d, kind, color });
  };
  addPlat(0, -0.5, 0, laneWidth, 1, 14, "solid");
  addPlat(-laneWidth * 0.5 - 0.6, 2, -4, 1, 5, 1, "wall");
  addPlat(laneWidth * 0.5 + 0.6, 2, -4, 1, 5, 1, "wall");
  coins.push({ id: `c_${coinId++}`, x: 0, y: 1, z: -4, value: 1 });
  coins.push({ id: `c_${coinId++}`, x: 0, y: 1, z: -6.5, value: 1 });
  cursorZ = -7;
  const segmentCount = isBoss ? 5 : isMp ? 6 : Math.min(10, 5 + Math.floor(worldId * 0.4) + (stageInWorld > 5 ? 1 : 0));
  const maxTrapIndex = Math.min(ALL_TRAPS.length, 4 + Math.floor((clampedLevel - 1) * 0.5) + worldId);
  const availableTraps = ALL_TRAPS.slice(0, maxTrapIndex);
  let lastTrap = null;
  for (let seg = 0; seg < segmentCount; seg++) {
    let chosenTrap;
    if (clampedLevel === 1 && seg === 0) {
      chosenTrap = "collapsing_floor";
    } else if (clampedLevel === 1 && seg === 1) {
      chosenTrap = "swinging_blade";
    } else if (clampedLevel === 1 && seg === 2) {
      chosenTrap = "hidden_spikes";
    } else if (clampedLevel === 1 && seg === 3) {
      chosenTrap = "fake_chest";
    } else if (clampedLevel === 1 && seg === 4) {
      chosenTrap = "rolling_boulder";
    } else {
      let guard = 0;
      do {
        chosenTrap = availableTraps[Math.floor(rand() * availableTraps.length)];
        guard++;
      } while (chosenTrap === lastTrap && guard < 6);
    }
    lastTrap = chosenTrap;
    const segDepth = 16;
    const segCenterZ = cursorZ - segDepth * 0.5;
    switch (chosenTrap) {
      case "collapsing_floor": {
        addPlat(0, -0.5, cursorZ - 2, laneWidth, 1, 4, "solid");
        for (let r = 0; r < 3; r++) {
          const rz = cursorZ - 5.5 - r * 3.4;
          addPlat(-laneWidth * 0.25, -0.5, rz, laneWidth * 0.46, 0.8, 3, "collapsing");
          addPlat(laneWidth * 0.25, -0.5, rz, laneWidth * 0.46, 0.8, 3, "collapsing");
          if (r === 1) coins.push({ id: `c_${coinId++}`, x: (rand() > 0.5 ? 1 : -1) * 1.4, y: 1.2, z: rz, value: 2 });
        }
        addPlat(0, -0.5, cursorZ - segDepth + 1, laneWidth, 1, 2.5, "solid");
        break;
      }
      case "fake_platform": {
        addPlat(0, -0.5, cursorZ - 1.5, laneWidth, 1, 3, "solid");
        const safeLeft = rand() > 0.5;
        const leftKind = safeLeft ? "solid" : "fake";
        const rightKind = safeLeft ? "fake" : "solid";
        addPlat(-laneWidth * 0.26, -0.5, segCenterZ, laneWidth * 0.42, 0.8, 10, leftKind);
        addPlat(laneWidth * 0.26, -0.5, segCenterZ, laneWidth * 0.42, 0.8, 10, rightKind);
        coins.push({ id: `c_${coinId++}`, x: (safeLeft ? -1 : 1) * laneWidth * 0.26, y: 1.1, z: segCenterZ, value: 2 });
        addPlat(0, -0.5, cursorZ - segDepth + 1.5, laneWidth, 1, 3, "solid");
        break;
      }
      case "invisible_platform": {
        addPlat(0, -0.5, cursorZ - 2, laneWidth, 1, 4, "solid");
        for (let i = 0; i < 3; i++) {
          const ix = (i % 2 === 0 ? -1 : 1) * 1.6;
          const iz = cursorZ - 5.8 - i * 3.2;
          addPlat(ix, -0.45, iz, 2.8, 0.5, 2.6, "invisible");
          coins.push({ id: `c_${coinId++}`, x: ix, y: 1.1, z: iz, value: 2 });
        }
        addPlat(0, -0.5, cursorZ - segDepth + 1.5, laneWidth, 1, 3, "solid");
        break;
      }
      case "pitfall_hole": {
        addPlat(0, -0.5, cursorZ - 2.5, laneWidth, 1, 5, "solid");
        addPlat(0, -0.5, segCenterZ, laneWidth, 0.7, 5.2, "pitfall");
        addPlat(0, -0.5, cursorZ - segDepth + 2.5, laneWidth, 1, 5.8, "solid");
        coins.push({ id: `c_${coinId++}`, x: 0, y: 2.1, z: segCenterZ, value: 3 });
        break;
      }
      case "swinging_blade": {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        traps.push({
          id: `t_${trapId++}`,
          type: "swinging_blade",
          x: 0,
          y: 4.8,
          z: cursorZ - 5.5,
          w: laneWidth,
          speed: 1.9 + diff * 1.3,
          phase: rand() * Math.PI * 2
        });
        traps.push({
          id: `t_${trapId++}`,
          type: "swinging_blade",
          x: 0,
          y: 4.8,
          z: cursorZ - 11.5,
          w: laneWidth,
          speed: 2.1 + diff * 1.4,
          phase: rand() * Math.PI * 2 + 1.5
        });
        coins.push({ id: `c_${coinId++}`, x: 0, y: 1, z: segCenterZ, value: 2 });
        break;
      }
      case "hidden_spikes": {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        if (seg !== 2) {
          addPlat(-laneWidth * 0.5 - 0.5, 1.5, segCenterZ, 1, 4, segDepth, "wall");
          addPlat(laneWidth * 0.5 + 0.5, 1.5, segCenterZ, 1, 4, segDepth, "wall");
        }
        for (let k = 0; k < 3; k++) {
          traps.push({
            id: `t_${trapId++}`,
            type: "hidden_spikes",
            x: (k % 2 === 0 ? -1 : 1) * (laneWidth * 0.22),
            y: 0,
            z: cursorZ - 4 - k * 4,
            w: laneWidth * 0.44,
            d: 2,
            speed: 1.8 + diff * 1,
            phase: k * 1.3
          });
        }
        break;
      }
      case "exploding_barrel": {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        for (let b = 0; b < 3; b++) {
          const bx = (b - 1) * (laneWidth * 0.26);
          const bz = cursorZ - 4.5 - b * 3.5;
          traps.push({
            id: `t_${trapId++}`,
            type: "exploding_barrel",
            x: bx,
            y: 0,
            z: bz
          });
        }
        coins.push({ id: `c_${coinId++}`, x: 0, y: 1.1, z: cursorZ - 13, value: 2 });
        break;
      }
      case "disappearing_door": {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        traps.push({
          id: `t_${trapId++}`,
          type: "disappearing_door",
          x: 0,
          y: 0,
          z: segCenterZ,
          w: laneWidth,
          h: 3.6,
          speed: 1.4 + diff * 0.9,
          phase: rand() * Math.PI
        });
        break;
      }
      case "rolling_boulder": {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        const laneX = (rand() > 0.5 ? 1 : -1) * (laneWidth * 0.16);
        traps.push({
          id: `t_${trapId++}`,
          type: "rolling_boulder",
          x: laneX,
          y: 1.45,
          z: cursorZ - segDepth - 2,
          speed: 9.5 + diff * 4.5,
          triggerZ: cursorZ - 2.5
        });
        coins.push({ id: `c_${coinId++}`, x: -laneX, y: 1, z: segCenterZ, value: 3 });
        break;
      }
      case "fake_chest": {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        const realLeft = rand() > 0.5;
        traps.push({
          id: `t_${trapId++}`,
          type: "fake_chest",
          x: -laneWidth * 0.28,
          y: 0,
          z: segCenterZ,
          isReward: realLeft
        });
        traps.push({
          id: `t_${trapId++}`,
          type: "fake_chest",
          x: laneWidth * 0.28,
          y: 0,
          z: segCenterZ,
          isReward: !realLeft
        });
        break;
      }
      case "falling_ceiling": {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        traps.push({
          id: `t_${trapId++}`,
          type: "falling_ceiling",
          x: 0,
          y: 4.5,
          z: cursorZ - 6,
          w: laneWidth * 0.85,
          d: 3.8,
          speed: 1.7 + diff * 1.1,
          phase: 0
        });
        traps.push({
          id: `t_${trapId++}`,
          type: "falling_ceiling",
          x: 0,
          y: 4.5,
          z: cursorZ - 12,
          w: laneWidth * 0.85,
          d: 3.8,
          speed: 1.7 + diff * 1.1,
          phase: Math.PI
        });
        break;
      }
      case "moving_wall": {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        traps.push({
          id: `t_${trapId++}`,
          type: "moving_wall",
          x: -laneWidth * 0.45,
          y: 1.5,
          z: cursorZ - 6,
          w: laneWidth * 0.46,
          h: 3,
          d: 2.6,
          speed: 2 + diff * 1.2,
          phase: 0
        });
        traps.push({
          id: `t_${trapId++}`,
          type: "moving_wall",
          x: laneWidth * 0.45,
          y: 1.5,
          z: cursorZ - 11.5,
          w: laneWidth * 0.46,
          h: 3,
          d: 2.6,
          speed: 2 + diff * 1.2,
          phase: Math.PI
        });
        break;
      }
      default: {
        addPlat(0, -0.5, segCenterZ, laneWidth, 1, segDepth, "solid");
        break;
      }
    }
    const shouldSpawnEnemy = seg >= 1 && (seg % 2 === 1 || rand() < 0.35 + diff * 0.45);
    if (shouldSpawnEnemy && chosenTrap !== "collapsing_floor" && chosenTrap !== "invisible_platform" && chosenTrap !== "fake_platform") {
      const eType = ALL_ENEMIES[(worldId + seg + Math.floor(rand() * 3)) % ALL_ENEMIES.length];
      enemies.push({
        id: `e_${enemyId++}`,
        type: eType,
        x: (rand() - 0.5) * (laneWidth * 0.5),
        y: 0,
        z: segCenterZ - 1.5,
        patrolWidth: laneWidth * 0.38,
        speed: 3 + diff * 2.6,
        triggerZ: cursorZ - 2
      });
    }
    if (seg === 2) {
      const side = rand() > 0.5 ? 1 : -1;
      const rx = side * (laneWidth * 0.5 + 2.4);
      addPlat(rx, -0.5, segCenterZ, 4, 1, 4.5, "solid");
      coins.push({ id: `c_${coinId++}`, x: rx, y: 1.2, z: segCenterZ, value: 10, isRelic: true });
      if (isHauntedForest) {
        coins.push({ id: `c_${coinId++}`, x: rx, y: 1, z: segCenterZ + 1.2, value: 2 });
        coins.push({ id: `c_${coinId++}`, x: rx, y: 1, z: segCenterZ - 1.2, value: 2 });
        illusoryWalls.push({
          id: `iw_${illusoryWallId++}`,
          x: side * (laneWidth * 0.5 + 0.32),
          y: 1.8,
          z: segCenterZ,
          w: 0.7,
          h: 3.6,
          d: 4.5,
          behavior: "pass_through",
          revealMessage: "ILLUSORY WALL! SECRET ALCOVE REVEALED!"
        });
      }
    }
    if (isHauntedForest && (seg === 1 || seg === 4 && segmentCount >= 5)) {
      const wallZ = segCenterZ + 1.8;
      addPlat(-laneWidth * 0.5 - 0.55, 1.9, wallZ, 1, 3.8, 1.1, "wall");
      addPlat(laneWidth * 0.5 + 0.55, 1.9, wallZ, 1, 3.8, 1.1, "wall");
      let linkedEnemyId;
      if (seg === 1 && stageInWorld % 2 === 0 && chosenTrap !== "collapsing_floor" && chosenTrap !== "fake_platform" && chosenTrap !== "invisible_platform") {
        linkedEnemyId = `e_${enemyId++}`;
        enemies.push({
          id: linkedEnemyId,
          type: "stalker",
          x: (rand() > 0.5 ? 1 : -1) * 1.3,
          y: 0,
          z: wallZ - 6.2,
          patrolWidth: laneWidth * 0.34,
          speed: 3.1 + diff * 1.8,
          triggerZ: wallZ,
          dormantUntilTriggered: true
        });
      } else {
        coins.push({ id: `c_${coinId++}`, x: -1.1, y: 1.1, z: wallZ - 2.2, value: 2 });
        coins.push({ id: `c_${coinId++}`, x: 0, y: 1.2, z: wallZ - 2.6, value: 3 });
        coins.push({ id: `c_${coinId++}`, x: 1.1, y: 1.1, z: wallZ - 2.2, value: 2 });
      }
      illusoryWalls.push({
        id: `iw_${illusoryWallId++}`,
        x: 0,
        y: 1.9,
        z: wallZ,
        w: laneWidth + 0.2,
        h: 3.8,
        d: 0.85,
        behavior: "blocking_dissolve",
        revealMessage: linkedEnemyId ? "ILLUSORY BARRIER DISSOLVES \u2014 STALKER AHEAD!" : "A PHANTOM WALL! HIDDEN PATH UNVEILED!",
        linkedEnemyId
      });
    }
    if (seg === 1 && (clampedLevel >= 2 || isDaily)) {
      surprises.push({
        id: `s_sil_${seg}`,
        type: "eerie_silence",
        triggerZ: cursorZ - 2,
        message: "TOO QUIET... STAY ALERT!"
      });
    } else if (seg === 3 && rand() < 0.65) {
      surprises.push({
        id: `s_fake_${seg}`,
        type: "fake_scare",
        triggerZ: cursorZ - 3,
        message: "PHANTOM DECOY! KEEP MOVING!"
      });
    }
    cursorZ -= segDepth;
    if (isHauntedForest && (seg === 0 || seg === 2 && segmentCount >= 5 && stageInWorld >= 2)) {
      const fcpDepth = 7.5;
      const fcpZ = cursorZ - fcpDepth * 0.5;
      addPlat(0, -0.5, fcpZ, laneWidth + 1.4, 1, fcpDepth, "solid");
      const isFirstDecoy = seg === 0;
      const outcomeRoll = (stageInWorld + (isFirstDecoy ? 0 : 1)) % 3;
      const outcome = outcomeRoll === 1 ? "ambush" : outcomeRoll === 2 ? "spikes" : "mirage";
      const tint = (stageInWorld + (isFirstDecoy ? 0 : 1)) % 2 === 0 ? "violet" : "sickly_green";
      let linkedEnemyId;
      let linkedTrapId;
      let message = "A MIRAGE... THAT CHECKPOINT WAS NEVER REAL!";
      if (outcome === "ambush") {
        linkedEnemyId = `e_${enemyId++}`;
        enemies.push({
          id: linkedEnemyId,
          type: "stalker",
          x: (rand() > 0.5 ? 1 : -1) * 1.4,
          y: 0,
          z: fcpZ - 6.8,
          patrolWidth: laneWidth * 0.35,
          speed: 3 + diff * 1.6,
          triggerZ: fcpZ,
          dormantUntilTriggered: true
        });
        message = "A MIRAGE... SOMETHING STIRS IN THE MIST!";
      } else if (outcome === "spikes") {
        linkedTrapId = `t_${trapId++}`;
        traps.push({
          id: linkedTrapId,
          type: "hidden_spikes",
          x: 0,
          y: 0,
          z: fcpZ - 2.6,
          w: laneWidth * 0.5,
          d: 1.9,
          speed: 1.7 + diff * 0.8,
          phase: -Math.PI * 0.5,
          // Starts retracted so player has fair reaction time
          dormantUntilTriggered: true
        });
        message = "A MIRAGE... SPIKES RISING AHEAD!";
      }
      fakeCheckpoints.push({
        id: `fcp_${fakeCpId++}`,
        x: 0,
        y: 0,
        z: fcpZ,
        outcome,
        message,
        tint,
        linkedEnemyId,
        linkedTrapId
      });
      cursorZ -= fcpDepth;
    }
    if ((seg === 1 || seg === 3 || seg === 6) && seg < segmentCount - 1) {
      cpIdx++;
      const cpZ = cursorZ - 4;
      addPlat(0, -0.5, cpZ, laneWidth + 1.5, 1, 8, "solid");
      const needsSwitch = cpIdx === 2 || clampedLevel >= 3 && cpIdx % 2 === 0;
      const cpDef = {
        id: `cp_${cpIdx}`,
        index: cpIdx,
        x: 0,
        y: 0,
        z: cpZ,
        requiresSwitch: needsSwitch,
        switchPos: needsSwitch ? { x: laneWidth * 0.35, y: 0, z: cpZ + 1.8 } : void 0
      };
      checkpoints.push(cpDef);
      cursorZ -= 8;
    }
  }
  const hasFakeExit = !isBoss && !isMp && (clampedLevel >= 3 && (clampedLevel % 3 === 0 || isDaily));
  let fakeGoal;
  if (hasFakeExit) {
    const fakeZ = cursorZ - 5;
    addPlat(0, -0.5, fakeZ, laneWidth, 1, 10, "solid");
    fakeGoal = { x: 0, y: 0, z: fakeZ };
    surprises.push({
      id: "s_fake_exit",
      type: "fake_exit",
      triggerZ: fakeZ + 2.2,
      message: "FAKE EXIT! SURVIVE ONE LAST GAUNTLET!"
    });
    cursorZ -= 10;
    const finalBridgeZ = cursorZ - 8;
    addPlat(0, -0.5, finalBridgeZ, laneWidth, 1, 16, "solid");
    traps.push({
      id: `t_${trapId++}`,
      type: "swinging_blade",
      x: 0,
      y: 4.8,
      z: finalBridgeZ + 2,
      w: laneWidth,
      speed: 2.5 + diff * 1.1,
      phase: 0
    });
    cursorZ -= 16;
  }
  let boss;
  let goal;
  if (isBoss) {
    cpIdx++;
    addPlat(0, -0.5, cursorZ - 3.5, laneWidth, 1, 7, "solid");
    checkpoints.push({ id: `cp_${cpIdx}`, index: cpIdx, x: 0, y: 0, z: cursorZ - 3.5 });
    cursorZ -= 7;
    const arenaD = 26;
    const arenaW = 16;
    const arenaZ = cursorZ - arenaD * 0.5;
    addPlat(0, -0.5, arenaZ, arenaW, 1, arenaD, "solid");
    boss = {
      name: theme.bossName,
      x: 0,
      y: 0,
      z: arenaZ - 6,
      switches: [
        { id: "bsw_1", x: -5.5, y: 0, z: arenaZ + 5 },
        { id: "bsw_2", x: 5.5, y: 0, z: arenaZ + 5 },
        { id: "bsw_3", x: 0, y: 0, z: arenaZ - 10 }
      ]
    };
    goal = { x: 0, y: 0, z: arenaZ - 11.5 };
    cursorZ -= arenaD;
  } else {
    const goalZ = cursorZ - 6;
    addPlat(0, -0.5, goalZ, laneWidth + 2, 1, 12, "solid");
    goal = { x: 0, y: 0, z: goalZ - 2 };
    cursorZ -= 12;
  }
  const hasLavaFlood = worldId === 4 || worldId === 10 || clampedLevel >= 15 && clampedLevel % 7 === 0;
  return {
    levelNumber: clampedLevel,
    worldId,
    stageInWorld,
    title: isDaily ? `DAILY CHALLENGE \u2022 ${theme.name}` : isMp ? `2P RACE \u2022 ${theme.name}` : isBoss ? `W${worldId}-L10 \u2022 BOSS: ${theme.bossName}` : `W${worldId}-L${stageInWorld} \u2022 ${theme.name}`,
    isBoss,
    hasLavaFlood,
    hasFakeExit,
    length: Math.abs(cursorZ),
    spawn: { x: 0, y: 0.2, z: 3 },
    goal,
    fakeGoal,
    platforms,
    traps,
    enemies,
    checkpoints,
    fakeCheckpoints,
    illusoryWalls,
    coins,
    surprises,
    boss
  };
}

// src/shaderWarmup.ts
import * as THREE from "three";
async function warmupShaders({
  renderer,
  scene,
  camera,
  deferredObjects = [],
  textures = []
}) {
  const savedState = [];
  const liveVisibleLights = /* @__PURE__ */ new Set();
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE.Light) liveVisibleLights.add(obj);
  });
  const stagingGroup = new THREE.Group();
  stagingGroup.name = "_ShaderWarmupStaging";
  for (const obj of deferredObjects) {
    if (!obj.parent) stagingGroup.add(obj);
  }
  if (stagingGroup.children.length > 0) scene.add(stagingGroup);
  try {
    scene.traverse((obj) => {
      if (obj instanceof THREE.Light) {
        if (obj.visible && !liveVisibleLights.has(obj)) {
          savedState.push({
            obj,
            visible: obj.visible,
            frustumCulled: obj.frustumCulled
          });
          obj.visible = false;
        }
        return;
      }
      if (obj instanceof THREE.Camera) return;
      if (!obj.visible || obj.frustumCulled) {
        savedState.push({
          obj,
          visible: obj.visible,
          frustumCulled: obj.frustumCulled
        });
        obj.visible = true;
        obj.frustumCulled = false;
      }
    });
    for (const tex of textures) renderer.initTexture(tex);
    await renderer.compileAsync(scene, camera);
    renderer.render(scene, camera);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const entry of savedState) {
      entry.obj.visible = entry.visible;
      entry.obj.frustumCulled = entry.frustumCulled;
    }
    if (stagingGroup.parent) {
      for (const child of [...stagingGroup.children]) stagingGroup.remove(child);
      scene.remove(stagingGroup);
    }
  }
}

// src/gameEngine.ts
var FIXED_DT = 1 / 60;
var GRAVITY = -26;
var JUMP_VEL = 11.4;
var WALK_SPEED = 7.4;
var RUN_SPEED = 11;
var SLIDE_SPEED = 12.2;
var GameEngine = class {
  canvas;
  renderer;
  scene;
  camera;
  timer;
  sound;
  cb;
  save;
  // Lighting (constant light count for zero shader recompiles!)
  hemiLight;
  dirLight;
  rimLight;
  pooledLightA;
  pooledLightB;
  skyMat;
  skyMesh;
  fog;
  // Loaded templates & textures
  models = {};
  textures = {};
  contactShadowMat;
  // World & Level state
  levelGroup = new THREE2.Group();
  currentLevelDef;
  screen = "title";
  mode = "campaign";
  currentLevelNum = 1;
  elapsed = 0;
  runCoins = 0;
  levelDeaths = 0;
  activeCheckpointIdx = 0;
  activeRespawn = { x: 0, y: 0.4, z: 3 };
  platforms = [];
  traps = [];
  enemies = [];
  checkpoints = [];
  fakeCheckpoints = [];
  illusoryWalls = [];
  coins = [];
  surprisesTriggered = /* @__PURE__ */ new Set();
  boss = null;
  goalMesh = null;
  fakeGoalMesh = null;
  fakeGoalBroken = false;
  lavaMesh = null;
  lavaY = -6;
  // Players
  p1;
  p2 = null;
  dodgeBiasSum = 0;
  // For pattern-learning enemy
  // Particles pool
  particles = [];
  particleGeo = new THREE2.BoxGeometry(0.18, 0.18, 0.18);
  // Camera FX
  camShake = 0;
  camZoomOffset = 0;
  camTarget = new THREE2.Vector3(0, 1.5, 0);
  titleAngle = 0;
  // Input state
  keys = /* @__PURE__ */ new Set();
  p1Input = {
    moveX: 0,
    moveZ: 0,
    jump: false,
    jumpJustPressed: false,
    run: false,
    slide: false,
    interact: false,
    interactJustPressed: false
  };
  p2Input = {
    moveX: 0,
    moveZ: 0,
    jump: false,
    jumpJustPressed: false,
    run: false,
    slide: false,
    interact: false,
    interactJustPressed: false
  };
  touchInput = {
    moveX: 0,
    moveZ: 0,
    jump: false,
    run: false,
    slide: false,
    interact: false
  };
  prevTouchJump = false;
  prevTouchInteract = false;
  // Loop
  rafId = 0;
  accumulator = 0;
  disposed = false;
  constructor(canvas, sound, save, cb) {
    this.canvas = canvas;
    this.sound = sound;
    this.save = save;
    this.cb = cb;
    this.renderer = new THREE2.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE2.SRGBColorSpace;
    this.renderer.toneMapping = THREE2.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.22;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE2.PCFShadowMap;
    this.scene = new THREE2.Scene();
    this.fog = new THREE2.FogExp2("#162832", 0.015);
    this.scene.fog = this.fog;
    this.camera = new THREE2.PerspectiveCamera(58, window.innerWidth / Math.max(1, window.innerHeight), 0.1, 220);
    this.camera.position.set(0, 5.5, 11);
    this.timer = new THREE2.Timer();
    this.skyMat = new THREE2.ShaderMaterial({
      side: THREE2.BackSide,
      depthWrite: false,
      uniforms: {
        uZenith: { value: new THREE2.Color("#0c1722") },
        uHorizon: { value: new THREE2.Color("#1d3642") },
        uGround: { value: new THREE2.Color("#0a0f14") }
      },
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldDir = normalize(mat3(modelMatrix) * position);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 uZenith;
        uniform vec3 uHorizon;
        uniform vec3 uGround;
        varying vec3 vWorldDir;
        void main() {
          float h = clamp(vWorldDir.y, -1.0, 1.0);
          vec3 col = h >= 0.0
            ? mix(uHorizon, uZenith, pow(max(h, 1e-4), 0.55))
            : mix(uHorizon, uGround, pow(max(-h, 1e-4), 0.45));
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `
    });
    this.skyMesh = new THREE2.Mesh(new THREE2.SphereGeometry(140, 20, 14), this.skyMat);
    this.scene.add(this.skyMesh);
    this.contactShadowMat = new THREE2.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      uniforms: { uOpacity: { value: 0.52 } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uOpacity;
        varying vec2 vUv;
        void main() {
          float d = length(vUv - 0.5) * 2.0;
          float alpha = (1.0 - smoothstep(0.15, 1.0, d)) * uOpacity;
          gl_FragColor = vec4(0.02, 0.02, 0.05, alpha);
        }
      `
    });
    this.hemiLight = new THREE2.HemisphereLight(9099504, 2634812, 1.8);
    this.scene.add(this.hemiLight);
    this.dirLight = new THREE2.DirectionalLight(14677759, 2.9);
    this.dirLight.position.set(14, 24, 16);
    this.dirLight.castShadow = true;
    const isMobile = window.matchMedia("(pointer: coarse)").matches;
    const shadowRes = isMobile ? 1024 : 1536;
    this.dirLight.shadow.mapSize.set(shadowRes, shadowRes);
    this.dirLight.shadow.camera.near = 2;
    this.dirLight.shadow.camera.far = 70;
    this.dirLight.shadow.camera.left = -22;
    this.dirLight.shadow.camera.right = 22;
    this.dirLight.shadow.camera.top = 22;
    this.dirLight.shadow.camera.bottom = -22;
    this.dirLight.shadow.bias = -8e-4;
    this.scene.add(this.dirLight);
    this.scene.add(this.dirLight.target);
    this.rimLight = new THREE2.DirectionalLight(16739154, 0.95);
    this.rimLight.position.set(-14, 10, -18);
    this.scene.add(this.rimLight);
    this.pooledLightA = new THREE2.PointLight(16729402, 0, 18, 1.6);
    this.pooledLightB = new THREE2.PointLight(3718648, 0, 18, 1.6);
    this.scene.add(this.pooledLightA);
    this.scene.add(this.pooledLightB);
    this.scene.add(this.levelGroup);
    this.bindEvents();
  }
  async init(onProgress) {
    onProgress?.(20, "Loading PBR surface textures...");
    const texLoader = new THREE2.TextureLoader();
    const loadTex = (url) => new Promise((resolve) => {
      texLoader.load(
        url,
        (t) => {
          t.colorSpace = THREE2.SRGBColorSpace;
          t.wrapS = THREE2.RepeatWrapping;
          t.wrapT = THREE2.RepeatWrapping;
          t.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
          resolve(t);
        },
        void 0,
        () => resolve(new THREE2.Texture())
      );
    });
    const [tMetal, tStone, tHazard] = await Promise.all([
      loadTex("assets/textures/gritty_metal_floor.png"),
      loadTex("assets/textures/gritty_stone_wall.png"),
      loadTex("assets/textures/hazard_stripe.png")
    ]);
    this.textures = { metal: tMetal, stone: tStone, hazard: tHazard };
    onProgress?.(55, "Loading 3D survivor & monster rigs...");
    const gltfLoader = new GLTFLoader();
    const loadGlb = (url) => new Promise((resolve) => {
      gltfLoader.load(
        url,
        (g) => {
          g.scene.traverse((obj) => {
            if (obj instanceof THREE2.Mesh) {
              obj.castShadow = true;
              obj.receiveShadow = true;
            }
          });
          resolve(g.scene);
        },
        void 0,
        () => resolve(new THREE2.Group())
      );
    });
    const [adv, mon, boss, chest, cp] = await Promise.all([
      loadGlb("assets/models/adventurer.glb"),
      loadGlb("assets/models/monster.glb"),
      loadGlb("assets/models/boss.glb"),
      loadGlb("assets/models/chest.glb"),
      loadGlb("assets/models/checkpoint.glb")
    ]);
    this.models = { adventurer: adv, monster: mon, boss, chest, checkpoint: cp };
    onProgress?.(80, "Constructing World 1 & compiling shaders...");
    this.buildLevel(this.save.currentLevel || 1, "campaign", true);
    await warmupShaders({
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      textures: [tMetal, tStone, tHazard]
    });
    onProgress?.(100, "Ready.");
    this.registerWindowHandle();
    this.startLoop();
  }
  registerWindowHandle() {
    window.game = {
      state: {
        screen: this.screen,
        mode: this.mode,
        level: this.currentLevelNum,
        world: this.currentLevelDef?.worldId ?? 1,
        score: this.save.coins,
        coins: this.save.coins,
        lives: this.p1?.lives ?? 3,
        checkpointIndex: this.activeCheckpointIdx,
        elapsed: this.elapsed,
        deaths: this.levelDeaths,
        player: {
          x: this.p1?.x ?? 0,
          y: this.p1?.y ?? 0,
          z: this.p1?.z ?? 0,
          grounded: this.p1?.grounded ?? true,
          sliding: this.p1?.sliding ?? false
        },
        bossHp: this.boss?.hp,
        fakeCheckpointsCount: this.fakeCheckpoints.length,
        fakeCheckpointsTriggered: this.fakeCheckpoints.filter((f) => f.triggered).length,
        illusoryWallsCount: this.illusoryWalls.length,
        illusoryWallsRevealed: this.illusoryWalls.filter((w) => w.revealed).length
      },
      sim: (seconds) => {
        const steps = Math.max(1, Math.round(seconds / FIXED_DT));
        for (let i = 0; i < steps; i++) {
          this.stepSimulation(FIXED_DT);
        }
        this.syncWindowState();
      },
      pause: () => {
        if (this.screen === "playing") {
          this.screen = "paused";
          this.syncWindowState();
        }
      },
      resume: () => {
        if (this.screen === "paused") {
          this.screen = "playing";
          this.syncWindowState();
        }
      },
      startLevel: (levelNum, mode = "campaign") => {
        this.startLevel(levelNum, mode);
      },
      teleportToCheckpoint: () => {
        const nextCp = this.checkpoints.find((c) => !c.activated) ?? this.checkpoints[0];
        if (nextCp && this.p1) {
          this.p1.x = nextCp.x;
          this.p1.y = nextCp.y + 0.5;
          this.p1.z = nextCp.z;
          this.syncWindowState();
        }
      },
      teleportToFakeCheckpoint: () => {
        const nextFcp = this.fakeCheckpoints.find((f) => !f.triggered) ?? this.fakeCheckpoints[0];
        if (nextFcp && this.p1) {
          this.p1.x = nextFcp.x;
          this.p1.y = nextFcp.y + 0.3;
          this.p1.z = nextFcp.z + 3.2;
          this.p1.vx = 0;
          this.p1.vy = 0;
          this.p1.vz = 0;
          this.p1.group.position.set(this.p1.x, this.p1.y, this.p1.z);
          this.updateCamera(0.016, true);
          this.syncWindowState();
        }
      },
      teleportToIllusoryWall: () => {
        const nextWall = this.illusoryWalls.find((w) => !w.revealed) ?? this.illusoryWalls[0];
        if (nextWall && this.p1) {
          this.p1.x = nextWall.behavior === "pass_through" ? 0 : nextWall.x;
          this.p1.y = 0.3;
          this.p1.z = nextWall.z + 5.2;
          this.p1.vx = 0;
          this.p1.vy = 0;
          this.p1.vz = 0;
          this.p1.group.position.set(this.p1.x, this.p1.y, this.p1.z);
          this.updateCamera(0.016, true);
          this.syncWindowState();
        }
      },
      teleportToGoal: () => {
        if (this.currentLevelDef && this.p1) {
          if (this.boss) {
            this.boss.hp = 0;
            this.boss.group.visible = false;
          }
          this.p1.x = this.currentLevelDef.goal.x;
          this.p1.y = this.currentLevelDef.goal.y + 0.5;
          this.p1.z = this.currentLevelDef.goal.z;
          this.syncWindowState();
        }
      },
      triggerDeath: () => {
        if (this.p1 && this.p1.alive) this.killPlayer(this.p1, "TEST TRAP");
      }
    };
  }
  syncWindowState() {
    if (!window.game) return;
    window.game.state.screen = this.screen;
    window.game.state.mode = this.mode;
    window.game.state.level = this.currentLevelNum;
    window.game.state.world = this.currentLevelDef?.worldId ?? 1;
    window.game.state.score = this.save.coins;
    window.game.state.coins = this.save.coins;
    window.game.state.lives = this.p1?.lives ?? 3;
    window.game.state.checkpointIndex = this.activeCheckpointIdx;
    window.game.state.elapsed = Math.round(this.elapsed * 100) / 100;
    window.game.state.deaths = this.levelDeaths;
    window.game.state.player = {
      x: Math.round((this.p1?.x ?? 0) * 100) / 100,
      y: Math.round((this.p1?.y ?? 0) * 100) / 100,
      z: Math.round((this.p1?.z ?? 0) * 100) / 100,
      grounded: this.p1?.grounded ?? true,
      sliding: this.p1?.sliding ?? false
    };
    window.game.state.bossHp = this.boss?.hp;
    window.game.state.fakeCheckpointsCount = this.fakeCheckpoints.length;
    window.game.state.fakeCheckpointsTriggered = this.fakeCheckpoints.filter((f) => f.triggered).length;
    window.game.state.illusoryWallsCount = this.illusoryWalls.length;
    window.game.state.illusoryWallsRevealed = this.illusoryWalls.filter((w) => w.revealed).length;
    if (this.p2) {
      window.game.state.p2 = {
        x: Math.round(this.p2.x * 100) / 100,
        y: Math.round(this.p2.y * 100) / 100,
        z: Math.round(this.p2.z * 100) / 100,
        lives: this.p2.lives,
        finished: this.p2.finished
      };
    } else {
      delete window.game.state.p2;
    }
  }
  resetTouchInput() {
    this.touchInput.moveX = 0;
    this.touchInput.moveZ = 0;
    this.touchInput.jump = false;
    this.touchInput.run = false;
    this.touchInput.slide = false;
    this.touchInput.interact = false;
    this.prevTouchJump = false;
    this.prevTouchInteract = false;
  }
  resetInputs() {
    this.keys.clear();
    this.resetTouchInput();
    this.p1Input.jumpJustPressed = false;
    this.p1Input.interactJustPressed = false;
    this.p2Input.jumpJustPressed = false;
    this.p2Input.interactJustPressed = false;
  }
  startLevel(levelNum, mode = "campaign") {
    this.mode = mode;
    this.currentLevelNum = Math.max(1, Math.min(100, Math.floor(levelNum)));
    this.resetTouchInput();
    this.p1Input.jumpJustPressed = false;
    this.p1Input.interactJustPressed = false;
    this.p2Input.jumpJustPressed = false;
    this.p2Input.interactJustPressed = false;
    this.buildLevel(this.currentLevelNum, mode, false);
    this.screen = "playing";
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== this.canvas && typeof activeEl.blur === "function") {
      activeEl.blur();
    }
    try {
      window.focus();
      this.canvas.focus({ preventScroll: true });
    } catch {
    }
    this.sound.playMusic(this.currentLevelDef.isBoss ? "boss" : "dark");
    this.syncWindowState();
    this.cb.onHudUpdate();
    this.cb.onAlert(
      this.currentLevelDef.isBoss ? `BOSS ENCOUNTER: ${this.currentLevelDef.boss?.name}! ACTIVATE 3 CORES!` : `${this.currentLevelDef.title} \u2014 3 LIVES`,
      this.currentLevelDef.isBoss ? "#ff453a" : void 0
    );
  }
  returnToTitle() {
    this.resetInputs();
    this.screen = "title";
    this.sound.playMusic("dark");
    this.syncWindowState();
    this.cb.onHudUpdate();
  }
  applySkin(skinId) {
    const skin = SKINS.find((s) => s.id === skinId) ?? SKINS[0];
    if (this.p1) this.tintAdventurer(this.p1.group, skin);
  }
  tintAdventurer(group, skin) {
    group.traverse((obj) => {
      if (!(obj instanceof THREE2.Mesh)) return;
      const mat = obj.material;
      if (!mat || !mat.name) return;
      const cloned = mat.clone();
      if (cloned.name === "SuitMat") cloned.color.setHex(skin.suitColor);
      else if (cloned.name === "ArmorMat") cloned.color.setHex(skin.armorColor);
      else if (cloned.name === "AccentMat") cloned.color.setHex(skin.accentColor);
      else if (cloned.name === "VisorMat") {
        cloned.color.setHex(skin.visorColor);
        cloned.emissive.setHex(skin.visorColor);
      }
      obj.material = cloned;
    });
  }
  clearLevel() {
    while (this.levelGroup.children.length > 0) {
      const child = this.levelGroup.children[0];
      this.levelGroup.remove(child);
    }
    this.platforms = [];
    this.traps = [];
    this.enemies = [];
    this.checkpoints = [];
    this.fakeCheckpoints = [];
    this.illusoryWalls = [];
    this.coins = [];
    this.surprisesTriggered.clear();
    this.boss = null;
    this.goalMesh = null;
    this.fakeGoalMesh = null;
    this.fakeGoalBroken = false;
    this.lavaMesh = null;
    this.particles = [];
    this.p2 = null;
  }
  createPlayerActor(id, x, y, z, skin) {
    const group = this.models.adventurer.clone(true);
    this.tintAdventurer(group, skin);
    group.position.set(x, y, z);
    this.levelGroup.add(group);
    const shadowGeo = new THREE2.PlaneGeometry(1.15, 1.15);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowDecal = new THREE2.Mesh(shadowGeo, this.contactShadowMat);
    shadowDecal.position.set(x, y + 0.03, z);
    this.levelGroup.add(shadowDecal);
    return {
      id,
      group,
      x,
      y,
      z,
      vx: 0,
      vy: 0,
      vz: 0,
      yaw: 0,
      grounded: true,
      coyoteTimer: 0,
      jumpBuffer: 0,
      sliding: false,
      slideTimer: 0,
      alive: true,
      respawnTimer: 0,
      lives: 3,
      invulnTimer: 0.6,
      animPhase: 0,
      finished: false,
      leftArm: group.getObjectByName("LeftArmPivot"),
      rightArm: group.getObjectByName("RightArmPivot"),
      leftLeg: group.getObjectByName("LeftLegPivot"),
      rightLeg: group.getObjectByName("RightLegPivot"),
      head: group.getObjectByName("HeadPivot"),
      shadowDecal
    };
  }
  buildLevel(levelNum, mode, isTitlePreview) {
    this.clearLevel();
    const def = generateLevel(levelNum, mode);
    this.currentLevelDef = def;
    const theme = getWorldTheme(def.worldId);
    this.elapsed = 0;
    this.runCoins = 0;
    this.levelDeaths = 0;
    this.activeCheckpointIdx = 0;
    this.activeRespawn = { x: def.spawn.x, y: def.spawn.y + 0.3, z: def.spawn.z };
    this.dodgeBiasSum = 0;
    this.skyMat.uniforms.uZenith.value.set(theme.skyZenith);
    this.skyMat.uniforms.uHorizon.value.set(theme.skyHorizon);
    this.skyMat.uniforms.uGround.value.set(theme.skyGround);
    this.fog.color.set(theme.fogColor);
    this.fog.density = theme.fogDensity;
    this.hemiLight.color.setHex(theme.hemiSky);
    this.hemiLight.groundColor.setHex(theme.hemiGround);
    this.dirLight.color.setHex(theme.dirColor);
    this.rimLight.color.setHex(theme.accentColor);
    this.pooledLightA.intensity = 0;
    this.pooledLightB.intensity = 0;
    const baseFloorTex = this.textures[theme.floorTexture];
    const wallTex = this.textures.stone;
    const hazardTex = this.textures.hazard;
    const makeTexturedMat = (tex, tint, rx, rz, rough = 0.72, metal = 0.25, emissive = 0, emissiveInt = 0, opacity = 1) => {
      const t = tex.clone();
      t.needsUpdate = true;
      t.repeat.set(Math.max(1, rx), Math.max(1, rz));
      return new THREE2.MeshStandardMaterial({
        map: t,
        color: tint,
        roughness: rough,
        metalness: metal,
        emissive,
        emissiveIntensity: emissiveInt,
        transparent: opacity < 1,
        opacity
      });
    };
    for (const p of def.platforms) {
      let mat;
      if (p.kind === "wall") {
        mat = makeTexturedMat(wallTex, theme.wallTint, p.w * 0.4, p.d * 0.4, 0.82, 0.15);
      } else if (p.kind === "collapsing") {
        mat = makeTexturedMat(hazardTex, 13935475, p.w * 0.35, p.d * 0.35, 0.65, 0.3, 3346688, 0.2);
      } else if (p.kind === "fake") {
        mat = makeTexturedMat(baseFloorTex, theme.floorTint, p.w * 0.35, p.d * 0.35, 0.74, 0.22);
      } else if (p.kind === "invisible") {
        mat = new THREE2.MeshStandardMaterial({
          color: theme.accentColor,
          emissive: theme.accentColor,
          emissiveIntensity: 0.45,
          transparent: true,
          opacity: 0.16,
          roughness: 0.2
        });
      } else if (p.kind === "pitfall") {
        mat = makeTexturedMat(baseFloorTex, theme.floorTint, p.w * 0.35, p.d * 0.35, 0.76, 0.2);
      } else {
        mat = makeTexturedMat(baseFloorTex, p.color ?? theme.floorTint, p.w * 0.3, p.d * 0.3, 0.7, 0.28);
      }
      const mesh = new THREE2.Mesh(new THREE2.BoxGeometry(p.w, p.h, p.d), mat);
      mesh.position.set(p.x, p.y, p.z);
      mesh.receiveShadow = true;
      mesh.castShadow = p.kind === "wall";
      this.levelGroup.add(mesh);
      if (p.kind === "solid" && p.d >= 6 && Math.abs(p.x) < 1) {
        const railGeo = new THREE2.BoxGeometry(0.14, 0.14, p.d);
        const railMat = new THREE2.MeshStandardMaterial({
          color: theme.accentColor,
          emissive: theme.accentColor,
          emissiveIntensity: 0.9,
          roughness: 0.3
        });
        const rL = new THREE2.Mesh(railGeo, railMat);
        rL.position.set(p.x - p.w * 0.5 + 0.08, p.y + p.h * 0.5 + 0.07, p.z);
        const rR = new THREE2.Mesh(railGeo, railMat);
        rR.position.set(p.x + p.w * 0.5 - 0.08, p.y + p.h * 0.5 + 0.07, p.z);
        this.levelGroup.add(rL, rR);
      }
      this.platforms.push({
        def: p,
        mesh,
        active: true,
        triggered: false,
        timer: 0,
        baseY: p.y
      });
    }
    const silhouetteMat = new THREE2.MeshStandardMaterial({
      color: theme.wallTint,
      roughness: 0.9,
      metalness: 0.1
    });
    for (let z = 6; z > -def.length - 12; z -= 18) {
      for (const side of [-1, 1]) {
        const h = 10 + Math.abs(z * 7 + side * 3) % 14;
        const col = new THREE2.Mesh(new THREE2.BoxGeometry(2.6, h, 2.6), silhouetteMat);
        col.position.set(side * (12 + Math.abs(z) % 6), h * 0.5 - 6, z);
        this.levelGroup.add(col);
      }
    }
    const spikeMat = new THREE2.MeshStandardMaterial({
      color: 13949152,
      metalness: 0.85,
      roughness: 0.25,
      emissive: 3869194,
      emissiveIntensity: 0.35
    });
    const bladeMat = new THREE2.MeshStandardMaterial({
      color: 13358561,
      metalness: 0.9,
      roughness: 0.2,
      emissive: 16722474,
      emissiveIntensity: 0.4
    });
    const barrelMat = new THREE2.MeshStandardMaterial({
      color: 12131356,
      roughness: 0.5,
      metalness: 0.4,
      emissive: 16726832,
      emissiveIntensity: 0.55
    });
    const boulderMat = new THREE2.MeshStandardMaterial({
      map: wallTex,
      color: 7038561,
      roughness: 0.88,
      metalness: 0.1
    });
    for (const t of def.traps) {
      const group = new THREE2.Group();
      group.position.set(t.x, t.y, t.z);
      let lidPivot = null;
      let hazardMesh;
      if (t.type === "swinging_blade") {
        const pivot = new THREE2.Group();
        const rod = new THREE2.Mesh(new THREE2.CylinderGeometry(0.08, 0.08, 4, 8), silhouetteMat);
        rod.position.y = -2;
        const axe = new THREE2.Mesh(new THREE2.BoxGeometry(2.2, 0.75, 0.16), bladeMat);
        axe.position.y = -3.95;
        axe.castShadow = true;
        pivot.add(rod, axe);
        group.add(pivot);
        hazardMesh = pivot;
      } else if (t.type === "hidden_spikes") {
        const w = t.w ?? 2.4;
        const d = t.d ?? 2;
        const base = new THREE2.Mesh(
          new THREE2.BoxGeometry(w, 0.12, d),
          new THREE2.MeshStandardMaterial({ color: 2237998, metalness: 0.6, roughness: 0.5 })
        );
        base.position.y = 0.04;
        const spikesGroup = new THREE2.Group();
        for (let sx = -w * 0.34; sx <= w * 0.34; sx += 0.65) {
          for (let sz = -d * 0.3; sz <= d * 0.3; sz += 0.65) {
            const cone = new THREE2.Mesh(new THREE2.ConeGeometry(0.14, 0.95, 6), spikeMat);
            cone.position.set(sx, 0.48, sz);
            spikesGroup.add(cone);
          }
        }
        spikesGroup.position.y = -0.9;
        group.add(base, spikesGroup);
        hazardMesh = spikesGroup;
      } else if (t.type === "exploding_barrel") {
        const cyl = new THREE2.Mesh(new THREE2.CylinderGeometry(0.45, 0.45, 1.15, 12), barrelMat);
        cyl.position.y = 0.58;
        cyl.castShadow = true;
        const band = new THREE2.Mesh(
          new THREE2.CylinderGeometry(0.48, 0.48, 0.18, 12),
          new THREE2.MeshStandardMaterial({ color: 16436245, emissive: 16436245, emissiveIntensity: 0.6 })
        );
        band.position.y = 0.62;
        group.add(cyl, band);
      } else if (t.type === "rolling_boulder") {
        const sphere = new THREE2.Mesh(new THREE2.IcosahedronGeometry(1.42, 1), boulderMat);
        sphere.castShadow = true;
        group.add(sphere);
        hazardMesh = sphere;
      } else if (t.type === "fake_chest") {
        const chestClone = this.models.chest.clone(true);
        group.add(chestClone);
        lidPivot = chestClone.getObjectByName("LidPivot") ?? null;
      } else if (t.type === "falling_ceiling") {
        const slab = new THREE2.Mesh(
          new THREE2.BoxGeometry(t.w ?? 6, 1.2, t.d ?? 3.6),
          makeTexturedMat(hazardTex, 9056296, 2, 1, 0.6, 0.4)
        );
        slab.castShadow = true;
        group.add(slab);
        hazardMesh = slab;
      } else if (t.type === "moving_wall") {
        const wall = new THREE2.Mesh(
          new THREE2.BoxGeometry(t.w ?? 3.2, t.h ?? 3, t.d ?? 2.6),
          makeTexturedMat(wallTex, 8141362, 1.5, 1.5, 0.7, 0.3)
        );
        wall.castShadow = true;
        group.add(wall);
        hazardMesh = wall;
      } else if (t.type === "disappearing_door") {
        const door = new THREE2.Mesh(
          new THREE2.BoxGeometry(t.w ?? 7, t.h ?? 3.6, 0.45),
          new THREE2.MeshStandardMaterial({
            color: theme.accentColor,
            emissive: theme.accentColor,
            emissiveIntensity: 0.75,
            transparent: true,
            opacity: 0.85
          })
        );
        door.position.y = (t.h ?? 3.6) * 0.5;
        group.add(door);
        hazardMesh = door;
      }
      this.levelGroup.add(group);
      this.traps.push({
        id: t.id,
        type: t.type,
        group,
        x: t.x,
        y: t.y,
        z: t.z,
        w: t.w ?? 2,
        h: t.h ?? 2,
        d: t.d ?? 2,
        speed: t.speed ?? 2,
        phase: t.phase ?? 0,
        triggerZ: t.triggerZ ?? t.z + 10,
        active: !t.dormantUntilTriggered,
        dormant: Boolean(t.dormantUntilTriggered),
        triggered: false,
        timer: 0,
        isReward: Boolean(t.isReward),
        opened: false,
        lidPivot,
        hazardMesh
      });
    }
    for (const e of def.enemies) {
      const mGroup = this.models.monster.clone(true);
      mGroup.position.set(e.x, e.y, e.z);
      const hiddenAtStart = e.type === "ambusher" || Boolean(e.dormantUntilTriggered);
      if (hiddenAtStart) {
        mGroup.visible = false;
      }
      this.levelGroup.add(mGroup);
      this.enemies.push({
        id: e.id,
        type: e.type,
        group: mGroup,
        x: e.x,
        y: e.y,
        z: e.z,
        homeX: e.x,
        homeZ: e.z,
        patrolWidth: e.patrolWidth,
        speed: e.speed,
        triggerZ: e.triggerZ ?? e.z + 10,
        active: !hiddenAtStart,
        dormant: Boolean(e.dormantUntilTriggered),
        wakeDelay: 0,
        revealed: !hiddenAtStart,
        phase: Math.random() * Math.PI * 2,
        leftArm: mGroup.getObjectByName("LeftArmPivot"),
        rightArm: mGroup.getObjectByName("RightArmPivot"),
        leftLeg: mGroup.getObjectByName("LeftLegPivot"),
        rightLeg: mGroup.getObjectByName("RightLegPivot")
      });
    }
    for (const cp of def.checkpoints) {
      const cpModel = this.models.checkpoint.clone(true);
      cpModel.position.set(cp.x, cp.y, cp.z);
      this.levelGroup.add(cpModel);
      let switchMesh;
      if (cp.requiresSwitch && cp.switchPos) {
        switchMesh = new THREE2.Mesh(
          new THREE2.CylinderGeometry(0.55, 0.65, 0.25, 12),
          new THREE2.MeshStandardMaterial({
            color: 16096779,
            emissive: 16096779,
            emissiveIntensity: 1.2
          })
        );
        switchMesh.position.set(cp.switchPos.x, cp.switchPos.y + 0.13, cp.switchPos.z);
        this.levelGroup.add(switchMesh);
      }
      this.checkpoints.push({
        index: cp.index,
        x: cp.x,
        y: cp.y,
        z: cp.z,
        activated: false,
        requiresSwitch: Boolean(cp.requiresSwitch),
        switchActivated: !cp.requiresSwitch,
        switchPos: cp.switchPos,
        crystalMesh: cpModel.getObjectByName("CrystalTop"),
        switchMesh
      });
    }
    for (const fcp of def.fakeCheckpoints) {
      const cpModel = this.models.checkpoint.clone(true);
      cpModel.position.set(fcp.x, fcp.y, fcp.z);
      const baseColorHex = fcp.tint === "violet" ? 11032055 : 8702998;
      const emissiveMats = [];
      cpModel.traverse((obj) => {
        if (!(obj instanceof THREE2.Mesh)) return;
        const srcMat = obj.material;
        if (!srcMat) return;
        const isCrystal = obj.name.toLowerCase().includes("crystal") || obj.parent?.name === "CrystalTop" || srcMat.emissive && srcMat.emissive.getHex() > 0;
        if (isCrystal) {
          const mat = srcMat.clone();
          mat.color.setHex(baseColorHex);
          mat.emissive.setHex(baseColorHex);
          mat.emissiveIntensity = 1.45;
          obj.material = mat;
          emissiveMats.push(mat);
        }
      });
      this.levelGroup.add(cpModel);
      const haloMat = new THREE2.MeshStandardMaterial({
        color: baseColorHex,
        emissive: baseColorHex,
        emissiveIntensity: 1.15,
        transparent: true,
        opacity: 0.38,
        side: THREE2.DoubleSide,
        depthWrite: false
      });
      const haloRing = new THREE2.Mesh(new THREE2.RingGeometry(0.95, 1.38, 24), haloMat);
      haloRing.rotation.x = -Math.PI / 2;
      haloRing.position.set(fcp.x, fcp.y + 0.06, fcp.z);
      this.levelGroup.add(haloRing);
      emissiveMats.push(haloMat);
      this.fakeCheckpoints.push({
        id: fcp.id,
        x: fcp.x,
        y: fcp.y,
        z: fcp.z,
        outcome: fcp.outcome,
        message: fcp.message,
        tint: fcp.tint,
        linkedEnemyId: fcp.linkedEnemyId,
        linkedTrapId: fcp.linkedTrapId,
        triggered: false,
        group: cpModel,
        crystalMesh: cpModel.getObjectByName("CrystalTop"),
        emissiveMats,
        haloRing,
        baseColorHex,
        flickerPhase: Math.random() * Math.PI * 2
      });
    }
    for (const iw of def.illusoryWalls) {
      const shimmerHex = iw.behavior === "pass_through" ? 6220500 : 9133302;
      const mat = makeTexturedMat(
        wallTex,
        theme.wallTint,
        Math.max(1, iw.w * 0.4),
        Math.max(1, iw.h * 0.4),
        0.8,
        0.16,
        shimmerHex,
        0.09,
        0.96
      );
      const mesh = new THREE2.Mesh(new THREE2.BoxGeometry(iw.w, iw.h, iw.d), mat);
      mesh.position.set(iw.x, iw.y, iw.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.levelGroup.add(mesh);
      const trimMat = new THREE2.MeshStandardMaterial({
        color: shimmerHex,
        emissive: shimmerHex,
        emissiveIntensity: 0.9,
        transparent: true,
        opacity: 0.28,
        depthWrite: false
      });
      const trimMesh = new THREE2.Mesh(
        new THREE2.BoxGeometry(iw.w * 0.96, 0.14, iw.d + 0.08),
        trimMat
      );
      trimMesh.position.set(iw.x, 0.1, iw.z);
      this.levelGroup.add(trimMesh);
      this.illusoryWalls.push({
        id: iw.id,
        x: iw.x,
        y: iw.y,
        z: iw.z,
        w: iw.w,
        h: iw.h,
        d: iw.d,
        behavior: iw.behavior,
        revealMessage: iw.revealMessage,
        linkedEnemyId: iw.linkedEnemyId,
        revealed: false,
        dissolveProgress: 0,
        mesh,
        material: mat,
        trimMesh,
        trimMaterial: trimMat,
        phase: Math.random() * Math.PI * 2
      });
    }
    const coinGeo = new THREE2.CylinderGeometry(0.32, 0.32, 0.1, 14);
    coinGeo.rotateX(Math.PI / 2);
    const coinMat = new THREE2.MeshStandardMaterial({
      color: 16498468,
      emissive: 16096779,
      emissiveIntensity: 0.7,
      metalness: 0.85,
      roughness: 0.2
    });
    const relicGeo = new THREE2.OctahedronGeometry(0.45, 0);
    const relicMat = new THREE2.MeshStandardMaterial({
      color: 3718648,
      emissive: 3718648,
      emissiveIntensity: 1.4,
      metalness: 0.5,
      roughness: 0.15
    });
    for (const c of def.coins) {
      const mesh = new THREE2.Mesh(c.isRelic ? relicGeo : coinGeo, c.isRelic ? relicMat : coinMat);
      mesh.position.set(c.x, c.y, c.z);
      this.levelGroup.add(mesh);
      this.coins.push({ ...c, isRelic: Boolean(c.isRelic), collected: false, mesh });
    }
    const buildPortal = (pos, color) => {
      const g = new THREE2.Group();
      g.position.set(pos.x, pos.y, pos.z);
      const frameMat = new THREE2.MeshStandardMaterial({
        color: 2501430,
        metalness: 0.8,
        roughness: 0.3
      });
      const pL = new THREE2.Mesh(new THREE2.BoxGeometry(0.5, 4.2, 0.6), frameMat);
      pL.position.set(-2, 2.1, 0);
      const pR = new THREE2.Mesh(new THREE2.BoxGeometry(0.5, 4.2, 0.6), frameMat);
      pR.position.set(2, 2.1, 0);
      const top = new THREE2.Mesh(new THREE2.BoxGeometry(4.6, 0.55, 0.7), frameMat);
      top.position.set(0, 4.2, 0);
      const energy = new THREE2.Mesh(
        new THREE2.PlaneGeometry(3.5, 3.8),
        new THREE2.MeshStandardMaterial({
          color,
          emissive: color,
          emissiveIntensity: 1.6,
          transparent: true,
          opacity: 0.58,
          side: THREE2.DoubleSide
        })
      );
      energy.position.set(0, 2, 0);
      g.add(pL, pR, top, energy);
      this.levelGroup.add(g);
      return g;
    };
    this.goalMesh = buildPortal(def.goal, 2278750);
    if (def.fakeGoal) {
      this.fakeGoalMesh = buildPortal(def.fakeGoal, 2278750);
    }
    if (def.boss) {
      const bGroup = this.models.boss.clone(true);
      bGroup.position.set(def.boss.x, def.boss.y, def.boss.z);
      bGroup.rotation.y = Math.PI;
      this.levelGroup.add(bGroup);
      const beamMat = new THREE2.MeshStandardMaterial({
        color: theme.hazardColor,
        emissive: theme.hazardColor,
        emissiveIntensity: 2.2,
        transparent: true,
        opacity: 0.88
      });
      const beamMesh = new THREE2.Mesh(new THREE2.BoxGeometry(14, 0.45, 0.45), beamMat);
      beamMesh.position.set(def.boss.x, 1, def.boss.z);
      this.levelGroup.add(beamMesh);
      const waveMesh = new THREE2.Mesh(
        new THREE2.RingGeometry(0.8, 1.3, 28),
        new THREE2.MeshStandardMaterial({
          color: 16733474,
          emissive: 16726832,
          emissiveIntensity: 2,
          side: THREE2.DoubleSide,
          transparent: true,
          opacity: 0.85
        })
      );
      waveMesh.rotation.x = -Math.PI / 2;
      waveMesh.position.set(def.boss.x, 0.14, def.boss.z);
      waveMesh.visible = false;
      this.levelGroup.add(waveMesh);
      const switches = def.boss.switches.map((sw) => {
        const mesh = new THREE2.Mesh(
          new THREE2.CylinderGeometry(0.65, 0.75, 0.45, 12),
          new THREE2.MeshStandardMaterial({
            color: 3718648,
            emissive: 3718648,
            emissiveIntensity: 1.6
          })
        );
        mesh.position.set(sw.x, sw.y + 0.25, sw.z);
        this.levelGroup.add(mesh);
        return { ...sw, used: false, mesh };
      });
      this.boss = {
        name: def.boss.name,
        group: bGroup,
        x: def.boss.x,
        y: def.boss.y,
        z: def.boss.z,
        hp: 3,
        maxHp: 3,
        attackTimer: 1.5,
        beamMesh,
        beamAngle: 0,
        waveMesh,
        waveRadius: 1,
        waveActive: false,
        switches,
        leftArm: bGroup.getObjectByName("LeftArmPivot"),
        rightArm: bGroup.getObjectByName("RightArmPivot")
      };
    }
    if (def.hasLavaFlood) {
      this.lavaY = -4.2;
      const lavaMat = new THREE2.MeshStandardMaterial({
        color: theme.hazardColor,
        emissive: theme.hazardColor,
        emissiveIntensity: 1.5,
        roughness: 0.3,
        transparent: true,
        opacity: 0.88
      });
      this.lavaMesh = new THREE2.Mesh(new THREE2.PlaneGeometry(46, def.length + 40), lavaMat);
      this.lavaMesh.rotation.x = -Math.PI / 2;
      this.lavaMesh.position.set(0, this.lavaY, -def.length * 0.5);
      this.levelGroup.add(this.lavaMesh);
    }
    const skin1 = SKINS.find((s) => s.id === this.save.equippedSkin) ?? SKINS[0];
    const p1X = mode === "multiplayer" ? -1.8 : def.spawn.x;
    this.p1 = this.createPlayerActor("p1", p1X, def.spawn.y, def.spawn.z, skin1);
    if (mode === "multiplayer") {
      const skin2 = SKINS.find((s) => s.id === "crimson") ?? SKINS[1];
      this.p2 = this.createPlayerActor("p2", 1.8, def.spawn.y, def.spawn.z, skin2);
    }
    if (isTitlePreview) {
      this.screen = "title";
    }
    this.updateCamera(0.016, true);
  }
  bindEvents() {
    window.addEventListener("resize", this.handleResize);
    window.addEventListener("keydown", this.handleKeyDown);
    window.addEventListener("keyup", this.handleKeyUp);
    window.addEventListener("blur", this.handleWindowBlur);
    this.canvas.addEventListener("pointerdown", () => {
      try {
        window.focus();
        this.canvas.focus({ preventScroll: true });
      } catch {
      }
    });
    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.resetInputs();
      }
    });
  }
  handleWindowBlur = () => {
    this.resetInputs();
  };
  handleResize = () => {
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  };
  resolveKeyCode(e) {
    if (e.code) return e.code;
    const k = e.key;
    if (k === " ") return "Space";
    if (k === "ArrowUp" || k === "ArrowDown" || k === "ArrowLeft" || k === "ArrowRight") return k;
    if (k === "Shift") return "ShiftLeft";
    if (k === "Control") return "ControlLeft";
    if (k === "Enter") return "Enter";
    if (k.length === 1) {
      const upper = k.toUpperCase();
      if (upper >= "A" && upper <= "Z") return `Key${upper}`;
    }
    return "";
  }
  handleKeyDown = (e) => {
    const code = this.resolveKeyCode(e);
    if (!code) return;
    if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(code)) {
      if (this.screen === "playing") e.preventDefault();
    }
    if (!this.keys.has(code) && !e.repeat) {
      if (code === "Space") this.p1Input.jumpJustPressed = true;
      if (code === "KeyE") this.p1Input.interactJustPressed = true;
      if (code === "Enter" || code === "ShiftRight") this.p2Input.jumpJustPressed = true;
      if (code === "Slash") this.p2Input.interactJustPressed = true;
    }
    this.keys.add(code);
  };
  handleKeyUp = (e) => {
    const code = this.resolveKeyCode(e);
    if (code) this.keys.delete(code);
  };
  pollInputs() {
    const isMp = this.mode === "multiplayer";
    const sens = this.save.settings.touchSensitivity || 1;
    let mx = 0;
    let mz = 0;
    if (this.keys.has("KeyA") || !isMp && this.keys.has("ArrowLeft")) mx -= 1;
    if (this.keys.has("KeyD") || !isMp && this.keys.has("ArrowRight")) mx += 1;
    if (this.keys.has("KeyW") || !isMp && this.keys.has("ArrowUp")) mz -= 1;
    if (this.keys.has("KeyS") || !isMp && this.keys.has("ArrowDown")) mz += 1;
    if (Math.abs(this.touchInput.moveX) > 0.05 || Math.abs(this.touchInput.moveZ) > 0.05) {
      mx = Math.max(-1, Math.min(1, this.touchInput.moveX * sens));
      mz = Math.max(-1, Math.min(1, this.touchInput.moveZ * sens));
    }
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    const gp = pads[0];
    if (gp) {
      if (Math.abs(gp.axes[0]) > 0.18) mx = gp.axes[0];
      if (Math.abs(gp.axes[1]) > 0.18) mz = gp.axes[1];
      if (gp.buttons[0]?.pressed && !this.p1Input.jump) this.p1Input.jumpJustPressed = true;
      if (gp.buttons[2]?.pressed && !this.p1Input.interact) this.p1Input.interactJustPressed = true;
    }
    const touchJumpNow = this.touchInput.jump;
    if (touchJumpNow && !this.prevTouchJump) this.p1Input.jumpJustPressed = true;
    this.prevTouchJump = touchJumpNow;
    const touchIntNow = this.touchInput.interact;
    if (touchIntNow && !this.prevTouchInteract) this.p1Input.interactJustPressed = true;
    this.prevTouchInteract = touchIntNow;
    this.p1Input.moveX = mx;
    this.p1Input.moveZ = mz;
    this.p1Input.jump = this.keys.has("Space") || touchJumpNow || Boolean(gp?.buttons[0]?.pressed);
    this.p1Input.run = this.keys.has("ShiftLeft") || !isMp && this.keys.has("ShiftRight") || this.touchInput.run || Boolean(gp?.buttons[5]?.pressed);
    this.p1Input.slide = this.keys.has("KeyC") || this.keys.has("ControlLeft") || !isMp && this.keys.has("ControlRight") || this.touchInput.slide || Boolean(gp?.buttons[1]?.pressed);
    this.p1Input.interact = this.keys.has("KeyE") || touchIntNow || Boolean(gp?.buttons[2]?.pressed);
    if (isMp) {
      let p2x = 0;
      let p2z = 0;
      if (this.keys.has("ArrowLeft")) p2x -= 1;
      if (this.keys.has("ArrowRight")) p2x += 1;
      if (this.keys.has("ArrowUp")) p2z -= 1;
      if (this.keys.has("ArrowDown")) p2z += 1;
      this.p2Input.moveX = p2x;
      this.p2Input.moveZ = p2z;
      this.p2Input.jump = this.keys.has("Enter") || this.keys.has("ShiftRight");
      this.p2Input.run = this.keys.has("ShiftRight");
      this.p2Input.slide = this.keys.has("Period");
      this.p2Input.interact = this.keys.has("Slash");
    }
  }
  startLoop() {
    const tick = (time) => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);
      this.timer.update(time);
      const dt = Math.min(this.timer.getDelta(), 0.05);
      if (this.screen === "playing") {
        this.accumulator += dt;
        while (this.accumulator >= FIXED_DT) {
          this.stepSimulation(FIXED_DT);
          this.accumulator -= FIXED_DT;
        }
        this.updateCamera(dt, false);
        this.syncWindowState();
      } else if (this.screen === "title") {
        this.titleAngle += dt * 0.25;
        this.animateTitleCamera(dt);
        this.animateCoinsAndPortals(dt);
      }
      this.renderer.render(this.scene, this.camera);
    };
    this.rafId = requestAnimationFrame(tick);
  }
  animateTitleCamera(dt) {
    const t = this.titleAngle;
    this.camera.position.set(Math.sin(t) * 8.5, 5.2 + Math.sin(t * 1.4) * 0.6, 10.5 + Math.cos(t) * 2.5);
    this.camera.lookAt(0, 1.4, -10);
    if (this.p1) {
      this.p1.animPhase += dt * 2.2;
      if (this.p1.leftArm) this.p1.leftArm.rotation.x = Math.sin(this.p1.animPhase) * 0.12;
      if (this.p1.rightArm) this.p1.rightArm.rotation.x = -Math.sin(this.p1.animPhase) * 0.12;
    }
  }
  animateCoinsAndPortals(dt) {
    for (const c of this.coins) {
      if (!c.collected) {
        c.mesh.rotation.y += dt * 2.6;
      }
    }
  }
  stepSimulation(dt) {
    if (this.screen !== "playing") return;
    this.pollInputs();
    this.elapsed += dt;
    this.updatePlayer(this.p1, this.p1Input, dt);
    if (this.p2) {
      this.updatePlayer(this.p2, this.p2Input, dt);
    }
    this.updatePlatforms(dt);
    this.updateTraps(dt);
    this.updateEnemies(dt);
    this.updateBoss(dt);
    this.updateCheckpointsAndSurprises(dt);
    this.updateCoinsAndGoal(dt);
    this.updateLava(dt);
    this.updateParticles(dt);
    this.p1Input.jumpJustPressed = false;
    this.p1Input.interactJustPressed = false;
    this.p2Input.jumpJustPressed = false;
    this.p2Input.interactJustPressed = false;
    this.cb.onHudUpdate();
  }
  updatePlayer(p, inp, dt) {
    if (!p.alive) {
      p.respawnTimer -= dt;
      if (p.respawnTimer <= 0) {
        this.respawnPlayer(p);
      }
      return;
    }
    if (p.invulnTimer > 0) p.invulnTimer -= dt;
    if (p.grounded) p.coyoteTimer = 0.12;
    else p.coyoteTimer = Math.max(0, p.coyoteTimer - dt);
    if (inp.jumpJustPressed) p.jumpBuffer = 0.14;
    else p.jumpBuffer = Math.max(0, p.jumpBuffer - dt);
    if (inp.slide && p.grounded && !p.sliding && p.slideTimer <= 0) {
      p.sliding = true;
      p.slideTimer = 0.55;
      this.sound.playSlide();
    }
    if (p.sliding) {
      p.slideTimer -= dt;
      if (p.slideTimer <= 0 || !inp.slide && p.slideTimer < 0.2) {
        p.sliding = false;
      }
    }
    const len = Math.hypot(inp.moveX, inp.moveZ);
    const nx = len > 0.01 ? inp.moveX / Math.max(1, len) : 0;
    const nz = len > 0.01 ? inp.moveZ / Math.max(1, len) : 0;
    const targetSpeed = p.sliding ? SLIDE_SPEED : inp.run ? RUN_SPEED : WALK_SPEED;
    const accel = p.grounded ? 18 : 10;
    p.vx += (nx * targetSpeed - p.vx) * Math.min(1, accel * dt);
    p.vz += (nz * targetSpeed - p.vz) * Math.min(1, accel * dt);
    if (p.id === "p1" && Math.abs(nx) > 0.25) {
      this.dodgeBiasSum = this.dodgeBiasSum * 0.98 + nx * 0.2;
    }
    if (p.jumpBuffer > 0 && p.coyoteTimer > 0) {
      p.vy = JUMP_VEL;
      p.grounded = false;
      p.coyoteTimer = 0;
      p.jumpBuffer = 0;
      p.sliding = false;
      this.sound.playJump();
    }
    p.vy += GRAVITY * dt;
    const prevY = p.y;
    p.x += p.vx * dt;
    p.z += p.vz * dt;
    p.y += p.vy * dt;
    let landed = false;
    const radius = 0.36;
    const height = p.sliding ? 0.95 : 1.72;
    for (const rp of this.platforms) {
      if (!rp.active) continue;
      const d = rp.def;
      const minX = d.x - d.w * 0.5 - radius;
      const maxX = d.x + d.w * 0.5 + radius;
      const minZ = d.z - d.d * 0.5 - radius;
      const maxZ = d.z + d.d * 0.5 + radius;
      const topY = rp.mesh.position.y + d.h * 0.5;
      const botY = rp.mesh.position.y - d.h * 0.5;
      if (p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ) {
        if (d.kind === "wall") {
          if (p.y + height > botY && p.y < topY) {
            const dxL = Math.abs(p.x - minX);
            const dxR = Math.abs(maxX - p.x);
            const dzF = Math.abs(p.z - minZ);
            const dzB = Math.abs(maxZ - p.z);
            const m = Math.min(dxL, dxR, dzF, dzB);
            if (m === dxL) p.x = minX;
            else if (m === dxR) p.x = maxX;
            else if (m === dzF) p.z = minZ;
            else p.z = maxZ;
          }
        } else {
          if (p.vy <= 0 && prevY >= topY - 0.32 && p.y <= topY + 0.08) {
            p.y = topY;
            p.vy = 0;
            landed = true;
            if ((d.kind === "collapsing" || d.kind === "fake" || d.kind === "pitfall") && !rp.triggered) {
              rp.triggered = true;
              rp.timer = d.kind === "fake" ? 0.22 : d.kind === "pitfall" ? 0.16 : 0.48;
              this.sound.playTrapTrigger();
              if (d.kind === "fake") this.cb.onAlert("FAKE PLATFORM! JUMP!", "#f59e0b");
              else if (d.kind === "pitfall") this.cb.onAlert("PITFALL TRAPDOOR!", "#ff453a");
            }
          }
        }
      }
    }
    p.grounded = landed;
    if (p.y < -7.5) {
      this.killPlayer(p, "FELL INTO THE ABYSS");
      return;
    }
    const horizSpeed = Math.hypot(p.vx, p.vz);
    if (horizSpeed > 0.35) {
      const desiredYaw = Math.atan2(-p.vx, -p.vz);
      let diffYaw = desiredYaw - p.yaw;
      while (diffYaw > Math.PI) diffYaw -= Math.PI * 2;
      while (diffYaw < -Math.PI) diffYaw += Math.PI * 2;
      p.yaw += diffYaw * Math.min(1, 14 * dt);
      if (p.grounded && !p.sliding && p.id === "p1") {
        this.sound.playFootstep(inp.run);
      }
    }
    p.group.position.set(p.x, p.y, p.z);
    p.group.rotation.y = p.yaw;
    if (p.sliding) {
      p.group.rotation.x = 0.65;
      p.group.scale.set(1.06, 0.65, 1.06);
    } else {
      p.group.rotation.x = 0;
      p.group.scale.set(1, 1, 1);
    }
    p.animPhase += dt * (horizSpeed > 0.4 ? inp.run ? 14 : 10 : 2.5);
    const swing = p.grounded ? Math.min(0.85, horizSpeed * 0.085) * Math.sin(p.animPhase) : 0.55;
    if (p.leftLeg) p.leftLeg.rotation.x = swing;
    if (p.rightLeg) p.rightLeg.rotation.x = -swing;
    if (p.leftArm) p.leftArm.rotation.x = -swing * 0.9;
    if (p.rightArm) p.rightArm.rotation.x = swing * 0.9;
    p.shadowDecal.position.set(p.x, Math.max(0.03, p.y * 0 + 0.03), p.z);
    p.shadowDecal.visible = p.grounded && p.alive;
  }
  updatePlatforms(dt) {
    for (const rp of this.platforms) {
      if (!rp.triggered) continue;
      rp.timer -= dt;
      if (rp.active) {
        rp.mesh.position.x = rp.def.x + (Math.random() - 0.5) * 0.14;
        if (rp.timer <= 0) {
          rp.active = false;
          rp.timer = 2.6;
          this.spawnBurst(rp.def.x, rp.baseY + 0.4, rp.def.z, 9741240, 10);
        }
      } else {
        rp.mesh.position.y -= 14 * dt;
        if (rp.timer <= 0) {
          rp.active = true;
          rp.triggered = false;
          rp.mesh.position.set(rp.def.x, rp.baseY, rp.def.z);
        }
      }
    }
  }
  updateTraps(dt) {
    let promptText = null;
    const players = this.p2 ? [this.p1, this.p2] : [this.p1];
    for (const t of this.traps) {
      if (!t.active) continue;
      t.phase += dt * t.speed;
      if (t.type === "swinging_blade" && t.hazardMesh) {
        const angle = Math.sin(t.phase) * 1.05;
        t.hazardMesh.rotation.z = angle;
        const bladeX = t.x + Math.sin(angle) * 3.95;
        const bladeY = t.y - Math.cos(angle) * 3.95;
        for (const p of players) {
          if (!p.alive || p.invulnTimer > 0) continue;
          const pTop = p.y + (p.sliding ? 0.9 : 1.7);
          if (Math.abs(p.z - t.z) < 0.7 && Math.abs(p.x - bladeX) < 1.15 && pTop > bladeY - 0.35 && p.y < bladeY + 0.45) {
            this.killPlayer(p, "SLICED BY SWINGING BLADE");
          }
        }
      } else if (t.type === "hidden_spikes" && t.hazardMesh) {
        const up = Math.sin(t.phase) > 0.25;
        const targetY = up ? 0 : -0.92;
        t.hazardMesh.position.y += (targetY - t.hazardMesh.position.y) * Math.min(1, 18 * dt);
        if (t.hazardMesh.position.y > -0.28) {
          for (const p of players) {
            if (!p.alive || p.invulnTimer > 0) continue;
            if (Math.abs(p.x - t.x) < t.w * 0.48 && Math.abs(p.z - t.z) < t.d * 0.48 && p.y < 0.85) {
              this.killPlayer(p, "IMPALED BY HIDDEN SPIKES");
            }
          }
        }
      } else if (t.type === "exploding_barrel") {
        for (const p of players) {
          if (!p.alive) continue;
          const dist = Math.hypot(p.x - t.x, p.z - t.z);
          if (!t.triggered && dist < 3.4) {
            t.triggered = true;
            t.timer = 0.72;
            this.sound.playTrapTrigger();
            this.cb.onAlert("EXPLOSIVE BARREL IGNITED!", "#ff9500");
          }
        }
        if (t.triggered) {
          t.timer -= dt;
          const pulse = 1 + Math.sin(t.timer * 32) * 0.14;
          t.group.scale.set(pulse, pulse, pulse);
          if (t.timer <= 0) {
            t.active = false;
            t.group.visible = false;
            this.sound.playExplosion();
            this.camShake = Math.max(this.camShake, 0.55);
            this.cb.onScreenFlash("rgba(255, 110, 30, 0.45)", 220);
            this.spawnBurst(t.x, 0.8, t.z, 16733440, 18);
            this.pooledLightA.position.set(t.x, 1.8, t.z);
            this.pooledLightA.color.setHex(16737792);
            this.pooledLightA.intensity = 18;
            for (const p of players) {
              if (p.alive && p.invulnTimer <= 0 && Math.hypot(p.x - t.x, p.z - t.z) < 3.1) {
                this.killPlayer(p, "BLASTED BY EXPLODING BARREL");
              }
            }
          }
        }
      } else if (t.type === "rolling_boulder") {
        if (!t.triggered && this.p1.z < t.triggerZ) {
          t.triggered = true;
          this.sound.playHorrorSting();
          this.camShake = Math.max(this.camShake, 0.35);
          this.cb.onAlert("GIANT BOULDER INCOMING!", "#ff453a");
        }
        if (t.triggered) {
          t.z += t.speed * dt;
          t.group.position.z = t.z;
          if (t.hazardMesh) t.hazardMesh.rotation.x += t.speed * 0.7 * dt;
          for (const p of players) {
            if (!p.alive || p.invulnTimer > 0) continue;
            if (Math.hypot(p.x - t.x, p.z - t.z) < 1.55 && p.y < 2.2) {
              this.killPlayer(p, "CRUSHED BY ROLLING BOULDER");
            }
          }
          if (t.z > this.activeRespawn.z + 24) {
            t.z = t.triggerZ - 18;
            t.group.position.z = t.z;
          }
        }
      } else if (t.type === "fake_chest" && !t.opened) {
        const dist = Math.hypot(this.p1.x - t.x, this.p1.z - t.z);
        if (dist < 2.3) {
          promptText = "[E] OPEN CHEST (RISK!)";
          if (this.p1Input.interactJustPressed) {
            t.opened = true;
            if (t.lidPivot) t.lidPivot.rotation.x = -1.35;
            if (t.isReward) {
              this.sound.playCoin(true);
              this.runCoins += 15;
              this.cb.onCoinCollected(15, true);
              this.cb.onAlert("TREASURE FOUND! +15 COINS!", "#4ade80");
              this.spawnBurst(t.x, 0.8, t.z, 16498468, 14);
            } else {
              this.sound.playExplosion();
              this.camShake = 0.6;
              this.spawnBurst(t.x, 0.8, t.z, 16722474, 18);
              this.cb.onAlert("IT WAS A MIMIC BOMB!", "#ff3b30");
              this.killPlayer(this.p1, "AMBUSHED BY FAKE TREASURE CHEST");
            }
          }
        }
      } else if (t.type === "falling_ceiling" && t.hazardMesh) {
        const cycle = (Math.sin(t.phase) + 1) * 0.5;
        const slabY = 0.65 + Math.pow(cycle, 0.45) * 3.8;
        t.group.position.y = slabY;
        if (slabY < 1.4) {
          for (const p of players) {
            if (!p.alive || p.invulnTimer > 0) continue;
            if (Math.abs(p.x - t.x) < t.w * 0.48 && Math.abs(p.z - t.z) < t.d * 0.48) {
              this.killPlayer(p, "CRUSHED BY FALLING CEILING");
            }
          }
        }
      } else if (t.type === "moving_wall") {
        const offset = Math.sin(t.phase) * 2.3;
        const curX = t.x + offset;
        t.group.position.x = curX;
        for (const p of players) {
          if (!p.alive || p.invulnTimer > 0) continue;
          if (Math.abs(p.x - curX) < t.w * 0.52 && Math.abs(p.z - t.z) < t.d * 0.52 && p.y < t.h) {
            p.vx += Math.cos(t.phase) * 14 * dt;
            if (Math.abs(p.x - curX) < t.w * 0.35) {
              this.killPlayer(p, "SMASHED BY MOVING WALL");
            }
          }
        }
      } else if (t.type === "disappearing_door" && t.hazardMesh) {
        const solid = Math.sin(t.phase) > -0.15;
        t.hazardMesh.visible = solid;
        if (solid) {
          for (const p of players) {
            if (!p.alive) continue;
            if (Math.abs(p.z - t.z) < 0.65 && Math.abs(p.x - t.x) < t.w * 0.5 && !p.sliding) {
              p.z = p.z > t.z ? t.z + 0.72 : t.z - 0.72;
            }
          }
        }
      }
    }
    for (const cp of this.checkpoints) {
      if (cp.requiresSwitch && !cp.switchActivated && cp.switchPos) {
        if (Math.hypot(this.p1.x - cp.switchPos.x, this.p1.z - cp.switchPos.z) < 2.2) {
          promptText = "[E] ACTIVATE CHECKPOINT SWITCH";
          if (this.p1Input.interactJustPressed) {
            cp.switchActivated = true;
            this.sound.playSwitch();
            if (cp.switchMesh) {
              cp.switchMesh.material.color.setHex(4906624);
              cp.switchMesh.material.emissive.setHex(4906624);
            }
            this.cb.onAlert("CHECKPOINT UNLOCKED! STEP ON BEACON!", "#38bdf8");
          }
        }
      }
    }
    if (this.boss && this.boss.hp > 0) {
      for (const sw of this.boss.switches) {
        if (sw.used) continue;
        if (Math.hypot(this.p1.x - sw.x, this.p1.z - sw.z) < 2.4) {
          promptText = "[E] OVERLOAD BOSS CORE";
          if (this.p1Input.interactJustPressed) {
            sw.used = true;
            sw.mesh.material.color.setHex(2278750);
            sw.mesh.material.emissive.setHex(2278750);
            this.boss.hp = Math.max(0, this.boss.hp - 1);
            this.sound.playBossHit();
            this.camShake = 0.65;
            this.spawnBurst(this.boss.x, 2.2, this.boss.z, 16733440, 22);
            if (this.boss.hp <= 0) {
              this.boss.group.visible = false;
              this.boss.beamMesh.visible = false;
              this.boss.waveMesh.visible = false;
              this.cb.onAlert(`${this.boss.name} DEFEATED! ENTER THE PORTAL!`, "#4ade80");
            } else {
              this.cb.onAlert(`BOSS CORE DAMAGED! ${this.boss.hp} LEFT!`, "#fbbf24");
            }
          }
        }
      }
    }
    if (this.pooledLightA.intensity > 0.05) {
      this.pooledLightA.intensity *= Math.pow(0.08, dt);
    } else {
      this.pooledLightA.intensity = 0;
    }
    if (this.pooledLightB.intensity > 0.05) {
      this.pooledLightB.intensity *= Math.pow(0.18, dt);
    } else {
      this.pooledLightB.intensity = 0;
    }
    this.cb.onInteractPrompt(promptText);
  }
  updateEnemies(dt) {
    const players = this.p2 ? [this.p1, this.p2] : [this.p1];
    for (const e of this.enemies) {
      if (e.dormant) continue;
      if (e.type === "ambusher" && !e.revealed) {
        if (this.p1.z < e.triggerZ - 3.5) {
          e.revealed = true;
          e.active = true;
          e.x = this.p1.x;
          e.z = this.p1.z + 5.2;
          e.group.visible = true;
          this.sound.playHorrorSting();
          this.cb.onAlert("AMBUSH BEHIND YOU!", "#ff3b30");
          this.cb.onScreenFlash("rgba(180, 15, 25, 0.35)", 180);
        }
        continue;
      }
      if (!e.active) continue;
      if (e.wakeDelay > 0) {
        e.wakeDelay -= dt;
        e.group.position.set(e.x + (Math.random() - 0.5) * 0.12, e.y, e.z);
        continue;
      }
      e.phase += dt * 4.5;
      const target = this.p1;
      const dist = Math.hypot(target.x - e.x, target.z - e.z);
      if (e.type === "chaser" || e.type === "ambusher") {
        if (dist < 13 && target.alive) {
          const dx = target.x - e.x;
          const dz = target.z - e.z;
          const d = Math.max(0.01, Math.hypot(dx, dz));
          e.x += dx / d * e.speed * dt;
          e.z += dz / d * e.speed * dt;
          e.group.rotation.y = Math.atan2(-dx, -dz);
        }
      } else if (e.type === "learner") {
        if (dist < 14 && target.alive) {
          const predictedX = target.x + Math.sign(this.dodgeBiasSum) * 1.4;
          const dx = predictedX - e.x;
          const dz = target.z - e.z;
          const d = Math.max(0.01, Math.hypot(dx, dz));
          e.x += dx / d * (e.speed * 0.92) * dt;
          e.z += dz / d * (e.speed * 0.92) * dt;
          e.group.rotation.y = Math.atan2(-dx, -dz);
        }
      } else if (e.type === "stalker") {
        if (dist < 6.5 && target.alive) {
          const dx = target.x - e.x;
          const dz = target.z - e.z;
          const d = Math.max(0.01, Math.hypot(dx, dz));
          e.x += dx / d * (e.speed * 1.15) * dt;
          e.z += dz / d * (e.speed * 1.15) * dt;
          e.group.rotation.y = Math.atan2(-dx, -dz);
        } else {
          e.x = e.homeX + Math.sin(e.phase * 0.5) * e.patrolWidth;
          e.group.rotation.y = Math.cos(e.phase * 0.5) > 0 ? -Math.PI * 0.5 : Math.PI * 0.5;
        }
      } else if (e.type === "mimic") {
        if (dist < 4.8 && target.alive) {
          const dx = target.x - e.x;
          const dz = target.z - e.z;
          const d = Math.max(0.01, Math.hypot(dx, dz));
          e.x += dx / d * (e.speed * 1.25) * dt;
          e.z += dz / d * (e.speed * 1.25) * dt;
          e.group.rotation.y = Math.atan2(-dx, -dz);
        }
      }
      e.group.position.set(e.x, e.y, e.z);
      const sw = Math.sin(e.phase * 2) * 0.65;
      if (e.leftArm) e.leftArm.rotation.x = sw;
      if (e.rightArm) e.rightArm.rotation.x = -sw;
      if (e.leftLeg) e.leftLeg.rotation.x = -sw;
      if (e.rightLeg) e.rightLeg.rotation.x = sw;
      for (const p of players) {
        if (!p.alive || p.invulnTimer > 0) continue;
        if (Math.hypot(p.x - e.x, p.z - e.z) < 0.95 && p.y < 1.65) {
          this.killPlayer(p, `CAUGHT BY ${e.type.toUpperCase()}`);
        }
      }
    }
  }
  updateBoss(dt) {
    const b = this.boss;
    if (!b || b.hp <= 0) return;
    const enraged = 4 - b.hp;
    b.beamAngle += dt * (0.95 + enraged * 0.42);
    b.beamMesh.rotation.y = b.beamAngle;
    if (b.leftArm) b.leftArm.rotation.x = Math.sin(this.elapsed * 3) * 0.5;
    if (b.rightArm) b.rightArm.rotation.x = -Math.sin(this.elapsed * 3) * 0.5;
    const dx = this.p1.x - b.x;
    const dz = this.p1.z - b.z;
    const dist = Math.hypot(dx, dz);
    if (this.p1.alive && this.p1.invulnTimer <= 0 && dist < 7.2 && dist > 1.2) {
      const cos = Math.cos(-b.beamAngle);
      const sin = Math.sin(-b.beamAngle);
      const localZ = Math.abs(dx * sin + dz * cos);
      if (localZ < 0.48 && this.p1.y < 1.25 && !this.p1.sliding) {
        this.killPlayer(this.p1, `SCORCHED BY ${b.name}`);
      }
    }
    b.attackTimer -= dt;
    if (b.attackTimer <= 0 && !b.waveActive && dist < 18) {
      b.waveActive = true;
      b.waveRadius = 1.2;
      b.waveMesh.visible = true;
      b.attackTimer = Math.max(2.2, 4.2 - enraged * 0.6);
      this.camShake = Math.max(this.camShake, 0.35);
      this.sound.playTrapTrigger();
    }
    if (b.waveActive) {
      b.waveRadius += dt * (5.2 + enraged * 1.4);
      b.waveMesh.scale.set(b.waveRadius, b.waveRadius, 1);
      if (this.p1.alive && this.p1.invulnTimer <= 0) {
        if (Math.abs(dist - b.waveRadius) < 0.65 && this.p1.y < 0.65) {
          this.killPlayer(this.p1, `SHOCKWAVE FROM ${b.name}`);
        }
      }
      if (b.waveRadius > 13.5) {
        b.waveActive = false;
        b.waveMesh.visible = false;
      }
    }
  }
  updateCheckpointsAndSurprises(dt) {
    for (const cp of this.checkpoints) {
      if (cp.crystalMesh) cp.crystalMesh.rotation.y += 0.04;
      if (cp.activated) continue;
      if (Math.hypot(this.p1.x - cp.x, this.p1.z - cp.z) < 2.2) {
        if (!cp.switchActivated) {
          this.cb.onAlert("ACTIVATE THE NEARBY SWITCH FIRST!", "#fbbf24");
          continue;
        }
        cp.activated = true;
        this.activeCheckpointIdx = cp.index;
        this.activeRespawn = { x: cp.x, y: cp.y + 0.4, z: cp.z + 1 };
        this.sound.playCheckpoint();
        this.spawnBurst(cp.x, 1.5, cp.z, 3718648, 16);
        this.cb.onAlert(`CHECKPOINT ${cp.index} ACTIVATED!`, "#38bdf8");
        this.pooledLightB.color.setHex(3718648);
        this.pooledLightB.position.set(cp.x, 2.2, cp.z);
        this.pooledLightB.intensity = 10;
      }
    }
    for (const fcp of this.fakeCheckpoints) {
      if (fcp.triggered) continue;
      fcp.flickerPhase += dt * 6.5;
      const jitter = Math.sin(fcp.flickerPhase * 2.7) * Math.sin(fcp.flickerPhase * 6.1);
      const flickerIntensity = 1.25 + jitter * 0.65 + (Math.sin(fcp.flickerPhase * 13) > 0.86 ? -0.75 : 0);
      if (fcp.crystalMesh) {
        fcp.crystalMesh.rotation.y += dt * (2.6 + jitter * 1.1);
      }
      for (const m of fcp.emissiveMats) {
        m.emissiveIntensity = Math.max(0.25, flickerIntensity);
      }
      const ringScale = 0.96 + Math.sin(fcp.flickerPhase * 1.9) * 0.09;
      fcp.haloRing.scale.set(ringScale, ringScale, 1);
      if (this.p1.alive && Math.hypot(this.p1.x - fcp.x, this.p1.z - fcp.z) < 2.35) {
        fcp.triggered = true;
        fcp.group.visible = false;
        fcp.haloRing.visible = false;
        this.sound.playMirageShatter();
        this.sound.triggerEerieSilence(1300);
        this.camShake = Math.max(this.camShake, 0.52);
        const flashRgba = fcp.tint === "violet" ? "rgba(147, 51, 234, 0.36)" : "rgba(132, 204, 22, 0.30)";
        const borderHex = fcp.tint === "violet" ? "#c084fc" : "#a3e635";
        this.cb.onScreenFlash(flashRgba, 240);
        this.cb.onAlert(fcp.message, borderHex);
        this.pooledLightB.color.setHex(fcp.baseColorHex);
        this.pooledLightB.position.set(fcp.x, 2.2, fcp.z);
        this.pooledLightB.intensity = 14;
        this.spawnBurst(fcp.x, 1.4, fcp.z, fcp.baseColorHex, 20);
        this.spawnBurst(fcp.x, 1, fcp.z, 14870768, 10);
        if (fcp.linkedEnemyId) {
          const enemy = this.enemies.find((e) => e.id === fcp.linkedEnemyId);
          if (enemy) {
            enemy.dormant = false;
            enemy.revealed = true;
            enemy.active = true;
            enemy.wakeDelay = 0.72;
            enemy.group.visible = true;
            this.spawnBurst(enemy.x, 1.2, enemy.z, fcp.baseColorHex, 16);
          }
        }
        if (fcp.linkedTrapId) {
          const trap = this.traps.find((t) => t.id === fcp.linkedTrapId);
          if (trap) {
            trap.dormant = false;
            trap.active = true;
            trap.phase = -Math.PI * 0.5;
            this.spawnBurst(trap.x, 0.35, trap.z, fcp.baseColorHex, 10);
          }
        }
      }
    }
    for (const iw of this.illusoryWalls) {
      iw.phase += dt * 3.2;
      const dx = Math.max(0, Math.abs(this.p1.x - iw.x) - iw.w * 0.5);
      const dz = Math.max(0, Math.abs(this.p1.z - iw.z) - iw.d * 0.5);
      const edgeDist = Math.hypot(dx, dz);
      if (!iw.revealed) {
        const proximity = Math.max(0, 1 - edgeDist / 9);
        iw.material.emissiveIntensity = 0.08 + proximity * 0.16 + Math.sin(iw.phase) * 0.04;
        iw.trimMaterial.opacity = 0.22 + proximity * 0.34 + Math.sin(iw.phase * 1.6) * 0.08;
        const triggerDist = iw.behavior === "blocking_dissolve" ? 4.2 : 2.8;
        if (this.p1.alive && edgeDist < triggerDist) {
          iw.revealed = true;
          this.sound.playIllusionDissolve();
          this.cb.onAlert(iw.revealMessage, "#5eead4");
          const burstColor = iw.behavior === "pass_through" ? 6220500 : 10980346;
          this.spawnBurst(iw.x, 1.6, iw.z, burstColor, 18);
          this.spawnBurst(iw.x, 2.2, iw.z, 13630206, 10);
          if (iw.behavior === "blocking_dissolve") {
            this.cb.onScreenFlash("rgba(94, 234, 212, 0.18)", 160);
            this.camShake = Math.max(this.camShake, 0.2);
            if (iw.linkedEnemyId) {
              const enemy = this.enemies.find((e) => e.id === iw.linkedEnemyId);
              if (enemy) {
                enemy.dormant = false;
                enemy.revealed = true;
                enemy.active = true;
                enemy.wakeDelay = 0.68;
                enemy.group.visible = true;
                this.spawnBurst(enemy.x, 1.2, enemy.z, 10980346, 14);
              }
            }
          }
        }
      } else {
        if (iw.behavior === "blocking_dissolve") {
          if (iw.dissolveProgress < 1) {
            iw.dissolveProgress = Math.min(1, iw.dissolveProgress + dt * 2.2);
            const alpha = Math.max(0, 1 - iw.dissolveProgress);
            iw.material.opacity = alpha * 0.96;
            iw.material.emissiveIntensity = 0.25 + iw.dissolveProgress * 1.4;
            iw.trimMaterial.opacity = alpha * 0.55;
            iw.mesh.position.y = iw.y + iw.dissolveProgress * 0.75;
            if (iw.dissolveProgress >= 1) {
              iw.mesh.visible = false;
              iw.trimMesh.visible = false;
            }
          }
        } else {
          const targetOpacity = edgeDist < 3.4 ? 0.18 : 0.3;
          iw.material.opacity += (targetOpacity - iw.material.opacity) * Math.min(1, 7 * dt);
          iw.material.emissiveIntensity = 0.32 + Math.sin(iw.phase * 2) * 0.08;
          iw.trimMaterial.opacity = 0.22;
        }
      }
    }
    for (const s of this.currentLevelDef.surprises) {
      if (this.surprisesTriggered.has(s.id)) continue;
      if (this.p1.z < s.triggerZ) {
        this.surprisesTriggered.add(s.id);
        if (s.type === "eerie_silence") {
          this.sound.triggerEerieSilence(1900);
          this.cb.onAlert(s.message, "#94a3b8");
        } else if (s.type === "fake_scare") {
          this.sound.playHorrorSting();
          this.cb.onScreenFlash("rgba(255, 255, 255, 0.32)", 160);
          this.camShake = Math.max(this.camShake, 0.45);
          this.cb.onAlert(s.message, "#f43f5e");
        } else if (s.type === "fake_exit" && this.fakeGoalMesh && !this.fakeGoalBroken) {
          this.fakeGoalBroken = true;
          this.fakeGoalMesh.visible = false;
          this.sound.playHorrorSting();
          this.camShake = 0.65;
          this.cb.onScreenFlash("rgba(220, 20, 40, 0.45)", 250);
          this.spawnBurst(this.fakeGoalMesh.position.x, 2, this.fakeGoalMesh.position.z, 16726832, 24);
          this.cb.onAlert(s.message, "#ff3b30");
        }
      }
    }
  }
  updateCoinsAndGoal(dt) {
    this.animateCoinsAndPortals(dt);
    for (const c of this.coins) {
      if (c.collected) continue;
      if (Math.hypot(this.p1.x - c.x, this.p1.z - c.z) < 1.15 && Math.abs(this.p1.y + 0.8 - c.y) < 1.35) {
        c.collected = true;
        c.mesh.visible = false;
        this.runCoins += c.value;
        this.sound.playCoin(c.isRelic);
        this.cb.onCoinCollected(c.value, c.isRelic);
        if (c.isRelic) {
          this.cb.onAlert(`RARE RELIC FOUND! +${c.value} COINS`, "#38bdf8");
          this.spawnBurst(c.x, c.y, c.z, 3718648, 12);
        }
      }
    }
    const g = this.currentLevelDef.goal;
    const bossLocked = this.boss !== null && this.boss.hp > 0;
    if (!bossLocked && this.p1.alive && Math.hypot(this.p1.x - g.x, this.p1.z - g.z) < 2.2) {
      this.finishLevel("PLAYER 1");
      return;
    }
    if (!bossLocked && this.p2 && this.p2.alive && Math.hypot(this.p2.x - g.x, this.p2.z - g.z) < 2.2) {
      this.finishLevel("PLAYER 2");
    }
  }
  updateLava(dt) {
    if (!this.lavaMesh) return;
    this.lavaY = -2.2 + Math.sin(this.elapsed * 0.9) * 1.45;
    this.lavaMesh.position.y = this.lavaY;
    if (this.p1.alive && this.p1.invulnTimer <= 0 && this.p1.y < this.lavaY + 0.15) {
      this.killPlayer(this.p1, "ENGULFED BY RISING LAVA");
    }
  }
  finishLevel(winner) {
    this.screen = "victory";
    this.sound.playVictory();
    this.syncWindowState();
    this.cb.onLevelComplete({
      level: this.currentLevelNum,
      timeSec: this.elapsed,
      coinsEarned: this.runCoins,
      livesLeft: this.p1.lives,
      mode: this.mode,
      winner,
      isBoss: this.currentLevelDef.isBoss
    });
  }
  killPlayer(p, reason) {
    if (!p.alive) return;
    p.alive = false;
    p.lives = Math.max(0, p.lives - 1);
    p.group.visible = false;
    p.shadowDecal.visible = false;
    p.respawnTimer = 1.15;
    this.sound.playDeath();
    this.camShake = 0.75;
    this.camZoomOffset = -1.8;
    this.cb.onScreenFlash("rgba(210, 18, 28, 0.58)", 320);
    this.spawnBurst(p.x, p.y + 0.9, p.z, 16726832, 24);
    this.spawnBurst(p.x, p.y + 0.9, p.z, 9741240, 14);
    if (p.id === "p1") {
      this.levelDeaths++;
      this.cb.onDeath();
      if (p.lives <= 0) {
        this.cb.onAlert(`${reason} \u2014 0 LIVES LEFT!`, "#ff3b30");
        window.setTimeout(() => {
          if (this.screen === "playing" && this.p1.lives <= 0) {
            this.screen = "gameover";
            this.syncWindowState();
            this.cb.onGameOver({
              level: this.currentLevelNum,
              deaths: this.levelDeaths,
              coinsEarned: this.runCoins
            });
          }
        }, 900);
      } else {
        this.cb.onAlert(`${reason} \u2014 ${p.lives} ${p.lives === 1 ? "LIFE" : "LIVES"} LEFT`, "#ff453a");
      }
    } else if (p.lives <= 0) {
      this.finishLevel("PLAYER 1 (P2 OUT OF LIVES)");
    }
    this.syncWindowState();
    this.cb.onHudUpdate();
  }
  respawnPlayer(p) {
    if (p.lives <= 0) return;
    p.alive = true;
    p.x = this.activeRespawn.x + (p.id === "p2" ? 1.5 : 0);
    p.y = this.activeRespawn.y;
    p.z = this.activeRespawn.z;
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.grounded = false;
    p.coyoteTimer = 0;
    p.jumpBuffer = 0;
    p.sliding = false;
    p.slideTimer = 0;
    p.invulnTimer = 1.4;
    p.group.visible = true;
    p.group.position.set(p.x, p.y, p.z);
    this.spawnBurst(p.x, p.y + 0.9, p.z, 3718648, 12);
    this.syncWindowState();
  }
  spawnBurst(x, y, z, color, count) {
    if (this.particles.length > 140) return;
    const mat = new THREE2.MeshBasicMaterial({ color });
    for (let i = 0; i < count; i++) {
      const m = new THREE2.Mesh(this.particleGeo, mat);
      m.position.set(x, y, z);
      this.levelGroup.add(m);
      this.particles.push({
        mesh: m,
        vx: (Math.random() - 0.5) * 9,
        vy: 3 + Math.random() * 7,
        vz: (Math.random() - 0.5) * 9,
        life: 0.45 + Math.random() * 0.45,
        maxLife: 0.9
      });
    }
  }
  updateParticles(dt) {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const pt = this.particles[i];
      pt.life -= dt;
      if (pt.life <= 0) {
        this.levelGroup.remove(pt.mesh);
        this.particles.splice(i, 1);
        continue;
      }
      pt.vy += GRAVITY * 0.55 * dt;
      pt.mesh.position.x += pt.vx * dt;
      pt.mesh.position.y += pt.vy * dt;
      pt.mesh.position.z += pt.vz * dt;
      pt.mesh.rotation.x += 6 * dt;
      pt.mesh.rotation.y += 5 * dt;
      const s = Math.max(0.05, pt.life / pt.maxLife);
      pt.mesh.scale.setScalar(s);
    }
  }
  updateCamera(dt, snap) {
    const focusX = this.p2 ? (this.p1.x + this.p2.x) * 0.5 : this.p1.x;
    const focusY = this.p2 ? Math.max(this.p1.y, this.p2.y) : this.p1.y;
    const focusZ = this.p2 ? Math.min(this.p1.z, this.p2.z) + 2 : this.p1.z;
    const camDistZ = (this.p2 ? 11.5 : 8.4) + this.camZoomOffset;
    const camHeight = this.p2 ? 7.4 : 4.8;
    this.camZoomOffset += (0 - this.camZoomOffset) * Math.min(1, 5 * dt);
    const desiredPos = new THREE2.Vector3(focusX * 0.65, Math.max(2.6, focusY + camHeight), focusZ + camDistZ);
    const desiredTarget = new THREE2.Vector3(focusX * 0.85, Math.max(0.8, focusY + 1.3), focusZ - 4.2);
    if (snap) {
      this.camera.position.copy(desiredPos);
      this.camTarget.copy(desiredTarget);
    } else {
      const k = Math.min(1, 7.5 * dt);
      this.camera.position.lerp(desiredPos, k);
      this.camTarget.lerp(desiredTarget, k);
    }
    if (this.camShake > 0.01) {
      this.camera.position.x += (Math.random() - 0.5) * this.camShake * 0.85;
      this.camera.position.y += (Math.random() - 0.5) * this.camShake * 0.65;
      this.camShake *= Math.pow(0.04, dt);
    } else {
      this.camShake = 0;
    }
    this.camera.lookAt(this.camTarget);
    this.skyMesh.position.copy(this.camera.position);
    this.dirLight.position.set(focusX + 14, focusY + 24, focusZ + 14);
    this.dirLight.target.position.set(focusX, focusY, focusZ - 4);
  }
  getLevelDef() {
    return this.currentLevelDef;
  }
  getBossState() {
    if (!this.boss) return null;
    return { name: this.boss.name, hp: this.boss.hp, maxHp: this.boss.maxHp };
  }
};

// src/ui.ts
var UIController = class {
  engine;
  sound;
  save;
  titleScreen = document.getElementById("title-screen");
  hud = document.getElementById("hud");
  touchControls = document.getElementById("touch-controls");
  fxOverlay = document.getElementById("fx-overlay");
  menuCoinsPill = document.getElementById("menu-coins-pill");
  menuProgressPill = document.getElementById("menu-progress-pill");
  btnPlay = document.getElementById("btn-play");
  btnMenuMute = document.getElementById("btn-menu-mute");
  hudLives = document.getElementById("hud-lives");
  hudLivesLabel = document.getElementById("hud-lives-label");
  hudStageTag = document.getElementById("hud-stage-tag");
  hudCpTag = document.getElementById("hud-cp-tag");
  hudCoins = document.getElementById("hud-coins");
  hudTimer = document.getElementById("hud-timer");
  hudAlert = document.getElementById("hud-alert");
  hudInteract = document.getElementById("hud-interact");
  hudBossBar = document.getElementById("hud-boss-bar");
  hudBossName = document.getElementById("hud-boss-name");
  hudBossHp = document.getElementById("hud-boss-hp");
  hudBossFill = document.getElementById("hud-boss-fill");
  btnHudMute = document.getElementById("btn-hud-mute");
  modalBackdrop = document.getElementById("modal-backdrop");
  modalTitle = document.getElementById("modal-title");
  modalBody = document.getElementById("modal-body");
  alertTimer = null;
  flashTimer = null;
  selectedWorldTab = 1;
  isTouchDevice = false;
  resetTouchVisuals = () => {
  };
  constructor(engine, sound, save) {
    this.engine = engine;
    this.sound = sound;
    this.save = save;
    this.isTouchDevice = this.detectTouchCapable();
    this.bindMenuButtons();
    this.bindTouchControls();
    this.bindGlobalTouchAndViewportListeners();
    this.refreshTitleStats();
    this.updateMuteButtons();
  }
  detectTouchCapable() {
    return window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(any-pointer: coarse)").matches || navigator.maxTouchPoints > 0 || "ontouchstart" in window;
  }
  shouldAutoShowTouchControls() {
    if (this.isTouchDevice) return true;
    const w = window.innerWidth;
    const h = window.innerHeight;
    return w <= 768 || h > w && w <= 900;
  }
  bindGlobalTouchAndViewportListeners() {
    const onTouchDetected = () => {
      if (!this.isTouchDevice) {
        this.isTouchDevice = true;
        this.syncTouchVisibility();
      }
    };
    window.addEventListener("touchstart", onTouchDetected, { passive: true });
    window.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch" || e.pointerType === "pen") {
        onTouchDetected();
      }
    });
    window.addEventListener("resize", () => {
      this.syncTouchVisibility();
    });
    const coarseMql = window.matchMedia("(pointer: coarse)");
    const onMediaChange = () => {
      if (this.detectTouchCapable()) {
        this.isTouchDevice = true;
      }
      this.syncTouchVisibility();
    };
    if (typeof coarseMql.addEventListener === "function") {
      coarseMql.addEventListener("change", onMediaChange);
    }
    window.addEventListener("blur", () => {
      this.resetTouchVisuals();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.resetTouchVisuals();
      }
    });
  }
  unlockAndClick() {
    this.sound.unlock();
    this.sound.playClick();
  }
  bindMenuButtons() {
    this.btnPlay.addEventListener("click", () => {
      this.unlockAndClick();
      this.startRun(this.save.currentLevel || 1, "campaign");
    });
    document.getElementById("btn-daily").addEventListener("click", () => {
      this.unlockAndClick();
      this.startRun(1, "daily");
    });
    document.getElementById("btn-mp").addEventListener("click", () => {
      this.unlockAndClick();
      this.startRun(this.save.currentLevel || 1, "multiplayer");
    });
    document.getElementById("btn-worlds").addEventListener("click", () => {
      this.unlockAndClick();
      this.openWorldsModal();
    });
    document.getElementById("btn-shop").addEventListener("click", () => {
      this.unlockAndClick();
      this.openShopModal();
    });
    document.getElementById("btn-achievements").addEventListener("click", () => {
      this.unlockAndClick();
      this.openAchievementsModal();
    });
    document.getElementById("btn-leaderboard").addEventListener("click", () => {
      this.unlockAndClick();
      this.openLeaderboardModal();
    });
    document.getElementById("btn-settings").addEventListener("click", () => {
      this.unlockAndClick();
      this.openSettingsModal();
    });
    const toggleMute = () => {
      this.sound.unlock();
      const muted = this.sound.toggleMute();
      this.save.settings.muted = muted;
      this.updateMuteButtons();
      void persistSave(this.save);
    };
    this.btnMenuMute.addEventListener("click", toggleMute);
    this.btnHudMute.addEventListener("click", toggleMute);
    document.getElementById("btn-hud-pause").addEventListener("click", () => {
      this.unlockAndClick();
      this.openPauseModal();
    });
    document.getElementById("btn-modal-close").addEventListener("click", () => {
      this.unlockAndClick();
      this.closeModal();
    });
    window.addEventListener("keydown", (e) => {
      if (e.code === "Escape") {
        if (!this.modalBackdrop.classList.contains("hidden")) {
          this.closeModal();
        } else if (this.engine.screen === "playing") {
          this.openPauseModal();
        }
      }
    });
  }
  bindTouchControls() {
    const joy = document.getElementById("touch-joystick");
    const knob = document.getElementById("touch-knob");
    let joyPointerId = null;
    const maxR = 44;
    const deadzone = 0.08;
    this.touchControls.addEventListener("contextmenu", (e) => e.preventDefault());
    this.touchControls.addEventListener("selectstart", (e) => e.preventDefault());
    const updateStick = (clientX, clientY) => {
      const rect = joy.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      let dx = clientX - cx;
      let dy = clientY - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > maxR) {
        dx = dx / dist * maxR;
        dy = dy / dist * maxR;
      }
      knob.style.transform = `translate(${dx}px, ${dy}px)`;
      const nx = dx / maxR;
      const ny = dy / maxR;
      const mag = Math.hypot(nx, ny);
      if (mag < deadzone) {
        this.engine.touchInput.moveX = 0;
        this.engine.touchInput.moveZ = 0;
      } else {
        this.engine.touchInput.moveX = nx;
        this.engine.touchInput.moveZ = ny;
      }
    };
    const clearStick = () => {
      joyPointerId = null;
      knob.style.transform = "translate(0px, 0px)";
      this.engine.touchInput.moveX = 0;
      this.engine.touchInput.moveZ = 0;
    };
    joy.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      this.sound.unlock();
      if (e.pointerType === "touch" || e.pointerType === "pen") {
        this.isTouchDevice = true;
      }
      joyPointerId = e.pointerId;
      try {
        joy.setPointerCapture(e.pointerId);
      } catch {
      }
      updateStick(e.clientX, e.clientY);
    });
    window.addEventListener("pointermove", (e) => {
      if (joyPointerId === null || e.pointerId !== joyPointerId) return;
      e.preventDefault();
      updateStick(e.clientX, e.clientY);
    }, { passive: false });
    const onStickEnd = (e) => {
      if (joyPointerId === null || e.pointerId !== joyPointerId) return;
      clearStick();
    };
    window.addEventListener("pointerup", onStickEnd);
    window.addEventListener("pointercancel", onStickEnd);
    joy.addEventListener("lostpointercapture", () => {
      if (joyPointerId !== null) clearStick();
    });
    const buttonResetters = [];
    const bindBtn = (id, key) => {
      const el = document.getElementById(id);
      const activePointers = /* @__PURE__ */ new Set();
      const releaseAll = () => {
        activePointers.clear();
        el.classList.remove("pressed");
        this.engine.touchInput[key] = false;
      };
      buttonResetters.push(releaseAll);
      el.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        this.sound.unlock();
        if (e.pointerType === "touch" || e.pointerType === "pen") {
          this.isTouchDevice = true;
        }
        activePointers.add(e.pointerId);
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
        }
        el.classList.add("pressed");
        this.engine.touchInput[key] = true;
      });
      const releasePointer = (e) => {
        if (!activePointers.delete(e.pointerId)) return;
        if (activePointers.size === 0) {
          el.classList.remove("pressed");
          this.engine.touchInput[key] = false;
        }
      };
      window.addEventListener("pointerup", releasePointer);
      window.addEventListener("pointercancel", releasePointer);
      el.addEventListener("lostpointercapture", (e) => {
        if (activePointers.delete(e.pointerId) && activePointers.size === 0) {
          el.classList.remove("pressed");
          this.engine.touchInput[key] = false;
        }
      });
    };
    bindBtn("tbtn-jump", "jump");
    bindBtn("tbtn-slide", "slide");
    bindBtn("tbtn-run", "run");
    bindBtn("tbtn-interact", "interact");
    this.resetTouchVisuals = () => {
      clearStick();
      for (const resetBtn of buttonResetters) resetBtn();
      this.engine.resetTouchInput();
    };
  }
  showTitle() {
    this.resetTouchVisuals();
    this.closeModal(false);
    this.engine.returnToTitle();
    this.titleScreen.classList.remove("hidden");
    this.hud.classList.add("hidden");
    this.hud.classList.remove("has-touch");
    this.touchControls.classList.remove("active");
    this.refreshTitleStats();
  }
  startRun(levelNum, mode) {
    this.resetTouchVisuals();
    this.closeModal(false);
    this.titleScreen.classList.add("hidden");
    this.hud.classList.remove("hidden");
    this.engine.startLevel(levelNum, mode);
    this.syncTouchVisibility();
    this.updateHud();
  }
  syncTouchVisibility() {
    const pref = this.save.settings.showTouchControls;
    const modalOpen = !this.modalBackdrop.classList.contains("hidden");
    const show = this.engine.screen === "playing" && !modalOpen && (pref === "on" || pref === "auto" && this.shouldAutoShowTouchControls());
    this.touchControls.classList.toggle("active", show);
    this.hud.classList.toggle("has-touch", show);
  }
  refreshTitleStats() {
    this.menuCoinsPill.textContent = `COINS: ${this.save.coins}`;
    this.menuProgressPill.textContent = `UNLOCKED: ${this.save.unlockedLevel} / 100`;
    this.btnPlay.textContent = `PLAY LEVEL ${this.save.currentLevel}`;
  }
  updateMuteButtons() {
    const muted = this.sound.isMuted();
    this.btnMenuMute.textContent = muted ? "SFX: OFF" : "SFX: ON";
    this.btnHudMute.textContent = muted ? "MUTE" : "SFX";
  }
  updateHud() {
    if (this.engine.screen !== "playing") return;
    const lives = this.engine.p1?.lives ?? 3;
    const icons = this.hudLives.querySelectorAll(".life-icon");
    icons.forEach((el, idx) => {
      el.classList.toggle("lost", idx >= lives);
    });
    this.hudLivesLabel.textContent = `${lives} ${lives === 1 ? "LIFE" : "LIVES"}`;
    const def = this.engine.getLevelDef();
    this.hudStageTag.textContent = def.title;
    this.hudCpTag.textContent = this.engine.activeCheckpointIdx > 0 ? `CHECKPOINT: #${this.engine.activeCheckpointIdx}` : "CHECKPOINT: START";
    this.hudCoins.textContent = `COINS: ${this.save.coins}`;
    this.hudTimer.textContent = this.formatTime(this.engine.elapsed);
    const boss = this.engine.getBossState();
    if (boss && boss.hp > 0) {
      this.hudBossBar.classList.add("show");
      this.hudBossName.textContent = boss.name;
      this.hudBossHp.textContent = `${boss.hp} / ${boss.maxHp} CORES`;
      this.hudBossFill.style.width = `${boss.hp / boss.maxHp * 100}%`;
    } else {
      this.hudBossBar.classList.remove("show");
    }
  }
  showAlert(msg, borderColor) {
    this.hudAlert.textContent = msg;
    this.hudAlert.style.borderColor = borderColor ?? "#ff6b63";
    this.hudAlert.classList.add("show");
    if (this.alertTimer !== null) window.clearTimeout(this.alertTimer);
    this.alertTimer = window.setTimeout(() => {
      this.hudAlert.classList.remove("show");
      this.alertTimer = null;
    }, 2400);
  }
  setInteractPrompt(text) {
    if (text) {
      this.hudInteract.textContent = this.isTouchDevice ? text.replace("[E]", "TAP USE:") : text;
      this.hudInteract.classList.add("show");
    } else {
      this.hudInteract.classList.remove("show");
    }
  }
  flashScreen(rgba, durationMs = 220) {
    this.fxOverlay.style.background = rgba;
    this.fxOverlay.style.opacity = "1";
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => {
      this.fxOverlay.style.opacity = "0";
      this.flashTimer = null;
    }, durationMs);
  }
  openModal(title, html) {
    this.resetTouchVisuals();
    this.modalTitle.textContent = title;
    this.modalBody.innerHTML = html;
    this.modalBackdrop.classList.remove("hidden");
    this.touchControls.classList.remove("active");
    this.hud.classList.remove("has-touch");
  }
  closeModal(resumeIfPaused = true) {
    this.modalBackdrop.classList.add("hidden");
    if (resumeIfPaused && this.engine.screen === "paused") {
      window.game?.resume();
      this.syncTouchVisibility();
      const canvas = document.getElementById("game-canvas");
      try {
        canvas?.focus({ preventScroll: true });
      } catch {
      }
    }
  }
  openPauseModal() {
    window.game?.pause();
    this.openModal(
      "PAUSED",
      `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <button class="btn btn-primary" id="m-resume">RESUME RUN</button>
        <button class="btn" id="m-restart">RESTART LEVEL (3 LIVES)</button>
        <button class="btn" id="m-settings">SETTINGS</button>
        <button class="btn" id="m-menu">MAIN MENU</button>
      </div>
      `
    );
    document.getElementById("m-resume").onclick = () => {
      this.unlockAndClick();
      this.closeModal(true);
    };
    document.getElementById("m-restart").onclick = () => {
      this.unlockAndClick();
      this.startRun(this.engine.currentLevelNum, this.engine.mode);
    };
    document.getElementById("m-settings").onclick = () => {
      this.unlockAndClick();
      this.openSettingsModal();
    };
    document.getElementById("m-menu").onclick = () => {
      this.unlockAndClick();
      this.showTitle();
    };
  }
  showGameOverModal(stats) {
    this.openModal(
      "OUT OF LIVES \u2014 GAME OVER",
      `
      <div class="card" style="text-align:center;border-color:#ff3b30;">
        <div class="card-title" style="font-size:20px;color:#ff5b52;">ALL 3 LIVES CONSUMED</div>
        <div class="card-sub">Level ${stats.level} &bull; Coins Kept: +${stats.coinsEarned}</div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center;">
        <button class="btn btn-primary" id="go-retry">RETRY LEVEL ${stats.level}</button>
        <button class="btn" id="go-menu">MAIN MENU</button>
      </div>
      `
    );
    document.getElementById("go-retry").onclick = () => {
      this.unlockAndClick();
      this.startRun(stats.level, this.engine.mode);
    };
    document.getElementById("go-menu").onclick = () => {
      this.unlockAndClick();
      this.showTitle();
    };
  }
  showVictoryModal(stats) {
    const nextLvl = Math.min(100, stats.level + 1);
    const headline = stats.mode === "multiplayer" ? `${stats.winner ?? "PLAYER 1"} WINS THE RACE!` : stats.mode === "daily" ? `DAILY CHALLENGE CLEARED (${todayDateKey()})!` : stats.isBoss ? `WORLD BOSS DEFEATED!` : `LEVEL ${stats.level} SURVIVED!`;
    this.openModal(
      "STAGE COMPLETE",
      `
      <div class="card" style="text-align:center;border-color:#4ade80;">
        <div class="card-title" style="font-size:20px;color:#4ade80;">${headline}</div>
        <div class="card-sub">Time: ${this.formatTime(stats.timeSec)} &bull; Lives Left: ${stats.livesLeft}/3 &bull; Bonus Coins: +${stats.coinsEarned + 20}</div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center;">
        ${stats.mode === "campaign" && stats.level < 100 ? `<button class="btn btn-primary" id="v-next">NEXT LEVEL (${nextLvl})</button>` : ""}
        <button class="btn" id="v-replay">REPLAY</button>
        <button class="btn" id="v-menu">MAIN MENU</button>
      </div>
      `
    );
    const nextBtn = document.getElementById("v-next");
    if (nextBtn) {
      nextBtn.onclick = () => {
        this.unlockAndClick();
        this.startRun(nextLvl, "campaign");
      };
    }
    document.getElementById("v-replay").onclick = () => {
      this.unlockAndClick();
      this.startRun(stats.level, stats.mode);
    };
    document.getElementById("v-menu").onclick = () => {
      this.unlockAndClick();
      this.showTitle();
    };
  }
  openWorldsModal() {
    const render = () => {
      const world = WORLDS[this.selectedWorldTab - 1];
      const tabsHtml = WORLDS.map(
        (w) => `
          <button class="btn btn-sm ${w.id === this.selectedWorldTab ? "btn-primary" : ""}" data-world="${w.id}">
            W${w.id}: ${w.name.split(" ")[0]}
          </button>`
      ).join("");
      const startLvl = (world.id - 1) * 10 + 1;
      const levelsHtml = Array.from({ length: 10 }, (_, i) => {
        const lvl = startLvl + i;
        const unlocked = lvl <= this.save.unlockedLevel;
        const cleared = Boolean(this.save.bestTimes[String(lvl)]);
        const isBoss = i === 9;
        return `
          <button class="btn level-btn ${unlocked ? "" : "locked"} ${isBoss ? "boss-lvl" : ""} ${cleared ? "cleared" : ""}"
            data-lvl="${lvl}" ${unlocked ? "" : "disabled"}>
            <span>${lvl}</span>
            <span style="font-size:10px;color:${isBoss ? "#fca5a5" : "#94a3b8"};">${isBoss ? "BOSS" : cleared ? "DONE" : unlocked ? "OPEN" : "LOCK"}</span>
          </button>`;
      }).join("");
      this.openModal(
        "10 WORLDS \u2022 100 LEVELS",
        `
        <div style="display:flex;flex-wrap:wrap;gap:6px;">${tabsHtml}</div>
        <div class="card">
          <div class="card-title">WORLD ${world.id}: ${world.name}</div>
          <div class="card-sub">${world.subtitle} &bull; Boss: ${world.bossName}</div>
        </div>
        <div class="level-grid">${levelsHtml}</div>
        `
      );
      this.modalBody.querySelectorAll("[data-world]").forEach((b) => {
        b.onclick = () => {
          this.unlockAndClick();
          this.selectedWorldTab = Number(b.dataset.world);
          render();
        };
      });
      this.modalBody.querySelectorAll("[data-lvl]").forEach((b) => {
        b.onclick = () => {
          const lvl = Number(b.dataset.lvl);
          if (lvl <= this.save.unlockedLevel) {
            this.unlockAndClick();
            this.save.currentLevel = lvl;
            void persistSave(this.save);
            this.startRun(lvl, "campaign");
          }
        };
      });
    };
    render();
  }
  openShopModal() {
    const render = () => {
      const cards = SKINS.map((sk) => {
        const owned = this.save.ownedSkins.includes(sk.id);
        const equipped = this.save.equippedSkin === sk.id;
        const hex = (n) => `#${n.toString(16).padStart(6, "0")}`;
        return `
          <div class="card ${equipped ? "active-card" : ""}">
            <div class="swatch" style="background:linear-gradient(90deg, ${hex(sk.suitColor)}, ${hex(sk.armorColor)}, ${hex(sk.visorColor)});"></div>
            <div class="card-title">${sk.name}</div>
            <div class="card-sub">${sk.description}</div>
            <button class="btn btn-sm ${equipped ? "btn-accent" : owned ? "" : "btn-gold"}" data-skin="${sk.id}">
              ${equipped ? "EQUIPPED" : owned ? "EQUIP" : `BUY (${sk.cost} COINS)`}
            </button>
          </div>`;
      }).join("");
      this.openModal(
        `SKINS SHOP \u2022 ${this.save.coins} COINS`,
        `<div class="grid-cards">${cards}</div>`
      );
      this.modalBody.querySelectorAll("[data-skin]").forEach((b) => {
        b.onclick = () => {
          this.unlockAndClick();
          const sk = SKINS.find((s) => s.id === b.dataset.skin);
          if (!sk) return;
          if (this.save.ownedSkins.includes(sk.id)) {
            this.save.equippedSkin = sk.id;
            this.engine.applySkin(sk.id);
            void persistSave(this.save);
            render();
          } else if (this.save.coins >= sk.cost) {
            this.save.coins -= sk.cost;
            this.save.ownedSkins.push(sk.id);
            this.save.equippedSkin = sk.id;
            this.engine.applySkin(sk.id);
            this.refreshTitleStats();
            void persistSave(this.save);
            render();
          }
        };
      });
    };
    render();
  }
  openAchievementsModal() {
    const cards = ACHIEVEMENTS.map((a) => {
      const done = this.save.achievements.includes(a.id);
      return `
        <div class="card ${done ? "active-card" : ""}" style="${done ? "border-color:#4ade80;" : "opacity:0.75;"}">
          <div class="card-title">${done ? "&#10003; " : ""}${a.title}</div>
          <div class="card-sub">${a.desc}</div>
          <div style="font-size:12px;color:#fbbf24;font-weight:700;">REWARD: +${a.reward} COINS</div>
        </div>`;
    }).join("");
    this.openModal("ACHIEVEMENTS", `<div class="grid-cards">${cards}</div>`);
  }
  openLeaderboardModal() {
    const rows = this.save.leaderboard.map(
      (e, i) => `
          <div class="table-row">
            <strong>#${i + 1}</strong>
            <span>${e.name} <small style="color:#94a3b8;">(${e.mode})</small></span>
            <span>LVL ${e.level}</span>
            <span style="color:#38bdf8;">${this.formatTime(e.timeSec)}</span>
          </div>`
    ).join("");
    this.openModal(
      "LOCAL LEADERBOARD",
      `<div style="display:flex;flex-direction:column;gap:6px;">${rows || '<div class="card-sub">Complete a level to post your run!</div>'}</div>`
    );
  }
  openSettingsModal() {
    const s = this.save.settings;
    this.openModal(
      "SETTINGS",
      `
      <div class="setting-row">
        <div>
          <div class="card-title">Touch Joystick Sensitivity</div>
          <div class="card-sub">Current: <span id="val-touch-sens">${s.touchSensitivity.toFixed(2)}x</span></div>
        </div>
        <input type="range" id="inp-touch-sens" min="0.5" max="2.0" step="0.1" value="${s.touchSensitivity}" />
      </div>
      <div class="setting-row">
        <div>
          <div class="card-title">On-Screen Mobile Controls</div>
          <div class="card-sub">Show virtual joystick & action buttons</div>
        </div>
        <button class="btn btn-sm" id="btn-touch-mode">${s.showTouchControls.toUpperCase()}</button>
      </div>
      <div class="setting-row">
        <div>
          <div class="card-title">Audio & Sound Effects</div>
          <div class="card-sub">Toggle all music and trap audio</div>
        </div>
        <button class="btn btn-sm" id="btn-set-mute">${this.sound.isMuted() ? "MUTED" : "ENABLED"}</button>
      </div>
      `
    );
    const sensInp = document.getElementById("inp-touch-sens");
    const sensVal = document.getElementById("val-touch-sens");
    sensInp.oninput = () => {
      this.save.settings.touchSensitivity = parseFloat(sensInp.value);
      sensVal.textContent = `${this.save.settings.touchSensitivity.toFixed(2)}x`;
      void persistSave(this.save);
    };
    const touchBtn = document.getElementById("btn-touch-mode");
    touchBtn.onclick = () => {
      this.unlockAndClick();
      const order = ["auto", "on", "off"];
      const next = order[(order.indexOf(this.save.settings.showTouchControls) + 1) % order.length];
      this.save.settings.showTouchControls = next;
      touchBtn.textContent = next.toUpperCase();
      this.syncTouchVisibility();
      void persistSave(this.save);
    };
    const muteBtn = document.getElementById("btn-set-mute");
    muteBtn.onclick = () => {
      this.sound.unlock();
      const m = this.sound.toggleMute();
      this.save.settings.muted = m;
      muteBtn.textContent = m ? "MUTED" : "ENABLED";
      this.updateMuteButtons();
      void persistSave(this.save);
    };
  }
  formatTime(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    const tenths = Math.floor(sec * 10 % 10);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${tenths}`;
  }
};

// src/main.ts
async function bootstrap() {
  const gate = document.getElementById("loading-gate");
  const fill = document.getElementById("loader-fill");
  const text = document.getElementById("loader-text");
  const setProgress = (pct, label) => {
    fill.style.width = `${pct}%`;
    text.textContent = label;
  };
  setProgress(10, "Loading save data...");
  const save = await hydrateSave();
  const sound = new SoundEngine(save.settings.muted);
  void sound.preload();
  const canvas = document.getElementById("game-canvas");
  let ui;
  const engine = new GameEngine(canvas, sound, save, {
    onHudUpdate: () => ui?.updateHud(),
    onAlert: (msg, color) => ui?.showAlert(msg, color),
    onInteractPrompt: (txt) => ui?.setInteractPrompt(txt),
    onScreenFlash: (rgba, ms) => ui?.flashScreen(rgba, ms),
    onCoinCollected: (amount) => {
      save.coins += amount;
      if (save.coins >= 150) {
        const a = grantAchievement(save, "collector");
        if (a) ui?.showAlert(a, "#fbbf24");
      }
      void persistSave(save);
    },
    onDeath: () => {
      save.totalDeaths += 1;
      const a = grantAchievement(save, "first_death");
      if (a) ui?.showAlert(a, "#fbbf24");
      void persistSave(save);
    },
    onGameOver: (stats) => {
      ui?.showGameOverModal(stats);
    },
    onLevelComplete: (stats) => {
      save.coins += 20;
      if (stats.mode === "campaign") {
        if (stats.level >= save.unlockedLevel && stats.level < 100) {
          save.unlockedLevel = stats.level + 1;
        }
        save.currentLevel = Math.min(100, stats.level + 1);
        const key = String(stats.level);
        if (!save.bestTimes[key] || stats.timeSec < save.bestTimes[key]) {
          save.bestTimes[key] = stats.timeSec;
        }
        if (stats.level === 1) grantAchievement(save, "first_clear");
        if (stats.level >= 50) grantAchievement(save, "world_5");
      } else if (stats.mode === "daily") {
        save.dailyCompletedDate = todayDateKey();
        grantAchievement(save, "daily_hero");
      }
      if (stats.livesLeft === 3) grantAchievement(save, "flawless");
      if (stats.isBoss) {
        save.bossesDefeated += 1;
        grantAchievement(save, "boss_slayer");
      }
      recordLeaderboard(save, stats.level, stats.timeSec, stats.mode);
      void persistSave(save);
      ui?.showVictoryModal(stats);
    }
  });
  await engine.init(setProgress);
  ui = new UIController(engine, sound, save);
  bindAutoSave(() => save);
  gate.setAttribute("data-gate", "ready");
  gate.classList.add("hidden");
  ui.showTitle();
}
bootstrap().catch((err) => {
  console.error("Fatal boot error:", err);
});
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9hdWRpby50cyIsICIuLi9zcmMvZ2FtZUVuZ2luZS50cyIsICIuLi9zcmMvd29ybGRzLnRzIiwgIi4uL3NyYy9zdG9yYWdlLnRzIiwgIi4uL3NyYy9sZXZlbEdlbmVyYXRvci50cyIsICIuLi9zcmMvc2hhZGVyV2FybXVwLnRzIiwgIi4uL3NyYy91aS50cyIsICIuLi9zcmMvbWFpbi50cyJdLAogICJzb3VyY2VzQ29udGVudCI6IFsiLyoqXG4gKiBAZmlsZW92ZXJ2aWV3IFBsYXRmb3JtIHN0b3JhZ2UsIGF1dG8tc2F2ZSwgYW5kIHRvdWNoLWdhbWVwYWQgaGVscGVycyBmb3JcbiAqIFBpbGxvd2ZvcnQgV2ViIGdhbWVzLlxuICpcbiAqIFdyYXBzIGB3aW5kb3cucGlsbG93Zm9ydD8uc3RvcmFnZWAgKHdpdGggYSBzYWZlIGBsb2NhbFN0b3JhZ2VgIGZhbGxiYWNrIGZvclxuICogbG9jYWwgcGxheXRlc3RzIGFuZCBzdGFuZGFsb25lIHByZXZpZXdzKSBhbmQgYHdpbmRvdy5waWxsb3dmb3J0Py5nYW1lcGFkYFxuICogc28gZ2FtZXMgZG8gbm90IG5lZWQgdG8gcmUtaW1wbGVtZW50IHBlcnNpc3RlbmNlIHBsdW1iaW5nIG9yIHJlYWQgU0RLIGAuZC50c2BcbiAqIGZpbGVzIG9uIGV2ZXJ5IGJ1aWxkLlxuICovXG5cbi8qKiBBIHRvdWNoLWdhbWVwYWQgYnV0dG9uIHNwZWMgbWF0Y2hpbmcgYHBpbGxvd2ZvcnQvZ2FtZXBhZC5kLnRzYC4gKi9cbmV4cG9ydCB0eXBlIEdhbWVwYWRCdXR0b24gPSB0cnVlIHwgc3RyaW5nIHwge2xhYmVsOiBzdHJpbmc7IGtleTogc3RyaW5nfTtcblxuLyoqIFRvdWNoLWdhbWVwYWQgY29udHJvbCBsYXlvdXQgbWF0Y2hpbmcgYHBpbGxvd2ZvcnQvZ2FtZXBhZC5kLnRzYC4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgR2FtZXBhZENvbnRyb2xzIHtcbiAgZHBhZD86IHRydWUgfCAnYXJyb3dzJyB8ICd3YXNkJztcbiAgYT86IEdhbWVwYWRCdXR0b247XG4gIGI/OiBHYW1lcGFkQnV0dG9uO1xuICB4PzogR2FtZXBhZEJ1dHRvbjtcbiAgeT86IEdhbWVwYWRCdXR0b247XG4gIGxvb2s/OiAoZHg6IG51bWJlciwgZHk6IG51bWJlcikgPT4gdm9pZDtcbiAgem9vbT86IHRydWU7XG59XG5cbi8qKiBPcHRpb25zIGZvciByZWdpc3RlckF1dG9TYXZlKCksIG1hdGNoaW5nIGBwaWxsb3dmb3J0L3N0b3JhZ2UuZC50c2AuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1dG9TYXZlT3B0aW9ucyB7XG4gIC8qKiBQZXJpb2RpYyBzYXZlIGludGVydmFsIGluIG1zIChkZWZhdWx0IDEwMDAwLCBtaW4gMTAwMDsgMCBkaXNhYmxlcykuICovXG4gIGludGVydmFsTXM/OiBudW1iZXI7XG4gIC8qKiBXaGVuIHNldCwgcGVyc2lzdHMgdGhlIGNhbGxiYWNrJ3MgcmV0dXJuIHZhbHVlIHVuZGVyIHRoaXMgc2luZ2xlIGtleS4gKi9cbiAga2V5Pzogc3RyaW5nO1xufVxuXG4vKiogQ2FsbGJhY2sgcGFzc2VkIHRvIHJlZ2lzdGVyQXV0b1NhdmUoKS4gKi9cbmV4cG9ydCB0eXBlIEF1dG9TYXZlQ2FsbGJhY2sgPSAoXG4gIHJlYXNvbjogc3RyaW5nLFxuKSA9PlxuICB8IFJlY29yZDxzdHJpbmcsIHVua25vd24+XG4gIHwgdW5rbm93blxuICB8IHZvaWRcbiAgfCBQcm9taXNlPFJlY29yZDxzdHJpbmcsIHVua25vd24+IHwgdW5rbm93biB8IHZvaWQ+O1xuXG5pbnRlcmZhY2UgUGlsbG93Zm9ydFN0b3JhZ2Uge1xuICBnZXQ8VCA9IHVua25vd24+KGtleTogc3RyaW5nLCBkZWZhdWx0VmFsdWU/OiBUKTogUHJvbWlzZTxUIHwgbnVsbD47XG4gIHNldDxUPihrZXk6IHN0cmluZywgdmFsdWU6IFQpOiBQcm9taXNlPFQ+O1xuICBkZWxldGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPHZvaWQ+O1xuICBvbkF1dG9TYXZlKGNhbGxiYWNrOiBBdXRvU2F2ZUNhbGxiYWNrLCBvcHRpb25zPzogQXV0b1NhdmVPcHRpb25zKTogKCkgPT4gdm9pZDtcbn1cblxuaW50ZXJmYWNlIFBpbGxvd2ZvcnRHbG9iYWwge1xuICBzdG9yYWdlPzogUGlsbG93Zm9ydFN0b3JhZ2U7XG4gIGdhbWVwYWQ/OiB7XG4gICAgc2V0Q29udHJvbHMoY29udHJvbHM6IEdhbWVwYWRDb250cm9scyB8IG51bGwpOiB2b2lkO1xuICB9O1xufVxuXG4vKipcbiAqIE1heCB0aW1lIChtcykgdG8gd2FpdCBmb3IgdGhlIHBhcmVudC1mcmFtZSBzdG9yYWdlIGJyaWRnZSBiZWZvcmUgZmFsbGluZyBiYWNrXG4gKiB0byBgbG9jYWxTdG9yYWdlYC4gUHJldmVudHMgMTVzIGZyZWV6ZXMgd2hlbiBhIGdhbWUgaXMgZW1iZWRkZWQgaW4gYW4gaWZyYW1lXG4gKiB3aXRob3V0IFBpbGxvd2ZvcnQncyBzdG9yYWdlIGhvc3QgKGUuZy4gWmlwbGluZSBTeFMgb3IgQ3Jvd2RQaXgpLlxuICovXG5jb25zdCBIT1NUX1NUT1JBR0VfVElNRU9VVF9NUyA9IDIwMDA7XG5cbi8qKiBTdG9yYWdlIGluc3RhbmNlcyB0aGF0IHRpbWVkIG91dCB3aXRoIG5vIGhvc3QgcmVzcG9uZGVyIChjaXJjdWl0IGJyZWFrZXIpLiAqL1xuY29uc3QgdGltZWRPdXRTdG9yYWdlcyA9IG5ldyBXZWFrU2V0PFBpbGxvd2ZvcnRTdG9yYWdlPigpO1xuXG5mdW5jdGlvbiBnZXRQaWxsb3dmb3J0KCk6IFBpbGxvd2ZvcnRHbG9iYWwgfCB1bmRlZmluZWQge1xuICByZXR1cm4gKGdsb2JhbFRoaXMgYXMge3BpbGxvd2ZvcnQ/OiBQaWxsb3dmb3J0R2xvYmFsfSkucGlsbG93Zm9ydDtcbn1cblxuZnVuY3Rpb24gY2FsbEhvc3RTdG9yYWdlPFQ+KFxuICBzdG9yYWdlOiBQaWxsb3dmb3J0U3RvcmFnZSxcbiAgZm46ICgpID0+IFByb21pc2U8VD4sXG4pOiBQcm9taXNlPFQ+IHtcbiAgaWYgKHRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgcmV0dXJuIFByb21pc2UucmVqZWN0KG5ldyBFcnJvcignSG9zdCBzdG9yYWdlIHRpbWVkIG91dCcpKTtcbiAgfVxuICByZXR1cm4gbmV3IFByb21pc2U8VD4oKHJlc29sdmUsIHJlamVjdCkgPT4ge1xuICAgIGxldCBzZXR0bGVkID0gZmFsc2U7XG4gICAgY29uc3QgdGltZXIgPSBzZXRUaW1lb3V0KCgpID0+IHtcbiAgICAgIGlmIChzZXR0bGVkKSByZXR1cm47XG4gICAgICBzZXR0bGVkID0gdHJ1ZTtcbiAgICAgIHRpbWVkT3V0U3RvcmFnZXMuYWRkKHN0b3JhZ2UpO1xuICAgICAgY29uc29sZS53YXJuKFxuICAgICAgICAnW3dlYi1raXRdIGhvc3Qgc3RvcmFnZSB0aW1lZCBvdXQ7IGZhbGxpbmcgYmFjayB0byBsb2NhbFN0b3JhZ2UgZm9yIHRoaXMgc2Vzc2lvbi4nLFxuICAgICAgKTtcbiAgICAgIHJlamVjdChuZXcgRXJyb3IoJ0hvc3Qgc3RvcmFnZSB0aW1lZCBvdXQnKSk7XG4gICAgfSwgSE9TVF9TVE9SQUdFX1RJTUVPVVRfTVMpO1xuXG4gICAgUHJvbWlzZS5yZXNvbHZlKClcbiAgICAgIC50aGVuKGZuKVxuICAgICAgLnRoZW4oXG4gICAgICAgICh2YWx1ZSkgPT4ge1xuICAgICAgICAgIGNsZWFyVGltZW91dCh0aW1lcik7XG4gICAgICAgICAgaWYgKCFzZXR0bGVkKSB7XG4gICAgICAgICAgICBzZXR0bGVkID0gdHJ1ZTtcbiAgICAgICAgICAgIHJlc29sdmUodmFsdWUpO1xuICAgICAgICAgIH1cbiAgICAgICAgfSxcbiAgICAgICAgKGVycikgPT4ge1xuICAgICAgICAgIGNsZWFyVGltZW91dCh0aW1lcik7XG4gICAgICAgICAgaWYgKCFzZXR0bGVkKSB7XG4gICAgICAgICAgICBzZXR0bGVkID0gdHJ1ZTtcbiAgICAgICAgICAgIHJlamVjdChlcnIpO1xuICAgICAgICAgIH1cbiAgICAgICAgfSxcbiAgICAgICk7XG4gIH0pO1xufVxuXG5mdW5jdGlvbiByZWFkTG9jYWxTdG9yYWdlPFQ+KGtleTogc3RyaW5nLCBkZWZhdWx0VmFsdWU6IFQpOiBUIHtcbiAgdHJ5IHtcbiAgICBjb25zdCByYXcgPSBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8uZ2V0SXRlbShrZXkpO1xuICAgIGlmIChyYXcgPT09IG51bGwgfHwgcmF3ID09PSB1bmRlZmluZWQpIHJldHVybiBkZWZhdWx0VmFsdWU7XG4gICAgcmV0dXJuIEpTT04ucGFyc2UocmF3KSBhcyBUO1xuICB9IGNhdGNoIHtcbiAgICByZXR1cm4gZGVmYXVsdFZhbHVlO1xuICB9XG59XG5cbmZ1bmN0aW9uIHdyaXRlTG9jYWxTdG9yYWdlKGtleTogc3RyaW5nLCB2YWx1ZTogdW5rbm93bik6IHZvaWQge1xuICB0cnkge1xuICAgIGlmICh2YWx1ZSA9PT0gdW5kZWZpbmVkKSB7XG4gICAgICBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8ucmVtb3ZlSXRlbShrZXkpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBjb25zdCBzZXJpYWxpemVkID0gSlNPTi5zdHJpbmdpZnkodmFsdWUpO1xuICAgIGlmIChzZXJpYWxpemVkICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5zZXRJdGVtKGtleSwgc2VyaWFsaXplZCk7XG4gICAgfVxuICB9IGNhdGNoIHtcbiAgICAvLyBPcGFxdWUgYmxvYjogaWZyYW1lcyBhbmQgcXVvdGEgZXJyb3JzIHRocm93OyBpZ25vcmUgc2FmZWx5LlxuICB9XG59XG5cbi8qKlxuICogUmVhZHMgcGVyc2lzdGVkIEpTT04gZm9yIGBrZXlgLCBmYWxsaW5nIGJhY2sgdG8gYGxvY2FsU3RvcmFnZWAgYW5kIHRoZW5cbiAqIGBkZWZhdWx0VmFsdWVgIHdoZW4gbWlzc2luZyBvciB1bnJlYWRhYmxlLlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gbG9hZFN0YXRlPFQ+KGtleTogc3RyaW5nLCBkZWZhdWx0VmFsdWU6IFQpOiBQcm9taXNlPFQ+IHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/LmdldCkge1xuICAgIHRyeSB7XG4gICAgICBjb25zdCB2YWx1ZSA9IGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PlxuICAgICAgICBzdG9yYWdlLmdldDxUPihrZXksIGRlZmF1bHRWYWx1ZSksXG4gICAgICApO1xuICAgICAgcmV0dXJuIHZhbHVlID09PSBudWxsIHx8IHZhbHVlID09PSB1bmRlZmluZWQgPyBkZWZhdWx0VmFsdWUgOiB2YWx1ZTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIEZhbGwgdGhyb3VnaCB0byBsb2NhbFN0b3JhZ2UgZmFsbGJhY2suXG4gICAgfVxuICB9XG4gIHJldHVybiByZWFkTG9jYWxTdG9yYWdlKGtleSwgZGVmYXVsdFZhbHVlKTtcbn1cblxuLyoqXG4gKiBQZXJzaXN0cyBKU09OLXNlcmlhbGl6YWJsZSBgdmFsdWVgIHVuZGVyIGBrZXlgIHZpYSBwbGF0Zm9ybSBzdG9yYWdlLCBmYWxsaW5nXG4gKiBiYWNrIHRvIGBsb2NhbFN0b3JhZ2VgLiBOZXZlciB0aHJvd3Mgb24gc3RvcmFnZSB1bmF2YWlsYWJpbGl0eS5cbiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIHNhdmVTdGF0ZTxUPihrZXk6IHN0cmluZywgdmFsdWU6IFQpOiBQcm9taXNlPFQ+IHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/LnNldCkge1xuICAgIHRyeSB7XG4gICAgICByZXR1cm4gYXdhaXQgY2FsbEhvc3RTdG9yYWdlKHN0b3JhZ2UsICgpID0+IHN0b3JhZ2Uuc2V0KGtleSwgdmFsdWUpKTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIEZhbGwgdGhyb3VnaCB0byBsb2NhbFN0b3JhZ2UgZmFsbGJhY2suXG4gICAgfVxuICB9XG4gIHdyaXRlTG9jYWxTdG9yYWdlKGtleSwgdmFsdWUpO1xuICByZXR1cm4gdmFsdWU7XG59XG5cbi8qKiBEZWxldGVzIGBrZXlgIGZyb20gcGxhdGZvcm0gc3RvcmFnZSAob3IgYGxvY2FsU3RvcmFnZWAgZmFsbGJhY2spLiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGRlbGV0ZVN0YXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5kZWxldGUpIHtcbiAgICB0cnkge1xuICAgICAgYXdhaXQgY2FsbEhvc3RTdG9yYWdlKHN0b3JhZ2UsICgpID0+IHN0b3JhZ2UuZGVsZXRlKGtleSkpO1xuICAgICAgcmV0dXJuO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgdHJ5IHtcbiAgICBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8ucmVtb3ZlSXRlbShrZXkpO1xuICB9IGNhdGNoIHtcbiAgICAvLyBJZ25vcmUgaW4gb3BhcXVlIGlmcmFtZXMuXG4gIH1cbn1cblxuZnVuY3Rpb24gbWlycm9yQXV0b1NhdmVUb0xvY2FsU3RvcmFnZShcbiAgZGF0YTogdW5rbm93bixcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zLFxuKTogdm9pZCB7XG4gIGlmIChkYXRhID09PSB1bmRlZmluZWQgfHwgZGF0YSA9PT0gbnVsbCkgcmV0dXJuO1xuICBpZiAob3B0aW9ucy5rZXkpIHtcbiAgICB3cml0ZUxvY2FsU3RvcmFnZShvcHRpb25zLmtleSwgZGF0YSk7XG4gIH0gZWxzZSBpZiAodHlwZW9mIGRhdGEgPT09ICdvYmplY3QnICYmICFBcnJheS5pc0FycmF5KGRhdGEpKSB7XG4gICAgZm9yIChjb25zdCBbaywgdl0gb2YgT2JqZWN0LmVudHJpZXMoZGF0YSBhcyBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPikpIHtcbiAgICAgIGlmICh2ICE9PSB1bmRlZmluZWQpIHdyaXRlTG9jYWxTdG9yYWdlKGssIHYpO1xuICAgIH1cbiAgfVxufVxuXG5hc3luYyBmdW5jdGlvbiBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoXG4gIGRhdGE6IHVua25vd24sXG4gIG9wdGlvbnM6IEF1dG9TYXZlT3B0aW9ucyxcbik6IFByb21pc2U8dm9pZD4ge1xuICBpZiAoZGF0YSA9PT0gdW5kZWZpbmVkIHx8IGRhdGEgPT09IG51bGwpIHJldHVybjtcbiAgaWYgKG9wdGlvbnMua2V5KSB7XG4gICAgYXdhaXQgc2F2ZVN0YXRlKG9wdGlvbnMua2V5LCBkYXRhKTtcbiAgfSBlbHNlIGlmICh0eXBlb2YgZGF0YSA9PT0gJ29iamVjdCcgJiYgIUFycmF5LmlzQXJyYXkoZGF0YSkpIHtcbiAgICBhd2FpdCBQcm9taXNlLmFsbChcbiAgICAgIE9iamVjdC5lbnRyaWVzKGRhdGEgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pXG4gICAgICAgIC5maWx0ZXIoKFssIHZdKSA9PiB2ICE9PSB1bmRlZmluZWQpXG4gICAgICAgIC5tYXAoKFtrLCB2XSkgPT4gc2F2ZVN0YXRlKGssIHYpKSxcbiAgICApO1xuICB9XG59XG5cbi8qKlxuICogUmVnaXN0ZXJzIGFuIGF1dG8tc2F2ZSBjYWxsYmFjayB1c2luZyBgcGlsbG93Zm9ydC5zdG9yYWdlLm9uQXV0b1NhdmVgIHdoZW5cbiAqIGF2YWlsYWJsZSwgb3IgZmFsbHMgYmFjayB0byBgdmlzaWJpbGl0eWNoYW5nZWAsIGBwYWdlaGlkZWAsIGFuZCBhIHBlcmlvZGljXG4gKiB0aW1lciB3cml0aW5nIHRocm91Z2ggYHNhdmVTdGF0ZWAuIFJldHVybnMgYHVuc3Vic2NyaWJlKClgLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcmVnaXN0ZXJBdXRvU2F2ZShcbiAgY2FsbGJhY2s6IEF1dG9TYXZlQ2FsbGJhY2ssXG4gIG9wdGlvbnM6IEF1dG9TYXZlT3B0aW9ucyA9IHt9LFxuKTogKCkgPT4gdm9pZCB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5vbkF1dG9TYXZlICYmICF0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgIHJldHVybiBzdG9yYWdlLm9uQXV0b1NhdmUoYXN5bmMgKHJlYXNvbikgPT4ge1xuICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IGNhbGxiYWNrKHJlYXNvbik7XG4gICAgICBpZiAodGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICAgICAgYXdhaXQgcGVyc2lzdEF1dG9TYXZlUmVzdWx0KGRhdGEsIG9wdGlvbnMpO1xuICAgICAgICByZXR1cm4gdW5kZWZpbmVkO1xuICAgICAgfVxuICAgICAgLy8gTWlycm9yIHRvIGxvY2FsU3RvcmFnZSAoY2F1Z2h0IG5vLW9wIGluIHJlYWwgUGlsbG93Zm9ydCBnYW1lIGlmcmFtZXMpXG4gICAgICAvLyBzbyBob3N0bGVzcyBpZnJhbWVzIHN0aWxsIHBlcnNpc3QgaWYgbm8gZWFybGllciByZWFkIHRpbWVkIG91dCwgd2hpbGVcbiAgICAgIC8vIHJldHVybmluZyBgZGF0YWAgcHJlc2VydmVzIHN0b3JhZ2UuanMncyBzZXRCYXRjaCArIGZsdXNoSW1tZWRpYXRlLlxuICAgICAgbWlycm9yQXV0b1NhdmVUb0xvY2FsU3RvcmFnZShkYXRhLCBvcHRpb25zKTtcbiAgICAgIHJldHVybiBkYXRhO1xuICAgIH0sIG9wdGlvbnMpO1xuICB9XG5cbiAgbGV0IGRpc3Bvc2VkID0gZmFsc2U7XG4gIGNvbnN0IHJ1biA9IGFzeW5jIChyZWFzb246IHN0cmluZykgPT4ge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuO1xuICAgIHRyeSB7XG4gICAgICBjb25zdCBkYXRhID0gYXdhaXQgY2FsbGJhY2socmVhc29uKTtcbiAgICAgIGF3YWl0IHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChkYXRhLCBvcHRpb25zKTtcbiAgICB9IGNhdGNoIChlcnJvcikge1xuICAgICAgY29uc29sZS5lcnJvcignW3dlYi1raXRdIGF1dG8tc2F2ZTonLCBlcnJvcik7XG4gICAgfVxuICB9O1xuXG4gIGNvbnN0IGFib3J0ID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICBjb25zdCBsaXN0ZW5lck9wdHMgPSB7c2lnbmFsOiBhYm9ydC5zaWduYWx9O1xuICBjb25zdCBkb2MgPSAoZ2xvYmFsVGhpcyBhcyB7ZG9jdW1lbnQ/OiBEb2N1bWVudH0pLmRvY3VtZW50O1xuICBjb25zdCB3aW4gPSAoZ2xvYmFsVGhpcyBhcyB7d2luZG93PzogV2luZG93fSkud2luZG93O1xuICBkb2M/LmFkZEV2ZW50TGlzdGVuZXIoXG4gICAgJ3Zpc2liaWxpdHljaGFuZ2UnLFxuICAgICgpID0+IHtcbiAgICAgIGlmIChkb2M/LnZpc2liaWxpdHlTdGF0ZSA9PT0gJ2hpZGRlbicpIHZvaWQgcnVuKCd2aXNpYmlsaXR5Y2hhbmdlJyk7XG4gICAgfSxcbiAgICBsaXN0ZW5lck9wdHMsXG4gICk7XG4gIHdpbj8uYWRkRXZlbnRMaXN0ZW5lcigncGFnZWhpZGUnLCAoKSA9PiB2b2lkIHJ1bigncGFnZWhpZGUnKSwgbGlzdGVuZXJPcHRzKTtcblxuICBjb25zdCByYXdJbnRlcnZhbCA9IG9wdGlvbnMuaW50ZXJ2YWxNcyA/PyAxMDAwMDtcbiAgbGV0IHRpbWVyOiBSZXR1cm5UeXBlPHR5cGVvZiBzZXRJbnRlcnZhbD4gfCBudWxsID0gbnVsbDtcbiAgaWYgKE51bWJlci5pc0Zpbml0ZShyYXdJbnRlcnZhbCkgJiYgcmF3SW50ZXJ2YWwgPiAwKSB7XG4gICAgY29uc3QgY2xhbXBlZE1zID0gTWF0aC5tYXgoMTAwMCwgcmF3SW50ZXJ2YWwpO1xuICAgIHRpbWVyID0gc2V0SW50ZXJ2YWwoKCkgPT4gdm9pZCBydW4oJ2ludGVydmFsJyksIGNsYW1wZWRNcyk7XG4gIH1cblxuICByZXR1cm4gKCkgPT4ge1xuICAgIGRpc3Bvc2VkID0gdHJ1ZTtcbiAgICBhYm9ydC5hYm9ydCgpO1xuICAgIGlmICh0aW1lciAhPT0gbnVsbCkgY2xlYXJJbnRlcnZhbCh0aW1lcik7XG4gIH07XG59XG5cbi8qKlxuICogU2hvd3Mgb3IgdXBkYXRlcyB0b3VjaCBjb250cm9scyBvbiBwaG9uZXMsIG9yIGhpZGVzIHRoZW0gd2hlbiBgbnVsbGAuXG4gKiBTYWZlIG5vLW9wIHdoZW4gdGhlIHRvdWNoLWdhbWVwYWQgc2NyaXB0IGlzIG5vdCBsb2FkZWQuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBzZXRUb3VjaENvbnRyb2xzKGNvbnRyb2xzOiBHYW1lcGFkQ29udHJvbHMgfCBudWxsKTogdm9pZCB7XG4gIHRyeSB7XG4gICAgKFxuICAgICAgZ2xvYmFsVGhpcyBhcyB7cGlsbG93Zm9ydD86IFBpbGxvd2ZvcnRHbG9iYWx9XG4gICAgKS5waWxsb3dmb3J0Py5nYW1lcGFkPy5zZXRDb250cm9scyhjb250cm9scyk7XG4gIH0gY2F0Y2gge1xuICAgIC8vIElnbm9yZSBpZiB0b3VjaC1nYW1lcGFkIGhvc3Qgc2NyaXB0IGlzIHVuYXZhaWxhYmxlLlxuICB9XG59XG4iLCAiLyoqXG4gKiBAZmlsZW92ZXJ2aWV3IEVuZ2luZS1hZ25vc3RpYyBXZWIgQXVkaW8gcGx1bWJpbmcgZm9yIFBpbGxvd2ZvcnQgV2ViIGdhbWVzLlxuICpcbiAqIEhhbmRsZXMgZmlyc3QtZ2VzdHVyZSBBdWRpb0NvbnRleHQgdW5sb2NrLCBpZnJhbWUtc2FmZSBgZmV0Y2goc3RyaW5nKWAgYXVkaW9cbiAqIGxvYWRpbmcsIGxvb3BpbmcgQkdNIHdpdGggY3Jvc3NmYWRlL3N0b3AsIHJhdGUtbGltaXRlZCBvbmUtc2hvdCBTRlgsIHZvbHVtZVxuICogYnVzZXMsIGFuZCBvcHRpb25hbCBtdXRlIHBlcnNpc3RlbmNlLiBDb250YWlucyBubyBwcmVzZXQgc291bmRzOyBleHBvc2VzXG4gKiBgY29udGV4dGAgYW5kIGBzZnhHYWluYC9gYmdtR2FpbmAgc28gZ2FtZXMgd2l0aCBjdXN0b20gV2ViIEF1ZGlvIHN5bnRocyBjYW5cbiAqIGNvbm5lY3QgaW50byB0aGUgc2FtZSB1bmxvY2tlZCwgbXV0ZS1hd2FyZSBidXMuXG4gKi9cblxuaW1wb3J0IHtsb2FkU3RhdGUsIHNhdmVTdGF0ZX0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybSc7XG5cbi8qKiBPcHRpb25zIGZvciBjcmVhdGVBdWRpbygpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdWRpb09wdGlvbnMge1xuICAvKiogSW5pdGlhbCBCR00gYnVzIGdhaW4gaW4gWzAsIDFdLiBEZWZhdWx0IDAuNS4gKi9cbiAgYmdtVm9sdW1lPzogbnVtYmVyO1xuICAvKiogSW5pdGlhbCBTRlggYnVzIGdhaW4gaW4gWzAsIDFdLiBEZWZhdWx0IDAuOC4gKi9cbiAgc2Z4Vm9sdW1lPzogbnVtYmVyO1xuICAvKiogSW5pdGlhbCBtdXRlIHN0YXRlIChvdmVycmlkZGVuIGlmIGBtdXRlU3RvcmFnZUtleWAgaGFzIGEgc2F2ZWQgdmFsdWUpLiAqL1xuICBtdXRlZD86IGJvb2xlYW47XG4gIC8qKiBXaGVuIHNldCwgbG9hZHMgYW5kIHBlcnNpc3RzIHRoZSBtdXRlIGJvb2xlYW4gdW5kZXIgdGhpcyBzdG9yYWdlIGtleS4gKi9cbiAgbXV0ZVN0b3JhZ2VLZXk/OiBzdHJpbmc7XG4gIC8qKiBEZWZhdWx0IG1pbmltdW0gbXMgYmV0d2VlbiBpZGVudGljYWwgU0ZYIHBsYXlzLiBEZWZhdWx0IDQwLiAqL1xuICBkZWZhdWx0U2Z4TWluR2FwTXM/OiBudW1iZXI7XG4gIC8qKiBUZXN0IGhvb2sgZm9yIHN1cHBseWluZyBhIGZha2UgQXVkaW9Db250ZXh0LiAqL1xuICBjcmVhdGVDb250ZXh0PzogKCkgPT4gQXVkaW9Db250ZXh0O1xuICAvKiogVGVzdCBob29rIGZvciB0aGUgbW9ub3RvbmljIGNsb2NrIChtcykuIERlZmF1bHRzIHRvIGBwZXJmb3JtYW5jZS5ub3dgLiAqL1xuICBub3c/OiAoKSA9PiBudW1iZXI7XG59XG5cbi8qKiBPcHRpb25zIGZvciBwbGF5QmdtKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEJnbVBsYXlPcHRpb25zIHtcbiAgbG9vcD86IGJvb2xlYW47XG4gIC8qKiBQZXItdHJhY2sgZ2FpbiBtdWx0aXBsaWVyIGluIFswLCAxXS4gRGVmYXVsdCAxLiAqL1xuICB2b2x1bWU/OiBudW1iZXI7XG4gIC8qKiBPcHRpb25hbCBmYWRlLWluL291dCBkdXJhdGlvbiBpbiBtcy4gRGVmYXVsdCAwLiAqL1xuICBmYWRlTXM/OiBudW1iZXI7XG59XG5cbi8qKiBPcHRpb25zIGZvciBwbGF5U2Z4KCkuICovXG5leHBvcnQgaW50ZXJmYWNlIFNmeFBsYXlPcHRpb25zIHtcbiAgLyoqIFBlci1wbGF5IGdhaW4gbXVsdGlwbGllciBpbiBbMCwgMV0uIERlZmF1bHQgMS4gKi9cbiAgdm9sdW1lPzogbnVtYmVyO1xuICAvKiogQmFzZSBwbGF5YmFjayByYXRlLiBEZWZhdWx0IDEuICovXG4gIHJhdGU/OiBudW1iZXI7XG4gIC8qKiBSYW5kb20gXHUwMEIxIHBsYXliYWNrIHJhdGUgc3ByZWFkIChlLmcuIDAuMDggXHUyMTkyIFtyYXRlLTAuMDgsIHJhdGUrMC4wOF0pLiAqL1xuICBqaXR0ZXI/OiBudW1iZXI7XG4gIC8qKiBNaW5pbXVtIG1zIGJldHdlZW4gcGxheXMgb2YgdGhlIHNhbWUga2V5LiBEZWZhdWx0cyB0byBgZGVmYXVsdFNmeE1pbkdhcE1zYC4gKi9cbiAgbWluR2FwTXM/OiBudW1iZXI7XG59XG5cbi8qKiBIYW5kbGUgcmV0dXJuZWQgYnkgY3JlYXRlQXVkaW8oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXVkaW9NYW5hZ2VyIHtcbiAgLyoqIFVubG9ja2VkIEF1ZGlvQ29udGV4dCAobnVsbCBiZWZvcmUgZmlyc3QgdW5sb2NrIG9yIHdoZW4gdW5zdXBwb3J0ZWQpLiAqL1xuICByZWFkb25seSBjb250ZXh0OiBBdWRpb0NvbnRleHQgfCBudWxsO1xuICAvKiogQkdNIGdhaW4gYnVzIGZvciBjdXN0b20gcm91dGluZy4gKi9cbiAgcmVhZG9ubHkgYmdtR2FpbjogR2Fpbk5vZGUgfCBudWxsO1xuICAvKiogU0ZYIGdhaW4gYnVzIGZvciBjdXN0b20gV2ViIEF1ZGlvIHN5bnRocy4gKi9cbiAgcmVhZG9ubHkgc2Z4R2FpbjogR2Fpbk5vZGUgfCBudWxsO1xuICAvKiogTGF6aWx5IGNyZWF0ZXMgYW5kIHJlc3VtZXMgdGhlIEF1ZGlvQ29udGV4dDsgc2FmZSB0byBjYWxsIHJlcGVhdGVkbHkuICovXG4gIHVubG9jaygpOiBQcm9taXNlPHZvaWQ+O1xuICAvKiogUHJlbG9hZHMgbmFtZWQgYXVkaW8gVVJMcyBpbiBwYXJhbGxlbDsgbmV2ZXIgcmVqZWN0cyBvbiBtaXNzaW5nIGZpbGVzLiAqL1xuICBsb2FkKFxuICAgIHRyYWNrczogUmVjb3JkPHN0cmluZywgc3RyaW5nIHwgVVJMPixcbiAgKTogUHJvbWlzZTx7bG9hZGVkOiBzdHJpbmdbXTsgZmFpbGVkOiBzdHJpbmdbXX0+O1xuICAvKiogUGxheXMgYSBwcmVsb2FkZWQga2V5IG9yIFVSTCBhcyBsb29waW5nIEJHTS4gKi9cbiAgcGxheUJnbShrZXlPclVybDogc3RyaW5nLCBvcHRpb25zPzogQmdtUGxheU9wdGlvbnMpOiB2b2lkO1xuICAvKiogU3RvcHMgYWN0aXZlIEJHTSAod2l0aCBvcHRpb25hbCBmYWRlLW91dCBpbiBtcykuICovXG4gIHN0b3BCZ20oZmFkZU1zPzogbnVtYmVyKTogdm9pZDtcbiAgLyoqIFBsYXlzIGEgcHJlbG9hZGVkIGtleSBvciBVUkwgYXMgYSBvbmUtc2hvdCBTRlguICovXG4gIHBsYXlTZngoa2V5T3JVcmw6IHN0cmluZywgb3B0aW9ucz86IFNmeFBsYXlPcHRpb25zKTogdm9pZDtcbiAgc2V0TXV0ZWQobXV0ZWQ6IGJvb2xlYW4pOiB2b2lkO1xuICB0b2dnbGVNdXRlKCk6IGJvb2xlYW47XG4gIGlzTXV0ZWQoKTogYm9vbGVhbjtcbiAgc2V0QmdtVm9sdW1lKHZvbHVtZTogbnVtYmVyKTogdm9pZDtcbiAgc2V0U2Z4Vm9sdW1lKHZvbHVtZTogbnVtYmVyKTogdm9pZDtcbiAgLyoqIFN0b3BzIGF1ZGlvLCByZW1vdmVzIGdlc3R1cmUgbGlzdGVuZXJzLCBhbmQgY2xvc2VzIHRoZSBBdWRpb0NvbnRleHQuICovXG4gIGRpc3Bvc2UoKTogdm9pZDtcbn1cblxuZnVuY3Rpb24gY2xhbXAwMSh2OiBudW1iZXIpOiBudW1iZXIge1xuICByZXR1cm4gTnVtYmVyLmlzRmluaXRlKHYpID8gTWF0aC5taW4oMSwgTWF0aC5tYXgoMCwgdikpIDogMDtcbn1cblxuYXN5bmMgZnVuY3Rpb24gcmVhZFNhdmVkTXV0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8Ym9vbGVhbiB8IG51bGw+IHtcbiAgY29uc3QgdmFsID0gYXdhaXQgbG9hZFN0YXRlPGJvb2xlYW4gfCBudWxsPihrZXksIG51bGwpO1xuICByZXR1cm4gdHlwZW9mIHZhbCA9PT0gJ2Jvb2xlYW4nID8gdmFsIDogbnVsbDtcbn1cblxuZnVuY3Rpb24gd3JpdGVTYXZlZE11dGUoa2V5OiBzdHJpbmcsIG11dGVkOiBib29sZWFuKTogdm9pZCB7XG4gIHZvaWQgc2F2ZVN0YXRlKGtleSwgbXV0ZWQpO1xufVxuXG4vKiogQ3JlYXRlcyBhbiBlbmdpbmUtYWdub3N0aWMgV2ViIEF1ZGlvIG1hbmFnZXIgd2l0aCBhdXRvbWF0aWMgZ2VzdHVyZSB1bmxvY2suICovXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlQXVkaW8ob3B0aW9uczogQXVkaW9PcHRpb25zID0ge30pOiBBdWRpb01hbmFnZXIge1xuICBsZXQgYmdtVm9sdW1lID0gY2xhbXAwMShvcHRpb25zLmJnbVZvbHVtZSA/PyAwLjUpO1xuICBsZXQgc2Z4Vm9sdW1lID0gY2xhbXAwMShvcHRpb25zLnNmeFZvbHVtZSA/PyAwLjgpO1xuICBsZXQgbXV0ZWQgPSBCb29sZWFuKG9wdGlvbnMubXV0ZWQgPz8gZmFsc2UpO1xuICBjb25zdCBtdXRlU3RvcmFnZUtleSA9IG9wdGlvbnMubXV0ZVN0b3JhZ2VLZXk7XG4gIGNvbnN0IGRlZmF1bHRTZnhNaW5HYXBNcyA9IE1hdGgubWF4KDAsIG9wdGlvbnMuZGVmYXVsdFNmeE1pbkdhcE1zID8/IDQwKTtcbiAgY29uc3Qgbm93ID0gb3B0aW9ucy5ub3cgPz8gKCgpID0+IHBlcmZvcm1hbmNlLm5vdygpKTtcblxuICBsZXQgY3R4OiBBdWRpb0NvbnRleHQgfCBudWxsID0gbnVsbDtcbiAgbGV0IG1hc3RlckdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBiZ21HYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgc2Z4R2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IGRpc3Bvc2VkID0gZmFsc2U7XG4gIGxldCBtdXRlRXhwbGljaXRseVNldCA9IGZhbHNlO1xuXG4gIGNvbnN0IHJhd0J5dGVzID0gbmV3IE1hcDxzdHJpbmcsIEFycmF5QnVmZmVyPigpO1xuICBjb25zdCBkZWNvZGVkID0gbmV3IE1hcDxzdHJpbmcsIEF1ZGlvQnVmZmVyPigpO1xuICBjb25zdCBwZW5kaW5nTG9hZHMgPSBuZXcgTWFwPHN0cmluZywgUHJvbWlzZTx2b2lkPj4oKTtcbiAgY29uc3QgcmVnaXN0ZXJlZEtleXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgY29uc3QgcGVuZGluZ0RlY29kZXMgPSBuZXcgTWFwPHN0cmluZywgUHJvbWlzZTxBdWRpb0J1ZmZlciB8IG51bGw+PigpO1xuICBjb25zdCBsYXN0U2Z4QXQgPSBuZXcgTWFwPHN0cmluZywgbnVtYmVyPigpO1xuXG4gIGxldCBjdXJyZW50QmdtOiB7XG4gICAga2V5OiBzdHJpbmc7XG4gICAgc291cmNlOiBBdWRpb0J1ZmZlclNvdXJjZU5vZGU7XG4gICAgZ2FpbjogR2Fpbk5vZGU7XG4gIH0gfCBudWxsID0gbnVsbDtcbiAgbGV0IHBlbmRpbmdCZ206IHtrZXk6IHN0cmluZzsgb3B0czogQmdtUGxheU9wdGlvbnN9IHwgbnVsbCA9IG51bGw7XG4gIGxldCBsb2FkaW5nQmdtS2V5OiBzdHJpbmcgfCBudWxsID0gbnVsbDtcbiAgbGV0IGJnbUdlbmVyYXRpb24gPSAwO1xuXG4gIGlmIChtdXRlU3RvcmFnZUtleSkge1xuICAgIHZvaWQgcmVhZFNhdmVkTXV0ZShtdXRlU3RvcmFnZUtleSkudGhlbigoc2F2ZWQpID0+IHtcbiAgICAgIGlmICghZGlzcG9zZWQgJiYgIW11dGVFeHBsaWNpdGx5U2V0ICYmIHNhdmVkICE9PSBudWxsKSB7XG4gICAgICAgIG11dGVkID0gc2F2ZWQ7XG4gICAgICAgIHN5bmNHYWlucygpO1xuICAgICAgfVxuICAgIH0pO1xuICB9XG5cbiAgZnVuY3Rpb24gc3luY0dhaW5zKCk6IHZvaWQge1xuICAgIGlmIChtYXN0ZXJHYWluKSBtYXN0ZXJHYWluLmdhaW4udmFsdWUgPSBtdXRlZCA/IDAgOiAxO1xuICAgIGlmIChiZ21HYWluKSBiZ21HYWluLmdhaW4udmFsdWUgPSBiZ21Wb2x1bWU7XG4gICAgaWYgKHNmeEdhaW4pIHNmeEdhaW4uZ2Fpbi52YWx1ZSA9IHNmeFZvbHVtZTtcbiAgfVxuXG4gIGZ1bmN0aW9uIGVuc3VyZUNvbnRleHQoKTogQXVkaW9Db250ZXh0IHwgbnVsbCB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICBpZiAoY3R4KSByZXR1cm4gY3R4O1xuICAgIGNvbnN0IGN0b3IgPVxuICAgICAgb3B0aW9ucy5jcmVhdGVDb250ZXh0ID8/XG4gICAgICAoKCkgPT4ge1xuICAgICAgICBjb25zdCBBdWRpb0N0eCA9XG4gICAgICAgICAgZ2xvYmFsVGhpcy5BdWRpb0NvbnRleHQgPz9cbiAgICAgICAgICAoZ2xvYmFsVGhpcyBhcyB7d2Via2l0QXVkaW9Db250ZXh0PzogdHlwZW9mIEF1ZGlvQ29udGV4dH0pXG4gICAgICAgICAgICAud2Via2l0QXVkaW9Db250ZXh0O1xuICAgICAgICBpZiAoIUF1ZGlvQ3R4KSB0aHJvdyBuZXcgRXJyb3IoJ0F1ZGlvQ29udGV4dCB1bmF2YWlsYWJsZScpO1xuICAgICAgICByZXR1cm4gbmV3IEF1ZGlvQ3R4KCk7XG4gICAgICB9KTtcbiAgICB0cnkge1xuICAgICAgY3R4ID0gY3RvcigpO1xuICAgICAgbWFzdGVyR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBiZ21HYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIHNmeEdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgYmdtR2Fpbi5jb25uZWN0KG1hc3RlckdhaW4pO1xuICAgICAgc2Z4R2Fpbi5jb25uZWN0KG1hc3RlckdhaW4pO1xuICAgICAgbWFzdGVyR2Fpbi5jb25uZWN0KGN0eC5kZXN0aW5hdGlvbik7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIHJldHVybiBjdHg7XG4gICAgfSBjYXRjaCB7XG4gICAgICBjdHggPSBudWxsO1xuICAgICAgcmV0dXJuIG51bGw7XG4gICAgfVxuICB9XG5cbiAgYXN5bmMgZnVuY3Rpb24gZmV0Y2hCeXRlcyh1cmw6IHN0cmluZyB8IFVSTCk6IFByb21pc2U8QXJyYXlCdWZmZXIgfCBudWxsPiB7XG4gICAgdHJ5IHtcbiAgICAgIC8vIFBsYWluIHN0cmluZyBmZXRjaCgpIHdvcmtzIGluc2lkZSB0aGUgYmxvYjogcHJldmlldyBpZnJhbWUgYnJpZGdlLlxuICAgICAgY29uc3QgcmVzID0gYXdhaXQgZmV0Y2goU3RyaW5nKHVybCkpO1xuICAgICAgaWYgKCFyZXMub2spIHJldHVybiBudWxsO1xuICAgICAgcmV0dXJuIGF3YWl0IHJlcy5hcnJheUJ1ZmZlcigpO1xuICAgIH0gY2F0Y2gge1xuICAgICAgcmV0dXJuIG51bGw7XG4gICAgfVxuICB9XG5cbiAgYXN5bmMgZnVuY3Rpb24gcmVzb2x2ZUJ1ZmZlcihrZXlPclVybDogc3RyaW5nKTogUHJvbWlzZTxBdWRpb0J1ZmZlciB8IG51bGw+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgIGNvbnN0IGNhY2hlZCA9IGRlY29kZWQuZ2V0KGtleU9yVXJsKTtcbiAgICBpZiAoY2FjaGVkKSByZXR1cm4gY2FjaGVkO1xuICAgIGNvbnN0IGluZmxpZ2h0ID0gcGVuZGluZ0RlY29kZXMuZ2V0KGtleU9yVXJsKTtcbiAgICBpZiAoaW5mbGlnaHQpIHJldHVybiBpbmZsaWdodDtcblxuICAgIGNvbnN0IHRhc2sgPSAoYXN5bmMgKCkgPT4ge1xuICAgICAgdHJ5IHtcbiAgICAgICAgY29uc3QgcGVuZGluZ0xvYWQgPSBwZW5kaW5nTG9hZHMuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgaWYgKHBlbmRpbmdMb2FkKSB7XG4gICAgICAgICAgYXdhaXQgcGVuZGluZ0xvYWQ7XG4gICAgICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBjb25zdCBhZnRlckxvYWQgPSBkZWNvZGVkLmdldChrZXlPclVybCk7XG4gICAgICAgICAgaWYgKGFmdGVyTG9hZCkgcmV0dXJuIGFmdGVyTG9hZDtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICAgICAgaWYgKCFhdWRpb0N0eCkgcmV0dXJuIG51bGw7XG4gICAgICAgIGxldCBieXRlcyA9IHJhd0J5dGVzLmdldChrZXlPclVybCk7XG4gICAgICAgIGlmICghYnl0ZXMpIHtcbiAgICAgICAgICBpZiAocmVnaXN0ZXJlZEtleXMuaGFzKGtleU9yVXJsKSkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgY29uc3QgZmV0Y2hlZCA9IGF3YWl0IGZldGNoQnl0ZXMoa2V5T3JVcmwpO1xuICAgICAgICAgIGlmICghZmV0Y2hlZCB8fCBkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgYnl0ZXMgPSBmZXRjaGVkO1xuICAgICAgICB9XG4gICAgICAgIC8vIFNsaWNlIHNvIGRlY29kZUF1ZGlvRGF0YSBkZXRhY2hpbmcgdGhlIGJ1ZmZlciBkb2VzIG5vdCBjb3JydXB0IGNhY2hlLlxuICAgICAgICBjb25zdCBidWYgPSBhd2FpdCBhdWRpb0N0eC5kZWNvZGVBdWRpb0RhdGEoYnl0ZXMuc2xpY2UoMCkpO1xuICAgICAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICByYXdCeXRlcy5kZWxldGUoa2V5T3JVcmwpO1xuICAgICAgICBkZWNvZGVkLnNldChrZXlPclVybCwgYnVmKTtcbiAgICAgICAgcmV0dXJuIGJ1ZjtcbiAgICAgIH0gY2F0Y2gge1xuICAgICAgICByYXdCeXRlcy5kZWxldGUoa2V5T3JVcmwpO1xuICAgICAgICByZXR1cm4gbnVsbDtcbiAgICAgIH0gZmluYWxseSB7XG4gICAgICAgIHBlbmRpbmdEZWNvZGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICB9XG4gICAgfSkoKTtcbiAgICBwZW5kaW5nRGVjb2Rlcy5zZXQoa2V5T3JVcmwsIHRhc2spO1xuICAgIHJldHVybiB0YXNrO1xuICB9XG5cbiAgZnVuY3Rpb24gc3RvcEJnbShmYWRlTXMgPSAwKTogdm9pZCB7XG4gICAgYmdtR2VuZXJhdGlvbisrO1xuICAgIHBlbmRpbmdCZ20gPSBudWxsO1xuICAgIGxvYWRpbmdCZ21LZXkgPSBudWxsO1xuICAgIGlmICghY3VycmVudEJnbSkgcmV0dXJuO1xuICAgIGNvbnN0IGFjdGl2ZSA9IGN1cnJlbnRCZ207XG4gICAgY3VycmVudEJnbSA9IG51bGw7XG4gICAgdHJ5IHtcbiAgICAgIGlmIChmYWRlTXMgPiAwICYmIGN0eCAmJiBhY3RpdmUuZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKSB7XG4gICAgICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG4gICAgICAgIGFjdGl2ZS5nYWluLmdhaW4uY2FuY2VsU2NoZWR1bGVkVmFsdWVzPy4odCk7XG4gICAgICAgIGFjdGl2ZS5nYWluLmdhaW4uc2V0VmFsdWVBdFRpbWU/LihhY3RpdmUuZ2Fpbi5nYWluLnZhbHVlLCB0KTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLCB0ICsgZmFkZU1zIC8gMTAwMCk7XG4gICAgICAgIGFjdGl2ZS5zb3VyY2Uuc3RvcCh0ICsgZmFkZU1zIC8gMTAwMCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBhY3RpdmUuc291cmNlLnN0b3AoKTtcbiAgICAgIH1cbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIFNvdXJjZSBtYXkgYWxyZWFkeSBoYXZlIGVuZGVkLlxuICAgIH1cbiAgfVxuXG4gIGZ1bmN0aW9uIHN0YXJ0QmdtTm93KGtleTogc3RyaW5nLCBvcHRzOiBCZ21QbGF5T3B0aW9ucywgZ2VuOiBudW1iZXIpOiB2b2lkIHtcbiAgICBsb2FkaW5nQmdtS2V5ID0ga2V5O1xuICAgIHZvaWQgcmVzb2x2ZUJ1ZmZlcihrZXkpLnRoZW4oKGJ1ZmZlcikgPT4ge1xuICAgICAgaWYgKGdlbiA9PT0gYmdtR2VuZXJhdGlvbiAmJiBsb2FkaW5nQmdtS2V5ID09PSBrZXkpIHtcbiAgICAgICAgbG9hZGluZ0JnbUtleSA9IG51bGw7XG4gICAgICB9XG4gICAgICBpZiAoZGlzcG9zZWQgfHwgZ2VuICE9PSBiZ21HZW5lcmF0aW9uIHx8ICFidWZmZXIgfHwgIWN0eCB8fCAhYmdtR2Fpbikge1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBpZiAoY3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgICBwZW5kaW5nQmdtID0ge2tleSwgb3B0c307XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGNvbnN0IHNvdXJjZSA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgY29uc3QgdGFyZ2V0Vm9sID0gY2xhbXAwMShvcHRzLnZvbHVtZSA/PyAxKTtcbiAgICAgIHNvdXJjZS5idWZmZXIgPSBidWZmZXI7XG4gICAgICBzb3VyY2UubG9vcCA9IG9wdHMubG9vcCA/PyB0cnVlO1xuICAgICAgc291cmNlLmNvbm5lY3QoZ2Fpbik7XG4gICAgICBnYWluLmNvbm5lY3QoYmdtR2Fpbik7XG4gICAgICBjb25zdCBmYWRlTXMgPSBNYXRoLm1heCgwLCBvcHRzLmZhZGVNcyA/PyAwKTtcbiAgICAgIGlmIChmYWRlTXMgPiAwICYmIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSkge1xuICAgICAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuICAgICAgICBnYWluLmdhaW4uc2V0VmFsdWVBdFRpbWU/LigwLCB0KTtcbiAgICAgICAgZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKHRhcmdldFZvbCwgdCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgZ2Fpbi5nYWluLnZhbHVlID0gdGFyZ2V0Vm9sO1xuICAgICAgfVxuICAgICAgc291cmNlLm9uZW5kZWQgPSAoKSA9PiB7XG4gICAgICAgIGlmIChjdXJyZW50QmdtPy5zb3VyY2UgPT09IHNvdXJjZSkge1xuICAgICAgICAgIGN1cnJlbnRCZ20gPSBudWxsO1xuICAgICAgICB9XG4gICAgICB9O1xuICAgICAgc291cmNlLnN0YXJ0KCk7XG4gICAgICBjdXJyZW50QmdtID0ge2tleSwgc291cmNlLCBnYWlufTtcbiAgICB9KTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHBsYXlCZ20oa2V5T3JVcmw6IHN0cmluZywgb3B0czogQmdtUGxheU9wdGlvbnMgPSB7fSk6IHZvaWQge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuO1xuICAgIGlmIChjdXJyZW50QmdtPy5rZXkgPT09IGtleU9yVXJsIHx8IGxvYWRpbmdCZ21LZXkgPT09IGtleU9yVXJsKSByZXR1cm47XG4gICAgc3RvcEJnbShvcHRzLmZhZGVNcyA/PyAwKTtcbiAgICBjb25zdCBnZW4gPSArK2JnbUdlbmVyYXRpb247XG4gICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgaWYgKCFhdWRpb0N0eCB8fCBhdWRpb0N0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgIHBlbmRpbmdCZ20gPSB7a2V5OiBrZXlPclVybCwgb3B0c307XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIHN0YXJ0QmdtTm93KGtleU9yVXJsLCBvcHRzLCBnZW4pO1xuICB9XG5cbiAgYXN5bmMgZnVuY3Rpb24gdW5sb2NrKCk6IFByb21pc2U8dm9pZD4ge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuO1xuICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgIGlmICghYXVkaW9DdHgpIHJldHVybjtcbiAgICBpZiAoYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICB0cnkge1xuICAgICAgICBhd2FpdCBhdWRpb0N0eC5yZXN1bWUoKTtcbiAgICAgIH0gY2F0Y2gge1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgfVxuICAgIGlmIChhdWRpb0N0eC5zdGF0ZSA9PT0gJ3J1bm5pbmcnKSB7XG4gICAgICBhYm9ydC5hYm9ydCgpO1xuICAgICAgaWYgKHBlbmRpbmdCZ20gJiYgIWRpc3Bvc2VkKSB7XG4gICAgICAgIGNvbnN0IHtrZXksIG9wdHN9ID0gcGVuZGluZ0JnbTtcbiAgICAgICAgcGVuZGluZ0JnbSA9IG51bGw7XG4gICAgICAgIHN0YXJ0QmdtTm93KGtleSwgb3B0cywgYmdtR2VuZXJhdGlvbik7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgY29uc3QgYWJvcnQgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG4gIGNvbnN0IHdpbiA9IChnbG9iYWxUaGlzIGFzIHt3aW5kb3c/OiBXaW5kb3d9KS53aW5kb3c7XG4gIGlmICh3aW4/LmFkZEV2ZW50TGlzdGVuZXIpIHtcbiAgICBjb25zdCBvbkdlc3R1cmUgPSAoKSA9PiB7XG4gICAgICB2b2lkIHVubG9jaygpO1xuICAgIH07XG4gICAgd2luLmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJkb3duJywgb25HZXN0dXJlLCB7c2lnbmFsOiBhYm9ydC5zaWduYWx9KTtcbiAgICB3aW4uYWRkRXZlbnRMaXN0ZW5lcigna2V5ZG93bicsIG9uR2VzdHVyZSwge3NpZ25hbDogYWJvcnQuc2lnbmFsfSk7XG4gIH1cblxuICByZXR1cm4ge1xuICAgIGdldCBjb250ZXh0KCkge1xuICAgICAgcmV0dXJuIGN0eDtcbiAgICB9LFxuICAgIGdldCBiZ21HYWluKCkge1xuICAgICAgcmV0dXJuIGJnbUdhaW47XG4gICAgfSxcbiAgICBnZXQgc2Z4R2FpbigpIHtcbiAgICAgIHJldHVybiBzZnhHYWluO1xuICAgIH0sXG4gICAgdW5sb2NrLFxuICAgIGFzeW5jIGxvYWQodHJhY2tzKSB7XG4gICAgICBpZiAoZGlzcG9zZWQpIHJldHVybiB7bG9hZGVkOiBbXSwgZmFpbGVkOiBPYmplY3Qua2V5cyh0cmFja3MpfTtcbiAgICAgIGNvbnN0IGxvYWRlZDogc3RyaW5nW10gPSBbXTtcbiAgICAgIGNvbnN0IGZhaWxlZDogc3RyaW5nW10gPSBbXTtcbiAgICAgIGF3YWl0IFByb21pc2UuYWxsKFxuICAgICAgICBPYmplY3QuZW50cmllcyh0cmFja3MpLm1hcCgoW2tleSwgdXJsXSkgPT4ge1xuICAgICAgICAgIHJlZ2lzdGVyZWRLZXlzLmFkZChrZXkpO1xuICAgICAgICAgIGNvbnN0IHRhc2sgPSAoYXN5bmMgKCkgPT4ge1xuICAgICAgICAgICAgY29uc3QgYnl0ZXMgPSBhd2FpdCBmZXRjaEJ5dGVzKHVybCk7XG4gICAgICAgICAgICBpZiAoIWJ5dGVzIHx8IGRpc3Bvc2VkKSB7XG4gICAgICAgICAgICAgIGZhaWxlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmIChjdHgpIHtcbiAgICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBjb25zdCBidWYgPSBhd2FpdCBjdHguZGVjb2RlQXVkaW9EYXRhKGJ5dGVzLnNsaWNlKDApKTtcbiAgICAgICAgICAgICAgICBpZiAoZGlzcG9zZWQpIHtcbiAgICAgICAgICAgICAgICAgIGZhaWxlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGRlY29kZWQuc2V0KGtleSwgYnVmKTtcbiAgICAgICAgICAgICAgICBsb2FkZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgfSBjYXRjaCB7XG4gICAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJhd0J5dGVzLnNldChrZXksIGJ5dGVzKTtcbiAgICAgICAgICAgIGxvYWRlZC5wdXNoKGtleSk7XG4gICAgICAgICAgfSkoKTtcbiAgICAgICAgICBjb25zdCB0cmFja2VkID0gdGFzay5maW5hbGx5KCgpID0+IHtcbiAgICAgICAgICAgIGlmIChwZW5kaW5nTG9hZHMuZ2V0KGtleSkgPT09IHRyYWNrZWQpIHtcbiAgICAgICAgICAgICAgcGVuZGluZ0xvYWRzLmRlbGV0ZShrZXkpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH0pO1xuICAgICAgICAgIHBlbmRpbmdMb2Fkcy5zZXQoa2V5LCB0cmFja2VkKTtcbiAgICAgICAgICByZXR1cm4gdHJhY2tlZDtcbiAgICAgICAgfSksXG4gICAgICApO1xuICAgICAgcmV0dXJuIHtsb2FkZWQsIGZhaWxlZH07XG4gICAgfSxcbiAgICBwbGF5QmdtLFxuICAgIHN0b3BCZ20sXG4gICAgcGxheVNmeChrZXlPclVybCwgb3B0cyA9IHt9KSB7XG4gICAgICBpZiAoZGlzcG9zZWQgfHwgbXV0ZWQpIHJldHVybjtcbiAgICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgICAgaWYgKCFhdWRpb0N0eCB8fCBhdWRpb0N0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcgfHwgIXNmeEdhaW4pIHJldHVybjtcbiAgICAgIGNvbnN0IG1pbkdhcCA9IG9wdHMubWluR2FwTXMgPz8gZGVmYXVsdFNmeE1pbkdhcE1zO1xuICAgICAgY29uc3QgdCA9IG5vdygpO1xuICAgICAgY29uc3QgcHJldiA9IGxhc3RTZnhBdC5nZXQoa2V5T3JVcmwpO1xuICAgICAgaWYgKG1pbkdhcCA+IDAgJiYgcHJldiAhPT0gdW5kZWZpbmVkICYmIHQgLSBwcmV2IDwgbWluR2FwKSByZXR1cm47XG4gICAgICBsYXN0U2Z4QXQuc2V0KGtleU9yVXJsLCB0KTtcblxuICAgICAgdm9pZCByZXNvbHZlQnVmZmVyKGtleU9yVXJsKS50aGVuKChidWZmZXIpID0+IHtcbiAgICAgICAgaWYgKGRpc3Bvc2VkIHx8IG11dGVkIHx8ICFidWZmZXIgfHwgIWN0eCB8fCAhc2Z4R2FpbikgcmV0dXJuO1xuICAgICAgICBjb25zdCBzb3VyY2UgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgICBzb3VyY2UuYnVmZmVyID0gYnVmZmVyO1xuICAgICAgICBjb25zdCBiYXNlUmF0ZSA9IG9wdHMucmF0ZSA/PyAxO1xuICAgICAgICBjb25zdCBqaXR0ZXIgPSBvcHRzLmppdHRlciA/PyAwO1xuICAgICAgICBpZiAoc291cmNlLnBsYXliYWNrUmF0ZSkge1xuICAgICAgICAgIHNvdXJjZS5wbGF5YmFja1JhdGUudmFsdWUgPVxuICAgICAgICAgICAgaml0dGVyID4gMFxuICAgICAgICAgICAgICA/IE1hdGgubWF4KDAuMjUsIGJhc2VSYXRlICsgKE1hdGgucmFuZG9tKCkgKiAyIC0gMSkgKiBqaXR0ZXIpXG4gICAgICAgICAgICAgIDogYmFzZVJhdGU7XG4gICAgICAgIH1cbiAgICAgICAgZ2Fpbi5nYWluLnZhbHVlID0gY2xhbXAwMShvcHRzLnZvbHVtZSA/PyAxKTtcbiAgICAgICAgc291cmNlLmNvbm5lY3QoZ2Fpbik7XG4gICAgICAgIGdhaW4uY29ubmVjdChzZnhHYWluKTtcbiAgICAgICAgc291cmNlLnN0YXJ0KCk7XG4gICAgICB9KTtcbiAgICB9LFxuICAgIHNldE11dGVkKG5leHQpIHtcbiAgICAgIG11dGVFeHBsaWNpdGx5U2V0ID0gdHJ1ZTtcbiAgICAgIG11dGVkID0gQm9vbGVhbihuZXh0KTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgaWYgKG11dGVTdG9yYWdlS2V5KSB3cml0ZVNhdmVkTXV0ZShtdXRlU3RvcmFnZUtleSwgbXV0ZWQpO1xuICAgIH0sXG4gICAgdG9nZ2xlTXV0ZSgpIHtcbiAgICAgIG11dGVFeHBsaWNpdGx5U2V0ID0gdHJ1ZTtcbiAgICAgIG11dGVkID0gIW11dGVkO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHdyaXRlU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5LCBtdXRlZCk7XG4gICAgICByZXR1cm4gbXV0ZWQ7XG4gICAgfSxcbiAgICBpc011dGVkOiAoKSA9PiBtdXRlZCxcbiAgICBzZXRCZ21Wb2x1bWUodm9sdW1lKSB7XG4gICAgICBiZ21Wb2x1bWUgPSBjbGFtcDAxKHZvbHVtZSk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICB9LFxuICAgIHNldFNmeFZvbHVtZSh2b2x1bWUpIHtcbiAgICAgIHNmeFZvbHVtZSA9IGNsYW1wMDEodm9sdW1lKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgIH0sXG4gICAgZGlzcG9zZSgpIHtcbiAgICAgIGRpc3Bvc2VkID0gdHJ1ZTtcbiAgICAgIHN0b3BCZ20oKTtcbiAgICAgIGFib3J0LmFib3J0KCk7XG4gICAgICBjb25zdCB0b0Nsb3NlID0gY3R4O1xuICAgICAgY3R4ID0gbnVsbDtcbiAgICAgIG1hc3RlckdhaW4gPSBudWxsO1xuICAgICAgYmdtR2FpbiA9IG51bGw7XG4gICAgICBzZnhHYWluID0gbnVsbDtcbiAgICAgIHZvaWQgdG9DbG9zZT8uY2xvc2U/LigpLmNhdGNoKCgpID0+IHt9KTtcbiAgICB9LFxuICB9O1xufVxuIiwgImltcG9ydCB7IGNyZWF0ZUF1ZGlvLCB0eXBlIEF1ZGlvTWFuYWdlciB9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvYXVkaW8nO1xuXG5leHBvcnQgY2xhc3MgU291bmRFbmdpbmUge1xuICBwcml2YXRlIGF1ZGlvOiBBdWRpb01hbmFnZXI7XG4gIHByaXZhdGUgbG9hZGVkID0gZmFsc2U7XG4gIHByaXZhdGUgY3VycmVudEJnbTogJ25vbmUnIHwgJ2RhcmsnIHwgJ2Jvc3MnID0gJ25vbmUnO1xuICBwcml2YXRlIGR1Y2tUaW1lb3V0OiBudW1iZXIgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBsYXN0U3RlcFRpbWUgPSAwO1xuXG4gIGNvbnN0cnVjdG9yKGluaXRpYWxNdXRlZCA9IGZhbHNlKSB7XG4gICAgdGhpcy5hdWRpbyA9IGNyZWF0ZUF1ZGlvKHtcbiAgICAgIGJnbVZvbHVtZTogMC4zNixcbiAgICAgIHNmeFZvbHVtZTogMC42OCxcbiAgICAgIG11dGVkOiBpbml0aWFsTXV0ZWQsXG4gICAgICBtdXRlU3RvcmFnZUtleTogJ2RlYXRodHJhcF9tdXRlZCcsXG4gICAgfSk7XG4gIH1cblxuICBhc3luYyBwcmVsb2FkKCk6IFByb21pc2U8dm9pZD4ge1xuICAgIGlmICh0aGlzLmxvYWRlZCkgcmV0dXJuO1xuICAgIHRoaXMubG9hZGVkID0gdHJ1ZTtcbiAgICBhd2FpdCB0aGlzLmF1ZGlvLmxvYWQoe1xuICAgICAgYmdtX2Rhcms6ICdhc3NldHMvYXVkaW8vYmdtX2RhcmsubXAzJyxcbiAgICAgIGJnbV9ib3NzOiAnYXNzZXRzL2F1ZGlvL2JnbV9ib3NzLm1wMycsXG4gICAgfSk7XG4gIH1cblxuICB1bmxvY2soKTogdm9pZCB7XG4gICAgdGhpcy5hdWRpby51bmxvY2soKTtcbiAgfVxuXG4gIGlzTXV0ZWQoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMuYXVkaW8uaXNNdXRlZCgpO1xuICB9XG5cbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuIHtcbiAgICByZXR1cm4gdGhpcy5hdWRpby50b2dnbGVNdXRlKCk7XG4gIH1cblxuICBzZXRNdXRlZChtOiBib29sZWFuKTogdm9pZCB7XG4gICAgdGhpcy5hdWRpby5zZXRNdXRlZChtKTtcbiAgfVxuXG4gIHBsYXlNdXNpYyhraW5kOiAnZGFyaycgfCAnYm9zcycpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5jdXJyZW50QmdtID09PSBraW5kKSByZXR1cm47XG4gICAgdGhpcy5jdXJyZW50QmdtID0ga2luZDtcbiAgICB0aGlzLmF1ZGlvLnBsYXlCZ20oa2luZCA9PT0gJ2Jvc3MnID8gJ2JnbV9ib3NzJyA6ICdiZ21fZGFyaycsIHtcbiAgICAgIGxvb3A6IHRydWUsXG4gICAgICB2b2x1bWU6IGtpbmQgPT09ICdib3NzJyA/IDAuNDIgOiAwLjM0LFxuICAgICAgZmFkZU1zOiA0NTAsXG4gICAgfSk7XG4gIH1cblxuICBzdG9wTXVzaWMoKTogdm9pZCB7XG4gICAgdGhpcy5jdXJyZW50QmdtID0gJ25vbmUnO1xuICAgIHRoaXMuYXVkaW8uc3RvcEJnbSgpO1xuICB9XG5cbiAgLyoqIEVlcmllIHNpbGVuY2UgcHN5Y2hvbG9naWNhbCBkcm9wIGJlZm9yZSBhIHN1ZGRlbiBzY2FyZSBvciB0cmFwICovXG4gIHRyaWdnZXJFZXJpZVNpbGVuY2UoZHVyYXRpb25NcyA9IDE3MDApOiB2b2lkIHtcbiAgICB0aGlzLmF1ZGlvLnNldEJnbVZvbHVtZSgwLjAzKTtcbiAgICBpZiAodGhpcy5kdWNrVGltZW91dCAhPT0gbnVsbCkgd2luZG93LmNsZWFyVGltZW91dCh0aGlzLmR1Y2tUaW1lb3V0KTtcbiAgICB0aGlzLmR1Y2tUaW1lb3V0ID0gd2luZG93LnNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgdGhpcy5hdWRpby5zZXRCZ21Wb2x1bWUoMC4zNik7XG4gICAgICB0aGlzLmR1Y2tUaW1lb3V0ID0gbnVsbDtcbiAgICB9LCBkdXJhdGlvbk1zKTtcbiAgfVxuXG4gIHByaXZhdGUgZ2V0Q3R4KCk6IHsgY3R4OiBBdWRpb0NvbnRleHQ7IG91dDogR2Fpbk5vZGUgfSB8IG51bGwge1xuICAgIGlmICh0aGlzLmF1ZGlvLmlzTXV0ZWQoKSkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgY3R4ID0gdGhpcy5hdWRpby5jb250ZXh0O1xuICAgIGNvbnN0IG91dCA9IHRoaXMuYXVkaW8uc2Z4R2FpbjtcbiAgICBpZiAoIWN0eCB8fCAhb3V0IHx8IGN0eC5zdGF0ZSAhPT0gJ3J1bm5pbmcnKSByZXR1cm4gbnVsbDtcbiAgICByZXR1cm4geyBjdHgsIG91dCB9O1xuICB9XG5cbiAgcHJpdmF0ZSB0b25lKFxuICAgIGZyZXFTdGFydDogbnVtYmVyLFxuICAgIGZyZXFFbmQ6IG51bWJlcixcbiAgICBkdXI6IG51bWJlcixcbiAgICB0eXBlOiBPc2NpbGxhdG9yVHlwZSxcbiAgICBnYWluVmFsOiBudW1iZXIsXG4gICAgZGVsYXkgPSAwXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IHBhaXIgPSB0aGlzLmdldEN0eCgpO1xuICAgIGlmICghcGFpcikgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IHBhaXI7XG4gICAgY29uc3Qgbm93ID0gY3R4LmN1cnJlbnRUaW1lICsgZGVsYXk7XG4gICAgY29uc3Qgb3NjID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICBjb25zdCBnID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBvc2MudHlwZSA9IHR5cGU7XG4gICAgb3NjLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZShNYXRoLm1heCgyMCwgZnJlcVN0YXJ0KSwgbm93KTtcbiAgICBvc2MuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoTWF0aC5tYXgoMjAsIGZyZXFFbmQpLCBub3cgKyBkdXIpO1xuICAgIGcuZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjAwMDEsIG5vdyk7XG4gICAgZy5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKGdhaW5WYWwsIG5vdyArIE1hdGgubWluKDAuMDE1LCBkdXIgKiAwLjI1KSk7XG4gICAgZy5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDAxLCBub3cgKyBkdXIpO1xuICAgIG9zYy5jb25uZWN0KGcpO1xuICAgIGcuY29ubmVjdChvdXQpO1xuICAgIG9zYy5zdGFydChub3cpO1xuICAgIG9zYy5zdG9wKG5vdyArIGR1ciArIDAuMDIpO1xuICB9XG5cbiAgcHJpdmF0ZSBub2lzZUJ1cnN0KGR1cjogbnVtYmVyLCBmaWx0ZXJGcmVxOiBudW1iZXIsIGdhaW5WYWw6IG51bWJlciwgZGVsYXkgPSAwKTogdm9pZCB7XG4gICAgY29uc3QgcGFpciA9IHRoaXMuZ2V0Q3R4KCk7XG4gICAgaWYgKCFwYWlyKSByZXR1cm47XG4gICAgY29uc3QgeyBjdHgsIG91dCB9ID0gcGFpcjtcbiAgICBjb25zdCBub3cgPSBjdHguY3VycmVudFRpbWUgKyBkZWxheTtcbiAgICBjb25zdCBzYW1wbGVDb3VudCA9IE1hdGgubWF4KDEyOCwgTWF0aC5mbG9vcihjdHguc2FtcGxlUmF0ZSAqIGR1cikpO1xuICAgIGNvbnN0IGJ1ZiA9IGN0eC5jcmVhdGVCdWZmZXIoMSwgc2FtcGxlQ291bnQsIGN0eC5zYW1wbGVSYXRlKTtcbiAgICBjb25zdCBkYXRhID0gYnVmLmdldENoYW5uZWxEYXRhKDApO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc2FtcGxlQ291bnQ7IGkrKykge1xuICAgICAgZGF0YVtpXSA9IChNYXRoLnJhbmRvbSgpICogMiAtIDEpICogKDEgLSBpIC8gc2FtcGxlQ291bnQpO1xuICAgIH1cbiAgICBjb25zdCBzcmMgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgc3JjLmJ1ZmZlciA9IGJ1ZjtcbiAgICBjb25zdCBmbHQgPSBjdHguY3JlYXRlQmlxdWFkRmlsdGVyKCk7XG4gICAgZmx0LnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgIGZsdC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoZmlsdGVyRnJlcSwgbm93KTtcbiAgICBmbHQuUS5zZXRWYWx1ZUF0VGltZSgxLjIsIG5vdyk7XG4gICAgY29uc3QgZyA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgZy5nYWluLnNldFZhbHVlQXRUaW1lKGdhaW5WYWwsIG5vdyk7XG4gICAgZy5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDAxLCBub3cgKyBkdXIpO1xuICAgIHNyYy5jb25uZWN0KGZsdCk7XG4gICAgZmx0LmNvbm5lY3QoZyk7XG4gICAgZy5jb25uZWN0KG91dCk7XG4gICAgc3JjLnN0YXJ0KG5vdyk7XG4gIH1cblxuICBwbGF5Q2xpY2soKTogdm9pZCB7XG4gICAgdGhpcy50b25lKDU0MCwgMjkwLCAwLjA2LCAndHJpYW5nbGUnLCAwLjIyKTtcbiAgfVxuXG4gIHBsYXlGb290c3RlcChzcHJpbnRpbmc6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICBjb25zdCBub3cgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICBjb25zdCBtaW5HYXAgPSBzcHJpbnRpbmcgPyAyMzAgOiAzNDA7XG4gICAgaWYgKG5vdyAtIHRoaXMubGFzdFN0ZXBUaW1lIDwgbWluR2FwKSByZXR1cm47XG4gICAgdGhpcy5sYXN0U3RlcFRpbWUgPSBub3c7XG4gICAgdGhpcy5ub2lzZUJ1cnN0KDAuMDUsIHNwcmludGluZyA/IDQ4MCA6IDM0MCwgc3ByaW50aW5nID8gMC4xNiA6IDAuMSk7XG4gICAgdGhpcy50b25lKDExMCArIE1hdGgucmFuZG9tKCkgKiAyNSwgNTUsIDAuMDQ1LCAnc2luZScsIDAuMTIpO1xuICB9XG5cbiAgcGxheUp1bXAoKTogdm9pZCB7XG4gICAgdGhpcy50b25lKDE5MCwgNDQwLCAwLjE0LCAndHJpYW5nbGUnLCAwLjI0KTtcbiAgICB0aGlzLm5vaXNlQnVyc3QoMC4wNywgOTAwLCAwLjA4KTtcbiAgfVxuXG4gIHBsYXlTbGlkZSgpOiB2b2lkIHtcbiAgICB0aGlzLm5vaXNlQnVyc3QoMC4yNCwgMTEwMCwgMC4yKTtcbiAgICB0aGlzLnRvbmUoMjQwLCA5NSwgMC4yMiwgJ3Nhd3Rvb3RoJywgMC4xKTtcbiAgfVxuXG4gIHBsYXlDb2luKGlzUmVsaWMgPSBmYWxzZSk6IHZvaWQge1xuICAgIGlmIChpc1JlbGljKSB7XG4gICAgICB0aGlzLnRvbmUoNjYwLCA4ODAsIDAuMTIsICd0cmlhbmdsZScsIDAuMjYsIDApO1xuICAgICAgdGhpcy50b25lKDg4MCwgMTMyMCwgMC4yMiwgJ3NpbmUnLCAwLjI4LCAwLjA5KTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy50b25lKDgyMCwgMTI0MCwgMC4xLCAnc2luZScsIDAuMik7XG4gICAgICB0aGlzLnRvbmUoMTI0MCwgMTU2MCwgMC4xMiwgJ3RyaWFuZ2xlJywgMC4xNiwgMC4wNSk7XG4gICAgfVxuICB9XG5cbiAgcGxheUNoZWNrcG9pbnQoKTogdm9pZCB7XG4gICAgdGhpcy50b25lKDQ0MCwgNDQwLCAwLjE0LCAndHJpYW5nbGUnLCAwLjI1LCAwKTtcbiAgICB0aGlzLnRvbmUoNTU0LCA1NTQsIDAuMTYsICd0cmlhbmdsZScsIDAuMjUsIDAuMDgpO1xuICAgIHRoaXMudG9uZSg2NTksIDg4MCwgMC4yOCwgJ3NpbmUnLCAwLjI4LCAwLjE2KTtcbiAgfVxuXG4gIHBsYXlTd2l0Y2goKTogdm9pZCB7XG4gICAgdGhpcy50b25lKDMyMCwgNjIwLCAwLjEyLCAnc3F1YXJlJywgMC4yKTtcbiAgICB0aGlzLm5vaXNlQnVyc3QoMC4wOCwgMTYwMCwgMC4xNSk7XG4gIH1cblxuICBwbGF5VHJhcFRyaWdnZXIoKTogdm9pZCB7XG4gICAgdGhpcy5ub2lzZUJ1cnN0KDAuMTEsIDIxMDAsIDAuMjgpO1xuICAgIHRoaXMudG9uZSg0ODAsIDE0MCwgMC4xNCwgJ3Nhd3Rvb3RoJywgMC4yNik7XG4gIH1cblxuICBwbGF5RXhwbG9zaW9uKCk6IHZvaWQge1xuICAgIHRoaXMubm9pc2VCdXJzdCgwLjU1LCAyMjAsIDAuNTUpO1xuICAgIHRoaXMudG9uZSgxMzAsIDMyLCAwLjQ4LCAnc2F3dG9vdGgnLCAwLjQyKTtcbiAgfVxuXG4gIHBsYXlIb3Jyb3JTdGluZygpOiB2b2lkIHtcbiAgICB0aGlzLnRvbmUoOTIwLCA4NzAsIDAuMzYsICdzYXd0b290aCcsIDAuMjgpO1xuICAgIHRoaXMudG9uZSg5NzUsIDkxMCwgMC4zOCwgJ3Nhd3Rvb3RoJywgMC4yNCk7XG4gICAgdGhpcy50b25lKDg1LCA0MiwgMC40NSwgJ3RyaWFuZ2xlJywgMC4zNik7XG4gICAgdGhpcy5ub2lzZUJ1cnN0KDAuMjgsIDI0MDAsIDAuMjUpO1xuICB9XG5cbiAgLyoqIFVuY2Fubnkgd2FycGVkIGNoZWNrcG9pbnQgY2hpbWUgdGhhdCBzaGF0dGVycyBpbnRvIGEgZ2hvc3RseSBzdGluZyAqL1xuICBwbGF5TWlyYWdlU2hhdHRlcigpOiB2b2lkIHtcbiAgICAvLyBCcmllZiBkZWNlcHRpdmUgY2hlY2twb2ludCBjaG9yZCB0aGF0IGRldHVuZXMgc2hhcnBseSBkb3dud2FyZFxuICAgIHRoaXMudG9uZSg0NDAsIDMxMSwgMC4yNiwgJ3RyaWFuZ2xlJywgMC4yNiwgMCk7XG4gICAgdGhpcy50b25lKDU1NCwgMzcwLCAwLjMyLCAnc2F3dG9vdGgnLCAwLjIsIDAuMDUpO1xuICAgIC8vIENyeXN0YWxsaW5lIHNoYXR0ZXIgKyBlZXJpZSBzdWIgZHJvcFxuICAgIHRoaXMubm9pc2VCdXJzdCgwLjI2LCAzMjAwLCAwLjI4LCAwLjA4KTtcbiAgICB0aGlzLm5vaXNlQnVyc3QoMC4xOCwgMTgwMCwgMC4yMiwgMC4xNCk7XG4gICAgdGhpcy50b25lKDExMCwgMzgsIDAuNDgsICdzaW5lJywgMC4zNCwgMC4wNik7XG4gIH1cblxuICAvKiogU3BlY3RyYWwgYWlyeSB3aG9vc2ggd2hlbiBhbiBpbGx1c29yeSBmb3Jlc3Qgd2FsbCBwaGFzZXMgb3V0ICovXG4gIHBsYXlJbGx1c2lvbkRpc3NvbHZlKCk6IHZvaWQge1xuICAgIHRoaXMubm9pc2VCdXJzdCgwLjM2LCAxNDUwLCAwLjIsIDApO1xuICAgIHRoaXMudG9uZSg2MjAsIDI5MCwgMC4zNCwgJ3NpbmUnLCAwLjE2LCAwLjAyKTtcbiAgICB0aGlzLnRvbmUoOTMwLCA0NDAsIDAuMjgsICd0cmlhbmdsZScsIDAuMSwgMC4wNik7XG4gIH1cblxuICBwbGF5RGVhdGgoKTogdm9pZCB7XG4gICAgdGhpcy5ub2lzZUJ1cnN0KDAuNDIsIDQyMCwgMC40NSk7XG4gICAgdGhpcy50b25lKDI0MCwgNDUsIDAuNDYsICdzYXd0b290aCcsIDAuMzgpO1xuICAgIHRoaXMudG9uZSgxODAsIDM2LCAwLjUyLCAnc3F1YXJlJywgMC4yNSwgMC4wNik7XG4gIH1cblxuICBwbGF5Qm9zc0hpdCgpOiB2b2lkIHtcbiAgICB0aGlzLm5vaXNlQnVyc3QoMC4zNSwgMzYwLCAwLjQpO1xuICAgIHRoaXMudG9uZSgxNjAsIDYwLCAwLjM0LCAnc2F3dG9vdGgnLCAwLjM1KTtcbiAgICB0aGlzLnRvbmUoNTIwLCA3ODAsIDAuMTgsICd0cmlhbmdsZScsIDAuMjQsIDAuMSk7XG4gIH1cblxuICBwbGF5VmljdG9yeSgpOiB2b2lkIHtcbiAgICBjb25zdCBub3RlcyA9IFs1MjMuMjUsIDY1OS4yNSwgNzgzLjk5LCAxMDQ2LjVdO1xuICAgIG5vdGVzLmZvckVhY2goKG4sIGkpID0+IHtcbiAgICAgIHRoaXMudG9uZShuLCBuICogMS4wMSwgMC4yNiwgJ3RyaWFuZ2xlJywgMC4yNiwgaSAqIDAuMTEpO1xuICAgIH0pO1xuICB9XG59XG4iLCAiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuaW1wb3J0IHsgR0xURkxvYWRlciB9IGZyb20gJ3RocmVlL2FkZG9ucy9sb2FkZXJzL0dMVEZMb2FkZXIuanMnO1xuaW1wb3J0IHR5cGUge1xuICBHYW1lTW9kZSxcbiAgTGV2ZWxEZWYsXG4gIFBsYXRmb3JtRGVmLFxuICBTYXZlRGF0YSxcbiAgU2NyZWVuU3RhdGUsXG4gIFNraW5EZWYsXG59IGZyb20gJy4vdHlwZXMnO1xuaW1wb3J0IHsgZ2V0V29ybGRUaGVtZSwgU0tJTlMgfSBmcm9tICcuL3dvcmxkcyc7XG5pbXBvcnQgeyBnZW5lcmF0ZUxldmVsIH0gZnJvbSAnLi9sZXZlbEdlbmVyYXRvcic7XG5pbXBvcnQgeyBTb3VuZEVuZ2luZSB9IGZyb20gJy4vYXVkaW8nO1xuaW1wb3J0IHsgd2FybXVwU2hhZGVycyB9IGZyb20gJy4vc2hhZGVyV2FybXVwJztcblxuZXhwb3J0IGludGVyZmFjZSBJbnB1dFN0YXRlIHtcbiAgbW92ZVg6IG51bWJlcjtcbiAgbW92ZVo6IG51bWJlcjtcbiAganVtcDogYm9vbGVhbjtcbiAganVtcEp1c3RQcmVzc2VkOiBib29sZWFuO1xuICBydW46IGJvb2xlYW47XG4gIHNsaWRlOiBib29sZWFuO1xuICBpbnRlcmFjdDogYm9vbGVhbjtcbiAgaW50ZXJhY3RKdXN0UHJlc3NlZDogYm9vbGVhbjtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBFbmdpbmVDYWxsYmFja3Mge1xuICBvbkh1ZFVwZGF0ZTogKCkgPT4gdm9pZDtcbiAgb25BbGVydDogKG1zZzogc3RyaW5nLCBjb2xvcj86IHN0cmluZykgPT4gdm9pZDtcbiAgb25JbnRlcmFjdFByb21wdDogKHRleHQ6IHN0cmluZyB8IG51bGwpID0+IHZvaWQ7XG4gIG9uU2NyZWVuRmxhc2g6IChjb2xvcjogc3RyaW5nLCBkdXJhdGlvbk1zPzogbnVtYmVyKSA9PiB2b2lkO1xuICBvbkxldmVsQ29tcGxldGU6IChzdGF0czoge1xuICAgIGxldmVsOiBudW1iZXI7XG4gICAgdGltZVNlYzogbnVtYmVyO1xuICAgIGNvaW5zRWFybmVkOiBudW1iZXI7XG4gICAgbGl2ZXNMZWZ0OiBudW1iZXI7XG4gICAgbW9kZTogR2FtZU1vZGU7XG4gICAgd2lubmVyPzogc3RyaW5nO1xuICAgIGlzQm9zczogYm9vbGVhbjtcbiAgfSkgPT4gdm9pZDtcbiAgb25HYW1lT3ZlcjogKHN0YXRzOiB7IGxldmVsOiBudW1iZXI7IGRlYXRoczogbnVtYmVyOyBjb2luc0Vhcm5lZDogbnVtYmVyIH0pID0+IHZvaWQ7XG4gIG9uRGVhdGg6ICgpID0+IHZvaWQ7XG4gIG9uQ29pbkNvbGxlY3RlZDogKGFtb3VudDogbnVtYmVyLCBpc1JlbGljOiBib29sZWFuKSA9PiB2b2lkO1xufVxuXG5pbnRlcmZhY2UgUnVudGltZVBsYXRmb3JtIHtcbiAgZGVmOiBQbGF0Zm9ybURlZjtcbiAgbWVzaDogVEhSRUUuTWVzaDtcbiAgYWN0aXZlOiBib29sZWFuO1xuICB0cmlnZ2VyZWQ6IGJvb2xlYW47XG4gIHRpbWVyOiBudW1iZXI7XG4gIGJhc2VZOiBudW1iZXI7XG59XG5cbmludGVyZmFjZSBSdW50aW1lVHJhcCB7XG4gIGlkOiBzdHJpbmc7XG4gIHR5cGU6IExldmVsRGVmWyd0cmFwcyddW251bWJlcl1bJ3R5cGUnXTtcbiAgZ3JvdXA6IFRIUkVFLkdyb3VwO1xuICB4OiBudW1iZXI7XG4gIHk6IG51bWJlcjtcbiAgejogbnVtYmVyO1xuICB3OiBudW1iZXI7XG4gIGg6IG51bWJlcjtcbiAgZDogbnVtYmVyO1xuICBzcGVlZDogbnVtYmVyO1xuICBwaGFzZTogbnVtYmVyO1xuICB0cmlnZ2VyWjogbnVtYmVyO1xuICBhY3RpdmU6IGJvb2xlYW47XG4gIGRvcm1hbnQ6IGJvb2xlYW47XG4gIHRyaWdnZXJlZDogYm9vbGVhbjtcbiAgdGltZXI6IG51bWJlcjtcbiAgaXNSZXdhcmQ6IGJvb2xlYW47XG4gIG9wZW5lZDogYm9vbGVhbjtcbiAgbGlkUGl2b3Q/OiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIGhhemFyZE1lc2g/OiBUSFJFRS5PYmplY3QzRDtcbn1cblxuaW50ZXJmYWNlIFJ1bnRpbWVFbmVteSB7XG4gIGlkOiBzdHJpbmc7XG4gIHR5cGU6IExldmVsRGVmWydlbmVtaWVzJ11bbnVtYmVyXVsndHlwZSddO1xuICBncm91cDogVEhSRUUuR3JvdXA7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIGhvbWVYOiBudW1iZXI7XG4gIGhvbWVaOiBudW1iZXI7XG4gIHBhdHJvbFdpZHRoOiBudW1iZXI7XG4gIHNwZWVkOiBudW1iZXI7XG4gIHRyaWdnZXJaOiBudW1iZXI7XG4gIGFjdGl2ZTogYm9vbGVhbjtcbiAgZG9ybWFudDogYm9vbGVhbjtcbiAgd2FrZURlbGF5OiBudW1iZXI7XG4gIHJldmVhbGVkOiBib29sZWFuO1xuICBwaGFzZTogbnVtYmVyO1xuICBsZWZ0QXJtPzogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICByaWdodEFybT86IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgbGVmdExlZz86IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcmlnaHRMZWc/OiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG59XG5cbmludGVyZmFjZSBSdW50aW1lQ2hlY2twb2ludCB7XG4gIGluZGV4OiBudW1iZXI7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIGFjdGl2YXRlZDogYm9vbGVhbjtcbiAgcmVxdWlyZXNTd2l0Y2g6IGJvb2xlYW47XG4gIHN3aXRjaEFjdGl2YXRlZDogYm9vbGVhbjtcbiAgc3dpdGNoUG9zPzogeyB4OiBudW1iZXI7IHk6IG51bWJlcjsgejogbnVtYmVyIH07XG4gIGNyeXN0YWxNZXNoPzogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBzd2l0Y2hNZXNoPzogVEhSRUUuTWVzaDtcbn1cblxuaW50ZXJmYWNlIFJ1bnRpbWVGYWtlQ2hlY2twb2ludCB7XG4gIGlkOiBzdHJpbmc7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIG91dGNvbWU6ICdhbWJ1c2gnIHwgJ3NwaWtlcycgfCAnbWlyYWdlJztcbiAgbWVzc2FnZTogc3RyaW5nO1xuICB0aW50OiAndmlvbGV0JyB8ICdzaWNrbHlfZ3JlZW4nO1xuICBsaW5rZWRFbmVteUlkPzogc3RyaW5nO1xuICBsaW5rZWRUcmFwSWQ/OiBzdHJpbmc7XG4gIHRyaWdnZXJlZDogYm9vbGVhbjtcbiAgZ3JvdXA6IFRIUkVFLkdyb3VwO1xuICBjcnlzdGFsTWVzaD86IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgZW1pc3NpdmVNYXRzOiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbFtdO1xuICBoYWxvUmluZzogVEhSRUUuTWVzaDtcbiAgYmFzZUNvbG9ySGV4OiBudW1iZXI7XG4gIGZsaWNrZXJQaGFzZTogbnVtYmVyO1xufVxuXG5pbnRlcmZhY2UgUnVudGltZUlsbHVzb3J5V2FsbCB7XG4gIGlkOiBzdHJpbmc7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIHc6IG51bWJlcjtcbiAgaDogbnVtYmVyO1xuICBkOiBudW1iZXI7XG4gIGJlaGF2aW9yOiAnYmxvY2tpbmdfZGlzc29sdmUnIHwgJ3Bhc3NfdGhyb3VnaCc7XG4gIHJldmVhbE1lc3NhZ2U6IHN0cmluZztcbiAgbGlua2VkRW5lbXlJZD86IHN0cmluZztcbiAgcmV2ZWFsZWQ6IGJvb2xlYW47XG4gIGRpc3NvbHZlUHJvZ3Jlc3M6IG51bWJlcjtcbiAgbWVzaDogVEhSRUUuTWVzaDtcbiAgbWF0ZXJpYWw6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICB0cmltTWVzaDogVEhSRUUuTWVzaDtcbiAgdHJpbU1hdGVyaWFsOiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgcGhhc2U6IG51bWJlcjtcbn1cblxuaW50ZXJmYWNlIFJ1bnRpbWVDb2luIHtcbiAgaWQ6IHN0cmluZztcbiAgeDogbnVtYmVyO1xuICB5OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgdmFsdWU6IG51bWJlcjtcbiAgaXNSZWxpYzogYm9vbGVhbjtcbiAgY29sbGVjdGVkOiBib29sZWFuO1xuICBtZXNoOiBUSFJFRS5NZXNoO1xufVxuXG5pbnRlcmZhY2UgUnVudGltZUJvc3Mge1xuICBuYW1lOiBzdHJpbmc7XG4gIGdyb3VwOiBUSFJFRS5Hcm91cDtcbiAgeDogbnVtYmVyO1xuICB5OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgaHA6IG51bWJlcjtcbiAgbWF4SHA6IG51bWJlcjtcbiAgYXR0YWNrVGltZXI6IG51bWJlcjtcbiAgYmVhbU1lc2g6IFRIUkVFLk1lc2g7XG4gIGJlYW1BbmdsZTogbnVtYmVyO1xuICB3YXZlTWVzaDogVEhSRUUuTWVzaDtcbiAgd2F2ZVJhZGl1czogbnVtYmVyO1xuICB3YXZlQWN0aXZlOiBib29sZWFuO1xuICBzd2l0Y2hlczogQXJyYXk8eyBpZDogc3RyaW5nOyB4OiBudW1iZXI7IHk6IG51bWJlcjsgejogbnVtYmVyOyB1c2VkOiBib29sZWFuOyBtZXNoOiBUSFJFRS5NZXNoIH0+O1xuICBsZWZ0QXJtPzogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICByaWdodEFybT86IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbn1cblxuaW50ZXJmYWNlIFBsYXllckFjdG9yIHtcbiAgaWQ6ICdwMScgfCAncDInO1xuICBncm91cDogVEhSRUUuR3JvdXA7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIHZ4OiBudW1iZXI7XG4gIHZ5OiBudW1iZXI7XG4gIHZ6OiBudW1iZXI7XG4gIHlhdzogbnVtYmVyO1xuICBncm91bmRlZDogYm9vbGVhbjtcbiAgY295b3RlVGltZXI6IG51bWJlcjtcbiAganVtcEJ1ZmZlcjogbnVtYmVyO1xuICBzbGlkaW5nOiBib29sZWFuO1xuICBzbGlkZVRpbWVyOiBudW1iZXI7XG4gIGFsaXZlOiBib29sZWFuO1xuICByZXNwYXduVGltZXI6IG51bWJlcjtcbiAgbGl2ZXM6IG51bWJlcjtcbiAgaW52dWxuVGltZXI6IG51bWJlcjtcbiAgYW5pbVBoYXNlOiBudW1iZXI7XG4gIGZpbmlzaGVkOiBib29sZWFuO1xuICBsZWZ0QXJtPzogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICByaWdodEFybT86IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgbGVmdExlZz86IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcmlnaHRMZWc/OiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIGhlYWQ/OiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHNoYWRvd0RlY2FsOiBUSFJFRS5NZXNoO1xufVxuXG5pbnRlcmZhY2UgUGFydGljbGUge1xuICBtZXNoOiBUSFJFRS5NZXNoO1xuICB2eDogbnVtYmVyO1xuICB2eTogbnVtYmVyO1xuICB2ejogbnVtYmVyO1xuICBsaWZlOiBudW1iZXI7XG4gIG1heExpZmU6IG51bWJlcjtcbn1cblxuY29uc3QgRklYRURfRFQgPSAxIC8gNjA7XG5jb25zdCBHUkFWSVRZID0gLTI2O1xuY29uc3QgSlVNUF9WRUwgPSAxMS40O1xuY29uc3QgV0FMS19TUEVFRCA9IDcuNDtcbmNvbnN0IFJVTl9TUEVFRCA9IDExLjA7XG5jb25zdCBTTElERV9TUEVFRCA9IDEyLjI7XG5cbmV4cG9ydCBjbGFzcyBHYW1lRW5naW5lIHtcbiAgcHJpdmF0ZSBjYW52YXM6IEhUTUxDYW52YXNFbGVtZW50O1xuICBwcml2YXRlIHJlbmRlcmVyOiBUSFJFRS5XZWJHTFJlbmRlcmVyO1xuICBwcml2YXRlIHNjZW5lOiBUSFJFRS5TY2VuZTtcbiAgcHJpdmF0ZSBjYW1lcmE6IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhO1xuICBwcml2YXRlIHRpbWVyOiBUSFJFRS5UaW1lcjtcbiAgcHJpdmF0ZSBzb3VuZDogU291bmRFbmdpbmU7XG4gIHByaXZhdGUgY2I6IEVuZ2luZUNhbGxiYWNrcztcbiAgcHJpdmF0ZSBzYXZlOiBTYXZlRGF0YTtcblxuICAvLyBMaWdodGluZyAoY29uc3RhbnQgbGlnaHQgY291bnQgZm9yIHplcm8gc2hhZGVyIHJlY29tcGlsZXMhKVxuICBwcml2YXRlIGhlbWlMaWdodDogVEhSRUUuSGVtaXNwaGVyZUxpZ2h0O1xuICBwcml2YXRlIGRpckxpZ2h0OiBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0O1xuICBwcml2YXRlIHJpbUxpZ2h0OiBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0O1xuICBwcml2YXRlIHBvb2xlZExpZ2h0QTogVEhSRUUuUG9pbnRMaWdodDtcbiAgcHJpdmF0ZSBwb29sZWRMaWdodEI6IFRIUkVFLlBvaW50TGlnaHQ7XG4gIHByaXZhdGUgc2t5TWF0OiBUSFJFRS5TaGFkZXJNYXRlcmlhbDtcbiAgcHJpdmF0ZSBza3lNZXNoOiBUSFJFRS5NZXNoO1xuICBwcml2YXRlIGZvZzogVEhSRUUuRm9nRXhwMjtcblxuICAvLyBMb2FkZWQgdGVtcGxhdGVzICYgdGV4dHVyZXNcbiAgcHJpdmF0ZSBtb2RlbHM6IFJlY29yZDxzdHJpbmcsIFRIUkVFLkdyb3VwPiA9IHt9O1xuICBwcml2YXRlIHRleHR1cmVzOiBSZWNvcmQ8J21ldGFsJyB8ICdzdG9uZScgfCAnaGF6YXJkJywgVEhSRUUuVGV4dHVyZT4gPSB7fSBhcyBSZWNvcmQ8J21ldGFsJyB8ICdzdG9uZScgfCAnaGF6YXJkJywgVEhSRUUuVGV4dHVyZT47XG4gIHByaXZhdGUgY29udGFjdFNoYWRvd01hdDogVEhSRUUuU2hhZGVyTWF0ZXJpYWw7XG5cbiAgLy8gV29ybGQgJiBMZXZlbCBzdGF0ZVxuICBwcml2YXRlIGxldmVsR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgcHJpdmF0ZSBjdXJyZW50TGV2ZWxEZWYhOiBMZXZlbERlZjtcbiAgcHVibGljIHNjcmVlbjogU2NyZWVuU3RhdGUgPSAndGl0bGUnO1xuICBwdWJsaWMgbW9kZTogR2FtZU1vZGUgPSAnY2FtcGFpZ24nO1xuICBwdWJsaWMgY3VycmVudExldmVsTnVtID0gMTtcbiAgcHVibGljIGVsYXBzZWQgPSAwO1xuICBwdWJsaWMgcnVuQ29pbnMgPSAwO1xuICBwdWJsaWMgbGV2ZWxEZWF0aHMgPSAwO1xuICBwdWJsaWMgYWN0aXZlQ2hlY2twb2ludElkeCA9IDA7XG4gIHB1YmxpYyBhY3RpdmVSZXNwYXduID0geyB4OiAwLCB5OiAwLjQsIHo6IDMgfTtcblxuICBwcml2YXRlIHBsYXRmb3JtczogUnVudGltZVBsYXRmb3JtW10gPSBbXTtcbiAgcHJpdmF0ZSB0cmFwczogUnVudGltZVRyYXBbXSA9IFtdO1xuICBwcml2YXRlIGVuZW1pZXM6IFJ1bnRpbWVFbmVteVtdID0gW107XG4gIHByaXZhdGUgY2hlY2twb2ludHM6IFJ1bnRpbWVDaGVja3BvaW50W10gPSBbXTtcbiAgcHJpdmF0ZSBmYWtlQ2hlY2twb2ludHM6IFJ1bnRpbWVGYWtlQ2hlY2twb2ludFtdID0gW107XG4gIHByaXZhdGUgaWxsdXNvcnlXYWxsczogUnVudGltZUlsbHVzb3J5V2FsbFtdID0gW107XG4gIHByaXZhdGUgY29pbnM6IFJ1bnRpbWVDb2luW10gPSBbXTtcbiAgcHJpdmF0ZSBzdXJwcmlzZXNUcmlnZ2VyZWQgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgcHJpdmF0ZSBib3NzOiBSdW50aW1lQm9zcyB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGdvYWxNZXNoOiBUSFJFRS5Hcm91cCB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGZha2VHb2FsTWVzaDogVEhSRUUuR3JvdXAgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBmYWtlR29hbEJyb2tlbiA9IGZhbHNlO1xuICBwcml2YXRlIGxhdmFNZXNoOiBUSFJFRS5NZXNoIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgbGF2YVkgPSAtNi4wO1xuXG4gIC8vIFBsYXllcnNcbiAgcHVibGljIHAxITogUGxheWVyQWN0b3I7XG4gIHB1YmxpYyBwMjogUGxheWVyQWN0b3IgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBkb2RnZUJpYXNTdW0gPSAwOyAvLyBGb3IgcGF0dGVybi1sZWFybmluZyBlbmVteVxuXG4gIC8vIFBhcnRpY2xlcyBwb29sXG4gIHByaXZhdGUgcGFydGljbGVzOiBQYXJ0aWNsZVtdID0gW107XG4gIHByaXZhdGUgcGFydGljbGVHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4xOCwgMC4xOCwgMC4xOCk7XG5cbiAgLy8gQ2FtZXJhIEZYXG4gIHByaXZhdGUgY2FtU2hha2UgPSAwO1xuICBwcml2YXRlIGNhbVpvb21PZmZzZXQgPSAwO1xuICBwcml2YXRlIGNhbVRhcmdldCA9IG5ldyBUSFJFRS5WZWN0b3IzKDAsIDEuNSwgMCk7XG4gIHByaXZhdGUgdGl0bGVBbmdsZSA9IDA7XG5cbiAgLy8gSW5wdXQgc3RhdGVcbiAgcHJpdmF0ZSBrZXlzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIHByaXZhdGUgcDFJbnB1dDogSW5wdXRTdGF0ZSA9IHtcbiAgICBtb3ZlWDogMCwgbW92ZVo6IDAsIGp1bXA6IGZhbHNlLCBqdW1wSnVzdFByZXNzZWQ6IGZhbHNlLFxuICAgIHJ1bjogZmFsc2UsIHNsaWRlOiBmYWxzZSwgaW50ZXJhY3Q6IGZhbHNlLCBpbnRlcmFjdEp1c3RQcmVzc2VkOiBmYWxzZSxcbiAgfTtcbiAgcHJpdmF0ZSBwMklucHV0OiBJbnB1dFN0YXRlID0ge1xuICAgIG1vdmVYOiAwLCBtb3ZlWjogMCwganVtcDogZmFsc2UsIGp1bXBKdXN0UHJlc3NlZDogZmFsc2UsXG4gICAgcnVuOiBmYWxzZSwgc2xpZGU6IGZhbHNlLCBpbnRlcmFjdDogZmFsc2UsIGludGVyYWN0SnVzdFByZXNzZWQ6IGZhbHNlLFxuICB9O1xuICBwdWJsaWMgdG91Y2hJbnB1dCA9IHtcbiAgICBtb3ZlWDogMCxcbiAgICBtb3ZlWjogMCxcbiAgICBqdW1wOiBmYWxzZSxcbiAgICBydW46IGZhbHNlLFxuICAgIHNsaWRlOiBmYWxzZSxcbiAgICBpbnRlcmFjdDogZmFsc2UsXG4gIH07XG4gIHByaXZhdGUgcHJldlRvdWNoSnVtcCA9IGZhbHNlO1xuICBwcml2YXRlIHByZXZUb3VjaEludGVyYWN0ID0gZmFsc2U7XG5cbiAgLy8gTG9vcFxuICBwcml2YXRlIHJhZklkID0gMDtcbiAgcHJpdmF0ZSBhY2N1bXVsYXRvciA9IDA7XG4gIHByaXZhdGUgZGlzcG9zZWQgPSBmYWxzZTtcblxuICBjb25zdHJ1Y3RvcihjYW52YXM6IEhUTUxDYW52YXNFbGVtZW50LCBzb3VuZDogU291bmRFbmdpbmUsIHNhdmU6IFNhdmVEYXRhLCBjYjogRW5naW5lQ2FsbGJhY2tzKSB7XG4gICAgdGhpcy5jYW52YXMgPSBjYW52YXM7XG4gICAgdGhpcy5zb3VuZCA9IHNvdW5kO1xuICAgIHRoaXMuc2F2ZSA9IHNhdmU7XG4gICAgdGhpcy5jYiA9IGNiO1xuXG4gICAgdGhpcy5yZW5kZXJlciA9IG5ldyBUSFJFRS5XZWJHTFJlbmRlcmVyKHsgY2FudmFzLCBhbnRpYWxpYXM6IHRydWUsIHBvd2VyUHJlZmVyZW5jZTogJ2hpZ2gtcGVyZm9ybWFuY2UnIH0pO1xuICAgIHRoaXMucmVuZGVyZXIuc2V0UGl4ZWxSYXRpbyhNYXRoLm1pbih3aW5kb3cuZGV2aWNlUGl4ZWxSYXRpbyB8fCAxLCAyKSk7XG4gICAgdGhpcy5yZW5kZXJlci5zZXRTaXplKHdpbmRvdy5pbm5lcldpZHRoLCB3aW5kb3cuaW5uZXJIZWlnaHQsIGZhbHNlKTtcbiAgICB0aGlzLnJlbmRlcmVyLm91dHB1dENvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbiAgICB0aGlzLnJlbmRlcmVyLnRvbmVNYXBwaW5nID0gVEhSRUUuQUNFU0ZpbG1pY1RvbmVNYXBwaW5nO1xuICAgIHRoaXMucmVuZGVyZXIudG9uZU1hcHBpbmdFeHBvc3VyZSA9IDEuMjI7XG4gICAgdGhpcy5yZW5kZXJlci5zaGFkb3dNYXAuZW5hYmxlZCA9IHRydWU7XG4gICAgdGhpcy5yZW5kZXJlci5zaGFkb3dNYXAudHlwZSA9IFRIUkVFLlBDRlNoYWRvd01hcDtcblxuICAgIHRoaXMuc2NlbmUgPSBuZXcgVEhSRUUuU2NlbmUoKTtcbiAgICB0aGlzLmZvZyA9IG5ldyBUSFJFRS5Gb2dFeHAyKCcjMTYyODMyJywgMC4wMTUpO1xuICAgIHRoaXMuc2NlbmUuZm9nID0gdGhpcy5mb2c7XG5cbiAgICB0aGlzLmNhbWVyYSA9IG5ldyBUSFJFRS5QZXJzcGVjdGl2ZUNhbWVyYSg1OCwgd2luZG93LmlubmVyV2lkdGggLyBNYXRoLm1heCgxLCB3aW5kb3cuaW5uZXJIZWlnaHQpLCAwLjEsIDIyMCk7XG4gICAgdGhpcy5jYW1lcmEucG9zaXRpb24uc2V0KDAsIDUuNSwgMTEpO1xuXG4gICAgdGhpcy50aW1lciA9IG5ldyBUSFJFRS5UaW1lcigpO1xuXG4gICAgLy8gQXRtb3NwaGVyaWMgR3JhZGllbnQgU2t5IERvbWVcbiAgICB0aGlzLnNreU1hdCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgICBzaWRlOiBUSFJFRS5CYWNrU2lkZSxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgdW5pZm9ybXM6IHtcbiAgICAgICAgdVplbml0aDogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjMGMxNzIyJykgfSxcbiAgICAgICAgdUhvcml6b246IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignIzFkMzY0MicpIH0sXG4gICAgICAgIHVHcm91bmQ6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignIzBhMGYxNCcpIH0sXG4gICAgICB9LFxuICAgICAgdmVydGV4U2hhZGVyOiBgXG4gICAgICAgIHZhcnlpbmcgdmVjMyB2V29ybGREaXI7XG4gICAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgICB2ZWM0IHdwID0gbW9kZWxNYXRyaXggKiB2ZWM0KHBvc2l0aW9uLCAxLjApO1xuICAgICAgICAgIHZXb3JsZERpciA9IG5vcm1hbGl6ZShtYXQzKG1vZGVsTWF0cml4KSAqIHBvc2l0aW9uKTtcbiAgICAgICAgICBnbF9Qb3NpdGlvbiA9IHByb2plY3Rpb25NYXRyaXggKiB2aWV3TWF0cml4ICogd3A7XG4gICAgICAgIH1cbiAgICAgIGAsXG4gICAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgICB1bmlmb3JtIHZlYzMgdVplbml0aDtcbiAgICAgICAgdW5pZm9ybSB2ZWMzIHVIb3Jpem9uO1xuICAgICAgICB1bmlmb3JtIHZlYzMgdUdyb3VuZDtcbiAgICAgICAgdmFyeWluZyB2ZWMzIHZXb3JsZERpcjtcbiAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgIGZsb2F0IGggPSBjbGFtcCh2V29ybGREaXIueSwgLTEuMCwgMS4wKTtcbiAgICAgICAgICB2ZWMzIGNvbCA9IGggPj0gMC4wXG4gICAgICAgICAgICA/IG1peCh1SG9yaXpvbiwgdVplbml0aCwgcG93KG1heChoLCAxZS00KSwgMC41NSkpXG4gICAgICAgICAgICA6IG1peCh1SG9yaXpvbiwgdUdyb3VuZCwgcG93KG1heCgtaCwgMWUtNCksIDAuNDUpKTtcbiAgICAgICAgICBnbF9GcmFnQ29sb3IgPSB2ZWM0KGNvbCwgMS4wKTtcbiAgICAgICAgICAjaW5jbHVkZSA8dG9uZW1hcHBpbmdfZnJhZ21lbnQ+XG4gICAgICAgICAgI2luY2x1ZGUgPGNvbG9yc3BhY2VfZnJhZ21lbnQ+XG4gICAgICAgIH1cbiAgICAgIGAsXG4gICAgfSk7XG4gICAgdGhpcy5za3lNZXNoID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlNwaGVyZUdlb21ldHJ5KDE0MCwgMjAsIDE0KSwgdGhpcy5za3lNYXQpO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMuc2t5TWVzaCk7XG5cbiAgICAvLyBHcm91bmRlZCBDb250YWN0LVNoYWRvdyBEZWNhbCBTaGFkZXJNYXRlcmlhbFxuICAgIHRoaXMuY29udGFjdFNoYWRvd01hdCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgcG9seWdvbk9mZnNldDogdHJ1ZSxcbiAgICAgIHBvbHlnb25PZmZzZXRGYWN0b3I6IC0xLFxuICAgICAgdW5pZm9ybXM6IHsgdU9wYWNpdHk6IHsgdmFsdWU6IDAuNTIgfSB9LFxuICAgICAgdmVydGV4U2hhZGVyOiBgXG4gICAgICAgIHZhcnlpbmcgdmVjMiB2VXY7XG4gICAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgICB2VXYgPSB1djtcbiAgICAgICAgICBnbF9Qb3NpdGlvbiA9IHByb2plY3Rpb25NYXRyaXggKiBtb2RlbFZpZXdNYXRyaXggKiB2ZWM0KHBvc2l0aW9uLCAxLjApO1xuICAgICAgICB9XG4gICAgICBgLFxuICAgICAgZnJhZ21lbnRTaGFkZXI6IGBcbiAgICAgICAgdW5pZm9ybSBmbG9hdCB1T3BhY2l0eTtcbiAgICAgICAgdmFyeWluZyB2ZWMyIHZVdjtcbiAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgIGZsb2F0IGQgPSBsZW5ndGgodlV2IC0gMC41KSAqIDIuMDtcbiAgICAgICAgICBmbG9hdCBhbHBoYSA9ICgxLjAgLSBzbW9vdGhzdGVwKDAuMTUsIDEuMCwgZCkpICogdU9wYWNpdHk7XG4gICAgICAgICAgZ2xfRnJhZ0NvbG9yID0gdmVjNCgwLjAyLCAwLjAyLCAwLjA1LCBhbHBoYSk7XG4gICAgICAgIH1cbiAgICAgIGAsXG4gICAgfSk7XG5cbiAgICAvLyBCYWxhbmNlZCAzLXBvaW50IGxpZ2h0aW5nIHJpZyArIDIgcG9vbGVkIHBvaW50IGxpZ2h0c1xuICAgIHRoaXMuaGVtaUxpZ2h0ID0gbmV3IFRIUkVFLkhlbWlzcGhlcmVMaWdodCgweDhhZDhmMCwgMHgyODM0M2MsIDEuOCk7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5oZW1pTGlnaHQpO1xuXG4gICAgdGhpcy5kaXJMaWdodCA9IG5ldyBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0KDB4ZGZmNmZmLCAyLjkpO1xuICAgIHRoaXMuZGlyTGlnaHQucG9zaXRpb24uc2V0KDE0LCAyNCwgMTYpO1xuICAgIHRoaXMuZGlyTGlnaHQuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgY29uc3QgaXNNb2JpbGUgPSB3aW5kb3cubWF0Y2hNZWRpYSgnKHBvaW50ZXI6IGNvYXJzZSknKS5tYXRjaGVzO1xuICAgIGNvbnN0IHNoYWRvd1JlcyA9IGlzTW9iaWxlID8gMTAyNCA6IDE1MzY7XG4gICAgdGhpcy5kaXJMaWdodC5zaGFkb3cubWFwU2l6ZS5zZXQoc2hhZG93UmVzLCBzaGFkb3dSZXMpO1xuICAgIHRoaXMuZGlyTGlnaHQuc2hhZG93LmNhbWVyYS5uZWFyID0gMjtcbiAgICB0aGlzLmRpckxpZ2h0LnNoYWRvdy5jYW1lcmEuZmFyID0gNzA7XG4gICAgdGhpcy5kaXJMaWdodC5zaGFkb3cuY2FtZXJhLmxlZnQgPSAtMjI7XG4gICAgdGhpcy5kaXJMaWdodC5zaGFkb3cuY2FtZXJhLnJpZ2h0ID0gMjI7XG4gICAgdGhpcy5kaXJMaWdodC5zaGFkb3cuY2FtZXJhLnRvcCA9IDIyO1xuICAgIHRoaXMuZGlyTGlnaHQuc2hhZG93LmNhbWVyYS5ib3R0b20gPSAtMjI7XG4gICAgdGhpcy5kaXJMaWdodC5zaGFkb3cuYmlhcyA9IC0wLjAwMDg7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5kaXJMaWdodCk7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5kaXJMaWdodC50YXJnZXQpO1xuXG4gICAgdGhpcy5yaW1MaWdodCA9IG5ldyBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0KDB4ZmY2YjUyLCAwLjk1KTtcbiAgICB0aGlzLnJpbUxpZ2h0LnBvc2l0aW9uLnNldCgtMTQsIDEwLCAtMTgpO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMucmltTGlnaHQpO1xuXG4gICAgdGhpcy5wb29sZWRMaWdodEEgPSBuZXcgVEhSRUUuUG9pbnRMaWdodCgweGZmNDUzYSwgMCwgMTgsIDEuNik7XG4gICAgdGhpcy5wb29sZWRMaWdodEIgPSBuZXcgVEhSRUUuUG9pbnRMaWdodCgweDM4YmRmOCwgMCwgMTgsIDEuNik7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5wb29sZWRMaWdodEEpO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMucG9vbGVkTGlnaHRCKTtcblxuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMubGV2ZWxHcm91cCk7XG5cbiAgICB0aGlzLmJpbmRFdmVudHMoKTtcbiAgfVxuXG4gIGFzeW5jIGluaXQob25Qcm9ncmVzcz86IChwY3Q6IG51bWJlciwgbGFiZWw6IHN0cmluZykgPT4gdm9pZCk6IFByb21pc2U8dm9pZD4ge1xuICAgIG9uUHJvZ3Jlc3M/LigyMCwgJ0xvYWRpbmcgUEJSIHN1cmZhY2UgdGV4dHVyZXMuLi4nKTtcbiAgICBjb25zdCB0ZXhMb2FkZXIgPSBuZXcgVEhSRUUuVGV4dHVyZUxvYWRlcigpO1xuICAgIGNvbnN0IGxvYWRUZXggPSAodXJsOiBzdHJpbmcpID0+XG4gICAgICBuZXcgUHJvbWlzZTxUSFJFRS5UZXh0dXJlPigocmVzb2x2ZSkgPT4ge1xuICAgICAgICB0ZXhMb2FkZXIubG9hZChcbiAgICAgICAgICB1cmwsXG4gICAgICAgICAgKHQpID0+IHtcbiAgICAgICAgICAgIHQuY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICAgICAgICAgICAgdC53cmFwUyA9IFRIUkVFLlJlcGVhdFdyYXBwaW5nO1xuICAgICAgICAgICAgdC53cmFwVCA9IFRIUkVFLlJlcGVhdFdyYXBwaW5nO1xuICAgICAgICAgICAgdC5hbmlzb3Ryb3B5ID0gTWF0aC5taW4oNCwgdGhpcy5yZW5kZXJlci5jYXBhYmlsaXRpZXMuZ2V0TWF4QW5pc290cm9weSgpKTtcbiAgICAgICAgICAgIHJlc29sdmUodCk7XG4gICAgICAgICAgfSxcbiAgICAgICAgICB1bmRlZmluZWQsXG4gICAgICAgICAgKCkgPT4gcmVzb2x2ZShuZXcgVEhSRUUuVGV4dHVyZSgpKVxuICAgICAgICApO1xuICAgICAgfSk7XG5cbiAgICBjb25zdCBbdE1ldGFsLCB0U3RvbmUsIHRIYXphcmRdID0gYXdhaXQgUHJvbWlzZS5hbGwoW1xuICAgICAgbG9hZFRleCgnYXNzZXRzL3RleHR1cmVzL2dyaXR0eV9tZXRhbF9mbG9vci5wbmcnKSxcbiAgICAgIGxvYWRUZXgoJ2Fzc2V0cy90ZXh0dXJlcy9ncml0dHlfc3RvbmVfd2FsbC5wbmcnKSxcbiAgICAgIGxvYWRUZXgoJ2Fzc2V0cy90ZXh0dXJlcy9oYXphcmRfc3RyaXBlLnBuZycpLFxuICAgIF0pO1xuICAgIHRoaXMudGV4dHVyZXMgPSB7IG1ldGFsOiB0TWV0YWwsIHN0b25lOiB0U3RvbmUsIGhhemFyZDogdEhhemFyZCB9O1xuXG4gICAgb25Qcm9ncmVzcz8uKDU1LCAnTG9hZGluZyAzRCBzdXJ2aXZvciAmIG1vbnN0ZXIgcmlncy4uLicpO1xuICAgIGNvbnN0IGdsdGZMb2FkZXIgPSBuZXcgR0xURkxvYWRlcigpO1xuICAgIGNvbnN0IGxvYWRHbGIgPSAodXJsOiBzdHJpbmcpID0+XG4gICAgICBuZXcgUHJvbWlzZTxUSFJFRS5Hcm91cD4oKHJlc29sdmUpID0+IHtcbiAgICAgICAgZ2x0ZkxvYWRlci5sb2FkKFxuICAgICAgICAgIHVybCxcbiAgICAgICAgICAoZykgPT4ge1xuICAgICAgICAgICAgZy5zY2VuZS50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgICAgICAgICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgICAgICAgb2JqLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgICAgICAgIG9iai5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICByZXNvbHZlKGcuc2NlbmUpO1xuICAgICAgICAgIH0sXG4gICAgICAgICAgdW5kZWZpbmVkLFxuICAgICAgICAgICgpID0+IHJlc29sdmUobmV3IFRIUkVFLkdyb3VwKCkpXG4gICAgICAgICk7XG4gICAgICB9KTtcblxuICAgIGNvbnN0IFthZHYsIG1vbiwgYm9zcywgY2hlc3QsIGNwXSA9IGF3YWl0IFByb21pc2UuYWxsKFtcbiAgICAgIGxvYWRHbGIoJ2Fzc2V0cy9tb2RlbHMvYWR2ZW50dXJlci5nbGInKSxcbiAgICAgIGxvYWRHbGIoJ2Fzc2V0cy9tb2RlbHMvbW9uc3Rlci5nbGInKSxcbiAgICAgIGxvYWRHbGIoJ2Fzc2V0cy9tb2RlbHMvYm9zcy5nbGInKSxcbiAgICAgIGxvYWRHbGIoJ2Fzc2V0cy9tb2RlbHMvY2hlc3QuZ2xiJyksXG4gICAgICBsb2FkR2xiKCdhc3NldHMvbW9kZWxzL2NoZWNrcG9pbnQuZ2xiJyksXG4gICAgXSk7XG4gICAgdGhpcy5tb2RlbHMgPSB7IGFkdmVudHVyZXI6IGFkdiwgbW9uc3RlcjogbW9uLCBib3NzLCBjaGVzdCwgY2hlY2twb2ludDogY3AgfTtcblxuICAgIC8vIEJ1aWxkIGluaXRpYWwgdGl0bGUgYmFja2Ryb3AgbGV2ZWwgKExldmVsIDEpXG4gICAgb25Qcm9ncmVzcz8uKDgwLCAnQ29uc3RydWN0aW5nIFdvcmxkIDEgJiBjb21waWxpbmcgc2hhZGVycy4uLicpO1xuICAgIHRoaXMuYnVpbGRMZXZlbCh0aGlzLnNhdmUuY3VycmVudExldmVsIHx8IDEsICdjYW1wYWlnbicsIHRydWUpO1xuXG4gICAgYXdhaXQgd2FybXVwU2hhZGVycyh7XG4gICAgICByZW5kZXJlcjogdGhpcy5yZW5kZXJlcixcbiAgICAgIHNjZW5lOiB0aGlzLnNjZW5lLFxuICAgICAgY2FtZXJhOiB0aGlzLmNhbWVyYSxcbiAgICAgIHRleHR1cmVzOiBbdE1ldGFsLCB0U3RvbmUsIHRIYXphcmRdLFxuICAgIH0pO1xuXG4gICAgb25Qcm9ncmVzcz8uKDEwMCwgJ1JlYWR5LicpO1xuICAgIHRoaXMucmVnaXN0ZXJXaW5kb3dIYW5kbGUoKTtcbiAgICB0aGlzLnN0YXJ0TG9vcCgpO1xuICB9XG5cbiAgcHJpdmF0ZSByZWdpc3RlcldpbmRvd0hhbmRsZSgpOiB2b2lkIHtcbiAgICB3aW5kb3cuZ2FtZSA9IHtcbiAgICAgIHN0YXRlOiB7XG4gICAgICAgIHNjcmVlbjogdGhpcy5zY3JlZW4sXG4gICAgICAgIG1vZGU6IHRoaXMubW9kZSxcbiAgICAgICAgbGV2ZWw6IHRoaXMuY3VycmVudExldmVsTnVtLFxuICAgICAgICB3b3JsZDogdGhpcy5jdXJyZW50TGV2ZWxEZWY/LndvcmxkSWQgPz8gMSxcbiAgICAgICAgc2NvcmU6IHRoaXMuc2F2ZS5jb2lucyxcbiAgICAgICAgY29pbnM6IHRoaXMuc2F2ZS5jb2lucyxcbiAgICAgICAgbGl2ZXM6IHRoaXMucDE/LmxpdmVzID8/IDMsXG4gICAgICAgIGNoZWNrcG9pbnRJbmRleDogdGhpcy5hY3RpdmVDaGVja3BvaW50SWR4LFxuICAgICAgICBlbGFwc2VkOiB0aGlzLmVsYXBzZWQsXG4gICAgICAgIGRlYXRoczogdGhpcy5sZXZlbERlYXRocyxcbiAgICAgICAgcGxheWVyOiB7XG4gICAgICAgICAgeDogdGhpcy5wMT8ueCA/PyAwLFxuICAgICAgICAgIHk6IHRoaXMucDE/LnkgPz8gMCxcbiAgICAgICAgICB6OiB0aGlzLnAxPy56ID8/IDAsXG4gICAgICAgICAgZ3JvdW5kZWQ6IHRoaXMucDE/Lmdyb3VuZGVkID8/IHRydWUsXG4gICAgICAgICAgc2xpZGluZzogdGhpcy5wMT8uc2xpZGluZyA/PyBmYWxzZSxcbiAgICAgICAgfSxcbiAgICAgICAgYm9zc0hwOiB0aGlzLmJvc3M/LmhwLFxuICAgICAgICBmYWtlQ2hlY2twb2ludHNDb3VudDogdGhpcy5mYWtlQ2hlY2twb2ludHMubGVuZ3RoLFxuICAgICAgICBmYWtlQ2hlY2twb2ludHNUcmlnZ2VyZWQ6IHRoaXMuZmFrZUNoZWNrcG9pbnRzLmZpbHRlcigoZikgPT4gZi50cmlnZ2VyZWQpLmxlbmd0aCxcbiAgICAgICAgaWxsdXNvcnlXYWxsc0NvdW50OiB0aGlzLmlsbHVzb3J5V2FsbHMubGVuZ3RoLFxuICAgICAgICBpbGx1c29yeVdhbGxzUmV2ZWFsZWQ6IHRoaXMuaWxsdXNvcnlXYWxscy5maWx0ZXIoKHcpID0+IHcucmV2ZWFsZWQpLmxlbmd0aCxcbiAgICAgIH0sXG4gICAgICBzaW06IChzZWNvbmRzOiBudW1iZXIpID0+IHtcbiAgICAgICAgY29uc3Qgc3RlcHMgPSBNYXRoLm1heCgxLCBNYXRoLnJvdW5kKHNlY29uZHMgLyBGSVhFRF9EVCkpO1xuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHN0ZXBzOyBpKyspIHtcbiAgICAgICAgICB0aGlzLnN0ZXBTaW11bGF0aW9uKEZJWEVEX0RUKTtcbiAgICAgICAgfVxuICAgICAgICB0aGlzLnN5bmNXaW5kb3dTdGF0ZSgpO1xuICAgICAgfSxcbiAgICAgIHBhdXNlOiAoKSA9PiB7XG4gICAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICAgICAgdGhpcy5zY3JlZW4gPSAncGF1c2VkJztcbiAgICAgICAgICB0aGlzLnN5bmNXaW5kb3dTdGF0ZSgpO1xuICAgICAgICB9XG4gICAgICB9LFxuICAgICAgcmVzdW1lOiAoKSA9PiB7XG4gICAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BhdXNlZCcpIHtcbiAgICAgICAgICB0aGlzLnNjcmVlbiA9ICdwbGF5aW5nJztcbiAgICAgICAgICB0aGlzLnN5bmNXaW5kb3dTdGF0ZSgpO1xuICAgICAgICB9XG4gICAgICB9LFxuICAgICAgc3RhcnRMZXZlbDogKGxldmVsTnVtOiBudW1iZXIsIG1vZGU6IEdhbWVNb2RlID0gJ2NhbXBhaWduJykgPT4ge1xuICAgICAgICB0aGlzLnN0YXJ0TGV2ZWwobGV2ZWxOdW0sIG1vZGUpO1xuICAgICAgfSxcbiAgICAgIHRlbGVwb3J0VG9DaGVja3BvaW50OiAoKSA9PiB7XG4gICAgICAgIGNvbnN0IG5leHRDcCA9IHRoaXMuY2hlY2twb2ludHMuZmluZCgoYykgPT4gIWMuYWN0aXZhdGVkKSA/PyB0aGlzLmNoZWNrcG9pbnRzWzBdO1xuICAgICAgICBpZiAobmV4dENwICYmIHRoaXMucDEpIHtcbiAgICAgICAgICB0aGlzLnAxLnggPSBuZXh0Q3AueDtcbiAgICAgICAgICB0aGlzLnAxLnkgPSBuZXh0Q3AueSArIDAuNTtcbiAgICAgICAgICB0aGlzLnAxLnogPSBuZXh0Q3AuejtcbiAgICAgICAgICB0aGlzLnN5bmNXaW5kb3dTdGF0ZSgpO1xuICAgICAgICB9XG4gICAgICB9LFxuICAgICAgdGVsZXBvcnRUb0Zha2VDaGVja3BvaW50OiAoKSA9PiB7XG4gICAgICAgIGNvbnN0IG5leHRGY3AgPSB0aGlzLmZha2VDaGVja3BvaW50cy5maW5kKChmKSA9PiAhZi50cmlnZ2VyZWQpID8/IHRoaXMuZmFrZUNoZWNrcG9pbnRzWzBdO1xuICAgICAgICBpZiAobmV4dEZjcCAmJiB0aGlzLnAxKSB7XG4gICAgICAgICAgdGhpcy5wMS54ID0gbmV4dEZjcC54O1xuICAgICAgICAgIHRoaXMucDEueSA9IG5leHRGY3AueSArIDAuMztcbiAgICAgICAgICB0aGlzLnAxLnogPSBuZXh0RmNwLnogKyAzLjI7XG4gICAgICAgICAgdGhpcy5wMS52eCA9IDA7XG4gICAgICAgICAgdGhpcy5wMS52eSA9IDA7XG4gICAgICAgICAgdGhpcy5wMS52eiA9IDA7XG4gICAgICAgICAgdGhpcy5wMS5ncm91cC5wb3NpdGlvbi5zZXQodGhpcy5wMS54LCB0aGlzLnAxLnksIHRoaXMucDEueik7XG4gICAgICAgICAgdGhpcy51cGRhdGVDYW1lcmEoMC4wMTYsIHRydWUpO1xuICAgICAgICAgIHRoaXMuc3luY1dpbmRvd1N0YXRlKCk7XG4gICAgICAgIH1cbiAgICAgIH0sXG4gICAgICB0ZWxlcG9ydFRvSWxsdXNvcnlXYWxsOiAoKSA9PiB7XG4gICAgICAgIGNvbnN0IG5leHRXYWxsID0gdGhpcy5pbGx1c29yeVdhbGxzLmZpbmQoKHcpID0+ICF3LnJldmVhbGVkKSA/PyB0aGlzLmlsbHVzb3J5V2FsbHNbMF07XG4gICAgICAgIGlmIChuZXh0V2FsbCAmJiB0aGlzLnAxKSB7XG4gICAgICAgICAgdGhpcy5wMS54ID0gbmV4dFdhbGwuYmVoYXZpb3IgPT09ICdwYXNzX3Rocm91Z2gnID8gMCA6IG5leHRXYWxsLng7XG4gICAgICAgICAgdGhpcy5wMS55ID0gMC4zO1xuICAgICAgICAgIHRoaXMucDEueiA9IG5leHRXYWxsLnogKyA1LjI7XG4gICAgICAgICAgdGhpcy5wMS52eCA9IDA7XG4gICAgICAgICAgdGhpcy5wMS52eSA9IDA7XG4gICAgICAgICAgdGhpcy5wMS52eiA9IDA7XG4gICAgICAgICAgdGhpcy5wMS5ncm91cC5wb3NpdGlvbi5zZXQodGhpcy5wMS54LCB0aGlzLnAxLnksIHRoaXMucDEueik7XG4gICAgICAgICAgdGhpcy51cGRhdGVDYW1lcmEoMC4wMTYsIHRydWUpO1xuICAgICAgICAgIHRoaXMuc3luY1dpbmRvd1N0YXRlKCk7XG4gICAgICAgIH1cbiAgICAgIH0sXG4gICAgICB0ZWxlcG9ydFRvR29hbDogKCkgPT4ge1xuICAgICAgICBpZiAodGhpcy5jdXJyZW50TGV2ZWxEZWYgJiYgdGhpcy5wMSkge1xuICAgICAgICAgIGlmICh0aGlzLmJvc3MpIHtcbiAgICAgICAgICAgIHRoaXMuYm9zcy5ocCA9IDA7XG4gICAgICAgICAgICB0aGlzLmJvc3MuZ3JvdXAudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIH1cbiAgICAgICAgICB0aGlzLnAxLnggPSB0aGlzLmN1cnJlbnRMZXZlbERlZi5nb2FsLng7XG4gICAgICAgICAgdGhpcy5wMS55ID0gdGhpcy5jdXJyZW50TGV2ZWxEZWYuZ29hbC55ICsgMC41O1xuICAgICAgICAgIHRoaXMucDEueiA9IHRoaXMuY3VycmVudExldmVsRGVmLmdvYWwuejtcbiAgICAgICAgICB0aGlzLnN5bmNXaW5kb3dTdGF0ZSgpO1xuICAgICAgICB9XG4gICAgICB9LFxuICAgICAgdHJpZ2dlckRlYXRoOiAoKSA9PiB7XG4gICAgICAgIGlmICh0aGlzLnAxICYmIHRoaXMucDEuYWxpdmUpIHRoaXMua2lsbFBsYXllcih0aGlzLnAxLCAnVEVTVCBUUkFQJyk7XG4gICAgICB9LFxuICAgIH07XG4gIH1cblxuICBwcml2YXRlIHN5bmNXaW5kb3dTdGF0ZSgpOiB2b2lkIHtcbiAgICBpZiAoIXdpbmRvdy5nYW1lKSByZXR1cm47XG4gICAgd2luZG93LmdhbWUuc3RhdGUuc2NyZWVuID0gdGhpcy5zY3JlZW47XG4gICAgd2luZG93LmdhbWUuc3RhdGUubW9kZSA9IHRoaXMubW9kZTtcbiAgICB3aW5kb3cuZ2FtZS5zdGF0ZS5sZXZlbCA9IHRoaXMuY3VycmVudExldmVsTnVtO1xuICAgIHdpbmRvdy5nYW1lLnN0YXRlLndvcmxkID0gdGhpcy5jdXJyZW50TGV2ZWxEZWY/LndvcmxkSWQgPz8gMTtcbiAgICB3aW5kb3cuZ2FtZS5zdGF0ZS5zY29yZSA9IHRoaXMuc2F2ZS5jb2lucztcbiAgICB3aW5kb3cuZ2FtZS5zdGF0ZS5jb2lucyA9IHRoaXMuc2F2ZS5jb2lucztcbiAgICB3aW5kb3cuZ2FtZS5zdGF0ZS5saXZlcyA9IHRoaXMucDE/LmxpdmVzID8/IDM7XG4gICAgd2luZG93LmdhbWUuc3RhdGUuY2hlY2twb2ludEluZGV4ID0gdGhpcy5hY3RpdmVDaGVja3BvaW50SWR4O1xuICAgIHdpbmRvdy5nYW1lLnN0YXRlLmVsYXBzZWQgPSBNYXRoLnJvdW5kKHRoaXMuZWxhcHNlZCAqIDEwMCkgLyAxMDA7XG4gICAgd2luZG93LmdhbWUuc3RhdGUuZGVhdGhzID0gdGhpcy5sZXZlbERlYXRocztcbiAgICB3aW5kb3cuZ2FtZS5zdGF0ZS5wbGF5ZXIgPSB7XG4gICAgICB4OiBNYXRoLnJvdW5kKCh0aGlzLnAxPy54ID8/IDApICogMTAwKSAvIDEwMCxcbiAgICAgIHk6IE1hdGgucm91bmQoKHRoaXMucDE/LnkgPz8gMCkgKiAxMDApIC8gMTAwLFxuICAgICAgejogTWF0aC5yb3VuZCgodGhpcy5wMT8ueiA/PyAwKSAqIDEwMCkgLyAxMDAsXG4gICAgICBncm91bmRlZDogdGhpcy5wMT8uZ3JvdW5kZWQgPz8gdHJ1ZSxcbiAgICAgIHNsaWRpbmc6IHRoaXMucDE/LnNsaWRpbmcgPz8gZmFsc2UsXG4gICAgfTtcbiAgICB3aW5kb3cuZ2FtZS5zdGF0ZS5ib3NzSHAgPSB0aGlzLmJvc3M/LmhwO1xuICAgIHdpbmRvdy5nYW1lLnN0YXRlLmZha2VDaGVja3BvaW50c0NvdW50ID0gdGhpcy5mYWtlQ2hlY2twb2ludHMubGVuZ3RoO1xuICAgIHdpbmRvdy5nYW1lLnN0YXRlLmZha2VDaGVja3BvaW50c1RyaWdnZXJlZCA9IHRoaXMuZmFrZUNoZWNrcG9pbnRzLmZpbHRlcigoZikgPT4gZi50cmlnZ2VyZWQpLmxlbmd0aDtcbiAgICB3aW5kb3cuZ2FtZS5zdGF0ZS5pbGx1c29yeVdhbGxzQ291bnQgPSB0aGlzLmlsbHVzb3J5V2FsbHMubGVuZ3RoO1xuICAgIHdpbmRvdy5nYW1lLnN0YXRlLmlsbHVzb3J5V2FsbHNSZXZlYWxlZCA9IHRoaXMuaWxsdXNvcnlXYWxscy5maWx0ZXIoKHcpID0+IHcucmV2ZWFsZWQpLmxlbmd0aDtcbiAgICBpZiAodGhpcy5wMikge1xuICAgICAgd2luZG93LmdhbWUuc3RhdGUucDIgPSB7XG4gICAgICAgIHg6IE1hdGgucm91bmQodGhpcy5wMi54ICogMTAwKSAvIDEwMCxcbiAgICAgICAgeTogTWF0aC5yb3VuZCh0aGlzLnAyLnkgKiAxMDApIC8gMTAwLFxuICAgICAgICB6OiBNYXRoLnJvdW5kKHRoaXMucDIueiAqIDEwMCkgLyAxMDAsXG4gICAgICAgIGxpdmVzOiB0aGlzLnAyLmxpdmVzLFxuICAgICAgICBmaW5pc2hlZDogdGhpcy5wMi5maW5pc2hlZCxcbiAgICAgIH07XG4gICAgfSBlbHNlIHtcbiAgICAgIGRlbGV0ZSB3aW5kb3cuZ2FtZS5zdGF0ZS5wMjtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgcmVzZXRUb3VjaElucHV0KCk6IHZvaWQge1xuICAgIHRoaXMudG91Y2hJbnB1dC5tb3ZlWCA9IDA7XG4gICAgdGhpcy50b3VjaElucHV0Lm1vdmVaID0gMDtcbiAgICB0aGlzLnRvdWNoSW5wdXQuanVtcCA9IGZhbHNlO1xuICAgIHRoaXMudG91Y2hJbnB1dC5ydW4gPSBmYWxzZTtcbiAgICB0aGlzLnRvdWNoSW5wdXQuc2xpZGUgPSBmYWxzZTtcbiAgICB0aGlzLnRvdWNoSW5wdXQuaW50ZXJhY3QgPSBmYWxzZTtcbiAgICB0aGlzLnByZXZUb3VjaEp1bXAgPSBmYWxzZTtcbiAgICB0aGlzLnByZXZUb3VjaEludGVyYWN0ID0gZmFsc2U7XG4gIH1cblxuICBwdWJsaWMgcmVzZXRJbnB1dHMoKTogdm9pZCB7XG4gICAgdGhpcy5rZXlzLmNsZWFyKCk7XG4gICAgdGhpcy5yZXNldFRvdWNoSW5wdXQoKTtcbiAgICB0aGlzLnAxSW5wdXQuanVtcEp1c3RQcmVzc2VkID0gZmFsc2U7XG4gICAgdGhpcy5wMUlucHV0LmludGVyYWN0SnVzdFByZXNzZWQgPSBmYWxzZTtcbiAgICB0aGlzLnAySW5wdXQuanVtcEp1c3RQcmVzc2VkID0gZmFsc2U7XG4gICAgdGhpcy5wMklucHV0LmludGVyYWN0SnVzdFByZXNzZWQgPSBmYWxzZTtcbiAgfVxuXG4gIHB1YmxpYyBzdGFydExldmVsKGxldmVsTnVtOiBudW1iZXIsIG1vZGU6IEdhbWVNb2RlID0gJ2NhbXBhaWduJyk6IHZvaWQge1xuICAgIHRoaXMubW9kZSA9IG1vZGU7XG4gICAgdGhpcy5jdXJyZW50TGV2ZWxOdW0gPSBNYXRoLm1heCgxLCBNYXRoLm1pbigxMDAsIE1hdGguZmxvb3IobGV2ZWxOdW0pKSk7XG4gICAgdGhpcy5yZXNldFRvdWNoSW5wdXQoKTtcbiAgICB0aGlzLnAxSW5wdXQuanVtcEp1c3RQcmVzc2VkID0gZmFsc2U7XG4gICAgdGhpcy5wMUlucHV0LmludGVyYWN0SnVzdFByZXNzZWQgPSBmYWxzZTtcbiAgICB0aGlzLnAySW5wdXQuanVtcEp1c3RQcmVzc2VkID0gZmFsc2U7XG4gICAgdGhpcy5wMklucHV0LmludGVyYWN0SnVzdFByZXNzZWQgPSBmYWxzZTtcbiAgICB0aGlzLmJ1aWxkTGV2ZWwodGhpcy5jdXJyZW50TGV2ZWxOdW0sIG1vZGUsIGZhbHNlKTtcbiAgICB0aGlzLnNjcmVlbiA9ICdwbGF5aW5nJztcbiAgICBjb25zdCBhY3RpdmVFbCA9IGRvY3VtZW50LmFjdGl2ZUVsZW1lbnQgYXMgSFRNTEVsZW1lbnQgfCBudWxsO1xuICAgIGlmIChhY3RpdmVFbCAmJiBhY3RpdmVFbCAhPT0gdGhpcy5jYW52YXMgJiYgdHlwZW9mIGFjdGl2ZUVsLmJsdXIgPT09ICdmdW5jdGlvbicpIHtcbiAgICAgIGFjdGl2ZUVsLmJsdXIoKTtcbiAgICB9XG4gICAgdHJ5IHtcbiAgICAgIHdpbmRvdy5mb2N1cygpO1xuICAgICAgdGhpcy5jYW52YXMuZm9jdXMoeyBwcmV2ZW50U2Nyb2xsOiB0cnVlIH0pO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gSWdub3JlIGZvY3VzIGVycm9ycyBpbiByZXN0cmljdGVkIGZyYW1lc1xuICAgIH1cbiAgICB0aGlzLnNvdW5kLnBsYXlNdXNpYyh0aGlzLmN1cnJlbnRMZXZlbERlZi5pc0Jvc3MgPyAnYm9zcycgOiAnZGFyaycpO1xuICAgIHRoaXMuc3luY1dpbmRvd1N0YXRlKCk7XG4gICAgdGhpcy5jYi5vbkh1ZFVwZGF0ZSgpO1xuICAgIHRoaXMuY2Iub25BbGVydChcbiAgICAgIHRoaXMuY3VycmVudExldmVsRGVmLmlzQm9zc1xuICAgICAgICA/IGBCT1NTIEVOQ09VTlRFUjogJHt0aGlzLmN1cnJlbnRMZXZlbERlZi5ib3NzPy5uYW1lfSEgQUNUSVZBVEUgMyBDT1JFUyFgXG4gICAgICAgIDogYCR7dGhpcy5jdXJyZW50TGV2ZWxEZWYudGl0bGV9IFx1MjAxNCAzIExJVkVTYCxcbiAgICAgIHRoaXMuY3VycmVudExldmVsRGVmLmlzQm9zcyA/ICcjZmY0NTNhJyA6IHVuZGVmaW5lZFxuICAgICk7XG4gIH1cblxuICBwdWJsaWMgcmV0dXJuVG9UaXRsZSgpOiB2b2lkIHtcbiAgICB0aGlzLnJlc2V0SW5wdXRzKCk7XG4gICAgdGhpcy5zY3JlZW4gPSAndGl0bGUnO1xuICAgIHRoaXMuc291bmQucGxheU11c2ljKCdkYXJrJyk7XG4gICAgdGhpcy5zeW5jV2luZG93U3RhdGUoKTtcbiAgICB0aGlzLmNiLm9uSHVkVXBkYXRlKCk7XG4gIH1cblxuICBwdWJsaWMgYXBwbHlTa2luKHNraW5JZDogc3RyaW5nKTogdm9pZCB7XG4gICAgY29uc3Qgc2tpbiA9IFNLSU5TLmZpbmQoKHMpID0+IHMuaWQgPT09IHNraW5JZCkgPz8gU0tJTlNbMF07XG4gICAgaWYgKHRoaXMucDEpIHRoaXMudGludEFkdmVudHVyZXIodGhpcy5wMS5ncm91cCwgc2tpbik7XG4gIH1cblxuICBwcml2YXRlIHRpbnRBZHZlbnR1cmVyKGdyb3VwOiBUSFJFRS5Hcm91cCwgc2tpbjogU2tpbkRlZik6IHZvaWQge1xuICAgIGdyb3VwLnRyYXZlcnNlKChvYmopID0+IHtcbiAgICAgIGlmICghKG9iaiBpbnN0YW5jZW9mIFRIUkVFLk1lc2gpKSByZXR1cm47XG4gICAgICBjb25zdCBtYXQgPSBvYmoubWF0ZXJpYWwgYXMgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw7XG4gICAgICBpZiAoIW1hdCB8fCAhbWF0Lm5hbWUpIHJldHVybjtcbiAgICAgIGNvbnN0IGNsb25lZCA9IG1hdC5jbG9uZSgpO1xuICAgICAgaWYgKGNsb25lZC5uYW1lID09PSAnU3VpdE1hdCcpIGNsb25lZC5jb2xvci5zZXRIZXgoc2tpbi5zdWl0Q29sb3IpO1xuICAgICAgZWxzZSBpZiAoY2xvbmVkLm5hbWUgPT09ICdBcm1vck1hdCcpIGNsb25lZC5jb2xvci5zZXRIZXgoc2tpbi5hcm1vckNvbG9yKTtcbiAgICAgIGVsc2UgaWYgKGNsb25lZC5uYW1lID09PSAnQWNjZW50TWF0JykgY2xvbmVkLmNvbG9yLnNldEhleChza2luLmFjY2VudENvbG9yKTtcbiAgICAgIGVsc2UgaWYgKGNsb25lZC5uYW1lID09PSAnVmlzb3JNYXQnKSB7XG4gICAgICAgIGNsb25lZC5jb2xvci5zZXRIZXgoc2tpbi52aXNvckNvbG9yKTtcbiAgICAgICAgY2xvbmVkLmVtaXNzaXZlLnNldEhleChza2luLnZpc29yQ29sb3IpO1xuICAgICAgfVxuICAgICAgb2JqLm1hdGVyaWFsID0gY2xvbmVkO1xuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSBjbGVhckxldmVsKCk6IHZvaWQge1xuICAgIHdoaWxlICh0aGlzLmxldmVsR3JvdXAuY2hpbGRyZW4ubGVuZ3RoID4gMCkge1xuICAgICAgY29uc3QgY2hpbGQgPSB0aGlzLmxldmVsR3JvdXAuY2hpbGRyZW5bMF07XG4gICAgICB0aGlzLmxldmVsR3JvdXAucmVtb3ZlKGNoaWxkKTtcbiAgICB9XG4gICAgdGhpcy5wbGF0Zm9ybXMgPSBbXTtcbiAgICB0aGlzLnRyYXBzID0gW107XG4gICAgdGhpcy5lbmVtaWVzID0gW107XG4gICAgdGhpcy5jaGVja3BvaW50cyA9IFtdO1xuICAgIHRoaXMuZmFrZUNoZWNrcG9pbnRzID0gW107XG4gICAgdGhpcy5pbGx1c29yeVdhbGxzID0gW107XG4gICAgdGhpcy5jb2lucyA9IFtdO1xuICAgIHRoaXMuc3VycHJpc2VzVHJpZ2dlcmVkLmNsZWFyKCk7XG4gICAgdGhpcy5ib3NzID0gbnVsbDtcbiAgICB0aGlzLmdvYWxNZXNoID0gbnVsbDtcbiAgICB0aGlzLmZha2VHb2FsTWVzaCA9IG51bGw7XG4gICAgdGhpcy5mYWtlR29hbEJyb2tlbiA9IGZhbHNlO1xuICAgIHRoaXMubGF2YU1lc2ggPSBudWxsO1xuICAgIHRoaXMucGFydGljbGVzID0gW107XG4gICAgdGhpcy5wMiA9IG51bGw7XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZVBsYXllckFjdG9yKGlkOiAncDEnIHwgJ3AyJywgeDogbnVtYmVyLCB5OiBudW1iZXIsIHo6IG51bWJlciwgc2tpbjogU2tpbkRlZik6IFBsYXllckFjdG9yIHtcbiAgICBjb25zdCBncm91cCA9IHRoaXMubW9kZWxzLmFkdmVudHVyZXIuY2xvbmUodHJ1ZSk7XG4gICAgdGhpcy50aW50QWR2ZW50dXJlcihncm91cCwgc2tpbik7XG4gICAgZ3JvdXAucG9zaXRpb24uc2V0KHgsIHksIHopO1xuICAgIHRoaXMubGV2ZWxHcm91cC5hZGQoZ3JvdXApO1xuXG4gICAgY29uc3Qgc2hhZG93R2VvID0gbmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMS4xNSwgMS4xNSk7XG4gICAgc2hhZG93R2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICBjb25zdCBzaGFkb3dEZWNhbCA9IG5ldyBUSFJFRS5NZXNoKHNoYWRvd0dlbywgdGhpcy5jb250YWN0U2hhZG93TWF0KTtcbiAgICBzaGFkb3dEZWNhbC5wb3NpdGlvbi5zZXQoeCwgeSArIDAuMDMsIHopO1xuICAgIHRoaXMubGV2ZWxHcm91cC5hZGQoc2hhZG93RGVjYWwpO1xuXG4gICAgcmV0dXJuIHtcbiAgICAgIGlkLFxuICAgICAgZ3JvdXAsXG4gICAgICB4LFxuICAgICAgeSxcbiAgICAgIHosXG4gICAgICB2eDogMCxcbiAgICAgIHZ5OiAwLFxuICAgICAgdno6IDAsXG4gICAgICB5YXc6IDAsXG4gICAgICBncm91bmRlZDogdHJ1ZSxcbiAgICAgIGNveW90ZVRpbWVyOiAwLFxuICAgICAganVtcEJ1ZmZlcjogMCxcbiAgICAgIHNsaWRpbmc6IGZhbHNlLFxuICAgICAgc2xpZGVUaW1lcjogMCxcbiAgICAgIGFsaXZlOiB0cnVlLFxuICAgICAgcmVzcGF3blRpbWVyOiAwLFxuICAgICAgbGl2ZXM6IDMsXG4gICAgICBpbnZ1bG5UaW1lcjogMC42LFxuICAgICAgYW5pbVBoYXNlOiAwLFxuICAgICAgZmluaXNoZWQ6IGZhbHNlLFxuICAgICAgbGVmdEFybTogZ3JvdXAuZ2V0T2JqZWN0QnlOYW1lKCdMZWZ0QXJtUGl2b3QnKSxcbiAgICAgIHJpZ2h0QXJtOiBncm91cC5nZXRPYmplY3RCeU5hbWUoJ1JpZ2h0QXJtUGl2b3QnKSxcbiAgICAgIGxlZnRMZWc6IGdyb3VwLmdldE9iamVjdEJ5TmFtZSgnTGVmdExlZ1Bpdm90JyksXG4gICAgICByaWdodExlZzogZ3JvdXAuZ2V0T2JqZWN0QnlOYW1lKCdSaWdodExlZ1Bpdm90JyksXG4gICAgICBoZWFkOiBncm91cC5nZXRPYmplY3RCeU5hbWUoJ0hlYWRQaXZvdCcpLFxuICAgICAgc2hhZG93RGVjYWwsXG4gICAgfTtcbiAgfVxuXG4gIHB1YmxpYyBidWlsZExldmVsKGxldmVsTnVtOiBudW1iZXIsIG1vZGU6IEdhbWVNb2RlLCBpc1RpdGxlUHJldmlldzogYm9vbGVhbik6IHZvaWQge1xuICAgIHRoaXMuY2xlYXJMZXZlbCgpO1xuICAgIGNvbnN0IGRlZiA9IGdlbmVyYXRlTGV2ZWwobGV2ZWxOdW0sIG1vZGUpO1xuICAgIHRoaXMuY3VycmVudExldmVsRGVmID0gZGVmO1xuICAgIGNvbnN0IHRoZW1lID0gZ2V0V29ybGRUaGVtZShkZWYud29ybGRJZCk7XG5cbiAgICB0aGlzLmVsYXBzZWQgPSAwO1xuICAgIHRoaXMucnVuQ29pbnMgPSAwO1xuICAgIHRoaXMubGV2ZWxEZWF0aHMgPSAwO1xuICAgIHRoaXMuYWN0aXZlQ2hlY2twb2ludElkeCA9IDA7XG4gICAgdGhpcy5hY3RpdmVSZXNwYXduID0geyB4OiBkZWYuc3Bhd24ueCwgeTogZGVmLnNwYXduLnkgKyAwLjMsIHo6IGRlZi5zcGF3bi56IH07XG4gICAgdGhpcy5kb2RnZUJpYXNTdW0gPSAwO1xuXG4gICAgLy8gQXBwbHkgd29ybGQgYXRtb3NwaGVyZVxuICAgIHRoaXMuc2t5TWF0LnVuaWZvcm1zLnVaZW5pdGgudmFsdWUuc2V0KHRoZW1lLnNreVplbml0aCk7XG4gICAgdGhpcy5za3lNYXQudW5pZm9ybXMudUhvcml6b24udmFsdWUuc2V0KHRoZW1lLnNreUhvcml6b24pO1xuICAgIHRoaXMuc2t5TWF0LnVuaWZvcm1zLnVHcm91bmQudmFsdWUuc2V0KHRoZW1lLnNreUdyb3VuZCk7XG4gICAgdGhpcy5mb2cuY29sb3Iuc2V0KHRoZW1lLmZvZ0NvbG9yKTtcbiAgICB0aGlzLmZvZy5kZW5zaXR5ID0gdGhlbWUuZm9nRGVuc2l0eTtcblxuICAgIHRoaXMuaGVtaUxpZ2h0LmNvbG9yLnNldEhleCh0aGVtZS5oZW1pU2t5KTtcbiAgICB0aGlzLmhlbWlMaWdodC5ncm91bmRDb2xvci5zZXRIZXgodGhlbWUuaGVtaUdyb3VuZCk7XG4gICAgdGhpcy5kaXJMaWdodC5jb2xvci5zZXRIZXgodGhlbWUuZGlyQ29sb3IpO1xuICAgIHRoaXMucmltTGlnaHQuY29sb3Iuc2V0SGV4KHRoZW1lLmFjY2VudENvbG9yKTtcbiAgICB0aGlzLnBvb2xlZExpZ2h0QS5pbnRlbnNpdHkgPSAwO1xuICAgIHRoaXMucG9vbGVkTGlnaHRCLmludGVuc2l0eSA9IDA7XG5cbiAgICAvLyBTaGFyZWQgdGV4dHVyZWQgbWF0ZXJpYWxzIGZvciB0aGlzIHdvcmxkXG4gICAgY29uc3QgYmFzZUZsb29yVGV4ID0gdGhpcy50ZXh0dXJlc1t0aGVtZS5mbG9vclRleHR1cmVdO1xuICAgIGNvbnN0IHdhbGxUZXggPSB0aGlzLnRleHR1cmVzLnN0b25lO1xuICAgIGNvbnN0IGhhemFyZFRleCA9IHRoaXMudGV4dHVyZXMuaGF6YXJkO1xuXG4gICAgY29uc3QgbWFrZVRleHR1cmVkTWF0ID0gKFxuICAgICAgdGV4OiBUSFJFRS5UZXh0dXJlLFxuICAgICAgdGludDogbnVtYmVyLFxuICAgICAgcng6IG51bWJlcixcbiAgICAgIHJ6OiBudW1iZXIsXG4gICAgICByb3VnaCA9IDAuNzIsXG4gICAgICBtZXRhbCA9IDAuMjUsXG4gICAgICBlbWlzc2l2ZSA9IDB4MDAwMDAwLFxuICAgICAgZW1pc3NpdmVJbnQgPSAwLFxuICAgICAgb3BhY2l0eSA9IDFcbiAgICApID0+IHtcbiAgICAgIGNvbnN0IHQgPSB0ZXguY2xvbmUoKTtcbiAgICAgIHQubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgICAgdC5yZXBlYXQuc2V0KE1hdGgubWF4KDEsIHJ4KSwgTWF0aC5tYXgoMSwgcnopKTtcbiAgICAgIHJldHVybiBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgICBtYXA6IHQsXG4gICAgICAgIGNvbG9yOiB0aW50LFxuICAgICAgICByb3VnaG5lc3M6IHJvdWdoLFxuICAgICAgICBtZXRhbG5lc3M6IG1ldGFsLFxuICAgICAgICBlbWlzc2l2ZSxcbiAgICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IGVtaXNzaXZlSW50LFxuICAgICAgICB0cmFuc3BhcmVudDogb3BhY2l0eSA8IDEsXG4gICAgICAgIG9wYWNpdHksXG4gICAgICB9KTtcbiAgICB9O1xuXG4gICAgLy8gQnVpbGQgUGxhdGZvcm1zXG4gICAgZm9yIChjb25zdCBwIG9mIGRlZi5wbGF0Zm9ybXMpIHtcbiAgICAgIGxldCBtYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICAgICAgaWYgKHAua2luZCA9PT0gJ3dhbGwnKSB7XG4gICAgICAgIG1hdCA9IG1ha2VUZXh0dXJlZE1hdCh3YWxsVGV4LCB0aGVtZS53YWxsVGludCwgcC53ICogMC40LCBwLmQgKiAwLjQsIDAuODIsIDAuMTUpO1xuICAgICAgfSBlbHNlIGlmIChwLmtpbmQgPT09ICdjb2xsYXBzaW5nJykge1xuICAgICAgICBtYXQgPSBtYWtlVGV4dHVyZWRNYXQoaGF6YXJkVGV4LCAweGQ0YTM3MywgcC53ICogMC4zNSwgcC5kICogMC4zNSwgMC42NSwgMC4zLCAweDMzMTEwMCwgMC4yKTtcbiAgICAgIH0gZWxzZSBpZiAocC5raW5kID09PSAnZmFrZScpIHtcbiAgICAgICAgLy8gTG9va3MgYWxtb3N0IGxpa2Ugc29saWQsIHNsaWdodGx5IHdhcm1lciBoYWlybGluZSB0aW50XG4gICAgICAgIG1hdCA9IG1ha2VUZXh0dXJlZE1hdChiYXNlRmxvb3JUZXgsIHRoZW1lLmZsb29yVGludCwgcC53ICogMC4zNSwgcC5kICogMC4zNSwgMC43NCwgMC4yMik7XG4gICAgICB9IGVsc2UgaWYgKHAua2luZCA9PT0gJ2ludmlzaWJsZScpIHtcbiAgICAgICAgbWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgICAgICBjb2xvcjogdGhlbWUuYWNjZW50Q29sb3IsXG4gICAgICAgICAgZW1pc3NpdmU6IHRoZW1lLmFjY2VudENvbG9yLFxuICAgICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAwLjQ1LFxuICAgICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICAgIG9wYWNpdHk6IDAuMTYsXG4gICAgICAgICAgcm91Z2huZXNzOiAwLjIsXG4gICAgICAgIH0pO1xuICAgICAgfSBlbHNlIGlmIChwLmtpbmQgPT09ICdwaXRmYWxsJykge1xuICAgICAgICBtYXQgPSBtYWtlVGV4dHVyZWRNYXQoYmFzZUZsb29yVGV4LCB0aGVtZS5mbG9vclRpbnQsIHAudyAqIDAuMzUsIHAuZCAqIDAuMzUsIDAuNzYsIDAuMik7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBtYXQgPSBtYWtlVGV4dHVyZWRNYXQoYmFzZUZsb29yVGV4LCBwLmNvbG9yID8/IHRoZW1lLmZsb29yVGludCwgcC53ICogMC4zLCBwLmQgKiAwLjMsIDAuNywgMC4yOCk7XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkocC53LCBwLmgsIHAuZCksIG1hdCk7XG4gICAgICBtZXNoLnBvc2l0aW9uLnNldChwLngsIHAueSwgcC56KTtcbiAgICAgIG1lc2gucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICBtZXNoLmNhc3RTaGFkb3cgPSBwLmtpbmQgPT09ICd3YWxsJztcbiAgICAgIHRoaXMubGV2ZWxHcm91cC5hZGQobWVzaCk7XG5cbiAgICAgIC8vIEFkZCBzdWJ0bGUgZW1pc3NpdmUgc2lkZSB0cmltIHJhaWxzIG9uIHNvbGlkIGJyaWRnZXMgc28gbGFuZXMgcmVhZCBjcmlzcGx5IGluIGRhcmsgZm9nXG4gICAgICBpZiAocC5raW5kID09PSAnc29saWQnICYmIHAuZCA+PSA2ICYmIE1hdGguYWJzKHAueCkgPCAxKSB7XG4gICAgICAgIGNvbnN0IHJhaWxHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4xNCwgMC4xNCwgcC5kKTtcbiAgICAgICAgY29uc3QgcmFpbE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgICAgY29sb3I6IHRoZW1lLmFjY2VudENvbG9yLFxuICAgICAgICAgIGVtaXNzaXZlOiB0aGVtZS5hY2NlbnRDb2xvcixcbiAgICAgICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC45LFxuICAgICAgICAgIHJvdWdobmVzczogMC4zLFxuICAgICAgICB9KTtcbiAgICAgICAgY29uc3QgckwgPSBuZXcgVEhSRUUuTWVzaChyYWlsR2VvLCByYWlsTWF0KTtcbiAgICAgICAgckwucG9zaXRpb24uc2V0KHAueCAtIHAudyAqIDAuNSArIDAuMDgsIHAueSArIHAuaCAqIDAuNSArIDAuMDcsIHAueik7XG4gICAgICAgIGNvbnN0IHJSID0gbmV3IFRIUkVFLk1lc2gocmFpbEdlbywgcmFpbE1hdCk7XG4gICAgICAgIHJSLnBvc2l0aW9uLnNldChwLnggKyBwLncgKiAwLjUgLSAwLjA4LCBwLnkgKyBwLmggKiAwLjUgKyAwLjA3LCBwLnopO1xuICAgICAgICB0aGlzLmxldmVsR3JvdXAuYWRkKHJMLCByUik7XG4gICAgICB9XG5cbiAgICAgIHRoaXMucGxhdGZvcm1zLnB1c2goe1xuICAgICAgICBkZWY6IHAsXG4gICAgICAgIG1lc2gsXG4gICAgICAgIGFjdGl2ZTogdHJ1ZSxcbiAgICAgICAgdHJpZ2dlcmVkOiBmYWxzZSxcbiAgICAgICAgdGltZXI6IDAsXG4gICAgICAgIGJhc2VZOiBwLnksXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBEaXN0YW50IGF0bW9zcGhlcmljIHNpbGhvdWV0dGUgc3RydWN0dXJlcyBmbGFua2luZyB0aGUgY29ycmlkb3JcbiAgICBjb25zdCBzaWxob3VldHRlTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiB0aGVtZS53YWxsVGludCxcbiAgICAgIHJvdWdobmVzczogMC45LFxuICAgICAgbWV0YWxuZXNzOiAwLjEsXG4gICAgfSk7XG4gICAgZm9yIChsZXQgeiA9IDY7IHogPiAtZGVmLmxlbmd0aCAtIDEyOyB6IC09IDE4KSB7XG4gICAgICBmb3IgKGNvbnN0IHNpZGUgb2YgWy0xLCAxXSkge1xuICAgICAgICBjb25zdCBoID0gMTAgKyAoKE1hdGguYWJzKHogKiA3ICsgc2lkZSAqIDMpICUgMTQpKTtcbiAgICAgICAgY29uc3QgY29sID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDIuNiwgaCwgMi42KSwgc2lsaG91ZXR0ZU1hdCk7XG4gICAgICAgIGNvbC5wb3NpdGlvbi5zZXQoc2lkZSAqICgxMiArIChNYXRoLmFicyh6KSAlIDYpKSwgaCAqIDAuNSAtIDYsIHopO1xuICAgICAgICB0aGlzLmxldmVsR3JvdXAuYWRkKGNvbCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gQnVpbGQgVHJhcHNcbiAgICBjb25zdCBzcGlrZU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhkNGQ4ZTAsXG4gICAgICBtZXRhbG5lc3M6IDAuODUsXG4gICAgICByb3VnaG5lc3M6IDAuMjUsXG4gICAgICBlbWlzc2l2ZTogMHgzYjBhMGEsXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC4zNSxcbiAgICB9KTtcbiAgICBjb25zdCBibGFkZU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhjYmQ1ZTEsXG4gICAgICBtZXRhbG5lc3M6IDAuOSxcbiAgICAgIHJvdWdobmVzczogMC4yLFxuICAgICAgZW1pc3NpdmU6IDB4ZmYyYTJhLFxuICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuNCxcbiAgICB9KTtcbiAgICBjb25zdCBiYXJyZWxNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4YjkxYzFjLFxuICAgICAgcm91Z2huZXNzOiAwLjUsXG4gICAgICBtZXRhbG5lc3M6IDAuNCxcbiAgICAgIGVtaXNzaXZlOiAweGZmM2IzMCxcbiAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAwLjU1LFxuICAgIH0pO1xuICAgIGNvbnN0IGJvdWxkZXJNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgbWFwOiB3YWxsVGV4LFxuICAgICAgY29sb3I6IDB4NmI2NjYxLFxuICAgICAgcm91Z2huZXNzOiAwLjg4LFxuICAgICAgbWV0YWxuZXNzOiAwLjEsXG4gICAgfSk7XG5cbiAgICBmb3IgKGNvbnN0IHQgb2YgZGVmLnRyYXBzKSB7XG4gICAgICBjb25zdCBncm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgZ3JvdXAucG9zaXRpb24uc2V0KHQueCwgdC55LCB0LnopO1xuICAgICAgbGV0IGxpZFBpdm90OiBUSFJFRS5PYmplY3QzRCB8IG51bGwgPSBudWxsO1xuICAgICAgbGV0IGhhemFyZE1lc2g6IFRIUkVFLk9iamVjdDNEIHwgdW5kZWZpbmVkO1xuXG4gICAgICBpZiAodC50eXBlID09PSAnc3dpbmdpbmdfYmxhZGUnKSB7XG4gICAgICAgIGNvbnN0IHBpdm90ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgICAgIGNvbnN0IHJvZCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDAuMDgsIDAuMDgsIDQuMCwgOCksIHNpbGhvdWV0dGVNYXQpO1xuICAgICAgICByb2QucG9zaXRpb24ueSA9IC0yLjA7XG4gICAgICAgIGNvbnN0IGF4ZSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgyLjIsIDAuNzUsIDAuMTYpLCBibGFkZU1hdCk7XG4gICAgICAgIGF4ZS5wb3NpdGlvbi55ID0gLTMuOTU7XG4gICAgICAgIGF4ZS5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgcGl2b3QuYWRkKHJvZCwgYXhlKTtcbiAgICAgICAgZ3JvdXAuYWRkKHBpdm90KTtcbiAgICAgICAgaGF6YXJkTWVzaCA9IHBpdm90O1xuICAgICAgfSBlbHNlIGlmICh0LnR5cGUgPT09ICdoaWRkZW5fc3Bpa2VzJykge1xuICAgICAgICBjb25zdCB3ID0gdC53ID8/IDIuNDtcbiAgICAgICAgY29uc3QgZCA9IHQuZCA/PyAyLjA7XG4gICAgICAgIGNvbnN0IGJhc2UgPSBuZXcgVEhSRUUuTWVzaChcbiAgICAgICAgICBuZXcgVEhSRUUuQm94R2VvbWV0cnkodywgMC4xMiwgZCksXG4gICAgICAgICAgbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4MjIyNjJlLCBtZXRhbG5lc3M6IDAuNiwgcm91Z2huZXNzOiAwLjUgfSlcbiAgICAgICAgKTtcbiAgICAgICAgYmFzZS5wb3NpdGlvbi55ID0gMC4wNDtcbiAgICAgICAgY29uc3Qgc3Bpa2VzR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgICAgZm9yIChsZXQgc3ggPSAtdyAqIDAuMzQ7IHN4IDw9IHcgKiAwLjM0OyBzeCArPSAwLjY1KSB7XG4gICAgICAgICAgZm9yIChsZXQgc3ogPSAtZCAqIDAuMzsgc3ogPD0gZCAqIDAuMzsgc3ogKz0gMC42NSkge1xuICAgICAgICAgICAgY29uc3QgY29uZSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Db25lR2VvbWV0cnkoMC4xNCwgMC45NSwgNiksIHNwaWtlTWF0KTtcbiAgICAgICAgICAgIGNvbmUucG9zaXRpb24uc2V0KHN4LCAwLjQ4LCBzeik7XG4gICAgICAgICAgICBzcGlrZXNHcm91cC5hZGQoY29uZSk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIHNwaWtlc0dyb3VwLnBvc2l0aW9uLnkgPSAtMC45O1xuICAgICAgICBncm91cC5hZGQoYmFzZSwgc3Bpa2VzR3JvdXApO1xuICAgICAgICBoYXphcmRNZXNoID0gc3Bpa2VzR3JvdXA7XG4gICAgICB9IGVsc2UgaWYgKHQudHlwZSA9PT0gJ2V4cGxvZGluZ19iYXJyZWwnKSB7XG4gICAgICAgIGNvbnN0IGN5bCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDAuNDUsIDAuNDUsIDEuMTUsIDEyKSwgYmFycmVsTWF0KTtcbiAgICAgICAgY3lsLnBvc2l0aW9uLnkgPSAwLjU4O1xuICAgICAgICBjeWwuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgIGNvbnN0IGJhbmQgPSBuZXcgVEhSRUUuTWVzaChcbiAgICAgICAgICBuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSgwLjQ4LCAwLjQ4LCAwLjE4LCAxMiksXG4gICAgICAgICAgbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4ZmFjYzE1LCBlbWlzc2l2ZTogMHhmYWNjMTUsIGVtaXNzaXZlSW50ZW5zaXR5OiAwLjYgfSlcbiAgICAgICAgKTtcbiAgICAgICAgYmFuZC5wb3NpdGlvbi55ID0gMC42MjtcbiAgICAgICAgZ3JvdXAuYWRkKGN5bCwgYmFuZCk7XG4gICAgICB9IGVsc2UgaWYgKHQudHlwZSA9PT0gJ3JvbGxpbmdfYm91bGRlcicpIHtcbiAgICAgICAgY29uc3Qgc3BoZXJlID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkljb3NhaGVkcm9uR2VvbWV0cnkoMS40MiwgMSksIGJvdWxkZXJNYXQpO1xuICAgICAgICBzcGhlcmUuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgIGdyb3VwLmFkZChzcGhlcmUpO1xuICAgICAgICBoYXphcmRNZXNoID0gc3BoZXJlO1xuICAgICAgfSBlbHNlIGlmICh0LnR5cGUgPT09ICdmYWtlX2NoZXN0Jykge1xuICAgICAgICBjb25zdCBjaGVzdENsb25lID0gdGhpcy5tb2RlbHMuY2hlc3QuY2xvbmUodHJ1ZSk7XG4gICAgICAgIGdyb3VwLmFkZChjaGVzdENsb25lKTtcbiAgICAgICAgbGlkUGl2b3QgPSBjaGVzdENsb25lLmdldE9iamVjdEJ5TmFtZSgnTGlkUGl2b3QnKSA/PyBudWxsO1xuICAgICAgfSBlbHNlIGlmICh0LnR5cGUgPT09ICdmYWxsaW5nX2NlaWxpbmcnKSB7XG4gICAgICAgIGNvbnN0IHNsYWIgPSBuZXcgVEhSRUUuTWVzaChcbiAgICAgICAgICBuZXcgVEhSRUUuQm94R2VvbWV0cnkodC53ID8/IDYsIDEuMiwgdC5kID8/IDMuNiksXG4gICAgICAgICAgbWFrZVRleHR1cmVkTWF0KGhhemFyZFRleCwgMHg4YTMwMjgsIDIsIDEsIDAuNiwgMC40KVxuICAgICAgICApO1xuICAgICAgICBzbGFiLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICBncm91cC5hZGQoc2xhYik7XG4gICAgICAgIGhhemFyZE1lc2ggPSBzbGFiO1xuICAgICAgfSBlbHNlIGlmICh0LnR5cGUgPT09ICdtb3Zpbmdfd2FsbCcpIHtcbiAgICAgICAgY29uc3Qgd2FsbCA9IG5ldyBUSFJFRS5NZXNoKFxuICAgICAgICAgIG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSh0LncgPz8gMy4yLCB0LmggPz8gMy4wLCB0LmQgPz8gMi42KSxcbiAgICAgICAgICBtYWtlVGV4dHVyZWRNYXQod2FsbFRleCwgMHg3YzNhMzIsIDEuNSwgMS41LCAwLjcsIDAuMylcbiAgICAgICAgKTtcbiAgICAgICAgd2FsbC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgZ3JvdXAuYWRkKHdhbGwpO1xuICAgICAgICBoYXphcmRNZXNoID0gd2FsbDtcbiAgICAgIH0gZWxzZSBpZiAodC50eXBlID09PSAnZGlzYXBwZWFyaW5nX2Rvb3InKSB7XG4gICAgICAgIGNvbnN0IGRvb3IgPSBuZXcgVEhSRUUuTWVzaChcbiAgICAgICAgICBuZXcgVEhSRUUuQm94R2VvbWV0cnkodC53ID8/IDcsIHQuaCA/PyAzLjYsIDAuNDUpLFxuICAgICAgICAgIG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgICAgICBjb2xvcjogdGhlbWUuYWNjZW50Q29sb3IsXG4gICAgICAgICAgICBlbWlzc2l2ZTogdGhlbWUuYWNjZW50Q29sb3IsXG4gICAgICAgICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC43NSxcbiAgICAgICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICAgICAgb3BhY2l0eTogMC44NSxcbiAgICAgICAgICB9KVxuICAgICAgICApO1xuICAgICAgICBkb29yLnBvc2l0aW9uLnkgPSAodC5oID8/IDMuNikgKiAwLjU7XG4gICAgICAgIGdyb3VwLmFkZChkb29yKTtcbiAgICAgICAgaGF6YXJkTWVzaCA9IGRvb3I7XG4gICAgICB9XG5cbiAgICAgIHRoaXMubGV2ZWxHcm91cC5hZGQoZ3JvdXApO1xuICAgICAgdGhpcy50cmFwcy5wdXNoKHtcbiAgICAgICAgaWQ6IHQuaWQsXG4gICAgICAgIHR5cGU6IHQudHlwZSxcbiAgICAgICAgZ3JvdXAsXG4gICAgICAgIHg6IHQueCxcbiAgICAgICAgeTogdC55LFxuICAgICAgICB6OiB0LnosXG4gICAgICAgIHc6IHQudyA/PyAyLFxuICAgICAgICBoOiB0LmggPz8gMixcbiAgICAgICAgZDogdC5kID8/IDIsXG4gICAgICAgIHNwZWVkOiB0LnNwZWVkID8/IDIsXG4gICAgICAgIHBoYXNlOiB0LnBoYXNlID8/IDAsXG4gICAgICAgIHRyaWdnZXJaOiB0LnRyaWdnZXJaID8/IHQueiArIDEwLFxuICAgICAgICBhY3RpdmU6ICF0LmRvcm1hbnRVbnRpbFRyaWdnZXJlZCxcbiAgICAgICAgZG9ybWFudDogQm9vbGVhbih0LmRvcm1hbnRVbnRpbFRyaWdnZXJlZCksXG4gICAgICAgIHRyaWdnZXJlZDogZmFsc2UsXG4gICAgICAgIHRpbWVyOiAwLFxuICAgICAgICBpc1Jld2FyZDogQm9vbGVhbih0LmlzUmV3YXJkKSxcbiAgICAgICAgb3BlbmVkOiBmYWxzZSxcbiAgICAgICAgbGlkUGl2b3QsXG4gICAgICAgIGhhemFyZE1lc2gsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBCdWlsZCBFbmVtaWVzXG4gICAgZm9yIChjb25zdCBlIG9mIGRlZi5lbmVtaWVzKSB7XG4gICAgICBjb25zdCBtR3JvdXAgPSB0aGlzLm1vZGVscy5tb25zdGVyLmNsb25lKHRydWUpO1xuICAgICAgbUdyb3VwLnBvc2l0aW9uLnNldChlLngsIGUueSwgZS56KTtcbiAgICAgIGNvbnN0IGhpZGRlbkF0U3RhcnQgPSBlLnR5cGUgPT09ICdhbWJ1c2hlcicgfHwgQm9vbGVhbihlLmRvcm1hbnRVbnRpbFRyaWdnZXJlZCk7XG4gICAgICBpZiAoaGlkZGVuQXRTdGFydCkge1xuICAgICAgICBtR3JvdXAudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgfVxuICAgICAgdGhpcy5sZXZlbEdyb3VwLmFkZChtR3JvdXApO1xuXG4gICAgICB0aGlzLmVuZW1pZXMucHVzaCh7XG4gICAgICAgIGlkOiBlLmlkLFxuICAgICAgICB0eXBlOiBlLnR5cGUsXG4gICAgICAgIGdyb3VwOiBtR3JvdXAsXG4gICAgICAgIHg6IGUueCxcbiAgICAgICAgeTogZS55LFxuICAgICAgICB6OiBlLnosXG4gICAgICAgIGhvbWVYOiBlLngsXG4gICAgICAgIGhvbWVaOiBlLnosXG4gICAgICAgIHBhdHJvbFdpZHRoOiBlLnBhdHJvbFdpZHRoLFxuICAgICAgICBzcGVlZDogZS5zcGVlZCxcbiAgICAgICAgdHJpZ2dlclo6IGUudHJpZ2dlclogPz8gZS56ICsgMTAsXG4gICAgICAgIGFjdGl2ZTogIWhpZGRlbkF0U3RhcnQsXG4gICAgICAgIGRvcm1hbnQ6IEJvb2xlYW4oZS5kb3JtYW50VW50aWxUcmlnZ2VyZWQpLFxuICAgICAgICB3YWtlRGVsYXk6IDAsXG4gICAgICAgIHJldmVhbGVkOiAhaGlkZGVuQXRTdGFydCxcbiAgICAgICAgcGhhc2U6IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMixcbiAgICAgICAgbGVmdEFybTogbUdyb3VwLmdldE9iamVjdEJ5TmFtZSgnTGVmdEFybVBpdm90JyksXG4gICAgICAgIHJpZ2h0QXJtOiBtR3JvdXAuZ2V0T2JqZWN0QnlOYW1lKCdSaWdodEFybVBpdm90JyksXG4gICAgICAgIGxlZnRMZWc6IG1Hcm91cC5nZXRPYmplY3RCeU5hbWUoJ0xlZnRMZWdQaXZvdCcpLFxuICAgICAgICByaWdodExlZzogbUdyb3VwLmdldE9iamVjdEJ5TmFtZSgnUmlnaHRMZWdQaXZvdCcpLFxuICAgICAgfSk7XG4gICAgfVxuXG4gICAgLy8gQnVpbGQgQ2hlY2twb2ludHNcbiAgICBmb3IgKGNvbnN0IGNwIG9mIGRlZi5jaGVja3BvaW50cykge1xuICAgICAgY29uc3QgY3BNb2RlbCA9IHRoaXMubW9kZWxzLmNoZWNrcG9pbnQuY2xvbmUodHJ1ZSk7XG4gICAgICBjcE1vZGVsLnBvc2l0aW9uLnNldChjcC54LCBjcC55LCBjcC56KTtcbiAgICAgIHRoaXMubGV2ZWxHcm91cC5hZGQoY3BNb2RlbCk7XG5cbiAgICAgIGxldCBzd2l0Y2hNZXNoOiBUSFJFRS5NZXNoIHwgdW5kZWZpbmVkO1xuICAgICAgaWYgKGNwLnJlcXVpcmVzU3dpdGNoICYmIGNwLnN3aXRjaFBvcykge1xuICAgICAgICBzd2l0Y2hNZXNoID0gbmV3IFRIUkVFLk1lc2goXG4gICAgICAgICAgbmV3IFRIUkVFLkN5bGluZGVyR2VvbWV0cnkoMC41NSwgMC42NSwgMC4yNSwgMTIpLFxuICAgICAgICAgIG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgICAgICBjb2xvcjogMHhmNTllMGIsXG4gICAgICAgICAgICBlbWlzc2l2ZTogMHhmNTllMGIsXG4gICAgICAgICAgICBlbWlzc2l2ZUludGVuc2l0eTogMS4yLFxuICAgICAgICAgIH0pXG4gICAgICAgICk7XG4gICAgICAgIHN3aXRjaE1lc2gucG9zaXRpb24uc2V0KGNwLnN3aXRjaFBvcy54LCBjcC5zd2l0Y2hQb3MueSArIDAuMTMsIGNwLnN3aXRjaFBvcy56KTtcbiAgICAgICAgdGhpcy5sZXZlbEdyb3VwLmFkZChzd2l0Y2hNZXNoKTtcbiAgICAgIH1cblxuICAgICAgdGhpcy5jaGVja3BvaW50cy5wdXNoKHtcbiAgICAgICAgaW5kZXg6IGNwLmluZGV4LFxuICAgICAgICB4OiBjcC54LFxuICAgICAgICB5OiBjcC55LFxuICAgICAgICB6OiBjcC56LFxuICAgICAgICBhY3RpdmF0ZWQ6IGZhbHNlLFxuICAgICAgICByZXF1aXJlc1N3aXRjaDogQm9vbGVhbihjcC5yZXF1aXJlc1N3aXRjaCksXG4gICAgICAgIHN3aXRjaEFjdGl2YXRlZDogIWNwLnJlcXVpcmVzU3dpdGNoLFxuICAgICAgICBzd2l0Y2hQb3M6IGNwLnN3aXRjaFBvcyxcbiAgICAgICAgY3J5c3RhbE1lc2g6IGNwTW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdDcnlzdGFsVG9wJyksXG4gICAgICAgIHN3aXRjaE1lc2gsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBCdWlsZCBXb3JsZCAyIEZha2UgQ2hlY2twb2ludHMgKHVuY2Fubnkgb2ZmLWh1ZSB2aW9sZXQgLyBzaWNrbHktZ3JlZW4gZmxpY2tlcmluZyBkZWNveXMpXG4gICAgZm9yIChjb25zdCBmY3Agb2YgZGVmLmZha2VDaGVja3BvaW50cykge1xuICAgICAgY29uc3QgY3BNb2RlbCA9IHRoaXMubW9kZWxzLmNoZWNrcG9pbnQuY2xvbmUodHJ1ZSk7XG4gICAgICBjcE1vZGVsLnBvc2l0aW9uLnNldChmY3AueCwgZmNwLnksIGZjcC56KTtcbiAgICAgIGNvbnN0IGJhc2VDb2xvckhleCA9IGZjcC50aW50ID09PSAndmlvbGV0JyA/IDB4YTg1NWY3IDogMHg4NGNjMTY7XG4gICAgICBjb25zdCBlbWlzc2l2ZU1hdHM6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsW10gPSBbXTtcblxuICAgICAgY3BNb2RlbC50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgICAgIGlmICghKG9iaiBpbnN0YW5jZW9mIFRIUkVFLk1lc2gpKSByZXR1cm47XG4gICAgICAgIGNvbnN0IHNyY01hdCA9IG9iai5tYXRlcmlhbCBhcyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgICAgICAgaWYgKCFzcmNNYXQpIHJldHVybjtcbiAgICAgICAgY29uc3QgaXNDcnlzdGFsID1cbiAgICAgICAgICBvYmoubmFtZS50b0xvd2VyQ2FzZSgpLmluY2x1ZGVzKCdjcnlzdGFsJykgfHxcbiAgICAgICAgICBvYmoucGFyZW50Py5uYW1lID09PSAnQ3J5c3RhbFRvcCcgfHxcbiAgICAgICAgICAoc3JjTWF0LmVtaXNzaXZlICYmIHNyY01hdC5lbWlzc2l2ZS5nZXRIZXgoKSA+IDApO1xuICAgICAgICBpZiAoaXNDcnlzdGFsKSB7XG4gICAgICAgICAgY29uc3QgbWF0ID0gc3JjTWF0LmNsb25lKCk7XG4gICAgICAgICAgbWF0LmNvbG9yLnNldEhleChiYXNlQ29sb3JIZXgpO1xuICAgICAgICAgIG1hdC5lbWlzc2l2ZS5zZXRIZXgoYmFzZUNvbG9ySGV4KTtcbiAgICAgICAgICBtYXQuZW1pc3NpdmVJbnRlbnNpdHkgPSAxLjQ1O1xuICAgICAgICAgIG9iai5tYXRlcmlhbCA9IG1hdDtcbiAgICAgICAgICBlbWlzc2l2ZU1hdHMucHVzaChtYXQpO1xuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIHRoaXMubGV2ZWxHcm91cC5hZGQoY3BNb2RlbCk7XG5cbiAgICAgIC8vIFN1YnRsZSB1bmNhbm55IGZsaWNrZXJpbmcgZ3JvdW5kIGhhbG8gcmluZ1xuICAgICAgY29uc3QgaGFsb01hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiBiYXNlQ29sb3JIZXgsXG4gICAgICAgIGVtaXNzaXZlOiBiYXNlQ29sb3JIZXgsXG4gICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjE1LFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC4zOCxcbiAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IGhhbG9SaW5nID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlJpbmdHZW9tZXRyeSgwLjk1LCAxLjM4LCAyNCksIGhhbG9NYXQpO1xuICAgICAgaGFsb1Jpbmcucm90YXRpb24ueCA9IC1NYXRoLlBJIC8gMjtcbiAgICAgIGhhbG9SaW5nLnBvc2l0aW9uLnNldChmY3AueCwgZmNwLnkgKyAwLjA2LCBmY3Aueik7XG4gICAgICB0aGlzLmxldmVsR3JvdXAuYWRkKGhhbG9SaW5nKTtcbiAgICAgIGVtaXNzaXZlTWF0cy5wdXNoKGhhbG9NYXQpO1xuXG4gICAgICB0aGlzLmZha2VDaGVja3BvaW50cy5wdXNoKHtcbiAgICAgICAgaWQ6IGZjcC5pZCxcbiAgICAgICAgeDogZmNwLngsXG4gICAgICAgIHk6IGZjcC55LFxuICAgICAgICB6OiBmY3AueixcbiAgICAgICAgb3V0Y29tZTogZmNwLm91dGNvbWUsXG4gICAgICAgIG1lc3NhZ2U6IGZjcC5tZXNzYWdlLFxuICAgICAgICB0aW50OiBmY3AudGludCxcbiAgICAgICAgbGlua2VkRW5lbXlJZDogZmNwLmxpbmtlZEVuZW15SWQsXG4gICAgICAgIGxpbmtlZFRyYXBJZDogZmNwLmxpbmtlZFRyYXBJZCxcbiAgICAgICAgdHJpZ2dlcmVkOiBmYWxzZSxcbiAgICAgICAgZ3JvdXA6IGNwTW9kZWwsXG4gICAgICAgIGNyeXN0YWxNZXNoOiBjcE1vZGVsLmdldE9iamVjdEJ5TmFtZSgnQ3J5c3RhbFRvcCcpLFxuICAgICAgICBlbWlzc2l2ZU1hdHMsXG4gICAgICAgIGhhbG9SaW5nLFxuICAgICAgICBiYXNlQ29sb3JIZXgsXG4gICAgICAgIGZsaWNrZXJQaGFzZTogTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyLFxuICAgICAgfSk7XG4gICAgfVxuXG4gICAgLy8gQnVpbGQgV29ybGQgMiBJbGx1c29yeSBXYWxscyAoc29saWQtbG9va2luZyBoYXVudGVkIGZvcmVzdCBiYXJyaWVycyB0aGF0IGRpc3NvbHZlIG9yIGFsbG93IHBhc3MtdGhyb3VnaClcbiAgICBmb3IgKGNvbnN0IGl3IG9mIGRlZi5pbGx1c29yeVdhbGxzKSB7XG4gICAgICBjb25zdCBzaGltbWVySGV4ID0gaXcuYmVoYXZpb3IgPT09ICdwYXNzX3Rocm91Z2gnID8gMHg1ZWVhZDQgOiAweDhiNWNmNjtcbiAgICAgIGNvbnN0IG1hdCA9IG1ha2VUZXh0dXJlZE1hdChcbiAgICAgICAgd2FsbFRleCxcbiAgICAgICAgdGhlbWUud2FsbFRpbnQsXG4gICAgICAgIE1hdGgubWF4KDEsIGl3LncgKiAwLjQpLFxuICAgICAgICBNYXRoLm1heCgxLCBpdy5oICogMC40KSxcbiAgICAgICAgMC44LFxuICAgICAgICAwLjE2LFxuICAgICAgICBzaGltbWVySGV4LFxuICAgICAgICAwLjA5LFxuICAgICAgICAwLjk2XG4gICAgICApO1xuICAgICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeShpdy53LCBpdy5oLCBpdy5kKSwgbWF0KTtcbiAgICAgIG1lc2gucG9zaXRpb24uc2V0KGl3LngsIGl3LnksIGl3LnopO1xuICAgICAgbWVzaC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgIG1lc2gucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICB0aGlzLmxldmVsR3JvdXAuYWRkKG1lc2gpO1xuXG4gICAgICAvLyBTdWJ0bGUgc3BlY3RyYWwgc2VhbSBnbG93IG5lYXIgYmFzZSBzbyBvYnNlcnZhbnQgcGxheWVycyBjYW4gc3BvdCB0aGUgaWxsdXNpb24gdGVsbFxuICAgICAgY29uc3QgdHJpbU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiBzaGltbWVySGV4LFxuICAgICAgICBlbWlzc2l2ZTogc2hpbW1lckhleCxcbiAgICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuOSxcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuMjgsXG4gICAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgfSk7XG4gICAgICBjb25zdCB0cmltTWVzaCA9IG5ldyBUSFJFRS5NZXNoKFxuICAgICAgICBuZXcgVEhSRUUuQm94R2VvbWV0cnkoaXcudyAqIDAuOTYsIDAuMTQsIGl3LmQgKyAwLjA4KSxcbiAgICAgICAgdHJpbU1hdFxuICAgICAgKTtcbiAgICAgIHRyaW1NZXNoLnBvc2l0aW9uLnNldChpdy54LCAwLjEsIGl3LnopO1xuICAgICAgdGhpcy5sZXZlbEdyb3VwLmFkZCh0cmltTWVzaCk7XG5cbiAgICAgIHRoaXMuaWxsdXNvcnlXYWxscy5wdXNoKHtcbiAgICAgICAgaWQ6IGl3LmlkLFxuICAgICAgICB4OiBpdy54LFxuICAgICAgICB5OiBpdy55LFxuICAgICAgICB6OiBpdy56LFxuICAgICAgICB3OiBpdy53LFxuICAgICAgICBoOiBpdy5oLFxuICAgICAgICBkOiBpdy5kLFxuICAgICAgICBiZWhhdmlvcjogaXcuYmVoYXZpb3IsXG4gICAgICAgIHJldmVhbE1lc3NhZ2U6IGl3LnJldmVhbE1lc3NhZ2UsXG4gICAgICAgIGxpbmtlZEVuZW15SWQ6IGl3LmxpbmtlZEVuZW15SWQsXG4gICAgICAgIHJldmVhbGVkOiBmYWxzZSxcbiAgICAgICAgZGlzc29sdmVQcm9ncmVzczogMCxcbiAgICAgICAgbWVzaCxcbiAgICAgICAgbWF0ZXJpYWw6IG1hdCxcbiAgICAgICAgdHJpbU1lc2gsXG4gICAgICAgIHRyaW1NYXRlcmlhbDogdHJpbU1hdCxcbiAgICAgICAgcGhhc2U6IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMixcbiAgICAgIH0pO1xuICAgIH1cblxuICAgIC8vIEJ1aWxkIENvaW5zICYgUmVsaWNzXG4gICAgY29uc3QgY29pbkdlbyA9IG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDAuMzIsIDAuMzIsIDAuMSwgMTQpO1xuICAgIGNvaW5HZW8ucm90YXRlWChNYXRoLlBJIC8gMik7XG4gICAgY29uc3QgY29pbk1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmYmJmMjQsXG4gICAgICBlbWlzc2l2ZTogMHhmNTllMGIsXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC43LFxuICAgICAgbWV0YWxuZXNzOiAwLjg1LFxuICAgICAgcm91Z2huZXNzOiAwLjIsXG4gICAgfSk7XG4gICAgY29uc3QgcmVsaWNHZW8gPSBuZXcgVEhSRUUuT2N0YWhlZHJvbkdlb21ldHJ5KDAuNDUsIDApO1xuICAgIGNvbnN0IHJlbGljTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweDM4YmRmOCxcbiAgICAgIGVtaXNzaXZlOiAweDM4YmRmOCxcbiAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjQsXG4gICAgICBtZXRhbG5lc3M6IDAuNSxcbiAgICAgIHJvdWdobmVzczogMC4xNSxcbiAgICB9KTtcblxuICAgIGZvciAoY29uc3QgYyBvZiBkZWYuY29pbnMpIHtcbiAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChjLmlzUmVsaWMgPyByZWxpY0dlbyA6IGNvaW5HZW8sIGMuaXNSZWxpYyA/IHJlbGljTWF0IDogY29pbk1hdCk7XG4gICAgICBtZXNoLnBvc2l0aW9uLnNldChjLngsIGMueSwgYy56KTtcbiAgICAgIHRoaXMubGV2ZWxHcm91cC5hZGQobWVzaCk7XG4gICAgICB0aGlzLmNvaW5zLnB1c2goeyAuLi5jLCBpc1JlbGljOiBCb29sZWFuKGMuaXNSZWxpYyksIGNvbGxlY3RlZDogZmFsc2UsIG1lc2ggfSk7XG4gICAgfVxuXG4gICAgLy8gQnVpbGQgUG9ydGFsIEdhdGVzIChSZWFsIEdvYWwgKyBPcHRpb25hbCBGYWtlIEV4aXQpXG4gICAgY29uc3QgYnVpbGRQb3J0YWwgPSAocG9zOiB7IHg6IG51bWJlcjsgeTogbnVtYmVyOyB6OiBudW1iZXIgfSwgY29sb3I6IG51bWJlcikgPT4ge1xuICAgICAgY29uc3QgZyA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgZy5wb3NpdGlvbi5zZXQocG9zLngsIHBvcy55LCBwb3Mueik7XG4gICAgICBjb25zdCBmcmFtZU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiAweDI2MmIzNixcbiAgICAgICAgbWV0YWxuZXNzOiAwLjgsXG4gICAgICAgIHJvdWdobmVzczogMC4zLFxuICAgICAgfSk7XG4gICAgICBjb25zdCBwTCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjUsIDQuMiwgMC42KSwgZnJhbWVNYXQpO1xuICAgICAgcEwucG9zaXRpb24uc2V0KC0yLjAsIDIuMSwgMCk7XG4gICAgICBjb25zdCBwUiA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjUsIDQuMiwgMC42KSwgZnJhbWVNYXQpO1xuICAgICAgcFIucG9zaXRpb24uc2V0KDIuMCwgMi4xLCAwKTtcbiAgICAgIGNvbnN0IHRvcCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSg0LjYsIDAuNTUsIDAuNyksIGZyYW1lTWF0KTtcbiAgICAgIHRvcC5wb3NpdGlvbi5zZXQoMCwgNC4yLCAwKTtcbiAgICAgIGNvbnN0IGVuZXJneSA9IG5ldyBUSFJFRS5NZXNoKFxuICAgICAgICBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgzLjUsIDMuOCksXG4gICAgICAgIG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgICAgY29sb3IsXG4gICAgICAgICAgZW1pc3NpdmU6IGNvbG9yLFxuICAgICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjYsXG4gICAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgICAgb3BhY2l0eTogMC41OCxcbiAgICAgICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgICAgICB9KVxuICAgICAgKTtcbiAgICAgIGVuZXJneS5wb3NpdGlvbi5zZXQoMCwgMi4wLCAwKTtcbiAgICAgIGcuYWRkKHBMLCBwUiwgdG9wLCBlbmVyZ3kpO1xuICAgICAgdGhpcy5sZXZlbEdyb3VwLmFkZChnKTtcbiAgICAgIHJldHVybiBnO1xuICAgIH07XG5cbiAgICB0aGlzLmdvYWxNZXNoID0gYnVpbGRQb3J0YWwoZGVmLmdvYWwsIDB4MjJjNTVlKTtcbiAgICBpZiAoZGVmLmZha2VHb2FsKSB7XG4gICAgICB0aGlzLmZha2VHb2FsTWVzaCA9IGJ1aWxkUG9ydGFsKGRlZi5mYWtlR29hbCwgMHgyMmM1NWUpO1xuICAgIH1cblxuICAgIC8vIEJ1aWxkIFdvcmxkIEJvc3NcbiAgICBpZiAoZGVmLmJvc3MpIHtcbiAgICAgIGNvbnN0IGJHcm91cCA9IHRoaXMubW9kZWxzLmJvc3MuY2xvbmUodHJ1ZSk7XG4gICAgICBiR3JvdXAucG9zaXRpb24uc2V0KGRlZi5ib3NzLngsIGRlZi5ib3NzLnksIGRlZi5ib3NzLnopO1xuICAgICAgYkdyb3VwLnJvdGF0aW9uLnkgPSBNYXRoLlBJOyAvLyBGYWNlICtaIHRvd2FyZCBpbmNvbWluZyBwbGF5ZXJcbiAgICAgIHRoaXMubGV2ZWxHcm91cC5hZGQoYkdyb3VwKTtcblxuICAgICAgY29uc3QgYmVhbU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiB0aGVtZS5oYXphcmRDb2xvcixcbiAgICAgICAgZW1pc3NpdmU6IHRoZW1lLmhhemFyZENvbG9yLFxuICAgICAgICBlbWlzc2l2ZUludGVuc2l0eTogMi4yLFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC44OCxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgYmVhbU1lc2ggPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMTQsIDAuNDUsIDAuNDUpLCBiZWFtTWF0KTtcbiAgICAgIGJlYW1NZXNoLnBvc2l0aW9uLnNldChkZWYuYm9zcy54LCAxLjAsIGRlZi5ib3NzLnopO1xuICAgICAgdGhpcy5sZXZlbEdyb3VwLmFkZChiZWFtTWVzaCk7XG5cbiAgICAgIGNvbnN0IHdhdmVNZXNoID0gbmV3IFRIUkVFLk1lc2goXG4gICAgICAgIG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMC44LCAxLjMsIDI4KSxcbiAgICAgICAgbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgICAgICBjb2xvcjogMHhmZjU1MjIsXG4gICAgICAgICAgZW1pc3NpdmU6IDB4ZmYzYjMwLFxuICAgICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAyLjAsXG4gICAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgICBvcGFjaXR5OiAwLjg1LFxuICAgICAgICB9KVxuICAgICAgKTtcbiAgICAgIHdhdmVNZXNoLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgICB3YXZlTWVzaC5wb3NpdGlvbi5zZXQoZGVmLmJvc3MueCwgMC4xNCwgZGVmLmJvc3Mueik7XG4gICAgICB3YXZlTWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmxldmVsR3JvdXAuYWRkKHdhdmVNZXNoKTtcblxuICAgICAgY29uc3Qgc3dpdGNoZXMgPSBkZWYuYm9zcy5zd2l0Y2hlcy5tYXAoKHN3KSA9PiB7XG4gICAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChcbiAgICAgICAgICBuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSgwLjY1LCAwLjc1LCAwLjQ1LCAxMiksXG4gICAgICAgICAgbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgICAgICAgIGNvbG9yOiAweDM4YmRmOCxcbiAgICAgICAgICAgIGVtaXNzaXZlOiAweDM4YmRmOCxcbiAgICAgICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjYsXG4gICAgICAgICAgfSlcbiAgICAgICAgKTtcbiAgICAgICAgbWVzaC5wb3NpdGlvbi5zZXQoc3cueCwgc3cueSArIDAuMjUsIHN3LnopO1xuICAgICAgICB0aGlzLmxldmVsR3JvdXAuYWRkKG1lc2gpO1xuICAgICAgICByZXR1cm4geyAuLi5zdywgdXNlZDogZmFsc2UsIG1lc2ggfTtcbiAgICAgIH0pO1xuXG4gICAgICB0aGlzLmJvc3MgPSB7XG4gICAgICAgIG5hbWU6IGRlZi5ib3NzLm5hbWUsXG4gICAgICAgIGdyb3VwOiBiR3JvdXAsXG4gICAgICAgIHg6IGRlZi5ib3NzLngsXG4gICAgICAgIHk6IGRlZi5ib3NzLnksXG4gICAgICAgIHo6IGRlZi5ib3NzLnosXG4gICAgICAgIGhwOiAzLFxuICAgICAgICBtYXhIcDogMyxcbiAgICAgICAgYXR0YWNrVGltZXI6IDEuNSxcbiAgICAgICAgYmVhbU1lc2gsXG4gICAgICAgIGJlYW1BbmdsZTogMCxcbiAgICAgICAgd2F2ZU1lc2gsXG4gICAgICAgIHdhdmVSYWRpdXM6IDEsXG4gICAgICAgIHdhdmVBY3RpdmU6IGZhbHNlLFxuICAgICAgICBzd2l0Y2hlcyxcbiAgICAgICAgbGVmdEFybTogYkdyb3VwLmdldE9iamVjdEJ5TmFtZSgnTGVmdEFybVBpdm90JyksXG4gICAgICAgIHJpZ2h0QXJtOiBiR3JvdXAuZ2V0T2JqZWN0QnlOYW1lKCdSaWdodEFybVBpdm90JyksXG4gICAgICB9O1xuICAgIH1cblxuICAgIC8vIE9wdGlvbmFsIFJpc2luZyBMYXZhIEZsb29kIHBsYW5lXG4gICAgaWYgKGRlZi5oYXNMYXZhRmxvb2QpIHtcbiAgICAgIHRoaXMubGF2YVkgPSAtNC4yO1xuICAgICAgY29uc3QgbGF2YU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiB0aGVtZS5oYXphcmRDb2xvcixcbiAgICAgICAgZW1pc3NpdmU6IHRoZW1lLmhhemFyZENvbG9yLFxuICAgICAgICBlbWlzc2l2ZUludGVuc2l0eTogMS41LFxuICAgICAgICByb3VnaG5lc3M6IDAuMyxcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuODgsXG4gICAgICB9KTtcbiAgICAgIHRoaXMubGF2YU1lc2ggPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSg0NiwgZGVmLmxlbmd0aCArIDQwKSwgbGF2YU1hdCk7XG4gICAgICB0aGlzLmxhdmFNZXNoLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgICB0aGlzLmxhdmFNZXNoLnBvc2l0aW9uLnNldCgwLCB0aGlzLmxhdmFZLCAtZGVmLmxlbmd0aCAqIDAuNSk7XG4gICAgICB0aGlzLmxldmVsR3JvdXAuYWRkKHRoaXMubGF2YU1lc2gpO1xuICAgIH1cblxuICAgIC8vIFNwYXduIFBsYXllciAxIChhbmQgUGxheWVyIDIgaW4gbXVsdGlwbGF5ZXIgcmFjZSEpXG4gICAgY29uc3Qgc2tpbjEgPSBTS0lOUy5maW5kKChzKSA9PiBzLmlkID09PSB0aGlzLnNhdmUuZXF1aXBwZWRTa2luKSA/PyBTS0lOU1swXTtcbiAgICBjb25zdCBwMVggPSBtb2RlID09PSAnbXVsdGlwbGF5ZXInID8gLTEuOCA6IGRlZi5zcGF3bi54O1xuICAgIHRoaXMucDEgPSB0aGlzLmNyZWF0ZVBsYXllckFjdG9yKCdwMScsIHAxWCwgZGVmLnNwYXduLnksIGRlZi5zcGF3bi56LCBza2luMSk7XG5cbiAgICBpZiAobW9kZSA9PT0gJ211bHRpcGxheWVyJykge1xuICAgICAgY29uc3Qgc2tpbjIgPSBTS0lOUy5maW5kKChzKSA9PiBzLmlkID09PSAnY3JpbXNvbicpID8/IFNLSU5TWzFdO1xuICAgICAgdGhpcy5wMiA9IHRoaXMuY3JlYXRlUGxheWVyQWN0b3IoJ3AyJywgMS44LCBkZWYuc3Bhd24ueSwgZGVmLnNwYXduLnosIHNraW4yKTtcbiAgICB9XG5cbiAgICBpZiAoaXNUaXRsZVByZXZpZXcpIHtcbiAgICAgIHRoaXMuc2NyZWVuID0gJ3RpdGxlJztcbiAgICB9XG4gICAgdGhpcy51cGRhdGVDYW1lcmEoMC4wMTYsIHRydWUpO1xuICB9XG5cbiAgcHJpdmF0ZSBiaW5kRXZlbnRzKCk6IHZvaWQge1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdyZXNpemUnLCB0aGlzLmhhbmRsZVJlc2l6ZSk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCB0aGlzLmhhbmRsZUtleURvd24pO1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdrZXl1cCcsIHRoaXMuaGFuZGxlS2V5VXApO1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdibHVyJywgdGhpcy5oYW5kbGVXaW5kb3dCbHVyKTtcbiAgICB0aGlzLmNhbnZhcy5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsICgpID0+IHtcbiAgICAgIHRyeSB7XG4gICAgICAgIHdpbmRvdy5mb2N1cygpO1xuICAgICAgICB0aGlzLmNhbnZhcy5mb2N1cyh7IHByZXZlbnRTY3JvbGw6IHRydWUgfSk7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgLy8gSWdub3JlIGZvY3VzIGVycm9ycyBpbiByZXN0cmljdGVkIGZyYW1lc1xuICAgICAgfVxuICAgIH0pO1xuICAgIHRoaXMuY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ3dlYmdsY29udGV4dGxvc3QnLCAoZSkgPT4ge1xuICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgIH0pO1xuICAgIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoJ3Zpc2liaWxpdHljaGFuZ2UnLCAoKSA9PiB7XG4gICAgICBpZiAoZG9jdW1lbnQuaGlkZGVuKSB7XG4gICAgICAgIHRoaXMucmVzZXRJbnB1dHMoKTtcbiAgICAgIH1cbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgaGFuZGxlV2luZG93Qmx1ciA9ICgpOiB2b2lkID0+IHtcbiAgICB0aGlzLnJlc2V0SW5wdXRzKCk7XG4gIH07XG5cbiAgcHJpdmF0ZSBoYW5kbGVSZXNpemUgPSAoKTogdm9pZCA9PiB7XG4gICAgY29uc3QgdyA9IHdpbmRvdy5pbm5lcldpZHRoO1xuICAgIGNvbnN0IGggPSBNYXRoLm1heCgxLCB3aW5kb3cuaW5uZXJIZWlnaHQpO1xuICAgIHRoaXMuY2FtZXJhLmFzcGVjdCA9IHcgLyBoO1xuICAgIHRoaXMuY2FtZXJhLnVwZGF0ZVByb2plY3Rpb25NYXRyaXgoKTtcbiAgICB0aGlzLnJlbmRlcmVyLnNldFNpemUodywgaCwgZmFsc2UpO1xuICB9O1xuXG4gIHByaXZhdGUgcmVzb2x2ZUtleUNvZGUoZTogS2V5Ym9hcmRFdmVudCk6IHN0cmluZyB7XG4gICAgaWYgKGUuY29kZSkgcmV0dXJuIGUuY29kZTtcbiAgICBjb25zdCBrID0gZS5rZXk7XG4gICAgaWYgKGsgPT09ICcgJykgcmV0dXJuICdTcGFjZSc7XG4gICAgaWYgKGsgPT09ICdBcnJvd1VwJyB8fCBrID09PSAnQXJyb3dEb3duJyB8fCBrID09PSAnQXJyb3dMZWZ0JyB8fCBrID09PSAnQXJyb3dSaWdodCcpIHJldHVybiBrO1xuICAgIGlmIChrID09PSAnU2hpZnQnKSByZXR1cm4gJ1NoaWZ0TGVmdCc7XG4gICAgaWYgKGsgPT09ICdDb250cm9sJykgcmV0dXJuICdDb250cm9sTGVmdCc7XG4gICAgaWYgKGsgPT09ICdFbnRlcicpIHJldHVybiAnRW50ZXInO1xuICAgIGlmIChrLmxlbmd0aCA9PT0gMSkge1xuICAgICAgY29uc3QgdXBwZXIgPSBrLnRvVXBwZXJDYXNlKCk7XG4gICAgICBpZiAodXBwZXIgPj0gJ0EnICYmIHVwcGVyIDw9ICdaJykgcmV0dXJuIGBLZXkke3VwcGVyfWA7XG4gICAgfVxuICAgIHJldHVybiAnJztcbiAgfVxuXG4gIHByaXZhdGUgaGFuZGxlS2V5RG93biA9IChlOiBLZXlib2FyZEV2ZW50KTogdm9pZCA9PiB7XG4gICAgY29uc3QgY29kZSA9IHRoaXMucmVzb2x2ZUtleUNvZGUoZSk7XG4gICAgaWYgKCFjb2RlKSByZXR1cm47XG4gICAgaWYgKFsnU3BhY2UnLCAnQXJyb3dVcCcsICdBcnJvd0Rvd24nLCAnQXJyb3dMZWZ0JywgJ0Fycm93UmlnaHQnXS5pbmNsdWRlcyhjb2RlKSkge1xuICAgICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycpIGUucHJldmVudERlZmF1bHQoKTtcbiAgICB9XG4gICAgaWYgKCF0aGlzLmtleXMuaGFzKGNvZGUpICYmICFlLnJlcGVhdCkge1xuICAgICAgaWYgKGNvZGUgPT09ICdTcGFjZScpIHRoaXMucDFJbnB1dC5qdW1wSnVzdFByZXNzZWQgPSB0cnVlO1xuICAgICAgaWYgKGNvZGUgPT09ICdLZXlFJykgdGhpcy5wMUlucHV0LmludGVyYWN0SnVzdFByZXNzZWQgPSB0cnVlO1xuICAgICAgaWYgKGNvZGUgPT09ICdFbnRlcicgfHwgY29kZSA9PT0gJ1NoaWZ0UmlnaHQnKSB0aGlzLnAySW5wdXQuanVtcEp1c3RQcmVzc2VkID0gdHJ1ZTtcbiAgICAgIGlmIChjb2RlID09PSAnU2xhc2gnKSB0aGlzLnAySW5wdXQuaW50ZXJhY3RKdXN0UHJlc3NlZCA9IHRydWU7XG4gICAgfVxuICAgIHRoaXMua2V5cy5hZGQoY29kZSk7XG4gIH07XG5cbiAgcHJpdmF0ZSBoYW5kbGVLZXlVcCA9IChlOiBLZXlib2FyZEV2ZW50KTogdm9pZCA9PiB7XG4gICAgY29uc3QgY29kZSA9IHRoaXMucmVzb2x2ZUtleUNvZGUoZSk7XG4gICAgaWYgKGNvZGUpIHRoaXMua2V5cy5kZWxldGUoY29kZSk7XG4gIH07XG5cbiAgcHJpdmF0ZSBwb2xsSW5wdXRzKCk6IHZvaWQge1xuICAgIGNvbnN0IGlzTXAgPSB0aGlzLm1vZGUgPT09ICdtdWx0aXBsYXllcic7XG4gICAgY29uc3Qgc2VucyA9IHRoaXMuc2F2ZS5zZXR0aW5ncy50b3VjaFNlbnNpdGl2aXR5IHx8IDEuMDtcblxuICAgIC8vIFAxOiBXQVNEIChhbmQgQXJyb3dzIGluIHNpbmdsZS1wbGF5ZXIhKSArIFRvdWNoIEpveXN0aWNrICsgR2FtZXBhZFxuICAgIGxldCBteCA9IDA7XG4gICAgbGV0IG16ID0gMDtcbiAgICBpZiAodGhpcy5rZXlzLmhhcygnS2V5QScpIHx8ICghaXNNcCAmJiB0aGlzLmtleXMuaGFzKCdBcnJvd0xlZnQnKSkpIG14IC09IDE7XG4gICAgaWYgKHRoaXMua2V5cy5oYXMoJ0tleUQnKSB8fCAoIWlzTXAgJiYgdGhpcy5rZXlzLmhhcygnQXJyb3dSaWdodCcpKSkgbXggKz0gMTtcbiAgICBpZiAodGhpcy5rZXlzLmhhcygnS2V5VycpIHx8ICghaXNNcCAmJiB0aGlzLmtleXMuaGFzKCdBcnJvd1VwJykpKSBteiAtPSAxO1xuICAgIGlmICh0aGlzLmtleXMuaGFzKCdLZXlTJykgfHwgKCFpc01wICYmIHRoaXMua2V5cy5oYXMoJ0Fycm93RG93bicpKSkgbXogKz0gMTtcblxuICAgIC8vIFRvdWNoIGpveXN0aWNrIGJsZW5kXG4gICAgaWYgKE1hdGguYWJzKHRoaXMudG91Y2hJbnB1dC5tb3ZlWCkgPiAwLjA1IHx8IE1hdGguYWJzKHRoaXMudG91Y2hJbnB1dC5tb3ZlWikgPiAwLjA1KSB7XG4gICAgICBteCA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCB0aGlzLnRvdWNoSW5wdXQubW92ZVggKiBzZW5zKSk7XG4gICAgICBteiA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCB0aGlzLnRvdWNoSW5wdXQubW92ZVogKiBzZW5zKSk7XG4gICAgfVxuXG4gICAgLy8gSGFyZHdhcmUgR2FtZXBhZCBzdXBwb3J0XG4gICAgY29uc3QgcGFkcyA9IG5hdmlnYXRvci5nZXRHYW1lcGFkcyA/IG5hdmlnYXRvci5nZXRHYW1lcGFkcygpIDogW107XG4gICAgY29uc3QgZ3AgPSBwYWRzWzBdO1xuICAgIGlmIChncCkge1xuICAgICAgaWYgKE1hdGguYWJzKGdwLmF4ZXNbMF0pID4gMC4xOCkgbXggPSBncC5heGVzWzBdO1xuICAgICAgaWYgKE1hdGguYWJzKGdwLmF4ZXNbMV0pID4gMC4xOCkgbXogPSBncC5heGVzWzFdO1xuICAgICAgaWYgKGdwLmJ1dHRvbnNbMF0/LnByZXNzZWQgJiYgIXRoaXMucDFJbnB1dC5qdW1wKSB0aGlzLnAxSW5wdXQuanVtcEp1c3RQcmVzc2VkID0gdHJ1ZTtcbiAgICAgIGlmIChncC5idXR0b25zWzJdPy5wcmVzc2VkICYmICF0aGlzLnAxSW5wdXQuaW50ZXJhY3QpIHRoaXMucDFJbnB1dC5pbnRlcmFjdEp1c3RQcmVzc2VkID0gdHJ1ZTtcbiAgICB9XG5cbiAgICBjb25zdCB0b3VjaEp1bXBOb3cgPSB0aGlzLnRvdWNoSW5wdXQuanVtcDtcbiAgICBpZiAodG91Y2hKdW1wTm93ICYmICF0aGlzLnByZXZUb3VjaEp1bXApIHRoaXMucDFJbnB1dC5qdW1wSnVzdFByZXNzZWQgPSB0cnVlO1xuICAgIHRoaXMucHJldlRvdWNoSnVtcCA9IHRvdWNoSnVtcE5vdztcblxuICAgIGNvbnN0IHRvdWNoSW50Tm93ID0gdGhpcy50b3VjaElucHV0LmludGVyYWN0O1xuICAgIGlmICh0b3VjaEludE5vdyAmJiAhdGhpcy5wcmV2VG91Y2hJbnRlcmFjdCkgdGhpcy5wMUlucHV0LmludGVyYWN0SnVzdFByZXNzZWQgPSB0cnVlO1xuICAgIHRoaXMucHJldlRvdWNoSW50ZXJhY3QgPSB0b3VjaEludE5vdztcblxuICAgIHRoaXMucDFJbnB1dC5tb3ZlWCA9IG14O1xuICAgIHRoaXMucDFJbnB1dC5tb3ZlWiA9IG16O1xuICAgIHRoaXMucDFJbnB1dC5qdW1wID0gdGhpcy5rZXlzLmhhcygnU3BhY2UnKSB8fCB0b3VjaEp1bXBOb3cgfHwgQm9vbGVhbihncD8uYnV0dG9uc1swXT8ucHJlc3NlZCk7XG4gICAgdGhpcy5wMUlucHV0LnJ1biA9XG4gICAgICB0aGlzLmtleXMuaGFzKCdTaGlmdExlZnQnKSB8fFxuICAgICAgKCFpc01wICYmIHRoaXMua2V5cy5oYXMoJ1NoaWZ0UmlnaHQnKSkgfHxcbiAgICAgIHRoaXMudG91Y2hJbnB1dC5ydW4gfHxcbiAgICAgIEJvb2xlYW4oZ3A/LmJ1dHRvbnNbNV0/LnByZXNzZWQpO1xuICAgIHRoaXMucDFJbnB1dC5zbGlkZSA9XG4gICAgICB0aGlzLmtleXMuaGFzKCdLZXlDJykgfHxcbiAgICAgIHRoaXMua2V5cy5oYXMoJ0NvbnRyb2xMZWZ0JykgfHxcbiAgICAgICghaXNNcCAmJiB0aGlzLmtleXMuaGFzKCdDb250cm9sUmlnaHQnKSkgfHxcbiAgICAgIHRoaXMudG91Y2hJbnB1dC5zbGlkZSB8fFxuICAgICAgQm9vbGVhbihncD8uYnV0dG9uc1sxXT8ucHJlc3NlZCk7XG4gICAgdGhpcy5wMUlucHV0LmludGVyYWN0ID0gdGhpcy5rZXlzLmhhcygnS2V5RScpIHx8IHRvdWNoSW50Tm93IHx8IEJvb2xlYW4oZ3A/LmJ1dHRvbnNbMl0/LnByZXNzZWQpO1xuXG4gICAgLy8gUDIgKE11bHRpcGxheWVyIFJhY2UpOiBBcnJvdyBrZXlzICsgRW50ZXIvUlNoaWZ0IGp1bXAgKyBQZXJpb2Qgc2xpZGUgKyBTbGFzaCBpbnRlcmFjdFxuICAgIGlmIChpc01wKSB7XG4gICAgICBsZXQgcDJ4ID0gMDtcbiAgICAgIGxldCBwMnogPSAwO1xuICAgICAgaWYgKHRoaXMua2V5cy5oYXMoJ0Fycm93TGVmdCcpKSBwMnggLT0gMTtcbiAgICAgIGlmICh0aGlzLmtleXMuaGFzKCdBcnJvd1JpZ2h0JykpIHAyeCArPSAxO1xuICAgICAgaWYgKHRoaXMua2V5cy5oYXMoJ0Fycm93VXAnKSkgcDJ6IC09IDE7XG4gICAgICBpZiAodGhpcy5rZXlzLmhhcygnQXJyb3dEb3duJykpIHAyeiArPSAxO1xuICAgICAgdGhpcy5wMklucHV0Lm1vdmVYID0gcDJ4O1xuICAgICAgdGhpcy5wMklucHV0Lm1vdmVaID0gcDJ6O1xuICAgICAgdGhpcy5wMklucHV0Lmp1bXAgPSB0aGlzLmtleXMuaGFzKCdFbnRlcicpIHx8IHRoaXMua2V5cy5oYXMoJ1NoaWZ0UmlnaHQnKTtcbiAgICAgIHRoaXMucDJJbnB1dC5ydW4gPSB0aGlzLmtleXMuaGFzKCdTaGlmdFJpZ2h0Jyk7XG4gICAgICB0aGlzLnAySW5wdXQuc2xpZGUgPSB0aGlzLmtleXMuaGFzKCdQZXJpb2QnKTtcbiAgICAgIHRoaXMucDJJbnB1dC5pbnRlcmFjdCA9IHRoaXMua2V5cy5oYXMoJ1NsYXNoJyk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBzdGFydExvb3AoKTogdm9pZCB7XG4gICAgY29uc3QgdGljayA9ICh0aW1lOiBudW1iZXIpID0+IHtcbiAgICAgIGlmICh0aGlzLmRpc3Bvc2VkKSByZXR1cm47XG4gICAgICB0aGlzLnJhZklkID0gcmVxdWVzdEFuaW1hdGlvbkZyYW1lKHRpY2spO1xuICAgICAgdGhpcy50aW1lci51cGRhdGUodGltZSk7XG4gICAgICBjb25zdCBkdCA9IE1hdGgubWluKHRoaXMudGltZXIuZ2V0RGVsdGEoKSwgMC4wNSk7XG5cbiAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICAgIHRoaXMuYWNjdW11bGF0b3IgKz0gZHQ7XG4gICAgICAgIHdoaWxlICh0aGlzLmFjY3VtdWxhdG9yID49IEZJWEVEX0RUKSB7XG4gICAgICAgICAgdGhpcy5zdGVwU2ltdWxhdGlvbihGSVhFRF9EVCk7XG4gICAgICAgICAgdGhpcy5hY2N1bXVsYXRvciAtPSBGSVhFRF9EVDtcbiAgICAgICAgfVxuICAgICAgICB0aGlzLnVwZGF0ZUNhbWVyYShkdCwgZmFsc2UpO1xuICAgICAgICB0aGlzLnN5bmNXaW5kb3dTdGF0ZSgpO1xuICAgICAgfSBlbHNlIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3RpdGxlJykge1xuICAgICAgICB0aGlzLnRpdGxlQW5nbGUgKz0gZHQgKiAwLjI1O1xuICAgICAgICB0aGlzLmFuaW1hdGVUaXRsZUNhbWVyYShkdCk7XG4gICAgICAgIHRoaXMuYW5pbWF0ZUNvaW5zQW5kUG9ydGFscyhkdCk7XG4gICAgICB9XG5cbiAgICAgIHRoaXMucmVuZGVyZXIucmVuZGVyKHRoaXMuc2NlbmUsIHRoaXMuY2FtZXJhKTtcbiAgICB9O1xuICAgIHRoaXMucmFmSWQgPSByZXF1ZXN0QW5pbWF0aW9uRnJhbWUodGljayk7XG4gIH1cblxuICBwcml2YXRlIGFuaW1hdGVUaXRsZUNhbWVyYShkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgdCA9IHRoaXMudGl0bGVBbmdsZTtcbiAgICB0aGlzLmNhbWVyYS5wb3NpdGlvbi5zZXQoTWF0aC5zaW4odCkgKiA4LjUsIDUuMiArIE1hdGguc2luKHQgKiAxLjQpICogMC42LCAxMC41ICsgTWF0aC5jb3ModCkgKiAyLjUpO1xuICAgIHRoaXMuY2FtZXJhLmxvb2tBdCgwLCAxLjQsIC0xMCk7XG4gICAgaWYgKHRoaXMucDEpIHtcbiAgICAgIHRoaXMucDEuYW5pbVBoYXNlICs9IGR0ICogMi4yO1xuICAgICAgaWYgKHRoaXMucDEubGVmdEFybSkgdGhpcy5wMS5sZWZ0QXJtLnJvdGF0aW9uLnggPSBNYXRoLnNpbih0aGlzLnAxLmFuaW1QaGFzZSkgKiAwLjEyO1xuICAgICAgaWYgKHRoaXMucDEucmlnaHRBcm0pIHRoaXMucDEucmlnaHRBcm0ucm90YXRpb24ueCA9IC1NYXRoLnNpbih0aGlzLnAxLmFuaW1QaGFzZSkgKiAwLjEyO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYW5pbWF0ZUNvaW5zQW5kUG9ydGFscyhkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgZm9yIChjb25zdCBjIG9mIHRoaXMuY29pbnMpIHtcbiAgICAgIGlmICghYy5jb2xsZWN0ZWQpIHtcbiAgICAgICAgYy5tZXNoLnJvdGF0aW9uLnkgKz0gZHQgKiAyLjY7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHN0ZXBTaW11bGF0aW9uKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIHRoaXMucG9sbElucHV0cygpO1xuICAgIHRoaXMuZWxhcHNlZCArPSBkdDtcblxuICAgIHRoaXMudXBkYXRlUGxheWVyKHRoaXMucDEsIHRoaXMucDFJbnB1dCwgZHQpO1xuICAgIGlmICh0aGlzLnAyKSB7XG4gICAgICB0aGlzLnVwZGF0ZVBsYXllcih0aGlzLnAyLCB0aGlzLnAySW5wdXQsIGR0KTtcbiAgICB9XG5cbiAgICB0aGlzLnVwZGF0ZVBsYXRmb3JtcyhkdCk7XG4gICAgdGhpcy51cGRhdGVUcmFwcyhkdCk7XG4gICAgdGhpcy51cGRhdGVFbmVtaWVzKGR0KTtcbiAgICB0aGlzLnVwZGF0ZUJvc3MoZHQpO1xuICAgIHRoaXMudXBkYXRlQ2hlY2twb2ludHNBbmRTdXJwcmlzZXMoZHQpO1xuICAgIHRoaXMudXBkYXRlQ29pbnNBbmRHb2FsKGR0KTtcbiAgICB0aGlzLnVwZGF0ZUxhdmEoZHQpO1xuICAgIHRoaXMudXBkYXRlUGFydGljbGVzKGR0KTtcblxuICAgIC8vIENsZWFyIG9uZS1zaG90IHByZXNzZXNcbiAgICB0aGlzLnAxSW5wdXQuanVtcEp1c3RQcmVzc2VkID0gZmFsc2U7XG4gICAgdGhpcy5wMUlucHV0LmludGVyYWN0SnVzdFByZXNzZWQgPSBmYWxzZTtcbiAgICB0aGlzLnAySW5wdXQuanVtcEp1c3RQcmVzc2VkID0gZmFsc2U7XG4gICAgdGhpcy5wMklucHV0LmludGVyYWN0SnVzdFByZXNzZWQgPSBmYWxzZTtcblxuICAgIHRoaXMuY2Iub25IdWRVcGRhdGUoKTtcbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlUGxheWVyKHA6IFBsYXllckFjdG9yLCBpbnA6IElucHV0U3RhdGUsIGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAoIXAuYWxpdmUpIHtcbiAgICAgIHAucmVzcGF3blRpbWVyIC09IGR0O1xuICAgICAgaWYgKHAucmVzcGF3blRpbWVyIDw9IDApIHtcbiAgICAgICAgdGhpcy5yZXNwYXduUGxheWVyKHApO1xuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGlmIChwLmludnVsblRpbWVyID4gMCkgcC5pbnZ1bG5UaW1lciAtPSBkdDtcbiAgICBpZiAocC5ncm91bmRlZCkgcC5jb3lvdGVUaW1lciA9IDAuMTI7XG4gICAgZWxzZSBwLmNveW90ZVRpbWVyID0gTWF0aC5tYXgoMCwgcC5jb3lvdGVUaW1lciAtIGR0KTtcblxuICAgIGlmIChpbnAuanVtcEp1c3RQcmVzc2VkKSBwLmp1bXBCdWZmZXIgPSAwLjE0O1xuICAgIGVsc2UgcC5qdW1wQnVmZmVyID0gTWF0aC5tYXgoMCwgcC5qdW1wQnVmZmVyIC0gZHQpO1xuXG4gICAgLy8gU2xpZGUgLyBjcm91Y2ggbG9naWNcbiAgICBpZiAoaW5wLnNsaWRlICYmIHAuZ3JvdW5kZWQgJiYgIXAuc2xpZGluZyAmJiBwLnNsaWRlVGltZXIgPD0gMCkge1xuICAgICAgcC5zbGlkaW5nID0gdHJ1ZTtcbiAgICAgIHAuc2xpZGVUaW1lciA9IDAuNTU7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlTbGlkZSgpO1xuICAgIH1cbiAgICBpZiAocC5zbGlkaW5nKSB7XG4gICAgICBwLnNsaWRlVGltZXIgLT0gZHQ7XG4gICAgICBpZiAocC5zbGlkZVRpbWVyIDw9IDAgfHwgKCFpbnAuc2xpZGUgJiYgcC5zbGlkZVRpbWVyIDwgMC4yKSkge1xuICAgICAgICBwLnNsaWRpbmcgPSBmYWxzZTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBIb3Jpem9udGFsIG1vdmVtZW50XG4gICAgY29uc3QgbGVuID0gTWF0aC5oeXBvdChpbnAubW92ZVgsIGlucC5tb3ZlWik7XG4gICAgY29uc3QgbnggPSBsZW4gPiAwLjAxID8gaW5wLm1vdmVYIC8gTWF0aC5tYXgoMSwgbGVuKSA6IDA7XG4gICAgY29uc3QgbnogPSBsZW4gPiAwLjAxID8gaW5wLm1vdmVaIC8gTWF0aC5tYXgoMSwgbGVuKSA6IDA7XG4gICAgY29uc3QgdGFyZ2V0U3BlZWQgPSBwLnNsaWRpbmcgPyBTTElERV9TUEVFRCA6IGlucC5ydW4gPyBSVU5fU1BFRUQgOiBXQUxLX1NQRUVEO1xuXG4gICAgY29uc3QgYWNjZWwgPSBwLmdyb3VuZGVkID8gMTggOiAxMDtcbiAgICBwLnZ4ICs9IChueCAqIHRhcmdldFNwZWVkIC0gcC52eCkgKiBNYXRoLm1pbigxLCBhY2NlbCAqIGR0KTtcbiAgICBwLnZ6ICs9IChueiAqIHRhcmdldFNwZWVkIC0gcC52eikgKiBNYXRoLm1pbigxLCBhY2NlbCAqIGR0KTtcblxuICAgIGlmIChwLmlkID09PSAncDEnICYmIE1hdGguYWJzKG54KSA+IDAuMjUpIHtcbiAgICAgIHRoaXMuZG9kZ2VCaWFzU3VtID0gdGhpcy5kb2RnZUJpYXNTdW0gKiAwLjk4ICsgbnggKiAwLjI7XG4gICAgfVxuXG4gICAgLy8gSnVtcFxuICAgIGlmIChwLmp1bXBCdWZmZXIgPiAwICYmIHAuY295b3RlVGltZXIgPiAwKSB7XG4gICAgICBwLnZ5ID0gSlVNUF9WRUw7XG4gICAgICBwLmdyb3VuZGVkID0gZmFsc2U7XG4gICAgICBwLmNveW90ZVRpbWVyID0gMDtcbiAgICAgIHAuanVtcEJ1ZmZlciA9IDA7XG4gICAgICBwLnNsaWRpbmcgPSBmYWxzZTtcbiAgICAgIHRoaXMuc291bmQucGxheUp1bXAoKTtcbiAgICB9XG5cbiAgICAvLyBHcmF2aXR5XG4gICAgcC52eSArPSBHUkFWSVRZICogZHQ7XG5cbiAgICBjb25zdCBwcmV2WSA9IHAueTtcbiAgICBwLnggKz0gcC52eCAqIGR0O1xuICAgIHAueiArPSBwLnZ6ICogZHQ7XG4gICAgcC55ICs9IHAudnkgKiBkdDtcblxuICAgIC8vIFBsYXRmb3JtICYgV2FsbCBDb2xsaXNpb25zXG4gICAgbGV0IGxhbmRlZCA9IGZhbHNlO1xuICAgIGNvbnN0IHJhZGl1cyA9IDAuMzY7XG4gICAgY29uc3QgaGVpZ2h0ID0gcC5zbGlkaW5nID8gMC45NSA6IDEuNzI7XG5cbiAgICBmb3IgKGNvbnN0IHJwIG9mIHRoaXMucGxhdGZvcm1zKSB7XG4gICAgICBpZiAoIXJwLmFjdGl2ZSkgY29udGludWU7XG4gICAgICBjb25zdCBkID0gcnAuZGVmO1xuICAgICAgY29uc3QgbWluWCA9IGQueCAtIGQudyAqIDAuNSAtIHJhZGl1cztcbiAgICAgIGNvbnN0IG1heFggPSBkLnggKyBkLncgKiAwLjUgKyByYWRpdXM7XG4gICAgICBjb25zdCBtaW5aID0gZC56IC0gZC5kICogMC41IC0gcmFkaXVzO1xuICAgICAgY29uc3QgbWF4WiA9IGQueiArIGQuZCAqIDAuNSArIHJhZGl1cztcbiAgICAgIGNvbnN0IHRvcFkgPSBycC5tZXNoLnBvc2l0aW9uLnkgKyBkLmggKiAwLjU7XG4gICAgICBjb25zdCBib3RZID0gcnAubWVzaC5wb3NpdGlvbi55IC0gZC5oICogMC41O1xuXG4gICAgICBpZiAocC54ID49IG1pblggJiYgcC54IDw9IG1heFggJiYgcC56ID49IG1pblogJiYgcC56IDw9IG1heFopIHtcbiAgICAgICAgaWYgKGQua2luZCA9PT0gJ3dhbGwnKSB7XG4gICAgICAgICAgaWYgKHAueSArIGhlaWdodCA+IGJvdFkgJiYgcC55IDwgdG9wWSkge1xuICAgICAgICAgICAgLy8gUHVzaCBvdXQgYWxvbmcgc2hhbGxvd2VzdCBob3Jpem9udGFsIGF4aXNcbiAgICAgICAgICAgIGNvbnN0IGR4TCA9IE1hdGguYWJzKHAueCAtIG1pblgpO1xuICAgICAgICAgICAgY29uc3QgZHhSID0gTWF0aC5hYnMobWF4WCAtIHAueCk7XG4gICAgICAgICAgICBjb25zdCBkekYgPSBNYXRoLmFicyhwLnogLSBtaW5aKTtcbiAgICAgICAgICAgIGNvbnN0IGR6QiA9IE1hdGguYWJzKG1heFogLSBwLnopO1xuICAgICAgICAgICAgY29uc3QgbSA9IE1hdGgubWluKGR4TCwgZHhSLCBkekYsIGR6Qik7XG4gICAgICAgICAgICBpZiAobSA9PT0gZHhMKSBwLnggPSBtaW5YO1xuICAgICAgICAgICAgZWxzZSBpZiAobSA9PT0gZHhSKSBwLnggPSBtYXhYO1xuICAgICAgICAgICAgZWxzZSBpZiAobSA9PT0gZHpGKSBwLnogPSBtaW5aO1xuICAgICAgICAgICAgZWxzZSBwLnogPSBtYXhaO1xuICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAvLyBGbG9vciBsYW5kaW5nIGNoZWNrXG4gICAgICAgICAgaWYgKHAudnkgPD0gMCAmJiBwcmV2WSA+PSB0b3BZIC0gMC4zMiAmJiBwLnkgPD0gdG9wWSArIDAuMDgpIHtcbiAgICAgICAgICAgIHAueSA9IHRvcFk7XG4gICAgICAgICAgICBwLnZ5ID0gMDtcbiAgICAgICAgICAgIGxhbmRlZCA9IHRydWU7XG5cbiAgICAgICAgICAgIC8vIFRyaWdnZXIgdHJhcCBmbG9vcnMhXG4gICAgICAgICAgICBpZiAoKGQua2luZCA9PT0gJ2NvbGxhcHNpbmcnIHx8IGQua2luZCA9PT0gJ2Zha2UnIHx8IGQua2luZCA9PT0gJ3BpdGZhbGwnKSAmJiAhcnAudHJpZ2dlcmVkKSB7XG4gICAgICAgICAgICAgIHJwLnRyaWdnZXJlZCA9IHRydWU7XG4gICAgICAgICAgICAgIHJwLnRpbWVyID0gZC5raW5kID09PSAnZmFrZScgPyAwLjIyIDogZC5raW5kID09PSAncGl0ZmFsbCcgPyAwLjE2IDogMC40ODtcbiAgICAgICAgICAgICAgdGhpcy5zb3VuZC5wbGF5VHJhcFRyaWdnZXIoKTtcbiAgICAgICAgICAgICAgaWYgKGQua2luZCA9PT0gJ2Zha2UnKSB0aGlzLmNiLm9uQWxlcnQoJ0ZBS0UgUExBVEZPUk0hIEpVTVAhJywgJyNmNTllMGInKTtcbiAgICAgICAgICAgICAgZWxzZSBpZiAoZC5raW5kID09PSAncGl0ZmFsbCcpIHRoaXMuY2Iub25BbGVydCgnUElURkFMTCBUUkFQRE9PUiEnLCAnI2ZmNDUzYScpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIHAuZ3JvdW5kZWQgPSBsYW5kZWQ7XG5cbiAgICAvLyBGYWxsIGludG8gYWJ5c3NcbiAgICBpZiAocC55IDwgLTcuNSkge1xuICAgICAgdGhpcy5raWxsUGxheWVyKHAsICdGRUxMIElOVE8gVEhFIEFCWVNTJyk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gRmFjaW5nIHJvdGF0aW9uICYgcHJvY2VkdXJhbCBhcnRpY3VsYXRlZCByaWcgYW5pbWF0aW9uXG4gICAgY29uc3QgaG9yaXpTcGVlZCA9IE1hdGguaHlwb3QocC52eCwgcC52eik7XG4gICAgaWYgKGhvcml6U3BlZWQgPiAwLjM1KSB7XG4gICAgICAvLyBBZHZlbnR1cmVyIGZhY2VzIC1aIGluIGxvY2FsIGdsVEYgc3BhY2VcbiAgICAgIGNvbnN0IGRlc2lyZWRZYXcgPSBNYXRoLmF0YW4yKC1wLnZ4LCAtcC52eik7XG4gICAgICBsZXQgZGlmZllhdyA9IGRlc2lyZWRZYXcgLSBwLnlhdztcbiAgICAgIHdoaWxlIChkaWZmWWF3ID4gTWF0aC5QSSkgZGlmZllhdyAtPSBNYXRoLlBJICogMjtcbiAgICAgIHdoaWxlIChkaWZmWWF3IDwgLU1hdGguUEkpIGRpZmZZYXcgKz0gTWF0aC5QSSAqIDI7XG4gICAgICBwLnlhdyArPSBkaWZmWWF3ICogTWF0aC5taW4oMSwgMTQgKiBkdCk7XG4gICAgICBpZiAocC5ncm91bmRlZCAmJiAhcC5zbGlkaW5nICYmIHAuaWQgPT09ICdwMScpIHtcbiAgICAgICAgdGhpcy5zb3VuZC5wbGF5Rm9vdHN0ZXAoaW5wLnJ1bik7XG4gICAgICB9XG4gICAgfVxuXG4gICAgcC5ncm91cC5wb3NpdGlvbi5zZXQocC54LCBwLnksIHAueik7XG4gICAgcC5ncm91cC5yb3RhdGlvbi55ID0gcC55YXc7XG5cbiAgICAvLyBTbGlkZSBjcm91Y2ggdmlzdWFsIHRpbHQgdnMgdXByaWdodCBydW5cbiAgICBpZiAocC5zbGlkaW5nKSB7XG4gICAgICBwLmdyb3VwLnJvdGF0aW9uLnggPSAwLjY1O1xuICAgICAgcC5ncm91cC5zY2FsZS5zZXQoMS4wNiwgMC42NSwgMS4wNik7XG4gICAgfSBlbHNlIHtcbiAgICAgIHAuZ3JvdXAucm90YXRpb24ueCA9IDA7XG4gICAgICBwLmdyb3VwLnNjYWxlLnNldCgxLCAxLCAxKTtcbiAgICB9XG5cbiAgICBwLmFuaW1QaGFzZSArPSBkdCAqIChob3JpelNwZWVkID4gMC40ID8gKGlucC5ydW4gPyAxNCA6IDEwKSA6IDIuNSk7XG4gICAgY29uc3Qgc3dpbmcgPSBwLmdyb3VuZGVkID8gTWF0aC5taW4oMC44NSwgaG9yaXpTcGVlZCAqIDAuMDg1KSAqIE1hdGguc2luKHAuYW5pbVBoYXNlKSA6IDAuNTU7XG4gICAgaWYgKHAubGVmdExlZykgcC5sZWZ0TGVnLnJvdGF0aW9uLnggPSBzd2luZztcbiAgICBpZiAocC5yaWdodExlZykgcC5yaWdodExlZy5yb3RhdGlvbi54ID0gLXN3aW5nO1xuICAgIGlmIChwLmxlZnRBcm0pIHAubGVmdEFybS5yb3RhdGlvbi54ID0gLXN3aW5nICogMC45O1xuICAgIGlmIChwLnJpZ2h0QXJtKSBwLnJpZ2h0QXJtLnJvdGF0aW9uLnggPSBzd2luZyAqIDAuOTtcblxuICAgIC8vIENvbnRhY3Qgc2hhZG93IGZvbGxvd3MgcGxheWVyIG9uIG5lYXJlc3QgZmxvb3JcbiAgICBwLnNoYWRvd0RlY2FsLnBvc2l0aW9uLnNldChwLngsIE1hdGgubWF4KDAuMDMsIHAueSAqIDAuMCArIDAuMDMpLCBwLnopO1xuICAgIHAuc2hhZG93RGVjYWwudmlzaWJsZSA9IHAuZ3JvdW5kZWQgJiYgcC5hbGl2ZTtcbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlUGxhdGZvcm1zKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBmb3IgKGNvbnN0IHJwIG9mIHRoaXMucGxhdGZvcm1zKSB7XG4gICAgICBpZiAoIXJwLnRyaWdnZXJlZCkgY29udGludWU7XG4gICAgICBycC50aW1lciAtPSBkdDtcbiAgICAgIGlmIChycC5hY3RpdmUpIHtcbiAgICAgICAgLy8gU2hha2Ugd2FybmluZyBiZWZvcmUgZHJvcHBpbmdcbiAgICAgICAgcnAubWVzaC5wb3NpdGlvbi54ID0gcnAuZGVmLnggKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjE0O1xuICAgICAgICBpZiAocnAudGltZXIgPD0gMCkge1xuICAgICAgICAgIHJwLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIHJwLnRpbWVyID0gMi42OyAvLyBSZXNwYXduIGFmdGVyIDIuNnMgc28gY2hlY2twb2ludHMgc3RheSBmYWlyXG4gICAgICAgICAgdGhpcy5zcGF3bkJ1cnN0KHJwLmRlZi54LCBycC5iYXNlWSArIDAuNCwgcnAuZGVmLnosIDB4OTRhM2I4LCAxMCk7XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHJwLm1lc2gucG9zaXRpb24ueSAtPSAxNCAqIGR0O1xuICAgICAgICBpZiAocnAudGltZXIgPD0gMCkge1xuICAgICAgICAgIHJwLmFjdGl2ZSA9IHRydWU7XG4gICAgICAgICAgcnAudHJpZ2dlcmVkID0gZmFsc2U7XG4gICAgICAgICAgcnAubWVzaC5wb3NpdGlvbi5zZXQocnAuZGVmLngsIHJwLmJhc2VZLCBycC5kZWYueik7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZVRyYXBzKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBsZXQgcHJvbXB0VGV4dDogc3RyaW5nIHwgbnVsbCA9IG51bGw7XG4gICAgY29uc3QgcGxheWVycyA9IHRoaXMucDIgPyBbdGhpcy5wMSwgdGhpcy5wMl0gOiBbdGhpcy5wMV07XG5cbiAgICBmb3IgKGNvbnN0IHQgb2YgdGhpcy50cmFwcykge1xuICAgICAgaWYgKCF0LmFjdGl2ZSkgY29udGludWU7XG4gICAgICB0LnBoYXNlICs9IGR0ICogdC5zcGVlZDtcblxuICAgICAgaWYgKHQudHlwZSA9PT0gJ3N3aW5naW5nX2JsYWRlJyAmJiB0LmhhemFyZE1lc2gpIHtcbiAgICAgICAgY29uc3QgYW5nbGUgPSBNYXRoLnNpbih0LnBoYXNlKSAqIDEuMDU7XG4gICAgICAgIHQuaGF6YXJkTWVzaC5yb3RhdGlvbi56ID0gYW5nbGU7XG4gICAgICAgIGNvbnN0IGJsYWRlWCA9IHQueCArIE1hdGguc2luKGFuZ2xlKSAqIDMuOTU7XG4gICAgICAgIGNvbnN0IGJsYWRlWSA9IHQueSAtIE1hdGguY29zKGFuZ2xlKSAqIDMuOTU7XG4gICAgICAgIGZvciAoY29uc3QgcCBvZiBwbGF5ZXJzKSB7XG4gICAgICAgICAgaWYgKCFwLmFsaXZlIHx8IHAuaW52dWxuVGltZXIgPiAwKSBjb250aW51ZTtcbiAgICAgICAgICBjb25zdCBwVG9wID0gcC55ICsgKHAuc2xpZGluZyA/IDAuOSA6IDEuNyk7XG4gICAgICAgICAgaWYgKE1hdGguYWJzKHAueiAtIHQueikgPCAwLjcgJiYgTWF0aC5hYnMocC54IC0gYmxhZGVYKSA8IDEuMTUgJiYgcFRvcCA+IGJsYWRlWSAtIDAuMzUgJiYgcC55IDwgYmxhZGVZICsgMC40NSkge1xuICAgICAgICAgICAgdGhpcy5raWxsUGxheWVyKHAsICdTTElDRUQgQlkgU1dJTkdJTkcgQkxBREUnKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSBpZiAodC50eXBlID09PSAnaGlkZGVuX3NwaWtlcycgJiYgdC5oYXphcmRNZXNoKSB7XG4gICAgICAgIGNvbnN0IHVwID0gTWF0aC5zaW4odC5waGFzZSkgPiAwLjI1O1xuICAgICAgICBjb25zdCB0YXJnZXRZID0gdXAgPyAwLjAgOiAtMC45MjtcbiAgICAgICAgdC5oYXphcmRNZXNoLnBvc2l0aW9uLnkgKz0gKHRhcmdldFkgLSB0LmhhemFyZE1lc2gucG9zaXRpb24ueSkgKiBNYXRoLm1pbigxLCAxOCAqIGR0KTtcbiAgICAgICAgaWYgKHQuaGF6YXJkTWVzaC5wb3NpdGlvbi55ID4gLTAuMjgpIHtcbiAgICAgICAgICBmb3IgKGNvbnN0IHAgb2YgcGxheWVycykge1xuICAgICAgICAgICAgaWYgKCFwLmFsaXZlIHx8IHAuaW52dWxuVGltZXIgPiAwKSBjb250aW51ZTtcbiAgICAgICAgICAgIGlmIChNYXRoLmFicyhwLnggLSB0LngpIDwgdC53ICogMC40OCAmJiBNYXRoLmFicyhwLnogLSB0LnopIDwgdC5kICogMC40OCAmJiBwLnkgPCAwLjg1KSB7XG4gICAgICAgICAgICAgIHRoaXMua2lsbFBsYXllcihwLCAnSU1QQUxFRCBCWSBISURERU4gU1BJS0VTJyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9IGVsc2UgaWYgKHQudHlwZSA9PT0gJ2V4cGxvZGluZ19iYXJyZWwnKSB7XG4gICAgICAgIGZvciAoY29uc3QgcCBvZiBwbGF5ZXJzKSB7XG4gICAgICAgICAgaWYgKCFwLmFsaXZlKSBjb250aW51ZTtcbiAgICAgICAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdChwLnggLSB0LngsIHAueiAtIHQueik7XG4gICAgICAgICAgaWYgKCF0LnRyaWdnZXJlZCAmJiBkaXN0IDwgMy40KSB7XG4gICAgICAgICAgICB0LnRyaWdnZXJlZCA9IHRydWU7XG4gICAgICAgICAgICB0LnRpbWVyID0gMC43MjtcbiAgICAgICAgICAgIHRoaXMuc291bmQucGxheVRyYXBUcmlnZ2VyKCk7XG4gICAgICAgICAgICB0aGlzLmNiLm9uQWxlcnQoJ0VYUExPU0lWRSBCQVJSRUwgSUdOSVRFRCEnLCAnI2ZmOTUwMCcpO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBpZiAodC50cmlnZ2VyZWQpIHtcbiAgICAgICAgICB0LnRpbWVyIC09IGR0O1xuICAgICAgICAgIGNvbnN0IHB1bHNlID0gMSArIE1hdGguc2luKHQudGltZXIgKiAzMikgKiAwLjE0O1xuICAgICAgICAgIHQuZ3JvdXAuc2NhbGUuc2V0KHB1bHNlLCBwdWxzZSwgcHVsc2UpO1xuICAgICAgICAgIGlmICh0LnRpbWVyIDw9IDApIHtcbiAgICAgICAgICAgIHQuYWN0aXZlID0gZmFsc2U7XG4gICAgICAgICAgICB0Lmdyb3VwLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgICAgIHRoaXMuc291bmQucGxheUV4cGxvc2lvbigpO1xuICAgICAgICAgICAgdGhpcy5jYW1TaGFrZSA9IE1hdGgubWF4KHRoaXMuY2FtU2hha2UsIDAuNTUpO1xuICAgICAgICAgICAgdGhpcy5jYi5vblNjcmVlbkZsYXNoKCdyZ2JhKDI1NSwgMTEwLCAzMCwgMC40NSknLCAyMjApO1xuICAgICAgICAgICAgdGhpcy5zcGF3bkJ1cnN0KHQueCwgMC44LCB0LnosIDB4ZmY1NTAwLCAxOCk7XG4gICAgICAgICAgICB0aGlzLnBvb2xlZExpZ2h0QS5wb3NpdGlvbi5zZXQodC54LCAxLjgsIHQueik7XG4gICAgICAgICAgICB0aGlzLnBvb2xlZExpZ2h0QS5jb2xvci5zZXRIZXgoMHhmZjY2MDApO1xuICAgICAgICAgICAgdGhpcy5wb29sZWRMaWdodEEuaW50ZW5zaXR5ID0gMTg7XG4gICAgICAgICAgICBmb3IgKGNvbnN0IHAgb2YgcGxheWVycykge1xuICAgICAgICAgICAgICBpZiAocC5hbGl2ZSAmJiBwLmludnVsblRpbWVyIDw9IDAgJiYgTWF0aC5oeXBvdChwLnggLSB0LngsIHAueiAtIHQueikgPCAzLjEpIHtcbiAgICAgICAgICAgICAgICB0aGlzLmtpbGxQbGF5ZXIocCwgJ0JMQVNURUQgQlkgRVhQTE9ESU5HIEJBUlJFTCcpO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9IGVsc2UgaWYgKHQudHlwZSA9PT0gJ3JvbGxpbmdfYm91bGRlcicpIHtcbiAgICAgICAgaWYgKCF0LnRyaWdnZXJlZCAmJiB0aGlzLnAxLnogPCB0LnRyaWdnZXJaKSB7XG4gICAgICAgICAgdC50cmlnZ2VyZWQgPSB0cnVlO1xuICAgICAgICAgIHRoaXMuc291bmQucGxheUhvcnJvclN0aW5nKCk7XG4gICAgICAgICAgdGhpcy5jYW1TaGFrZSA9IE1hdGgubWF4KHRoaXMuY2FtU2hha2UsIDAuMzUpO1xuICAgICAgICAgIHRoaXMuY2Iub25BbGVydCgnR0lBTlQgQk9VTERFUiBJTkNPTUlORyEnLCAnI2ZmNDUzYScpO1xuICAgICAgICB9XG4gICAgICAgIGlmICh0LnRyaWdnZXJlZCkge1xuICAgICAgICAgIHQueiArPSB0LnNwZWVkICogZHQ7IC8vIFJvbGxzIHRvd2FyZCArWiAodG93YXJkIHBsYXllcilcbiAgICAgICAgICB0Lmdyb3VwLnBvc2l0aW9uLnogPSB0Lno7XG4gICAgICAgICAgaWYgKHQuaGF6YXJkTWVzaCkgdC5oYXphcmRNZXNoLnJvdGF0aW9uLnggKz0gdC5zcGVlZCAqIDAuNyAqIGR0O1xuICAgICAgICAgIGZvciAoY29uc3QgcCBvZiBwbGF5ZXJzKSB7XG4gICAgICAgICAgICBpZiAoIXAuYWxpdmUgfHwgcC5pbnZ1bG5UaW1lciA+IDApIGNvbnRpbnVlO1xuICAgICAgICAgICAgaWYgKE1hdGguaHlwb3QocC54IC0gdC54LCBwLnogLSB0LnopIDwgMS41NSAmJiBwLnkgPCAyLjIpIHtcbiAgICAgICAgICAgICAgdGhpcy5raWxsUGxheWVyKHAsICdDUlVTSEVEIEJZIFJPTExJTkcgQk9VTERFUicpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgICBpZiAodC56ID4gdGhpcy5hY3RpdmVSZXNwYXduLnogKyAyNCkge1xuICAgICAgICAgICAgLy8gUmVzZXQgYm91bGRlciBiYWNrIGZvciByZXBsYXlhYmlsaXR5IG9uIHJlc3Bhd25cbiAgICAgICAgICAgIHQueiA9IHQudHJpZ2dlclogLSAxODtcbiAgICAgICAgICAgIHQuZ3JvdXAucG9zaXRpb24ueiA9IHQuejtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSBpZiAodC50eXBlID09PSAnZmFrZV9jaGVzdCcgJiYgIXQub3BlbmVkKSB7XG4gICAgICAgIGNvbnN0IGRpc3QgPSBNYXRoLmh5cG90KHRoaXMucDEueCAtIHQueCwgdGhpcy5wMS56IC0gdC56KTtcbiAgICAgICAgaWYgKGRpc3QgPCAyLjMpIHtcbiAgICAgICAgICBwcm9tcHRUZXh0ID0gJ1tFXSBPUEVOIENIRVNUIChSSVNLISknO1xuICAgICAgICAgIGlmICh0aGlzLnAxSW5wdXQuaW50ZXJhY3RKdXN0UHJlc3NlZCkge1xuICAgICAgICAgICAgdC5vcGVuZWQgPSB0cnVlO1xuICAgICAgICAgICAgaWYgKHQubGlkUGl2b3QpIHQubGlkUGl2b3Qucm90YXRpb24ueCA9IC0xLjM1O1xuICAgICAgICAgICAgaWYgKHQuaXNSZXdhcmQpIHtcbiAgICAgICAgICAgICAgdGhpcy5zb3VuZC5wbGF5Q29pbih0cnVlKTtcbiAgICAgICAgICAgICAgdGhpcy5ydW5Db2lucyArPSAxNTtcbiAgICAgICAgICAgICAgdGhpcy5jYi5vbkNvaW5Db2xsZWN0ZWQoMTUsIHRydWUpO1xuICAgICAgICAgICAgICB0aGlzLmNiLm9uQWxlcnQoJ1RSRUFTVVJFIEZPVU5EISArMTUgQ09JTlMhJywgJyM0YWRlODAnKTtcbiAgICAgICAgICAgICAgdGhpcy5zcGF3bkJ1cnN0KHQueCwgMC44LCB0LnosIDB4ZmJiZjI0LCAxNCk7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlFeHBsb3Npb24oKTtcbiAgICAgICAgICAgICAgdGhpcy5jYW1TaGFrZSA9IDAuNjtcbiAgICAgICAgICAgICAgdGhpcy5zcGF3bkJ1cnN0KHQueCwgMC44LCB0LnosIDB4ZmYyYTJhLCAxOCk7XG4gICAgICAgICAgICAgIHRoaXMuY2Iub25BbGVydCgnSVQgV0FTIEEgTUlNSUMgQk9NQiEnLCAnI2ZmM2IzMCcpO1xuICAgICAgICAgICAgICB0aGlzLmtpbGxQbGF5ZXIodGhpcy5wMSwgJ0FNQlVTSEVEIEJZIEZBS0UgVFJFQVNVUkUgQ0hFU1QnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSBpZiAodC50eXBlID09PSAnZmFsbGluZ19jZWlsaW5nJyAmJiB0LmhhemFyZE1lc2gpIHtcbiAgICAgICAgY29uc3QgY3ljbGUgPSAoTWF0aC5zaW4odC5waGFzZSkgKyAxKSAqIDAuNTsgLy8gMC4uMVxuICAgICAgICBjb25zdCBzbGFiWSA9IDAuNjUgKyBNYXRoLnBvdyhjeWNsZSwgMC40NSkgKiAzLjg7XG4gICAgICAgIHQuZ3JvdXAucG9zaXRpb24ueSA9IHNsYWJZO1xuICAgICAgICBpZiAoc2xhYlkgPCAxLjQpIHtcbiAgICAgICAgICBmb3IgKGNvbnN0IHAgb2YgcGxheWVycykge1xuICAgICAgICAgICAgaWYgKCFwLmFsaXZlIHx8IHAuaW52dWxuVGltZXIgPiAwKSBjb250aW51ZTtcbiAgICAgICAgICAgIGlmIChNYXRoLmFicyhwLnggLSB0LngpIDwgdC53ICogMC40OCAmJiBNYXRoLmFicyhwLnogLSB0LnopIDwgdC5kICogMC40OCkge1xuICAgICAgICAgICAgICB0aGlzLmtpbGxQbGF5ZXIocCwgJ0NSVVNIRUQgQlkgRkFMTElORyBDRUlMSU5HJyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9IGVsc2UgaWYgKHQudHlwZSA9PT0gJ21vdmluZ193YWxsJykge1xuICAgICAgICBjb25zdCBvZmZzZXQgPSBNYXRoLnNpbih0LnBoYXNlKSAqIDIuMztcbiAgICAgICAgY29uc3QgY3VyWCA9IHQueCArIG9mZnNldDtcbiAgICAgICAgdC5ncm91cC5wb3NpdGlvbi54ID0gY3VyWDtcbiAgICAgICAgZm9yIChjb25zdCBwIG9mIHBsYXllcnMpIHtcbiAgICAgICAgICBpZiAoIXAuYWxpdmUgfHwgcC5pbnZ1bG5UaW1lciA+IDApIGNvbnRpbnVlO1xuICAgICAgICAgIGlmIChNYXRoLmFicyhwLnggLSBjdXJYKSA8IHQudyAqIDAuNTIgJiYgTWF0aC5hYnMocC56IC0gdC56KSA8IHQuZCAqIDAuNTIgJiYgcC55IDwgdC5oKSB7XG4gICAgICAgICAgICBwLnZ4ICs9IE1hdGguY29zKHQucGhhc2UpICogMTQgKiBkdDtcbiAgICAgICAgICAgIGlmIChNYXRoLmFicyhwLnggLSBjdXJYKSA8IHQudyAqIDAuMzUpIHtcbiAgICAgICAgICAgICAgdGhpcy5raWxsUGxheWVyKHAsICdTTUFTSEVEIEJZIE1PVklORyBXQUxMJyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9IGVsc2UgaWYgKHQudHlwZSA9PT0gJ2Rpc2FwcGVhcmluZ19kb29yJyAmJiB0LmhhemFyZE1lc2gpIHtcbiAgICAgICAgY29uc3Qgc29saWQgPSBNYXRoLnNpbih0LnBoYXNlKSA+IC0wLjE1O1xuICAgICAgICB0LmhhemFyZE1lc2gudmlzaWJsZSA9IHNvbGlkO1xuICAgICAgICBpZiAoc29saWQpIHtcbiAgICAgICAgICBmb3IgKGNvbnN0IHAgb2YgcGxheWVycykge1xuICAgICAgICAgICAgaWYgKCFwLmFsaXZlKSBjb250aW51ZTtcbiAgICAgICAgICAgIGlmIChNYXRoLmFicyhwLnogLSB0LnopIDwgMC42NSAmJiBNYXRoLmFicyhwLnggLSB0LngpIDwgdC53ICogMC41ICYmICFwLnNsaWRpbmcpIHtcbiAgICAgICAgICAgICAgLy8gUHVzaCBwbGF5ZXIgYmFjayB1bmxlc3MgdGhleSB3YWl0IGZvciBwaGFzZSBvciBzbGlkZSB1bmRlclxuICAgICAgICAgICAgICBwLnogPSBwLnogPiB0LnogPyB0LnogKyAwLjcyIDogdC56IC0gMC43MjtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBBbHNvIGNoZWNrIHB1enpsZSBjaGVja3BvaW50IHN3aXRjaGVzICYgYm9zcyBzd2l0Y2hlcyBmb3IgcHJvbXB0XG4gICAgZm9yIChjb25zdCBjcCBvZiB0aGlzLmNoZWNrcG9pbnRzKSB7XG4gICAgICBpZiAoY3AucmVxdWlyZXNTd2l0Y2ggJiYgIWNwLnN3aXRjaEFjdGl2YXRlZCAmJiBjcC5zd2l0Y2hQb3MpIHtcbiAgICAgICAgaWYgKE1hdGguaHlwb3QodGhpcy5wMS54IC0gY3Auc3dpdGNoUG9zLngsIHRoaXMucDEueiAtIGNwLnN3aXRjaFBvcy56KSA8IDIuMikge1xuICAgICAgICAgIHByb21wdFRleHQgPSAnW0VdIEFDVElWQVRFIENIRUNLUE9JTlQgU1dJVENIJztcbiAgICAgICAgICBpZiAodGhpcy5wMUlucHV0LmludGVyYWN0SnVzdFByZXNzZWQpIHtcbiAgICAgICAgICAgIGNwLnN3aXRjaEFjdGl2YXRlZCA9IHRydWU7XG4gICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlTd2l0Y2goKTtcbiAgICAgICAgICAgIGlmIChjcC5zd2l0Y2hNZXNoKSB7XG4gICAgICAgICAgICAgIChjcC5zd2l0Y2hNZXNoLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKS5jb2xvci5zZXRIZXgoMHg0YWRlODApO1xuICAgICAgICAgICAgICAoY3Auc3dpdGNoTWVzaC5tYXRlcmlhbCBhcyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCkuZW1pc3NpdmUuc2V0SGV4KDB4NGFkZTgwKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHRoaXMuY2Iub25BbGVydCgnQ0hFQ0tQT0lOVCBVTkxPQ0tFRCEgU1RFUCBPTiBCRUFDT04hJywgJyMzOGJkZjgnKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAodGhpcy5ib3NzICYmIHRoaXMuYm9zcy5ocCA+IDApIHtcbiAgICAgIGZvciAoY29uc3Qgc3cgb2YgdGhpcy5ib3NzLnN3aXRjaGVzKSB7XG4gICAgICAgIGlmIChzdy51c2VkKSBjb250aW51ZTtcbiAgICAgICAgaWYgKE1hdGguaHlwb3QodGhpcy5wMS54IC0gc3cueCwgdGhpcy5wMS56IC0gc3cueikgPCAyLjQpIHtcbiAgICAgICAgICBwcm9tcHRUZXh0ID0gJ1tFXSBPVkVSTE9BRCBCT1NTIENPUkUnO1xuICAgICAgICAgIGlmICh0aGlzLnAxSW5wdXQuaW50ZXJhY3RKdXN0UHJlc3NlZCkge1xuICAgICAgICAgICAgc3cudXNlZCA9IHRydWU7XG4gICAgICAgICAgICAoc3cubWVzaC5tYXRlcmlhbCBhcyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCkuY29sb3Iuc2V0SGV4KDB4MjJjNTVlKTtcbiAgICAgICAgICAgIChzdy5tZXNoLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKS5lbWlzc2l2ZS5zZXRIZXgoMHgyMmM1NWUpO1xuICAgICAgICAgICAgdGhpcy5ib3NzLmhwID0gTWF0aC5tYXgoMCwgdGhpcy5ib3NzLmhwIC0gMSk7XG4gICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlCb3NzSGl0KCk7XG4gICAgICAgICAgICB0aGlzLmNhbVNoYWtlID0gMC42NTtcbiAgICAgICAgICAgIHRoaXMuc3Bhd25CdXJzdCh0aGlzLmJvc3MueCwgMi4yLCB0aGlzLmJvc3MueiwgMHhmZjU1MDAsIDIyKTtcbiAgICAgICAgICAgIGlmICh0aGlzLmJvc3MuaHAgPD0gMCkge1xuICAgICAgICAgICAgICB0aGlzLmJvc3MuZ3JvdXAudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgICAgICB0aGlzLmJvc3MuYmVhbU1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgICAgICB0aGlzLmJvc3Mud2F2ZU1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgICAgICB0aGlzLmNiLm9uQWxlcnQoYCR7dGhpcy5ib3NzLm5hbWV9IERFRkVBVEVEISBFTlRFUiBUSEUgUE9SVEFMIWAsICcjNGFkZTgwJyk7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICB0aGlzLmNiLm9uQWxlcnQoYEJPU1MgQ09SRSBEQU1BR0VEISAke3RoaXMuYm9zcy5ocH0gTEVGVCFgLCAnI2ZiYmYyNCcpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIERlY2F5IHBvb2xlZCBwb2ludCBsaWdodHNcbiAgICBpZiAodGhpcy5wb29sZWRMaWdodEEuaW50ZW5zaXR5ID4gMC4wNSkge1xuICAgICAgdGhpcy5wb29sZWRMaWdodEEuaW50ZW5zaXR5ICo9IE1hdGgucG93KDAuMDgsIGR0KTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5wb29sZWRMaWdodEEuaW50ZW5zaXR5ID0gMDtcbiAgICB9XG4gICAgaWYgKHRoaXMucG9vbGVkTGlnaHRCLmludGVuc2l0eSA+IDAuMDUpIHtcbiAgICAgIHRoaXMucG9vbGVkTGlnaHRCLmludGVuc2l0eSAqPSBNYXRoLnBvdygwLjE4LCBkdCk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMucG9vbGVkTGlnaHRCLmludGVuc2l0eSA9IDA7XG4gICAgfVxuXG4gICAgdGhpcy5jYi5vbkludGVyYWN0UHJvbXB0KHByb21wdFRleHQpO1xuICB9XG5cbiAgcHJpdmF0ZSB1cGRhdGVFbmVtaWVzKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBwbGF5ZXJzID0gdGhpcy5wMiA/IFt0aGlzLnAxLCB0aGlzLnAyXSA6IFt0aGlzLnAxXTtcblxuICAgIGZvciAoY29uc3QgZSBvZiB0aGlzLmVuZW1pZXMpIHtcbiAgICAgIGlmIChlLmRvcm1hbnQpIGNvbnRpbnVlO1xuXG4gICAgICAvLyBBbWJ1c2hlciBzcGF3bnMgYmVoaW5kIHRoZSBwbGF5ZXIgb25jZSB0aGV5IHBhc3MgdHJpZ2dlclohXG4gICAgICBpZiAoZS50eXBlID09PSAnYW1idXNoZXInICYmICFlLnJldmVhbGVkKSB7XG4gICAgICAgIGlmICh0aGlzLnAxLnogPCBlLnRyaWdnZXJaIC0gMy41KSB7XG4gICAgICAgICAgZS5yZXZlYWxlZCA9IHRydWU7XG4gICAgICAgICAgZS5hY3RpdmUgPSB0cnVlO1xuICAgICAgICAgIGUueCA9IHRoaXMucDEueDtcbiAgICAgICAgICBlLnogPSB0aGlzLnAxLnogKyA1LjI7XG4gICAgICAgICAgZS5ncm91cC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlIb3Jyb3JTdGluZygpO1xuICAgICAgICAgIHRoaXMuY2Iub25BbGVydCgnQU1CVVNIIEJFSElORCBZT1UhJywgJyNmZjNiMzAnKTtcbiAgICAgICAgICB0aGlzLmNiLm9uU2NyZWVuRmxhc2goJ3JnYmEoMTgwLCAxNSwgMjUsIDAuMzUpJywgMTgwKTtcbiAgICAgICAgfVxuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cblxuICAgICAgaWYgKCFlLmFjdGl2ZSkgY29udGludWU7XG5cbiAgICAgIC8vIEZhaXIgdGVsZWdyYXBoIGRlbGF5IHdoZW4gbWF0ZXJpYWxpemVkIGJ5IGEgZmFrZSBjaGVja3BvaW50IG9yIGlsbHVzb3J5IHdhbGxcbiAgICAgIGlmIChlLndha2VEZWxheSA+IDApIHtcbiAgICAgICAgZS53YWtlRGVsYXkgLT0gZHQ7XG4gICAgICAgIGUuZ3JvdXAucG9zaXRpb24uc2V0KGUueCArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDAuMTIsIGUueSwgZS56KTtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG5cbiAgICAgIGUucGhhc2UgKz0gZHQgKiA0LjU7XG5cbiAgICAgIGNvbnN0IHRhcmdldCA9IHRoaXMucDE7XG4gICAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdCh0YXJnZXQueCAtIGUueCwgdGFyZ2V0LnogLSBlLnopO1xuXG4gICAgICBpZiAoZS50eXBlID09PSAnY2hhc2VyJyB8fCBlLnR5cGUgPT09ICdhbWJ1c2hlcicpIHtcbiAgICAgICAgaWYgKGRpc3QgPCAxMyAmJiB0YXJnZXQuYWxpdmUpIHtcbiAgICAgICAgICBjb25zdCBkeCA9IHRhcmdldC54IC0gZS54O1xuICAgICAgICAgIGNvbnN0IGR6ID0gdGFyZ2V0LnogLSBlLno7XG4gICAgICAgICAgY29uc3QgZCA9IE1hdGgubWF4KDAuMDEsIE1hdGguaHlwb3QoZHgsIGR6KSk7XG4gICAgICAgICAgZS54ICs9IChkeCAvIGQpICogZS5zcGVlZCAqIGR0O1xuICAgICAgICAgIGUueiArPSAoZHogLyBkKSAqIGUuc3BlZWQgKiBkdDtcbiAgICAgICAgICBlLmdyb3VwLnJvdGF0aW9uLnkgPSBNYXRoLmF0YW4yKC1keCwgLWR6KTtcbiAgICAgICAgfVxuICAgICAgfSBlbHNlIGlmIChlLnR5cGUgPT09ICdsZWFybmVyJykge1xuICAgICAgICAvLyBQcmVkaWN0cyBwbGF5ZXIncyBwcmVmZXJyZWQgZG9kZ2UgbGFuZSB1c2luZyBkb2RnZUJpYXNTdW0hXG4gICAgICAgIGlmIChkaXN0IDwgMTQgJiYgdGFyZ2V0LmFsaXZlKSB7XG4gICAgICAgICAgY29uc3QgcHJlZGljdGVkWCA9IHRhcmdldC54ICsgTWF0aC5zaWduKHRoaXMuZG9kZ2VCaWFzU3VtKSAqIDEuNDtcbiAgICAgICAgICBjb25zdCBkeCA9IHByZWRpY3RlZFggLSBlLng7XG4gICAgICAgICAgY29uc3QgZHogPSB0YXJnZXQueiAtIGUuejtcbiAgICAgICAgICBjb25zdCBkID0gTWF0aC5tYXgoMC4wMSwgTWF0aC5oeXBvdChkeCwgZHopKTtcbiAgICAgICAgICBlLnggKz0gKGR4IC8gZCkgKiAoZS5zcGVlZCAqIDAuOTIpICogZHQ7XG4gICAgICAgICAgZS56ICs9IChkeiAvIGQpICogKGUuc3BlZWQgKiAwLjkyKSAqIGR0O1xuICAgICAgICAgIGUuZ3JvdXAucm90YXRpb24ueSA9IE1hdGguYXRhbjIoLWR4LCAtZHopO1xuICAgICAgICB9XG4gICAgICB9IGVsc2UgaWYgKGUudHlwZSA9PT0gJ3N0YWxrZXInKSB7XG4gICAgICAgIC8vIFBhdHJvbHMgaG9yaXpvbnRhbGx5LCBsdW5nZXMgd2hlbiBjbG9zZVxuICAgICAgICBpZiAoZGlzdCA8IDYuNSAmJiB0YXJnZXQuYWxpdmUpIHtcbiAgICAgICAgICBjb25zdCBkeCA9IHRhcmdldC54IC0gZS54O1xuICAgICAgICAgIGNvbnN0IGR6ID0gdGFyZ2V0LnogLSBlLno7XG4gICAgICAgICAgY29uc3QgZCA9IE1hdGgubWF4KDAuMDEsIE1hdGguaHlwb3QoZHgsIGR6KSk7XG4gICAgICAgICAgZS54ICs9IChkeCAvIGQpICogKGUuc3BlZWQgKiAxLjE1KSAqIGR0O1xuICAgICAgICAgIGUueiArPSAoZHogLyBkKSAqIChlLnNwZWVkICogMS4xNSkgKiBkdDtcbiAgICAgICAgICBlLmdyb3VwLnJvdGF0aW9uLnkgPSBNYXRoLmF0YW4yKC1keCwgLWR6KTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICBlLnggPSBlLmhvbWVYICsgTWF0aC5zaW4oZS5waGFzZSAqIDAuNSkgKiBlLnBhdHJvbFdpZHRoO1xuICAgICAgICAgIGUuZ3JvdXAucm90YXRpb24ueSA9IE1hdGguY29zKGUucGhhc2UgKiAwLjUpID4gMCA/IC1NYXRoLlBJICogMC41IDogTWF0aC5QSSAqIDAuNTtcbiAgICAgICAgfVxuICAgICAgfSBlbHNlIGlmIChlLnR5cGUgPT09ICdtaW1pYycpIHtcbiAgICAgICAgLy8gU3RheXMgc3RpbGwgdW50aWwgcGxheWVyIGdldHMgd2l0aGluIDQuNW0sIHRoZW4gY2hhcmdlcyFcbiAgICAgICAgaWYgKGRpc3QgPCA0LjggJiYgdGFyZ2V0LmFsaXZlKSB7XG4gICAgICAgICAgY29uc3QgZHggPSB0YXJnZXQueCAtIGUueDtcbiAgICAgICAgICBjb25zdCBkeiA9IHRhcmdldC56IC0gZS56O1xuICAgICAgICAgIGNvbnN0IGQgPSBNYXRoLm1heCgwLjAxLCBNYXRoLmh5cG90KGR4LCBkeikpO1xuICAgICAgICAgIGUueCArPSAoZHggLyBkKSAqIChlLnNwZWVkICogMS4yNSkgKiBkdDtcbiAgICAgICAgICBlLnogKz0gKGR6IC8gZCkgKiAoZS5zcGVlZCAqIDEuMjUpICogZHQ7XG4gICAgICAgICAgZS5ncm91cC5yb3RhdGlvbi55ID0gTWF0aC5hdGFuMigtZHgsIC1keik7XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgZS5ncm91cC5wb3NpdGlvbi5zZXQoZS54LCBlLnksIGUueik7XG4gICAgICBjb25zdCBzdyA9IE1hdGguc2luKGUucGhhc2UgKiAyKSAqIDAuNjU7XG4gICAgICBpZiAoZS5sZWZ0QXJtKSBlLmxlZnRBcm0ucm90YXRpb24ueCA9IHN3O1xuICAgICAgaWYgKGUucmlnaHRBcm0pIGUucmlnaHRBcm0ucm90YXRpb24ueCA9IC1zdztcbiAgICAgIGlmIChlLmxlZnRMZWcpIGUubGVmdExlZy5yb3RhdGlvbi54ID0gLXN3O1xuICAgICAgaWYgKGUucmlnaHRMZWcpIGUucmlnaHRMZWcucm90YXRpb24ueCA9IHN3O1xuXG4gICAgICBmb3IgKGNvbnN0IHAgb2YgcGxheWVycykge1xuICAgICAgICBpZiAoIXAuYWxpdmUgfHwgcC5pbnZ1bG5UaW1lciA+IDApIGNvbnRpbnVlO1xuICAgICAgICBpZiAoTWF0aC5oeXBvdChwLnggLSBlLngsIHAueiAtIGUueikgPCAwLjk1ICYmIHAueSA8IDEuNjUpIHtcbiAgICAgICAgICB0aGlzLmtpbGxQbGF5ZXIocCwgYENBVUdIVCBCWSAke2UudHlwZS50b1VwcGVyQ2FzZSgpfWApO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSB1cGRhdGVCb3NzKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBiID0gdGhpcy5ib3NzO1xuICAgIGlmICghYiB8fCBiLmhwIDw9IDApIHJldHVybjtcblxuICAgIGNvbnN0IGVucmFnZWQgPSA0IC0gYi5ocDsgLy8gMS4uM1xuICAgIGIuYmVhbUFuZ2xlICs9IGR0ICogKDAuOTUgKyBlbnJhZ2VkICogMC40Mik7XG4gICAgYi5iZWFtTWVzaC5yb3RhdGlvbi55ID0gYi5iZWFtQW5nbGU7XG4gICAgaWYgKGIubGVmdEFybSkgYi5sZWZ0QXJtLnJvdGF0aW9uLnggPSBNYXRoLnNpbih0aGlzLmVsYXBzZWQgKiAzKSAqIDAuNTtcbiAgICBpZiAoYi5yaWdodEFybSkgYi5yaWdodEFybS5yb3RhdGlvbi54ID0gLU1hdGguc2luKHRoaXMuZWxhcHNlZCAqIDMpICogMC41O1xuXG4gICAgLy8gU3dlZXBpbmcgYmVhbSBjb2xsaXNpb24gKGp1bXAgb3ZlciBvciBzbGlkZSB1bmRlciEpXG4gICAgY29uc3QgZHggPSB0aGlzLnAxLnggLSBiLng7XG4gICAgY29uc3QgZHogPSB0aGlzLnAxLnogLSBiLno7XG4gICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICBpZiAodGhpcy5wMS5hbGl2ZSAmJiB0aGlzLnAxLmludnVsblRpbWVyIDw9IDAgJiYgZGlzdCA8IDcuMiAmJiBkaXN0ID4gMS4yKSB7XG4gICAgICBjb25zdCBjb3MgPSBNYXRoLmNvcygtYi5iZWFtQW5nbGUpO1xuICAgICAgY29uc3Qgc2luID0gTWF0aC5zaW4oLWIuYmVhbUFuZ2xlKTtcbiAgICAgIGNvbnN0IGxvY2FsWiA9IE1hdGguYWJzKGR4ICogc2luICsgZHogKiBjb3MpO1xuICAgICAgaWYgKGxvY2FsWiA8IDAuNDggJiYgdGhpcy5wMS55IDwgMS4yNSAmJiAhdGhpcy5wMS5zbGlkaW5nKSB7XG4gICAgICAgIHRoaXMua2lsbFBsYXllcih0aGlzLnAxLCBgU0NPUkNIRUQgQlkgJHtiLm5hbWV9YCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gU2hvY2t3YXZlIHJpbmcgc2xhbVxuICAgIGIuYXR0YWNrVGltZXIgLT0gZHQ7XG4gICAgaWYgKGIuYXR0YWNrVGltZXIgPD0gMCAmJiAhYi53YXZlQWN0aXZlICYmIGRpc3QgPCAxOCkge1xuICAgICAgYi53YXZlQWN0aXZlID0gdHJ1ZTtcbiAgICAgIGIud2F2ZVJhZGl1cyA9IDEuMjtcbiAgICAgIGIud2F2ZU1lc2gudmlzaWJsZSA9IHRydWU7XG4gICAgICBiLmF0dGFja1RpbWVyID0gTWF0aC5tYXgoMi4yLCA0LjIgLSBlbnJhZ2VkICogMC42KTtcbiAgICAgIHRoaXMuY2FtU2hha2UgPSBNYXRoLm1heCh0aGlzLmNhbVNoYWtlLCAwLjM1KTtcbiAgICAgIHRoaXMuc291bmQucGxheVRyYXBUcmlnZ2VyKCk7XG4gICAgfVxuXG4gICAgaWYgKGIud2F2ZUFjdGl2ZSkge1xuICAgICAgYi53YXZlUmFkaXVzICs9IGR0ICogKDUuMiArIGVucmFnZWQgKiAxLjQpO1xuICAgICAgYi53YXZlTWVzaC5zY2FsZS5zZXQoYi53YXZlUmFkaXVzLCBiLndhdmVSYWRpdXMsIDEpO1xuICAgICAgaWYgKHRoaXMucDEuYWxpdmUgJiYgdGhpcy5wMS5pbnZ1bG5UaW1lciA8PSAwKSB7XG4gICAgICAgIGlmIChNYXRoLmFicyhkaXN0IC0gYi53YXZlUmFkaXVzKSA8IDAuNjUgJiYgdGhpcy5wMS55IDwgMC42NSkge1xuICAgICAgICAgIHRoaXMua2lsbFBsYXllcih0aGlzLnAxLCBgU0hPQ0tXQVZFIEZST00gJHtiLm5hbWV9YCk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIGlmIChiLndhdmVSYWRpdXMgPiAxMy41KSB7XG4gICAgICAgIGIud2F2ZUFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICBiLndhdmVNZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZUNoZWNrcG9pbnRzQW5kU3VycHJpc2VzKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICAvLyBSZWFsIENoZWNrcG9pbnRzXG4gICAgZm9yIChjb25zdCBjcCBvZiB0aGlzLmNoZWNrcG9pbnRzKSB7XG4gICAgICBpZiAoY3AuY3J5c3RhbE1lc2gpIGNwLmNyeXN0YWxNZXNoLnJvdGF0aW9uLnkgKz0gMC4wNDtcbiAgICAgIGlmIChjcC5hY3RpdmF0ZWQpIGNvbnRpbnVlO1xuICAgICAgaWYgKE1hdGguaHlwb3QodGhpcy5wMS54IC0gY3AueCwgdGhpcy5wMS56IC0gY3AueikgPCAyLjIpIHtcbiAgICAgICAgaWYgKCFjcC5zd2l0Y2hBY3RpdmF0ZWQpIHtcbiAgICAgICAgICB0aGlzLmNiLm9uQWxlcnQoJ0FDVElWQVRFIFRIRSBORUFSQlkgU1dJVENIIEZJUlNUIScsICcjZmJiZjI0Jyk7XG4gICAgICAgICAgY29udGludWU7XG4gICAgICAgIH1cbiAgICAgICAgY3AuYWN0aXZhdGVkID0gdHJ1ZTtcbiAgICAgICAgdGhpcy5hY3RpdmVDaGVja3BvaW50SWR4ID0gY3AuaW5kZXg7XG4gICAgICAgIHRoaXMuYWN0aXZlUmVzcGF3biA9IHsgeDogY3AueCwgeTogY3AueSArIDAuNCwgejogY3AueiArIDEuMCB9O1xuICAgICAgICB0aGlzLnNvdW5kLnBsYXlDaGVja3BvaW50KCk7XG4gICAgICAgIHRoaXMuc3Bhd25CdXJzdChjcC54LCAxLjUsIGNwLnosIDB4MzhiZGY4LCAxNik7XG4gICAgICAgIHRoaXMuY2Iub25BbGVydChgQ0hFQ0tQT0lOVCAke2NwLmluZGV4fSBBQ1RJVkFURUQhYCwgJyMzOGJkZjgnKTtcbiAgICAgICAgdGhpcy5wb29sZWRMaWdodEIuY29sb3Iuc2V0SGV4KDB4MzhiZGY4KTtcbiAgICAgICAgdGhpcy5wb29sZWRMaWdodEIucG9zaXRpb24uc2V0KGNwLngsIDIuMiwgY3Aueik7XG4gICAgICAgIHRoaXMucG9vbGVkTGlnaHRCLmludGVuc2l0eSA9IDEwO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFdvcmxkIDIgRmFrZSBDaGVja3BvaW50IEdsb3dzIChzdWJ0bGUgdW5jYW5ueSBmbGlja2VyIC0+IHNoYXR0ZXIgJiBzdXJwcmlzZSBvbiBhcHByb2FjaClcbiAgICBmb3IgKGNvbnN0IGZjcCBvZiB0aGlzLmZha2VDaGVja3BvaW50cykge1xuICAgICAgaWYgKGZjcC50cmlnZ2VyZWQpIGNvbnRpbnVlO1xuICAgICAgZmNwLmZsaWNrZXJQaGFzZSArPSBkdCAqIDYuNTtcblxuICAgICAgLy8gU3VidGxlIHVuY2FubnkgdGVsbDogZXJyYXRpYyBmbGlja2VyICYgc2xpZ2h0IGppdHRlcnkgY3J5c3RhbCByb3RhdGlvblxuICAgICAgY29uc3Qgaml0dGVyID0gTWF0aC5zaW4oZmNwLmZsaWNrZXJQaGFzZSAqIDIuNykgKiBNYXRoLnNpbihmY3AuZmxpY2tlclBoYXNlICogNi4xKTtcbiAgICAgIGNvbnN0IGZsaWNrZXJJbnRlbnNpdHkgPSAxLjI1ICsgaml0dGVyICogMC42NSArIChNYXRoLnNpbihmY3AuZmxpY2tlclBoYXNlICogMTMpID4gMC44NiA/IC0wLjc1IDogMCk7XG4gICAgICBpZiAoZmNwLmNyeXN0YWxNZXNoKSB7XG4gICAgICAgIGZjcC5jcnlzdGFsTWVzaC5yb3RhdGlvbi55ICs9IGR0ICogKDIuNiArIGppdHRlciAqIDEuMSk7XG4gICAgICB9XG4gICAgICBmb3IgKGNvbnN0IG0gb2YgZmNwLmVtaXNzaXZlTWF0cykge1xuICAgICAgICBtLmVtaXNzaXZlSW50ZW5zaXR5ID0gTWF0aC5tYXgoMC4yNSwgZmxpY2tlckludGVuc2l0eSk7XG4gICAgICB9XG4gICAgICBjb25zdCByaW5nU2NhbGUgPSAwLjk2ICsgTWF0aC5zaW4oZmNwLmZsaWNrZXJQaGFzZSAqIDEuOSkgKiAwLjA5O1xuICAgICAgZmNwLmhhbG9SaW5nLnNjYWxlLnNldChyaW5nU2NhbGUsIHJpbmdTY2FsZSwgMSk7XG5cbiAgICAgIGlmICh0aGlzLnAxLmFsaXZlICYmIE1hdGguaHlwb3QodGhpcy5wMS54IC0gZmNwLngsIHRoaXMucDEueiAtIGZjcC56KSA8IDIuMzUpIHtcbiAgICAgICAgZmNwLnRyaWdnZXJlZCA9IHRydWU7XG4gICAgICAgIGZjcC5ncm91cC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIGZjcC5oYWxvUmluZy52aXNpYmxlID0gZmFsc2U7XG5cbiAgICAgICAgdGhpcy5zb3VuZC5wbGF5TWlyYWdlU2hhdHRlcigpO1xuICAgICAgICB0aGlzLnNvdW5kLnRyaWdnZXJFZXJpZVNpbGVuY2UoMTMwMCk7XG4gICAgICAgIHRoaXMuY2FtU2hha2UgPSBNYXRoLm1heCh0aGlzLmNhbVNoYWtlLCAwLjUyKTtcbiAgICAgICAgY29uc3QgZmxhc2hSZ2JhID1cbiAgICAgICAgICBmY3AudGludCA9PT0gJ3Zpb2xldCcgPyAncmdiYSgxNDcsIDUxLCAyMzQsIDAuMzYpJyA6ICdyZ2JhKDEzMiwgMjA0LCAyMiwgMC4zMCknO1xuICAgICAgICBjb25zdCBib3JkZXJIZXggPSBmY3AudGludCA9PT0gJ3Zpb2xldCcgPyAnI2MwODRmYycgOiAnI2EzZTYzNSc7XG4gICAgICAgIHRoaXMuY2Iub25TY3JlZW5GbGFzaChmbGFzaFJnYmEsIDI0MCk7XG4gICAgICAgIHRoaXMuY2Iub25BbGVydChmY3AubWVzc2FnZSwgYm9yZGVySGV4KTtcblxuICAgICAgICB0aGlzLnBvb2xlZExpZ2h0Qi5jb2xvci5zZXRIZXgoZmNwLmJhc2VDb2xvckhleCk7XG4gICAgICAgIHRoaXMucG9vbGVkTGlnaHRCLnBvc2l0aW9uLnNldChmY3AueCwgMi4yLCBmY3Aueik7XG4gICAgICAgIHRoaXMucG9vbGVkTGlnaHRCLmludGVuc2l0eSA9IDE0O1xuXG4gICAgICAgIHRoaXMuc3Bhd25CdXJzdChmY3AueCwgMS40LCBmY3AueiwgZmNwLmJhc2VDb2xvckhleCwgMjApO1xuICAgICAgICB0aGlzLnNwYXduQnVyc3QoZmNwLngsIDEuMCwgZmNwLnosIDB4ZTJlOGYwLCAxMCk7XG5cbiAgICAgICAgLy8gRmFpciBsaW5rZWQgY29uc2VxdWVuY2UgKGFsd2F5cyB0ZWxlZ3JhcGhlZCB3aXRoIHRpbWUgdG8gcmVhY3QpXG4gICAgICAgIGlmIChmY3AubGlua2VkRW5lbXlJZCkge1xuICAgICAgICAgIGNvbnN0IGVuZW15ID0gdGhpcy5lbmVtaWVzLmZpbmQoKGUpID0+IGUuaWQgPT09IGZjcC5saW5rZWRFbmVteUlkKTtcbiAgICAgICAgICBpZiAoZW5lbXkpIHtcbiAgICAgICAgICAgIGVuZW15LmRvcm1hbnQgPSBmYWxzZTtcbiAgICAgICAgICAgIGVuZW15LnJldmVhbGVkID0gdHJ1ZTtcbiAgICAgICAgICAgIGVuZW15LmFjdGl2ZSA9IHRydWU7XG4gICAgICAgICAgICBlbmVteS53YWtlRGVsYXkgPSAwLjcyO1xuICAgICAgICAgICAgZW5lbXkuZ3JvdXAudmlzaWJsZSA9IHRydWU7XG4gICAgICAgICAgICB0aGlzLnNwYXduQnVyc3QoZW5lbXkueCwgMS4yLCBlbmVteS56LCBmY3AuYmFzZUNvbG9ySGV4LCAxNik7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGlmIChmY3AubGlua2VkVHJhcElkKSB7XG4gICAgICAgICAgY29uc3QgdHJhcCA9IHRoaXMudHJhcHMuZmluZCgodCkgPT4gdC5pZCA9PT0gZmNwLmxpbmtlZFRyYXBJZCk7XG4gICAgICAgICAgaWYgKHRyYXApIHtcbiAgICAgICAgICAgIHRyYXAuZG9ybWFudCA9IGZhbHNlO1xuICAgICAgICAgICAgdHJhcC5hY3RpdmUgPSB0cnVlO1xuICAgICAgICAgICAgdHJhcC5waGFzZSA9IC1NYXRoLlBJICogMC41O1xuICAgICAgICAgICAgdGhpcy5zcGF3bkJ1cnN0KHRyYXAueCwgMC4zNSwgdHJhcC56LCBmY3AuYmFzZUNvbG9ySGV4LCAxMCk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gV29ybGQgMiBJbGx1c29yeSBXYWxscyAoZGlzc29sdmluZyBmYWtlIGRlYWQtZW5kcyAmIHBhc3MtdGhyb3VnaCBzZWNyZXQgYWxjb3ZlIHdhbGxzKVxuICAgIGZvciAoY29uc3QgaXcgb2YgdGhpcy5pbGx1c29yeVdhbGxzKSB7XG4gICAgICBpdy5waGFzZSArPSBkdCAqIDMuMjtcbiAgICAgIGNvbnN0IGR4ID0gTWF0aC5tYXgoMCwgTWF0aC5hYnModGhpcy5wMS54IC0gaXcueCkgLSBpdy53ICogMC41KTtcbiAgICAgIGNvbnN0IGR6ID0gTWF0aC5tYXgoMCwgTWF0aC5hYnModGhpcy5wMS56IC0gaXcueikgLSBpdy5kICogMC41KTtcbiAgICAgIGNvbnN0IGVkZ2VEaXN0ID0gTWF0aC5oeXBvdChkeCwgZHopO1xuXG4gICAgICBpZiAoIWl3LnJldmVhbGVkKSB7XG4gICAgICAgIC8vIFN1YnRsZSBnaG9zdGx5IHNoaW1tZXIgaW5jcmVhc2VzIGFzIHRoZSBwbGF5ZXIgbmVhcnNcbiAgICAgICAgY29uc3QgcHJveGltaXR5ID0gTWF0aC5tYXgoMCwgMSAtIGVkZ2VEaXN0IC8gOS4wKTtcbiAgICAgICAgaXcubWF0ZXJpYWwuZW1pc3NpdmVJbnRlbnNpdHkgPSAwLjA4ICsgcHJveGltaXR5ICogMC4xNiArIE1hdGguc2luKGl3LnBoYXNlKSAqIDAuMDQ7XG4gICAgICAgIGl3LnRyaW1NYXRlcmlhbC5vcGFjaXR5ID0gMC4yMiArIHByb3hpbWl0eSAqIDAuMzQgKyBNYXRoLnNpbihpdy5waGFzZSAqIDEuNikgKiAwLjA4O1xuXG4gICAgICAgIGNvbnN0IHRyaWdnZXJEaXN0ID0gaXcuYmVoYXZpb3IgPT09ICdibG9ja2luZ19kaXNzb2x2ZScgPyA0LjIgOiAyLjg7XG4gICAgICAgIGlmICh0aGlzLnAxLmFsaXZlICYmIGVkZ2VEaXN0IDwgdHJpZ2dlckRpc3QpIHtcbiAgICAgICAgICBpdy5yZXZlYWxlZCA9IHRydWU7XG4gICAgICAgICAgdGhpcy5zb3VuZC5wbGF5SWxsdXNpb25EaXNzb2x2ZSgpO1xuICAgICAgICAgIHRoaXMuY2Iub25BbGVydChpdy5yZXZlYWxNZXNzYWdlLCAnIzVlZWFkNCcpO1xuICAgICAgICAgIGNvbnN0IGJ1cnN0Q29sb3IgPSBpdy5iZWhhdmlvciA9PT0gJ3Bhc3NfdGhyb3VnaCcgPyAweDVlZWFkNCA6IDB4YTc4YmZhO1xuICAgICAgICAgIHRoaXMuc3Bhd25CdXJzdChpdy54LCAxLjYsIGl3LnosIGJ1cnN0Q29sb3IsIDE4KTtcbiAgICAgICAgICB0aGlzLnNwYXduQnVyc3QoaXcueCwgMi4yLCBpdy56LCAweGNmZmFmZSwgMTApO1xuXG4gICAgICAgICAgaWYgKGl3LmJlaGF2aW9yID09PSAnYmxvY2tpbmdfZGlzc29sdmUnKSB7XG4gICAgICAgICAgICB0aGlzLmNiLm9uU2NyZWVuRmxhc2goJ3JnYmEoOTQsIDIzNCwgMjEyLCAwLjE4KScsIDE2MCk7XG4gICAgICAgICAgICB0aGlzLmNhbVNoYWtlID0gTWF0aC5tYXgodGhpcy5jYW1TaGFrZSwgMC4yKTtcbiAgICAgICAgICAgIGlmIChpdy5saW5rZWRFbmVteUlkKSB7XG4gICAgICAgICAgICAgIGNvbnN0IGVuZW15ID0gdGhpcy5lbmVtaWVzLmZpbmQoKGUpID0+IGUuaWQgPT09IGl3LmxpbmtlZEVuZW15SWQpO1xuICAgICAgICAgICAgICBpZiAoZW5lbXkpIHtcbiAgICAgICAgICAgICAgICBlbmVteS5kb3JtYW50ID0gZmFsc2U7XG4gICAgICAgICAgICAgICAgZW5lbXkucmV2ZWFsZWQgPSB0cnVlO1xuICAgICAgICAgICAgICAgIGVuZW15LmFjdGl2ZSA9IHRydWU7XG4gICAgICAgICAgICAgICAgZW5lbXkud2FrZURlbGF5ID0gMC42ODtcbiAgICAgICAgICAgICAgICBlbmVteS5ncm91cC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgICAgICAgICB0aGlzLnNwYXduQnVyc3QoZW5lbXkueCwgMS4yLCBlbmVteS56LCAweGE3OGJmYSwgMTQpO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9IGVsc2Uge1xuICAgICAgICAvLyBBbmltYXRlIGRpc3NvbHZlIG9yIHNwZWN0cmFsIHBhc3MtdGhyb3VnaCBmYWRlXG4gICAgICAgIGlmIChpdy5iZWhhdmlvciA9PT0gJ2Jsb2NraW5nX2Rpc3NvbHZlJykge1xuICAgICAgICAgIGlmIChpdy5kaXNzb2x2ZVByb2dyZXNzIDwgMSkge1xuICAgICAgICAgICAgaXcuZGlzc29sdmVQcm9ncmVzcyA9IE1hdGgubWluKDEsIGl3LmRpc3NvbHZlUHJvZ3Jlc3MgKyBkdCAqIDIuMik7XG4gICAgICAgICAgICBjb25zdCBhbHBoYSA9IE1hdGgubWF4KDAsIDEgLSBpdy5kaXNzb2x2ZVByb2dyZXNzKTtcbiAgICAgICAgICAgIGl3Lm1hdGVyaWFsLm9wYWNpdHkgPSBhbHBoYSAqIDAuOTY7XG4gICAgICAgICAgICBpdy5tYXRlcmlhbC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMjUgKyBpdy5kaXNzb2x2ZVByb2dyZXNzICogMS40O1xuICAgICAgICAgICAgaXcudHJpbU1hdGVyaWFsLm9wYWNpdHkgPSBhbHBoYSAqIDAuNTU7XG4gICAgICAgICAgICBpdy5tZXNoLnBvc2l0aW9uLnkgPSBpdy55ICsgaXcuZGlzc29sdmVQcm9ncmVzcyAqIDAuNzU7XG4gICAgICAgICAgICBpZiAoaXcuZGlzc29sdmVQcm9ncmVzcyA+PSAxKSB7XG4gICAgICAgICAgICAgIGl3Lm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgICAgICBpdy50cmltTWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIC8vIFBhc3MtdGhyb3VnaCBzZWNyZXQgd2FsbCBmYWRlcyB0byBnaG9zdGx5IHRyYW5zbHVjZW5jeSBzbyBwbGF5ZXIgd2Fsa3MgcmlnaHQgdGhyb3VnaFxuICAgICAgICAgIGNvbnN0IHRhcmdldE9wYWNpdHkgPSBlZGdlRGlzdCA8IDMuNCA/IDAuMTggOiAwLjM7XG4gICAgICAgICAgaXcubWF0ZXJpYWwub3BhY2l0eSArPSAodGFyZ2V0T3BhY2l0eSAtIGl3Lm1hdGVyaWFsLm9wYWNpdHkpICogTWF0aC5taW4oMSwgNyAqIGR0KTtcbiAgICAgICAgICBpdy5tYXRlcmlhbC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMzIgKyBNYXRoLnNpbihpdy5waGFzZSAqIDIpICogMC4wODtcbiAgICAgICAgICBpdy50cmltTWF0ZXJpYWwub3BhY2l0eSA9IDAuMjI7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBQc3ljaG9sb2dpY2FsIFN1cnByaXNlc1xuICAgIGZvciAoY29uc3QgcyBvZiB0aGlzLmN1cnJlbnRMZXZlbERlZi5zdXJwcmlzZXMpIHtcbiAgICAgIGlmICh0aGlzLnN1cnByaXNlc1RyaWdnZXJlZC5oYXMocy5pZCkpIGNvbnRpbnVlO1xuICAgICAgaWYgKHRoaXMucDEueiA8IHMudHJpZ2dlclopIHtcbiAgICAgICAgdGhpcy5zdXJwcmlzZXNUcmlnZ2VyZWQuYWRkKHMuaWQpO1xuICAgICAgICBpZiAocy50eXBlID09PSAnZWVyaWVfc2lsZW5jZScpIHtcbiAgICAgICAgICB0aGlzLnNvdW5kLnRyaWdnZXJFZXJpZVNpbGVuY2UoMTkwMCk7XG4gICAgICAgICAgdGhpcy5jYi5vbkFsZXJ0KHMubWVzc2FnZSwgJyM5NGEzYjgnKTtcbiAgICAgICAgfSBlbHNlIGlmIChzLnR5cGUgPT09ICdmYWtlX3NjYXJlJykge1xuICAgICAgICAgIHRoaXMuc291bmQucGxheUhvcnJvclN0aW5nKCk7XG4gICAgICAgICAgdGhpcy5jYi5vblNjcmVlbkZsYXNoKCdyZ2JhKDI1NSwgMjU1LCAyNTUsIDAuMzIpJywgMTYwKTtcbiAgICAgICAgICB0aGlzLmNhbVNoYWtlID0gTWF0aC5tYXgodGhpcy5jYW1TaGFrZSwgMC40NSk7XG4gICAgICAgICAgdGhpcy5jYi5vbkFsZXJ0KHMubWVzc2FnZSwgJyNmNDNmNWUnKTtcbiAgICAgICAgfSBlbHNlIGlmIChzLnR5cGUgPT09ICdmYWtlX2V4aXQnICYmIHRoaXMuZmFrZUdvYWxNZXNoICYmICF0aGlzLmZha2VHb2FsQnJva2VuKSB7XG4gICAgICAgICAgdGhpcy5mYWtlR29hbEJyb2tlbiA9IHRydWU7XG4gICAgICAgICAgdGhpcy5mYWtlR29hbE1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIHRoaXMuc291bmQucGxheUhvcnJvclN0aW5nKCk7XG4gICAgICAgICAgdGhpcy5jYW1TaGFrZSA9IDAuNjU7XG4gICAgICAgICAgdGhpcy5jYi5vblNjcmVlbkZsYXNoKCdyZ2JhKDIyMCwgMjAsIDQwLCAwLjQ1KScsIDI1MCk7XG4gICAgICAgICAgdGhpcy5zcGF3bkJ1cnN0KHRoaXMuZmFrZUdvYWxNZXNoLnBvc2l0aW9uLngsIDIsIHRoaXMuZmFrZUdvYWxNZXNoLnBvc2l0aW9uLnosIDB4ZmYzYjMwLCAyNCk7XG4gICAgICAgICAgdGhpcy5jYi5vbkFsZXJ0KHMubWVzc2FnZSwgJyNmZjNiMzAnKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlQ29pbnNBbmRHb2FsKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICB0aGlzLmFuaW1hdGVDb2luc0FuZFBvcnRhbHMoZHQpO1xuXG4gICAgZm9yIChjb25zdCBjIG9mIHRoaXMuY29pbnMpIHtcbiAgICAgIGlmIChjLmNvbGxlY3RlZCkgY29udGludWU7XG4gICAgICBpZiAoTWF0aC5oeXBvdCh0aGlzLnAxLnggLSBjLngsIHRoaXMucDEueiAtIGMueikgPCAxLjE1ICYmIE1hdGguYWJzKHRoaXMucDEueSArIDAuOCAtIGMueSkgPCAxLjM1KSB7XG4gICAgICAgIGMuY29sbGVjdGVkID0gdHJ1ZTtcbiAgICAgICAgYy5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgdGhpcy5ydW5Db2lucyArPSBjLnZhbHVlO1xuICAgICAgICB0aGlzLnNvdW5kLnBsYXlDb2luKGMuaXNSZWxpYyk7XG4gICAgICAgIHRoaXMuY2Iub25Db2luQ29sbGVjdGVkKGMudmFsdWUsIGMuaXNSZWxpYyk7XG4gICAgICAgIGlmIChjLmlzUmVsaWMpIHtcbiAgICAgICAgICB0aGlzLmNiLm9uQWxlcnQoYFJBUkUgUkVMSUMgRk9VTkQhICske2MudmFsdWV9IENPSU5TYCwgJyMzOGJkZjgnKTtcbiAgICAgICAgICB0aGlzLnNwYXduQnVyc3QoYy54LCBjLnksIGMueiwgMHgzOGJkZjgsIDEyKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIEdvYWwgY2hlY2tcbiAgICBjb25zdCBnID0gdGhpcy5jdXJyZW50TGV2ZWxEZWYuZ29hbDtcbiAgICBjb25zdCBib3NzTG9ja2VkID0gdGhpcy5ib3NzICE9PSBudWxsICYmIHRoaXMuYm9zcy5ocCA+IDA7XG4gICAgaWYgKCFib3NzTG9ja2VkICYmIHRoaXMucDEuYWxpdmUgJiYgTWF0aC5oeXBvdCh0aGlzLnAxLnggLSBnLngsIHRoaXMucDEueiAtIGcueikgPCAyLjIpIHtcbiAgICAgIHRoaXMuZmluaXNoTGV2ZWwoJ1BMQVlFUiAxJyk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGlmICghYm9zc0xvY2tlZCAmJiB0aGlzLnAyICYmIHRoaXMucDIuYWxpdmUgJiYgTWF0aC5oeXBvdCh0aGlzLnAyLnggLSBnLngsIHRoaXMucDIueiAtIGcueikgPCAyLjIpIHtcbiAgICAgIHRoaXMuZmluaXNoTGV2ZWwoJ1BMQVlFUiAyJyk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSB1cGRhdGVMYXZhKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMubGF2YU1lc2gpIHJldHVybjtcbiAgICB0aGlzLmxhdmFZID0gLTIuMiArIE1hdGguc2luKHRoaXMuZWxhcHNlZCAqIDAuOSkgKiAxLjQ1O1xuICAgIHRoaXMubGF2YU1lc2gucG9zaXRpb24ueSA9IHRoaXMubGF2YVk7XG4gICAgaWYgKHRoaXMucDEuYWxpdmUgJiYgdGhpcy5wMS5pbnZ1bG5UaW1lciA8PSAwICYmIHRoaXMucDEueSA8IHRoaXMubGF2YVkgKyAwLjE1KSB7XG4gICAgICB0aGlzLmtpbGxQbGF5ZXIodGhpcy5wMSwgJ0VOR1VMRkVEIEJZIFJJU0lORyBMQVZBJyk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBmaW5pc2hMZXZlbCh3aW5uZXI6IHN0cmluZyk6IHZvaWQge1xuICAgIHRoaXMuc2NyZWVuID0gJ3ZpY3RvcnknO1xuICAgIHRoaXMuc291bmQucGxheVZpY3RvcnkoKTtcbiAgICB0aGlzLnN5bmNXaW5kb3dTdGF0ZSgpO1xuICAgIHRoaXMuY2Iub25MZXZlbENvbXBsZXRlKHtcbiAgICAgIGxldmVsOiB0aGlzLmN1cnJlbnRMZXZlbE51bSxcbiAgICAgIHRpbWVTZWM6IHRoaXMuZWxhcHNlZCxcbiAgICAgIGNvaW5zRWFybmVkOiB0aGlzLnJ1bkNvaW5zLFxuICAgICAgbGl2ZXNMZWZ0OiB0aGlzLnAxLmxpdmVzLFxuICAgICAgbW9kZTogdGhpcy5tb2RlLFxuICAgICAgd2lubmVyLFxuICAgICAgaXNCb3NzOiB0aGlzLmN1cnJlbnRMZXZlbERlZi5pc0Jvc3MsXG4gICAgfSk7XG4gIH1cblxuICBwdWJsaWMga2lsbFBsYXllcihwOiBQbGF5ZXJBY3RvciwgcmVhc29uOiBzdHJpbmcpOiB2b2lkIHtcbiAgICBpZiAoIXAuYWxpdmUpIHJldHVybjtcbiAgICBwLmFsaXZlID0gZmFsc2U7XG4gICAgcC5saXZlcyA9IE1hdGgubWF4KDAsIHAubGl2ZXMgLSAxKTtcbiAgICBwLmdyb3VwLnZpc2libGUgPSBmYWxzZTtcbiAgICBwLnNoYWRvd0RlY2FsLnZpc2libGUgPSBmYWxzZTtcbiAgICBwLnJlc3Bhd25UaW1lciA9IDEuMTU7XG5cbiAgICB0aGlzLnNvdW5kLnBsYXlEZWF0aCgpO1xuICAgIHRoaXMuY2FtU2hha2UgPSAwLjc1O1xuICAgIHRoaXMuY2FtWm9vbU9mZnNldCA9IC0xLjg7XG4gICAgdGhpcy5jYi5vblNjcmVlbkZsYXNoKCdyZ2JhKDIxMCwgMTgsIDI4LCAwLjU4KScsIDMyMCk7XG4gICAgdGhpcy5zcGF3bkJ1cnN0KHAueCwgcC55ICsgMC45LCBwLnosIDB4ZmYzYjMwLCAyNCk7XG4gICAgdGhpcy5zcGF3bkJ1cnN0KHAueCwgcC55ICsgMC45LCBwLnosIDB4OTRhM2I4LCAxNCk7XG5cbiAgICBpZiAocC5pZCA9PT0gJ3AxJykge1xuICAgICAgdGhpcy5sZXZlbERlYXRocysrO1xuICAgICAgdGhpcy5jYi5vbkRlYXRoKCk7XG4gICAgICBpZiAocC5saXZlcyA8PSAwKSB7XG4gICAgICAgIHRoaXMuY2Iub25BbGVydChgJHtyZWFzb259IFx1MjAxNCAwIExJVkVTIExFRlQhYCwgJyNmZjNiMzAnKTtcbiAgICAgICAgd2luZG93LnNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnICYmIHRoaXMucDEubGl2ZXMgPD0gMCkge1xuICAgICAgICAgICAgdGhpcy5zY3JlZW4gPSAnZ2FtZW92ZXInO1xuICAgICAgICAgICAgdGhpcy5zeW5jV2luZG93U3RhdGUoKTtcbiAgICAgICAgICAgIHRoaXMuY2Iub25HYW1lT3Zlcih7XG4gICAgICAgICAgICAgIGxldmVsOiB0aGlzLmN1cnJlbnRMZXZlbE51bSxcbiAgICAgICAgICAgICAgZGVhdGhzOiB0aGlzLmxldmVsRGVhdGhzLFxuICAgICAgICAgICAgICBjb2luc0Vhcm5lZDogdGhpcy5ydW5Db2lucyxcbiAgICAgICAgICAgIH0pO1xuICAgICAgICAgIH1cbiAgICAgICAgfSwgOTAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHRoaXMuY2Iub25BbGVydChgJHtyZWFzb259IFx1MjAxNCAke3AubGl2ZXN9ICR7cC5saXZlcyA9PT0gMSA/ICdMSUZFJyA6ICdMSVZFUyd9IExFRlRgLCAnI2ZmNDUzYScpO1xuICAgICAgfVxuICAgIH0gZWxzZSBpZiAocC5saXZlcyA8PSAwKSB7XG4gICAgICB0aGlzLmZpbmlzaExldmVsKCdQTEFZRVIgMSAoUDIgT1VUIE9GIExJVkVTKScpO1xuICAgIH1cbiAgICB0aGlzLnN5bmNXaW5kb3dTdGF0ZSgpO1xuICAgIHRoaXMuY2Iub25IdWRVcGRhdGUoKTtcbiAgfVxuXG4gIHByaXZhdGUgcmVzcGF3blBsYXllcihwOiBQbGF5ZXJBY3Rvcik6IHZvaWQge1xuICAgIGlmIChwLmxpdmVzIDw9IDApIHJldHVybjtcbiAgICBwLmFsaXZlID0gdHJ1ZTtcbiAgICBwLnggPSB0aGlzLmFjdGl2ZVJlc3Bhd24ueCArIChwLmlkID09PSAncDInID8gMS41IDogMCk7XG4gICAgcC55ID0gdGhpcy5hY3RpdmVSZXNwYXduLnk7XG4gICAgcC56ID0gdGhpcy5hY3RpdmVSZXNwYXduLno7XG4gICAgcC52eCA9IDA7XG4gICAgcC52eSA9IDA7XG4gICAgcC52eiA9IDA7XG4gICAgcC5ncm91bmRlZCA9IGZhbHNlO1xuICAgIHAuY295b3RlVGltZXIgPSAwO1xuICAgIHAuanVtcEJ1ZmZlciA9IDA7XG4gICAgcC5zbGlkaW5nID0gZmFsc2U7XG4gICAgcC5zbGlkZVRpbWVyID0gMDtcbiAgICBwLmludnVsblRpbWVyID0gMS40O1xuICAgIHAuZ3JvdXAudmlzaWJsZSA9IHRydWU7XG4gICAgcC5ncm91cC5wb3NpdGlvbi5zZXQocC54LCBwLnksIHAueik7XG4gICAgdGhpcy5zcGF3bkJ1cnN0KHAueCwgcC55ICsgMC45LCBwLnosIDB4MzhiZGY4LCAxMik7XG4gICAgdGhpcy5zeW5jV2luZG93U3RhdGUoKTtcbiAgfVxuXG4gIHByaXZhdGUgc3Bhd25CdXJzdCh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyLCBjb2xvcjogbnVtYmVyLCBjb3VudDogbnVtYmVyKTogdm9pZCB7XG4gICAgaWYgKHRoaXMucGFydGljbGVzLmxlbmd0aCA+IDE0MCkgcmV0dXJuO1xuICAgIGNvbnN0IG1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7IGNvbG9yIH0pO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY291bnQ7IGkrKykge1xuICAgICAgY29uc3QgbSA9IG5ldyBUSFJFRS5NZXNoKHRoaXMucGFydGljbGVHZW8sIG1hdCk7XG4gICAgICBtLnBvc2l0aW9uLnNldCh4LCB5LCB6KTtcbiAgICAgIHRoaXMubGV2ZWxHcm91cC5hZGQobSk7XG4gICAgICB0aGlzLnBhcnRpY2xlcy5wdXNoKHtcbiAgICAgICAgbWVzaDogbSxcbiAgICAgICAgdng6IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDksXG4gICAgICAgIHZ5OiAzICsgTWF0aC5yYW5kb20oKSAqIDcsXG4gICAgICAgIHZ6OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiA5LFxuICAgICAgICBsaWZlOiAwLjQ1ICsgTWF0aC5yYW5kb20oKSAqIDAuNDUsXG4gICAgICAgIG1heExpZmU6IDAuOSxcbiAgICAgIH0pO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlUGFydGljbGVzKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBmb3IgKGxldCBpID0gdGhpcy5wYXJ0aWNsZXMubGVuZ3RoIC0gMTsgaSA+PSAwOyBpLS0pIHtcbiAgICAgIGNvbnN0IHB0ID0gdGhpcy5wYXJ0aWNsZXNbaV07XG4gICAgICBwdC5saWZlIC09IGR0O1xuICAgICAgaWYgKHB0LmxpZmUgPD0gMCkge1xuICAgICAgICB0aGlzLmxldmVsR3JvdXAucmVtb3ZlKHB0Lm1lc2gpO1xuICAgICAgICB0aGlzLnBhcnRpY2xlcy5zcGxpY2UoaSwgMSk7XG4gICAgICAgIGNvbnRpbnVlO1xuICAgICAgfVxuICAgICAgcHQudnkgKz0gR1JBVklUWSAqIDAuNTUgKiBkdDtcbiAgICAgIHB0Lm1lc2gucG9zaXRpb24ueCArPSBwdC52eCAqIGR0O1xuICAgICAgcHQubWVzaC5wb3NpdGlvbi55ICs9IHB0LnZ5ICogZHQ7XG4gICAgICBwdC5tZXNoLnBvc2l0aW9uLnogKz0gcHQudnogKiBkdDtcbiAgICAgIHB0Lm1lc2gucm90YXRpb24ueCArPSA2ICogZHQ7XG4gICAgICBwdC5tZXNoLnJvdGF0aW9uLnkgKz0gNSAqIGR0O1xuICAgICAgY29uc3QgcyA9IE1hdGgubWF4KDAuMDUsIHB0LmxpZmUgLyBwdC5tYXhMaWZlKTtcbiAgICAgIHB0Lm1lc2guc2NhbGUuc2V0U2NhbGFyKHMpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlQ2FtZXJhKGR0OiBudW1iZXIsIHNuYXA6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICBjb25zdCBmb2N1c1ggPSB0aGlzLnAyID8gKHRoaXMucDEueCArIHRoaXMucDIueCkgKiAwLjUgOiB0aGlzLnAxLng7XG4gICAgY29uc3QgZm9jdXNZID0gdGhpcy5wMiA/IE1hdGgubWF4KHRoaXMucDEueSwgdGhpcy5wMi55KSA6IHRoaXMucDEueTtcbiAgICBjb25zdCBmb2N1c1ogPSB0aGlzLnAyID8gTWF0aC5taW4odGhpcy5wMS56LCB0aGlzLnAyLnopICsgMi4wIDogdGhpcy5wMS56O1xuXG4gICAgY29uc3QgY2FtRGlzdFogPSAodGhpcy5wMiA/IDExLjUgOiA4LjQpICsgdGhpcy5jYW1ab29tT2Zmc2V0O1xuICAgIGNvbnN0IGNhbUhlaWdodCA9IHRoaXMucDIgPyA3LjQgOiA0Ljg7XG4gICAgdGhpcy5jYW1ab29tT2Zmc2V0ICs9ICgwIC0gdGhpcy5jYW1ab29tT2Zmc2V0KSAqIE1hdGgubWluKDEsIDUgKiBkdCk7XG5cbiAgICBjb25zdCBkZXNpcmVkUG9zID0gbmV3IFRIUkVFLlZlY3RvcjMoZm9jdXNYICogMC42NSwgTWF0aC5tYXgoMi42LCBmb2N1c1kgKyBjYW1IZWlnaHQpLCBmb2N1c1ogKyBjYW1EaXN0Wik7XG4gICAgY29uc3QgZGVzaXJlZFRhcmdldCA9IG5ldyBUSFJFRS5WZWN0b3IzKGZvY3VzWCAqIDAuODUsIE1hdGgubWF4KDAuOCwgZm9jdXNZICsgMS4zKSwgZm9jdXNaIC0gNC4yKTtcblxuICAgIGlmIChzbmFwKSB7XG4gICAgICB0aGlzLmNhbWVyYS5wb3NpdGlvbi5jb3B5KGRlc2lyZWRQb3MpO1xuICAgICAgdGhpcy5jYW1UYXJnZXQuY29weShkZXNpcmVkVGFyZ2V0KTtcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3QgayA9IE1hdGgubWluKDEsIDcuNSAqIGR0KTtcbiAgICAgIHRoaXMuY2FtZXJhLnBvc2l0aW9uLmxlcnAoZGVzaXJlZFBvcywgayk7XG4gICAgICB0aGlzLmNhbVRhcmdldC5sZXJwKGRlc2lyZWRUYXJnZXQsIGspO1xuICAgIH1cblxuICAgIGlmICh0aGlzLmNhbVNoYWtlID4gMC4wMSkge1xuICAgICAgdGhpcy5jYW1lcmEucG9zaXRpb24ueCArPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiB0aGlzLmNhbVNoYWtlICogMC44NTtcbiAgICAgIHRoaXMuY2FtZXJhLnBvc2l0aW9uLnkgKz0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogdGhpcy5jYW1TaGFrZSAqIDAuNjU7XG4gICAgICB0aGlzLmNhbVNoYWtlICo9IE1hdGgucG93KDAuMDQsIGR0KTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5jYW1TaGFrZSA9IDA7XG4gICAgfVxuXG4gICAgdGhpcy5jYW1lcmEubG9va0F0KHRoaXMuY2FtVGFyZ2V0KTtcbiAgICB0aGlzLnNreU1lc2gucG9zaXRpb24uY29weSh0aGlzLmNhbWVyYS5wb3NpdGlvbik7XG5cbiAgICAvLyBLZWVwIHRpZ2h0IGRpcmVjdGlvbmFsIHNoYWRvdyBmcnVzdHVtIGNlbnRlcmVkIG9uIHBsYXllclxuICAgIHRoaXMuZGlyTGlnaHQucG9zaXRpb24uc2V0KGZvY3VzWCArIDE0LCBmb2N1c1kgKyAyNCwgZm9jdXNaICsgMTQpO1xuICAgIHRoaXMuZGlyTGlnaHQudGFyZ2V0LnBvc2l0aW9uLnNldChmb2N1c1gsIGZvY3VzWSwgZm9jdXNaIC0gNCk7XG4gIH1cblxuICBwdWJsaWMgZ2V0TGV2ZWxEZWYoKTogTGV2ZWxEZWYge1xuICAgIHJldHVybiB0aGlzLmN1cnJlbnRMZXZlbERlZjtcbiAgfVxuXG4gIHB1YmxpYyBnZXRCb3NzU3RhdGUoKTogeyBuYW1lOiBzdHJpbmc7IGhwOiBudW1iZXI7IG1heEhwOiBudW1iZXIgfSB8IG51bGwge1xuICAgIGlmICghdGhpcy5ib3NzKSByZXR1cm4gbnVsbDtcbiAgICByZXR1cm4geyBuYW1lOiB0aGlzLmJvc3MubmFtZSwgaHA6IHRoaXMuYm9zcy5ocCwgbWF4SHA6IHRoaXMuYm9zcy5tYXhIcCB9O1xuICB9XG59XG4iLCAiaW1wb3J0IHR5cGUgeyBBY2hpZXZlbWVudERlZiwgU2tpbkRlZiwgV29ybGRUaGVtZSB9IGZyb20gJy4vdHlwZXMnO1xuXG5leHBvcnQgY29uc3QgV09STERTOiBXb3JsZFRoZW1lW10gPSBbXG4gIHtcbiAgICBpZDogMSxcbiAgICBuYW1lOiAnQWJhbmRvbmVkIExhYm9yYXRvcnknLFxuICAgIHN1YnRpdGxlOiAnQmlvLWNvbnRhaW5tZW50IGNvcnJpZG9ycyBhbmQgdW5zdGFibGUgdGVzdCBjaGFtYmVycycsXG4gICAgYm9zc05hbWU6ICdFWFBFUklNRU5UIFpFUk8nLFxuICAgIHNreVplbml0aDogJyMwYzE3MjInLFxuICAgIHNreUhvcml6b246ICcjMWQzNjQyJyxcbiAgICBza3lHcm91bmQ6ICcjMGEwZjE0JyxcbiAgICBmb2dDb2xvcjogJyMxNjI4MzInLFxuICAgIGZvZ0RlbnNpdHk6IDAuMDE3LFxuICAgIGZsb29yVGludDogMHg3YjhjOTYsXG4gICAgd2FsbFRpbnQ6IDB4NGI1OTYzLFxuICAgIGFjY2VudENvbG9yOiAweDIyZDNlZSxcbiAgICBoYXphcmRDb2xvcjogMHgzOWZmMTQsXG4gICAgaGVtaVNreTogMHg4YWQ4ZjAsXG4gICAgaGVtaUdyb3VuZDogMHgyODM0M2MsXG4gICAgZGlyQ29sb3I6IDB4ZGZmNmZmLFxuICAgIGZsb29yVGV4dHVyZTogJ21ldGFsJyxcbiAgfSxcbiAge1xuICAgIGlkOiAyLFxuICAgIG5hbWU6ICdIYXVudGVkIEZvcmVzdCcsXG4gICAgc3VidGl0bGU6ICdNaXN0LWNob2tlZCByYXZpbmVzLCByb3R0ZWQgYnJpZGdlcywgYW5kIGx1cmtpbmcgc2hhZG93cycsXG4gICAgYm9zc05hbWU6ICdUSEUgSE9MTE9XIFNUQUxLRVInLFxuICAgIHNreVplbml0aDogJyMwOTE0MTInLFxuICAgIHNreUhvcml6b246ICcjMWMzMzJkJyxcbiAgICBza3lHcm91bmQ6ICcjMDgwZTBjJyxcbiAgICBmb2dDb2xvcjogJyMxNzJiMjYnLFxuICAgIGZvZ0RlbnNpdHk6IDAuMDIsXG4gICAgZmxvb3JUaW50OiAweDVjNmU2MCxcbiAgICB3YWxsVGludDogMHgzOTQ1M2MsXG4gICAgYWNjZW50Q29sb3I6IDB4NWVlYWQ0LFxuICAgIGhhemFyZENvbG9yOiAweGEzZTYzNSxcbiAgICBoZW1pU2t5OiAweDhhYzliOCxcbiAgICBoZW1pR3JvdW5kOiAweDFlMmIyMixcbiAgICBkaXJDb2xvcjogMHhjZmZhZTgsXG4gICAgZmxvb3JUZXh0dXJlOiAnc3RvbmUnLFxuICB9LFxuICB7XG4gICAgaWQ6IDMsXG4gICAgbmFtZTogJ1VuZGVyZ3JvdW5kIFByaXNvbicsXG4gICAgc3VidGl0bGU6ICdSdXN0ZWQgaXJvbiBjZWxscywgY3J1c2hpbmcgY2VpbGluZ3MsIGFuZCBibGFkZSBnYW50cmllcycsXG4gICAgYm9zc05hbWU6ICdJUk9OIFdBUkRFTicsXG4gICAgc2t5WmVuaXRoOiAnIzE0MTAwZCcsXG4gICAgc2t5SG9yaXpvbjogJyMzMzI1MWQnLFxuICAgIHNreUdyb3VuZDogJyMwYzA5MDgnLFxuICAgIGZvZ0NvbG9yOiAnIzI2MWQxNycsXG4gICAgZm9nRGVuc2l0eTogMC4wMTksXG4gICAgZmxvb3JUaW50OiAweDdhNmE1ZSxcbiAgICB3YWxsVGludDogMHg1MjQ1M2QsXG4gICAgYWNjZW50Q29sb3I6IDB4ZjU5ZTBiLFxuICAgIGhhemFyZENvbG9yOiAweGVmNDQ0NCxcbiAgICBoZW1pU2t5OiAweGQ5YTg3ZSxcbiAgICBoZW1pR3JvdW5kOiAweDJjMjIxYyxcbiAgICBkaXJDb2xvcjogMHhmZmRmYmEsXG4gICAgZmxvb3JUZXh0dXJlOiAnbWV0YWwnLFxuICB9LFxuICB7XG4gICAgaWQ6IDQsXG4gICAgbmFtZTogJ0xhdmEgS2luZ2RvbScsXG4gICAgc3VidGl0bGU6ICdCYXNhbHQgYnJpZGdlcyBvdmVyIHJpc2luZyBtYWdtYSB0aWRlcyBhbmQgZXhwbG9zaXZlIHZlbnRzJyxcbiAgICBib3NzTmFtZTogJ01BR01BIENPTE9TU1VTJyxcbiAgICBza3laZW5pdGg6ICcjMWYwYjA4JyxcbiAgICBza3lIb3Jpem9uOiAnIzU5MWUxMicsXG4gICAgc2t5R3JvdW5kOiAnIzFhMDcwNCcsXG4gICAgZm9nQ29sb3I6ICcjM2QxNTBkJyxcbiAgICBmb2dEZW5zaXR5OiAwLjAxOCxcbiAgICBmbG9vclRpbnQ6IDB4NjE0YzQ4LFxuICAgIHdhbGxUaW50OiAweDQyMzAyZCxcbiAgICBhY2NlbnRDb2xvcjogMHhmZjZiMmIsXG4gICAgaGF6YXJkQ29sb3I6IDB4ZmYzMzAwLFxuICAgIGhlbWlTa3k6IDB4ZmY5ZTc1LFxuICAgIGhlbWlHcm91bmQ6IDB4NDUxYTEwLFxuICAgIGRpckNvbG9yOiAweGZmYzhhMixcbiAgICBmbG9vclRleHR1cmU6ICdzdG9uZScsXG4gIH0sXG4gIHtcbiAgICBpZDogNSxcbiAgICBuYW1lOiAnRnJvemVuIE1vdW50YWlucycsXG4gICAgc3VidGl0bGU6ICdUcmVhY2hlcm91cyBnbGFjaWFsIGxlZGdlcywgYXZhbGFuY2hlcywgYW5kIGJpdGluZyB3aGl0ZW91dCcsXG4gICAgYm9zc05hbWU6ICdGUk9TVCBSRUFQRVInLFxuICAgIHNreVplbml0aDogJyMwZDFiMmUnLFxuICAgIHNreUhvcml6b246ICcjMzc1YTdmJyxcbiAgICBza3lHcm91bmQ6ICcjMTAxZDJiJyxcbiAgICBmb2dDb2xvcjogJyMyYTQ1NjMnLFxuICAgIGZvZ0RlbnNpdHk6IDAuMDE3LFxuICAgIGZsb29yVGludDogMHg5ZWMwZDksXG4gICAgd2FsbFRpbnQ6IDB4NjI4MDk5LFxuICAgIGFjY2VudENvbG9yOiAweDM4YmRmOCxcbiAgICBoYXphcmRDb2xvcjogMHg2MGE1ZmEsXG4gICAgaGVtaVNreTogMHhjMmUyZmYsXG4gICAgaGVtaUdyb3VuZDogMHgyZTQ1NWMsXG4gICAgZGlyQ29sb3I6IDB4ZWFmNmZmLFxuICAgIGZsb29yVGV4dHVyZTogJ3N0b25lJyxcbiAgfSxcbiAge1xuICAgIGlkOiA2LFxuICAgIG5hbWU6ICdIYXVudGVkIE1hbnNpb24nLFxuICAgIHN1YnRpdGxlOiAnU2hpZnRpbmcgcGFybG9ycywgZmFsc2UgZG9vcnMsIGFuZCBwaGFudG9tIGFtYnVzaGVzJyxcbiAgICBib3NzTmFtZTogJ1BIQU5UT00gTE9SRCcsXG4gICAgc2t5WmVuaXRoOiAnIzE0MGMxZicsXG4gICAgc2t5SG9yaXpvbjogJyMzMzIwNGEnLFxuICAgIHNreUdyb3VuZDogJyMwZDA4MTQnLFxuICAgIGZvZ0NvbG9yOiAnIzI2MTgzOCcsXG4gICAgZm9nRGVuc2l0eTogMC4wMixcbiAgICBmbG9vclRpbnQ6IDB4NmI1Yzc4LFxuICAgIHdhbGxUaW50OiAweDQ2M2E1MixcbiAgICBhY2NlbnRDb2xvcjogMHhjMDg0ZmMsXG4gICAgaGF6YXJkQ29sb3I6IDB4ZjQzZjVlLFxuICAgIGhlbWlTa3k6IDB4YzdhM2VkLFxuICAgIGhlbWlHcm91bmQ6IDB4MjgxYzM2LFxuICAgIGRpckNvbG9yOiAweGYwZGNmZixcbiAgICBmbG9vclRleHR1cmU6ICdzdG9uZScsXG4gIH0sXG4gIHtcbiAgICBpZDogNyxcbiAgICBuYW1lOiAnRGFyayBDaXR5JyxcbiAgICBzdWJ0aXRsZTogJ1JhaW4tc2xpY2sgcm9vZnRvcHMsIGluZHVzdHJpYWwgY3J1c2hlcnMsIGFuZCBzbmlwZXIgbGFuZXMnLFxuICAgIGJvc3NOYW1lOiAnU1lORElDQVRFIE1FQ0gnLFxuICAgIHNreVplbml0aDogJyMwYTBkMTcnLFxuICAgIHNreUhvcml6b246ICcjMWUyNzNkJyxcbiAgICBza3lHcm91bmQ6ICcjMDcwOTEwJyxcbiAgICBmb2dDb2xvcjogJyMxNjFkMmUnLFxuICAgIGZvZ0RlbnNpdHk6IDAuMDE3LFxuICAgIGZsb29yVGludDogMHg2ODcyODUsXG4gICAgd2FsbFRpbnQ6IDB4M2Y0NjU0LFxuICAgIGFjY2VudENvbG9yOiAweGY0M2Y1ZSxcbiAgICBoYXphcmRDb2xvcjogMHhmYmJmMjQsXG4gICAgaGVtaVNreTogMHg5MGE4ZDQsXG4gICAgaGVtaUdyb3VuZDogMHgxZTI0MzMsXG4gICAgZGlyQ29sb3I6IDB4ZGJlNmZmLFxuICAgIGZsb29yVGV4dHVyZTogJ2hhemFyZCcsXG4gIH0sXG4gIHtcbiAgICBpZDogOCxcbiAgICBuYW1lOiAnSW1wb3NzaWJsZSBEaW1lbnNpb24nLFxuICAgIHN1YnRpdGxlOiAnSW52aXNpYmxlIGJyaWRnZXMsIHNwYXRpYWwgaWxsdXNpb25zLCBhbmQgcmVhbGl0eSBmcmFjdHVyZXMnLFxuICAgIGJvc3NOYW1lOiAnVk9JRCBBUkNISVRFQ1QnLFxuICAgIHNreVplbml0aDogJyMxNzA3MjQnLFxuICAgIHNreUhvcml6b246ICcjNGQxNDVjJyxcbiAgICBza3lHcm91bmQ6ICcjMGYwNTE4JyxcbiAgICBmb2dDb2xvcjogJyMzMzBlNDInLFxuICAgIGZvZ0RlbnNpdHk6IDAuMDE4LFxuICAgIGZsb29yVGludDogMHg3NjU1OGYsXG4gICAgd2FsbFRpbnQ6IDB4NGMzMjYxLFxuICAgIGFjY2VudENvbG9yOiAweGU4NzlmOSxcbiAgICBoYXphcmRDb2xvcjogMHgyMmQzZWUsXG4gICAgaGVtaVNreTogMHhlNDllZjIsXG4gICAgaGVtaUdyb3VuZDogMHgyYjEzM2QsXG4gICAgZGlyQ29sb3I6IDB4ZmFkNGZmLFxuICAgIGZsb29yVGV4dHVyZTogJ2hhemFyZCcsXG4gIH0sXG4gIHtcbiAgICBpZDogOSxcbiAgICBuYW1lOiAnTW9uc3RlciBLaW5nZG9tJyxcbiAgICBzdWJ0aXRsZTogJ1ByZWRhdG9yIGh1bnRpbmcgZ3JvdW5kcyBwYWNrZWQgd2l0aCBtaW1pY3MgYW5kIGNoYXNlcnMnLFxuICAgIGJvc3NOYW1lOiAnQVBFWCBCRUhFTU9USCcsXG4gICAgc2t5WmVuaXRoOiAnIzFjMDkwZCcsXG4gICAgc2t5SG9yaXpvbjogJyM0YTE4MjAnLFxuICAgIHNreUdyb3VuZDogJyMxNDA2MDgnLFxuICAgIGZvZ0NvbG9yOiAnIzM2MTExNycsXG4gICAgZm9nRGVuc2l0eTogMC4wMTksXG4gICAgZmxvb3JUaW50OiAweDc1NTI1NSxcbiAgICB3YWxsVGludDogMHg0ZDMyMzUsXG4gICAgYWNjZW50Q29sb3I6IDB4ZmI3MTg1LFxuICAgIGhhemFyZENvbG9yOiAweGZmMmEyYSxcbiAgICBoZW1pU2t5OiAweGU4OWNhNixcbiAgICBoZW1pR3JvdW5kOiAweDM2MTYxYSxcbiAgICBkaXJDb2xvcjogMHhmZmQxZDYsXG4gICAgZmxvb3JUZXh0dXJlOiAnc3RvbmUnLFxuICB9LFxuICB7XG4gICAgaWQ6IDEwLFxuICAgIG5hbWU6ICdUaGUgRmluYWwgTmlnaHRtYXJlJyxcbiAgICBzdWJ0aXRsZTogJ0V2ZXJ5IHRyYXAgY29tYmluZWQgaW4gdGhlIGFieXNzYWwgY3J1Y2libGUgb2Ygc3Vydml2YWwnLFxuICAgIGJvc3NOYW1lOiAnTklHSFRNQVJFIFNPVkVSRUlHTicsXG4gICAgc2t5WmVuaXRoOiAnIzE0MDQwNicsXG4gICAgc2t5SG9yaXpvbjogJyM0MjBjMTQnLFxuICAgIHNreUdyb3VuZDogJyMwOTAyMDMnLFxuICAgIGZvZ0NvbG9yOiAnIzJlMDgwZScsXG4gICAgZm9nRGVuc2l0eTogMC4wMTksXG4gICAgZmxvb3JUaW50OiAweDVjNDc0YyxcbiAgICB3YWxsVGludDogMHgzODI4MmMsXG4gICAgYWNjZW50Q29sb3I6IDB4ZmYzYjMwLFxuICAgIGhhemFyZENvbG9yOiAweGZhY2MxNSxcbiAgICBoZW1pU2t5OiAweGUwOGQ5MixcbiAgICBoZW1pR3JvdW5kOiAweDJiMGUxMixcbiAgICBkaXJDb2xvcjogMHhmZmU0YzQsXG4gICAgZmxvb3JUZXh0dXJlOiAnaGF6YXJkJyxcbiAgfSxcbl07XG5cbmV4cG9ydCBmdW5jdGlvbiBnZXRXb3JsZFRoZW1lKHdvcmxkSWQ6IG51bWJlcik6IFdvcmxkVGhlbWUge1xuICBjb25zdCBpZHggPSBNYXRoLm1heCgwLCBNYXRoLm1pbihXT1JMRFMubGVuZ3RoIC0gMSwgd29ybGRJZCAtIDEpKTtcbiAgcmV0dXJuIFdPUkxEU1tpZHhdO1xufVxuXG5leHBvcnQgY29uc3QgU0tJTlM6IFNraW5EZWZbXSA9IFtcbiAge1xuICAgIGlkOiAnc2NvdXQnLFxuICAgIG5hbWU6ICdTaGFkb3cgUnVubmVyJyxcbiAgICBjb3N0OiAwLFxuICAgIHN1aXRDb2xvcjogMHgyOTMwM2QsXG4gICAgYXJtb3JDb2xvcjogMHg0NzUyNjEsXG4gICAgYWNjZW50Q29sb3I6IDB4ZDkzODI0LFxuICAgIHZpc29yQ29sb3I6IDB4MjZlNmZmLFxuICAgIGRlc2NyaXB0aW9uOiAnU3RhbmRhcmQgc3Vydml2YWwgdGFjdGljYWwgcmlnLicsXG4gIH0sXG4gIHtcbiAgICBpZDogJ2hhem1hdCcsXG4gICAgbmFtZTogJ0Jpby1MYWIgUmVjb24nLFxuICAgIGNvc3Q6IDQwLFxuICAgIHN1aXRDb2xvcjogMHg0YTQ1MWMsXG4gICAgYXJtb3JDb2xvcjogMHhjMjllMjEsXG4gICAgYWNjZW50Q29sb3I6IDB4MjJjNTVlLFxuICAgIHZpc29yQ29sb3I6IDB4NGFkZTgwLFxuICAgIGRlc2NyaXB0aW9uOiAnU2VhbGVkIGNvbnRhaW5tZW50IHN1aXQgZnJvbSBXb3JsZCAxLicsXG4gIH0sXG4gIHtcbiAgICBpZDogJ2NyaW1zb24nLFxuICAgIG5hbWU6ICdCbG9vZCBXYXJkZW4nLFxuICAgIGNvc3Q6IDkwLFxuICAgIHN1aXRDb2xvcjogMHgyYjEyMTYsXG4gICAgYXJtb3JDb2xvcjogMHg3YTFjMjQsXG4gICAgYWNjZW50Q29sb3I6IDB4ZmY0NTNhLFxuICAgIHZpc29yQ29sb3I6IDB4ZmY5ZjBhLFxuICAgIGRlc2NyaXB0aW9uOiAnRm9yZ2VkIGZvciByZWxlbnRsZXNzIHRyYXAgZ2F1bnRsZXRzLicsXG4gIH0sXG4gIHtcbiAgICBpZDogJ2Zyb3N0JyxcbiAgICBuYW1lOiAnR2xhY2llciBHaG9zdCcsXG4gICAgY29zdDogMTUwLFxuICAgIHN1aXRDb2xvcjogMHgxZTM1NGQsXG4gICAgYXJtb3JDb2xvcjogMHg3Y2IzZDYsXG4gICAgYWNjZW50Q29sb3I6IDB4ZTBmMmZlLFxuICAgIHZpc29yQ29sb3I6IDB4MzhiZGY4LFxuICAgIGRlc2NyaXB0aW9uOiAnVGhlcm1hbCB3ZWF2ZSBmb3IgRnJvemVuIE1vdW50YWlucy4nLFxuICB9LFxuICB7XG4gICAgaWQ6ICdwaGFudG9tJyxcbiAgICBuYW1lOiAnVm9pZCBTdGFsa2VyJyxcbiAgICBjb3N0OiAyNDAsXG4gICAgc3VpdENvbG9yOiAweDFlMTMyYixcbiAgICBhcm1vckNvbG9yOiAweDU4MmM4MyxcbiAgICBhY2NlbnRDb2xvcjogMHhlODc5ZjksXG4gICAgdmlzb3JDb2xvcjogMHhmMGFiZmMsXG4gICAgZGVzY3JpcHRpb246ICdQaGFzZWQgYXJtb3IgZnJvbSB0aGUgSW1wb3NzaWJsZSBEaW1lbnNpb24uJyxcbiAgfSxcbiAge1xuICAgIGlkOiAnZ2lsZGVkJyxcbiAgICBuYW1lOiAnTmlnaHRtYXJlIENoYW1waW9uJyxcbiAgICBjb3N0OiA0MDAsXG4gICAgc3VpdENvbG9yOiAweDFjMTkxNyxcbiAgICBhcm1vckNvbG9yOiAweGQ0YTAyNCxcbiAgICBhY2NlbnRDb2xvcjogMHhmZjNiMzAsXG4gICAgdmlzb3JDb2xvcjogMHhmZWYwOGEsXG4gICAgZGVzY3JpcHRpb246ICdFbGl0ZSBnb2xkZW4gaGFybmVzcyBmb3IgbWFzdGVyIHN1cnZpdm9ycy4nLFxuICB9LFxuXTtcblxuZXhwb3J0IGNvbnN0IEFDSElFVkVNRU5UUzogQWNoaWV2ZW1lbnREZWZbXSA9IFtcbiAgeyBpZDogJ2ZpcnN0X2NsZWFyJywgdGl0bGU6ICdGaXJzdCBFc2NhcGUnLCBkZXNjOiAnQ29tcGxldGUgTGV2ZWwgMScsIHJld2FyZDogMjAgfSxcbiAgeyBpZDogJ2ZpcnN0X2RlYXRoJywgdGl0bGU6ICdXZWxjb21lIHRvIHRoZSBUcmFwJywgZGVzYzogJ0RpZSBmb3IgdGhlIGZpcnN0IHRpbWUnLCByZXdhcmQ6IDEwIH0sXG4gIHsgaWQ6ICdmbGF3bGVzcycsIHRpdGxlOiAnVW50b3VjaGFibGUnLCBkZXNjOiAnQmVhdCBhIGxldmVsIHdpdGggYWxsIDMgbGl2ZXMgaW50YWN0JywgcmV3YXJkOiAzMCB9LFxuICB7IGlkOiAnYm9zc19zbGF5ZXInLCB0aXRsZTogJ0Jvc3MgQnJlYWtlcicsIGRlc2M6ICdEZWZlYXQgeW91ciBmaXJzdCBXb3JsZCBCb3NzJywgcmV3YXJkOiA2MCB9LFxuICB7IGlkOiAnd29ybGRfNScsIHRpdGxlOiAnSGFsZndheSBUaHJvdWdoIEhlbGwnLCBkZXNjOiAnUmVhY2ggTGV2ZWwgNTAnLCByZXdhcmQ6IDEwMCB9LFxuICB7IGlkOiAnY29sbGVjdG9yJywgdGl0bGU6ICdUcmVhc3VyZSBIdW50ZXInLCBkZXNjOiAnQWNjdW11bGF0ZSAxNTAgQ29pbnMnLCByZXdhcmQ6IDQwIH0sXG4gIHsgaWQ6ICdkYWlseV9oZXJvJywgdGl0bGU6ICdEYWlseSBTdXJ2aXZvcicsIGRlc2M6ICdDb21wbGV0ZSBhIERhaWx5IENoYWxsZW5nZScsIHJld2FyZDogNTAgfSxcbiAgeyBpZDogJ3NraW5fYnV5ZXInLCB0aXRsZTogJ0RyZXNzZWQgdG8gU3Vydml2ZScsIGRlc2M6ICdVbmxvY2sgYSBuZXcgY2hhcmFjdGVyIHNraW4nLCByZXdhcmQ6IDI1IH0sXG5dO1xuIiwgImltcG9ydCB7IGxvYWRTdGF0ZSwgcmVnaXN0ZXJBdXRvU2F2ZSwgc2F2ZVN0YXRlIH0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybSc7XG5pbXBvcnQgdHlwZSB7IEdhbWVNb2RlLCBMZWFkZXJib2FyZEVudHJ5LCBTYXZlRGF0YSB9IGZyb20gJy4vdHlwZXMnO1xuaW1wb3J0IHsgQUNISUVWRU1FTlRTIH0gZnJvbSAnLi93b3JsZHMnO1xuXG5jb25zdCBTQVZFX0tFWSA9ICdkZWF0aHRyYXBfM2xpdmVzX3NhdmVfdjEnO1xuXG5leHBvcnQgY29uc3QgREVGQVVMVF9TQVZFOiBTYXZlRGF0YSA9IHtcbiAgc2NoZW1hVmVyc2lvbjogMSxcbiAgdW5sb2NrZWRMZXZlbDogMSxcbiAgY3VycmVudExldmVsOiAxLFxuICBjb2luczogMjUsXG4gIG93bmVkU2tpbnM6IFsnc2NvdXQnXSxcbiAgZXF1aXBwZWRTa2luOiAnc2NvdXQnLFxuICBhY2hpZXZlbWVudHM6IFtdLFxuICBiZXN0VGltZXM6IHt9LFxuICBkYWlseUNvbXBsZXRlZERhdGU6ICcnLFxuICB0b3RhbERlYXRoczogMCxcbiAgdG90YWxUcmFwc1N1cnZpdmVkOiAwLFxuICBib3NzZXNEZWZlYXRlZDogMCxcbiAgbGVhZGVyYm9hcmQ6IFtcbiAgICB7IG5hbWU6ICdWRVgtMDknLCBsZXZlbDogMTAsIHRpbWVTZWM6IDQ4LjIsIG1vZGU6ICdjYW1wYWlnbicsIGRhdGU6ICcyMDI2LTEyLTIwJyB9LFxuICAgIHsgbmFtZTogJ0tJUkEnLCBsZXZlbDogNSwgdGltZVNlYzogMzQuNywgbW9kZTogJ2NhbXBhaWduJywgZGF0ZTogJzIwMjYtMTItMjInIH0sXG4gICAgeyBuYW1lOiAnR0hPU1QnLCBsZXZlbDogMSwgdGltZVNlYzogMjEuNCwgbW9kZTogJ2NhbXBhaWduJywgZGF0ZTogJzIwMjYtMTItMjQnIH0sXG4gIF0sXG4gIHNldHRpbmdzOiB7XG4gICAgdG91Y2hTZW5zaXRpdml0eTogMS4wLFxuICAgIGNhbWVyYVNlbnNpdGl2aXR5OiAxLjAsXG4gICAgc2hvd1RvdWNoQ29udHJvbHM6ICdhdXRvJyxcbiAgICBtdXRlZDogZmFsc2UsXG4gIH0sXG59O1xuXG5leHBvcnQgZnVuY3Rpb24gdG9kYXlEYXRlS2V5KCk6IHN0cmluZyB7XG4gIGNvbnN0IGQgPSBuZXcgRGF0ZSgpO1xuICBjb25zdCB5ID0gZC5nZXRGdWxsWWVhcigpO1xuICBjb25zdCBtID0gU3RyaW5nKGQuZ2V0TW9udGgoKSArIDEpLnBhZFN0YXJ0KDIsICcwJyk7XG4gIGNvbnN0IGRheSA9IFN0cmluZyhkLmdldERhdGUoKSkucGFkU3RhcnQoMiwgJzAnKTtcbiAgcmV0dXJuIGAke3l9LSR7bX0tJHtkYXl9YDtcbn1cblxuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGh5ZHJhdGVTYXZlKCk6IFByb21pc2U8U2F2ZURhdGE+IHtcbiAgY29uc3QgcmF3ID0gYXdhaXQgbG9hZFN0YXRlPFBhcnRpYWw8U2F2ZURhdGE+IHwgbnVsbD4oU0FWRV9LRVksIG51bGwpO1xuICBpZiAoIXJhdyB8fCB0eXBlb2YgcmF3ICE9PSAnb2JqZWN0Jykge1xuICAgIHJldHVybiBzdHJ1Y3R1cmVkQ2xvbmUoREVGQVVMVF9TQVZFKTtcbiAgfVxuICBjb25zdCBzID0gcmF3LnNldHRpbmdzICYmIHR5cGVvZiByYXcuc2V0dGluZ3MgPT09ICdvYmplY3QnID8gcmF3LnNldHRpbmdzIDogREVGQVVMVF9TQVZFLnNldHRpbmdzO1xuICByZXR1cm4ge1xuICAgIC4uLnN0cnVjdHVyZWRDbG9uZShERUZBVUxUX1NBVkUpLFxuICAgIC4uLnJhdyxcbiAgICB1bmxvY2tlZExldmVsOiBOdW1iZXIuaXNGaW5pdGUocmF3LnVubG9ja2VkTGV2ZWwpID8gTWF0aC5tYXgoMSwgTWF0aC5taW4oMTAwLCBNYXRoLmZsb29yKHJhdy51bmxvY2tlZExldmVsISkpKSA6IDEsXG4gICAgY3VycmVudExldmVsOiBOdW1iZXIuaXNGaW5pdGUocmF3LmN1cnJlbnRMZXZlbCkgPyBNYXRoLm1heCgxLCBNYXRoLm1pbigxMDAsIE1hdGguZmxvb3IocmF3LmN1cnJlbnRMZXZlbCEpKSkgOiAxLFxuICAgIGNvaW5zOiBOdW1iZXIuaXNGaW5pdGUocmF3LmNvaW5zKSA/IE1hdGgubWF4KDAsIE1hdGguZmxvb3IocmF3LmNvaW5zISkpIDogREVGQVVMVF9TQVZFLmNvaW5zLFxuICAgIG93bmVkU2tpbnM6IEFycmF5LmlzQXJyYXkocmF3Lm93bmVkU2tpbnMpICYmIHJhdy5vd25lZFNraW5zLmxlbmd0aCA+IDAgPyByYXcub3duZWRTa2lucyA6IFsnc2NvdXQnXSxcbiAgICBlcXVpcHBlZFNraW46IHR5cGVvZiByYXcuZXF1aXBwZWRTa2luID09PSAnc3RyaW5nJyA/IHJhdy5lcXVpcHBlZFNraW4gOiAnc2NvdXQnLFxuICAgIGFjaGlldmVtZW50czogQXJyYXkuaXNBcnJheShyYXcuYWNoaWV2ZW1lbnRzKSA/IHJhdy5hY2hpZXZlbWVudHMgOiBbXSxcbiAgICBiZXN0VGltZXM6IHJhdy5iZXN0VGltZXMgJiYgdHlwZW9mIHJhdy5iZXN0VGltZXMgPT09ICdvYmplY3QnID8gcmF3LmJlc3RUaW1lcyA6IHt9LFxuICAgIGRhaWx5Q29tcGxldGVkRGF0ZTogdHlwZW9mIHJhdy5kYWlseUNvbXBsZXRlZERhdGUgPT09ICdzdHJpbmcnID8gcmF3LmRhaWx5Q29tcGxldGVkRGF0ZSA6ICcnLFxuICAgIHRvdGFsRGVhdGhzOiBOdW1iZXIuaXNGaW5pdGUocmF3LnRvdGFsRGVhdGhzKSA/IE1hdGgubWF4KDAsIHJhdy50b3RhbERlYXRocyEpIDogMCxcbiAgICB0b3RhbFRyYXBzU3Vydml2ZWQ6IE51bWJlci5pc0Zpbml0ZShyYXcudG90YWxUcmFwc1N1cnZpdmVkKSA/IE1hdGgubWF4KDAsIHJhdy50b3RhbFRyYXBzU3Vydml2ZWQhKSA6IDAsXG4gICAgYm9zc2VzRGVmZWF0ZWQ6IE51bWJlci5pc0Zpbml0ZShyYXcuYm9zc2VzRGVmZWF0ZWQpID8gTWF0aC5tYXgoMCwgcmF3LmJvc3Nlc0RlZmVhdGVkISkgOiAwLFxuICAgIGxlYWRlcmJvYXJkOiBBcnJheS5pc0FycmF5KHJhdy5sZWFkZXJib2FyZCkgPyByYXcubGVhZGVyYm9hcmQuc2xpY2UoMCwgMjApIDogc3RydWN0dXJlZENsb25lKERFRkFVTFRfU0FWRS5sZWFkZXJib2FyZCksXG4gICAgc2V0dGluZ3M6IHtcbiAgICAgIHRvdWNoU2Vuc2l0aXZpdHk6IE51bWJlci5pc0Zpbml0ZShzLnRvdWNoU2Vuc2l0aXZpdHkpID8gTWF0aC5tYXgoMC41LCBNYXRoLm1pbigyLjAsIHMudG91Y2hTZW5zaXRpdml0eSkpIDogMS4wLFxuICAgICAgY2FtZXJhU2Vuc2l0aXZpdHk6IE51bWJlci5pc0Zpbml0ZShzLmNhbWVyYVNlbnNpdGl2aXR5KSA/IE1hdGgubWF4KDAuNSwgTWF0aC5taW4oMi4wLCBzLmNhbWVyYVNlbnNpdGl2aXR5KSkgOiAxLjAsXG4gICAgICBzaG93VG91Y2hDb250cm9sczogcy5zaG93VG91Y2hDb250cm9scyA9PT0gJ29uJyB8fCBzLnNob3dUb3VjaENvbnRyb2xzID09PSAnb2ZmJyA/IHMuc2hvd1RvdWNoQ29udHJvbHMgOiAnYXV0bycsXG4gICAgICBtdXRlZDogQm9vbGVhbihzLm11dGVkKSxcbiAgICB9LFxuICB9O1xufVxuXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gcGVyc2lzdFNhdmUoZGF0YTogU2F2ZURhdGEpOiBQcm9taXNlPHZvaWQ+IHtcbiAgYXdhaXQgc2F2ZVN0YXRlKFNBVkVfS0VZLCBkYXRhKTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGJpbmRBdXRvU2F2ZShnZXRTYXZlOiAoKSA9PiBTYXZlRGF0YSk6ICgpID0+IHZvaWQge1xuICByZXR1cm4gcmVnaXN0ZXJBdXRvU2F2ZSgoKSA9PiAoeyBbU0FWRV9LRVldOiBnZXRTYXZlKCkgfSksIHsgaW50ZXJ2YWxNczogMTIwMDAgfSk7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBncmFudEFjaGlldmVtZW50KGRhdGE6IFNhdmVEYXRhLCBpZDogc3RyaW5nKTogc3RyaW5nIHwgbnVsbCB7XG4gIGlmIChkYXRhLmFjaGlldmVtZW50cy5pbmNsdWRlcyhpZCkpIHJldHVybiBudWxsO1xuICBjb25zdCBkZWYgPSBBQ0hJRVZFTUVOVFMuZmluZCgoYSkgPT4gYS5pZCA9PT0gaWQpO1xuICBpZiAoIWRlZikgcmV0dXJuIG51bGw7XG4gIGRhdGEuYWNoaWV2ZW1lbnRzLnB1c2goaWQpO1xuICBkYXRhLmNvaW5zICs9IGRlZi5yZXdhcmQ7XG4gIHJldHVybiBgQUNISUVWRU1FTlQ6ICR7ZGVmLnRpdGxlfSAoKyR7ZGVmLnJld2FyZH0gQ09JTlMpYDtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIHJlY29yZExlYWRlcmJvYXJkKGRhdGE6IFNhdmVEYXRhLCBsZXZlbDogbnVtYmVyLCB0aW1lU2VjOiBudW1iZXIsIG1vZGU6IEdhbWVNb2RlKTogdm9pZCB7XG4gIGNvbnN0IGVudHJ5OiBMZWFkZXJib2FyZEVudHJ5ID0ge1xuICAgIG5hbWU6ICdZT1UnLFxuICAgIGxldmVsLFxuICAgIHRpbWVTZWM6IE1hdGgucm91bmQodGltZVNlYyAqIDEwKSAvIDEwLFxuICAgIG1vZGUsXG4gICAgZGF0ZTogdG9kYXlEYXRlS2V5KCksXG4gIH07XG4gIGRhdGEubGVhZGVyYm9hcmQucHVzaChlbnRyeSk7XG4gIGRhdGEubGVhZGVyYm9hcmQuc29ydCgoYSwgYikgPT4ge1xuICAgIGlmIChiLmxldmVsICE9PSBhLmxldmVsKSByZXR1cm4gYi5sZXZlbCAtIGEubGV2ZWw7XG4gICAgcmV0dXJuIGEudGltZVNlYyAtIGIudGltZVNlYztcbiAgfSk7XG4gIGlmIChkYXRhLmxlYWRlcmJvYXJkLmxlbmd0aCA+IDE1KSB7XG4gICAgZGF0YS5sZWFkZXJib2FyZC5sZW5ndGggPSAxNTtcbiAgfVxufVxuIiwgImltcG9ydCB0eXBlIHtcbiAgQm9zc0RlZixcbiAgQ2hlY2twb2ludERlZixcbiAgQ29pbkRlZixcbiAgRW5lbXlEZWYsXG4gIEVuZW15VHlwZSxcbiAgRmFrZUNoZWNrcG9pbnREZWYsXG4gIEdhbWVNb2RlLFxuICBJbGx1c29yeVdhbGxEZWYsXG4gIExldmVsRGVmLFxuICBQbGF0Zm9ybURlZixcbiAgU3VycHJpc2VEZWYsXG4gIFRyYXBEZWYsXG4gIFRyYXBUeXBlLFxufSBmcm9tICcuL3R5cGVzJztcbmltcG9ydCB7IGdldFdvcmxkVGhlbWUgfSBmcm9tICcuL3dvcmxkcyc7XG5pbXBvcnQgeyB0b2RheURhdGVLZXkgfSBmcm9tICcuL3N0b3JhZ2UnO1xuXG4vKiogRGV0ZXJtaW5pc3RpYyBQUk5HIChNdWxiZXJyeTMyKSBzbyBldmVyeSBsZXZlbCAxLi4xMDAgaXMgdW5pcXVlIHlldCByZXByb2R1Y2libGUgKi9cbmZ1bmN0aW9uIG11bGJlcnJ5MzIoc2VlZDogbnVtYmVyKTogKCkgPT4gbnVtYmVyIHtcbiAgbGV0IGEgPSBzZWVkID4+PiAwO1xuICByZXR1cm4gKCkgPT4ge1xuICAgIGEgfD0gMDtcbiAgICBhID0gKGEgKyAweDZkMmI3OWY1KSB8IDA7XG4gICAgbGV0IHQgPSBNYXRoLmltdWwoYSBeIChhID4+PiAxNSksIDEgfCBhKTtcbiAgICB0ID0gKHQgKyBNYXRoLmltdWwodCBeICh0ID4+PiA3KSwgNjEgfCB0KSkgXiB0O1xuICAgIHJldHVybiAoKHQgXiAodCA+Pj4gMTQpKSA+Pj4gMCkgLyA0Mjk0OTY3Mjk2O1xuICB9O1xufVxuXG5mdW5jdGlvbiBoYXNoU3RyaW5nKHN0cjogc3RyaW5nKTogbnVtYmVyIHtcbiAgbGV0IGggPSAyMTY2MTM2MjYxO1xuICBmb3IgKGxldCBpID0gMDsgaSA8IHN0ci5sZW5ndGg7IGkrKykge1xuICAgIGggXj0gc3RyLmNoYXJDb2RlQXQoaSk7XG4gICAgaCA9IE1hdGguaW11bChoLCAxNjc3NzYxOSk7XG4gIH1cbiAgcmV0dXJuIGggPj4+IDA7XG59XG5cbmNvbnN0IEFMTF9UUkFQUzogVHJhcFR5cGVbXSA9IFtcbiAgJ2NvbGxhcHNpbmdfZmxvb3InLFxuICAnaGlkZGVuX3NwaWtlcycsXG4gICdmYWtlX3BsYXRmb3JtJyxcbiAgJ3N3aW5naW5nX2JsYWRlJyxcbiAgJ2V4cGxvZGluZ19iYXJyZWwnLFxuICAnZGlzYXBwZWFyaW5nX2Rvb3InLFxuICAncm9sbGluZ19ib3VsZGVyJyxcbiAgJ2Zha2VfY2hlc3QnLFxuICAnaW52aXNpYmxlX3BsYXRmb3JtJyxcbiAgJ2ZhbGxpbmdfY2VpbGluZycsXG4gICdtb3Zpbmdfd2FsbCcsXG4gICdwaXRmYWxsX2hvbGUnLFxuXTtcblxuY29uc3QgQUxMX0VORU1JRVM6IEVuZW15VHlwZVtdID0gWydzdGFsa2VyJywgJ2NoYXNlcicsICdhbWJ1c2hlcicsICdtaW1pYycsICdsZWFybmVyJ107XG5cbmV4cG9ydCBmdW5jdGlvbiBnZW5lcmF0ZUxldmVsKGxldmVsTnVtYmVyOiBudW1iZXIsIG1vZGU6IEdhbWVNb2RlID0gJ2NhbXBhaWduJyk6IExldmVsRGVmIHtcbiAgY29uc3QgY2xhbXBlZExldmVsID0gTWF0aC5tYXgoMSwgTWF0aC5taW4oMTAwLCBNYXRoLmZsb29yKGxldmVsTnVtYmVyKSkpO1xuICBjb25zdCBpc0RhaWx5ID0gbW9kZSA9PT0gJ2RhaWx5JztcbiAgY29uc3QgaXNNcCA9IG1vZGUgPT09ICdtdWx0aXBsYXllcic7XG5cbiAgY29uc3Qgc2VlZCA9IGlzRGFpbHlcbiAgICA/IGhhc2hTdHJpbmcoYERBSUxZXyR7dG9kYXlEYXRlS2V5KCl9YClcbiAgICA6IGlzTXBcbiAgICAgID8gaGFzaFN0cmluZyhgTVBfUkFDRV8ke2NsYW1wZWRMZXZlbH1gKVxuICAgICAgOiBoYXNoU3RyaW5nKGBEVDNMX0xWTF8ke2NsYW1wZWRMZXZlbH1fVyR7TWF0aC5jZWlsKGNsYW1wZWRMZXZlbCAvIDEwKX1gKTtcblxuICBjb25zdCByYW5kID0gbXVsYmVycnkzMihzZWVkKTtcblxuICBjb25zdCB3b3JsZElkID0gaXNEYWlseVxuICAgID8gKE1hdGguZmxvb3IocmFuZCgpICogMTApICsgMSlcbiAgICA6IE1hdGguY2VpbChjbGFtcGVkTGV2ZWwgLyAxMCk7XG4gIGNvbnN0IHN0YWdlSW5Xb3JsZCA9IGlzRGFpbHkgPyA3IDogKChjbGFtcGVkTGV2ZWwgLSAxKSAlIDEwKSArIDE7XG4gIGNvbnN0IHRoZW1lID0gZ2V0V29ybGRUaGVtZSh3b3JsZElkKTtcbiAgY29uc3QgaXNCb3NzID0gIWlzRGFpbHkgJiYgIWlzTXAgJiYgc3RhZ2VJbldvcmxkID09PSAxMDtcblxuICAvLyBBZGFwdGl2ZSBkaWZmaWN1bHR5IGN1cnZlOiAwLjAgKExldmVsIDEpIC0+IDEuMCAoTGV2ZWwgMTAwKVxuICBjb25zdCBkaWZmID0gaXNEYWlseSA/IDAuNTUgOiBpc01wID8gMC40NSA6IChjbGFtcGVkTGV2ZWwgLSAxKSAvIDk5O1xuICBjb25zdCBsYW5lV2lkdGggPSBpc01wID8gMTAgOiBNYXRoLm1heCg2LjQsIDguMiAtIGRpZmYgKiAxLjQpO1xuXG4gIGNvbnN0IHBsYXRmb3JtczogUGxhdGZvcm1EZWZbXSA9IFtdO1xuICBjb25zdCB0cmFwczogVHJhcERlZltdID0gW107XG4gIGNvbnN0IGVuZW1pZXM6IEVuZW15RGVmW10gPSBbXTtcbiAgY29uc3QgY2hlY2twb2ludHM6IENoZWNrcG9pbnREZWZbXSA9IFtdO1xuICBjb25zdCBmYWtlQ2hlY2twb2ludHM6IEZha2VDaGVja3BvaW50RGVmW10gPSBbXTtcbiAgY29uc3QgaWxsdXNvcnlXYWxsczogSWxsdXNvcnlXYWxsRGVmW10gPSBbXTtcbiAgY29uc3QgY29pbnM6IENvaW5EZWZbXSA9IFtdO1xuICBjb25zdCBzdXJwcmlzZXM6IFN1cnByaXNlRGVmW10gPSBbXTtcblxuICBjb25zdCBpc0hhdW50ZWRGb3Jlc3QgPSB3b3JsZElkID09PSAyO1xuXG4gIGxldCBjdXJzb3JaID0gMDtcbiAgbGV0IHBsYXRJZCA9IDA7XG4gIGxldCB0cmFwSWQgPSAwO1xuICBsZXQgZW5lbXlJZCA9IDA7XG4gIGxldCBjb2luSWQgPSAwO1xuICBsZXQgY3BJZHggPSAwO1xuICBsZXQgZmFrZUNwSWQgPSAwO1xuICBsZXQgaWxsdXNvcnlXYWxsSWQgPSAwO1xuXG4gIGNvbnN0IGFkZFBsYXQgPSAoXG4gICAgeDogbnVtYmVyLFxuICAgIHk6IG51bWJlcixcbiAgICB6OiBudW1iZXIsXG4gICAgdzogbnVtYmVyLFxuICAgIGg6IG51bWJlcixcbiAgICBkOiBudW1iZXIsXG4gICAga2luZDogUGxhdGZvcm1EZWZbJ2tpbmQnXSA9ICdzb2xpZCcsXG4gICAgY29sb3I/OiBudW1iZXJcbiAgKSA9PiB7XG4gICAgcGxhdGZvcm1zLnB1c2goeyBpZDogYHBfJHtwbGF0SWQrK31gLCB4LCB5LCB6LCB3LCBoLCBkLCBraW5kLCBjb2xvciB9KTtcbiAgfTtcblxuICAvLyAxLiBTYWZlIFN0YXJ0aW5nIFBsYXRmb3JtICh1bm9ic3RydWN0ZWQgZm9yd2FyZCBzaWdodGxpbmUhKVxuICBhZGRQbGF0KDAsIC0wLjUsIDAsIGxhbmVXaWR0aCwgMSwgMTQsICdzb2xpZCcpO1xuICAvLyBTdWJ0bGUgZnJhbWluZyBwaWxsYXJzIG9uIGxlZnQvcmlnaHQgZWRnZXMgZmFyIGZyb20gY2VudGVyIHNpZ2h0bGluZVxuICBhZGRQbGF0KC1sYW5lV2lkdGggKiAwLjUgLSAwLjYsIDIuMCwgLTQsIDEuMCwgNS4wLCAxLjAsICd3YWxsJyk7XG4gIGFkZFBsYXQobGFuZVdpZHRoICogMC41ICsgMC42LCAyLjAsIC00LCAxLjAsIDUuMCwgMS4wLCAnd2FsbCcpO1xuICAvLyBJbnRyb2R1Y3RvcnkgY29pbiB0cmFpbCBndWlkaW5nIHBsYXllciBmb3J3YXJkXG4gIGNvaW5zLnB1c2goeyBpZDogYGNfJHtjb2luSWQrK31gLCB4OiAwLCB5OiAxLjAsIHo6IC00LCB2YWx1ZTogMSB9KTtcbiAgY29pbnMucHVzaCh7IGlkOiBgY18ke2NvaW5JZCsrfWAsIHg6IDAsIHk6IDEuMCwgejogLTYuNSwgdmFsdWU6IDEgfSk7XG5cbiAgY3Vyc29yWiA9IC03O1xuXG4gIC8vIEhvdyBtYW55IGdhdW50bGV0IHNlZ21lbnRzIGJlZm9yZSBnb2FsL2Jvc3NcbiAgY29uc3Qgc2VnbWVudENvdW50ID0gaXNCb3NzID8gNSA6IGlzTXAgPyA2IDogTWF0aC5taW4oMTAsIDUgKyBNYXRoLmZsb29yKHdvcmxkSWQgKiAwLjQpICsgKHN0YWdlSW5Xb3JsZCA+IDUgPyAxIDogMCkpO1xuXG4gIC8vIFVubG9jayB0cmFwIHBvb2wgcHJvZ3Jlc3NpdmVseSBzbyBlYXJseSBsZXZlbHMgdGVhY2ggY2xlYW5seSBhbmQgbGF0ZXIgbGV2ZWxzIG1peCBldmVyeXRoaW5nXG4gIGNvbnN0IG1heFRyYXBJbmRleCA9IE1hdGgubWluKEFMTF9UUkFQUy5sZW5ndGgsIDQgKyBNYXRoLmZsb29yKChjbGFtcGVkTGV2ZWwgLSAxKSAqIDAuNSkgKyB3b3JsZElkKTtcbiAgY29uc3QgYXZhaWxhYmxlVHJhcHMgPSBBTExfVFJBUFMuc2xpY2UoMCwgbWF4VHJhcEluZGV4KTtcblxuICBsZXQgbGFzdFRyYXA6IFRyYXBUeXBlIHwgbnVsbCA9IG51bGw7XG5cbiAgZm9yIChsZXQgc2VnID0gMDsgc2VnIDwgc2VnbWVudENvdW50OyBzZWcrKykge1xuICAgIC8vIFBpY2sgYSB0cmFwIHR5cGUgd2l0aG91dCByZXBlYXRpbmcgdGhlIGltbWVkaWF0ZSBwcmV2aW91cyBzZWdtZW50J3MgdHJhcFxuICAgIGxldCBjaG9zZW5UcmFwOiBUcmFwVHlwZTtcbiAgICBpZiAoY2xhbXBlZExldmVsID09PSAxICYmIHNlZyA9PT0gMCkge1xuICAgICAgY2hvc2VuVHJhcCA9ICdjb2xsYXBzaW5nX2Zsb29yJztcbiAgICB9IGVsc2UgaWYgKGNsYW1wZWRMZXZlbCA9PT0gMSAmJiBzZWcgPT09IDEpIHtcbiAgICAgIGNob3NlblRyYXAgPSAnc3dpbmdpbmdfYmxhZGUnO1xuICAgIH0gZWxzZSBpZiAoY2xhbXBlZExldmVsID09PSAxICYmIHNlZyA9PT0gMikge1xuICAgICAgY2hvc2VuVHJhcCA9ICdoaWRkZW5fc3Bpa2VzJztcbiAgICB9IGVsc2UgaWYgKGNsYW1wZWRMZXZlbCA9PT0gMSAmJiBzZWcgPT09IDMpIHtcbiAgICAgIGNob3NlblRyYXAgPSAnZmFrZV9jaGVzdCc7XG4gICAgfSBlbHNlIGlmIChjbGFtcGVkTGV2ZWwgPT09IDEgJiYgc2VnID09PSA0KSB7XG4gICAgICBjaG9zZW5UcmFwID0gJ3JvbGxpbmdfYm91bGRlcic7XG4gICAgfSBlbHNlIHtcbiAgICAgIGxldCBndWFyZCA9IDA7XG4gICAgICBkbyB7XG4gICAgICAgIGNob3NlblRyYXAgPSBhdmFpbGFibGVUcmFwc1tNYXRoLmZsb29yKHJhbmQoKSAqIGF2YWlsYWJsZVRyYXBzLmxlbmd0aCldO1xuICAgICAgICBndWFyZCsrO1xuICAgICAgfSB3aGlsZSAoY2hvc2VuVHJhcCA9PT0gbGFzdFRyYXAgJiYgZ3VhcmQgPCA2KTtcbiAgICB9XG4gICAgbGFzdFRyYXAgPSBjaG9zZW5UcmFwO1xuXG4gICAgY29uc3Qgc2VnRGVwdGggPSAxNjtcbiAgICBjb25zdCBzZWdDZW50ZXJaID0gY3Vyc29yWiAtIHNlZ0RlcHRoICogMC41O1xuXG4gICAgLy8gQnVpbGQgc2VnbWVudCBnZW9tZXRyeSAmIHRyYXBcbiAgICBzd2l0Y2ggKGNob3NlblRyYXApIHtcbiAgICAgIGNhc2UgJ2NvbGxhcHNpbmdfZmxvb3InOiB7XG4gICAgICAgIC8vIFNpZGUgc29saWQgc2FmZXR5IHN0cmlwcz8gTm8sIGFsdGVybmF0aW5nIGNvbGxhcHNpbmcgdGlsZXMgd2l0aCBqdW1wYWJsZSBnYXBzIVxuICAgICAgICBhZGRQbGF0KDAsIC0wLjUsIGN1cnNvclogLSAyLCBsYW5lV2lkdGgsIDEsIDQsICdzb2xpZCcpO1xuICAgICAgICBmb3IgKGxldCByID0gMDsgciA8IDM7IHIrKykge1xuICAgICAgICAgIGNvbnN0IHJ6ID0gY3Vyc29yWiAtIDUuNSAtIHIgKiAzLjQ7XG4gICAgICAgICAgYWRkUGxhdCgtbGFuZVdpZHRoICogMC4yNSwgLTAuNSwgcnosIGxhbmVXaWR0aCAqIDAuNDYsIDAuOCwgMy4wLCAnY29sbGFwc2luZycpO1xuICAgICAgICAgIGFkZFBsYXQobGFuZVdpZHRoICogMC4yNSwgLTAuNSwgcnosIGxhbmVXaWR0aCAqIDAuNDYsIDAuOCwgMy4wLCAnY29sbGFwc2luZycpO1xuICAgICAgICAgIGlmIChyID09PSAxKSBjb2lucy5wdXNoKHsgaWQ6IGBjXyR7Y29pbklkKyt9YCwgeDogKHJhbmQoKSA+IDAuNSA/IDEgOiAtMSkgKiAxLjQsIHk6IDEuMiwgejogcnosIHZhbHVlOiAyIH0pO1xuICAgICAgICB9XG4gICAgICAgIGFkZFBsYXQoMCwgLTAuNSwgY3Vyc29yWiAtIHNlZ0RlcHRoICsgMSwgbGFuZVdpZHRoLCAxLCAyLjUsICdzb2xpZCcpO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnZmFrZV9wbGF0Zm9ybSc6IHtcbiAgICAgICAgLy8gQnJpZGdlIHNwbGl0IGludG8gMiBsYW5lczogb25lIHNvbGlkLCBvbmUgZmFrZSB0aGF0IHNoYXR0ZXJzIVxuICAgICAgICBhZGRQbGF0KDAsIC0wLjUsIGN1cnNvclogLSAxLjUsIGxhbmVXaWR0aCwgMSwgMywgJ3NvbGlkJyk7XG4gICAgICAgIGNvbnN0IHNhZmVMZWZ0ID0gcmFuZCgpID4gMC41O1xuICAgICAgICBjb25zdCBsZWZ0S2luZCA9IHNhZmVMZWZ0ID8gJ3NvbGlkJyA6ICdmYWtlJztcbiAgICAgICAgY29uc3QgcmlnaHRLaW5kID0gc2FmZUxlZnQgPyAnZmFrZScgOiAnc29saWQnO1xuICAgICAgICBhZGRQbGF0KC1sYW5lV2lkdGggKiAwLjI2LCAtMC41LCBzZWdDZW50ZXJaLCBsYW5lV2lkdGggKiAwLjQyLCAwLjgsIDEwLCBsZWZ0S2luZCk7XG4gICAgICAgIGFkZFBsYXQobGFuZVdpZHRoICogMC4yNiwgLTAuNSwgc2VnQ2VudGVyWiwgbGFuZVdpZHRoICogMC40MiwgMC44LCAxMCwgcmlnaHRLaW5kKTtcbiAgICAgICAgLy8gU3VidGxlIGNvaW5zIGx1cmUgb250byB0aGUgZmFrZSBvciByZXdhcmQgdGhlIHJlYWwgb25lXG4gICAgICAgIGNvaW5zLnB1c2goeyBpZDogYGNfJHtjb2luSWQrK31gLCB4OiAoc2FmZUxlZnQgPyAtMSA6IDEpICogbGFuZVdpZHRoICogMC4yNiwgeTogMS4xLCB6OiBzZWdDZW50ZXJaLCB2YWx1ZTogMiB9KTtcbiAgICAgICAgYWRkUGxhdCgwLCAtMC41LCBjdXJzb3JaIC0gc2VnRGVwdGggKyAxLjUsIGxhbmVXaWR0aCwgMSwgMywgJ3NvbGlkJyk7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdpbnZpc2libGVfcGxhdGZvcm0nOiB7XG4gICAgICAgIGFkZFBsYXQoMCwgLTAuNSwgY3Vyc29yWiAtIDIsIGxhbmVXaWR0aCwgMSwgNCwgJ3NvbGlkJyk7XG4gICAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMzsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgaXggPSAoaSAlIDIgPT09IDAgPyAtMSA6IDEpICogMS42O1xuICAgICAgICAgIGNvbnN0IGl6ID0gY3Vyc29yWiAtIDUuOCAtIGkgKiAzLjI7XG4gICAgICAgICAgYWRkUGxhdChpeCwgLTAuNDUsIGl6LCAyLjgsIDAuNSwgMi42LCAnaW52aXNpYmxlJyk7XG4gICAgICAgICAgY29pbnMucHVzaCh7IGlkOiBgY18ke2NvaW5JZCsrfWAsIHg6IGl4LCB5OiAxLjEsIHo6IGl6LCB2YWx1ZTogMiB9KTtcbiAgICAgICAgfVxuICAgICAgICBhZGRQbGF0KDAsIC0wLjUsIGN1cnNvclogLSBzZWdEZXB0aCArIDEuNSwgbGFuZVdpZHRoLCAxLCAzLCAnc29saWQnKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG5cbiAgICAgIGNhc2UgJ3BpdGZhbGxfaG9sZSc6IHtcbiAgICAgICAgYWRkUGxhdCgwLCAtMC41LCBjdXJzb3JaIC0gMi41LCBsYW5lV2lkdGgsIDEsIDUsICdzb2xpZCcpO1xuICAgICAgICBhZGRQbGF0KDAsIC0wLjUsIHNlZ0NlbnRlclosIGxhbmVXaWR0aCwgMC43LCA1LjIsICdwaXRmYWxsJyk7XG4gICAgICAgIGFkZFBsYXQoMCwgLTAuNSwgY3Vyc29yWiAtIHNlZ0RlcHRoICsgMi41LCBsYW5lV2lkdGgsIDEsIDUuOCwgJ3NvbGlkJyk7XG4gICAgICAgIGNvaW5zLnB1c2goeyBpZDogYGNfJHtjb2luSWQrK31gLCB4OiAwLCB5OiAyLjEsIHo6IHNlZ0NlbnRlclosIHZhbHVlOiAzIH0pO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnc3dpbmdpbmdfYmxhZGUnOiB7XG4gICAgICAgIGFkZFBsYXQoMCwgLTAuNSwgc2VnQ2VudGVyWiwgbGFuZVdpZHRoLCAxLCBzZWdEZXB0aCwgJ3NvbGlkJyk7XG4gICAgICAgIHRyYXBzLnB1c2goe1xuICAgICAgICAgIGlkOiBgdF8ke3RyYXBJZCsrfWAsXG4gICAgICAgICAgdHlwZTogJ3N3aW5naW5nX2JsYWRlJyxcbiAgICAgICAgICB4OiAwLFxuICAgICAgICAgIHk6IDQuOCxcbiAgICAgICAgICB6OiBjdXJzb3JaIC0gNS41LFxuICAgICAgICAgIHc6IGxhbmVXaWR0aCxcbiAgICAgICAgICBzcGVlZDogMS45ICsgZGlmZiAqIDEuMyxcbiAgICAgICAgICBwaGFzZTogcmFuZCgpICogTWF0aC5QSSAqIDIsXG4gICAgICAgIH0pO1xuICAgICAgICB0cmFwcy5wdXNoKHtcbiAgICAgICAgICBpZDogYHRfJHt0cmFwSWQrK31gLFxuICAgICAgICAgIHR5cGU6ICdzd2luZ2luZ19ibGFkZScsXG4gICAgICAgICAgeDogMCxcbiAgICAgICAgICB5OiA0LjgsXG4gICAgICAgICAgejogY3Vyc29yWiAtIDExLjUsXG4gICAgICAgICAgdzogbGFuZVdpZHRoLFxuICAgICAgICAgIHNwZWVkOiAyLjEgKyBkaWZmICogMS40LFxuICAgICAgICAgIHBoYXNlOiByYW5kKCkgKiBNYXRoLlBJICogMiArIDEuNSxcbiAgICAgICAgfSk7XG4gICAgICAgIGNvaW5zLnB1c2goeyBpZDogYGNfJHtjb2luSWQrK31gLCB4OiAwLCB5OiAxLjAsIHo6IHNlZ0NlbnRlclosIHZhbHVlOiAyIH0pO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnaGlkZGVuX3NwaWtlcyc6IHtcbiAgICAgICAgYWRkUGxhdCgwLCAtMC41LCBzZWdDZW50ZXJaLCBsYW5lV2lkdGgsIDEsIHNlZ0RlcHRoLCAnc29saWQnKTtcbiAgICAgICAgLy8gU2lkZSB3YWxscyB3aXRoIGhpZGRlbiB3YWxsIHNwaWtlcyArIGZsb29yIHNwaWtlcyAobGVhdmUgc2VnIDIgb3BlbiBmb3Igc2VjcmV0IGFsY292ZSlcbiAgICAgICAgaWYgKHNlZyAhPT0gMikge1xuICAgICAgICAgIGFkZFBsYXQoLWxhbmVXaWR0aCAqIDAuNSAtIDAuNSwgMS41LCBzZWdDZW50ZXJaLCAxLCA0LCBzZWdEZXB0aCwgJ3dhbGwnKTtcbiAgICAgICAgICBhZGRQbGF0KGxhbmVXaWR0aCAqIDAuNSArIDAuNSwgMS41LCBzZWdDZW50ZXJaLCAxLCA0LCBzZWdEZXB0aCwgJ3dhbGwnKTtcbiAgICAgICAgfVxuICAgICAgICBmb3IgKGxldCBrID0gMDsgayA8IDM7IGsrKykge1xuICAgICAgICAgIHRyYXBzLnB1c2goe1xuICAgICAgICAgICAgaWQ6IGB0XyR7dHJhcElkKyt9YCxcbiAgICAgICAgICAgIHR5cGU6ICdoaWRkZW5fc3Bpa2VzJyxcbiAgICAgICAgICAgIHg6IChrICUgMiA9PT0gMCA/IC0xIDogMSkgKiAobGFuZVdpZHRoICogMC4yMiksXG4gICAgICAgICAgICB5OiAwLFxuICAgICAgICAgICAgejogY3Vyc29yWiAtIDQgLSBrICogNCxcbiAgICAgICAgICAgIHc6IGxhbmVXaWR0aCAqIDAuNDQsXG4gICAgICAgICAgICBkOiAyLjAsXG4gICAgICAgICAgICBzcGVlZDogMS44ICsgZGlmZiAqIDEuMCxcbiAgICAgICAgICAgIHBoYXNlOiBrICogMS4zLFxuICAgICAgICAgIH0pO1xuICAgICAgICB9XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdleHBsb2RpbmdfYmFycmVsJzoge1xuICAgICAgICBhZGRQbGF0KDAsIC0wLjUsIHNlZ0NlbnRlclosIGxhbmVXaWR0aCwgMSwgc2VnRGVwdGgsICdzb2xpZCcpO1xuICAgICAgICBmb3IgKGxldCBiID0gMDsgYiA8IDM7IGIrKykge1xuICAgICAgICAgIGNvbnN0IGJ4ID0gKGIgLSAxKSAqIChsYW5lV2lkdGggKiAwLjI2KTtcbiAgICAgICAgICBjb25zdCBieiA9IGN1cnNvclogLSA0LjUgLSBiICogMy41O1xuICAgICAgICAgIHRyYXBzLnB1c2goe1xuICAgICAgICAgICAgaWQ6IGB0XyR7dHJhcElkKyt9YCxcbiAgICAgICAgICAgIHR5cGU6ICdleHBsb2RpbmdfYmFycmVsJyxcbiAgICAgICAgICAgIHg6IGJ4LFxuICAgICAgICAgICAgeTogMCxcbiAgICAgICAgICAgIHo6IGJ6LFxuICAgICAgICAgIH0pO1xuICAgICAgICB9XG4gICAgICAgIGNvaW5zLnB1c2goeyBpZDogYGNfJHtjb2luSWQrK31gLCB4OiAwLCB5OiAxLjEsIHo6IGN1cnNvclogLSAxMywgdmFsdWU6IDIgfSk7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdkaXNhcHBlYXJpbmdfZG9vcic6IHtcbiAgICAgICAgYWRkUGxhdCgwLCAtMC41LCBzZWdDZW50ZXJaLCBsYW5lV2lkdGgsIDEsIHNlZ0RlcHRoLCAnc29saWQnKTtcbiAgICAgICAgLy8gTG93IGNsZWFyYW5jZSBsaW50ZWwgb3ZlcmhlYWQgc28gcGxheWVyIGNhbiBhbHNvIHNsaWRlIHVuZGVyIHdoZW4gZG9vciBmbGlja2VycyFcbiAgICAgICAgdHJhcHMucHVzaCh7XG4gICAgICAgICAgaWQ6IGB0XyR7dHJhcElkKyt9YCxcbiAgICAgICAgICB0eXBlOiAnZGlzYXBwZWFyaW5nX2Rvb3InLFxuICAgICAgICAgIHg6IDAsXG4gICAgICAgICAgeTogMCxcbiAgICAgICAgICB6OiBzZWdDZW50ZXJaLFxuICAgICAgICAgIHc6IGxhbmVXaWR0aCxcbiAgICAgICAgICBoOiAzLjYsXG4gICAgICAgICAgc3BlZWQ6IDEuNCArIGRpZmYgKiAwLjksXG4gICAgICAgICAgcGhhc2U6IHJhbmQoKSAqIE1hdGguUEksXG4gICAgICAgIH0pO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAncm9sbGluZ19ib3VsZGVyJzoge1xuICAgICAgICBhZGRQbGF0KDAsIC0wLjUsIHNlZ0NlbnRlclosIGxhbmVXaWR0aCwgMSwgc2VnRGVwdGgsICdzb2xpZCcpO1xuICAgICAgICBjb25zdCBsYW5lWCA9IChyYW5kKCkgPiAwLjUgPyAxIDogLTEpICogKGxhbmVXaWR0aCAqIDAuMTYpO1xuICAgICAgICB0cmFwcy5wdXNoKHtcbiAgICAgICAgICBpZDogYHRfJHt0cmFwSWQrK31gLFxuICAgICAgICAgIHR5cGU6ICdyb2xsaW5nX2JvdWxkZXInLFxuICAgICAgICAgIHg6IGxhbmVYLFxuICAgICAgICAgIHk6IDEuNDUsXG4gICAgICAgICAgejogY3Vyc29yWiAtIHNlZ0RlcHRoIC0gMixcbiAgICAgICAgICBzcGVlZDogOS41ICsgZGlmZiAqIDQuNSxcbiAgICAgICAgICB0cmlnZ2VyWjogY3Vyc29yWiAtIDIuNSxcbiAgICAgICAgfSk7XG4gICAgICAgIGNvaW5zLnB1c2goeyBpZDogYGNfJHtjb2luSWQrK31gLCB4OiAtbGFuZVgsIHk6IDEuMCwgejogc2VnQ2VudGVyWiwgdmFsdWU6IDMgfSk7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdmYWtlX2NoZXN0Jzoge1xuICAgICAgICBhZGRQbGF0KDAsIC0wLjUsIHNlZ0NlbnRlclosIGxhbmVXaWR0aCwgMSwgc2VnRGVwdGgsICdzb2xpZCcpO1xuICAgICAgICAvLyBTZWNyZXQgc2lkZSBhbGNvdmUgd2l0aCB0d28gY2hlc3RzOiBvbmUgcmVhbCByZXdhcmQsIG9uZSBtaW1pYy9ib21iIVxuICAgICAgICBjb25zdCByZWFsTGVmdCA9IHJhbmQoKSA+IDAuNTtcbiAgICAgICAgdHJhcHMucHVzaCh7XG4gICAgICAgICAgaWQ6IGB0XyR7dHJhcElkKyt9YCxcbiAgICAgICAgICB0eXBlOiAnZmFrZV9jaGVzdCcsXG4gICAgICAgICAgeDogLWxhbmVXaWR0aCAqIDAuMjgsXG4gICAgICAgICAgeTogMCxcbiAgICAgICAgICB6OiBzZWdDZW50ZXJaLFxuICAgICAgICAgIGlzUmV3YXJkOiByZWFsTGVmdCxcbiAgICAgICAgfSk7XG4gICAgICAgIHRyYXBzLnB1c2goe1xuICAgICAgICAgIGlkOiBgdF8ke3RyYXBJZCsrfWAsXG4gICAgICAgICAgdHlwZTogJ2Zha2VfY2hlc3QnLFxuICAgICAgICAgIHg6IGxhbmVXaWR0aCAqIDAuMjgsXG4gICAgICAgICAgeTogMCxcbiAgICAgICAgICB6OiBzZWdDZW50ZXJaLFxuICAgICAgICAgIGlzUmV3YXJkOiAhcmVhbExlZnQsXG4gICAgICAgIH0pO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnZmFsbGluZ19jZWlsaW5nJzoge1xuICAgICAgICBhZGRQbGF0KDAsIC0wLjUsIHNlZ0NlbnRlclosIGxhbmVXaWR0aCwgMSwgc2VnRGVwdGgsICdzb2xpZCcpO1xuICAgICAgICB0cmFwcy5wdXNoKHtcbiAgICAgICAgICBpZDogYHRfJHt0cmFwSWQrK31gLFxuICAgICAgICAgIHR5cGU6ICdmYWxsaW5nX2NlaWxpbmcnLFxuICAgICAgICAgIHg6IDAsXG4gICAgICAgICAgeTogNC41LFxuICAgICAgICAgIHo6IGN1cnNvclogLSA2LFxuICAgICAgICAgIHc6IGxhbmVXaWR0aCAqIDAuODUsXG4gICAgICAgICAgZDogMy44LFxuICAgICAgICAgIHNwZWVkOiAxLjcgKyBkaWZmICogMS4xLFxuICAgICAgICAgIHBoYXNlOiAwLFxuICAgICAgICB9KTtcbiAgICAgICAgdHJhcHMucHVzaCh7XG4gICAgICAgICAgaWQ6IGB0XyR7dHJhcElkKyt9YCxcbiAgICAgICAgICB0eXBlOiAnZmFsbGluZ19jZWlsaW5nJyxcbiAgICAgICAgICB4OiAwLFxuICAgICAgICAgIHk6IDQuNSxcbiAgICAgICAgICB6OiBjdXJzb3JaIC0gMTIsXG4gICAgICAgICAgdzogbGFuZVdpZHRoICogMC44NSxcbiAgICAgICAgICBkOiAzLjgsXG4gICAgICAgICAgc3BlZWQ6IDEuNyArIGRpZmYgKiAxLjEsXG4gICAgICAgICAgcGhhc2U6IE1hdGguUEksXG4gICAgICAgIH0pO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnbW92aW5nX3dhbGwnOiB7XG4gICAgICAgIGFkZFBsYXQoMCwgLTAuNSwgc2VnQ2VudGVyWiwgbGFuZVdpZHRoLCAxLCBzZWdEZXB0aCwgJ3NvbGlkJyk7XG4gICAgICAgIHRyYXBzLnB1c2goe1xuICAgICAgICAgIGlkOiBgdF8ke3RyYXBJZCsrfWAsXG4gICAgICAgICAgdHlwZTogJ21vdmluZ193YWxsJyxcbiAgICAgICAgICB4OiAtbGFuZVdpZHRoICogMC40NSxcbiAgICAgICAgICB5OiAxLjUsXG4gICAgICAgICAgejogY3Vyc29yWiAtIDYsXG4gICAgICAgICAgdzogbGFuZVdpZHRoICogMC40NixcbiAgICAgICAgICBoOiAzLjAsXG4gICAgICAgICAgZDogMi42LFxuICAgICAgICAgIHNwZWVkOiAyLjAgKyBkaWZmICogMS4yLFxuICAgICAgICAgIHBoYXNlOiAwLFxuICAgICAgICB9KTtcbiAgICAgICAgdHJhcHMucHVzaCh7XG4gICAgICAgICAgaWQ6IGB0XyR7dHJhcElkKyt9YCxcbiAgICAgICAgICB0eXBlOiAnbW92aW5nX3dhbGwnLFxuICAgICAgICAgIHg6IGxhbmVXaWR0aCAqIDAuNDUsXG4gICAgICAgICAgeTogMS41LFxuICAgICAgICAgIHo6IGN1cnNvclogLSAxMS41LFxuICAgICAgICAgIHc6IGxhbmVXaWR0aCAqIDAuNDYsXG4gICAgICAgICAgaDogMy4wLFxuICAgICAgICAgIGQ6IDIuNixcbiAgICAgICAgICBzcGVlZDogMi4wICsgZGlmZiAqIDEuMixcbiAgICAgICAgICBwaGFzZTogTWF0aC5QSSxcbiAgICAgICAgfSk7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBkZWZhdWx0OiB7XG4gICAgICAgIGFkZFBsYXQoMCwgLTAuNSwgc2VnQ2VudGVyWiwgbGFuZVdpZHRoLCAxLCBzZWdEZXB0aCwgJ3NvbGlkJyk7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIEFkZCBlbmVtaWVzIG9uIHNlbGVjdCBzZWdtZW50cyAoc2NhbGluZyB3aXRoIHdvcmxkICYgc3RhZ2UpXG4gICAgY29uc3Qgc2hvdWxkU3Bhd25FbmVteSA9IHNlZyA+PSAxICYmIChzZWcgJSAyID09PSAxIHx8IHJhbmQoKSA8IDAuMzUgKyBkaWZmICogMC40NSk7XG4gICAgaWYgKHNob3VsZFNwYXduRW5lbXkgJiYgY2hvc2VuVHJhcCAhPT0gJ2NvbGxhcHNpbmdfZmxvb3InICYmIGNob3NlblRyYXAgIT09ICdpbnZpc2libGVfcGxhdGZvcm0nICYmIGNob3NlblRyYXAgIT09ICdmYWtlX3BsYXRmb3JtJykge1xuICAgICAgY29uc3QgZVR5cGUgPSBBTExfRU5FTUlFU1sod29ybGRJZCArIHNlZyArIE1hdGguZmxvb3IocmFuZCgpICogMykpICUgQUxMX0VORU1JRVMubGVuZ3RoXTtcbiAgICAgIGVuZW1pZXMucHVzaCh7XG4gICAgICAgIGlkOiBgZV8ke2VuZW15SWQrK31gLFxuICAgICAgICB0eXBlOiBlVHlwZSxcbiAgICAgICAgeDogKHJhbmQoKSAtIDAuNSkgKiAobGFuZVdpZHRoICogMC41KSxcbiAgICAgICAgeTogMCxcbiAgICAgICAgejogc2VnQ2VudGVyWiAtIDEuNSxcbiAgICAgICAgcGF0cm9sV2lkdGg6IGxhbmVXaWR0aCAqIDAuMzgsXG4gICAgICAgIHNwZWVkOiAzLjAgKyBkaWZmICogMi42LFxuICAgICAgICB0cmlnZ2VyWjogY3Vyc29yWiAtIDIuMCxcbiAgICAgIH0pO1xuICAgIH1cblxuICAgIC8vIFNlY3JldCBzaWRlIHJlbGljIGFsY292ZSBvbiBzZWdtZW50IDJcbiAgICBpZiAoc2VnID09PSAyKSB7XG4gICAgICBjb25zdCBzaWRlID0gcmFuZCgpID4gMC41ID8gMSA6IC0xO1xuICAgICAgY29uc3QgcnggPSBzaWRlICogKGxhbmVXaWR0aCAqIDAuNSArIDIuNCk7XG4gICAgICBhZGRQbGF0KHJ4LCAtMC41LCBzZWdDZW50ZXJaLCA0LjAsIDEsIDQuNSwgJ3NvbGlkJyk7XG4gICAgICBjb2lucy5wdXNoKHsgaWQ6IGBjXyR7Y29pbklkKyt9YCwgeDogcngsIHk6IDEuMiwgejogc2VnQ2VudGVyWiwgdmFsdWU6IDEwLCBpc1JlbGljOiB0cnVlIH0pO1xuICAgICAgaWYgKGlzSGF1bnRlZEZvcmVzdCkge1xuICAgICAgICAvLyBXb3JsZCAyOiBDb25jZWFsIHRoZSBzZWNyZXQgYWxjb3ZlIGJlaGluZCBhIHNvbGlkLWxvb2tpbmcgcGFzcy10aHJvdWdoIGlsbHVzb3J5IHdhbGxcbiAgICAgICAgY29pbnMucHVzaCh7IGlkOiBgY18ke2NvaW5JZCsrfWAsIHg6IHJ4LCB5OiAxLjAsIHo6IHNlZ0NlbnRlclogKyAxLjIsIHZhbHVlOiAyIH0pO1xuICAgICAgICBjb2lucy5wdXNoKHsgaWQ6IGBjXyR7Y29pbklkKyt9YCwgeDogcngsIHk6IDEuMCwgejogc2VnQ2VudGVyWiAtIDEuMiwgdmFsdWU6IDIgfSk7XG4gICAgICAgIGlsbHVzb3J5V2FsbHMucHVzaCh7XG4gICAgICAgICAgaWQ6IGBpd18ke2lsbHVzb3J5V2FsbElkKyt9YCxcbiAgICAgICAgICB4OiBzaWRlICogKGxhbmVXaWR0aCAqIDAuNSArIDAuMzIpLFxuICAgICAgICAgIHk6IDEuOCxcbiAgICAgICAgICB6OiBzZWdDZW50ZXJaLFxuICAgICAgICAgIHc6IDAuNyxcbiAgICAgICAgICBoOiAzLjYsXG4gICAgICAgICAgZDogNC41LFxuICAgICAgICAgIGJlaGF2aW9yOiAncGFzc190aHJvdWdoJyxcbiAgICAgICAgICByZXZlYWxNZXNzYWdlOiAnSUxMVVNPUlkgV0FMTCEgU0VDUkVUIEFMQ09WRSBSRVZFQUxFRCEnLFxuICAgICAgICB9KTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBXb3JsZCAyIEhhdW50ZWQgRm9yZXN0OiBQYXRoLWJsb2NraW5nIGZha2UgZGVhZC1lbmQgd2FsbHMgdGhhdCBkaXNzb2x2ZSBvbiBhcHByb2FjaFxuICAgIGlmIChpc0hhdW50ZWRGb3Jlc3QgJiYgKHNlZyA9PT0gMSB8fCAoc2VnID09PSA0ICYmIHNlZ21lbnRDb3VudCA+PSA1KSkpIHtcbiAgICAgIGNvbnN0IHdhbGxaID0gc2VnQ2VudGVyWiArIDEuODtcbiAgICAgIC8vIEZyYW1lIHRoZSBpbGx1c29yeSBiYXJyaWVyIHdpdGggc2hvcnQgc29saWQgc2lkZSBwaWxsYXJzIHNvIGl0IHJlYWRzIGxpa2UgYSByZWFsIGRlYWQtZW5kXG4gICAgICBhZGRQbGF0KC1sYW5lV2lkdGggKiAwLjUgLSAwLjU1LCAxLjksIHdhbGxaLCAxLjAsIDMuOCwgMS4xLCAnd2FsbCcpO1xuICAgICAgYWRkUGxhdChsYW5lV2lkdGggKiAwLjUgKyAwLjU1LCAxLjksIHdhbGxaLCAxLjAsIDMuOCwgMS4xLCAnd2FsbCcpO1xuXG4gICAgICBsZXQgbGlua2VkRW5lbXlJZDogc3RyaW5nIHwgdW5kZWZpbmVkO1xuICAgICAgaWYgKHNlZyA9PT0gMSAmJiBzdGFnZUluV29ybGQgJSAyID09PSAwICYmIGNob3NlblRyYXAgIT09ICdjb2xsYXBzaW5nX2Zsb29yJyAmJiBjaG9zZW5UcmFwICE9PSAnZmFrZV9wbGF0Zm9ybScgJiYgY2hvc2VuVHJhcCAhPT0gJ2ludmlzaWJsZV9wbGF0Zm9ybScpIHtcbiAgICAgICAgbGlua2VkRW5lbXlJZCA9IGBlXyR7ZW5lbXlJZCsrfWA7XG4gICAgICAgIGVuZW1pZXMucHVzaCh7XG4gICAgICAgICAgaWQ6IGxpbmtlZEVuZW15SWQsXG4gICAgICAgICAgdHlwZTogJ3N0YWxrZXInLFxuICAgICAgICAgIHg6IChyYW5kKCkgPiAwLjUgPyAxIDogLTEpICogMS4zLFxuICAgICAgICAgIHk6IDAsXG4gICAgICAgICAgejogd2FsbFogLSA2LjIsXG4gICAgICAgICAgcGF0cm9sV2lkdGg6IGxhbmVXaWR0aCAqIDAuMzQsXG4gICAgICAgICAgc3BlZWQ6IDMuMSArIGRpZmYgKiAxLjgsXG4gICAgICAgICAgdHJpZ2dlclo6IHdhbGxaLFxuICAgICAgICAgIGRvcm1hbnRVbnRpbFRyaWdnZXJlZDogdHJ1ZSxcbiAgICAgICAgfSk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICAvLyBIaWRkZW4gY29pbiBzdGFzaCB0dWNrZWQgcmlnaHQgYmVoaW5kIHRoZSBnaG9zdGx5IGJhcnJpZXJcbiAgICAgICAgY29pbnMucHVzaCh7IGlkOiBgY18ke2NvaW5JZCsrfWAsIHg6IC0xLjEsIHk6IDEuMSwgejogd2FsbFogLSAyLjIsIHZhbHVlOiAyIH0pO1xuICAgICAgICBjb2lucy5wdXNoKHsgaWQ6IGBjXyR7Y29pbklkKyt9YCwgeDogMCwgeTogMS4yLCB6OiB3YWxsWiAtIDIuNiwgdmFsdWU6IDMgfSk7XG4gICAgICAgIGNvaW5zLnB1c2goeyBpZDogYGNfJHtjb2luSWQrK31gLCB4OiAxLjEsIHk6IDEuMSwgejogd2FsbFogLSAyLjIsIHZhbHVlOiAyIH0pO1xuICAgICAgfVxuXG4gICAgICBpbGx1c29yeVdhbGxzLnB1c2goe1xuICAgICAgICBpZDogYGl3XyR7aWxsdXNvcnlXYWxsSWQrK31gLFxuICAgICAgICB4OiAwLFxuICAgICAgICB5OiAxLjksXG4gICAgICAgIHo6IHdhbGxaLFxuICAgICAgICB3OiBsYW5lV2lkdGggKyAwLjIsXG4gICAgICAgIGg6IDMuOCxcbiAgICAgICAgZDogMC44NSxcbiAgICAgICAgYmVoYXZpb3I6ICdibG9ja2luZ19kaXNzb2x2ZScsXG4gICAgICAgIHJldmVhbE1lc3NhZ2U6IGxpbmtlZEVuZW15SWRcbiAgICAgICAgICA/ICdJTExVU09SWSBCQVJSSUVSIERJU1NPTFZFUyBcdTIwMTQgU1RBTEtFUiBBSEVBRCEnXG4gICAgICAgICAgOiAnQSBQSEFOVE9NIFdBTEwhIEhJRERFTiBQQVRIIFVOVkVJTEVEIScsXG4gICAgICAgIGxpbmtlZEVuZW15SWQsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBQc3ljaG9sb2dpY2FsIHN1cnByaXNlc1xuICAgIGlmIChzZWcgPT09IDEgJiYgKGNsYW1wZWRMZXZlbCA+PSAyIHx8IGlzRGFpbHkpKSB7XG4gICAgICBzdXJwcmlzZXMucHVzaCh7XG4gICAgICAgIGlkOiBgc19zaWxfJHtzZWd9YCxcbiAgICAgICAgdHlwZTogJ2VlcmllX3NpbGVuY2UnLFxuICAgICAgICB0cmlnZ2VyWjogY3Vyc29yWiAtIDIsXG4gICAgICAgIG1lc3NhZ2U6ICdUT08gUVVJRVQuLi4gU1RBWSBBTEVSVCEnLFxuICAgICAgfSk7XG4gICAgfSBlbHNlIGlmIChzZWcgPT09IDMgJiYgcmFuZCgpIDwgMC42NSkge1xuICAgICAgc3VycHJpc2VzLnB1c2goe1xuICAgICAgICBpZDogYHNfZmFrZV8ke3NlZ31gLFxuICAgICAgICB0eXBlOiAnZmFrZV9zY2FyZScsXG4gICAgICAgIHRyaWdnZXJaOiBjdXJzb3JaIC0gMyxcbiAgICAgICAgbWVzc2FnZTogJ1BIQU5UT00gREVDT1khIEtFRVAgTU9WSU5HIScsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICBjdXJzb3JaIC09IHNlZ0RlcHRoO1xuXG4gICAgLy8gV29ybGQgMiBIYXVudGVkIEZvcmVzdDogRmFrZSBDaGVja3BvaW50IEdsb3dzICh1bmNhbm55IGRlY295IGJlYWNvbnMgYmV0d2VlbiByZWFsIGNoZWNrcG9pbnRzKVxuICAgIGlmIChpc0hhdW50ZWRGb3Jlc3QgJiYgKHNlZyA9PT0gMCB8fCAoc2VnID09PSAyICYmIHNlZ21lbnRDb3VudCA+PSA1ICYmIHN0YWdlSW5Xb3JsZCA+PSAyKSkpIHtcbiAgICAgIGNvbnN0IGZjcERlcHRoID0gNy41O1xuICAgICAgY29uc3QgZmNwWiA9IGN1cnNvclogLSBmY3BEZXB0aCAqIDAuNTtcbiAgICAgIGFkZFBsYXQoMCwgLTAuNSwgZmNwWiwgbGFuZVdpZHRoICsgMS40LCAxLCBmY3BEZXB0aCwgJ3NvbGlkJyk7XG5cbiAgICAgIGNvbnN0IGlzRmlyc3REZWNveSA9IHNlZyA9PT0gMDtcbiAgICAgIGNvbnN0IG91dGNvbWVSb2xsID0gKHN0YWdlSW5Xb3JsZCArIChpc0ZpcnN0RGVjb3kgPyAwIDogMSkpICUgMztcbiAgICAgIGNvbnN0IG91dGNvbWU6IEZha2VDaGVja3BvaW50RGVmWydvdXRjb21lJ10gPVxuICAgICAgICBvdXRjb21lUm9sbCA9PT0gMSA/ICdhbWJ1c2gnIDogb3V0Y29tZVJvbGwgPT09IDIgPyAnc3Bpa2VzJyA6ICdtaXJhZ2UnO1xuICAgICAgY29uc3QgdGludDogRmFrZUNoZWNrcG9pbnREZWZbJ3RpbnQnXSA9XG4gICAgICAgIChzdGFnZUluV29ybGQgKyAoaXNGaXJzdERlY295ID8gMCA6IDEpKSAlIDIgPT09IDAgPyAndmlvbGV0JyA6ICdzaWNrbHlfZ3JlZW4nO1xuXG4gICAgICBsZXQgbGlua2VkRW5lbXlJZDogc3RyaW5nIHwgdW5kZWZpbmVkO1xuICAgICAgbGV0IGxpbmtlZFRyYXBJZDogc3RyaW5nIHwgdW5kZWZpbmVkO1xuICAgICAgbGV0IG1lc3NhZ2UgPSAnQSBNSVJBR0UuLi4gVEhBVCBDSEVDS1BPSU5UIFdBUyBORVZFUiBSRUFMISc7XG5cbiAgICAgIGlmIChvdXRjb21lID09PSAnYW1idXNoJykge1xuICAgICAgICBsaW5rZWRFbmVteUlkID0gYGVfJHtlbmVteUlkKyt9YDtcbiAgICAgICAgZW5lbWllcy5wdXNoKHtcbiAgICAgICAgICBpZDogbGlua2VkRW5lbXlJZCxcbiAgICAgICAgICB0eXBlOiAnc3RhbGtlcicsXG4gICAgICAgICAgeDogKHJhbmQoKSA+IDAuNSA/IDEgOiAtMSkgKiAxLjQsXG4gICAgICAgICAgeTogMCxcbiAgICAgICAgICB6OiBmY3BaIC0gNi44LFxuICAgICAgICAgIHBhdHJvbFdpZHRoOiBsYW5lV2lkdGggKiAwLjM1LFxuICAgICAgICAgIHNwZWVkOiAzLjAgKyBkaWZmICogMS42LFxuICAgICAgICAgIHRyaWdnZXJaOiBmY3BaLFxuICAgICAgICAgIGRvcm1hbnRVbnRpbFRyaWdnZXJlZDogdHJ1ZSxcbiAgICAgICAgfSk7XG4gICAgICAgIG1lc3NhZ2UgPSAnQSBNSVJBR0UuLi4gU09NRVRISU5HIFNUSVJTIElOIFRIRSBNSVNUISc7XG4gICAgICB9IGVsc2UgaWYgKG91dGNvbWUgPT09ICdzcGlrZXMnKSB7XG4gICAgICAgIGxpbmtlZFRyYXBJZCA9IGB0XyR7dHJhcElkKyt9YDtcbiAgICAgICAgdHJhcHMucHVzaCh7XG4gICAgICAgICAgaWQ6IGxpbmtlZFRyYXBJZCxcbiAgICAgICAgICB0eXBlOiAnaGlkZGVuX3NwaWtlcycsXG4gICAgICAgICAgeDogMCxcbiAgICAgICAgICB5OiAwLFxuICAgICAgICAgIHo6IGZjcFogLSAyLjYsXG4gICAgICAgICAgdzogbGFuZVdpZHRoICogMC41LFxuICAgICAgICAgIGQ6IDEuOSxcbiAgICAgICAgICBzcGVlZDogMS43ICsgZGlmZiAqIDAuOCxcbiAgICAgICAgICBwaGFzZTogLU1hdGguUEkgKiAwLjUsIC8vIFN0YXJ0cyByZXRyYWN0ZWQgc28gcGxheWVyIGhhcyBmYWlyIHJlYWN0aW9uIHRpbWVcbiAgICAgICAgICBkb3JtYW50VW50aWxUcmlnZ2VyZWQ6IHRydWUsXG4gICAgICAgIH0pO1xuICAgICAgICBtZXNzYWdlID0gJ0EgTUlSQUdFLi4uIFNQSUtFUyBSSVNJTkcgQUhFQUQhJztcbiAgICAgIH1cblxuICAgICAgZmFrZUNoZWNrcG9pbnRzLnB1c2goe1xuICAgICAgICBpZDogYGZjcF8ke2Zha2VDcElkKyt9YCxcbiAgICAgICAgeDogMCxcbiAgICAgICAgeTogMCxcbiAgICAgICAgejogZmNwWixcbiAgICAgICAgb3V0Y29tZSxcbiAgICAgICAgbWVzc2FnZSxcbiAgICAgICAgdGludCxcbiAgICAgICAgbGlua2VkRW5lbXlJZCxcbiAgICAgICAgbGlua2VkVHJhcElkLFxuICAgICAgfSk7XG4gICAgICBjdXJzb3JaIC09IGZjcERlcHRoO1xuICAgIH1cblxuICAgIC8vIFN0cmF0ZWdpYyBDaGVja3BvaW50cyBldmVyeSAyLTMgc2VnbWVudHMgKGluY2x1ZGluZyBwdXp6bGUtc3dpdGNoIGNoZWNrcG9pbnRzISlcbiAgICBpZiAoKHNlZyA9PT0gMSB8fCBzZWcgPT09IDMgfHwgc2VnID09PSA2KSAmJiBzZWcgPCBzZWdtZW50Q291bnQgLSAxKSB7XG4gICAgICBjcElkeCsrO1xuICAgICAgY29uc3QgY3BaID0gY3Vyc29yWiAtIDQ7XG4gICAgICBhZGRQbGF0KDAsIC0wLjUsIGNwWiwgbGFuZVdpZHRoICsgMS41LCAxLCA4LCAnc29saWQnKTtcbiAgICAgIGNvbnN0IG5lZWRzU3dpdGNoID0gY3BJZHggPT09IDIgfHwgKGNsYW1wZWRMZXZlbCA+PSAzICYmIGNwSWR4ICUgMiA9PT0gMCk7XG4gICAgICBjb25zdCBjcERlZjogQ2hlY2twb2ludERlZiA9IHtcbiAgICAgICAgaWQ6IGBjcF8ke2NwSWR4fWAsXG4gICAgICAgIGluZGV4OiBjcElkeCxcbiAgICAgICAgeDogMCxcbiAgICAgICAgeTogMCxcbiAgICAgICAgejogY3BaLFxuICAgICAgICByZXF1aXJlc1N3aXRjaDogbmVlZHNTd2l0Y2gsXG4gICAgICAgIHN3aXRjaFBvczogbmVlZHNTd2l0Y2ggPyB7IHg6IGxhbmVXaWR0aCAqIDAuMzUsIHk6IDAsIHo6IGNwWiArIDEuOCB9IDogdW5kZWZpbmVkLFxuICAgICAgfTtcbiAgICAgIGNoZWNrcG9pbnRzLnB1c2goY3BEZWYpO1xuICAgICAgY3Vyc29yWiAtPSA4O1xuICAgIH1cbiAgfVxuXG4gIC8vIFBzeWNob2xvZ2ljYWwgRmFrZSBFeGl0IG9uIHNlbGVjdCBub24tYm9zcyBsZXZlbHMhXG4gIGNvbnN0IGhhc0Zha2VFeGl0ID0gIWlzQm9zcyAmJiAhaXNNcCAmJiAoY2xhbXBlZExldmVsID49IDMgJiYgKGNsYW1wZWRMZXZlbCAlIDMgPT09IDAgfHwgaXNEYWlseSkpO1xuICBsZXQgZmFrZUdvYWw6IHsgeDogbnVtYmVyOyB5OiBudW1iZXI7IHo6IG51bWJlciB9IHwgdW5kZWZpbmVkO1xuXG4gIGlmIChoYXNGYWtlRXhpdCkge1xuICAgIGNvbnN0IGZha2VaID0gY3Vyc29yWiAtIDU7XG4gICAgYWRkUGxhdCgwLCAtMC41LCBmYWtlWiwgbGFuZVdpZHRoLCAxLCAxMCwgJ3NvbGlkJyk7XG4gICAgZmFrZUdvYWwgPSB7IHg6IDAsIHk6IDAsIHo6IGZha2VaIH07XG4gICAgc3VycHJpc2VzLnB1c2goe1xuICAgICAgaWQ6ICdzX2Zha2VfZXhpdCcsXG4gICAgICB0eXBlOiAnZmFrZV9leGl0JyxcbiAgICAgIHRyaWdnZXJaOiBmYWtlWiArIDIuMixcbiAgICAgIG1lc3NhZ2U6ICdGQUtFIEVYSVQhIFNVUlZJVkUgT05FIExBU1QgR0FVTlRMRVQhJyxcbiAgICB9KTtcbiAgICBjdXJzb3JaIC09IDEwO1xuXG4gICAgLy8gRmluYWwgc3VycHJpc2Ugc3ByaW50IGJyaWRnZSB3aXRoIHN3aW5naW5nIGJsYWRlICsgYm91bGRlclxuICAgIGNvbnN0IGZpbmFsQnJpZGdlWiA9IGN1cnNvclogLSA4O1xuICAgIGFkZFBsYXQoMCwgLTAuNSwgZmluYWxCcmlkZ2VaLCBsYW5lV2lkdGgsIDEsIDE2LCAnc29saWQnKTtcbiAgICB0cmFwcy5wdXNoKHtcbiAgICAgIGlkOiBgdF8ke3RyYXBJZCsrfWAsXG4gICAgICB0eXBlOiAnc3dpbmdpbmdfYmxhZGUnLFxuICAgICAgeDogMCxcbiAgICAgIHk6IDQuOCxcbiAgICAgIHo6IGZpbmFsQnJpZGdlWiArIDIsXG4gICAgICB3OiBsYW5lV2lkdGgsXG4gICAgICBzcGVlZDogMi41ICsgZGlmZiAqIDEuMSxcbiAgICAgIHBoYXNlOiAwLFxuICAgIH0pO1xuICAgIGN1cnNvclogLT0gMTY7XG4gIH1cblxuICAvLyBCb3NzIEFyZW5hIG9yIEdvYWwgUGxhdGZvcm1cbiAgbGV0IGJvc3M6IEJvc3NEZWYgfCB1bmRlZmluZWQ7XG4gIGxldCBnb2FsOiB7IHg6IG51bWJlcjsgeTogbnVtYmVyOyB6OiBudW1iZXIgfTtcblxuICBpZiAoaXNCb3NzKSB7XG4gICAgLy8gQ2hlY2twb2ludCByaWdodCBiZWZvcmUgQm9zcyBBcmVuYVxuICAgIGNwSWR4Kys7XG4gICAgYWRkUGxhdCgwLCAtMC41LCBjdXJzb3JaIC0gMy41LCBsYW5lV2lkdGgsIDEsIDcsICdzb2xpZCcpO1xuICAgIGNoZWNrcG9pbnRzLnB1c2goeyBpZDogYGNwXyR7Y3BJZHh9YCwgaW5kZXg6IGNwSWR4LCB4OiAwLCB5OiAwLCB6OiBjdXJzb3JaIC0gMy41IH0pO1xuICAgIGN1cnNvclogLT0gNztcblxuICAgIC8vIFdpZGUgQm9zcyBBcmVuYVxuICAgIGNvbnN0IGFyZW5hRCA9IDI2O1xuICAgIGNvbnN0IGFyZW5hVyA9IDE2O1xuICAgIGNvbnN0IGFyZW5hWiA9IGN1cnNvclogLSBhcmVuYUQgKiAwLjU7XG4gICAgYWRkUGxhdCgwLCAtMC41LCBhcmVuYVosIGFyZW5hVywgMSwgYXJlbmFELCAnc29saWQnKTtcbiAgICBib3NzID0ge1xuICAgICAgbmFtZTogdGhlbWUuYm9zc05hbWUsXG4gICAgICB4OiAwLFxuICAgICAgeTogMCxcbiAgICAgIHo6IGFyZW5hWiAtIDYsXG4gICAgICBzd2l0Y2hlczogW1xuICAgICAgICB7IGlkOiAnYnN3XzEnLCB4OiAtNS41LCB5OiAwLCB6OiBhcmVuYVogKyA1IH0sXG4gICAgICAgIHsgaWQ6ICdic3dfMicsIHg6IDUuNSwgeTogMCwgejogYXJlbmFaICsgNSB9LFxuICAgICAgICB7IGlkOiAnYnN3XzMnLCB4OiAwLCB5OiAwLCB6OiBhcmVuYVogLSAxMCB9LFxuICAgICAgXSxcbiAgICB9O1xuICAgIGdvYWwgPSB7IHg6IDAsIHk6IDAsIHo6IGFyZW5hWiAtIDExLjUgfTtcbiAgICBjdXJzb3JaIC09IGFyZW5hRDtcbiAgfSBlbHNlIHtcbiAgICBjb25zdCBnb2FsWiA9IGN1cnNvclogLSA2O1xuICAgIGFkZFBsYXQoMCwgLTAuNSwgZ29hbFosIGxhbmVXaWR0aCArIDIsIDEsIDEyLCAnc29saWQnKTtcbiAgICBnb2FsID0geyB4OiAwLCB5OiAwLCB6OiBnb2FsWiAtIDIgfTtcbiAgICBjdXJzb3JaIC09IDEyO1xuICB9XG5cbiAgY29uc3QgaGFzTGF2YUZsb29kID0gd29ybGRJZCA9PT0gNCB8fCB3b3JsZElkID09PSAxMCB8fCAoY2xhbXBlZExldmVsID49IDE1ICYmIGNsYW1wZWRMZXZlbCAlIDcgPT09IDApO1xuXG4gIHJldHVybiB7XG4gICAgbGV2ZWxOdW1iZXI6IGNsYW1wZWRMZXZlbCxcbiAgICB3b3JsZElkLFxuICAgIHN0YWdlSW5Xb3JsZCxcbiAgICB0aXRsZTogaXNEYWlseVxuICAgICAgPyBgREFJTFkgQ0hBTExFTkdFIFx1MjAyMiAke3RoZW1lLm5hbWV9YFxuICAgICAgOiBpc01wXG4gICAgICAgID8gYDJQIFJBQ0UgXHUyMDIyICR7dGhlbWUubmFtZX1gXG4gICAgICAgIDogaXNCb3NzXG4gICAgICAgICAgPyBgVyR7d29ybGRJZH0tTDEwIFx1MjAyMiBCT1NTOiAke3RoZW1lLmJvc3NOYW1lfWBcbiAgICAgICAgICA6IGBXJHt3b3JsZElkfS1MJHtzdGFnZUluV29ybGR9IFx1MjAyMiAke3RoZW1lLm5hbWV9YCxcbiAgICBpc0Jvc3MsXG4gICAgaGFzTGF2YUZsb29kLFxuICAgIGhhc0Zha2VFeGl0LFxuICAgIGxlbmd0aDogTWF0aC5hYnMoY3Vyc29yWiksXG4gICAgc3Bhd246IHsgeDogMCwgeTogMC4yLCB6OiAzIH0sXG4gICAgZ29hbCxcbiAgICBmYWtlR29hbCxcbiAgICBwbGF0Zm9ybXMsXG4gICAgdHJhcHMsXG4gICAgZW5lbWllcyxcbiAgICBjaGVja3BvaW50cyxcbiAgICBmYWtlQ2hlY2twb2ludHMsXG4gICAgaWxsdXNvcnlXYWxscyxcbiAgICBjb2lucyxcbiAgICBzdXJwcmlzZXMsXG4gICAgYm9zcyxcbiAgfTtcbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5cbmV4cG9ydCBpbnRlcmZhY2UgV2FybXVwT3B0aW9ucyB7XG4gIHJlbmRlcmVyOiBUSFJFRS5XZWJHTFJlbmRlcmVyO1xuICBzY2VuZTogVEhSRUUuU2NlbmU7XG4gIGNhbWVyYTogVEhSRUUuQ2FtZXJhO1xuICBkZWZlcnJlZE9iamVjdHM/OiBUSFJFRS5PYmplY3QzRFtdO1xuICB0ZXh0dXJlcz86IFRIUkVFLlRleHR1cmVbXTtcbn1cblxuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIHdhcm11cFNoYWRlcnMoe1xuICByZW5kZXJlcixcbiAgc2NlbmUsXG4gIGNhbWVyYSxcbiAgZGVmZXJyZWRPYmplY3RzID0gW10sXG4gIHRleHR1cmVzID0gW10sXG59OiBXYXJtdXBPcHRpb25zKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHNhdmVkU3RhdGU6IEFycmF5PHtcbiAgICBvYmo6IFRIUkVFLk9iamVjdDNEO1xuICAgIHZpc2libGU6IGJvb2xlYW47XG4gICAgZnJ1c3R1bUN1bGxlZDogYm9vbGVhbjtcbiAgfT4gPSBbXTtcblxuICBjb25zdCBsaXZlVmlzaWJsZUxpZ2h0cyA9IG5ldyBTZXQ8VEhSRUUuTGlnaHQ+KCk7XG4gIHNjZW5lLnRyYXZlcnNlVmlzaWJsZSgob2JqKSA9PiB7XG4gICAgaWYgKG9iaiBpbnN0YW5jZW9mIFRIUkVFLkxpZ2h0KSBsaXZlVmlzaWJsZUxpZ2h0cy5hZGQob2JqKTtcbiAgfSk7XG5cbiAgY29uc3Qgc3RhZ2luZ0dyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHN0YWdpbmdHcm91cC5uYW1lID0gJ19TaGFkZXJXYXJtdXBTdGFnaW5nJztcbiAgZm9yIChjb25zdCBvYmogb2YgZGVmZXJyZWRPYmplY3RzKSB7XG4gICAgaWYgKCFvYmoucGFyZW50KSBzdGFnaW5nR3JvdXAuYWRkKG9iaik7XG4gIH1cbiAgaWYgKHN0YWdpbmdHcm91cC5jaGlsZHJlbi5sZW5ndGggPiAwKSBzY2VuZS5hZGQoc3RhZ2luZ0dyb3VwKTtcblxuICB0cnkge1xuICAgIHNjZW5lLnRyYXZlcnNlKChvYmopID0+IHtcbiAgICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5MaWdodCkge1xuICAgICAgICBpZiAob2JqLnZpc2libGUgJiYgIWxpdmVWaXNpYmxlTGlnaHRzLmhhcyhvYmopKSB7XG4gICAgICAgICAgc2F2ZWRTdGF0ZS5wdXNoKHtcbiAgICAgICAgICAgIG9iaixcbiAgICAgICAgICAgIHZpc2libGU6IG9iai52aXNpYmxlLFxuICAgICAgICAgICAgZnJ1c3R1bUN1bGxlZDogb2JqLmZydXN0dW1DdWxsZWQsXG4gICAgICAgICAgfSk7XG4gICAgICAgICAgb2JqLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuQ2FtZXJhKSByZXR1cm47XG4gICAgICBpZiAoIW9iai52aXNpYmxlIHx8IG9iai5mcnVzdHVtQ3VsbGVkKSB7XG4gICAgICAgIHNhdmVkU3RhdGUucHVzaCh7XG4gICAgICAgICAgb2JqLFxuICAgICAgICAgIHZpc2libGU6IG9iai52aXNpYmxlLFxuICAgICAgICAgIGZydXN0dW1DdWxsZWQ6IG9iai5mcnVzdHVtQ3VsbGVkLFxuICAgICAgICB9KTtcbiAgICAgICAgb2JqLnZpc2libGUgPSB0cnVlO1xuICAgICAgICBvYmouZnJ1c3R1bUN1bGxlZCA9IGZhbHNlO1xuICAgICAgfVxuICAgIH0pO1xuXG4gICAgZm9yIChjb25zdCB0ZXggb2YgdGV4dHVyZXMpIHJlbmRlcmVyLmluaXRUZXh0dXJlKHRleCk7XG5cbiAgICBhd2FpdCByZW5kZXJlci5jb21waWxlQXN5bmMoc2NlbmUsIGNhbWVyYSk7XG4gICAgcmVuZGVyZXIucmVuZGVyKHNjZW5lLCBjYW1lcmEpO1xuICAgIGF3YWl0IG5ldyBQcm9taXNlPHZvaWQ+KChyZXNvbHZlKSA9PiByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoKCkgPT4gcmVzb2x2ZSgpKSk7XG4gIH0gZmluYWxseSB7XG4gICAgZm9yIChjb25zdCBlbnRyeSBvZiBzYXZlZFN0YXRlKSB7XG4gICAgICBlbnRyeS5vYmoudmlzaWJsZSA9IGVudHJ5LnZpc2libGU7XG4gICAgICBlbnRyeS5vYmouZnJ1c3R1bUN1bGxlZCA9IGVudHJ5LmZydXN0dW1DdWxsZWQ7XG4gICAgfVxuICAgIGlmIChzdGFnaW5nR3JvdXAucGFyZW50KSB7XG4gICAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIFsuLi5zdGFnaW5nR3JvdXAuY2hpbGRyZW5dKSBzdGFnaW5nR3JvdXAucmVtb3ZlKGNoaWxkKTtcbiAgICAgIHNjZW5lLnJlbW92ZShzdGFnaW5nR3JvdXApO1xuICAgIH1cbiAgfVxufVxuIiwgImltcG9ydCB0eXBlIHsgR2FtZU1vZGUsIFNhdmVEYXRhIH0gZnJvbSAnLi90eXBlcyc7XG5pbXBvcnQgeyBBQ0hJRVZFTUVOVFMsIFNLSU5TLCBXT1JMRFMgfSBmcm9tICcuL3dvcmxkcyc7XG5pbXBvcnQgdHlwZSB7IEdhbWVFbmdpbmUgfSBmcm9tICcuL2dhbWVFbmdpbmUnO1xuaW1wb3J0IHR5cGUgeyBTb3VuZEVuZ2luZSB9IGZyb20gJy4vYXVkaW8nO1xuaW1wb3J0IHsgcGVyc2lzdFNhdmUsIHRvZGF5RGF0ZUtleSB9IGZyb20gJy4vc3RvcmFnZSc7XG5cbmV4cG9ydCBjbGFzcyBVSUNvbnRyb2xsZXIge1xuICBwcml2YXRlIGVuZ2luZTogR2FtZUVuZ2luZTtcbiAgcHJpdmF0ZSBzb3VuZDogU291bmRFbmdpbmU7XG4gIHByaXZhdGUgc2F2ZTogU2F2ZURhdGE7XG5cbiAgcHJpdmF0ZSB0aXRsZVNjcmVlbiA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd0aXRsZS1zY3JlZW4nKSE7XG4gIHByaXZhdGUgaHVkID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZCcpITtcbiAgcHJpdmF0ZSB0b3VjaENvbnRyb2xzID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RvdWNoLWNvbnRyb2xzJykhO1xuICBwcml2YXRlIGZ4T3ZlcmxheSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdmeC1vdmVybGF5JykhO1xuXG4gIHByaXZhdGUgbWVudUNvaW5zUGlsbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdtZW51LWNvaW5zLXBpbGwnKSE7XG4gIHByaXZhdGUgbWVudVByb2dyZXNzUGlsbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdtZW51LXByb2dyZXNzLXBpbGwnKSE7XG4gIHByaXZhdGUgYnRuUGxheSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcGxheScpITtcbiAgcHJpdmF0ZSBidG5NZW51TXV0ZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tbWVudS1tdXRlJykhO1xuXG4gIHByaXZhdGUgaHVkTGl2ZXMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWxpdmVzJykhO1xuICBwcml2YXRlIGh1ZExpdmVzTGFiZWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWxpdmVzLWxhYmVsJykhO1xuICBwcml2YXRlIGh1ZFN0YWdlVGFnID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC1zdGFnZS10YWcnKSE7XG4gIHByaXZhdGUgaHVkQ3BUYWcgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWNwLXRhZycpITtcbiAgcHJpdmF0ZSBodWRDb2lucyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtY29pbnMnKSE7XG4gIHByaXZhdGUgaHVkVGltZXIgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLXRpbWVyJykhO1xuICBwcml2YXRlIGh1ZEFsZXJ0ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC1hbGVydCcpITtcbiAgcHJpdmF0ZSBodWRJbnRlcmFjdCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtaW50ZXJhY3QnKSE7XG4gIHByaXZhdGUgaHVkQm9zc0JhciA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtYm9zcy1iYXInKSE7XG4gIHByaXZhdGUgaHVkQm9zc05hbWUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWJvc3MtbmFtZScpITtcbiAgcHJpdmF0ZSBodWRCb3NzSHAgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWJvc3MtaHAnKSE7XG4gIHByaXZhdGUgaHVkQm9zc0ZpbGwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWJvc3MtZmlsbCcpITtcbiAgcHJpdmF0ZSBidG5IdWRNdXRlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1odWQtbXV0ZScpITtcblxuICBwcml2YXRlIG1vZGFsQmFja2Ryb3AgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbW9kYWwtYmFja2Ryb3AnKSE7XG4gIHByaXZhdGUgbW9kYWxUaXRsZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdtb2RhbC10aXRsZScpITtcbiAgcHJpdmF0ZSBtb2RhbEJvZHkgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbW9kYWwtYm9keScpITtcblxuICBwcml2YXRlIGFsZXJ0VGltZXI6IG51bWJlciB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGZsYXNoVGltZXI6IG51bWJlciB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIHNlbGVjdGVkV29ybGRUYWIgPSAxO1xuICBwcml2YXRlIGlzVG91Y2hEZXZpY2UgPSBmYWxzZTtcbiAgcHJpdmF0ZSByZXNldFRvdWNoVmlzdWFsczogKCkgPT4gdm9pZCA9ICgpID0+IHt9O1xuXG4gIGNvbnN0cnVjdG9yKGVuZ2luZTogR2FtZUVuZ2luZSwgc291bmQ6IFNvdW5kRW5naW5lLCBzYXZlOiBTYXZlRGF0YSkge1xuICAgIHRoaXMuZW5naW5lID0gZW5naW5lO1xuICAgIHRoaXMuc291bmQgPSBzb3VuZDtcbiAgICB0aGlzLnNhdmUgPSBzYXZlO1xuICAgIHRoaXMuaXNUb3VjaERldmljZSA9IHRoaXMuZGV0ZWN0VG91Y2hDYXBhYmxlKCk7XG5cbiAgICB0aGlzLmJpbmRNZW51QnV0dG9ucygpO1xuICAgIHRoaXMuYmluZFRvdWNoQ29udHJvbHMoKTtcbiAgICB0aGlzLmJpbmRHbG9iYWxUb3VjaEFuZFZpZXdwb3J0TGlzdGVuZXJzKCk7XG4gICAgdGhpcy5yZWZyZXNoVGl0bGVTdGF0cygpO1xuICAgIHRoaXMudXBkYXRlTXV0ZUJ1dHRvbnMoKTtcbiAgfVxuXG4gIHByaXZhdGUgZGV0ZWN0VG91Y2hDYXBhYmxlKCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiAoXG4gICAgICB3aW5kb3cubWF0Y2hNZWRpYSgnKHBvaW50ZXI6IGNvYXJzZSknKS5tYXRjaGVzIHx8XG4gICAgICB3aW5kb3cubWF0Y2hNZWRpYSgnKGFueS1wb2ludGVyOiBjb2Fyc2UpJykubWF0Y2hlcyB8fFxuICAgICAgbmF2aWdhdG9yLm1heFRvdWNoUG9pbnRzID4gMCB8fFxuICAgICAgJ29udG91Y2hzdGFydCcgaW4gd2luZG93XG4gICAgKTtcbiAgfVxuXG4gIHByaXZhdGUgc2hvdWxkQXV0b1Nob3dUb3VjaENvbnRyb2xzKCk6IGJvb2xlYW4ge1xuICAgIGlmICh0aGlzLmlzVG91Y2hEZXZpY2UpIHJldHVybiB0cnVlO1xuICAgIGNvbnN0IHcgPSB3aW5kb3cuaW5uZXJXaWR0aDtcbiAgICBjb25zdCBoID0gd2luZG93LmlubmVySGVpZ2h0O1xuICAgIHJldHVybiB3IDw9IDc2OCB8fCAoaCA+IHcgJiYgdyA8PSA5MDApO1xuICB9XG5cbiAgcHJpdmF0ZSBiaW5kR2xvYmFsVG91Y2hBbmRWaWV3cG9ydExpc3RlbmVycygpOiB2b2lkIHtcbiAgICBjb25zdCBvblRvdWNoRGV0ZWN0ZWQgPSAoKSA9PiB7XG4gICAgICBpZiAoIXRoaXMuaXNUb3VjaERldmljZSkge1xuICAgICAgICB0aGlzLmlzVG91Y2hEZXZpY2UgPSB0cnVlO1xuICAgICAgICB0aGlzLnN5bmNUb3VjaFZpc2liaWxpdHkoKTtcbiAgICAgIH1cbiAgICB9O1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCd0b3VjaHN0YXJ0Jywgb25Ub3VjaERldGVjdGVkLCB7IHBhc3NpdmU6IHRydWUgfSk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJkb3duJywgKGUpID0+IHtcbiAgICAgIGlmIChlLnBvaW50ZXJUeXBlID09PSAndG91Y2gnIHx8IGUucG9pbnRlclR5cGUgPT09ICdwZW4nKSB7XG4gICAgICAgIG9uVG91Y2hEZXRlY3RlZCgpO1xuICAgICAgfVxuICAgIH0pO1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdyZXNpemUnLCAoKSA9PiB7XG4gICAgICB0aGlzLnN5bmNUb3VjaFZpc2liaWxpdHkoKTtcbiAgICB9KTtcbiAgICBjb25zdCBjb2Fyc2VNcWwgPSB3aW5kb3cubWF0Y2hNZWRpYSgnKHBvaW50ZXI6IGNvYXJzZSknKTtcbiAgICBjb25zdCBvbk1lZGlhQ2hhbmdlID0gKCkgPT4ge1xuICAgICAgaWYgKHRoaXMuZGV0ZWN0VG91Y2hDYXBhYmxlKCkpIHtcbiAgICAgICAgdGhpcy5pc1RvdWNoRGV2aWNlID0gdHJ1ZTtcbiAgICAgIH1cbiAgICAgIHRoaXMuc3luY1RvdWNoVmlzaWJpbGl0eSgpO1xuICAgIH07XG4gICAgaWYgKHR5cGVvZiBjb2Fyc2VNcWwuYWRkRXZlbnRMaXN0ZW5lciA9PT0gJ2Z1bmN0aW9uJykge1xuICAgICAgY29hcnNlTXFsLmFkZEV2ZW50TGlzdGVuZXIoJ2NoYW5nZScsIG9uTWVkaWFDaGFuZ2UpO1xuICAgIH1cbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignYmx1cicsICgpID0+IHtcbiAgICAgIHRoaXMucmVzZXRUb3VjaFZpc3VhbHMoKTtcbiAgICB9KTtcbiAgICBkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKCd2aXNpYmlsaXR5Y2hhbmdlJywgKCkgPT4ge1xuICAgICAgaWYgKGRvY3VtZW50LmhpZGRlbikge1xuICAgICAgICB0aGlzLnJlc2V0VG91Y2hWaXN1YWxzKCk7XG4gICAgICB9XG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIHVubG9ja0FuZENsaWNrKCk6IHZvaWQge1xuICAgIHRoaXMuc291bmQudW5sb2NrKCk7XG4gICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgfVxuXG4gIHByaXZhdGUgYmluZE1lbnVCdXR0b25zKCk6IHZvaWQge1xuICAgIHRoaXMuYnRuUGxheS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMuc3RhcnRSdW4odGhpcy5zYXZlLmN1cnJlbnRMZXZlbCB8fCAxLCAnY2FtcGFpZ24nKTtcbiAgICB9KTtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tZGFpbHknKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnVubG9ja0FuZENsaWNrKCk7XG4gICAgICB0aGlzLnN0YXJ0UnVuKDEsICdkYWlseScpO1xuICAgIH0pO1xuXG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1tcCcpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMuc3RhcnRSdW4odGhpcy5zYXZlLmN1cnJlbnRMZXZlbCB8fCAxLCAnbXVsdGlwbGF5ZXInKTtcbiAgICB9KTtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4td29ybGRzJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy51bmxvY2tBbmRDbGljaygpO1xuICAgICAgdGhpcy5vcGVuV29ybGRzTW9kYWwoKTtcbiAgICB9KTtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tc2hvcCcpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMub3BlblNob3BNb2RhbCgpO1xuICAgIH0pO1xuXG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1hY2hpZXZlbWVudHMnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnVubG9ja0FuZENsaWNrKCk7XG4gICAgICB0aGlzLm9wZW5BY2hpZXZlbWVudHNNb2RhbCgpO1xuICAgIH0pO1xuXG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1sZWFkZXJib2FyZCcpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMub3BlbkxlYWRlcmJvYXJkTW9kYWwoKTtcbiAgICB9KTtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tc2V0dGluZ3MnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnVubG9ja0FuZENsaWNrKCk7XG4gICAgICB0aGlzLm9wZW5TZXR0aW5nc01vZGFsKCk7XG4gICAgfSk7XG5cbiAgICBjb25zdCB0b2dnbGVNdXRlID0gKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC51bmxvY2soKTtcbiAgICAgIGNvbnN0IG11dGVkID0gdGhpcy5zb3VuZC50b2dnbGVNdXRlKCk7XG4gICAgICB0aGlzLnNhdmUuc2V0dGluZ3MubXV0ZWQgPSBtdXRlZDtcbiAgICAgIHRoaXMudXBkYXRlTXV0ZUJ1dHRvbnMoKTtcbiAgICAgIHZvaWQgcGVyc2lzdFNhdmUodGhpcy5zYXZlKTtcbiAgICB9O1xuICAgIHRoaXMuYnRuTWVudU11dGUuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCB0b2dnbGVNdXRlKTtcbiAgICB0aGlzLmJ0bkh1ZE11dGUuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCB0b2dnbGVNdXRlKTtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4taHVkLXBhdXNlJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy51bmxvY2tBbmRDbGljaygpO1xuICAgICAgdGhpcy5vcGVuUGF1c2VNb2RhbCgpO1xuICAgIH0pO1xuXG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1tb2RhbC1jbG9zZScpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMuY2xvc2VNb2RhbCgpO1xuICAgIH0pO1xuXG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCAoZSkgPT4ge1xuICAgICAgaWYgKGUuY29kZSA9PT0gJ0VzY2FwZScpIHtcbiAgICAgICAgaWYgKCF0aGlzLm1vZGFsQmFja2Ryb3AuY2xhc3NMaXN0LmNvbnRhaW5zKCdoaWRkZW4nKSkge1xuICAgICAgICAgIHRoaXMuY2xvc2VNb2RhbCgpO1xuICAgICAgICB9IGVsc2UgaWYgKHRoaXMuZW5naW5lLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICAgICAgdGhpcy5vcGVuUGF1c2VNb2RhbCgpO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIGJpbmRUb3VjaENvbnRyb2xzKCk6IHZvaWQge1xuICAgIGNvbnN0IGpveSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd0b3VjaC1qb3lzdGljaycpITtcbiAgICBjb25zdCBrbm9iID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RvdWNoLWtub2InKSE7XG4gICAgbGV0IGpveVBvaW50ZXJJZDogbnVtYmVyIHwgbnVsbCA9IG51bGw7XG4gICAgY29uc3QgbWF4UiA9IDQ0O1xuICAgIGNvbnN0IGRlYWR6b25lID0gMC4wODtcblxuICAgIHRoaXMudG91Y2hDb250cm9scy5hZGRFdmVudExpc3RlbmVyKCdjb250ZXh0bWVudScsIChlKSA9PiBlLnByZXZlbnREZWZhdWx0KCkpO1xuICAgIHRoaXMudG91Y2hDb250cm9scy5hZGRFdmVudExpc3RlbmVyKCdzZWxlY3RzdGFydCcsIChlKSA9PiBlLnByZXZlbnREZWZhdWx0KCkpO1xuXG4gICAgY29uc3QgdXBkYXRlU3RpY2sgPSAoY2xpZW50WDogbnVtYmVyLCBjbGllbnRZOiBudW1iZXIpID0+IHtcbiAgICAgIGNvbnN0IHJlY3QgPSBqb3kuZ2V0Qm91bmRpbmdDbGllbnRSZWN0KCk7XG4gICAgICBpZiAocmVjdC53aWR0aCA8PSAwIHx8IHJlY3QuaGVpZ2h0IDw9IDApIHJldHVybjtcbiAgICAgIGNvbnN0IGN4ID0gcmVjdC5sZWZ0ICsgcmVjdC53aWR0aCAqIDAuNTtcbiAgICAgIGNvbnN0IGN5ID0gcmVjdC50b3AgKyByZWN0LmhlaWdodCAqIDAuNTtcbiAgICAgIGxldCBkeCA9IGNsaWVudFggLSBjeDtcbiAgICAgIGxldCBkeSA9IGNsaWVudFkgLSBjeTtcbiAgICAgIGNvbnN0IGRpc3QgPSBNYXRoLmh5cG90KGR4LCBkeSk7XG4gICAgICBpZiAoZGlzdCA+IG1heFIpIHtcbiAgICAgICAgZHggPSAoZHggLyBkaXN0KSAqIG1heFI7XG4gICAgICAgIGR5ID0gKGR5IC8gZGlzdCkgKiBtYXhSO1xuICAgICAgfVxuICAgICAga25vYi5zdHlsZS50cmFuc2Zvcm0gPSBgdHJhbnNsYXRlKCR7ZHh9cHgsICR7ZHl9cHgpYDtcbiAgICAgIGNvbnN0IG54ID0gZHggLyBtYXhSO1xuICAgICAgY29uc3QgbnkgPSBkeSAvIG1heFI7XG4gICAgICBjb25zdCBtYWcgPSBNYXRoLmh5cG90KG54LCBueSk7XG4gICAgICBpZiAobWFnIDwgZGVhZHpvbmUpIHtcbiAgICAgICAgdGhpcy5lbmdpbmUudG91Y2hJbnB1dC5tb3ZlWCA9IDA7XG4gICAgICAgIHRoaXMuZW5naW5lLnRvdWNoSW5wdXQubW92ZVogPSAwO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdGhpcy5lbmdpbmUudG91Y2hJbnB1dC5tb3ZlWCA9IG54O1xuICAgICAgICB0aGlzLmVuZ2luZS50b3VjaElucHV0Lm1vdmVaID0gbnk7XG4gICAgICB9XG4gICAgfTtcblxuICAgIGNvbnN0IGNsZWFyU3RpY2sgPSAoKSA9PiB7XG4gICAgICBqb3lQb2ludGVySWQgPSBudWxsO1xuICAgICAga25vYi5zdHlsZS50cmFuc2Zvcm0gPSAndHJhbnNsYXRlKDBweCwgMHB4KSc7XG4gICAgICB0aGlzLmVuZ2luZS50b3VjaElucHV0Lm1vdmVYID0gMDtcbiAgICAgIHRoaXMuZW5naW5lLnRvdWNoSW5wdXQubW92ZVogPSAwO1xuICAgIH07XG5cbiAgICBqb3kuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmRvd24nLCAoZSkgPT4ge1xuICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgdGhpcy5zb3VuZC51bmxvY2soKTtcbiAgICAgIGlmIChlLnBvaW50ZXJUeXBlID09PSAndG91Y2gnIHx8IGUucG9pbnRlclR5cGUgPT09ICdwZW4nKSB7XG4gICAgICAgIHRoaXMuaXNUb3VjaERldmljZSA9IHRydWU7XG4gICAgICB9XG4gICAgICBqb3lQb2ludGVySWQgPSBlLnBvaW50ZXJJZDtcbiAgICAgIHRyeSB7XG4gICAgICAgIGpveS5zZXRQb2ludGVyQ2FwdHVyZShlLnBvaW50ZXJJZCk7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgLy8gV2luZG93IGxpc3RlbmVycyBzdGlsbCB0cmFjayB0aGUgcG9pbnRlciBpZiBjYXB0dXJlIGlzIHVuYXZhaWxhYmxlXG4gICAgICB9XG4gICAgICB1cGRhdGVTdGljayhlLmNsaWVudFgsIGUuY2xpZW50WSk7XG4gICAgfSk7XG5cbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcm1vdmUnLCAoZSkgPT4ge1xuICAgICAgaWYgKGpveVBvaW50ZXJJZCA9PT0gbnVsbCB8fCBlLnBvaW50ZXJJZCAhPT0gam95UG9pbnRlcklkKSByZXR1cm47XG4gICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICB1cGRhdGVTdGljayhlLmNsaWVudFgsIGUuY2xpZW50WSk7XG4gICAgfSwgeyBwYXNzaXZlOiBmYWxzZSB9KTtcblxuICAgIGNvbnN0IG9uU3RpY2tFbmQgPSAoZTogUG9pbnRlckV2ZW50KSA9PiB7XG4gICAgICBpZiAoam95UG9pbnRlcklkID09PSBudWxsIHx8IGUucG9pbnRlcklkICE9PSBqb3lQb2ludGVySWQpIHJldHVybjtcbiAgICAgIGNsZWFyU3RpY2soKTtcbiAgICB9O1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVydXAnLCBvblN0aWNrRW5kKTtcbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmNhbmNlbCcsIG9uU3RpY2tFbmQpO1xuICAgIGpveS5hZGRFdmVudExpc3RlbmVyKCdsb3N0cG9pbnRlcmNhcHR1cmUnLCAoKSA9PiB7XG4gICAgICBpZiAoam95UG9pbnRlcklkICE9PSBudWxsKSBjbGVhclN0aWNrKCk7XG4gICAgfSk7XG5cbiAgICBjb25zdCBidXR0b25SZXNldHRlcnM6IEFycmF5PCgpID0+IHZvaWQ+ID0gW107XG5cbiAgICBjb25zdCBiaW5kQnRuID0gKGlkOiBzdHJpbmcsIGtleTogJ2p1bXAnIHwgJ3NsaWRlJyB8ICdydW4nIHwgJ2ludGVyYWN0JykgPT4ge1xuICAgICAgY29uc3QgZWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChpZCkhO1xuICAgICAgY29uc3QgYWN0aXZlUG9pbnRlcnMgPSBuZXcgU2V0PG51bWJlcj4oKTtcblxuICAgICAgY29uc3QgcmVsZWFzZUFsbCA9ICgpID0+IHtcbiAgICAgICAgYWN0aXZlUG9pbnRlcnMuY2xlYXIoKTtcbiAgICAgICAgZWwuY2xhc3NMaXN0LnJlbW92ZSgncHJlc3NlZCcpO1xuICAgICAgICB0aGlzLmVuZ2luZS50b3VjaElucHV0W2tleV0gPSBmYWxzZTtcbiAgICAgIH07XG4gICAgICBidXR0b25SZXNldHRlcnMucHVzaChyZWxlYXNlQWxsKTtcblxuICAgICAgZWwuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmRvd24nLCAoZSkgPT4ge1xuICAgICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICAgIHRoaXMuc291bmQudW5sb2NrKCk7XG4gICAgICAgIGlmIChlLnBvaW50ZXJUeXBlID09PSAndG91Y2gnIHx8IGUucG9pbnRlclR5cGUgPT09ICdwZW4nKSB7XG4gICAgICAgICAgdGhpcy5pc1RvdWNoRGV2aWNlID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgICBhY3RpdmVQb2ludGVycy5hZGQoZS5wb2ludGVySWQpO1xuICAgICAgICB0cnkge1xuICAgICAgICAgIGVsLnNldFBvaW50ZXJDYXB0dXJlKGUucG9pbnRlcklkKTtcbiAgICAgICAgfSBjYXRjaCB7XG4gICAgICAgICAgLy8gV2luZG93IGxpc3RlbmVycyBoYW5kbGUgcmVsZWFzZSBpZiBjYXB0dXJlIGlzIHVuYXZhaWxhYmxlXG4gICAgICAgIH1cbiAgICAgICAgZWwuY2xhc3NMaXN0LmFkZCgncHJlc3NlZCcpO1xuICAgICAgICB0aGlzLmVuZ2luZS50b3VjaElucHV0W2tleV0gPSB0cnVlO1xuICAgICAgfSk7XG5cbiAgICAgIGNvbnN0IHJlbGVhc2VQb2ludGVyID0gKGU6IFBvaW50ZXJFdmVudCkgPT4ge1xuICAgICAgICBpZiAoIWFjdGl2ZVBvaW50ZXJzLmRlbGV0ZShlLnBvaW50ZXJJZCkpIHJldHVybjtcbiAgICAgICAgaWYgKGFjdGl2ZVBvaW50ZXJzLnNpemUgPT09IDApIHtcbiAgICAgICAgICBlbC5jbGFzc0xpc3QucmVtb3ZlKCdwcmVzc2VkJyk7XG4gICAgICAgICAgdGhpcy5lbmdpbmUudG91Y2hJbnB1dFtrZXldID0gZmFsc2U7XG4gICAgICAgIH1cbiAgICAgIH07XG5cbiAgICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVydXAnLCByZWxlYXNlUG9pbnRlcik7XG4gICAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmNhbmNlbCcsIHJlbGVhc2VQb2ludGVyKTtcbiAgICAgIGVsLmFkZEV2ZW50TGlzdGVuZXIoJ2xvc3Rwb2ludGVyY2FwdHVyZScsIChlKSA9PiB7XG4gICAgICAgIGlmIChhY3RpdmVQb2ludGVycy5kZWxldGUoZS5wb2ludGVySWQpICYmIGFjdGl2ZVBvaW50ZXJzLnNpemUgPT09IDApIHtcbiAgICAgICAgICBlbC5jbGFzc0xpc3QucmVtb3ZlKCdwcmVzc2VkJyk7XG4gICAgICAgICAgdGhpcy5lbmdpbmUudG91Y2hJbnB1dFtrZXldID0gZmFsc2U7XG4gICAgICAgIH1cbiAgICAgIH0pO1xuICAgIH07XG5cbiAgICBiaW5kQnRuKCd0YnRuLWp1bXAnLCAnanVtcCcpO1xuICAgIGJpbmRCdG4oJ3RidG4tc2xpZGUnLCAnc2xpZGUnKTtcbiAgICBiaW5kQnRuKCd0YnRuLXJ1bicsICdydW4nKTtcbiAgICBiaW5kQnRuKCd0YnRuLWludGVyYWN0JywgJ2ludGVyYWN0Jyk7XG5cbiAgICB0aGlzLnJlc2V0VG91Y2hWaXN1YWxzID0gKCkgPT4ge1xuICAgICAgY2xlYXJTdGljaygpO1xuICAgICAgZm9yIChjb25zdCByZXNldEJ0biBvZiBidXR0b25SZXNldHRlcnMpIHJlc2V0QnRuKCk7XG4gICAgICB0aGlzLmVuZ2luZS5yZXNldFRvdWNoSW5wdXQoKTtcbiAgICB9O1xuICB9XG5cbiAgcHVibGljIHNob3dUaXRsZSgpOiB2b2lkIHtcbiAgICB0aGlzLnJlc2V0VG91Y2hWaXN1YWxzKCk7XG4gICAgdGhpcy5jbG9zZU1vZGFsKGZhbHNlKTtcbiAgICB0aGlzLmVuZ2luZS5yZXR1cm5Ub1RpdGxlKCk7XG4gICAgdGhpcy50aXRsZVNjcmVlbi5jbGFzc0xpc3QucmVtb3ZlKCdoaWRkZW4nKTtcbiAgICB0aGlzLmh1ZC5jbGFzc0xpc3QuYWRkKCdoaWRkZW4nKTtcbiAgICB0aGlzLmh1ZC5jbGFzc0xpc3QucmVtb3ZlKCdoYXMtdG91Y2gnKTtcbiAgICB0aGlzLnRvdWNoQ29udHJvbHMuY2xhc3NMaXN0LnJlbW92ZSgnYWN0aXZlJyk7XG4gICAgdGhpcy5yZWZyZXNoVGl0bGVTdGF0cygpO1xuICB9XG5cbiAgcHVibGljIHN0YXJ0UnVuKGxldmVsTnVtOiBudW1iZXIsIG1vZGU6IEdhbWVNb2RlKTogdm9pZCB7XG4gICAgdGhpcy5yZXNldFRvdWNoVmlzdWFscygpO1xuICAgIHRoaXMuY2xvc2VNb2RhbChmYWxzZSk7XG4gICAgdGhpcy50aXRsZVNjcmVlbi5jbGFzc0xpc3QuYWRkKCdoaWRkZW4nKTtcbiAgICB0aGlzLmh1ZC5jbGFzc0xpc3QucmVtb3ZlKCdoaWRkZW4nKTtcbiAgICB0aGlzLmVuZ2luZS5zdGFydExldmVsKGxldmVsTnVtLCBtb2RlKTtcbiAgICB0aGlzLnN5bmNUb3VjaFZpc2liaWxpdHkoKTtcbiAgICB0aGlzLnVwZGF0ZUh1ZCgpO1xuICB9XG5cbiAgcHJpdmF0ZSBzeW5jVG91Y2hWaXNpYmlsaXR5KCk6IHZvaWQge1xuICAgIGNvbnN0IHByZWYgPSB0aGlzLnNhdmUuc2V0dGluZ3Muc2hvd1RvdWNoQ29udHJvbHM7XG4gICAgY29uc3QgbW9kYWxPcGVuID0gIXRoaXMubW9kYWxCYWNrZHJvcC5jbGFzc0xpc3QuY29udGFpbnMoJ2hpZGRlbicpO1xuICAgIGNvbnN0IHNob3cgPVxuICAgICAgdGhpcy5lbmdpbmUuc2NyZWVuID09PSAncGxheWluZycgJiZcbiAgICAgICFtb2RhbE9wZW4gJiZcbiAgICAgIChwcmVmID09PSAnb24nIHx8IChwcmVmID09PSAnYXV0bycgJiYgdGhpcy5zaG91bGRBdXRvU2hvd1RvdWNoQ29udHJvbHMoKSkpO1xuICAgIHRoaXMudG91Y2hDb250cm9scy5jbGFzc0xpc3QudG9nZ2xlKCdhY3RpdmUnLCBzaG93KTtcbiAgICB0aGlzLmh1ZC5jbGFzc0xpc3QudG9nZ2xlKCdoYXMtdG91Y2gnLCBzaG93KTtcbiAgfVxuXG4gIHB1YmxpYyByZWZyZXNoVGl0bGVTdGF0cygpOiB2b2lkIHtcbiAgICB0aGlzLm1lbnVDb2luc1BpbGwudGV4dENvbnRlbnQgPSBgQ09JTlM6ICR7dGhpcy5zYXZlLmNvaW5zfWA7XG4gICAgdGhpcy5tZW51UHJvZ3Jlc3NQaWxsLnRleHRDb250ZW50ID0gYFVOTE9DS0VEOiAke3RoaXMuc2F2ZS51bmxvY2tlZExldmVsfSAvIDEwMGA7XG4gICAgdGhpcy5idG5QbGF5LnRleHRDb250ZW50ID0gYFBMQVkgTEVWRUwgJHt0aGlzLnNhdmUuY3VycmVudExldmVsfWA7XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZU11dGVCdXR0b25zKCk6IHZvaWQge1xuICAgIGNvbnN0IG11dGVkID0gdGhpcy5zb3VuZC5pc011dGVkKCk7XG4gICAgdGhpcy5idG5NZW51TXV0ZS50ZXh0Q29udGVudCA9IG11dGVkID8gJ1NGWDogT0ZGJyA6ICdTRlg6IE9OJztcbiAgICB0aGlzLmJ0bkh1ZE11dGUudGV4dENvbnRlbnQgPSBtdXRlZCA/ICdNVVRFJyA6ICdTRlgnO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZUh1ZCgpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5lbmdpbmUuc2NyZWVuICE9PSAncGxheWluZycpIHJldHVybjtcbiAgICBjb25zdCBsaXZlcyA9IHRoaXMuZW5naW5lLnAxPy5saXZlcyA/PyAzO1xuICAgIGNvbnN0IGljb25zID0gdGhpcy5odWRMaXZlcy5xdWVyeVNlbGVjdG9yQWxsKCcubGlmZS1pY29uJyk7XG4gICAgaWNvbnMuZm9yRWFjaCgoZWwsIGlkeCkgPT4ge1xuICAgICAgZWwuY2xhc3NMaXN0LnRvZ2dsZSgnbG9zdCcsIGlkeCA+PSBsaXZlcyk7XG4gICAgfSk7XG4gICAgdGhpcy5odWRMaXZlc0xhYmVsLnRleHRDb250ZW50ID0gYCR7bGl2ZXN9ICR7bGl2ZXMgPT09IDEgPyAnTElGRScgOiAnTElWRVMnfWA7XG5cbiAgICBjb25zdCBkZWYgPSB0aGlzLmVuZ2luZS5nZXRMZXZlbERlZigpO1xuICAgIHRoaXMuaHVkU3RhZ2VUYWcudGV4dENvbnRlbnQgPSBkZWYudGl0bGU7XG4gICAgdGhpcy5odWRDcFRhZy50ZXh0Q29udGVudCA9XG4gICAgICB0aGlzLmVuZ2luZS5hY3RpdmVDaGVja3BvaW50SWR4ID4gMFxuICAgICAgICA/IGBDSEVDS1BPSU5UOiAjJHt0aGlzLmVuZ2luZS5hY3RpdmVDaGVja3BvaW50SWR4fWBcbiAgICAgICAgOiAnQ0hFQ0tQT0lOVDogU1RBUlQnO1xuICAgIHRoaXMuaHVkQ29pbnMudGV4dENvbnRlbnQgPSBgQ09JTlM6ICR7dGhpcy5zYXZlLmNvaW5zfWA7XG4gICAgdGhpcy5odWRUaW1lci50ZXh0Q29udGVudCA9IHRoaXMuZm9ybWF0VGltZSh0aGlzLmVuZ2luZS5lbGFwc2VkKTtcblxuICAgIGNvbnN0IGJvc3MgPSB0aGlzLmVuZ2luZS5nZXRCb3NzU3RhdGUoKTtcbiAgICBpZiAoYm9zcyAmJiBib3NzLmhwID4gMCkge1xuICAgICAgdGhpcy5odWRCb3NzQmFyLmNsYXNzTGlzdC5hZGQoJ3Nob3cnKTtcbiAgICAgIHRoaXMuaHVkQm9zc05hbWUudGV4dENvbnRlbnQgPSBib3NzLm5hbWU7XG4gICAgICB0aGlzLmh1ZEJvc3NIcC50ZXh0Q29udGVudCA9IGAke2Jvc3MuaHB9IC8gJHtib3NzLm1heEhwfSBDT1JFU2A7XG4gICAgICB0aGlzLmh1ZEJvc3NGaWxsLnN0eWxlLndpZHRoID0gYCR7KGJvc3MuaHAgLyBib3NzLm1heEhwKSAqIDEwMH0lYDtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5odWRCb3NzQmFyLmNsYXNzTGlzdC5yZW1vdmUoJ3Nob3cnKTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgc2hvd0FsZXJ0KG1zZzogc3RyaW5nLCBib3JkZXJDb2xvcj86IHN0cmluZyk6IHZvaWQge1xuICAgIHRoaXMuaHVkQWxlcnQudGV4dENvbnRlbnQgPSBtc2c7XG4gICAgdGhpcy5odWRBbGVydC5zdHlsZS5ib3JkZXJDb2xvciA9IGJvcmRlckNvbG9yID8/ICcjZmY2YjYzJztcbiAgICB0aGlzLmh1ZEFsZXJ0LmNsYXNzTGlzdC5hZGQoJ3Nob3cnKTtcbiAgICBpZiAodGhpcy5hbGVydFRpbWVyICE9PSBudWxsKSB3aW5kb3cuY2xlYXJUaW1lb3V0KHRoaXMuYWxlcnRUaW1lcik7XG4gICAgdGhpcy5hbGVydFRpbWVyID0gd2luZG93LnNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgdGhpcy5odWRBbGVydC5jbGFzc0xpc3QucmVtb3ZlKCdzaG93Jyk7XG4gICAgICB0aGlzLmFsZXJ0VGltZXIgPSBudWxsO1xuICAgIH0sIDI0MDApO1xuICB9XG5cbiAgcHVibGljIHNldEludGVyYWN0UHJvbXB0KHRleHQ6IHN0cmluZyB8IG51bGwpOiB2b2lkIHtcbiAgICBpZiAodGV4dCkge1xuICAgICAgdGhpcy5odWRJbnRlcmFjdC50ZXh0Q29udGVudCA9IHRoaXMuaXNUb3VjaERldmljZSA/IHRleHQucmVwbGFjZSgnW0VdJywgJ1RBUCBVU0U6JykgOiB0ZXh0O1xuICAgICAgdGhpcy5odWRJbnRlcmFjdC5jbGFzc0xpc3QuYWRkKCdzaG93Jyk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuaHVkSW50ZXJhY3QuY2xhc3NMaXN0LnJlbW92ZSgnc2hvdycpO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBmbGFzaFNjcmVlbihyZ2JhOiBzdHJpbmcsIGR1cmF0aW9uTXMgPSAyMjApOiB2b2lkIHtcbiAgICB0aGlzLmZ4T3ZlcmxheS5zdHlsZS5iYWNrZ3JvdW5kID0gcmdiYTtcbiAgICB0aGlzLmZ4T3ZlcmxheS5zdHlsZS5vcGFjaXR5ID0gJzEnO1xuICAgIGlmICh0aGlzLmZsYXNoVGltZXIgIT09IG51bGwpIHdpbmRvdy5jbGVhclRpbWVvdXQodGhpcy5mbGFzaFRpbWVyKTtcbiAgICB0aGlzLmZsYXNoVGltZXIgPSB3aW5kb3cuc2V0VGltZW91dCgoKSA9PiB7XG4gICAgICB0aGlzLmZ4T3ZlcmxheS5zdHlsZS5vcGFjaXR5ID0gJzAnO1xuICAgICAgdGhpcy5mbGFzaFRpbWVyID0gbnVsbDtcbiAgICB9LCBkdXJhdGlvbk1zKTtcbiAgfVxuXG4gIHByaXZhdGUgb3Blbk1vZGFsKHRpdGxlOiBzdHJpbmcsIGh0bWw6IHN0cmluZyk6IHZvaWQge1xuICAgIHRoaXMucmVzZXRUb3VjaFZpc3VhbHMoKTtcbiAgICB0aGlzLm1vZGFsVGl0bGUudGV4dENvbnRlbnQgPSB0aXRsZTtcbiAgICB0aGlzLm1vZGFsQm9keS5pbm5lckhUTUwgPSBodG1sO1xuICAgIHRoaXMubW9kYWxCYWNrZHJvcC5jbGFzc0xpc3QucmVtb3ZlKCdoaWRkZW4nKTtcbiAgICB0aGlzLnRvdWNoQ29udHJvbHMuY2xhc3NMaXN0LnJlbW92ZSgnYWN0aXZlJyk7XG4gICAgdGhpcy5odWQuY2xhc3NMaXN0LnJlbW92ZSgnaGFzLXRvdWNoJyk7XG4gIH1cblxuICBwdWJsaWMgY2xvc2VNb2RhbChyZXN1bWVJZlBhdXNlZCA9IHRydWUpOiB2b2lkIHtcbiAgICB0aGlzLm1vZGFsQmFja2Ryb3AuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG4gICAgaWYgKHJlc3VtZUlmUGF1c2VkICYmIHRoaXMuZW5naW5lLnNjcmVlbiA9PT0gJ3BhdXNlZCcpIHtcbiAgICAgIHdpbmRvdy5nYW1lPy5yZXN1bWUoKTtcbiAgICAgIHRoaXMuc3luY1RvdWNoVmlzaWJpbGl0eSgpO1xuICAgICAgY29uc3QgY2FudmFzID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dhbWUtY2FudmFzJykgYXMgSFRNTEVsZW1lbnQgfCBudWxsO1xuICAgICAgdHJ5IHtcbiAgICAgICAgY2FudmFzPy5mb2N1cyh7IHByZXZlbnRTY3JvbGw6IHRydWUgfSk7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgLy8gSWdub3JlIGZvY3VzIGVycm9yc1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgb3BlblBhdXNlTW9kYWwoKTogdm9pZCB7XG4gICAgd2luZG93LmdhbWU/LnBhdXNlKCk7XG4gICAgdGhpcy5vcGVuTW9kYWwoXG4gICAgICAnUEFVU0VEJyxcbiAgICAgIGBcbiAgICAgIDxkaXYgc3R5bGU9XCJkaXNwbGF5OmZsZXg7ZmxleC1kaXJlY3Rpb246Y29sdW1uO2dhcDoxMHB4O1wiPlxuICAgICAgICA8YnV0dG9uIGNsYXNzPVwiYnRuIGJ0bi1wcmltYXJ5XCIgaWQ9XCJtLXJlc3VtZVwiPlJFU1VNRSBSVU48L2J1dHRvbj5cbiAgICAgICAgPGJ1dHRvbiBjbGFzcz1cImJ0blwiIGlkPVwibS1yZXN0YXJ0XCI+UkVTVEFSVCBMRVZFTCAoMyBMSVZFUyk8L2J1dHRvbj5cbiAgICAgICAgPGJ1dHRvbiBjbGFzcz1cImJ0blwiIGlkPVwibS1zZXR0aW5nc1wiPlNFVFRJTkdTPC9idXR0b24+XG4gICAgICAgIDxidXR0b24gY2xhc3M9XCJidG5cIiBpZD1cIm0tbWVudVwiPk1BSU4gTUVOVTwvYnV0dG9uPlxuICAgICAgPC9kaXY+XG4gICAgICBgXG4gICAgKTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbS1yZXN1bWUnKSEub25jbGljayA9ICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMuY2xvc2VNb2RhbCh0cnVlKTtcbiAgICB9O1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdtLXJlc3RhcnQnKSEub25jbGljayA9ICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMuc3RhcnRSdW4odGhpcy5lbmdpbmUuY3VycmVudExldmVsTnVtLCB0aGlzLmVuZ2luZS5tb2RlKTtcbiAgICB9O1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdtLXNldHRpbmdzJykhLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgICB0aGlzLnVubG9ja0FuZENsaWNrKCk7XG4gICAgICB0aGlzLm9wZW5TZXR0aW5nc01vZGFsKCk7XG4gICAgfTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbS1tZW51JykhLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgICB0aGlzLnVubG9ja0FuZENsaWNrKCk7XG4gICAgICB0aGlzLnNob3dUaXRsZSgpO1xuICAgIH07XG4gIH1cblxuICBwdWJsaWMgc2hvd0dhbWVPdmVyTW9kYWwoc3RhdHM6IHsgbGV2ZWw6IG51bWJlcjsgZGVhdGhzOiBudW1iZXI7IGNvaW5zRWFybmVkOiBudW1iZXIgfSk6IHZvaWQge1xuICAgIHRoaXMub3Blbk1vZGFsKFxuICAgICAgJ09VVCBPRiBMSVZFUyBcdTIwMTQgR0FNRSBPVkVSJyxcbiAgICAgIGBcbiAgICAgIDxkaXYgY2xhc3M9XCJjYXJkXCIgc3R5bGU9XCJ0ZXh0LWFsaWduOmNlbnRlcjtib3JkZXItY29sb3I6I2ZmM2IzMDtcIj5cbiAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtdGl0bGVcIiBzdHlsZT1cImZvbnQtc2l6ZToyMHB4O2NvbG9yOiNmZjViNTI7XCI+QUxMIDMgTElWRVMgQ09OU1VNRUQ8L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtc3ViXCI+TGV2ZWwgJHtzdGF0cy5sZXZlbH0gJmJ1bGw7IENvaW5zIEtlcHQ6ICske3N0YXRzLmNvaW5zRWFybmVkfTwvZGl2PlxuICAgICAgPC9kaXY+XG4gICAgICA8ZGl2IHN0eWxlPVwiZGlzcGxheTpmbGV4O2ZsZXgtd3JhcDp3cmFwO2dhcDoxMHB4O2p1c3RpZnktY29udGVudDpjZW50ZXI7XCI+XG4gICAgICAgIDxidXR0b24gY2xhc3M9XCJidG4gYnRuLXByaW1hcnlcIiBpZD1cImdvLXJldHJ5XCI+UkVUUlkgTEVWRUwgJHtzdGF0cy5sZXZlbH08L2J1dHRvbj5cbiAgICAgICAgPGJ1dHRvbiBjbGFzcz1cImJ0blwiIGlkPVwiZ28tbWVudVwiPk1BSU4gTUVOVTwvYnV0dG9uPlxuICAgICAgPC9kaXY+XG4gICAgICBgXG4gICAgKTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tcmV0cnknKSEub25jbGljayA9ICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMuc3RhcnRSdW4oc3RhdHMubGV2ZWwsIHRoaXMuZW5naW5lLm1vZGUpO1xuICAgIH07XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dvLW1lbnUnKSEub25jbGljayA9ICgpID0+IHtcbiAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgIHRoaXMuc2hvd1RpdGxlKCk7XG4gICAgfTtcbiAgfVxuXG4gIHB1YmxpYyBzaG93VmljdG9yeU1vZGFsKHN0YXRzOiB7XG4gICAgbGV2ZWw6IG51bWJlcjtcbiAgICB0aW1lU2VjOiBudW1iZXI7XG4gICAgY29pbnNFYXJuZWQ6IG51bWJlcjtcbiAgICBsaXZlc0xlZnQ6IG51bWJlcjtcbiAgICBtb2RlOiBHYW1lTW9kZTtcbiAgICB3aW5uZXI/OiBzdHJpbmc7XG4gICAgaXNCb3NzOiBib29sZWFuO1xuICB9KTogdm9pZCB7XG4gICAgY29uc3QgbmV4dEx2bCA9IE1hdGgubWluKDEwMCwgc3RhdHMubGV2ZWwgKyAxKTtcbiAgICBjb25zdCBoZWFkbGluZSA9XG4gICAgICBzdGF0cy5tb2RlID09PSAnbXVsdGlwbGF5ZXInXG4gICAgICAgID8gYCR7c3RhdHMud2lubmVyID8/ICdQTEFZRVIgMSd9IFdJTlMgVEhFIFJBQ0UhYFxuICAgICAgICA6IHN0YXRzLm1vZGUgPT09ICdkYWlseSdcbiAgICAgICAgICA/IGBEQUlMWSBDSEFMTEVOR0UgQ0xFQVJFRCAoJHt0b2RheURhdGVLZXkoKX0pIWBcbiAgICAgICAgICA6IHN0YXRzLmlzQm9zc1xuICAgICAgICAgICAgPyBgV09STEQgQk9TUyBERUZFQVRFRCFgXG4gICAgICAgICAgICA6IGBMRVZFTCAke3N0YXRzLmxldmVsfSBTVVJWSVZFRCFgO1xuXG4gICAgdGhpcy5vcGVuTW9kYWwoXG4gICAgICAnU1RBR0UgQ09NUExFVEUnLFxuICAgICAgYFxuICAgICAgPGRpdiBjbGFzcz1cImNhcmRcIiBzdHlsZT1cInRleHQtYWxpZ246Y2VudGVyO2JvcmRlci1jb2xvcjojNGFkZTgwO1wiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC10aXRsZVwiIHN0eWxlPVwiZm9udC1zaXplOjIwcHg7Y29sb3I6IzRhZGU4MDtcIj4ke2hlYWRsaW5lfTwvZGl2PlxuICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC1zdWJcIj5UaW1lOiAke3RoaXMuZm9ybWF0VGltZShzdGF0cy50aW1lU2VjKX0gJmJ1bGw7IExpdmVzIExlZnQ6ICR7c3RhdHMubGl2ZXNMZWZ0fS8zICZidWxsOyBCb251cyBDb2luczogKyR7c3RhdHMuY29pbnNFYXJuZWQgKyAyMH08L2Rpdj5cbiAgICAgIDwvZGl2PlxuICAgICAgPGRpdiBzdHlsZT1cImRpc3BsYXk6ZmxleDtmbGV4LXdyYXA6d3JhcDtnYXA6MTBweDtqdXN0aWZ5LWNvbnRlbnQ6Y2VudGVyO1wiPlxuICAgICAgICAke1xuICAgICAgICAgIHN0YXRzLm1vZGUgPT09ICdjYW1wYWlnbicgJiYgc3RhdHMubGV2ZWwgPCAxMDBcbiAgICAgICAgICAgID8gYDxidXR0b24gY2xhc3M9XCJidG4gYnRuLXByaW1hcnlcIiBpZD1cInYtbmV4dFwiPk5FWFQgTEVWRUwgKCR7bmV4dEx2bH0pPC9idXR0b24+YFxuICAgICAgICAgICAgOiAnJ1xuICAgICAgICB9XG4gICAgICAgIDxidXR0b24gY2xhc3M9XCJidG5cIiBpZD1cInYtcmVwbGF5XCI+UkVQTEFZPC9idXR0b24+XG4gICAgICAgIDxidXR0b24gY2xhc3M9XCJidG5cIiBpZD1cInYtbWVudVwiPk1BSU4gTUVOVTwvYnV0dG9uPlxuICAgICAgPC9kaXY+XG4gICAgICBgXG4gICAgKTtcbiAgICBjb25zdCBuZXh0QnRuID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3YtbmV4dCcpO1xuICAgIGlmIChuZXh0QnRuKSB7XG4gICAgICBuZXh0QnRuLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgICAgdGhpcy5zdGFydFJ1bihuZXh0THZsLCAnY2FtcGFpZ24nKTtcbiAgICAgIH07XG4gICAgfVxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd2LXJlcGxheScpIS5vbmNsaWNrID0gKCkgPT4ge1xuICAgICAgdGhpcy51bmxvY2tBbmRDbGljaygpO1xuICAgICAgdGhpcy5zdGFydFJ1bihzdGF0cy5sZXZlbCwgc3RhdHMubW9kZSk7XG4gICAgfTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndi1tZW51JykhLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgICB0aGlzLnVubG9ja0FuZENsaWNrKCk7XG4gICAgICB0aGlzLnNob3dUaXRsZSgpO1xuICAgIH07XG4gIH1cblxuICBwcml2YXRlIG9wZW5Xb3JsZHNNb2RhbCgpOiB2b2lkIHtcbiAgICBjb25zdCByZW5kZXIgPSAoKSA9PiB7XG4gICAgICBjb25zdCB3b3JsZCA9IFdPUkxEU1t0aGlzLnNlbGVjdGVkV29ybGRUYWIgLSAxXTtcbiAgICAgIGNvbnN0IHRhYnNIdG1sID0gV09STERTLm1hcChcbiAgICAgICAgKHcpID0+IGBcbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwiYnRuIGJ0bi1zbSAke3cuaWQgPT09IHRoaXMuc2VsZWN0ZWRXb3JsZFRhYiA/ICdidG4tcHJpbWFyeScgOiAnJ31cIiBkYXRhLXdvcmxkPVwiJHt3LmlkfVwiPlxuICAgICAgICAgICAgVyR7dy5pZH06ICR7dy5uYW1lLnNwbGl0KCcgJylbMF19XG4gICAgICAgICAgPC9idXR0b24+YFxuICAgICAgKS5qb2luKCcnKTtcblxuICAgICAgY29uc3Qgc3RhcnRMdmwgPSAod29ybGQuaWQgLSAxKSAqIDEwICsgMTtcbiAgICAgIGNvbnN0IGxldmVsc0h0bWwgPSBBcnJheS5mcm9tKHsgbGVuZ3RoOiAxMCB9LCAoXywgaSkgPT4ge1xuICAgICAgICBjb25zdCBsdmwgPSBzdGFydEx2bCArIGk7XG4gICAgICAgIGNvbnN0IHVubG9ja2VkID0gbHZsIDw9IHRoaXMuc2F2ZS51bmxvY2tlZExldmVsO1xuICAgICAgICBjb25zdCBjbGVhcmVkID0gQm9vbGVhbih0aGlzLnNhdmUuYmVzdFRpbWVzW1N0cmluZyhsdmwpXSk7XG4gICAgICAgIGNvbnN0IGlzQm9zcyA9IGkgPT09IDk7XG4gICAgICAgIHJldHVybiBgXG4gICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cImJ0biBsZXZlbC1idG4gJHt1bmxvY2tlZCA/ICcnIDogJ2xvY2tlZCd9ICR7aXNCb3NzID8gJ2Jvc3MtbHZsJyA6ICcnfSAke2NsZWFyZWQgPyAnY2xlYXJlZCcgOiAnJ31cIlxuICAgICAgICAgICAgZGF0YS1sdmw9XCIke2x2bH1cIiAke3VubG9ja2VkID8gJycgOiAnZGlzYWJsZWQnfT5cbiAgICAgICAgICAgIDxzcGFuPiR7bHZsfTwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIHN0eWxlPVwiZm9udC1zaXplOjEwcHg7Y29sb3I6JHtpc0Jvc3MgPyAnI2ZjYTVhNScgOiAnIzk0YTNiOCd9O1wiPiR7aXNCb3NzID8gJ0JPU1MnIDogY2xlYXJlZCA/ICdET05FJyA6IHVubG9ja2VkID8gJ09QRU4nIDogJ0xPQ0snfTwvc3Bhbj5cbiAgICAgICAgICA8L2J1dHRvbj5gO1xuICAgICAgfSkuam9pbignJyk7XG5cbiAgICAgIHRoaXMub3Blbk1vZGFsKFxuICAgICAgICAnMTAgV09STERTIFx1MjAyMiAxMDAgTEVWRUxTJyxcbiAgICAgICAgYFxuICAgICAgICA8ZGl2IHN0eWxlPVwiZGlzcGxheTpmbGV4O2ZsZXgtd3JhcDp3cmFwO2dhcDo2cHg7XCI+JHt0YWJzSHRtbH08L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cImNhcmRcIj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC10aXRsZVwiPldPUkxEICR7d29ybGQuaWR9OiAke3dvcmxkLm5hbWV9PC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtc3ViXCI+JHt3b3JsZC5zdWJ0aXRsZX0gJmJ1bGw7IEJvc3M6ICR7d29ybGQuYm9zc05hbWV9PC9kaXY+XG4gICAgICAgIDwvZGl2PlxuICAgICAgICA8ZGl2IGNsYXNzPVwibGV2ZWwtZ3JpZFwiPiR7bGV2ZWxzSHRtbH08L2Rpdj5cbiAgICAgICAgYFxuICAgICAgKTtcblxuICAgICAgdGhpcy5tb2RhbEJvZHkucXVlcnlTZWxlY3RvckFsbDxIVE1MQnV0dG9uRWxlbWVudD4oJ1tkYXRhLXdvcmxkXScpLmZvckVhY2goKGIpID0+IHtcbiAgICAgICAgYi5vbmNsaWNrID0gKCkgPT4ge1xuICAgICAgICAgIHRoaXMudW5sb2NrQW5kQ2xpY2soKTtcbiAgICAgICAgICB0aGlzLnNlbGVjdGVkV29ybGRUYWIgPSBOdW1iZXIoYi5kYXRhc2V0LndvcmxkKTtcbiAgICAgICAgICByZW5kZXIoKTtcbiAgICAgICAgfTtcbiAgICAgIH0pO1xuICAgICAgdGhpcy5tb2RhbEJvZHkucXVlcnlTZWxlY3RvckFsbDxIVE1MQnV0dG9uRWxlbWVudD4oJ1tkYXRhLWx2bF0nKS5mb3JFYWNoKChiKSA9PiB7XG4gICAgICAgIGIub25jbGljayA9ICgpID0+IHtcbiAgICAgICAgICBjb25zdCBsdmwgPSBOdW1iZXIoYi5kYXRhc2V0Lmx2bCk7XG4gICAgICAgICAgaWYgKGx2bCA8PSB0aGlzLnNhdmUudW5sb2NrZWRMZXZlbCkge1xuICAgICAgICAgICAgdGhpcy51bmxvY2tBbmRDbGljaygpO1xuICAgICAgICAgICAgdGhpcy5zYXZlLmN1cnJlbnRMZXZlbCA9IGx2bDtcbiAgICAgICAgICAgIHZvaWQgcGVyc2lzdFNhdmUodGhpcy5zYXZlKTtcbiAgICAgICAgICAgIHRoaXMuc3RhcnRSdW4obHZsLCAnY2FtcGFpZ24nKTtcbiAgICAgICAgICB9XG4gICAgICAgIH07XG4gICAgICB9KTtcbiAgICB9O1xuICAgIHJlbmRlcigpO1xuICB9XG5cbiAgcHJpdmF0ZSBvcGVuU2hvcE1vZGFsKCk6IHZvaWQge1xuICAgIGNvbnN0IHJlbmRlciA9ICgpID0+IHtcbiAgICAgIGNvbnN0IGNhcmRzID0gU0tJTlMubWFwKChzaykgPT4ge1xuICAgICAgICBjb25zdCBvd25lZCA9IHRoaXMuc2F2ZS5vd25lZFNraW5zLmluY2x1ZGVzKHNrLmlkKTtcbiAgICAgICAgY29uc3QgZXF1aXBwZWQgPSB0aGlzLnNhdmUuZXF1aXBwZWRTa2luID09PSBzay5pZDtcbiAgICAgICAgY29uc3QgaGV4ID0gKG46IG51bWJlcikgPT4gYCMke24udG9TdHJpbmcoMTYpLnBhZFN0YXJ0KDYsICcwJyl9YDtcbiAgICAgICAgcmV0dXJuIGBcbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZCAke2VxdWlwcGVkID8gJ2FjdGl2ZS1jYXJkJyA6ICcnfVwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInN3YXRjaFwiIHN0eWxlPVwiYmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoOTBkZWcsICR7aGV4KHNrLnN1aXRDb2xvcil9LCAke2hleChzay5hcm1vckNvbG9yKX0sICR7aGV4KHNrLnZpc29yQ29sb3IpfSk7XCI+PC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC10aXRsZVwiPiR7c2submFtZX08L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJjYXJkLXN1YlwiPiR7c2suZGVzY3JpcHRpb259PC9kaXY+XG4gICAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwiYnRuIGJ0bi1zbSAke2VxdWlwcGVkID8gJ2J0bi1hY2NlbnQnIDogb3duZWQgPyAnJyA6ICdidG4tZ29sZCd9XCIgZGF0YS1za2luPVwiJHtzay5pZH1cIj5cbiAgICAgICAgICAgICAgJHtlcXVpcHBlZCA/ICdFUVVJUFBFRCcgOiBvd25lZCA/ICdFUVVJUCcgOiBgQlVZICgke3NrLmNvc3R9IENPSU5TKWB9XG4gICAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5gO1xuICAgICAgfSkuam9pbignJyk7XG5cbiAgICAgIHRoaXMub3Blbk1vZGFsKFxuICAgICAgICBgU0tJTlMgU0hPUCBcdTIwMjIgJHt0aGlzLnNhdmUuY29pbnN9IENPSU5TYCxcbiAgICAgICAgYDxkaXYgY2xhc3M9XCJncmlkLWNhcmRzXCI+JHtjYXJkc308L2Rpdj5gXG4gICAgICApO1xuXG4gICAgICB0aGlzLm1vZGFsQm9keS5xdWVyeVNlbGVjdG9yQWxsPEhUTUxCdXR0b25FbGVtZW50PignW2RhdGEtc2tpbl0nKS5mb3JFYWNoKChiKSA9PiB7XG4gICAgICAgIGIub25jbGljayA9ICgpID0+IHtcbiAgICAgICAgICB0aGlzLnVubG9ja0FuZENsaWNrKCk7XG4gICAgICAgICAgY29uc3Qgc2sgPSBTS0lOUy5maW5kKChzKSA9PiBzLmlkID09PSBiLmRhdGFzZXQuc2tpbik7XG4gICAgICAgICAgaWYgKCFzaykgcmV0dXJuO1xuICAgICAgICAgIGlmICh0aGlzLnNhdmUub3duZWRTa2lucy5pbmNsdWRlcyhzay5pZCkpIHtcbiAgICAgICAgICAgIHRoaXMuc2F2ZS5lcXVpcHBlZFNraW4gPSBzay5pZDtcbiAgICAgICAgICAgIHRoaXMuZW5naW5lLmFwcGx5U2tpbihzay5pZCk7XG4gICAgICAgICAgICB2b2lkIHBlcnNpc3RTYXZlKHRoaXMuc2F2ZSk7XG4gICAgICAgICAgICByZW5kZXIoKTtcbiAgICAgICAgICB9IGVsc2UgaWYgKHRoaXMuc2F2ZS5jb2lucyA+PSBzay5jb3N0KSB7XG4gICAgICAgICAgICB0aGlzLnNhdmUuY29pbnMgLT0gc2suY29zdDtcbiAgICAgICAgICAgIHRoaXMuc2F2ZS5vd25lZFNraW5zLnB1c2goc2suaWQpO1xuICAgICAgICAgICAgdGhpcy5zYXZlLmVxdWlwcGVkU2tpbiA9IHNrLmlkO1xuICAgICAgICAgICAgdGhpcy5lbmdpbmUuYXBwbHlTa2luKHNrLmlkKTtcbiAgICAgICAgICAgIHRoaXMucmVmcmVzaFRpdGxlU3RhdHMoKTtcbiAgICAgICAgICAgIHZvaWQgcGVyc2lzdFNhdmUodGhpcy5zYXZlKTtcbiAgICAgICAgICAgIHJlbmRlcigpO1xuICAgICAgICAgIH1cbiAgICAgICAgfTtcbiAgICAgIH0pO1xuICAgIH07XG4gICAgcmVuZGVyKCk7XG4gIH1cblxuICBwcml2YXRlIG9wZW5BY2hpZXZlbWVudHNNb2RhbCgpOiB2b2lkIHtcbiAgICBjb25zdCBjYXJkcyA9IEFDSElFVkVNRU5UUy5tYXAoKGEpID0+IHtcbiAgICAgIGNvbnN0IGRvbmUgPSB0aGlzLnNhdmUuYWNoaWV2ZW1lbnRzLmluY2x1ZGVzKGEuaWQpO1xuICAgICAgcmV0dXJuIGBcbiAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQgJHtkb25lID8gJ2FjdGl2ZS1jYXJkJyA6ICcnfVwiIHN0eWxlPVwiJHtkb25lID8gJ2JvcmRlci1jb2xvcjojNGFkZTgwOycgOiAnb3BhY2l0eTowLjc1Oyd9XCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtdGl0bGVcIj4ke2RvbmUgPyAnJiMxMDAwMzsgJyA6ICcnfSR7YS50aXRsZX08L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC1zdWJcIj4ke2EuZGVzY308L2Rpdj5cbiAgICAgICAgICA8ZGl2IHN0eWxlPVwiZm9udC1zaXplOjEycHg7Y29sb3I6I2ZiYmYyNDtmb250LXdlaWdodDo3MDA7XCI+UkVXQVJEOiArJHthLnJld2FyZH0gQ09JTlM8L2Rpdj5cbiAgICAgICAgPC9kaXY+YDtcbiAgICB9KS5qb2luKCcnKTtcbiAgICB0aGlzLm9wZW5Nb2RhbCgnQUNISUVWRU1FTlRTJywgYDxkaXYgY2xhc3M9XCJncmlkLWNhcmRzXCI+JHtjYXJkc308L2Rpdj5gKTtcbiAgfVxuXG4gIHByaXZhdGUgb3BlbkxlYWRlcmJvYXJkTW9kYWwoKTogdm9pZCB7XG4gICAgY29uc3Qgcm93cyA9IHRoaXMuc2F2ZS5sZWFkZXJib2FyZFxuICAgICAgLm1hcChcbiAgICAgICAgKGUsIGkpID0+IGBcbiAgICAgICAgICA8ZGl2IGNsYXNzPVwidGFibGUtcm93XCI+XG4gICAgICAgICAgICA8c3Ryb25nPiMke2kgKyAxfTwvc3Ryb25nPlxuICAgICAgICAgICAgPHNwYW4+JHtlLm5hbWV9IDxzbWFsbCBzdHlsZT1cImNvbG9yOiM5NGEzYjg7XCI+KCR7ZS5tb2RlfSk8L3NtYWxsPjwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuPkxWTCAke2UubGV2ZWx9PC9zcGFuPlxuICAgICAgICAgICAgPHNwYW4gc3R5bGU9XCJjb2xvcjojMzhiZGY4O1wiPiR7dGhpcy5mb3JtYXRUaW1lKGUudGltZVNlYyl9PC9zcGFuPlxuICAgICAgICAgIDwvZGl2PmBcbiAgICAgIClcbiAgICAgIC5qb2luKCcnKTtcbiAgICB0aGlzLm9wZW5Nb2RhbChcbiAgICAgICdMT0NBTCBMRUFERVJCT0FSRCcsXG4gICAgICBgPGRpdiBzdHlsZT1cImRpc3BsYXk6ZmxleDtmbGV4LWRpcmVjdGlvbjpjb2x1bW47Z2FwOjZweDtcIj4ke3Jvd3MgfHwgJzxkaXYgY2xhc3M9XCJjYXJkLXN1YlwiPkNvbXBsZXRlIGEgbGV2ZWwgdG8gcG9zdCB5b3VyIHJ1biE8L2Rpdj4nfTwvZGl2PmBcbiAgICApO1xuICB9XG5cbiAgcHJpdmF0ZSBvcGVuU2V0dGluZ3NNb2RhbCgpOiB2b2lkIHtcbiAgICBjb25zdCBzID0gdGhpcy5zYXZlLnNldHRpbmdzO1xuICAgIHRoaXMub3Blbk1vZGFsKFxuICAgICAgJ1NFVFRJTkdTJyxcbiAgICAgIGBcbiAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5nLXJvd1wiPlxuICAgICAgICA8ZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJjYXJkLXRpdGxlXCI+VG91Y2ggSm95c3RpY2sgU2Vuc2l0aXZpdHk8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC1zdWJcIj5DdXJyZW50OiA8c3BhbiBpZD1cInZhbC10b3VjaC1zZW5zXCI+JHtzLnRvdWNoU2Vuc2l0aXZpdHkudG9GaXhlZCgyKX14PC9zcGFuPjwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgICAgPGlucHV0IHR5cGU9XCJyYW5nZVwiIGlkPVwiaW5wLXRvdWNoLXNlbnNcIiBtaW49XCIwLjVcIiBtYXg9XCIyLjBcIiBzdGVwPVwiMC4xXCIgdmFsdWU9XCIke3MudG91Y2hTZW5zaXRpdml0eX1cIiAvPlxuICAgICAgPC9kaXY+XG4gICAgICA8ZGl2IGNsYXNzPVwic2V0dGluZy1yb3dcIj5cbiAgICAgICAgPGRpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC10aXRsZVwiPk9uLVNjcmVlbiBNb2JpbGUgQ29udHJvbHM8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiY2FyZC1zdWJcIj5TaG93IHZpcnR1YWwgam95c3RpY2sgJiBhY3Rpb24gYnV0dG9uczwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgICAgPGJ1dHRvbiBjbGFzcz1cImJ0biBidG4tc21cIiBpZD1cImJ0bi10b3VjaC1tb2RlXCI+JHtzLnNob3dUb3VjaENvbnRyb2xzLnRvVXBwZXJDYXNlKCl9PC9idXR0b24+XG4gICAgICA8L2Rpdj5cbiAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5nLXJvd1wiPlxuICAgICAgICA8ZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJjYXJkLXRpdGxlXCI+QXVkaW8gJiBTb3VuZCBFZmZlY3RzPC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cImNhcmQtc3ViXCI+VG9nZ2xlIGFsbCBtdXNpYyBhbmQgdHJhcCBhdWRpbzwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgICAgPGJ1dHRvbiBjbGFzcz1cImJ0biBidG4tc21cIiBpZD1cImJ0bi1zZXQtbXV0ZVwiPiR7dGhpcy5zb3VuZC5pc011dGVkKCkgPyAnTVVURUQnIDogJ0VOQUJMRUQnfTwvYnV0dG9uPlxuICAgICAgPC9kaXY+XG4gICAgICBgXG4gICAgKTtcblxuICAgIGNvbnN0IHNlbnNJbnAgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaW5wLXRvdWNoLXNlbnMnKSBhcyBIVE1MSW5wdXRFbGVtZW50O1xuICAgIGNvbnN0IHNlbnNWYWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndmFsLXRvdWNoLXNlbnMnKSE7XG4gICAgc2Vuc0lucC5vbmlucHV0ID0gKCkgPT4ge1xuICAgICAgdGhpcy5zYXZlLnNldHRpbmdzLnRvdWNoU2Vuc2l0aXZpdHkgPSBwYXJzZUZsb2F0KHNlbnNJbnAudmFsdWUpO1xuICAgICAgc2Vuc1ZhbC50ZXh0Q29udGVudCA9IGAke3RoaXMuc2F2ZS5zZXR0aW5ncy50b3VjaFNlbnNpdGl2aXR5LnRvRml4ZWQoMil9eGA7XG4gICAgICB2b2lkIHBlcnNpc3RTYXZlKHRoaXMuc2F2ZSk7XG4gICAgfTtcblxuICAgIGNvbnN0IHRvdWNoQnRuID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi10b3VjaC1tb2RlJykhO1xuICAgIHRvdWNoQnRuLm9uY2xpY2sgPSAoKSA9PiB7XG4gICAgICB0aGlzLnVubG9ja0FuZENsaWNrKCk7XG4gICAgICBjb25zdCBvcmRlcjogQXJyYXk8J2F1dG8nIHwgJ29uJyB8ICdvZmYnPiA9IFsnYXV0bycsICdvbicsICdvZmYnXTtcbiAgICAgIGNvbnN0IG5leHQgPSBvcmRlclsob3JkZXIuaW5kZXhPZih0aGlzLnNhdmUuc2V0dGluZ3Muc2hvd1RvdWNoQ29udHJvbHMpICsgMSkgJSBvcmRlci5sZW5ndGhdO1xuICAgICAgdGhpcy5zYXZlLnNldHRpbmdzLnNob3dUb3VjaENvbnRyb2xzID0gbmV4dDtcbiAgICAgIHRvdWNoQnRuLnRleHRDb250ZW50ID0gbmV4dC50b1VwcGVyQ2FzZSgpO1xuICAgICAgdGhpcy5zeW5jVG91Y2hWaXNpYmlsaXR5KCk7XG4gICAgICB2b2lkIHBlcnNpc3RTYXZlKHRoaXMuc2F2ZSk7XG4gICAgfTtcblxuICAgIGNvbnN0IG11dGVCdG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXNldC1tdXRlJykhO1xuICAgIG11dGVCdG4ub25jbGljayA9ICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQudW5sb2NrKCk7XG4gICAgICBjb25zdCBtID0gdGhpcy5zb3VuZC50b2dnbGVNdXRlKCk7XG4gICAgICB0aGlzLnNhdmUuc2V0dGluZ3MubXV0ZWQgPSBtO1xuICAgICAgbXV0ZUJ0bi50ZXh0Q29udGVudCA9IG0gPyAnTVVURUQnIDogJ0VOQUJMRUQnO1xuICAgICAgdGhpcy51cGRhdGVNdXRlQnV0dG9ucygpO1xuICAgICAgdm9pZCBwZXJzaXN0U2F2ZSh0aGlzLnNhdmUpO1xuICAgIH07XG4gIH1cblxuICBwcml2YXRlIGZvcm1hdFRpbWUoc2VjOiBudW1iZXIpOiBzdHJpbmcge1xuICAgIGNvbnN0IG0gPSBNYXRoLmZsb29yKHNlYyAvIDYwKTtcbiAgICBjb25zdCBzID0gTWF0aC5mbG9vcihzZWMgJSA2MCk7XG4gICAgY29uc3QgdGVudGhzID0gTWF0aC5mbG9vcigoc2VjICogMTApICUgMTApO1xuICAgIHJldHVybiBgJHtTdHJpbmcobSkucGFkU3RhcnQoMiwgJzAnKX06JHtTdHJpbmcocykucGFkU3RhcnQoMiwgJzAnKX0uJHt0ZW50aHN9YDtcbiAgfVxufVxuIiwgImltcG9ydCB7IFNvdW5kRW5naW5lIH0gZnJvbSAnLi9hdWRpbyc7XG5pbXBvcnQgeyBHYW1lRW5naW5lIH0gZnJvbSAnLi9nYW1lRW5naW5lJztcbmltcG9ydCB7XG4gIGJpbmRBdXRvU2F2ZSxcbiAgZ3JhbnRBY2hpZXZlbWVudCxcbiAgaHlkcmF0ZVNhdmUsXG4gIHBlcnNpc3RTYXZlLFxuICByZWNvcmRMZWFkZXJib2FyZCxcbiAgdG9kYXlEYXRlS2V5LFxufSBmcm9tICcuL3N0b3JhZ2UnO1xuaW1wb3J0IHsgVUlDb250cm9sbGVyIH0gZnJvbSAnLi91aSc7XG5cbmFzeW5jIGZ1bmN0aW9uIGJvb3RzdHJhcCgpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3QgZ2F0ZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdsb2FkaW5nLWdhdGUnKSE7XG4gIGNvbnN0IGZpbGwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbG9hZGVyLWZpbGwnKSE7XG4gIGNvbnN0IHRleHQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbG9hZGVyLXRleHQnKSE7XG5cbiAgY29uc3Qgc2V0UHJvZ3Jlc3MgPSAocGN0OiBudW1iZXIsIGxhYmVsOiBzdHJpbmcpID0+IHtcbiAgICBmaWxsLnN0eWxlLndpZHRoID0gYCR7cGN0fSVgO1xuICAgIHRleHQudGV4dENvbnRlbnQgPSBsYWJlbDtcbiAgfTtcblxuICBzZXRQcm9ncmVzcygxMCwgJ0xvYWRpbmcgc2F2ZSBkYXRhLi4uJyk7XG4gIGNvbnN0IHNhdmUgPSBhd2FpdCBoeWRyYXRlU2F2ZSgpO1xuXG4gIGNvbnN0IHNvdW5kID0gbmV3IFNvdW5kRW5naW5lKHNhdmUuc2V0dGluZ3MubXV0ZWQpO1xuICB2b2lkIHNvdW5kLnByZWxvYWQoKTtcblxuICBjb25zdCBjYW52YXMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ2FtZS1jYW52YXMnKSBhcyBIVE1MQ2FudmFzRWxlbWVudDtcbiAgbGV0IHVpITogVUlDb250cm9sbGVyO1xuXG4gIGNvbnN0IGVuZ2luZSA9IG5ldyBHYW1lRW5naW5lKGNhbnZhcywgc291bmQsIHNhdmUsIHtcbiAgICBvbkh1ZFVwZGF0ZTogKCkgPT4gdWk/LnVwZGF0ZUh1ZCgpLFxuICAgIG9uQWxlcnQ6IChtc2csIGNvbG9yKSA9PiB1aT8uc2hvd0FsZXJ0KG1zZywgY29sb3IpLFxuICAgIG9uSW50ZXJhY3RQcm9tcHQ6ICh0eHQpID0+IHVpPy5zZXRJbnRlcmFjdFByb21wdCh0eHQpLFxuICAgIG9uU2NyZWVuRmxhc2g6IChyZ2JhLCBtcykgPT4gdWk/LmZsYXNoU2NyZWVuKHJnYmEsIG1zKSxcbiAgICBvbkNvaW5Db2xsZWN0ZWQ6IChhbW91bnQpID0+IHtcbiAgICAgIHNhdmUuY29pbnMgKz0gYW1vdW50O1xuICAgICAgaWYgKHNhdmUuY29pbnMgPj0gMTUwKSB7XG4gICAgICAgIGNvbnN0IGEgPSBncmFudEFjaGlldmVtZW50KHNhdmUsICdjb2xsZWN0b3InKTtcbiAgICAgICAgaWYgKGEpIHVpPy5zaG93QWxlcnQoYSwgJyNmYmJmMjQnKTtcbiAgICAgIH1cbiAgICAgIHZvaWQgcGVyc2lzdFNhdmUoc2F2ZSk7XG4gICAgfSxcbiAgICBvbkRlYXRoOiAoKSA9PiB7XG4gICAgICBzYXZlLnRvdGFsRGVhdGhzICs9IDE7XG4gICAgICBjb25zdCBhID0gZ3JhbnRBY2hpZXZlbWVudChzYXZlLCAnZmlyc3RfZGVhdGgnKTtcbiAgICAgIGlmIChhKSB1aT8uc2hvd0FsZXJ0KGEsICcjZmJiZjI0Jyk7XG4gICAgICB2b2lkIHBlcnNpc3RTYXZlKHNhdmUpO1xuICAgIH0sXG4gICAgb25HYW1lT3ZlcjogKHN0YXRzKSA9PiB7XG4gICAgICB1aT8uc2hvd0dhbWVPdmVyTW9kYWwoc3RhdHMpO1xuICAgIH0sXG4gICAgb25MZXZlbENvbXBsZXRlOiAoc3RhdHMpID0+IHtcbiAgICAgIHNhdmUuY29pbnMgKz0gMjA7XG4gICAgICBpZiAoc3RhdHMubW9kZSA9PT0gJ2NhbXBhaWduJykge1xuICAgICAgICBpZiAoc3RhdHMubGV2ZWwgPj0gc2F2ZS51bmxvY2tlZExldmVsICYmIHN0YXRzLmxldmVsIDwgMTAwKSB7XG4gICAgICAgICAgc2F2ZS51bmxvY2tlZExldmVsID0gc3RhdHMubGV2ZWwgKyAxO1xuICAgICAgICB9XG4gICAgICAgIHNhdmUuY3VycmVudExldmVsID0gTWF0aC5taW4oMTAwLCBzdGF0cy5sZXZlbCArIDEpO1xuICAgICAgICBjb25zdCBrZXkgPSBTdHJpbmcoc3RhdHMubGV2ZWwpO1xuICAgICAgICBpZiAoIXNhdmUuYmVzdFRpbWVzW2tleV0gfHwgc3RhdHMudGltZVNlYyA8IHNhdmUuYmVzdFRpbWVzW2tleV0pIHtcbiAgICAgICAgICBzYXZlLmJlc3RUaW1lc1trZXldID0gc3RhdHMudGltZVNlYztcbiAgICAgICAgfVxuICAgICAgICBpZiAoc3RhdHMubGV2ZWwgPT09IDEpIGdyYW50QWNoaWV2ZW1lbnQoc2F2ZSwgJ2ZpcnN0X2NsZWFyJyk7XG4gICAgICAgIGlmIChzdGF0cy5sZXZlbCA+PSA1MCkgZ3JhbnRBY2hpZXZlbWVudChzYXZlLCAnd29ybGRfNScpO1xuICAgICAgfSBlbHNlIGlmIChzdGF0cy5tb2RlID09PSAnZGFpbHknKSB7XG4gICAgICAgIHNhdmUuZGFpbHlDb21wbGV0ZWREYXRlID0gdG9kYXlEYXRlS2V5KCk7XG4gICAgICAgIGdyYW50QWNoaWV2ZW1lbnQoc2F2ZSwgJ2RhaWx5X2hlcm8nKTtcbiAgICAgIH1cblxuICAgICAgaWYgKHN0YXRzLmxpdmVzTGVmdCA9PT0gMykgZ3JhbnRBY2hpZXZlbWVudChzYXZlLCAnZmxhd2xlc3MnKTtcbiAgICAgIGlmIChzdGF0cy5pc0Jvc3MpIHtcbiAgICAgICAgc2F2ZS5ib3NzZXNEZWZlYXRlZCArPSAxO1xuICAgICAgICBncmFudEFjaGlldmVtZW50KHNhdmUsICdib3NzX3NsYXllcicpO1xuICAgICAgfVxuXG4gICAgICByZWNvcmRMZWFkZXJib2FyZChzYXZlLCBzdGF0cy5sZXZlbCwgc3RhdHMudGltZVNlYywgc3RhdHMubW9kZSk7XG4gICAgICB2b2lkIHBlcnNpc3RTYXZlKHNhdmUpO1xuICAgICAgdWk/LnNob3dWaWN0b3J5TW9kYWwoc3RhdHMpO1xuICAgIH0sXG4gIH0pO1xuXG4gIGF3YWl0IGVuZ2luZS5pbml0KHNldFByb2dyZXNzKTtcbiAgdWkgPSBuZXcgVUlDb250cm9sbGVyKGVuZ2luZSwgc291bmQsIHNhdmUpO1xuXG4gIGJpbmRBdXRvU2F2ZSgoKSA9PiBzYXZlKTtcblxuICAvLyBVbmxvY2sgbG9hZGluZyBnYXRlIGFuZCByZXZlYWwgbGl2ZSBhbmltYXRlZCB0aXRsZSBzY3JlZW5cbiAgZ2F0ZS5zZXRBdHRyaWJ1dGUoJ2RhdGEtZ2F0ZScsICdyZWFkeScpO1xuICBnYXRlLmNsYXNzTGlzdC5hZGQoJ2hpZGRlbicpO1xuICB1aS5zaG93VGl0bGUoKTtcbn1cblxuYm9vdHN0cmFwKCkuY2F0Y2goKGVycikgPT4ge1xuICBjb25zb2xlLmVycm9yKCdGYXRhbCBib290IGVycm9yOicsIGVycik7XG59KTtcbiJdLAogICJtYXBwaW5ncyI6ICI7QUE0REEsSUFBTSwwQkFBMEI7QUFHaEMsSUFBTSxtQkFBbUIsb0JBQUksUUFBMkI7QUFFeEQsU0FBUyxnQkFBOEM7QUFDckQsU0FBUSxXQUErQztBQUN6RDtBQUVBLFNBQVMsZ0JBQ1AsU0FDQSxJQUNZO0FBQ1osTUFBSSxpQkFBaUIsSUFBSSxPQUFPLEdBQUc7QUFDakMsV0FBTyxRQUFRLE9BQU8sSUFBSSxNQUFNLHdCQUF3QixDQUFDO0FBQUEsRUFDM0Q7QUFDQSxTQUFPLElBQUksUUFBVyxDQUFDLFNBQVMsV0FBVztBQUN6QyxRQUFJLFVBQVU7QUFDZCxVQUFNLFFBQVEsV0FBVyxNQUFNO0FBQzdCLFVBQUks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SUFDYixTQUFTO0FBQUEsSUFDVCxZQUFZO0FBQUEsSUFDWixVQUFVO0FBQUEsSUFDVixjQUFjO0FBQUEsRUFDaEI7QUFBQSxFQUNBO0FBQUEsSUFDRSxJQUFJO0FBQUEsSUFDSixNQUFNO0FBQUEsSUFDTixVQUFVO0FBQUEsSUFDVixVQUFVO0FBQUEsSUFDVixXQUFXO0FBQUEsSUFDWCxZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixhQUFhO0FBQUEsSUFDYixhQUFhO0FBQUEsSUFDYixTQUFTO0FBQUEsSUFDVCxZQUFZO0FBQUEsSUFDWixVQUFVO0FBQUEsSUFDVixjQUFjO0FBQUEsRUFDaEI7QUFBQSxFQUNBO0FBQUEsSUFDRSxJQUFJO0FBQUEsSUFDSixNQUFNO0FBQUEsSUFDTixVQUFVO0FBQUEsSUFDVixVQUFVO0FBQUEsSUFDVixXQUFXO0FBQUEsSUFDWCxZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixhQUFhO0FBQUEsSUFDYixhQUFhO0FBQUEsSUFDYixTQUFTO0FBQUEsSUFDVCxZQUFZO0FBQUEsSUFDWixVQUFVO0FBQUEsSUFDVixjQUFjO0FBQUEsRUFDaEI7QUFBQSxFQUNBO0FBQUEsSUFDRSxJQUFJO0FBQUEsSUFDSixNQUFNO0FBQUEsSUFDTixVQUFVO0FBQUEsSUFDVixVQUFVO0FBQUEsSUFDVixXQUFXO0FBQUEsSUFDWCxZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixhQUFhO0FBQUEsSUFDYixhQUFhO0FBQUEsSUFDYixTQUFTO0FBQUEsSUFDVCxZQUFZO0FBQUEsSUFDWixVQUFVO0FBQUEsSUFDVixjQUFjO0FBQUEsRUFDaEI7QUFBQSxFQUNBO0FBQUEsSUFDRSxJQUFJO0FBQUEsSUFDSixNQUFNO0FBQUEsSUFDTixVQUFVO0FBQUEsSUFDVixVQUFVO0FBQUEsSUFDVixXQUFXO0FBQUEsSUFDWCxZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixhQUFhO0FBQUEsSUFDYixhQUFhO0FBQUEsSUFDYixTQUFTO0FBQUEsSUFDVCxZQUFZO0FBQUEsSUFDWixVQUFVO0FBQUEsSUFDVixjQUFjO0FBQUEsRUFDaEI7QUFBQSxFQUNBO0FBQUEsSUFDRSxJQUFJO0FBQUEsSUFDSixNQUFNO0FBQUEsSUFDTixVQUFVO0FBQUEsSUFDVixVQUFVO0FBQUEsSUFDVixXQUFXO0FBQUEsSUFDWCxZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixhQUFhO0FBQUEsSUFDYixhQUFhO0FBQUEsSUFDYixTQUFTO0FBQUEsSUFDVCxZQUFZO0FBQUEsSUFDWixVQUFVO0FBQUEsSUFDVixjQUFjO0FBQUEsRUFDaEI7QUFBQSxFQUNBO0FBQUEsSUFDRSxJQUFJO0FBQUEsSUFDSixNQUFNO0FBQUEsSUFDTixVQUFVO0FBQUEsSUFDVixVQUFVO0FBQUEsSUFDVixXQUFXO0FBQUEsSUFDWCxZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixZQUFZO0FBQUEsSUFDWixXQUFXO0FBQUEsSUFDWCxVQUFVO0FBQUEsSUFDVixhQUFhO0FBQUEsSUFDYixhQUFhO0FBQUEsSUFDYixTQUFTO0FBQUEsSUFDVCxZQUFZO0FBQUEsSUFDWixVQUFVO0FBQUEsSUFDVixjQUFjO0FBQUEsRUFDaEI7QUFBQSxFQUNBO0FBQUEsSUFDRSxJQUFJO0FBQUEsSUFDSixNQUFNO0FBQUEsSUFDTixVQUFVO0FBQUEsSUFDVixVQUFVO0FBQUEsSUFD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
