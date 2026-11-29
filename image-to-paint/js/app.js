import {
  SUNSET_EXAMPLE_BRUSH,
  parseBrushScript,
  toBrushScript,
} from "./dsl.js?v=5";
import {
  BrushRenderer,
  MICRO_POLISH_LAYER,
  PAINT_LAYERS,
  POLISH_LAYER,
  PainterSession,
  QUALITY_PRESETS,
  computeMetricsAndHeatmap,
  createSampleDataUrl,
  fitDimensions,
  planGeminiRound,
} from "./painter.js?v=5";

const SETTINGS_KEY = "image_to_paint_settings_v3";

const DEFAULT_SETTINGS = {
  planner: "greedy",
  quality: "complete",
  targetSimilarity: 99.0,
  saliencyBoost: 1.6,
  medium: "oil",
  maxWidth: 640,
  speed: "fast",
  showCursor: true,
  theme: "light",
  model: "gemini-4-hydrogen",
  stylePrompt: "",
};

const MOON_ICON_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
const SUN_ICON_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`;

const TUTORIAL_STAGE_COPY = {
  1: "Fills the canvas with the scene's dominant tone and lays down broad, soft strokes to establish overall mood and lighting.",
  2: "Blocks in the major shapes, horizon lines, and large color regions across the picture.",
  3: "Follows natural contours so objects, shadows, and gentle transitions begin taking recognizable form.",
  4: "Narrows the brush to sharpen outlines, boundaries, and contrasts around the main subjects.",
  5: "Adds delicate textures, bright accents, and crisp features in areas with the richest detail.",
  6: "Sweeps across the canvas with ultra-fine touches until the finished painting closely mirrors your original image.",
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings) {
  try {
    const toStore = { ...settings };
    delete toStore.apiKey;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(toStore));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function formatCmdBanner(cmd) {
  if (cmd.op === "fill_bg") return `fill_bg("${cmd.color}")`;
  if (cmd.op === "set_color") return `color("${cmd.color}")`;
  if (cmd.op === "set_brush") {
    return `brush(size=${cmd.size ?? "-"}, opacity=${cmd.opacity ?? "-"}, style="${cmd.style ?? "-"}")`;
  }
  if (cmd.op === "dab") return `dab(${cmd.x?.toFixed(3)}, ${cmd.y?.toFixed(3)})`;
  if ((cmd.op === "stroke" || cmd.op === "bezier") && cmd.points) {
    const pts = cmd.points.slice(0, 3).map((p) => `(${p.x.toFixed(2)}, ${p.y.toFixed(2)})`).join(", ");
    return `${cmd.op}(${pts}${cmd.points.length > 3 ? ", ..." : ""})`;
  }
  return cmd.op;
}

(() => {
  const state = {
    settings: loadSettings(),
    apiKeyMemory: "",
    targetImage: null,
    targetDataUrl: null,
    running: false,
    gallery: [],
    heroStarted: false,
    tutorialSnapshots: null,
    viewMode: "side",
  };

  // Navigation & Topbar
  const pages = {
    home: document.getElementById("page-home"),
    tutorial: document.getElementById("page-tutorial"),
    new: document.getElementById("page-new"),
    settings: document.getElementById("page-settings"),
  };
  const navLinks = {
    home: document.getElementById("nav-home"),
    tutorial: document.getElementById("nav-tutorial"),
    new: document.getElementById("nav-new"),
    settings: document.getElementById("nav-settings"),
  };
  const themeToggleBtn = document.getElementById("theme-toggle-btn");

  // Home
  const heroCanvas = document.getElementById("hero-demo-canvas");
  const heroReplayBtn = document.getElementById("hero-replay-btn");
  const homeGallery = document.getElementById("home-gallery");

  // Tutorial
  const tutorialScrubber = document.getElementById("tutorial-layer-scrubber");
  const tutorialLayersCanvas = document.getElementById("tutorial-layers-canvas");
  const tutorialLayerReadout = document.getElementById("tutorial-layer-readout");
  const tutorialOverlayTitle = document.getElementById("tutorial-overlay-title");
  const tutorialOverlayDesc = document.getElementById("tutorial-overlay-desc");
  const tutorialTryStilllifeBtn = document.getElementById("tutorial-try-stilllife-btn");

  // Picker
  const newPicker = document.getElementById("new-picker");
  const newStudio = document.getElementById("new-studio");
  const dropzone = document.getElementById("dropzone");
  const imageUpload = document.getElementById("image-upload");
  const thumbSunset = document.getElementById("thumb-sunset");
  const thumbBauhaus = document.getElementById("thumb-bauhaus");
  const thumbStilllife = document.getElementById("thumb-stilllife");
  const sampleSunsetBtn = document.getElementById("sample-sunset-btn");
  const sampleBauhausBtn = document.getElementById("sample-bauhaus-btn");
  const sampleStilllifeBtn = document.getElementById("sample-stilllife-btn");
  const openCodeReplayBtn = document.getElementById("open-code-replay-btn");

  // Studio Stage & Dock
  const viewModeBtns = document.querySelectorAll(".view-modes button[data-view]");
  const statusBadge = document.getElementById("status-badge");
  const metricLayer = document.getElementById("metric-layer");
  const metricSimilarity = document.getElementById("metric-similarity");
  const metricPsnr = document.getElementById("metric-psnr");
  const metricStrokes = document.getElementById("metric-strokes");
  const toggleInspectorBtn = document.getElementById("toggle-inspector-btn");
  const studioError = document.getElementById("studio-error");

  const stageGrid = document.getElementById("stage-grid");
  const targetPanel = document.getElementById("target-panel");
  const canvasPanel = document.getElementById("canvas-panel");
  const canvasSideHead = document.getElementById("canvas-side-head");
  const stageTarget = document.getElementById("stage-target");
  const targetDims = document.getElementById("target-dims");
  const canvasDims = document.getElementById("canvas-dims");
  const liveCanvas = document.getElementById("live-canvas");
  const diffCanvas = document.getElementById("diff-canvas");
  const targetCanvas = document.createElement("canvas");
  const targetCtx = targetCanvas.getContext("2d", { willReadFrequently: true });

  const revealCard = document.getElementById("reveal-card");
  const revealTargetImg = document.getElementById("reveal-target-img");
  const revealOverlay = document.getElementById("reveal-overlay");
  const revealPaintedImg = document.getElementById("reveal-painted-img");
  const revealRange = document.getElementById("reveal-range");
  const revealPct = document.getElementById("reveal-pct");

  const roundProgress = document.getElementById("round-progress");
  const hudSwatch = document.getElementById("hud-swatch");
  const hudColor = document.getElementById("hud-color");
  const hudSize = document.getElementById("hud-size");
  const startBtn = document.getElementById("start-btn");
  const pauseBtn = document.getElementById("pause-btn");
  const stopBtn = document.getElementById("stop-btn");
  const clearBtn = document.getElementById("clear-btn");
  const studioQuality = document.getElementById("studio-quality");
  const studioSpeed = document.getElementById("studio-speed");
  const changeImageBtn = document.getElementById("change-image-btn");
  const downloadPngBtn = document.getElementById("download-png-btn");
  const downloadBrushBtn = document.getElementById("download-brush-btn");

  // Studio Right Inspector
  const studioInspector = document.getElementById("studio-inspector");
  const inspectorTabBtns = document.querySelectorAll(".inspector-tabs button[data-tab]");
  const inspectorPanes = {
    layers: document.getElementById("tab-layers"),
    code: document.getElementById("tab-code"),
    heatmap: document.getElementById("tab-heatmap"),
  };
  const studioPlanner = document.getElementById("studio-planner");
  const studioMedium = document.getElementById("studio-medium");
  const layerList = document.getElementById("layer-list");
  const activeCmdBanner = document.getElementById("active-cmd-banner");
  const codeEditor = document.getElementById("code-editor");
  const loadExampleBtn = document.getElementById("load-example-btn");
  const replayCodeBtn = document.getElementById("replay-code-btn");
  const copyCodeBtn = document.getElementById("copy-code-btn");
  const worstRegionsLabel = document.getElementById("worst-regions-label");

  // Settings
  const resetSettingsBtn = document.getElementById("reset-settings-btn");
  const mediumTiles = document.querySelectorAll(".medium-tile[data-medium]");
  const setPlanner = document.getElementById("set-planner");
  const setQuality = document.getElementById("set-quality");
  const setTargetSim = document.getElementById("set-target-sim");
  const setTargetSimVal = document.getElementById("set-target-sim-val");
  const setSaliency = document.getElementById("set-saliency");
  const setSaliencyVal = document.getElementById("set-saliency-val");
  const setResolution = document.getElementById("set-resolution");
  const setSpeed = document.getElementById("set-speed");
  const setTheme = document.getElementById("set-theme");
  const setShowCursor = document.getElementById("set-show-cursor");
  const setModel = document.getElementById("set-model");
  const setApiKey = document.getElementById("set-api-key");
  const setStyle = document.getElementById("set-style");

  // Renderers
  const heroRenderer = new BrushRenderer(heroCanvas, {
    showCursor: false,
    getSpeed: () => "fast",
  });
  const studioRenderer = new BrushRenderer(liveCanvas, {
    cursorEl: document.getElementById("brush-cursor"),
    cursorRingEl: document.getElementById("brush-cursor-ring"),
    showCursor: state.settings.showCursor,
    getSpeed: () => state.settings.speed,
    onCommand: (cmd, idx, total) => {
      activeCmdBanner.textContent = `Active (${idx + 1}/${total}): ${formatCmdBanner(cmd)}`;
      roundProgress.style.width = `${Math.round(((idx + 1) / Math.max(1, total)) * 100)}%`;
    },
    onStroke: (count) => {
      metricStrokes.textContent = String(count);
    },
    onHud: (brush) => {
      hudSwatch.style.background = brush.color;
      hudColor.textContent = brush.color;
      hudSize.textContent = `${Math.round(brush.size)}px`;
    },
  });

  function getLayersForQuality(qualityKey) {
    const preset = QUALITY_PRESETS[qualityKey] || QUALITY_PRESETS.complete;
    const layers = [...PAINT_LAYERS];
    if (preset.polishStrokes > 0) layers.push(POLISH_LAYER);
    if (preset.microStrokes > 0) layers.push(MICRO_POLISH_LAYER);
    return layers;
  }

  // --- Theme & Settings Sync ---
  function applySettingsToUi() {
    const s = state.settings;
    document.documentElement.dataset.theme = s.theme;
    themeToggleBtn.innerHTML = s.theme === "light" ? MOON_ICON_SVG : SUN_ICON_SVG;
    themeToggleBtn.title = s.theme === "light" ? "Switch to Dark Gallery" : "Switch to Warm Atelier";
    studioRenderer.showCursor = s.showCursor;

    studioQuality.value = s.quality;
    studioSpeed.value = s.speed;
    studioPlanner.value = s.planner;
    studioMedium.value = s.medium;

    setPlanner.value = s.planner;
    setQuality.value = s.quality;
    setTargetSim.value = String(s.targetSimilarity);
    setTargetSimVal.textContent = `${Number(s.targetSimilarity).toFixed(1)}%`;
    setSaliency.value = String(s.saliencyBoost);
    setSaliencyVal.textContent = `${Number(s.saliencyBoost).toFixed(1)}x`;
    setResolution.value = String(s.maxWidth);
    setSpeed.value = s.speed;
    setTheme.value = s.theme;
    setShowCursor.checked = Boolean(s.showCursor);
    setModel.value = s.model;
    setStyle.value = s.stylePrompt || "";
    setApiKey.value = state.apiKeyMemory;

    mediumTiles.forEach((tile) => {
      tile.setAttribute("aria-pressed", tile.dataset.medium === s.medium ? "true" : "false");
    });
  }

  function updateSetting(key, value) {
    state.settings[key] = value;
    saveSettings(state.settings);
    applySettingsToUi();
  }

  // --- Tutorial 6-Stage Interactive Scrubber ---
  function ensureTutorialSnapshots() {
    if (state.tutorialSnapshots) return;
    const w = 480;
    const h = 360;
    const sampleUrl = createSampleDataUrl("stilllife");
    const img = new Image();
    img.onload = () => {
      const tCan = document.createElement("canvas");
      tCan.width = w;
      tCan.height = h;
      tCan.getContext("2d", { willReadFrequently: true }).drawImage(img, 0, 0, w, h);

      const workCan = document.createElement("canvas");
      workCan.width = w;
      workCan.height = h;
      const renderer = new BrushRenderer(workCan, { showCursor: false, getSpeed: () => "instant" });
      renderer.clear("#FFFFFF");

      const session = new PainterSession(tCan, workCan, 1.6);
      const stageLayers = [...PAINT_LAYERS, POLISH_LAYER];
      const budgets = [32, 55, 95, 160, 260, 420];
      const snaps = [];

      const runSync = async () => {
        for (let i = 0; i < stageLayers.length; i++) {
          const layer = stageLayers[i];
          if (i > 0) session.syncFromCanvas(workCan);
          const prog = session.planLayer(layer, budgets[i], "oil");
          await renderer.executeProgram(prog, layer.name);
          const snapImg = workCan.getContext("2d").getImageData(0, 0, w, h);
          snaps.push({
            layer,
            imageData: snapImg,
          });
        }
        state.tutorialSnapshots = snaps;
        renderTutorialScrubberFrame(parseInt(tutorialScrubber.value, 10));
      };
      runSync();
    };
    img.src = sampleUrl;
  }

  function renderTutorialScrubberFrame(stageNum) {
    if (!state.tutorialSnapshots) return;
    const idx = Math.max(0, Math.min(state.tutorialSnapshots.length - 1, stageNum - 1));
    const snap = state.tutorialSnapshots[idx];
    tutorialLayersCanvas.getContext("2d").putImageData(snap.imageData, 0, 0);
    tutorialLayerReadout.textContent = `Stage ${snap.layer.id} of 6 — ${snap.layer.name}`;
    tutorialOverlayTitle.textContent = `${snap.layer.id}. ${snap.layer.name}`;
    tutorialOverlayDesc.textContent = TUTORIAL_STAGE_COPY[snap.layer.id] || "";
  }

  // --- Hash Router ---
  function navigateTo(route) {
    const valid = ["home", "tutorial", "new", "settings"];
    const target = valid.includes(route) ? route : "home";
    Object.entries(pages).forEach(([k, el]) => el.classList.toggle("active", k === target));
    Object.entries(navLinks).forEach(([k, el]) => {
      if (k === target) el.setAttribute("aria-current", "page");
      else el.removeAttribute("aria-current");
    });

    if (target === "home" && !state.heroStarted) {
      state.heroStarted = true;
      playHeroDemo();
    }
    if (target === "tutorial") {
      ensureTutorialSnapshots();
    }
  }

  function handleHashChange() {
    const raw = window.location.hash.replace(/^#/, "").toLowerCase();
    navigateTo(raw || "home");
  }

  async function playHeroDemo() {
    heroRenderer.abort();
    heroRenderer.resetControls();
    heroRenderer.clear("#FFFFFF");
    try {
      const program = parseBrushScript(SUNSET_EXAMPLE_BRUSH);
      await heroRenderer.executeProgram(program, "Hero Demo");
    } catch {
      // Ignore abort
    }
  }

  // --- Studio Layer Stack & View Modes ---
  function buildLayerList(qualityKey) {
    const layers = getLayersForQuality(qualityKey);
    layerList.innerHTML = layers
      .map(
        (l) => `
      <div class="layer-item" data-layer-id="${l.id}">
        <div class="layer-top">
          <span>${l.id}. ${l.name}</span>
          <span class="layer-state">Pending</span>
        </div>
        <div class="layer-sub">
          <span>Brush ${l.sizeMin}–${l.sizeMax}px</span>
          <span class="layer-stats">--</span>
        </div>
      </div>`,
      )
      .join("");
  }

  function updateLayerRow(layerId, statusLabel, statsText, stateClass) {
    const row = layerList.querySelector(`[data-layer-id="${layerId}"]`);
    if (!row) return;
    row.className = "layer-item" + (stateClass ? ` ${stateClass}` : "");
    row.querySelector(".layer-state").textContent = statusLabel;
    if (statsText != null) row.querySelector(".layer-stats").textContent = statsText;
  }

  function setStatus(label, kind = "") {
    statusBadge.textContent = label;
    statusBadge.className = "badge" + (kind ? ` ${kind}` : "");
  }

  function showStudioError(msg) {
    studioError.textContent = msg;
    studioError.style.display = "block";
  }

  function clearStudioError() {
    studioError.textContent = "";
    studioError.style.display = "none";
  }

  function setRunningUi(isRunning) {
    state.running = isRunning;
    startBtn.disabled = isRunning || !state.targetImage;
    replayCodeBtn.disabled = isRunning;
    pauseBtn.disabled = !isRunning;
    stopBtn.disabled = !isRunning;
    changeImageBtn.disabled = isRunning;
  }

  function syncRevealImages() {
    if (state.targetDataUrl) revealTargetImg.src = state.targetDataUrl;
    revealPaintedImg.src = liveCanvas.toDataURL("image/png");
    const rect = revealTargetImg.getBoundingClientRect();
    if (rect.width > 0) revealPaintedImg.style.width = `${rect.width}px`;
    const pct = `${revealRange.value}%`;
    revealOverlay.style.width = pct;
    revealPct.textContent = pct;
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    viewModeBtns.forEach((b) => b.classList.toggle("active", b.dataset.view === mode));
    if (mode === "split") {
      stageGrid.style.display = "none";
      revealCard.style.display = "flex";
      syncRevealImages();
    } else if (mode === "side") {
      revealCard.style.display = "none";
      stageGrid.style.display = "grid";
      stageGrid.className = "stage-side-grid";
      targetPanel.style.display = "block";
      canvasPanel.className = "side-card";
      canvasSideHead.style.display = "flex";
    } else {
      revealCard.style.display = "none";
      stageGrid.style.display = "block";
      stageGrid.className = "canvas-mat";
      targetPanel.style.display = "none";
      canvasPanel.className = "";
      canvasSideHead.style.display = "none";
    }
  }

  function resizeStudioCanvases(w, h) {
    liveCanvas.width = w;
    liveCanvas.height = h;
    diffCanvas.width = w;
    diffCanvas.height = h;
    targetCanvas.width = w;
    targetCanvas.height = h;
    canvasDims.textContent = `${w} x ${h}`;
    studioRenderer.clear("#FFFFFF");
  }

  function openImageInStudio(dataUrl) {
    clearStudioError();
    const img = new Image();
    img.onload = () => {
      const maxW = Number(state.settings.maxWidth) || 640;
      const maxH = Math.round(maxW * 0.75);
      const [w, h] = fitDimensions(img.naturalWidth, img.naturalHeight, maxW, maxH);
      state.targetImage = img;
      resizeStudioCanvases(w, h);
      targetCtx.fillStyle = "#FFFFFF";
      targetCtx.fillRect(0, 0, w, h);
      targetCtx.drawImage(img, 0, 0, w, h);

      state.targetDataUrl = targetCanvas.toDataURL("image/png");
      stageTarget.src = state.targetDataUrl;
      targetDims.textContent = `${w} x ${h}`;
      newPicker.style.display = "none";
      newStudio.style.display = "flex";
      startBtn.disabled = false;
      const layers = getLayersForQuality(state.settings.quality);
      buildLayerList(state.settings.quality);
      setStatus("Ready");
      metricLayer.textContent = `0 / ${layers.length}`;
      metricSimilarity.textContent = "--";
      metricPsnr.textContent = "--";
      setViewMode(state.viewMode);
      syncRevealImages();
    };
    img.onerror = () => showStudioError("Could not decode the selected image.");
    img.src = dataUrl;
  }

  function loadFile(file) {
    if (!file || !file.type.startsWith("image/")) {
      showStudioError("Please select a valid PNG, JPG, or WebP image file.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      window.location.hash = "#new";
      openImageInStudio(String(reader.result));
    };
    reader.readAsDataURL(file);
  }

  // --- Home Session Gallery ---
  function renderGallery() {
    if (!state.gallery.length) return;
    homeGallery.innerHTML = state.gallery
      .map(
        (item, idx) => `
      <div class="gallery-card">
        <img src="${item.paintedDataUrl}" alt="Painted artwork ${idx + 1}" />
        <div class="gallery-meta">
          <span><strong>${item.similarity.toFixed(1)}%</strong> match</span>
          <span>${item.strokes} strokes</span>
        </div>
        <div style="display:flex;gap:6px;">
          <button class="compact" type="button" data-gallery-open="${idx}" style="flex:1;">Open Studio</button>
          <a class="btn compact" href="${item.paintedDataUrl}" download="painting_${idx + 1}.png">PNG</a>
        </div>
      </div>`,
      )
      .join("");

    homeGallery.querySelectorAll("[data-gallery-open]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const entry = state.gallery[Number(btn.dataset.galleryOpen)];
        if (!entry) return;
        window.location.hash = "#new";
        openImageInStudio(entry.targetDataUrl);
        codeEditor.value = entry.script;
      });
    });
  }

  // --- Paint-to-Completion Orchestrator ---
  async function startPaintingToCompletion() {
    if (!state.targetImage || state.running) return;
    clearStudioError();
    studioRenderer.resetControls();
    pauseBtn.textContent = "Pause";
    setRunningUi(true);
    setStatus("Painting...", "running");
    codeEditor.value = "";
    roundProgress.style.width = "0%";
    worstRegionsLabel.textContent = "";
    studioRenderer.clear("#FFFFFF");

    const preset = QUALITY_PRESETS[state.settings.quality] || QUALITY_PRESETS.complete;
    const targetSim = Number(state.settings.targetSimilarity) || preset.targetSimilarity;
    const layers = getLayersForQuality(state.settings.quality);
    buildLayerList(state.settings.quality);

    const isGemini = state.settings.planner === "gemini";

    try {
      let metrics = computeMetricsAndHeatmap(targetCanvas, liveCanvas, diffCanvas);

      if (isGemini) {
        const totalRounds = 5;
        const history = [];
        for (let r = 1; r <= totalRounds; r++) {
          if (studioRenderer.aborted) break;
          metricLayer.textContent = `${r} / ${totalRounds}`;
          updateLayerRow(r, "Planning...", "--", "active");
          setStatus(`Gemini Layer ${r}/${totalRounds}...`, "running");

          const program = await planGeminiRound({
            apiKey: state.apiKeyMemory,
            model: state.settings.model,
            stylePrompt: state.settings.stylePrompt,
            roundIdx: r,
            totalRounds,
            maxCommands: 55,
            metrics,
            historySummary: history.slice(-4).join("\n"),
            targetCanvas,
            liveCanvas,
            diffCanvas,
          });
          const script = toBrushScript(program, `Layer ${r}/${totalRounds}`);
          codeEditor.value += (codeEditor.value ? "\n" : "") + script;
          codeEditor.scrollTop = codeEditor.scrollHeight;

          updateLayerRow(r, "Painting...", `${program.commands.length} cmds`, "active");
          await studioRenderer.executeProgram(program, `Layer ${r}/${totalRounds}`);
          if (studioRenderer.aborted) break;

          metrics = computeMetricsAndHeatmap(targetCanvas, liveCanvas, diffCanvas);
          metricSimilarity.textContent = `${metrics.similarity_pct.toFixed(1)}%`;
          metricPsnr.textContent = `${metrics.psnr.toFixed(1)} dB`;
          worstRegionsLabel.textContent = `Highest error regions: ${metrics.worst_regions.join(", ")}`;
          updateLayerRow(r, "Done", `${metrics.similarity_pct.toFixed(1)}%`, "done");
          syncRevealImages();
          history.push(`Layer ${r}: ${metrics.similarity_pct.toFixed(2)}%`);
        }
      } else {
        const session = new PainterSession(targetCanvas, liveCanvas, state.settings.saliencyBoost);

        for (let idx = 0; idx < layers.length; idx++) {
          if (studioRenderer.aborted) break;
          const layerDef = layers[idx];

          if (layerDef.id >= 6 && metrics.similarity_pct >= targetSim) {
            updateLayerRow(layerDef.id, "Skipped", `${metrics.similarity_pct.toFixed(1)}% reached`, "done");
            continue;
          }

          let budget = 0;
          if (layerDef.id === 6) budget = preset.polishStrokes;
          else if (layerDef.id === 7) budget = preset.microStrokes;
          else budget = preset.layerStrokes[idx];

          metricLayer.textContent = `${layerDef.id} / ${layers.length}`;
          updateLayerRow(layerDef.id, "Planning...", `${budget} max`, "active");
          setStatus(`Layer ${layerDef.id}: ${layerDef.name}`, "running");

          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (idx > 0) session.syncFromCanvas(liveCanvas);

          if (layerDef.micro) {
            const passCount = 3;
            const passBudget = Math.ceil(budget / passCount);
            let totalMicro = 0;
            for (let p = 0; p < passCount; p++) {
              if (studioRenderer.aborted || metrics.similarity_pct >= targetSim) break;
              if (p > 0) session.syncFromCanvas(liveCanvas);
              const remaining = Math.min(passBudget, budget - totalMicro);
              if (remaining <= 0) break;
              const prog = session.planMicroLayer(layerDef, remaining, targetSim, state.settings.medium);
              if (!prog.strokeCount) break;
              const scriptPart = toBrushScript(prog, `Layer ${layerDef.id}.${p + 1}: ${layerDef.name}`);
              if (scriptPart) codeEditor.value += (codeEditor.value ? "\n" : "") + scriptPart;
              totalMicro += prog.strokeCount;
              updateLayerRow(layerDef.id, "Polishing...", `${totalMicro} strokes`, "active");
              await studioRenderer.executeProgram(prog, `Layer ${layerDef.id}: ${layerDef.name}`);
              if (studioRenderer.aborted) break;
              metrics = computeMetricsAndHeatmap(targetCanvas, liveCanvas, diffCanvas);
            }
            codeEditor.scrollTop = codeEditor.scrollHeight;
            metricSimilarity.textContent = `${metrics.similarity_pct.toFixed(1)}%`;
            metricPsnr.textContent = `${metrics.psnr.toFixed(1)} dB`;
            worstRegionsLabel.textContent = `Highest error regions: ${metrics.worst_regions.join(", ")}`;
            updateLayerRow(
              layerDef.id,
              "Done",
              `${totalMicro} strokes • ${metrics.similarity_pct.toFixed(1)}%`,
              "done",
            );
            syncRevealImages();
            continue;
          }

          const program = session.planLayer(layerDef, budget, state.settings.medium);

          const script = toBrushScript(program, `Layer ${layerDef.id}: ${layerDef.name}`);
          if (script) {
            codeEditor.value += (codeEditor.value ? "\n" : "") + script;
            codeEditor.scrollTop = codeEditor.scrollHeight;
          }

          updateLayerRow(layerDef.id, "Painting...", `${program.strokeCount} strokes`, "active");
          await studioRenderer.executeProgram(program, `Layer ${layerDef.id}: ${layerDef.name}`);
          if (studioRenderer.aborted) break;

          metrics = computeMetricsAndHeatmap(targetCanvas, liveCanvas, diffCanvas);
          metricSimilarity.textContent = `${metrics.similarity_pct.toFixed(1)}%`;
          metricPsnr.textContent = `${metrics.psnr.toFixed(1)} dB`;
          worstRegionsLabel.textContent = `Highest error regions: ${metrics.worst_regions.join(", ")}`;
          updateLayerRow(
            layerDef.id,
            "Done",
            `${program.strokeCount} strokes • ${metrics.similarity_pct.toFixed(1)}%`,
            "done",
          );
          syncRevealImages();
        }
      }

      if (studioRenderer.aborted) {
        setStatus("Stopped", "paused");
      } else {
        setStatus("Complete", "complete");
        roundProgress.style.width = "100%";
        state.gallery.unshift({
          targetDataUrl: state.targetDataUrl,
          paintedDataUrl: liveCanvas.toDataURL("image/png"),
          similarity: metrics.similarity_pct,
          strokes: studioRenderer.strokeCount,
          script: codeEditor.value,
        });
        if (state.gallery.length > 8) state.gallery.pop();
        renderGallery();
      }
    } catch (err) {
      showStudioError(err.message || String(err));
      setStatus("Error", "error");
    } finally {
      setRunningUi(false);
      studioRenderer.updateCursor(0, 0, false);
    }
  }

  async function replayCodeFromEditor() {
    const text = codeEditor.value.trim();
    if (!text || state.running) return;
    clearStudioError();
    studioRenderer.resetControls();
    pauseBtn.textContent = "Pause";
    setRunningUi(true);
    setStatus("Replaying Code...", "running");

    try {
      const program = parseBrushScript(text);
      studioRenderer.clear("#FFFFFF");
      await studioRenderer.executeProgram(program, "Replay");
      if (!studioRenderer.aborted && state.targetImage) {
        const metrics = computeMetricsAndHeatmap(targetCanvas, liveCanvas, diffCanvas);
        metricSimilarity.textContent = `${metrics.similarity_pct.toFixed(1)}%`;
        metricPsnr.textContent = `${metrics.psnr.toFixed(1)} dB`;
        syncRevealImages();
      }
      setStatus(studioRenderer.aborted ? "Stopped" : "Complete", studioRenderer.aborted ? "paused" : "complete");
    } catch (err) {
      showStudioError(err.message || String(err));
      setStatus("Error", "error");
    } finally {
      setRunningUi(false);
      studioRenderer.updateCursor(0, 0, false);
    }
  }

  // --- Wire Events ---
  window.addEventListener("hashchange", handleHashChange);

  themeToggleBtn.addEventListener("click", () => {
    updateSetting("theme", state.settings.theme === "light" ? "dark" : "light");
  });

  heroReplayBtn.addEventListener("click", playHeroDemo);

  // Tutorial
  tutorialScrubber.addEventListener("input", () => {
    renderTutorialScrubberFrame(parseInt(tutorialScrubber.value, 10));
  });
  tutorialTryStilllifeBtn.addEventListener("click", () => {
    window.location.hash = "#new";
    openImageInStudio(createSampleDataUrl("stilllife"));
  });

  // New Image Picker
  thumbSunset.src = createSampleDataUrl("sunset");
  thumbBauhaus.src = createSampleDataUrl("bauhaus");
  thumbStilllife.src = createSampleDataUrl("stilllife");

  dropzone.addEventListener("click", () => imageUpload.click());
  imageUpload.addEventListener("change", (e) => {
    if (e.target.files && e.target.files[0]) loadFile(e.target.files[0]);
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    if (e.dataTransfer.files && e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
  });
  window.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        loadFile(item.getAsFile());
        break;
      }
    }
  });

  sampleSunsetBtn.addEventListener("click", () => openImageInStudio(createSampleDataUrl("sunset")));
  sampleBauhausBtn.addEventListener("click", () => openImageInStudio(createSampleDataUrl("bauhaus")));
  sampleStilllifeBtn.addEventListener("click", () => openImageInStudio(createSampleDataUrl("stilllife")));
  openCodeReplayBtn.addEventListener("click", () => {
    newPicker.style.display = "none";
    newStudio.style.display = "flex";
    resizeStudioCanvases(640, 480);
    buildLayerList(state.settings.quality);
    setViewMode("canvas");
    codeEditor.value = SUNSET_EXAMPLE_BRUSH;
    startBtn.disabled = !state.targetImage;
    inspectorTabBtns.forEach((b) => b.classList.toggle("active", b.dataset.tab === "code"));
    Object.entries(inspectorPanes).forEach(([k, p]) => p.classList.toggle("active", k === "code"));
  });

  // Studio Bar & Inspector
  startBtn.addEventListener("click", startPaintingToCompletion);
  pauseBtn.addEventListener("click", () => {
    if (!state.running) return;
    if (studioRenderer.paused) {
      studioRenderer.resume();
      pauseBtn.textContent = "Pause";
      setStatus("Painting...", "running");
    } else {
      studioRenderer.pause();
      pauseBtn.textContent = "Resume";
      setStatus("Paused", "paused");
    }
  });
  stopBtn.addEventListener("click", () => {
    if (!state.running) return;
    studioRenderer.abort();
  });
  clearBtn.addEventListener("click", () => {
    if (state.running) return;
    studioRenderer.clear("#FFFFFF");
    metricSimilarity.textContent = "--";
    metricPsnr.textContent = "--";
    roundProgress.style.width = "0%";
    setStatus("Ready");
  });
  changeImageBtn.addEventListener("click", () => {
    if (state.running) return;
    newStudio.style.display = "none";
    newPicker.style.display = "block";
  });

  studioQuality.addEventListener("change", () => {
    updateSetting("quality", studioQuality.value);
    buildLayerList(studioQuality.value);
  });
  studioSpeed.addEventListener("change", () => updateSetting("speed", studioSpeed.value));
  studioPlanner.addEventListener("change", () => updateSetting("planner", studioPlanner.value));
  studioMedium.addEventListener("change", () => updateSetting("medium", studioMedium.value));

  viewModeBtns.forEach((btn) => {
    btn.addEventListener("click", () => setViewMode(btn.dataset.view));
  });

  toggleInspectorBtn.addEventListener("click", () => {
    studioInspector.classList.toggle("collapsed");
  });

  inspectorTabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetTab = btn.dataset.tab;
      inspectorTabBtns.forEach((b) => b.classList.toggle("active", b.dataset.tab === targetTab));
      Object.entries(inspectorPanes).forEach(([k, pane]) => pane.classList.toggle("active", k === targetTab));
    });
  });

  revealRange.addEventListener("input", () => {
    const pct = `${revealRange.value}%`;
    revealOverlay.style.width = pct;
    revealPct.textContent = pct;
  });

  downloadPngBtn.addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = liveCanvas.toDataURL("image/png");
    a.download = "image_to_paint.png";
    a.click();
  });
  downloadBrushBtn.addEventListener("click", () => {
    const blob = new Blob([codeEditor.value], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "painting.brush";
    a.click();
    URL.revokeObjectURL(url);
  });

  loadExampleBtn.addEventListener("click", () => {
    clearStudioError();
    codeEditor.value = SUNSET_EXAMPLE_BRUSH;
  });
  replayCodeBtn.addEventListener("click", replayCodeFromEditor);
  copyCodeBtn.addEventListener("click", async () => {
    if (!codeEditor.value) return;
    await navigator.clipboard.writeText(codeEditor.value);
    copyCodeBtn.textContent = "Copied";
    setTimeout(() => { copyCodeBtn.textContent = "Copy"; }, 1200);
  });

  // Settings Events
  mediumTiles.forEach((tile) => {
    tile.addEventListener("click", () => updateSetting("medium", tile.dataset.medium));
  });
  setPlanner.addEventListener("change", () => updateSetting("planner", setPlanner.value));
  setQuality.addEventListener("change", () => updateSetting("quality", setQuality.value));
  setTargetSim.addEventListener("input", () => updateSetting("targetSimilarity", parseFloat(setTargetSim.value)));
  setSaliency.addEventListener("input", () => updateSetting("saliencyBoost", parseFloat(setSaliency.value)));
  setResolution.addEventListener("change", () => updateSetting("maxWidth", parseInt(setResolution.value, 10)));
  setSpeed.addEventListener("change", () => updateSetting("speed", setSpeed.value));
  setTheme.addEventListener("change", () => updateSetting("theme", setTheme.value));
  setShowCursor.addEventListener("change", () => updateSetting("showCursor", setShowCursor.checked));
  setModel.addEventListener("change", () => updateSetting("model", setModel.value));
  setStyle.addEventListener("input", () => updateSetting("stylePrompt", setStyle.value));
  setApiKey.addEventListener("input", () => {
    state.apiKeyMemory = setApiKey.value.trim();
  });
  resetSettingsBtn.addEventListener("click", () => {
    state.settings = { ...DEFAULT_SETTINGS };
    state.apiKeyMemory = "";
    saveSettings(state.settings);
    applySettingsToUi();
  });

  // Init
  applySettingsToUi();
  setViewMode("side");
  handleHashChange();
})();
