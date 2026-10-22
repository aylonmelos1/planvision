(() => {
  "use strict";

  const state = {
    analysisId: null,
    analysis: null,
    principal: null,
    sheetRename: null,
    sheets: [],
    findings: [],
    candidates: [],
    reviewGroups: [],
    groupReviewAvailable: false,
    groupReviewMode: false,
    selectedGroupId: null,
    selectedGroupMemberId: null,
    groupCreatedItemId: null,
    groupCreatedItemName: null,
    groupCatalogRegistration: false,
    excludedGroupMembers: [],
    excludedGroupGroupId: null,
    lastGroupDuplicates: null,
    catalog: [],
    traceEvents: [],
    traceMeta: { totalEvents: 0, lastEventAt: null, lastEvent: null, lastLevel: null, traceAvailable: false },
    traceAutoOpenedForAnalysisId: null,
    currentSheetId: null,
    selectedFindingId: null,
    selectedCandidateId: null,
    showAll: false,
    moveFindingId: null,
    addItemId: null,
    addNewSymbolDraft: null,
    previewUrl: null,
    pollTimer: null,
    backgroundTimer: null,
    backgroundAnalyses: [],
    backgroundTotal: 0,
    backgroundOffset: 0,
    backgroundCursor: null,
    backgroundHasMore: false,
    backgroundPageSize: 20,
    backgroundSource: "server",
    backgroundError: "",
    backgroundLoading: false,
    backgroundArtifactAvailability: {},
    backgroundArtifactProbeVersion: 0,
    currentArtifactProbeVersion: 0,
    backgroundSearch: "",
    backgroundStatusFilter: "",
    backgroundEditingId: null,
    backgroundDeletingId: null,
    toastTimer: null,
    zoom: 1,
    pan: null,
    drag: null,
    didPan: false,
    addOccurrenceDraft: null,
    resizeFindingId: null,
    resizeCandidateId: null,
    resizeDraft: null,
    resizeSession: null,
    history: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null, busy: false },
    sidebar: { document: false, review: false },
    sheetWidth: 218,
    reviewWidth: 330,
    symbolCreate: null,
    fullscreenFallback: false,
    fullscreenPreviousDocumentCollapsed: null,
    fullscreenPreviousReviewCollapsed: null,
    fullscreenToastParent: null,
    fullscreenToastNextSibling: null,
    discardReasonResolver: null,
    dossierReflectionAnalysisId: null,
    dossierReflection: null,
    retryingAnalysis: false,
    percentFrame: null,
    progressClock: null,
    progressClockTimer: null
  };

  const $ = (selector) => document.querySelector(selector);
  const byId = (id) => document.getElementById(id);
  const startScreen = byId("start-screen");
  const workScreen = byId("work-screen");
  const workspace = byId("workspace");
  let updateWorkspaceResizers = () => {};
  const uploadForm = byId("upload-form");
  const dropzone = byId("dropzone");
  const fileInput = byId("pdf-file");
  const analysisStorageKey = "planvision-analysis-id";
  const analysisHistoryKey = "planvision-analysis-history";
  const layoutStorageKey = "planvision-workspace-layout";
  const processingStatuses = ["queued", "inspecting", "detecting", "validating"];
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const motionEaseOut = "cubic-bezier(0.23, 1, 0.32, 1)";
  const textSwapAnimations = new WeakMap();

  // Troca o texto com um fade curto, somente quando o conteúdo muda de fato.
  function swapText(element, text, { animate = true } = {}) {
    if (!element) return;
    const value = String(text ?? "");
    if (element.textContent === value) return;
    element.textContent = value;
    if (!animate || typeof element.animate !== "function" || !element.getClientRects().length) return;
    textSwapAnimations.get(element)?.cancel();
    textSwapAnimations.set(element, element.animate(
      reducedMotion.matches
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "translateY(0)" }],
      { duration: reducedMotion.matches ? 160 : 260, easing: motionEaseOut }
    ));
  }

  // O número lê a escala da barra a cada quadro, então os dois andam com a mesma curva.
  function syncProgressPercent(target) {
    const label = byId("progress-percent");
    const bar = byId("progress-bar");
    cancelAnimationFrame(state.percentFrame);
    const deadline = performance.now() + 1500;
    const tick = (now) => {
      const scale = new DOMMatrixReadOnly(getComputedStyle(bar).transform).a;
      const shown = Math.round(Math.max(0, Math.min(1, scale)) * 100);
      if (shown === target || now >= deadline) { label.textContent = `${target}%`; return; }
      label.textContent = `${shown}%`;
      state.percentFrame = requestAnimationFrame(tick);
    };
    tick(performance.now());
  }

  function playOnce(element, className, duration) {
    element.classList.add(className);
    window.setTimeout(() => element.classList.remove(className), duration);
  }

  class ApiError extends Error { constructor(message, code, status, details) { super(message); this.code = code; this.status = status; this.details = details; } }

  function principalHas(permission) {
    const principal = state.principal;
    if (!principal) return false;
    if (principal.superadmin) return true;
    const implied = {
      "analyses.create": ["analyses.read_own"],
      "library.write": ["library.read"],
      "analyses.review_own": ["analyses.read_own"],
      "analyses.review_team": ["analyses.read_team"],
      "analyses.review_all": ["analyses.read_all"]
    };
    return (principal.permissions || []).some((grant) => grant.permission === permission || (implied[grant.permission] || []).includes(permission));
  }

  function renderAnalysisAccess() {
    if (byId("start-button")) {
      byId("start-button").disabled = Boolean(state.principal && !principalHas("analyses.create"));
      byId("start-button").title = byId("start-button").disabled ? "Sua conta não tem permissão para criar análises." : "";
    }
  }

  function redirectToLogin() {
    if (window.location.pathname.startsWith("/login")) return;
    const path = window.location.pathname.replace(/\/+$/, "") || "/app";
    const next = `${path}${window.location.search}${window.location.hash}`;
    window.location.replace(`/login?next=${encodeURIComponent(next)}`);
  }

  function authHeaders() {
    return {};
  }

  async function request(url, options = {}, retry = true) {
    const headers = { ...authHeaders(), ...(options.headers || {}) };
    const response = await fetch(url, { ...options, headers, credentials: "same-origin" });
    if (response.status === 401 && retry) {
      redirectToLogin();
      throw new ApiError("Sua sessão expirou. Entre novamente para continuar.", "AUTH_REQUIRED", 401);
    }
    const contentType = response.headers.get("content-type") || "";
    const isHead = String(options.method || "GET").toUpperCase() === "HEAD";
    const body = isHead ? null : contentType.includes("application/json") ? await response.json() : await response.text();
    if (!response.ok) throw new ApiError(body?.error?.message || "Não foi possível concluir a operação", body?.error?.code, response.status, body?.error?.details || body?.error);
    return body;
  }

  async function downloadApiFile(url, fallbackName) {
    const requestOptions = { credentials: "same-origin", headers: authHeaders() };
    const response = await fetch(url, requestOptions);
    if (response.status === 401) {
      redirectToLogin();
      return;
    }
    if (!response.ok) {
      const contentType = response.headers.get("content-type") || "";
      const body = contentType.includes("application/json")
        ? await response.json().catch(() => ({}))
        : { error: { message: await response.text().catch(() => "") } };
      throw new ApiError(body?.error?.message || "O arquivo não está disponível agora.", body?.error?.code, response.status);
    }
    const blobUrl = URL.createObjectURL(await response.blob());
    const disposition = response.headers.get("content-disposition") || "";
    const encodedFilename = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    const filename = encodedFilename
      ? decodeURIComponent(encodedFilename)
      : disposition.match(/filename="?([^";]+)"?/i)?.[1] || fallbackName || "download";
    const anchor = document.createElement("a");
    anchor.href = blobUrl;
    anchor.download = filename;
    anchor.hidden = true;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  }

  function showToast(message) {
    const toast = byId("toast"); toast.textContent = message; toast.hidden = false;
    clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => { toast.hidden = true; }, 3800);
  }

  function emptyTraceMeta() {
    return { totalEvents: 0, lastEventAt: null, lastEvent: null, lastLevel: null, traceAvailable: false };
  }

  function formatElapsed(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}min`;
  }

  function traceTime(timestamp) {
    const date = timestamp ? new Date(timestamp) : null;
    return date && !Number.isNaN(date.getTime()) ? date.toLocaleTimeString("pt-BR") : null;
  }

  function activityMessage(analysis) {
    const timestamp = state.traceMeta?.lastEventAt;
    const time = traceTime(timestamp);
    if (!time) return processingStatuses.includes(analysis.status) ? "Aguardando o primeiro registro do processamento." : "Nenhum registro operacional disponível.";
    const age = Math.max(0, Date.now() - new Date(timestamp).getTime());
    if (processingStatuses.includes(analysis.status) && age >= 120000) {
      return `Último registro às ${time}, há ${formatElapsed(age)}. O servidor está verificando se o worker continua ativo.`;
    }
    const latestEvent = state.traceEvents?.[state.traceEvents.length - 1];
    const latestLabel = latestEvent ? traceLabels[latestEvent.event] : undefined;
    if (processingStatuses.includes(analysis.status) && latestLabel && latestEvent.event !== "analysis_progress") {
      return `Atividade: ${latestLabel.toLocaleLowerCase("pt-BR")} · registrada às ${time}.`;
    }
    if (analysis.status === "failed") return `Processamento encerrado após o registro das ${time}.`;
    return `Último registro às ${time}.`;
  }

  function failureInfo(code) {
    return ({
      QUEUE_JOB_STALLED: {
        title: "O worker perdeu a comunicação",
        help: "O processamento foi interrompido antes de concluir. O PDF original foi preservado; os relatórios ainda não foram gerados."
      },
      QUEUE_JOB_FAILED: {
        title: "O worker não conseguiu concluir",
        help: "O processamento foi interrompido antes de concluir. O PDF original foi preservado; os relatórios ainda não foram gerados."
      },
      QUEUE_ENQUEUE_FAILED: {
        title: "A análise não conseguiu começar",
        help: "O PDF original foi preservado, mas o processamento não entrou na fila. Atualize a situação ou envie o arquivo novamente."
      }
    })[code] || {
      title: "A análise foi interrompida",
      help: "O PDF original foi preservado. Confira o processo abaixo ou envie o arquivo novamente."
    };
  }

  function renderHistory() {
    const undo = byId("undo-button");
    const redo = byId("redo-button");
    if (!undo || !redo) return;
    const hasGroupDecision = state.groupReviewMode && state.reviewGroups.some((page) => page.groups?.some((group) => group.status !== "pending"));
    undo.disabled = state.history.busy || !(state.groupReviewMode ? hasGroupDecision : state.history.canUndo);
    redo.disabled = state.history.busy || !state.history.canRedo;
    const undoTitle = state.groupReviewMode ? "Desfazer última decisão de grupo (Ctrl+Z)" : state.history.undoLabel ? `Desfazer: ${state.history.undoLabel} (Ctrl+Z)` : "Desfazer (Ctrl+Z)";
    const redoTitle = state.history.redoLabel ? `Refazer: ${state.history.redoLabel} (Ctrl+Y)` : "Refazer (Ctrl+Y)";
    undo.title = undoTitle; redo.title = redoTitle;
    undo.setAttribute("aria-label", undoTitle); redo.setAttribute("aria-label", redoTitle);
  }

  function setHistory(history) {
    state.history = { ...state.history, ...(history || {}), busy: state.history.busy };
    renderHistory();
  }

  async function loadHistory() {
    if (!state.analysisId) { setHistory({ canUndo: false, canRedo: false, undoLabel: null, redoLabel: null }); return; }
    try { setHistory((await request(`/api/v1/analyses/${state.analysisId}/history`)).history); }
    catch { setHistory({ canUndo: false, canRedo: false, undoLabel: null, redoLabel: null }); }
  }

  async function applyHistory(action) {
    if (!state.analysisId || state.history.busy) return;
    if (state.resizeFindingId || state.resizeCandidateId || state.addItemId || state.addNewSymbolDraft || state.moveFindingId) {
      state.addItemId = null; state.addNewSymbolDraft = null; state.moveFindingId = null; resetResizeState(); clearViewerMode();
    }
    state.history.busy = true; renderHistory();
    try {
      const payload = await request(`/api/v1/analyses/${state.analysisId}/history/${action}`, { method: "POST" });
      setHistory(payload.history);
      await reloadData();
      showToast(action === "undo" ? "Última ação desfeita." : "Ação refeita.");
    } catch (error) {
      showToast(error.message || "Não foi possível atualizar o histórico.");
    } finally {
      state.history.busy = false; renderHistory();
    }
  }

  function setFile(file) {
    const error = byId("file-error"); error.hidden = true;
    if (!file) return;
    if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) { error.textContent = "Escolha um arquivo PDF."; error.hidden = false; fileInput.value = ""; return; }
    if (file.size > 200 * 1024 * 1024) { error.textContent = "Esse arquivo passa do limite de 200 MB."; error.hidden = false; fileInput.value = ""; return; }
    byId("file-title").textContent = file.name;
    byId("file-subtitle").textContent = `${(file.size / 1024 / 1024).toFixed(1)} MB · pronto para analisar`;
    dropzone.classList.add("selected");
  }

  function setStartLoading(loading) {
    const button = byId("start-button"); button.disabled = loading;
    byId("file-title").textContent = loading ? "Enviando sua planta…" : (fileInput.files[0]?.name || "Arraste o PDF aqui");
    byId("file-subtitle").textContent = loading ? "Isso pode levar alguns segundos" : "ou clique para escolher um arquivo";
    button.querySelector(".button-label").textContent = loading ? "Enviando…" : "Analisar minha planta";
  }

  function readAnalysisIds() {
    try {
      const history = JSON.parse(localStorage.getItem(analysisHistoryKey) || "[]");
      const ids = Array.isArray(history) ? history.filter((id) => typeof id === "string" && id.length > 0) : [];
      const active = localStorage.getItem(analysisStorageKey);
      return active && !ids.includes(active) ? [active, ...ids] : ids;
    } catch { return []; }
  }

  function rememberAnalysis(id) {
    if (!id) return;
    const ids = [String(id), ...readAnalysisIds().filter((candidate) => candidate !== String(id))].slice(0, 8);
    try {
      localStorage.setItem(analysisStorageKey, String(id));
      localStorage.setItem(analysisHistoryKey, JSON.stringify(ids));
    } catch { /* armazenamento local pode estar bloqueado pelo navegador */ }
  }

  function forgetAnalysis(id) {
    const ids = readAnalysisIds().filter((candidate) => candidate !== String(id));
    try {
      localStorage.setItem(analysisHistoryKey, JSON.stringify(ids));
      if (localStorage.getItem(analysisStorageKey) === String(id)) {
        if (ids[0]) localStorage.setItem(analysisStorageKey, ids[0]);
        else localStorage.removeItem(analysisStorageKey);
      }
    } catch { /* armazenamento local pode estar bloqueado pelo navegador */ }
  }

  function showWork() {
    clearTimeout(state.backgroundTimer);
    state.backgroundArtifactProbeVersion += 1;
    state.backgroundArtifactAvailability = Object.fromEntries(Object.entries(state.backgroundArtifactAvailability).filter(([, value]) => !value?.checking));
    startScreen.hidden = true;
    workScreen.hidden = false;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function showStart() {
    state.currentArtifactProbeVersion += 1;
    state.backgroundArtifactAvailability = Object.fromEntries(Object.entries(state.backgroundArtifactAvailability).filter(([, value]) => !value?.checking));
    workScreen.hidden = true;
    startScreen.hidden = false;
    window.scrollTo({ top: 0, behavior: "smooth" });
    void refreshBackgroundCard();
  }

  function loadLayoutPreferences() {
    try {
      const saved = JSON.parse(localStorage.getItem(layoutStorageKey) || "{}");
      if (saved && typeof saved === "object") {
        state.sidebar.document = saved.document === true;
        state.sidebar.review = saved.review === true;
        if (Number.isFinite(saved.sheetWidth)) state.sheetWidth = Math.max(150, Math.min(420, saved.sheetWidth));
        if (Number.isFinite(saved.reviewWidth)) state.reviewWidth = Math.max(320, Math.min(620, saved.reviewWidth));
      }
    } catch { /* preferimos os painéis abertos se o navegador bloquear o armazenamento */ }
  }

  function updateSidebarDock() {
    const dock = byId("sidebar-dock");
    const buttons = [...document.querySelectorAll("[data-sidebar-open]")];
    const hasCollapsed = Object.values(state.sidebar).some(Boolean);
    dock.hidden = !hasCollapsed;
    buttons.forEach((button) => {
      const name = button.dataset.sidebarOpen;
      button.hidden = !name || !state.sidebar[name];
    });
  }

  function setSidebar(name, collapsed, persist = true) {
    state.sidebar[name] = collapsed;
    const panelId = name === "document" ? "document-sidebar" : "review-sidebar";
    const buttonId = name === "document" ? "toggle-document-sidebar" : "toggle-review-sidebar";
    const label = name === "document" ? "pranchas" : "conferência";
    const panel = byId(panelId);
    const button = byId(buttonId);
    const icon = button.querySelector(".sidebar-toggle-icon");
    const expandedIcon = name === "document" ? "‹" : "›";
    const collapsedIcon = name === "document" ? "›" : "‹";
    panel.classList.toggle("is-collapsed", collapsed);
    workspace.classList.toggle(`${name}-collapsed`, collapsed);
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", `${collapsed ? "Abrir" : "Recolher"} ${label}`);
    button.title = `${collapsed ? "Abrir" : "Recolher"} ${label}`;
    icon.textContent = collapsed ? collapsedIcon : expandedIcon;
    updateSidebarDock();
    if (persist) {
      persistLayoutPreferences();
    }
    requestAnimationFrame(() => {
      updateWorkspaceResizers();
      if (state.currentSheetId) { applyZoom(); renderMarkers(); }
    });
  }

  function persistLayoutPreferences() {
    try { localStorage.setItem(layoutStorageKey, JSON.stringify({ ...state.sidebar, sheetWidth: state.sheetWidth, reviewWidth: state.reviewWidth })); } catch { /* layout é apenas uma preferência */ }
  }

  function setupWorkspaceResizers() {
    const left = document.createElement("button");
    const right = document.createElement("button");
    left.type = right.type = "button";
    left.className = right.className = "workspace-resizer";
    left.setAttribute("aria-label", "Redimensionar lista de pranchas");
    right.setAttribute("aria-label", "Redimensionar painel de conferência");
    left.setAttribute("aria-orientation", "vertical"); right.setAttribute("aria-orientation", "vertical");
    left.title = "Arraste para redimensionar pranchas"; right.title = "Arraste para redimensionar conferência";
    workspace.append(left, right);
    const apply = () => {
      workspace.style.setProperty("--sheet-width", `${state.sheetWidth}px`);
      workspace.style.setProperty("--review-width", `${state.reviewWidth}px`);
      const rect = workspace.getBoundingClientRect();
      const sheet = byId("document-sidebar").getBoundingClientRect();
      const review = byId("review-sidebar").getBoundingClientRect();
      left.style.left = `${sheet.right - rect.left + 8}px`;
      right.style.left = `${review.left - rect.left - 8}px`;
      const compactWorkspace = innerWidth <= 1120 && !workspace.classList.contains("workspace-fullscreen");
      left.hidden = state.sidebar.document || compactWorkspace;
      right.hidden = state.sidebar.review || compactWorkspace;
    };
    const wire = (handle, side) => {
      const resize = (event) => {
        if (!handle.hasPointerCapture(event.pointerId)) return;
        const rect = workspace.getBoundingClientRect();
        const maxReview = Math.max(320, rect.width - rect.width * .4 - state.sheetWidth - 48);
        if (side === "left") state.sheetWidth = Math.max(150, Math.min(420, event.clientX - rect.left));
        else state.reviewWidth = Math.max(320, Math.min(620, rect.right - event.clientX));
        state.reviewWidth = Math.min(state.reviewWidth, maxReview);
        apply();
      };
      handle.addEventListener("pointerdown", (event) => { if (event.button !== 0) return; handle.setPointerCapture(event.pointerId); handle.classList.add("is-dragging"); event.preventDefault(); });
      handle.addEventListener("pointermove", resize);
      const finish = () => { handle.classList.remove("is-dragging"); persistLayoutPreferences(); };
      handle.addEventListener("pointerup", finish); handle.addEventListener("pointercancel", finish);
      handle.addEventListener("dblclick", () => { if (side === "left") state.sheetWidth = 218; else state.reviewWidth = 330; apply(); persistLayoutPreferences(); });
      handle.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
        event.preventDefault(); const delta = event.key === "ArrowRight" ? 16 : -16;
        if (side === "left") state.sheetWidth = Math.max(150, Math.min(420, state.sheetWidth + delta));
        else state.reviewWidth = Math.max(320, Math.min(620, state.reviewWidth - delta));
        apply(); persistLayoutPreferences();
      });
    };
    wire(left, "left"); wire(right, "right");
    window.addEventListener("resize", apply);
    updateWorkspaceResizers = apply;
    return apply;
  }

  function initializeSidebarState() {
    loadLayoutPreferences();
    setSidebar("document", state.sidebar.document, false);
    setSidebar("review", state.sidebar.review, false);
  }

  function updateFullscreenButton() {
    const active = document.fullscreenElement === workspace || state.fullscreenFallback;
    const button = byId("viewer-fullscreen-button");
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-label", active ? "Sair da tela inteira" : "Abrir planta em tela inteira");
    button.title = active ? "Sair da tela inteira" : "Abrir planta em tela inteira";
    byId("viewer-fullscreen-label").textContent = active ? "Sair" : "Tela inteira";
  }

  function restoreSidebarsAfterFullscreen() {
    if (state.fullscreenPreviousDocumentCollapsed !== null) {
      setSidebar("document", state.fullscreenPreviousDocumentCollapsed, false);
      state.fullscreenPreviousDocumentCollapsed = null;
    }
    if (state.fullscreenPreviousReviewCollapsed !== null) {
      setSidebar("review", state.fullscreenPreviousReviewCollapsed, false);
      state.fullscreenPreviousReviewCollapsed = null;
    }
  }

  function moveToastIntoFullscreen() {
    const toast = byId("toast");
    if (!state.fullscreenToastParent && toast.parentNode !== workspace) {
      state.fullscreenToastParent = toast.parentNode;
      state.fullscreenToastNextSibling = toast.nextSibling;
      workspace.append(toast);
    }
  }

  function restoreToastAfterFullscreen() {
    const parent = state.fullscreenToastParent;
    if (!parent) return;
    const nextSibling = state.fullscreenToastNextSibling?.parentNode === parent ? state.fullscreenToastNextSibling : null;
    parent.insertBefore(byId("toast"), nextSibling);
    state.fullscreenToastParent = null;
    state.fullscreenToastNextSibling = null;
  }

  function refreshViewerAfterFullscreen() {
    requestAnimationFrame(() => {
      applyZoom();
      if (state.currentSheetId) positionMarkerLayer();
    });
  }

  function exitFullscreenFallback() {
    state.fullscreenFallback = false;
    workspace.classList.remove("workspace-fullscreen");
    document.body.classList.remove("workspace-fullscreen-open");
    restoreSidebarsAfterFullscreen();
    restoreToastAfterFullscreen();
    updateFullscreenButton();
    refreshViewerAfterFullscreen();
  }

  async function toggleWorkspaceFullscreen() {
    if (state.fullscreenFallback) {
      exitFullscreenFallback();
      return;
    }
    if (document.fullscreenElement === workspace) {
      try { await document.exitFullscreen(); } catch { /* o evento fullscreenchange mantém a tela sincronizada */ }
      return;
    }

    state.fullscreenPreviousDocumentCollapsed = state.sidebar.document;
    state.fullscreenPreviousReviewCollapsed = state.sidebar.review;
    if (!state.sidebar.document) setSidebar("document", true, false);
    if (state.sidebar.review) setSidebar("review", false, false);
    moveToastIntoFullscreen();
    workspace.classList.add("workspace-fullscreen");
    try {
      if (typeof workspace.requestFullscreen !== "function") throw new Error("Fullscreen API indisponível");
      await workspace.requestFullscreen();
    } catch {
      state.fullscreenFallback = true;
      document.body.classList.add("workspace-fullscreen-open");
    }
    updateFullscreenButton();
    refreshViewerAfterFullscreen();
  }

  function statusInfo(status) {
    return ({ queued: ["Na fila", "QUE NA FILA", "status-queued"], inspecting: ["Lendo PDF", "LENDO PDF", "status-inspecting"], detecting: ["Encontrando símbolos", "LOCALIZANDO SÍMBOLOS", "status-detecting"], validating: ["Preparando revisão", "PREPARANDO REVISÃO", "status-validating"], ready_for_review: ["Pronto para conferir", "PRONTO PARA CONFERÊNCIA", "status-ready"], approved: ["Aprovado", "APROVADO", "status-approved"], failed: ["Falhou", "ATENÇÃO", "status-failed"] })[status] || [status, "ANÁLISE", "status-queued"];
  }

  function historyState(analysis) {
    if (processingStatuses.includes(analysis.status)) {
      const phase = statusInfo(analysis.status)[0];
      const stage = analysis.progressStage ? ` · ${analysis.progressStage}` : "";
      return { label: "Em andamento", detail: `${phase}${stage}`, tone: "running" };
    }
    if (analysis.status === "ready_for_review") return { label: "Pronta para conferir", detail: "Revise as marcações e aprove para liberar os relatórios.", tone: "ready" };
    if (analysis.status === "approved") return { label: "Aprovada", detail: "A conferência foi concluída.", tone: "approved" };
    if (analysis.status === "failed") return { label: "Falhou", detail: analysis.errorMessage || "Abra a análise para consultar o motivo e as opções disponíveis.", tone: "failed" };
    return { label: "Status não reconhecido", detail: "Abra o registro para consultar a situação atual.", tone: "unknown" };
  }

  function historyReportStatus(analysis) {
    if (analysis.status === "approved") {
      const availability = state.backgroundArtifactAvailability[analysis.id];
      if (!availability || availability.checking) return { label: "Verificando relatórios", detail: "Consultando os arquivos no servidor", tone: "unknown" };
      const availableCount = [availability.csv, availability.md].filter((available) => available === true).length;
      if (availableCount === 2) return { label: "Relatórios disponíveis", detail: "Planilha e relatório confirmados no servidor", tone: "available" };
      if (availableCount === 1) return { label: "Relatórios incompletos", detail: "Um arquivo foi localizado; o outro não foi confirmado", tone: "unavailable" };
      if (availability.csv === false && availability.md === false) return { label: "Relatórios não localizados", detail: "O servidor não encontrou CSV nem MD", tone: "unavailable" };
      return { label: "Disponibilidade não confirmada", detail: "Atualize para verificar novamente", tone: "unknown" };
    }
    if (analysis.status === "ready_for_review") return { label: "Relatórios pendentes", detail: "Aguardam conferência e aprovação", tone: "pending" };
    if (analysis.status === "failed") return { label: "Relatórios indisponíveis", detail: "O processamento falhou", tone: "unavailable" };
    if (processingStatuses.includes(analysis.status)) return { label: "Relatórios pendentes", detail: "Disponíveis após conferência e aprovação", tone: "pending" };
    return { label: "Disponibilidade não informada", detail: "Consulte o registro da análise", tone: "unknown" };
  }

  async function probeHistoryArtifact(analysisId, kind) {
    try {
      await request(`/api/v1/analyses/${encodeURIComponent(analysisId)}/artifacts/${kind}`, { method: "HEAD" });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return false;
      return null;
    }
  }

  async function verifyHistoryArtifactAvailability() {
    const probeVersion = ++state.backgroundArtifactProbeVersion;
    for (const [analysisId, availability] of Object.entries(state.backgroundArtifactAvailability)) {
      if (availability?.checking) delete state.backgroundArtifactAvailability[analysisId];
    }
    const analyses = state.backgroundAnalyses.filter((analysis) => analysis.status === "approved");
    const pending = analyses.filter((analysis) => !state.backgroundArtifactAvailability[analysis.id]);
    for (let index = 0; index < pending.length; index += 4) {
      const batch = pending.slice(index, index + 4);
      batch.forEach((analysis) => { state.backgroundArtifactAvailability[analysis.id] = { checking: true, csv: null, md: null }; });
      if (!startScreen.hidden) renderBackgroundHistory();
      await Promise.all(batch.map(async (analysis) => {
        const [csv, md] = await Promise.all([
          probeHistoryArtifact(analysis.id, "csv"),
          probeHistoryArtifact(analysis.id, "md")
        ]);
        if (probeVersion === state.backgroundArtifactProbeVersion) {
          state.backgroundArtifactAvailability[analysis.id] = { checking: false, csv, md };
        }
      }));
      if (probeVersion !== state.backgroundArtifactProbeVersion) return;
      if (startScreen.hidden) return;
      renderBackgroundHistory();
    }
  }

  async function verifyCurrentReportAvailability() {
    const analysisId = state.analysisId;
    if (!analysisId || state.analysis?.status !== "approved") return;
    const existing = state.backgroundArtifactAvailability[analysisId];
    if (existing && !existing.checking) return;
    const probeVersion = ++state.currentArtifactProbeVersion;
    state.backgroundArtifactAvailability[analysisId] = { checking: true, csv: null, md: null };
    renderResults();
    renderSummary();
    const [csv, md] = await Promise.all([
      probeHistoryArtifact(analysisId, "csv"),
      probeHistoryArtifact(analysisId, "md")
    ]);
    if (state.analysisId !== analysisId || probeVersion !== state.currentArtifactProbeVersion) return;
    state.backgroundArtifactAvailability[analysisId] = { checking: false, csv, md };
    renderResults();
    renderSummary();
  }

  function formatAnalysisDate(value) {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime())
      ? date.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })
      : "Data não informada";
  }

  function canManageHistoryEntry(analysis) {
    if (!state.principal) return true;
    return Boolean(state.principal.superadmin || (analysis.ownerUserId && analysis.ownerUserId === state.principal.id));
  }

  function renderBackgroundHistory() {
    const list = byId("background-list");
    const search = state.backgroundSearch.toLocaleLowerCase("pt-BR");
    const records = state.backgroundAnalyses.filter((analysis) => {
      const matchesSearch = !search || `${analysis.name || ""}\n${analysis.originalFilename || ""}`.toLocaleLowerCase("pt-BR").includes(search);
      return matchesSearch && (!state.backgroundStatusFilter || analysis.status === state.backgroundStatusFilter);
    });
    const count = byId("background-count");
    const empty = byId("background-empty");
    const error = byId("background-error");
    const loadMore = byId("load-more-analyses");
    const pageStatus = byId("background-pagination-status");

    count.textContent = state.backgroundLoading && !records.length
      ? "Carregando análises…"
      : state.backgroundSource === "local"
        ? `${records.length} análise(s) lembrada(s) neste navegador`
        : `${state.backgroundTotal} ${state.backgroundTotal === 1 ? "análise" : "análises"}${state.backgroundSearch || state.backgroundStatusFilter ? " encontradas" : " no histórico"}`;
    error.textContent = state.backgroundError;
    error.hidden = !state.backgroundError;
    empty.hidden = records.length > 0;
    empty.textContent = state.backgroundLoading && !records.length
      ? "Carregando o histórico…"
      : state.backgroundError && !records.length
        ? "O histórico não está disponível agora. Tente atualizar novamente."
        : state.backgroundSearch || state.backgroundStatusFilter
          ? "Nenhuma análise corresponde à busca e aos filtros selecionados."
          : "Nenhuma análise encontrada. Envie uma planta em PDF para começar.";

    list.innerHTML = records.map((analysis) => {
      const current = historyState(analysis);
      const reports = historyReportStatus(analysis);
      const approved = analysis.status === "approved";
      const progress = Number.isFinite(Number(analysis.progressPercent))
        ? Math.max(0, Math.min(99, Number(analysis.progressPercent)))
        : 0;
      const progressMarkup = processingStatuses.includes(analysis.status)
        ? `<div class="background-progress" role="progressbar" aria-label="Progresso informado" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><span style="width:${progress}%"></span></div>`
        : "";
      const availability = state.backgroundArtifactAvailability[analysis.id];
      const reportLinks = approved && availability && !availability.checking
        ? `${availability.csv === true ? `<a class="history-file-link" href="/api/v1/analyses/${encodeURIComponent(analysis.id)}/artifacts/csv" download data-api-download data-download-fallback="${escapeAttr((analysis.name || "analise") + "-quantificacao.csv")}">Planilha CSV</a>` : ""}${availability.md === true ? `<a class="history-file-link" href="/api/v1/analyses/${encodeURIComponent(analysis.id)}/artifacts/md" download data-api-download data-download-fallback="${escapeAttr((analysis.name || "analise") + "-relatorio.md")}">Relatório MD</a>` : ""}`
        : "";
      const reportActions = `${reportLinks}<span class="history-report-note">${escapeHtml(reports.detail)}</span>`;
      const canManage = canManageHistoryEntry(analysis);
      const isEditingName = state.backgroundEditingId === analysis.id;
      const uploaderName = analysis.uploaderDisplayName || (state.principal && analysis.ownerUserId === state.principal.id ? state.principal.displayName : "Não identificado");
      return `<article class="background-item">
        <div class="background-item-main">
          <div class="background-item-heading"><strong title="${escapeAttr(analysis.name || "Planta sem nome")}">${escapeHtml(analysis.name || "Planta sem nome")}</strong><span class="history-status-pill ${current.tone}">${escapeHtml(current.label)}</span></div>
          ${isEditingName ? `<form class="background-name-form" data-edit-analysis-name="${escapeAttr(analysis.id)}"><label for="background-name-${escapeAttr(analysis.id)}">Nome da análise<input id="background-name-${escapeAttr(analysis.id)}" name="name" value="${escapeAttr(analysis.name || "")}" maxlength="160" required></label><button class="small-button" type="submit">Salvar nome</button><button class="history-clear-button" type="button" data-cancel-analysis-name>Cancelar</button></form>` : ""}
          <p class="background-item-file" title="${escapeAttr(analysis.originalFilename || "")}">${escapeHtml(analysis.originalFilename || "Arquivo PDF")}</p>
          <p class="background-item-created">Enviada por ${escapeHtml(uploaderName)}</p>
          <p class="background-item-created">Criada em ${escapeHtml(formatAnalysisDate(analysis.createdAt))}</p>
          <p class="background-item-detail">${escapeHtml(current.detail)}</p>
          <div class="background-report-row"><span class="history-status-pill report-${reports.tone}">${escapeHtml(reports.label)}</span>${reportActions}</div>
          ${progressMarkup}
        </div>
        <div class="background-item-actions">
          <button class="small-button" type="button" data-open-analysis="${escapeAttr(analysis.id)}">Abrir análise</button>
          <a class="history-file-link" href="/api/v1/analyses/${encodeURIComponent(analysis.id)}/original.pdf" download data-api-download data-download-fallback="${escapeAttr((analysis.name || "planta") + ".pdf")}">Baixar planta PDF</a>
          <a class="history-file-link" href="/api/v1/analyses/${encodeURIComponent(analysis.id)}/dossier.md" download data-api-download data-download-fallback="${escapeAttr("memorial-" + analysis.id + ".md")}">Memorial</a>
          ${canManage ? `<button class="small-button" type="button" data-edit-analysis="${escapeAttr(analysis.id)}">Editar</button>${processingStatuses.includes(analysis.status) ? "" : `<button class="history-delete-button" type="button" data-delete-analysis="${escapeAttr(analysis.id)}">Excluir</button>`}` : ""}
        </div>
      </article>`;
    }).join("");

    pageStatus.textContent = state.backgroundSource === "local"
      ? "A lista persistente da conta não respondeu."
      : `Exibindo ${Math.min(records.length, state.backgroundTotal)} de ${state.backgroundTotal}${state.backgroundSearch || state.backgroundStatusFilter ? " resultados" : " análises"}.`;
    loadMore.hidden = state.backgroundSource !== "server" || !state.backgroundHasMore;
    loadMore.disabled = state.backgroundLoading;
    loadMore.textContent = state.backgroundLoading ? "Carregando…" : "Carregar mais análises";
    byId("refresh-history-button").disabled = state.backgroundLoading;
    byId("refresh-history-button").textContent = state.backgroundLoading ? "Atualizando…" : "Atualizar";
    byId("apply-history-filters").disabled = state.backgroundLoading;
    byId("clear-history-filters").disabled = state.backgroundLoading;
  }

  async function refreshBackgroundCard({ append = false, preserveLoaded = false, checkArtifacts = false } = {}) {
    if (startScreen.hidden || state.backgroundLoading) return;
    clearTimeout(state.backgroundTimer);
    state.backgroundLoading = true;
    state.backgroundError = "";
    if (checkArtifacts) {
      state.backgroundArtifactProbeVersion += 1;
      state.backgroundArtifactAvailability = {};
    }
    renderBackgroundHistory();
    const offset = append ? state.backgroundOffset : 0;
    const cursor = append ? state.backgroundCursor : null;
    try {
      const params = new URLSearchParams({ limit: String(state.backgroundPageSize) });
      if (state.backgroundSearch) params.set("search", state.backgroundSearch);
      if (state.backgroundStatusFilter) params.set("status", state.backgroundStatusFilter);
      if (cursor) {
        params.set("cursorId", cursor.id);
      } else if (offset > 0) {
        params.set("offset", String(offset));
      }
      const payload = await request(`/api/v1/analyses?${params.toString()}`);
      if (startScreen.hidden) return;
      const page = Array.isArray(payload.analyses) ? payload.analyses : [];
      state.backgroundSource = "server";
      state.backgroundTotal = Number.isFinite(Number(payload.total)) ? Number(payload.total) : page.length;
      if (append) {
        const knownIds = new Set(state.backgroundAnalyses.map((analysis) => analysis.id));
        state.backgroundAnalyses.push(...page.filter((analysis) => !knownIds.has(analysis.id)));
        state.backgroundOffset = state.backgroundAnalyses.length;
        state.backgroundCursor = payload.nextCursor || null;
        state.backgroundHasMore = Boolean(payload.hasMore);
      } else if (preserveLoaded) {
        const previouslyHadMore = state.backgroundHasMore;
        const refreshedIds = new Set(page.map((analysis) => analysis.id));
        const previouslyLoaded = state.backgroundAnalyses.filter((analysis) => !refreshedIds.has(analysis.id));
        state.backgroundAnalyses = [...page, ...previouslyLoaded];
        state.backgroundAnalyses.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
        state.backgroundOffset = state.backgroundAnalyses.length;
        const oldest = state.backgroundAnalyses[state.backgroundAnalyses.length - 1];
        state.backgroundCursor = oldest ? { id: oldest.id } : payload.nextCursor || null;
        state.backgroundHasMore = Boolean(payload.hasMore || previouslyHadMore || state.backgroundOffset < state.backgroundTotal);
      } else {
        state.backgroundAnalyses = page;
        state.backgroundOffset = page.length;
        state.backgroundCursor = payload.nextCursor || null;
        state.backgroundHasMore = Boolean(payload.hasMore);
      }
    } catch (requestError) {
      if (startScreen.hidden) return;
      state.backgroundError = requestError?.message || "Não foi possível consultar o histórico da conta.";
      if (!append && !preserveLoaded) {
        const ids = readAnalysisIds();
        const cached = (await Promise.all(ids.map(async (id) => {
          try { return (await request(`/api/v1/analyses/${encodeURIComponent(id)}`)).analysis; }
          catch (error) {
            if (error instanceof ApiError && error.status === 404) forgetAnalysis(id);
            return null;
          }
        }))).filter(Boolean);
        state.backgroundAnalyses = cached;
        state.backgroundTotal = cached.length;
        state.backgroundOffset = cached.length;
        state.backgroundCursor = null;
        state.backgroundHasMore = false;
        state.backgroundSource = "local";
      }
    } finally {
      state.backgroundLoading = false;
      if (!startScreen.hidden) {
        renderBackgroundHistory();
        void verifyHistoryArtifactAvailability();
        if (state.backgroundSource === "server" && state.backgroundAnalyses.some((analysis) => processingStatuses.includes(analysis.status))) {
          state.backgroundTimer = setTimeout(() => void refreshBackgroundCard({ preserveLoaded: true }), 5000);
        }
      }
    }
  }

  function applyBackgroundFilters() {
    if (state.backgroundLoading) return;
    state.backgroundSearch = byId("background-search").value.trim();
    state.backgroundStatusFilter = byId("background-status-filter").value;
    state.backgroundAnalyses = [];
    state.backgroundTotal = 0;
    state.backgroundOffset = 0;
    state.backgroundCursor = null;
    state.backgroundHasMore = false;
    state.backgroundEditingId = null;
    state.backgroundArtifactAvailability = {};
    void refreshBackgroundCard({ checkArtifacts: true });
  }

  async function saveBackgroundAnalysisName(form) {
    const id = form.dataset.editAnalysisName;
    const input = form.elements.namedItem("name");
    const submit = form.querySelector('[type="submit"]');
    const name = input?.value.trim();
    if (!id || !name) return;
    submit.disabled = true;
    try {
      const payload = await request(`/api/v1/analyses/${encodeURIComponent(id)}/metadata`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name })
      });
      const updatedMatchesFilters = (!state.backgroundSearch || `${payload.analysis.name || ""}\n${payload.analysis.originalFilename || ""}`.toLocaleLowerCase("pt-BR").includes(state.backgroundSearch.toLocaleLowerCase("pt-BR")))
        && (!state.backgroundStatusFilter || payload.analysis.status === state.backgroundStatusFilter);
      state.backgroundAnalyses = state.backgroundAnalyses
        .map((analysis) => analysis.id === id ? payload.analysis : analysis)
        .filter((analysis) => analysis.id !== id || updatedMatchesFilters);
      if (!updatedMatchesFilters) {
        state.backgroundTotal = Math.max(0, state.backgroundTotal - 1);
        state.backgroundOffset = state.backgroundAnalyses.length;
        const last = state.backgroundAnalyses[state.backgroundAnalyses.length - 1];
        state.backgroundCursor = last ? { id: last.id } : null;
      }
      if (state.analysis?.id === id) state.analysis = payload.analysis;
      state.backgroundEditingId = null;
      renderBackgroundHistory();
      showToast("Nome da análise atualizado e registrado no memorial.");
    } catch (error) {
      submit.disabled = false;
      showToast(error.message || "Não foi possível atualizar o nome da análise.");
      input?.focus();
    }
  }

  function openBackgroundDeleteDialog(id) {
    const analysis = state.backgroundAnalyses.find((entry) => entry.id === id);
    if (!analysis || processingStatuses.includes(analysis.status)) return;
    state.backgroundDeletingId = id;
    byId("delete-analysis-name").textContent = analysis.name || analysis.originalFilename || "Análise sem nome";
    byId("confirm-delete-analysis").disabled = false;
    byId("delete-analysis-dialog").showModal();
  }

  async function deleteBackgroundAnalysis() {
    const id = state.backgroundDeletingId;
    if (!id) return;
    const confirm = byId("confirm-delete-analysis");
    confirm.disabled = true;
    confirm.textContent = "Excluindo…";
    try {
      const result = await request(`/api/v1/analyses/${encodeURIComponent(id)}`, { method: "DELETE" });
      state.backgroundAnalyses = state.backgroundAnalyses.filter((analysis) => analysis.id !== id);
      state.backgroundTotal = Math.max(0, state.backgroundTotal - 1);
      state.backgroundOffset = state.backgroundAnalyses.length;
      const last = state.backgroundAnalyses[state.backgroundAnalyses.length - 1];
      state.backgroundCursor = last ? { id: last.id } : null;
      state.backgroundEditingId = null;
      delete state.backgroundArtifactAvailability[id];
      forgetAnalysis(id);
      if (state.analysisId === id) {
        state.analysisId = null;
        state.analysis = null;
        try { localStorage.removeItem(analysisStorageKey); } catch { /* armazenamento local pode estar bloqueado */ }
      }
      byId("delete-analysis-dialog").close();
      state.backgroundDeletingId = null;
      renderBackgroundHistory();
      showToast(result.cleanupCompleted === false
        ? "Análise removida do histórico; a limpeza dos arquivos ficou na fila e será tentada novamente."
        : "Análise e arquivos associados excluídos.");
    } catch (error) {
      confirm.disabled = false;
      showToast(error.message || "Não foi possível excluir a análise.");
    } finally {
      confirm.textContent = "Excluir análise";
    }
  }

  async function openAnalysis(id) {
    clearTimeout(state.backgroundTimer);
    state.analysisId = id;
    state.analysis = null;
    state.sheets = [];
    state.findings = [];
    state.candidates = [];
    state.traceEvents = [];
    state.traceMeta = emptyTraceMeta();
    state.history = { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null, busy: false };
    state.currentSheetId = null;
    state.selectedFindingId = null;
    state.selectedCandidateId = null;
    state.moveFindingId = null;
    state.addItemId = null;
    state.addNewSymbolDraft = null;
    resetResizeState();
    clearViewerMode();
    rememberAnalysis(id);
    showWork();
    try {
      await reloadData();
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        forgetAnalysis(id);
        const url = new URL(window.location.href);
        if (url.searchParams.get("analysis") === id) {
          url.searchParams.delete("analysis");
          window.history.replaceState({}, "", url);
        }
      }
      state.analysisId = null;
      state.analysis = null;
      showStart();
      showToast(error instanceof ApiError && error.status === 404
        ? "Esta análise não está mais disponível. O histórico foi atualizado."
        : `Não foi possível reabrir esta análise agora. ${error.message || "Tente novamente em instantes."}`);
    }
  }

  function formatShortDuration(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}min ${String(seconds % 60).padStart(2, "0")}s`;
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}min`;
  }

  // Atualiza as etapas no lugar: recriar o HTML a cada polling reiniciaria as animações.
  function renderAnalysisSteps(list, steps) {
    if (list.children.length !== steps.length) {
      list.innerHTML = steps.map((_, index) => `<li class="analysis-step" style="--step-index: ${index}"><span class="analysis-step-marker" aria-hidden="true"></span><span class="analysis-step-copy"><strong></strong><small></small></span></li>`).join("");
      delete list.dataset.analysisId;
    }
    const settled = list.dataset.analysisId === String(state.analysisId);
    steps.forEach((step, index) => {
      const item = list.children[index];
      const wasComplete = item.classList.contains("is-complete");
      for (const name of ["is-current", "is-complete", "is-skipped"]) item.classList.toggle(name, step.className === name);
      if (step.className === "is-current") item.setAttribute("aria-current", "step"); else item.removeAttribute("aria-current");
      if (settled && !wasComplete && step.className === "is-complete") playOnce(item, "just-completed", 900);
      item.querySelector(".analysis-step-marker").textContent = step.marker;
      item.querySelector(".analysis-step-copy strong").textContent = step.title;
      const detail = item.querySelector(".analysis-step-copy small");
      detail.title = step.detail;
      swapText(detail, step.detail, { animate: settled });
    });
    list.dataset.analysisId = String(state.analysisId);
  }

  function analysisProgressView(analysis) {
    const events = state.traceEvents || [];
    const stageEvent = [...events].reverse().find((event) => event.event === "analysis_progress");
    const stage = String(analysis.progressStage || stageEvent?.stage || "");
    const stageKey = stage.toLocaleLowerCase("pt-BR");
    const visualModelName = stageKey.includes("gemini") ? "Gemini" : "Muse";
    const hasEvent = (...names) => events.some((event) => names.includes(event.event));
    const hasPageLayout = hasEvent("muse_page_layout_stage_started", "muse_page_layout_started", "muse_page_layout_completed", "muse_page_layout_uncertain", "muse_page_layout_failed", "gemini_page_layout_stage_started", "gemini_page_layout_started", "gemini_page_layout_completed", "gemini_page_layout_uncertain", "gemini_page_layout_failed");
    const hasVisualDescription = hasEvent("muse_visual_description_batch_started", "muse_visual_description_batch_completed", "muse_visual_description_batch_failed", "muse_visual_descriptions_completed", "gemini_visual_description_batch_started", "gemini_visual_description_batch_completed", "gemini_visual_description_batch_failed", "gemini_visual_descriptions_completed");
    const hasLegacyVision = hasEvent("muse_page_started", "muse_batch_started", "muse_batch_heartbeat", "muse_batch_completed", "muse_page_completed", "muse_legacy_fallback_started", "muse_legacy_fallback_completed", "muse_legacy_fallback_failed", "gemini_page_started", "gemini_batch_started", "gemini_batch_heartbeat", "gemini_batch_completed", "gemini_page_completed", "gemini_legacy_fallback_started", "gemini_legacy_fallback_completed", "gemini_legacy_fallback_failed");
    const hasJev = hasEvent("jev_page_started", "jev_batch_started", "jev_batch_heartbeat", "jev_batch_completed", "jev_retry_batch_started", "jev_retry_batch_completed");
    const completed = ["ready_for_review", "approved"].includes(analysis.status);
    let phase = "queued";
    let activeStep = 0;

    if (completed) {
      phase = "ready";
      activeStep = 6;
    } else if (analysis.status === "failed") {
      phase = "failed";
      if ((stageKey.includes("muse") || stageKey.includes("gemini")) && /(delimit|separ|mape|regi[oõ]es|p[aá]gina inteira)/.test(stageKey)) activeStep = 2;
      else if (stageKey.includes("muse") || stageKey.includes("gemini")) activeStep = 3;
      else if (stageKey.includes("jev") && (hasJev || /avaliou|reavaliando|lote/.test(stageKey))) activeStep = 4;
      else if (stageKey.includes("jev")) activeStep = 2;
      else if (stageKey.includes("pdf") || stageKey.includes("prancha")) activeStep = 1;
      else activeStep = 0;
    } else if (analysis.status === "validating") {
      phase = "review";
      activeStep = 5;
    } else if (analysis.status === "detecting") {
      if ((stageKey.includes("muse") || stageKey.includes("gemini")) && /(delimit|separ|mape|regi[oõ]es|p[aá]gina inteira)/.test(stageKey)) {
        phase = "layout";
        activeStep = 2;
      } else if (stageKey.includes("muse") || stageKey.includes("gemini") || stageKey.includes("comparando evidências visuais")) {
        phase = "muse";
        activeStep = 3;
      } else if (stageKey.includes("jev") && (hasJev || /avaliou|reavaliando|lote/.test(stageKey))) {
        phase = "jev";
        activeStep = 4;
      } else if (stageKey.includes("jev")) {
        phase = "context";
        activeStep = 2;
      } else {
        phase = "pdf";
        activeStep = 1;
      }
    } else if (analysis.status === "inspecting") {
      phase = "pdf";
      activeStep = 1;
    }

    const inspection = [...events].reverse().find((event) => event.event === "pdf_inspection_completed");
    const visualDescriptions = [...events].reverse().find((event) => ["muse_visual_descriptions_completed", "gemini_visual_descriptions_completed"].includes(event.event));
    const layoutCompletions = events.filter((event) => ["muse_page_layout_completed", "gemini_page_layout_completed"].includes(event.event)).length;
    const layoutAttempts = events.filter((event) => ["muse_page_layout_completed", "muse_page_layout_uncertain", "muse_page_layout_failed", "gemini_page_layout_completed", "gemini_page_layout_uncertain", "gemini_page_layout_failed"].includes(event.event)).length;
    const pages = Number(inspection?.pages || 0);
    const candidates = Number(inspection?.candidates || 0);
    const skippedLayout = activeStep > 2 && !hasPageLayout;
    const skippedVisualModel = activeStep >= 4 && !hasVisualDescription && !hasLegacyVision;
    const skippedJev = completed && !hasJev;
    const layoutDone = layoutCompletions > 0
      ? `${layoutCompletions} página(s) com áreas delimitadas`
      : layoutAttempts > 0 ? `${layoutAttempts} página(s) analisada(s); áreas incertas mantidas para revisão` : "Planta separada das áreas informativas";
    const visualDescriptionDone = visualDescriptions
      ? `${Number(visualDescriptions.described || 0)}/${Number(visualDescriptions.requested || 0)} descrições geradas`
      : "Descrição visual concluída";
    const steps = [
      { title: "PDF recebido", number: "1", done: "Arquivo preservado", current: "Arquivo na fila do processamento." },
      { title: "Leitura local", number: "2", done: `${pages || "Pranchas"}${pages ? ` prancha(s) · ${candidates} candidato(s)` : " e candidatos preparados"}`, current: "Leitor local extraindo estrutura, texto e geometria da planta." },
      { title: "Delimitar áreas", number: "3", done: layoutDone, current: `${visualModelName} identifica planta, legenda, detalhes e informações sem presumir a posição na folha.` },
      { title: "Descrição visual", number: "4", done: visualDescriptionDone, current: `${visualModelName} descreve forma global, cor, textura e detalhes observáveis.` },
      { title: "Decisão Jev", number: "5", done: "Decisões por candidato", current: "Jev compara cada ficha com os significados da biblioteca." },
      { title: "Conferência", number: "✓", done: "Resultado disponível", current: "Validando marcações e preparando a tela de conferência." }
    ];

    const list = byId("analysis-steps");
    if (list) {
      renderAnalysisSteps(list, steps.map((step, index) => {
        const isSkipped = (index === 2 && skippedLayout) || (index === 3 && skippedVisualModel) || (index === 4 && skippedJev);
        const isCurrent = index === activeStep && !completed;
        const isComplete = completed || (index < activeStep && !isSkipped);
        const className = isCurrent ? "is-current" : isSkipped ? "is-skipped" : isComplete ? "is-complete" : "";
        const detail = isSkipped
          ? "Etapa não executada"
          : isCurrent && index === activeStep
            ? index === 1 && analysis.status === "inspecting"
              ? "Lendo páginas e geometrias"
              : index === 2 && (stageKey.includes("jev") || stageKey.includes("muse") || stageKey.includes("gemini"))
                ? stage
                : index === 3 && (stageKey.includes("muse") || stageKey.includes("gemini"))
                  ? stage
                  : index === 4 && stageKey.includes("jev")
                    ? stage
                    : step.current
            : isComplete
              ? step.done
              : "Aguardando etapa anterior";
        return { className, title: step.title, marker: isComplete ? "✓" : step.number, detail };
      }));
    }

    let narrative = "O PDF está na fila e será processado em segundo plano.";
    if (analysis.status === "inspecting") {
      narrative = "O leitor local está examinando as páginas e extraindo texto e geometria vetorial. A análise visual e a classificação do Jev entram depois que essa leitura terminar.";
    } else if (analysis.status === "detecting" && activeStep === 2) {
      narrative = `${visualModelName} está analisando a página inteira para separar plantas, legendas, detalhes e áreas informativas. ${stage}`;
    } else if (analysis.status === "detecting" && activeStep === 3) {
      narrative = `${visualModelName} está analisando os candidatos e montando descrições visuais estruturadas. ${stage}`;
    } else if (analysis.status === "detecting" && activeStep === 4) {
      narrative = `Jev está comparando as evidências descritas com os significados cadastrados na biblioteca. ${stage}`;
    } else if (analysis.status === "detecting") {
      narrative = `O sistema está localizando e organizando evidências visuais. ${stage}`;
    } else if (analysis.status === "validating") {
      narrative = "As decisões estão sendo organizadas em marcações revisáveis e no resultado da análise.";
    } else if (completed) {
      narrative = analysis.status === "approved" ? "A análise foi aprovada e os relatórios estão liberados." : "A conferência está pronta. Revise as marcações antes de aprovar.";
    } else if (analysis.status === "failed") {
      narrative = "A análise foi interrompida. Consulte o último estágio concluído e o detalhe do erro abaixo.";
    }

    const latest = events[events.length - 1];
    const latestAt = latest?.timestamp ? new Date(latest.timestamp).getTime() : (state.traceMeta?.lastEventAt ? new Date(state.traceMeta.lastEventAt).getTime() : 0);
    const startedEvent = events.find((event) => event.event === "analysis_started");
    const startedAt = startedEvent?.timestamp ? new Date(startedEvent.timestamp).getTime() : new Date(analysis.createdAt).getTime();
    const stageStartedAt = stageEvent?.timestamp ? new Date(stageEvent.timestamp).getTime() : startedAt;
    const clock = {
      status: analysis.status, stage, latestAt, startedAt, stageStartedAt,
      finishedActivity: processingStatuses.includes(analysis.status) ? "" : activityMessage(analysis)
    };
    const { workerActive } = progressClockView(clock);
    const sceneCaptions = {
      queued: "Na fila do worker",
      pdf: analysis.status === "inspecting" ? "Leitura local da prancha" : "Detecção de símbolos",
      context: "Preparando evidências",
      layout: `${visualModelName} delimitando áreas`,
      muse: `${visualModelName} descrevendo símbolos`,
      jev: "Jev comparando opções",
      review: "Preparando conferência",
      ready: "Pronto para conferir",
      failed: "Processamento interrompido"
    };
    const sceneCaption = workerActive
      ? sceneCaptions[phase]
      : processingStatuses.includes(analysis.status)
        ? `${sceneCaptions[phase]} · aguardando sinal`
        : sceneCaptions[phase];

    return { phase, narrative, clock, sceneCaption, running: processingStatuses.includes(analysis.status), workerActive };
  }

  // Textos que dependem do relógio: o polling pode levar segundos, então eles são recalculados localmente.
  function progressClockView(clock, now = Date.now()) {
    const running = processingStatuses.includes(clock.status);
    const completed = ["ready_for_review", "approved"].includes(clock.status);
    const signalAge = clock.latestAt ? Math.max(0, now - clock.latestAt) : null;
    const signal = running
      ? signalAge === null ? "Aguardando primeiro sinal" : signalAge < 35000 ? `Worker ativo · há ${formatShortDuration(signalAge)}` : `Último sinal · há ${formatShortDuration(signalAge)}`
      : completed ? "Etapas concluídas" : "Processamento encerrado";
    const elapsed = clock.startedAt ? formatShortDuration(now - clock.startedAt) : "—";
    const stageElapsed = clock.stageStartedAt ? formatShortDuration(now - clock.stageStartedAt) : "—";
    return {
      signal,
      elapsed,
      activity: running ? `${clock.stage} · etapa atual há ${stageElapsed}` : clock.finishedActivity,
      workerActive: running && signalAge !== null && signalAge < 35000
    };
  }

  function renderProgressClock() {
    if (!state.progressClock) return;
    const view = progressClockView(state.progressClock);
    for (const [id, text] of [["progress-elapsed", `Tempo de análise: ${view.elapsed}`], ["progress-activity", view.activity], ["progress-signal", view.signal]]) {
      const element = byId(id);
      if (element.textContent !== text) element.textContent = text;
    }
  }

  function syncProgressClockTimer(running) {
    if (running && !state.progressClockTimer) state.progressClockTimer = window.setInterval(() => { if (workScreen.hidden) syncProgressClockTimer(false); else renderProgressClock(); }, 250);
    if (!running && state.progressClockTimer) { clearInterval(state.progressClockTimer); state.progressClockTimer = null; }
  }

  function renderAnalysis() {
    const analysis = state.analysis; if (!analysis) return;
    const info = statusInfo(analysis.status);
    const processing = processingStatuses.includes(analysis.status);
    const failed = analysis.status === "failed";
    const complete = analysis.status === "ready_for_review" || analysis.status === "approved";
    const percent = complete ? 100 : Math.max(0, Math.min(99, Number(analysis.progressPercent) || 0));
    const progressCard = byId("progress-card");
    // Na primeira renderização de cada análise o texto entra direto; depois, mudanças ganham transição.
    const settled = progressCard.dataset.analysisId === String(state.analysisId);
    byId("analysis-name").textContent = analysis.name;
    swapText(byId("analysis-kicker"), failed ? "ANÁLISE ENCERRADA" : analysis.status === "approved" ? "ANÁLISE CONCLUÍDA" : analysis.status === "ready_for_review" ? "ANÁLISE PRONTA" : "ANÁLISE EM ANDAMENTO", { animate: settled });
    byId("analysis-file").textContent = `${analysis.originalFilename} · criada em ${new Date(analysis.createdAt).toLocaleString("pt-BR")}`;
    const badge = byId("analysis-status"); badge.className = `status-badge ${info[2]}`; swapText(badge, info[0], { animate: settled });
    swapText(byId("progress-stage"), analysis.progressStage, { animate: settled });
    byId("progress-bar").style.transform = `scaleX(${percent / 100})`;
    if (failed) { cancelAnimationFrame(state.percentFrame); byId("progress-percent").textContent = "Interrompida"; } else syncProgressPercent(percent);
    const progressView = analysisProgressView(analysis);
    const previousPhase = progressCard.dataset.progressPhase;
    progressCard.dataset.progressPhase = progressView.phase;
    if (settled && previousPhase !== progressView.phase) {
      progressCard.querySelector(".progress-illustration")?.animate(
        reducedMotion.matches
          ? [{ opacity: 0 }, { opacity: 1 }]
          : [{ opacity: 0, transform: "scale(0.92)" }, { opacity: 1, transform: "scale(1)" }],
        { duration: reducedMotion.matches ? 160 : 380, easing: motionEaseOut }
      );
    }
    progressCard.classList.toggle("is-running", progressView.workerActive);
    swapText(byId("progress-scene-caption"), progressView.sceneCaption, { animate: settled });
    swapText(byId("progress-help"), progressView.narrative, { animate: settled });
    swapText(byId("progress-live-state"), progressView.workerActive ? "WORKER ATIVO" : progressView.running ? "AGUARDANDO NOVO SINAL" : complete ? "ETAPAS CONCLUÍDAS" : failed ? "PROCESSAMENTO ENCERRADO" : "AGUARDANDO O WORKER", { animate: settled });
    state.progressClock = progressView.clock;
    renderProgressClock();
    syncProgressClockTimer(progressView.running);
    byId("progress-track").classList.toggle("is-active", progressView.workerActive);
    byId("trace-panel").classList.toggle("is-live", progressView.workerActive);
    progressCard.dataset.analysisId = String(state.analysisId);
    const traceNeedsAttention = state.traceEvents.some((event) => ["jev_skipped_no_visual_vectors", "jev_skipped_no_eligible_candidates", "jev_batch_failed", "jev_retry_batch_failed", "jev_page_failed", "queue_job_stalled"].includes(event.event));
    if (state.traceAutoOpenedForAnalysisId !== state.analysisId) {
      if (processing || traceNeedsAttention) byId("trace-panel").open = true;
      state.traceAutoOpenedForAnalysisId = state.analysisId;
    }
    byId("trace-summary").textContent = processing
      ? "Acompanhe as etapas, os lotes e a atividade do worker."
      : "Confira quais etapas e classificadores foram executados.";
    byId("progress-card").classList.toggle("is-stale", processing && !progressView.workerActive && Boolean(state.traceMeta?.lastEventAt));
    byId("progress-card").classList.toggle("is-failed", failed);
    byId("approve-button").hidden = !["ready_for_review"].includes(analysis.status);
    byId("continue-later-button").hidden = !state.analysisId || failed;
    byId("workspace").hidden = !["ready_for_review", "approved"].includes(analysis.status);
    byId("progress-card").hidden = analysis.status === "approved";
    const error = failureInfo(analysis.errorCode);
    byId("error-card").hidden = !failed;
    byId("analysis-error-title").textContent = error.title;
    byId("analysis-error").textContent = analysis.errorMessage || "Tente enviar o PDF novamente.";
    byId("analysis-error-help").textContent = error.help;
    byId("analysis-error-code").textContent = analysis.errorCode ? `Código interno: ${analysis.errorCode}` : "";
    byId("analysis-error-code").hidden = !analysis.errorCode;
    byId("retry-button").disabled = state.retryingAnalysis;
    byId("retry-button").textContent = state.retryingAnalysis ? "Preparando nova tentativa…" : "Reprocessar PDF preservado";
    if (failed) byId("analysis-error-help").textContent = "O PDF original foi preservado. Reprocesse esta análise sem enviá-lo novamente.";
    renderWarnings(); renderSummary(); renderResults();
  }

  function renderWarnings() {
    const warnings = state.analysis?.summary?.warnings || [];
    const panel = byId("warning-panel"); panel.hidden = warnings.length === 0;
    byId("warning-list").innerHTML = warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("");
  }

  function canRenameSheets() {
    if (!state.principal) return true;
    return Boolean(principalHas("analyses.review_own") || principalHas("analyses.review_team") || principalHas("analyses.review_all"));
  }

  function renderSheets() {
    byId("sheet-count").textContent = String(state.sheets.length);
    const list = byId("sheet-list");
    if (state.sheetRename) return;
    if (!state.sheets.length) { list.innerHTML = `<div class="sheet-empty">Nenhuma prancha foi preparada ainda.</div>`; return; }
    const editable = canRenameSheets();
    list.innerHTML = state.sheets.map((sheet) => {
      const label = sheet.name || `Prancha ${sheet.pageNumber}`;
      return `<div class="sheet-button ${sheet.id === state.currentSheetId ? "active" : ""}" data-sheet-id="${escapeAttr(sheet.id)}" role="button" tabindex="0"><span class="sheet-thumb"><img data-thumb="${escapeAttr(sheet.previewUrl)}" alt=""></span><span><strong class="sheet-name${editable ? " is-renamable" : ""}" title="${escapeAttr(editable ? `${label} (clique duas vezes para renomear)` : label)}">${escapeHtml(label)}</strong><small>Página ${sheet.pageNumber} · ${sheet.sheetType === "plan" ? "planta" : sheet.sheetType}</small></span></div>`;
    }).join("");
    list.querySelectorAll("img[data-thumb]").forEach((image) => loadImage(image, image.dataset.thumb));
  }

  function bindSheetList() {
    const list = byId("sheet-list");
    list.addEventListener("click", (event) => {
      if (event.target.closest(".sheet-name-input")) return;
      const card = event.target.closest(".sheet-button");
      if (card && card.dataset.sheetId !== state.currentSheetId) selectSheet(card.dataset.sheetId);
    });
    list.addEventListener("keydown", (event) => {
      if (event.target.closest(".sheet-name-input")) return;
      const card = event.target.closest(".sheet-button");
      if (card && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); if (card.dataset.sheetId !== state.currentSheetId) selectSheet(card.dataset.sheetId); }
    });
    list.addEventListener("dblclick", (event) => {
      const name = event.target.closest(".sheet-name.is-renamable");
      const card = name && name.closest(".sheet-button");
      if (!card || !canRenameSheets() || state.sheetRename) return;
      event.preventDefault();
      startSheetRename(card.dataset.sheetId, name);
    });
  }

  function startSheetRename(sheetId, nameElement) {
    const sheet = state.sheets.find((candidate) => candidate.id === sheetId);
    if (!sheet) return;
    const original = sheet.name || `Prancha ${sheet.pageNumber}`;
    const input = document.createElement("input");
    input.type = "text"; input.className = "sheet-name-input"; input.maxLength = 120; input.value = original;
    input.setAttribute("aria-label", "Nome da prancha"); input.title = original;
    state.sheetRename = { sheetId };
    nameElement.replaceWith(input);
    let finished = false;
    const finish = async (save) => {
      if (finished) return; finished = true;
      const next = input.value.trim();
      if (!save || !next || next === original) { state.sheetRename = null; if (input.isConnected) input.replaceWith(nameElement); return; }
      input.disabled = true;
      try {
        const result = await request(`/api/v1/analyses/${state.analysisId}/sheets/${encodeURIComponent(sheetId)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: next }) });
        const updated = result.sheet || {};
        const target = state.sheets.find((candidate) => candidate.id === sheetId);
        if (target) { target.name = updated.name || next; target.originalName = updated.originalName || target.originalName; target.renamed = Boolean(updated.renamed); }
        state.sheetRename = null;
        const finalName = target?.name || next;
        nameElement.textContent = finalName;
        nameElement.title = `${finalName} (clique duas vezes para renomear)`;
        if (input.isConnected) input.replaceWith(nameElement);
        if (state.currentSheetId === sheetId) byId("current-sheet-name").textContent = finalName;
      } catch (error) {
        state.sheetRename = null;
        if (input.isConnected) input.replaceWith(nameElement);
        showToast(error.message || "Não foi possível renomear a prancha.");
      }
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") { event.preventDefault(); void finish(true); }
      else if (event.key === "Escape") { event.preventDefault(); void finish(false); }
    });
    input.addEventListener("blur", () => { void finish(true); });
    input.addEventListener("click", (event) => event.stopPropagation());
    input.addEventListener("dblclick", (event) => event.stopPropagation());
    input.focus(); input.select();
  }

  async function loadImage(image, url) {
    try {
      image.src = url;
      if (image.decode) await image.decode().catch(() => undefined);
    } catch { image.removeAttribute("src"); }
  }

  function waitForLayout() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  }

  function selectSheet(sheetId) {
    state.currentSheetId = sheetId; state.selectedFindingId = null; state.selectedCandidateId = null; state.moveFindingId = null; state.addItemId = null; state.addNewSymbolDraft = null; state.resizeFindingId = null; state.resizeCandidateId = null; state.resizeDraft = null; state.resizeSession = null; clearViewerMode();
    updateActiveSheetCard(); renderViewer(); renderFindings();
  }

  function updateActiveSheetCard() {
    const cards = [...byId("sheet-list").querySelectorAll(".sheet-button")];
    if (cards.length !== state.sheets.length) { renderSheets(); return; }
    cards.forEach((card) => card.classList.toggle("active", card.dataset.sheetId === state.currentSheetId));
  }

  function currentSheet() { return state.sheets.find((sheet) => sheet.id === state.currentSheetId); }
  function currentFindings() { return state.findings.filter((finding) => finding.sheetId === state.currentSheetId); }
  function currentCandidates() { return state.candidates.filter((candidate) => candidate.sheetId === state.currentSheetId); }

  const zoomSteps = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15, 18, 22, 26, 30];
  const symbolCropZoomSteps = [1, 1.5, 2, 3, 4, 6, 8, 10, 12, 15, 18, 22, 26, 30];

  function viewerFitSize() {
    const stage = byId("viewer-stage");
    const image = byId("sheet-image");
    const stageStyle = window.getComputedStyle(stage);
    const gutter = parseFloat(stageStyle.getPropertyValue("--viewer-gutter")) || 22;
    const availableWidth = Math.max(1, stage.clientWidth - gutter * 2);
    const availableHeight = Math.max(1, stage.clientHeight - gutter * 2);
    const naturalWidth = image.naturalWidth || image.getBoundingClientRect().width || availableWidth;
    const naturalHeight = image.naturalHeight || image.getBoundingClientRect().height || availableHeight;
    const scale = Math.min(availableWidth / Math.max(1, naturalWidth), availableHeight / Math.max(1, naturalHeight));
    return {
      width: Math.max(1, Math.round(naturalWidth * scale)),
      height: Math.max(1, Math.round(naturalHeight * scale))
    };
  }

  function canvasSize() {
    const fit = viewerFitSize();
    return { width: Math.max(1, Math.round(fit.width * state.zoom)), height: Math.max(1, Math.round(fit.height * state.zoom)) };
  }

  function centeredPan(size) {
    const stage = byId("viewer-stage");
    return { x: (stage.clientWidth - size.width) / 2, y: (stage.clientHeight - size.height) / 2 };
  }

  function clampPan(pan, size) {
    const stage = byId("viewer-stage");
    const edge = 72;
    const centered = centeredPan(size);
    const x = size.width <= stage.clientWidth - edge * 2
      ? centered.x
      : Math.min(edge, Math.max(stage.clientWidth - size.width - edge, pan.x));
    const y = size.height <= stage.clientHeight - edge * 2
      ? centered.y
      : Math.min(edge, Math.max(stage.clientHeight - size.height - edge, pan.y));
    return { x, y };
  }

  function applyCanvasTransform() {
    const canvas = byId("viewer-canvas");
    if (!state.pan) return;
    canvas.style.transform = `translate3d(${Math.round(state.pan.x)}px, ${Math.round(state.pan.y)}px, 0)`;
  }

  function applyZoom() {
    const image = byId("sheet-image");
    const canvas = byId("viewer-canvas");
    if (image.hidden) {
      canvas.style.width = "0px";
      canvas.style.height = "0px";
      canvas.style.transform = "none";
      state.pan = null;
      byId("zoom-level").textContent = "Ajustar";
      byId("zoom-out").disabled = true;
      byId("zoom-in").disabled = true;
      byId("zoom-fit").disabled = true;
      return;
    }
    const fitted = state.zoom === 1;
    const size = canvasSize();
    state.pan = clampPan(fitted ? centeredPan(size) : (state.pan || centeredPan(size)), size);
    canvas.style.width = `${size.width}px`;
    canvas.style.height = `${size.height}px`;
    image.style.width = `${size.width}px`;
    image.style.height = `${size.height}px`;
    image.style.maxWidth = "none";
    image.style.maxHeight = "none";
    applyCanvasTransform();
    byId("zoom-level").textContent = fitted ? "Ajustar" : `${Math.round(state.zoom * 100)}%`;
    byId("zoom-out").disabled = fitted;
    byId("zoom-in").disabled = state.zoom >= zoomSteps[zoomSteps.length - 1];
    byId("zoom-fit").disabled = fitted;
    renderMarkers();
  }

  function zoomIndex() {
    const index = zoomSteps.indexOf(state.zoom);
    return index >= 0 ? index : 0;
  }

  function setZoom(value, pointer) {
    const nextIndex = zoomSteps.reduce((best, step, index) => Math.abs(step - value) < Math.abs(zoomSteps[best] - value) ? index : best, 0);
    const next = zoomSteps[nextIndex];
    if (next === state.zoom) return;
    const stage = byId("viewer-stage");
    const oldSize = canvasSize();
    const oldPan = state.pan || centeredPan(oldSize);
    const stageRect = stage.getBoundingClientRect();
    const viewportX = pointer && pointer.clientX >= stageRect.left && pointer.clientX <= stageRect.right
      ? pointer.clientX - stageRect.left
      : stage.clientWidth / 2;
    const viewportY = pointer && pointer.clientY >= stageRect.top && pointer.clientY <= stageRect.bottom
      ? pointer.clientY - stageRect.top
      : stage.clientHeight / 2;
    const anchorX = Math.max(0, Math.min(1, (viewportX - oldPan.x) / Math.max(1, oldSize.width)));
    const anchorY = Math.max(0, Math.min(1, (viewportY - oldPan.y) / Math.max(1, oldSize.height)));
    state.zoom = next;
    const newSize = canvasSize();
    state.pan = next === 1 ? null : clampPan({ x: viewportX - anchorX * newSize.width, y: viewportY - anchorY * newSize.height }, newSize);
    applyZoom();
  }

  function stepZoom(direction, pointer) {
    const nextIndex = Math.max(0, Math.min(zoomSteps.length - 1, zoomIndex() + direction));
    setZoom(zoomSteps[nextIndex], pointer);
  }

  async function renderViewer({ preserveView = false } = {}) {
    const sheet = currentSheet(); const image = byId("sheet-image"); const empty = byId("viewer-empty");
    if (!sheet) { image.hidden = true; empty.hidden = false; image.dataset.sheetId = ""; state.zoom = 1; state.pan = null; applyZoom(); byId("marker-layer").innerHTML = ""; return; }
    empty.hidden = true; image.hidden = false; byId("current-sheet-label").textContent = `PRANCHA ${sheet.pageNumber}`; byId("current-sheet-name").textContent = sheet.name || `Página ${sheet.pageNumber}`;
    const keepView = preserveView && image.dataset.sheetId === sheet.id;
    if (!keepView) { state.zoom = 1; state.pan = null; }
    applyZoom();
    await loadImage(image, sheet.previewUrl); image.dataset.sheetId = sheet.id; applyZoom(); await waitForLayout(); positionMarkerLayer();
  }

  function positionMarkerLayer() {
    const layer = byId("marker-layer"); const image = byId("sheet-image");
    if (image.hidden || image.getBoundingClientRect().width <= 0) return;
    // The layer is a child of the same canvas as the image. It therefore
    // shares the exact scroll/zoom geometry and never needs to be moved from
    // viewport coordinates back into the scroll container.
    layer.style.width = "100%";
    layer.style.height = "100%";
    layer.style.left = "0";
    layer.style.top = "0";
  }

  function setViewerMode(text, { resize = false } = {}) {
    byId("viewer-mode-text").textContent = text;
    byId("viewer-mode-actions").hidden = !resize;
    byId("viewer-mode").hidden = false;
    byId("viewer-stage").classList.toggle("placement-mode", !resize && Boolean(state.addItemId || state.addNewSymbolDraft || state.moveFindingId));
  }

  function clearViewerMode() {
    byId("viewer-mode").hidden = true;
    byId("viewer-mode-actions").hidden = true;
    byId("viewer-mode-text").textContent = "";
    state.addOccurrenceDraft = null;
    state.addNewSymbolDraft = null;
    byId("viewer-stage").classList.remove("placement-mode", "resizing", "selecting-occurrence");
  }

  function copyBbox(bbox) {
    return { x: Number(bbox.x), y: Number(bbox.y), width: Number(bbox.width), height: Number(bbox.height), coordinateSpace: "normalized" };
  }

  function imagePointFromEvent(event) {
    const image = byId("sheet-image");
    const rect = image.getBoundingClientRect();
    if (image.hidden || rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
    };
  }

  function bboxFromPoints(start, end) {
    return {
      x: Math.min(start.x, end.x),
      y: Math.min(start.y, end.y),
      width: Math.abs(end.x - start.x),
      height: Math.abs(end.y - start.y),
      coordinateSpace: "normalized"
    };
  }

  function pointOccurrenceBbox(point) {
    const rect = byId("sheet-image").getBoundingClientRect();
    const width = Math.min(.024, 28 / Math.max(1, rect.width));
    const height = Math.min(.024, 28 / Math.max(1, rect.height));
    return {
      x: Math.min(1 - width, Math.max(0, point.x - width / 2)),
      y: Math.min(1 - height, Math.max(0, point.y - height / 2)),
      width,
      height,
      coordinateSpace: "normalized"
    };
  }

  function eventIsInsideImage(event) {
    const image = byId("sheet-image");
    const rect = image.getBoundingClientRect();
    return !image.hidden && rect.width > 0 && rect.height > 0 &&
      event.clientX >= rect.left && event.clientX <= rect.right &&
      event.clientY >= rect.top && event.clientY <= rect.bottom;
  }

  function finishAddOccurrenceSelection(event, { canceled = false } = {}) {
    const draft = state.addOccurrenceDraft;
    if (!draft || draft.pointerId !== event.pointerId) return;
    const finalPoint = imagePointFromEvent(event);
    if (finalPoint) draft.end = finalPoint;
    viewerStage.releasePointerCapture?.(event.pointerId);
    viewerStage.classList.remove("selecting-occurrence");
    state.addOccurrenceDraft = null;
    renderMarkers();
    if (canceled || (!state.addItemId && !state.addNewSymbolDraft)) return;

    const drawnBox = bboxFromPoints(draft.start, draft.end);
    const minimumWidth = .0005;
    const minimumHeight = .0005;
    const bbox = draft.moved && drawnBox.width >= minimumWidth && drawnBox.height >= minimumHeight
      ? drawnBox
      : pointOccurrenceBbox(draft.start);
    void createManualOccurrence(bbox);
  }

  async function createManualOccurrence(bbox) {
    const itemId = state.addItemId;
    const newSymbol = state.addNewSymbolDraft;
    if ((!itemId && !newSymbol) || !state.currentSheetId) return;
    try {
      if (newSymbol) {
        const referenceImage = await cropImageBlob(byId("sheet-image"), bbox);
        const form = new FormData();
        form.set("name", newSymbol.name);
        form.set("category", newSymbol.category);
        form.set("description", newSymbol.description);
        form.set("unit", newSymbol.unit);
        form.set("measurementType", newSymbol.measurementType);
        form.set("aliases", JSON.stringify(newSymbol.aliases));
        form.set("changeNote", "Criado ao adicionar uma ocorrência manualmente");
        form.set("sheetId", state.currentSheetId);
        form.set("bbox", JSON.stringify(bbox));
        form.append("referenceImages", referenceImage, "referencia-do-item.png");
        const result = await request(`/api/v1/analyses/${state.analysisId}/manual-symbol-occurrences`, { method: "POST", body: form });
        state.addItemId = null;
        state.addNewSymbolDraft = null;
        state.moveFindingId = null;
        clearViewerMode();
        await reloadData();
        showToast((result.item?.name || newSymbol.name) + " foi salvo na biblioteca e adicionado à prancha.");
        return;
      }
      await request(`/api/v1/analyses/${state.analysisId}/findings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sheetId: state.currentSheetId, itemId, bbox })
      });
      state.addItemId = null;
      state.addNewSymbolDraft = null;
      state.moveFindingId = null;
      clearViewerMode();
      await reloadData();
      showToast("Ocorrência adicionada na área selecionada.");
    } catch (error) {
      showToast(error.message);
    }
  }

  function resizeBbox(startBbox, handle, point) {
    const minimum = .0005;
    let left = Math.max(0, Math.min(1, startBbox.x));
    let top = Math.max(0, Math.min(1, startBbox.y));
    let right = Math.max(left, Math.min(1, startBbox.x + startBbox.width));
    let bottom = Math.max(top, Math.min(1, startBbox.y + startBbox.height));
    if (right - left < minimum) right = Math.min(1, left + minimum);
    if (bottom - top < minimum) bottom = Math.min(1, top + minimum);
    if (handle.includes("w")) left = point.x;
    if (handle.includes("e")) right = point.x;
    if (handle.includes("n")) top = point.y;
    if (handle.includes("s")) bottom = point.y;
    if (handle.includes("w")) left = Math.max(0, Math.min(right - minimum, left));
    if (handle.includes("e")) right = Math.min(1, Math.max(left + minimum, right));
    if (handle.includes("n")) top = Math.max(0, Math.min(bottom - minimum, top));
    if (handle.includes("s")) bottom = Math.min(1, Math.max(top + minimum, bottom));
    return { x: left, y: top, width: right - left, height: bottom - top, coordinateSpace: "normalized" };
  }

  function resizeBboxStyle(bbox) {
    return `left:${bbox.x * 100}%;top:${bbox.y * 100}%;width:${bbox.width * 100}%;height:${bbox.height * 100}%`;
  }

  function updateResizeOverlay() {
    const overlay = byId("marker-layer").querySelector("[data-resize-overlay]");
    if (!overlay || !state.resizeDraft) return;
    const style = resizeBboxStyle(state.resizeDraft);
    const values = style.split(";");
    values.forEach((value) => {
      const [property, content] = value.split(":");
      if (property && content) overlay.style[property] = content;
    });
  }

  function startResizePointer(event) {
    event.preventDefault();
    event.stopPropagation();
    const finding = currentFindings().find((entry) => entry.id === state.resizeFindingId);
    const candidate = currentCandidates().find((entry) => entry.candidateId === state.resizeCandidateId);
    const bbox = finding?.bbox || candidate?.bbox;
    if (!bbox) return;
    const overlay = event.currentTarget.closest("[data-resize-overlay]");
    const overlayRect = overlay?.getBoundingClientRect();
    const handles = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
    const anchors = { nw: [0, 0], n: [.5, 0], ne: [1, 0], e: [1, .5], se: [1, 1], s: [.5, 1], sw: [0, 1], w: [0, .5] };
    const handle = overlayRect && handles.reduce((closest, candidate) => {
      const [anchorX, anchorY] = anchors[candidate];
      const distance = ((event.clientX - (overlayRect.left + overlayRect.width * anchorX)) ** 2) + ((event.clientY - (overlayRect.top + overlayRect.height * anchorY)) ** 2);
      return distance < closest.distance ? { name: candidate, distance } : closest;
    }, { name: event.currentTarget.dataset.resizeHandle, distance: Number.POSITIVE_INFINITY }).name;
    const startBbox = copyBbox(state.resizeDraft || bbox);
    state.resizeSession = { pointerId: event.pointerId, handle, startBbox, element: event.currentTarget };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    byId("viewer-stage").classList.add("resizing");
  }

  function markerGeometry(bbox, allowLarge, compact = false) {
    const centerX = Math.max(0, Math.min(1, bbox.x + bbox.width / 2));
    const centerY = Math.max(0, Math.min(1, bbox.y + bbox.height / 2));
    const isSuspiciouslyLarge = !allowLarge && (bbox.width > .12 || bbox.height > .12);
    if (isSuspiciouslyLarge) return { x: centerX - .007, y: centerY - .007, width: .014, height: .014 };
    const minimum = compact ? .0038 : .008;
    const width = Math.max(bbox.width, minimum);
    const height = Math.max(bbox.height, minimum);
    return {
      x: Math.max(0, Math.min(1 - width, centerX - width / 2)),
      y: Math.max(0, Math.min(1 - height, centerY - height / 2)),
      width,
      height
    };
  }

  function reviewMemberBbox(member) {
    const candidate = currentCandidates().find((entry) => entry.candidateId === member?.candidateId);
    return candidate?.bbox || member?.bbox || null;
  }

  function renderMarkers() {
    const layer = byId("marker-layer"); const findings = currentFindings(); const candidates = currentCandidates().filter((candidate) => candidate.status === "ambiguous" || candidate.status === "unclassified");
    positionMarkerLayer();
    const findingMarkers = findings.map((finding, index) => {
      const rawBox = finding.id === state.resizeFindingId && state.resizeDraft ? state.resizeDraft : finding.bbox;
      const isPoint = finding.evidence?.candidateKind !== "line_area" && finding.item?.measurementType !== "line_area";
      const box = markerGeometry(rawBox, !isPoint, isPoint && finding.id !== state.resizeFindingId);
      const resizing = finding.id === state.resizeFindingId ? "resizing" : "";
      return `<button class="marker ${finding.reviewStatus} ${resizing} ${finding.id === state.selectedFindingId ? "selected" : ""}" title="${escapeAttr(finding.item?.name || "Ocorrência")}" aria-label="${escapeAttr(finding.item?.name || `Ocorrência ${index + 1}`)}" data-finding-id="${escapeAttr(finding.id)}" style="left:${box.x * 100}%;top:${box.y * 100}%;width:${box.width * 100}%;height:${box.height * 100}%"></button>`;
    }).join("");
    const candidateMarkers = candidates.map((candidate, index) => {
      const rawBox = candidate.candidateId === state.resizeCandidateId && state.resizeDraft ? state.resizeDraft : candidate.bbox;
      const box = markerGeometry(rawBox, false, candidate.candidateId !== state.resizeCandidateId);
      const selected = candidate.candidateId === state.selectedCandidateId;
      const label = candidate.status === "ambiguous" ? "Classificação ambígua" : "Candidato não classificado";
      return `<button class="marker candidate-marker ${candidate.status} ${selected ? "selected" : ""}" title="${escapeAttr(label)}" aria-label="${escapeAttr(`${label} ${index + 1}`)}" data-candidate-id="${escapeAttr(candidate.candidateId)}" style="left:${box.x * 100}%;top:${box.y * 100}%;width:${box.width * 100}%;height:${box.height * 100}%"></button>`;
    }).join("");
    const groupMarkers = state.groupReviewMode ? currentReviewGroups().flatMap((group) => (group.members || []).map((member) => {
      const memberBbox = reviewMemberBbox(member);
      if (!memberBbox) return "";
      const box = markerGeometry(memberBbox, false, true);
      const statusClass = group.status === "confirmed" ? "accepted" : group.status === "not_item" ? "rejected" : "suggested";
      const excluded = group.groupId === state.selectedGroupId && document.querySelector(`[data-group-member="${CSS.escape(member.candidateId)}"]`)?.checked === false;
      return `<button class="marker group-marker ${statusClass} ${group.groupId === state.selectedGroupId && !excluded ? "selected" : ""} ${excluded ? "group-member-excluded" : ""} ${member.candidateId === state.selectedGroupMemberId ? "selected" : ""}" title="${escapeAttr(group.title)}${excluded ? " · será separado" : ""}" aria-label="Grupo ${escapeAttr(group.title)}${excluded ? ", será separado" : ""}" data-review-group-id="${escapeAttr(group.groupId)}" data-review-member-id="${escapeAttr(member.candidateId)}" style="left:${box.x * 100}%;top:${box.y * 100}%;width:${box.width * 100}%;height:${box.height * 100}%"></button>`;
    })).join("") : "";
    const resizeFinding = findings.find((finding) => finding.id === state.resizeFindingId);
    const resizeCandidate = candidates.find((candidate) => candidate.candidateId === state.resizeCandidateId);
    const resizeOverlay = (resizeFinding || resizeCandidate) && state.resizeDraft
      ? `<div class="resize-overlay" data-resize-overlay aria-label="Área da ocorrência em ajuste" style="${resizeBboxStyle(state.resizeDraft)}">${["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((handle) => `<button class="resize-handle ${handle}" type="button" data-resize-handle="${handle}" title="Ajustar ${handle}" aria-label="Ajustar alça ${handle}"></button>`).join("")}</div>`
      : "";
    const occurrenceDraft = state.addOccurrenceDraft;
    const occurrenceOverlay = occurrenceDraft?.moved
      ? `<div class="occurrence-draft-overlay" aria-hidden="true" style="${resizeBboxStyle(bboxFromPoints(occurrenceDraft.start, occurrenceDraft.end))}"></div>`
      : "";
    layer.innerHTML = `${findingMarkers}${candidateMarkers}${groupMarkers}${resizeOverlay}${occurrenceOverlay}`;
    layer.querySelectorAll(".marker:not(.candidate-marker)").forEach((marker) => marker.addEventListener("click", (event) => { event.stopPropagation(); beginResize(marker.dataset.findingId); document.querySelector(`[data-card-id="${CSS.escape(marker.dataset.findingId)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }));
    layer.querySelectorAll("[data-candidate-id]").forEach((marker) => marker.addEventListener("click", (event) => { event.stopPropagation(); state.selectedCandidateId = marker.dataset.candidateId; state.selectedFindingId = null; renderMarkers(); renderFindings(); document.querySelector(`[data-candidate-card-id="${CSS.escape(state.selectedCandidateId)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }));
    layer.querySelectorAll("[data-review-group-id]").forEach((marker) => marker.addEventListener("click", (event) => { event.stopPropagation(); state.selectedGroupId = marker.dataset.reviewGroupId; state.selectedGroupMemberId = marker.dataset.reviewMemberId; renderFindings(); renderMarkers(); }));
    layer.querySelectorAll("[data-resize-handle]").forEach((handle) => handle.addEventListener("pointerdown", startResizePointer));
  }

  function bindFindingList(list) {
    list.querySelectorAll(".finding-card:not(.candidate-card)").forEach((card) => card.addEventListener("click", (event) => { if (event.target.closest("button, select")) return; state.selectedFindingId = card.dataset.cardId; renderMarkers(); renderFindings(); }));
    list.querySelectorAll(".candidate-card").forEach((card) => card.addEventListener("click", (event) => { if (event.target.closest("button, select")) return; state.selectedCandidateId = card.dataset.candidateCardId; state.selectedFindingId = null; renderMarkers(); renderFindings(); }));
    list.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", (event) => { event.stopPropagation(); void updateFinding(button.dataset.findingId, button.dataset.action); }));
    list.querySelectorAll("[data-reclassify]").forEach((select) => select.addEventListener("change", (event) => { event.stopPropagation(); if (select.value) updateFinding(select.dataset.findingId, "reclassify", { itemId: select.value }); }));
    list.querySelectorAll("[data-candidate-action]").forEach((button) => button.addEventListener("click", (event) => { event.stopPropagation(); void updateCandidate(button.dataset.candidateId, button.dataset.candidateAction); }));
    list.querySelectorAll("[data-candidate-classify]").forEach((select) => select.addEventListener("change", (event) => {
      event.stopPropagation();
      if (!select.value) return;
      if (select.value === "__create_symbol__") {
        select.value = "";
        void openSymbolCreate(select.dataset.candidateId);
        return;
      }
      void updateCandidate(select.dataset.candidateId, "classify", select.value);
    }));
  }

  function renderFindings() {
    byId("review-mode-groups").classList.toggle("active", state.groupReviewMode);
    byId("review-mode-list").classList.toggle("active", !state.groupReviewMode);
    if (state.groupReviewMode) { renderGroupReview(); return; }
    byId("review-mode-switch").hidden = !state.groupReviewAvailable;
    byId("review-help").textContent = "Pendentes reúne somente ocorrências e candidatos que ainda precisam de uma decisão. Itens aceitos aparecem em Todas.";
    byId("group-review").hidden = true;
    byId("finding-list").hidden = false;
    byId("review-filter-row").hidden = false;
    const all = currentFindings();
    const pendingFindings = all.filter((finding) => finding.reviewStatus === "suggested");
    const autoApproved = all.filter((finding) => finding.reviewStatus === "accepted" && finding.evidence?.autoApproved);
    const pendingCandidates = currentCandidates().filter((candidate) => candidate.status === "ambiguous" || candidate.status === "unclassified");
    const activeFindings = all.filter((finding) => finding.reviewStatus !== "rejected");
    const pendingCount = pendingFindings.length + pendingCandidates.length;
    byId("finding-count").textContent = String(activeFindings.length);
    byId("pending-count").textContent = String(pendingCount);

    const sourceNames = { vector: "leitura vetorial", cv: "visão local", ocr: "OCR", jev: "Jev", muse: "Muse", gemini: "Gemini", manual: "inclusão manual" };
    const sourceCounts = new Map();
    activeFindings.forEach((finding) => sourceCounts.set(finding.source || "visual", (sourceCounts.get(finding.source || "visual") || 0) + 1));
    const sourceSummary = [...sourceCounts.entries()].map(([source, count]) => `${count} ${sourceNames[source] || source}`).join(", ");
    const breakdown = [];
    if (state.showAll) {
      if (activeFindings.length) breakdown.push(`${activeFindings.length} ocorrências ativas: ${sourceSummary}.`);
      if (autoApproved.length) breakdown.push(`${autoApproved.length} aceita(s) automaticamente.`);
      if (pendingCount) breakdown.push(`${pendingCount} item(ns) ainda precisam de decisão.`);
    } else {
      if (pendingFindings.length) breakdown.push(`${pendingFindings.length} ocorrência(s) aguardam conferência.`);
      if (pendingCandidates.length) breakdown.push(`${pendingCandidates.length} candidato(s) sem classificação segura também aguardam conferência.`);
    }
    const reviewBreakdown = byId("review-breakdown");
    reviewBreakdown.textContent = breakdown.join(" ");
    reviewBreakdown.hidden = breakdown.length === 0;

    const visibleFindings = state.showAll ? all : pendingFindings;
    const reviewedCandidates = state.showAll ? currentCandidates().filter((candidate) => candidate.status === "rejected") : [];
    const visible = [
      ...visibleFindings.map((finding) => ({ type: "finding", value: finding })),
      ...pendingCandidates.map((candidate) => ({ type: "candidate", value: candidate })),
      ...reviewedCandidates.map((candidate) => ({ type: "candidate", value: candidate }))
    ];
    const list = byId("finding-list");
    byId("finding-empty").hidden = visible.length !== 0;
    byId("finding-empty").querySelector("strong").textContent = state.showAll ? "Nenhuma ocorrência nesta prancha" : "Nenhuma ocorrência pendente";
    list.hidden = visible.length === 0;
    list.innerHTML = visible.map(({ type, value }) => type === "finding" ? findingCard(value) : candidateCard(value)).join("");
    bindFindingList(list);
  }

  function currentReviewGroups() {
    const sheet = currentSheet();
    const page = state.reviewGroups.find((entry) => Number(entry.pageNumber) === Number(sheet?.pageNumber));
    return page?.groups || [];
  }

  function renderGroupReview() {
    const groups = currentReviewGroups();
    const pending = groups.filter((group) => group.status === "pending");
    const selected = groups.find((group) => group.groupId === state.selectedGroupId && group.status === "pending") || pending[0];
    if (selected) {
      if (state.excludedGroupGroupId !== selected.groupId) { state.excludedGroupMembers = []; state.excludedGroupGroupId = selected.groupId; }
      state.selectedGroupId = selected.groupId;
    }
    const host = byId("group-review");
    byId("review-mode-groups").classList.toggle("active", true);
    byId("review-mode-list").classList.toggle("active", false);
    byId("review-mode-switch").hidden = !state.groupReviewAvailable;
    byId("review-help").textContent = "Decida por grupo: confirme o grupo inteiro ou desmarque o que não pertence.";
    byId("finding-list").hidden = true;
    byId("review-filter-row").hidden = true;
    byId("finding-empty").hidden = true;
    host.hidden = false;
    const openCount = groups.filter((group) => group.status === "pending").length;
    byId("finding-count").textContent = String(groups.length);
    byId("pending-count").textContent = String(openCount);
    renderHistory();
    if (!selected) {
      const totals = new Map();
      groups.filter((group) => group.status === "confirmed").forEach((group) => {
        const item = state.catalog.find((entry) => entry.id === group.resolvedItemId);
        if (item) totals.set(item.id, { name: item.name, count: (totals.get(item.id)?.count || 0) + (group.members?.length || 0) });
      });
      const totalRows = [...totals.values()].map((entry) => `<li><span>${escapeHtml(entry.name)}</span><strong>${entry.count}</strong></li>`).join("");
      host.innerHTML = `<div class="group-review-finished"><span class="empty-icon">✓</span><strong>Prancha fechada</strong><small>${escapeHtml(currentSheet()?.name || "Prancha")} · ${groups.filter((group) => group.status === "confirmed").length} grupos confirmados</small><div class="group-quantity"><h4>Quantitativo conferido</h4>${totalRows ? `<ul>${totalRows}</ul>` : "<p>Nenhum item confirmado nesta prancha.</p>"}</div></div>`;
      renderMarkers(); return;
    }
    const high = selected.confidence === "alta";
    const suggestions = (selected.suggestions || []).slice(0, 3);
    const representative = selected.members?.[0];
    const removedGroup = selected.kind === "removed";
    const removedCount = groups.filter((group) => group.kind === "removed" && group.status === "pending").length;
    const duplicateNote = state.lastGroupDuplicates?.count > 0 ? `<small class="group-duplicates-note">${state.lastGroupDuplicates.count} duplicata(s) resolvida(s)${state.lastGroupDuplicates.title ? ` no grupo ${escapeHtml(state.lastGroupDuplicates.title)}` : ""}</small>` : "";
    const membersMarkup = (selected.members || []).map((member, index) => `<div class="group-member ${selected.kind !== "removed" && state.excludedGroupMembers?.includes(member.candidateId) ? "is-excluded" : ""}" data-group-member-card="${escapeAttr(member.candidateId)}"><img src="${escapeAttr(member.cropUrl || "")}" alt="Recorte do membro ${index + 1}" loading="lazy" data-select-group-member="${escapeAttr(member.candidateId)}"><div class="group-member-controls"><label><input type="checkbox" data-group-member="${escapeAttr(member.candidateId)}" ${!state.excludedGroupMembers?.includes(member.candidateId) ? "checked" : ""}> Incluir</label><button type="button" class="group-separate-link" data-separate-member="${escapeAttr(member.candidateId)}" ${removedGroup ? "hidden" : ""}>separar</button></div>${!removedGroup && state.excludedGroupMembers?.includes(member.candidateId) ? `<small class="group-will-separate">será separado</small>` : ""}</div>`).join("");
    const choices = suggestions.map((suggestion, index) => `<button type="button" class="group-choice ${high && index === 0 ? "group-choice-high" : ""}" data-group-choice="${escapeAttr(suggestion.itemId)}">${high && index === 0 ? "Confirmar: " : ""}${escapeHtml(suggestion.name)}<small>${escapeHtml(suggestion.category || "")}</small></button>`).join("");
    host.innerHTML = `<div class="group-review-summary"><strong>${removedGroup ? `Itens separados (${removedCount})` : `${openCount} ${openCount === 1 ? "pergunta" : "perguntas"} para fechar esta prancha`}</strong><span>${groups.length - openCount}/${groups.length} concluídas</span></div><div class="group-review-progress"><span style="width:${groups.length ? ((groups.length-openCount)/groups.length)*100 : 100}%"></span></div><article class="group-review-card"><div class="group-review-heading"><div><span class="eyebrow">${removedGroup ? "ITEM SEPARADO" : high ? "SUGESTÃO FORTE" : "REVISÃO NECESSÁRIA"} · ${escapeHtml(selected.kind)}</span><h3>${escapeHtml(selected.title)}</h3></div><span class="confidence ${high ? "alta" : "baixa"}">${high ? "Alta" : "Baixa"}</span></div>${duplicateNote}<p class="group-review-help">${removedGroup ? "Este item foi separado de outro grupo e ainda precisa de uma decisão." : `${selected.members.length} ocorrências deste grupo. Desmarque membros que não pertencem a ele.`}</p>${representative?.cropUrl ? `<img class="group-representative" src="${escapeAttr(representative.cropUrl)}" alt="Recorte representativo do grupo">` : ""}<div class="group-members">${membersMarkup}</div><h4>Qual item representa este grupo?</h4><p class="group-double-click-hint">Duplo clique confirma</p><div class="group-choices">${choices}</div><label class="group-search-label">Buscar no catálogo<input id="group-catalog-search" type="search" placeholder="Digite o nome do item"></label><div id="group-catalog-results" class="group-catalog-results"></div><button type="button" class="group-not-item" data-group-choice="__not_item__">Não é item de incêndio</button><div class="group-review-actions">${high ? "" : `<button type="button" class="secondary-button" id="group-skip">Próximo (N)</button><button type="button" class="primary-button" id="group-confirm" disabled>Registrar decisão</button>`}</div></article>`;
    const choose = (id) => {
      host.querySelectorAll("[data-group-choice]").forEach((button) => button.classList.toggle("is-selected", button.dataset.groupChoice === id));
      host.dataset.choice = id;
      const confirm = byId("group-confirm"); if (confirm) confirm.disabled = false;
    };
    const bindItemOption = (button, itemId) => {
      button.addEventListener("click", () => choose(itemId));
      button.addEventListener("dblclick", (event) => {
        event.preventDefault();
        if (itemId !== "__not_item__") void decideGroup(selected, "confirm", itemId);
      });
    };
    host.querySelectorAll("[data-group-choice]").forEach((button) => bindItemOption(button, button.dataset.groupChoice));
    const search = byId("group-catalog-search");
    const fillCatalog = () => {
      const query = normalizeCatalogToken(search.value);
      const items = state.catalog.filter((item) => !query || normalizeCatalogToken(`${item.name} ${item.category}`).includes(query)).slice(0, 12);
      byId("group-catalog-results").innerHTML = items.map((item) => `<button type="button" data-group-choice="${escapeAttr(item.id)}" data-group-catalog="${escapeAttr(item.id)}">${escapeHtml(item.name)}<small>${escapeHtml(item.category || "")}</small></button>`).join("");
      byId("group-catalog-results").querySelectorAll("[data-group-catalog]").forEach((button) => bindItemOption(button, button.dataset.groupCatalog));
    };
    search.addEventListener("input", fillCatalog); fillCatalog();
    if (state.groupCreatedItemId) {
      const createdId = state.groupCreatedItemId;
      const createdName = state.groupCreatedItemName || state.catalog.find((item) => item.id === createdId)?.name || "";
      state.groupCreatedItemId = null;
      state.groupCreatedItemName = null;
      search.value = createdName;
      fillCatalog();
      choose(createdId);
    }
    host.querySelectorAll("[data-group-member]").forEach((checkbox) => checkbox.addEventListener("change", () => {
      const id = checkbox.dataset.groupMember;
      state.excludedGroupMembers = checkbox.checked ? state.excludedGroupMembers.filter((candidateId) => candidateId !== id) : [...new Set([...state.excludedGroupMembers, id])];
      host.querySelector(`[data-group-member-card="${CSS.escape(id)}"]`)?.classList.toggle("is-excluded", !checkbox.checked);
      let note = host.querySelector(`[data-will-separate="${CSS.escape(id)}"]`);
      if (!checkbox.checked && !note) { note = document.createElement("small"); note.dataset.willSeparate = id; note.className = "group-will-separate"; note.textContent = "será separado"; host.querySelector(`[data-group-member-card="${CSS.escape(id)}"]`)?.append(note); }
      if (checkbox.checked) note?.remove();
      renderMarkers();
    }));
    host.querySelectorAll("[data-separate-member]").forEach((button) => button.addEventListener("click", async (event) => {
      event.preventDefault(); event.stopPropagation();
      try {
        const payload = await request(`/api/v1/analyses/${state.analysisId}/review-groups/${encodeURIComponent(selected.groupId)}/members/${encodeURIComponent(button.dataset.separateMember)}/separate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
        const duplicateCount = resolvedDuplicateCount(payload, selected.groupId);
        if (duplicateCount) state.lastGroupDuplicates = { groupId: selected.groupId, title: selected.title, count: duplicateCount };
        state.excludedGroupMembers = state.excludedGroupMembers.filter((id) => id !== button.dataset.separateMember);
        await reloadData();
        showToast(`Item separado para conferência individual.${duplicateCount ? ` ${duplicateCount} duplicata(s) resolvida(s).` : ""}`);
      } catch (error) { showToast(error.status === 404 ? "A rota para separar membros ainda não está disponível no backend." : error.message); }
    }));
    host.querySelectorAll("[data-select-group-member]").forEach((image) => image.addEventListener("click", (event) => {
      event.preventDefault(); event.stopPropagation();
      const candidateId = image.dataset.selectGroupMember;
      state.selectedGroupMemberId = candidateId;
      renderMarkers();
      const member = selected.members.find((entry) => entry.candidateId === candidateId);
      beginResizeCandidate(candidateId, member);
    }));
    search.addEventListener("input", () => {
      const query = search.value.trim();
      const normalized = normalizeCatalogToken(query);
      const exists = state.catalog.some((item) => normalizeCatalogToken(`${item.name} ${item.category}`).includes(normalized));
      let action = host.querySelector("#group-create-catalog-item");
      if (query && !exists) {
        if (!action) { action = document.createElement("button"); action.type = "button"; action.id = "group-create-catalog-item"; action.className = "group-create-catalog-item"; action.addEventListener("click", () => {
          const member = selected.members.find((entry) => entry.candidateId === state.selectedGroupMemberId) || selected.members[0];
          if (!member || !state.candidates.some((entry) => entry.candidateId === member.candidateId)) { showToast("Não foi possível localizar um candidato para cadastrar o item."); return; }
          state.groupCatalogRegistration = true;
          void openSymbolCreate(member.candidateId).then(() => { if (state.symbolCreate) { byId("symbol-create-title").textContent = "Cadastrar novo item"; byId("symbol-create-name").value = query; } });
        }); byId("group-catalog-results").append(action); }
        action.textContent = `＋ Cadastrar novo item “${query}”`;
      } else action?.remove();
    });
    byId("group-confirm")?.addEventListener("click", () => { if (host.dataset.choice === "__not_item__") void decideGroup(selected, "not_item"); else if (host.dataset.choice) void decideGroup(selected, "confirm", host.dataset.choice); });
    byId("group-skip")?.addEventListener("click", nextReviewGroup);
    renderMarkers();
  }

  async function decideGroup(group, action, itemId) {
    const excludedCandidateIds = [...document.querySelectorAll("[data-group-member]:not(:checked)")].map((input) => input.dataset.groupMember);
    try {
      const payload = await request(`/api/v1/analyses/${state.analysisId}/review-groups/${encodeURIComponent(group.groupId)}/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...(itemId ? { itemId } : {}), excludedCandidateIds }) });
      const duplicateCount = resolvedDuplicateCount(payload, group.groupId);
      state.lastGroupDuplicates = duplicateCount > 0 ? { groupId: group.groupId, title: group.title, count: duplicateCount } : state.lastGroupDuplicates;
      state.excludedGroupMembers = [];
      state.excludedGroupGroupId = null;
      await reloadData();
      showToast(action === "not_item" ? "Grupo registrado como não relacionado a incêndio." : `Grupo confirmado e incluído na revisão.${duplicateCount > 0 ? ` ${duplicateCount} duplicata(s) resolvida(s).` : ""}`);
    } catch (error) { showToast(error.message || "Não foi possível registrar a decisão do grupo."); }
  }

  function resolvedDuplicateCount(payload, groupId) {
    const updatedGroup = payload?.pages?.flatMap((page) => page.groups || []).find((group) => group.groupId === groupId);
    const value = payload?.duplicatesResolved ?? payload?.duplicateCount ?? payload?.group?.duplicatesResolved ?? payload?.result?.duplicatesResolved ?? updatedGroup?.duplicatesResolved ?? payload?.duplicates?.length ?? 0;
    return Number(value) || 0;
  }

  function nextReviewGroup() {
    const pending = currentReviewGroups().filter((group) => group.status === "pending");
    const index = pending.findIndex((group) => group.groupId === state.selectedGroupId);
    state.selectedGroupId = pending[(index + 1) % pending.length]?.groupId || null;
    renderGroupReview();
  }

  async function undoGroupDecision() {
    try {
      await request(`/api/v1/analyses/${state.analysisId}/review-groups/undo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
      await reloadData(); showToast("Última decisão de grupo desfeita.");
    } catch (error) { showToast(error.message || "Não foi possível desfazer a decisão do grupo."); }
  }

  function showApprovalBlocker(error) {
    const details = error.details || {};
    const pending = details.pendingItems || details.pending || details.items || details.candidates || details.pendingCandidateIds || [];
    const entries = Array.isArray(pending) ? pending.map((entry) => typeof entry === "string" ? { candidateId: entry } : entry) : [];
    const groupIds = details.pendingGroupIds || [];
    const names = entries.map((entry) => entry.name || entry.title || entry.itemName || state.candidates.find((candidate) => candidate.candidateId === entry.candidateId)?.evidence?.anchorText || entry.candidateId).filter(Boolean);
    const panel = byId("review-sidebar");
    let notice = byId("approval-review-blocker");
    if (!notice) { notice = document.createElement("div"); notice.id = "approval-review-blocker"; notice.className = "approval-review-blocker"; panel.prepend(notice); }
    notice.innerHTML = `<strong>${escapeHtml(error.message || "Ainda há itens que precisam de conferência.")}</strong>${names.length ? `<ul>${names.map((name) => `<li>${escapeHtml(name)}</li>`).join("")}</ul>` : ""}<button type="button" class="secondary-button">Abrir pendência na conferência</button>`;
    notice.querySelector("button").addEventListener("click", () => {
      const candidateId = entries.find((entry) => entry.candidateId)?.candidateId;
      let targetGroup = state.reviewGroups.flatMap((page) => page.groups.map((group) => ({ page, group }))).find(({ group }) => groupIds.includes(group.groupId) || (candidateId && group.status === "pending" && group.members.some((member) => member.candidateId === candidateId)));
      if (!targetGroup) targetGroup = state.reviewGroups.flatMap((page) => page.groups.map((group) => ({ page, group }))).find(({ group }) => group.status === "pending");
      if (targetGroup) {
        const targetSheetId = state.sheets.find((sheet) => Number(sheet.pageNumber) === Number(targetGroup.page.pageNumber))?.id;
        if (targetSheetId && targetSheetId !== state.currentSheetId) selectSheet(targetSheetId);
      }
      const group = targetGroup?.group;
      if (group) { state.groupReviewMode = true; state.selectedGroupId = group.groupId; renderFindings(); }
      else {
        state.groupReviewMode = false; state.showAll = false; renderFindings();
        const candidate = candidateId && document.querySelector(`[data-candidate-card-id="${CSS.escape(candidateId)}"]`);
        candidate?.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      panel.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }

  function normalizeCatalogToken(value) {
    return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
  }

  function candidateCode(candidate) {
    const anchor = normalizeCatalogToken(candidate?.evidence?.anchorText).replace(/\s+/g, "");
    return /^(?:S|E)\d+$/.test(anchor) ? anchor : "";
  }

  function reviewCatalogItems(candidate) {
    const catalog = Array.isArray(state.catalog) ? state.catalog : [];
    const activeIds = new Set(state.analysis?.activeItemIds || []);
    const alternativeIds = new Set((candidate?.alternatives || []).map((alternative) => alternative.itemId).filter(Boolean));
    const code = candidateCode(candidate);
    const isProjectSign = (item) => item.category === "Sinalizações do projeto" || item.id.startsWith("sinalizacao_");
    const exactCodeItems = code
      ? catalog.filter((item) => item.id === `sinalizacao_${code.toLowerCase()}` || (item.aliases || []).some((alias) => normalizeCatalogToken(alias).replace(/\s+/g, "") === code))
      : [];
    const alternativeItems = catalog.filter((item) => alternativeIds.has(item.id));
    const activeItems = catalog.filter((item) => activeIds.has(item.id));
    const projectSignItems = catalog.filter(isProjectSign);
    const ordered = candidate
      ? [...exactCodeItems, ...alternativeItems, ...(code ? projectSignItems : []), ...activeItems, ...projectSignItems, ...catalog]
      : [...activeItems, ...projectSignItems, ...catalog];
    return [...new Map(ordered.map((item) => [item.id, item])).values()];
  }

  function catalogOptions(items, selectedId) {
    if (!items.length) return `<option value="" disabled>Catálogo IT4 indisponível</option>`;
    const groups = new Map();
    items.forEach((item) => {
      const group = item.category || "Outros itens";
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(item);
    });
    return [...groups.entries()].map(([group, groupItems]) => `<optgroup label="${escapeAttr(group)}">${groupItems.map((item) => `<option value="${escapeAttr(item.id)}" ${item.id === selectedId ? "selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}</optgroup>`).join("");
  }

  function visualEvidenceLine(evidence) {
    const details = [];
    const detectionMethods = {
      project_code: "rótulo de texto do PDF",
      safety_color: "componentes de cor do desenho",
      pdf_vector_geometry: "geometria vetorial do PDF"
    };
    if (detectionMethods[evidence?.detectionMethod]) details.push(`Detecção: ${detectionMethods[evidence.detectionMethod]}`);
    if (evidence?.shapeDescription) details.push(`Formato observado: ${evidence.shapeDescription}`);
    if (evidence?.expandedShapeDescription) details.push(`Geometria ampliada: ${evidence.expandedShapeDescription}`);
    const positions = { above: "acima", below: "abaixo", left: "à esquerda", right: "à direita" };
    const relations = Array.isArray(evidence?.spatialTextRelations)
      ? evidence.spatialTextRelations.map((relation) => `${positions[relation.position] || "próximo"}: ${relation.text} (${relation.source === "ocr" ? "OCR" : "PDF"})`).filter(Boolean)
      : [];
    if (relations.length) details.push(`Textos no recorte: ${relations.join(" · ")}`);
    const retryRelations = Array.isArray(evidence?.retrySpatialTextRelations)
      ? evidence.retrySpatialTextRelations.map((relation) => `${positions[relation.position] || "próximo"}: ${relation.text} (${relation.source === "ocr" ? "OCR" : "PDF"})`).filter(Boolean)
      : [];
    if (retryRelations.length) details.push(`Textos alinhados: ${retryRelations.join(" · ")}`);
    if (Array.isArray(evidence?.jevAttempts) && evidence.jevAttempts.length > 1) {
      details.push(`Melhor saída: tentativa ${evidence.jevSelectedAttempt || 1} de 2`);
    }
    return details.length ? `<small class="visual-evidence">${escapeHtml(details.join(". "))}</small>` : "";
  }

  function discardReasonText(code) {
    return ({
      not_security_item: "Não é um item de segurança",
      outside_plan_area: "Fora da área útil da planta",
      duplicate: "Item duplicado",
      detection_artifact: "Artefato ou detecção incorreta",
      wrong_class: "Classe sugerida incorreta",
      uncertain: "Não foi possível confirmar",
      other: "Outro motivo"
    })[code] || "Sem motivo informado";
  }

  function discardReasonMarkup(record) {
    if (!record.discardReasonCode && !record.discardReasonNote) return "";
    const label = record.discardReasonCode ? discardReasonText(record.discardReasonCode) : "Sem categoria";
    const note = record.discardReasonNote ? ` · ${escapeHtml(record.discardReasonNote)}` : "";
    return `<div class="discard-reason-note"><strong>Motivo registrado:</strong> ${escapeHtml(label)}${note}</div>`;
  }

  function findingCard(finding) {
    const status = finding.reviewStatus === "accepted" && finding.evidence?.autoApproved
      ? "Aprovada automaticamente · alta confiança"
      : finding.reviewStatus === "suggested" && finding.confidence === "alta" ? "Alta confiança · pronta para aprovação" : finding.reviewStatus === "suggested" ? "Precisa conferir" : finding.reviewStatus === "rejected" ? "Descartado" : finding.reviewStatus === "corrected" ? "Corrigido" : "Aceito";
    const choices = catalogOptions(reviewCatalogItems(), finding.itemId);
    const sourceLabel = ({ vector: "Leitura vetorial", "vector-legend": "Legenda vetorial", cv: "Visão local", ocr: "OCR", jev: "Jev", muse: "Muse", gemini: "Gemini", manual: "Adicionado manualmente" })[finding.source] || finding.source || "visual";
    const storedScore = [finding.evidence?.confidenceScore, finding.evidence?.rawScore]
      .find((value) => typeof value === "number" && Number.isFinite(value));
    const estimatedScore = storedScore === undefined && finding.confidence === "media"
      ? finding.source === "vector" ? 0.65 : finding.source === "ocr" ? 0.4 : undefined
      : undefined;
    const score = storedScore ?? estimatedScore;
    const scoreLabel = Number.isFinite(score) ? `${Number((Math.max(0, Math.min(1, score)) * 10).toFixed(1))}/10` : "";
    const confidenceScore = scoreLabel ? `<b class="confidence-score">${scoreLabel}</b>` : "";
    const confidenceTitle = Number.isFinite(score)
      ? `${estimatedScore !== undefined ? "Nota operacional estimada para este registro antigo" : "Nota operacional de apoio à classificação"}: ${scoreLabel}. Não representa taxa de acerto calibrada.`
      : "Não há nota numérica persistida para esta ocorrência.";
    return `<article class="finding-card ${finding.reviewStatus} ${finding.id === state.selectedFindingId ? "selected" : ""}" data-card-id="${escapeAttr(finding.id)}"><div class="finding-top"><div><strong>${escapeHtml(finding.item?.name || finding.itemId)}</strong><small>${escapeHtml(status)} · ${escapeHtml(sourceLabel)}</small></div><span class="confidence ${finding.confidence}" title="${escapeAttr(confidenceTitle)}"><span>${escapeHtml(finding.confidence)}</span>${confidenceScore}</span></div><div class="finding-reason">${escapeHtml(finding.evidence?.reason || "Sugestão encontrada na planta")}</div>${discardReasonMarkup(finding)}${visualEvidenceLine(finding.evidence)}<div class="finding-actions">${finding.reviewStatus !== "accepted" && finding.reviewStatus !== "corrected" ? `<button type="button" data-action="accept" data-finding-id="${escapeAttr(finding.id)}">✓ Aceitar</button>` : ""}${finding.reviewStatus !== "rejected" ? `<button type="button" class="reject-action" data-action="reject" data-finding-id="${escapeAttr(finding.id)}">× Descartar</button><button type="button" data-action="move" data-finding-id="${escapeAttr(finding.id)}">⌖ Corrigir posição</button><button type="button" data-action="resize" data-finding-id="${escapeAttr(finding.id)}">▣ Ajustar área</button>` : ""}<select class="reclassify-select" data-reclassify="true" data-finding-id="${escapeAttr(finding.id)}" aria-label="Reclassificar item"><option value="">Reclassificar item…</option>${choices}</select></div></article>`;
  }

  function candidateCard(candidate) {
    const ambiguous = candidate.status === "ambiguous";
    const rejected = candidate.status === "rejected";
    const alternatives = (candidate.alternatives || []).map((alternative) => alternative.item?.name || alternative.itemId).filter(Boolean);
    const choices = catalogOptions(reviewCatalogItems(candidate));
    const evidence = candidate.evidence || {};
    const jevAbstained = evidence.source === "jev"
      && (evidence.jevChoice === "manual_review" || /manual_review|revis[aã]o humana/i.test(evidence.reason || ""));
    const rawScore = [evidence.confidenceScore, ...(jevAbstained ? [] : [evidence.rawScore])]
      .find((value) => typeof value === "number" && Number.isFinite(value));
    const bestAlternative = candidate.alternatives?.[0];
    const alternativeReasonScore = bestAlternative?.reason?.match(/Jev probability\s+([0-9]*\.?[0-9]+)/i)?.[1];
    const alternativeScore = Number(bestAlternative?.probability ?? alternativeReasonScore);
    const score = rawScore ?? (Number.isFinite(alternativeScore) ? alternativeScore : undefined);
    const scoreLabel = typeof score === "number" && Number.isFinite(score) ? `${Number((Math.max(0, Math.min(1, score)) * 10).toFixed(1))}/10` : "";
    const confidence = typeof score === "number" && Number.isFinite(score)
      ? score >= 0.8 ? "alta" : score >= 0.5 ? "media" : "baixa"
      : bestAlternative?.confidence || "baixa";
    const confidenceTitle = scoreLabel
      ? `Apoio da opção IT4 mais provável: ${scoreLabel}. A confiança do Jev em pedir revisão não é confiança nesta classe; esta nota também não é taxa de acerto calibrada.`
      : `Faixa ${confidence}; este classificador não persistiu nota numérica para a classe. A confiança em pedir revisão não substitui esse valor.`;
    const suggestion = bestAlternative
      ? `Possível correspondência: ${escapeHtml(bestAlternative.item?.name || bestAlternative.itemId)}${scoreLabel ? ` · apoio ${scoreLabel}` : ""}.`
      : "Sem correspondência IT4 com apoio suficiente; escolha uma opção ou descarte.";
    const codeLabel = candidate.evidence?.anchorText ? `Rótulo próximo: ${candidate.evidence.anchorText}` : "Candidato detectado na planta";
    const candidateStatus = rejected ? "Candidato descartado" : ambiguous ? "Classificação ambígua" : "Candidato sem classificação";
    const reviewControls = rejected ? "" : `<div class="finding-actions"><select class="reclassify-select" data-candidate-classify="true" data-candidate-id="${escapeAttr(candidate.candidateId)}" aria-label="Escolher item para o candidato"><option value="">Escolher item…</option><option value="__create_symbol__">＋ Criar item a partir deste símbolo…</option>${choices}</select><button type="button" class="reject-action" data-candidate-action="reject" data-candidate-id="${escapeAttr(candidate.candidateId)}">Descartar</button></div>`;
    return `<article class="finding-card candidate-card ${rejected ? "rejected" : ambiguous ? "ambiguous" : "unclassified"} ${candidate.candidateId === state.selectedCandidateId ? "selected" : ""}" data-candidate-card-id="${escapeAttr(candidate.candidateId)}"><div class="finding-top"><div><strong>${candidateStatus}</strong><small>${escapeHtml(codeLabel)}</small></div><span class="confidence ${confidence}" title="${escapeAttr(confidenceTitle)}"><span>${confidence}</span>${scoreLabel ? `<b class="confidence-score">${scoreLabel}</b>` : ""}</span></div><div class="finding-reason">${suggestion}</div>${discardReasonMarkup(candidate)}${visualEvidenceLine(evidence)}${reviewControls}</article>`;
  }

  function resetResizeState() {
    state.resizeFindingId = null;
    state.resizeCandidateId = null;
    state.resizeDraft = null;
    state.resizeSession = null;
    byId("viewer-stage").classList.remove("resizing");
  }

  function beginResize(findingId) {
    const finding = currentFindings().find((entry) => entry.id === findingId);
    if (!finding) { showToast("Selecione uma ocorrência da prancha atual."); return; }
    state.selectedFindingId = findingId;
    state.moveFindingId = null;
    state.addItemId = null;
    state.addNewSymbolDraft = null;
    state.resizeFindingId = findingId;
    state.resizeCandidateId = null;
    state.resizeDraft = copyBbox(finding.bbox);
    state.resizeSession = null;
    setViewerMode("Arraste os cantos ou as bordas para ajustar a área", { resize: true });
    renderMarkers();
    renderFindings();
    showToast("Ajuste a caixa até ela cobrir somente o item. Depois salve a área.");
  }

  function beginResizeCandidate(candidateId, reviewMember) {
    const candidate = currentCandidates().find((entry) => entry.candidateId === candidateId);
    if (!candidate) { showToast("Não foi possível localizar o candidato desta prancha."); return; }
    const bbox = reviewMember ? reviewMemberBbox(reviewMember) : candidate.bbox;
    if (!bbox) { showToast("Não foi possível localizar a caixa deste membro."); return; }
    state.selectedGroupMemberId = candidateId;
    state.resizeFindingId = null;
    state.resizeCandidateId = candidateId;
    state.resizeDraft = copyBbox(bbox);
    state.resizeSession = null;
    state.moveFindingId = null;
    setViewerMode("Arraste as alças para ajustar a área do candidato", { resize: true });
    renderMarkers();
    renderFindings();
  }

  async function saveResize() {
    const findingId = state.resizeFindingId;
    const candidateId = state.resizeCandidateId;
    const bbox = state.resizeDraft && copyBbox(state.resizeDraft);
    if ((!findingId && !candidateId) || !bbox) return;
    const button = byId("save-resize-button");
    button.disabled = true;
    try {
      if (candidateId) {
        await request(`/api/v1/analyses/${state.analysisId}/candidates/${encodeURIComponent(candidateId)}/bbox`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ bbox: { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height } }) });
      } else await request(`/api/v1/analyses/${state.analysisId}/findings/${findingId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "resize", bbox }) });
      resetResizeState();
      clearViewerMode();
      await reloadData();
      showToast("Área da ocorrência ajustada.");
    } catch (error) {
      showToast(candidateId && error.status === 404 ? "A rota para ajustar a caixa do candidato ainda não está disponível no backend." : error.message);
    } finally {
      button.disabled = false;
    }
  }

  function cancelResize() {
    if (!state.resizeFindingId && !state.resizeCandidateId) return;
    resetResizeState();
    clearViewerMode();
    renderMarkers();
    renderFindings();
    showToast("Ajuste da área cancelado.");
  }

  async function updateFinding(findingId, action, extra = {}) {
    if (action === "resize") { beginResize(findingId); return; }
    if (state.resizeFindingId || state.resizeCandidateId) { resetResizeState(); clearViewerMode(); }
    if (action === "move") { state.moveFindingId = findingId; setViewerMode("Clique na posição correta na planta"); showToast("Agora clique na posição correta da ocorrência."); return; }
    try {
      const discard = action === "reject" ? await askDiscardReason() : {};
      if (discard === null) return;
      await request(`/api/v1/analyses/${state.analysisId}/findings/${findingId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...extra, ...discard }) });
      await reloadData();
      showToast(action === "reject" ? "Ocorrência descartada e registrada no histórico." : "Ocorrência atualizada.");
    } catch (error) { showToast(error.message); }
  }

  async function updateCandidate(candidateId, action, itemId) {
    try {
      const discard = action === "reject" ? await askDiscardReason() : {};
      if (discard === null) return;
      await request(`/api/v1/analyses/${state.analysisId}/candidates/${encodeURIComponent(candidateId)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...(itemId ? { itemId } : {}), ...discard }) });
      state.selectedCandidateId = null;
      await reloadData();
      showToast(action === "reject" ? "Candidato descartado e registrado no histórico." : "Candidato classificado e incluído na revisão.");
    } catch (error) { showToast(error.message); }
  }

  function askDiscardReason() {
    return new Promise((resolve) => {
      state.discardReasonResolver = resolve;
      byId("discard-reason").value = "";
      byId("discard-note").value = "";
      byId("discard-dialog").showModal();
    });
  }

  function settleDiscardReason(value) {
    const resolve = state.discardReasonResolver;
    state.discardReasonResolver = null;
    if (resolve) resolve(value);
  }

  function boundedUnit(value) { return Math.max(0, Math.min(1, value)); }

  function initialSymbolCrop(candidate) {
    const source = candidate.bbox || { x: 0.45, y: 0.45, width: 0.1, height: 0.1 };
    const width = Math.min(.35, Math.max(.012, source.width * 1.8));
    const height = Math.min(.35, Math.max(.012, source.height * 1.8));
    const centerX = source.x + source.width / 2;
    const centerY = source.y + source.height / 2;
    const x = Math.max(0, Math.min(1 - width, centerX - width / 2));
    const y = Math.max(0, Math.min(1 - height, centerY - height / 2));
    return {
      x,
      y,
      width,
      height,
      coordinateSpace: "normalized"
    };
  }

  function cropEditorFitScale() {
    const editor = state.symbolCreate;
    const stage = byId("symbol-crop-stage");
    if (!editor?.image?.naturalWidth || !stage) return 1;
    if (editor.fitScale) return editor.fitScale;
    editor.fitScale = Math.min(
      Math.max(1, stage.clientWidth - 28) / editor.image.naturalWidth,
      Math.max(1, stage.clientHeight - 28) / editor.image.naturalHeight
    );
    return editor.fitScale;
  }

  function drawSymbolCropPreview() {
    const editor = state.symbolCreate;
    const canvas = byId("symbol-crop-preview");
    if (!editor?.image?.naturalWidth || !canvas) return;
    const pixelRatio = window.devicePixelRatio || 1;
    canvas.width = Math.round(280 * pixelRatio);
    canvas.height = Math.round(180 * pixelRatio);
    const context = canvas.getContext("2d");
    if (!context) return;
    context.fillStyle = "#f5f7fa";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const box = editor.bbox;
    const sx = Math.max(0, Math.floor(box.x * editor.image.naturalWidth));
    const sy = Math.max(0, Math.floor(box.y * editor.image.naturalHeight));
    const sw = Math.min(editor.image.naturalWidth - sx, Math.max(1, Math.ceil(box.width * editor.image.naturalWidth)));
    const sh = Math.min(editor.image.naturalHeight - sy, Math.max(1, Math.ceil(box.height * editor.image.naturalHeight)));
    const inset = 8 * pixelRatio;
    const scale = Math.min((canvas.width - inset * 2) / sw, (canvas.height - inset * 2) / sh);
    const width = sw * scale;
    const height = sh * scale;
    context.drawImage(editor.image, sx, sy, sw, sh, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
    byId("symbol-crop-size").textContent = `Recorte de ${sw} × ${sh} px da prancha.`;
  }

  function scheduleSymbolCropPreview() {
    const editor = state.symbolCreate;
    if (!editor || editor.previewFrame) return;
    editor.previewFrame = requestAnimationFrame(() => {
      editor.previewFrame = 0;
      if (state.symbolCreate === editor) drawSymbolCropPreview();
    });
  }

  function renderSymbolCrop({ centerSelection = false } = {}) {
    const editor = state.symbolCreate;
    if (!editor?.image?.naturalWidth) return;
    const stage = byId("symbol-crop-stage");
    const wrapper = byId("symbol-crop-page-wrap");
    const image = byId("symbol-crop-page");
    const selection = byId("symbol-crop-selection");
    const fitScale = cropEditorFitScale();
    const scale = fitScale * editor.zoom;
    const width = Math.max(1, Math.round(editor.image.naturalWidth * scale));
    const height = Math.max(1, Math.round(editor.image.naturalHeight * scale));
    editor.renderWidth = width;
    editor.renderHeight = height;
    wrapper.style.width = `${width}px`;
    wrapper.style.height = `${height}px`;
    wrapper.style.minWidth = `${Math.max(width, stage.clientWidth)}px`;
    image.style.width = `${width}px`;
    image.style.height = `${height}px`;
    selection.style.left = `${editor.bbox.x * width}px`;
    selection.style.top = `${editor.bbox.y * height}px`;
    selection.style.width = `${editor.bbox.width * width}px`;
    selection.style.height = `${editor.bbox.height * height}px`;
    byId("symbol-crop-zoom-level").textContent = `${editor.zoom}×`;
    scheduleSymbolCropPreview();
    if (centerSelection) {
      requestAnimationFrame(() => {
        if (state.symbolCreate !== editor) return;
        const centerX = (editor.bbox.x + editor.bbox.width / 2) * width;
        const centerY = (editor.bbox.y + editor.bbox.height / 2) * height;
        stage.scrollLeft = Math.max(0, centerX - stage.clientWidth / 2);
        stage.scrollTop = Math.max(0, centerY - stage.clientHeight / 2);
      });
    }
  }

  function zoomSymbolCropAtCursor(nextZoom, clientX, clientY) {
    const editor = state.symbolCreate;
    if (!editor?.image?.naturalWidth) return;
    const stage = byId("symbol-crop-stage");
    const rect = stage.getBoundingClientRect();
    const localX = clientX - rect.left - stage.clientLeft;
    const localY = clientY - rect.top - stage.clientTop;
    const pageX = boundedUnit((stage.scrollLeft + localX) / editor.renderWidth);
    const pageY = boundedUnit((stage.scrollTop + localY) / editor.renderHeight);
    editor.zoom = nextZoom;
    renderSymbolCrop();
    requestAnimationFrame(() => {
      if (state.symbolCreate !== editor) return;
      stage.scrollLeft = pageX * editor.renderWidth - localX;
      stage.scrollTop = pageY * editor.renderHeight - localY;
    });
  }

  function setSymbolCreateStep(step) {
    byId("symbol-create-area-step").hidden = step !== "area";
    byId("symbol-create-fields-step").hidden = step !== "fields";
    if (step === "fields") requestAnimationFrame(() => byId("symbol-create-name").focus());
  }

  function showSymbolCreateError(message) {
    const error = byId("symbol-create-error");
    error.textContent = message;
    error.hidden = !message;
  }

  async function openSymbolCreate(candidateId) {
    const candidate = state.candidates.find((entry) => entry.candidateId === candidateId);
    if (!candidate || !["ambiguous", "unclassified"].includes(candidate.status)) {
      showToast("Este candidato já não está pendente de classificação.");
      return;
    }
    const sheet = state.sheets.find((entry) => entry.id === candidate.sheetId);
    if (!sheet) { showToast("Não foi possível localizar a prancha deste candidato."); return; }
    closeSymbolCreateState();
    const image = byId("symbol-crop-page");
    const editor = { candidate, sheet, bbox: initialSymbolCrop(candidate), zoom: 3, image: null, objectUrl: null, gesture: null };
    state.symbolCreate = editor;
    state.selectedCandidateId = candidateId;
    byId("symbol-create-title").textContent = "Cadastrar item a partir do símbolo";
    const anchor = candidate.evidence?.anchorText ? ` · rótulo próximo: ${candidate.evidence.anchorText}` : "";
    byId("symbol-create-context").textContent = `${sheet.name || `Prancha ${sheet.pageNumber}`} · página ${sheet.pageNumber}${anchor}`;
    byId("symbol-create-form").reset();
    byId("symbol-create-unit").value = "un";
    byId("symbol-create-measurement").value = "point";
    byId("symbol-create-draft-status").textContent = "Confira e corrija todas as sugestões antes de salvar.";
    showSymbolCreateError("");
    setSymbolCreateStep("area");
    const categories = [...new Set(state.catalog.map((item) => item.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR"));
    byId("symbol-create-categories").innerHTML = categories.map((category) => `<option value="${escapeAttr(category)}"></option>`).join("");
    byId("symbol-create-read-image").disabled = true;
    byId("symbol-create-manual").disabled = true;
    byId("symbol-create-dialog").showModal();
    try {
      const response = await fetch(sheet.previewUrl, { headers: authHeaders() });
      if (response.status === 401) {
        redirectToLogin();
        return;
      }
      if (!response.ok) throw new Error("Não foi possível carregar a prancha para ajustar o recorte.");
      const blob = await response.blob();
      if (state.symbolCreate !== editor) return;
      editor.objectUrl = URL.createObjectURL(blob);
      image.src = editor.objectUrl;
      await (image.decode ? image.decode() : new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; }));
      if (state.symbolCreate !== editor) return;
      editor.image = image;
      await waitForLayout();
      renderSymbolCrop({ centerSelection: true });
      byId("symbol-create-read-image").disabled = false;
      byId("symbol-create-manual").disabled = false;
    } catch (error) {
      if (state.symbolCreate !== editor) return;
      showSymbolCreateError(error.message || "Não foi possível carregar a prancha.");
    }
  }

  function closeSymbolCreateState() {
    const editor = state.symbolCreate;
    if (editor?.previewFrame) cancelAnimationFrame(editor.previewFrame);
    if (editor?.objectUrl) URL.revokeObjectURL(editor.objectUrl);
    state.symbolCreate = null;
    const image = byId("symbol-crop-page");
    if (image) image.removeAttribute("src");
    const form = byId("symbol-create-form");
    if (form) form.reset();
  }

  function updateSymbolCropFromGesture(event) {
    const editor = state.symbolCreate;
    const gesture = editor?.gesture;
    if (!editor || !gesture || gesture.pointerId !== event.pointerId) return;
    const dx = (event.clientX - gesture.clientX) / editor.renderWidth;
    const dy = (event.clientY - gesture.clientY) / editor.renderHeight;
    const box = { ...gesture.bbox };
    const minWidth = Math.min(.004, 10 / editor.renderWidth);
    const minHeight = Math.min(.004, 10 / editor.renderHeight);
    if (!gesture.handle) {
      box.x = Math.min(1 - box.width, Math.max(0, box.x + dx));
      box.y = Math.min(1 - box.height, Math.max(0, box.y + dy));
    } else {
      let left = box.x; let right = box.x + box.width;
      let top = box.y; let bottom = box.y + box.height;
      if (gesture.handle.includes("w")) left = Math.max(0, Math.min(right - minWidth, left + dx));
      if (gesture.handle.includes("e")) right = Math.min(1, Math.max(left + minWidth, right + dx));
      if (gesture.handle.includes("n")) top = Math.max(0, Math.min(bottom - minHeight, top + dy));
      if (gesture.handle.includes("s")) bottom = Math.min(1, Math.max(top + minHeight, bottom + dy));
      box.x = left; box.y = top; box.width = right - left; box.height = bottom - top;
    }
    editor.bbox = { ...box, coordinateSpace: "normalized" };
    renderSymbolCrop();
    event.preventDefault();
  }

  function cropBlob() {
    const editor = state.symbolCreate;
    if (!editor?.image?.naturalWidth) return Promise.reject(new Error("A prancha ainda não está pronta para recorte."));
    return cropImageBlob(editor.image, editor.bbox);
  }

  function cropImageBlob(image, box) {
    if (!image?.naturalWidth || !image?.naturalHeight) return Promise.reject(new Error("A prancha ainda não está pronta para recorte."));
    const sx = Math.max(0, Math.floor(box.x * image.naturalWidth));
    const sy = Math.max(0, Math.floor(box.y * image.naturalHeight));
    const sw = Math.max(1, Math.min(image.naturalWidth - sx, Math.ceil(box.width * image.naturalWidth)));
    const sh = Math.max(1, Math.min(image.naturalHeight - sy, Math.ceil(box.height * image.naturalHeight)));
    let outputScale = Math.min(1, 1400 / Math.max(sw, sh));
    const createBlob = (scale) => new Promise((resolve, reject) => {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(sw * scale));
      canvas.height = Math.max(1, Math.round(sh * scale));
      const context = canvas.getContext("2d");
      if (!context) { reject(new Error("Não foi possível preparar o recorte.")); return; }
      context.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("Não foi possível gerar a imagem do símbolo.")), "image/png");
    });
    return (async () => {
      let blob = await createBlob(outputScale);
      while (blob.size > 1_900_000 && outputScale > .18) {
        outputScale *= .78;
        blob = await createBlob(outputScale);
      }
      if (blob.size > 2 * 1024 * 1024) throw new Error("O recorte ficou grande demais. Reduza a área selecionada e tente novamente.");
      return blob;
    })();
  }

  function symbolCreateVisualLines(value) {
    return String(value || "").split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
  }

  function symbolCreateVisualProfile() {
    const editor = state.symbolCreate;
    const globalLines = symbolCreateVisualLines(byId("symbol-create-global").value);
    const previous = editor?.visualProfile || {};
    return {
      schemaVersion: "planvision.visual-description.v1",
      source: "human_reviewed",
      globalForm: { silhouette: globalLines[0] || "", composition: globalLines.slice(1) },
      appearance: {
        colors: symbolCreateVisualLines(byId("symbol-create-colors").value),
        fillAndTexture: symbolCreateVisualLines(byId("symbol-create-appearance").value),
        lineStyle: byId("symbol-create-line-style").value.trim()
      },
      specificFeatures: symbolCreateVisualLines(byId("symbol-create-details").value),
      notObserved: Array.isArray(previous.notObserved) ? previous.notObserved : [],
      observationConfidence: previous.observationConfidence || undefined
    };
  }

  function symbolCreateVisualSummary(profile) {
    const sections = [];
    const global = [profile.globalForm.silhouette, ...profile.globalForm.composition].filter(Boolean);
    if (global.length) sections.push(`Grandes formas: ${global.join("; ")}`);
    const appearance = [
      ...profile.appearance.colors.map((color) => `cor ${color}`),
      ...profile.appearance.fillAndTexture,
      profile.appearance.lineStyle
    ].filter(Boolean);
    if (appearance.length) sections.push(`Cores e texturas: ${appearance.join("; ")}`);
    if (profile.specificFeatures.length) sections.push(`Formas específicas: ${profile.specificFeatures.join("; ")}`);
    if (profile.notObserved.length) sections.push(`Não observado: ${profile.notObserved.join("; ")}`);
    return sections.join(". ").slice(0, 4_000);
  }

  function fillSymbolCreateVisualProfile(profile, fallback = "") {
    if (!profile) {
      if (fallback && !byId("symbol-create-details").value.trim()) byId("symbol-create-details").value = fallback;
      return;
    }
    const fields = [
      ["symbol-create-global", [profile.globalForm?.silhouette, ...(profile.globalForm?.composition || [])].filter(Boolean).join("\n")],
      ["symbol-create-colors", (profile.appearance?.colors || []).join("\n")],
      ["symbol-create-appearance", (profile.appearance?.fillAndTexture || []).join("\n")],
      ["symbol-create-line-style", profile.appearance?.lineStyle || ""],
      ["symbol-create-details", (profile.specificFeatures || []).join("\n") || fallback]
    ];
    fields.forEach(([id, value]) => {
      const field = byId(id);
      if (!field.value.trim() && typeof value === "string" && value.trim()) field.value = value.trim();
    });
  }

  async function draftSymbolFromCrop() {
    const editor = state.symbolCreate;
    if (!editor) return;
    const button = byId("symbol-create-read-image");
    button.disabled = true;
    button.textContent = "Lendo o recorte…";
    showSymbolCreateError("");
    try {
      const imageBlob = await cropBlob();
      const form = new FormData();
      form.append("referenceImage", imageBlob, "simbolo-da-planta.png");
      const payload = await request(`/api/v1/analyses/${state.analysisId}/candidates/${encodeURIComponent(editor.candidate.candidateId)}/symbol-image-draft`, { method: "POST", body: form });
      if (state.symbolCreate !== editor) return;
      const draft = payload.draft || {};
      editor.visualProfile = draft.visualProfile || null;
      const fields = [
        ["symbol-create-name", draft.name],
        ["symbol-create-category", draft.category],
        ["symbol-create-description", draft.description],
        ["symbol-create-aliases", Array.isArray(draft.aliases) ? draft.aliases.join(", ") : ""]
      ];
      let suggested = 0;
      fields.forEach(([id, value]) => {
        const field = byId(id);
        if (!field.value.trim() && typeof value === "string" && value.trim()) { field.value = value.trim(); suggested += 1; }
      });
      fillSymbolCreateVisualProfile(draft.visualProfile, draft.visualDescription || "");
      if (draft.visualProfile || draft.visualDescription) suggested += 1;
      byId("symbol-create-draft-status").textContent = suggested
        ? `A IA sugeriu ${suggested} campo(s). Revise e complete o que estiver faltando.`
        : "A IA não encontrou campos confiáveis para preencher. Complete o rascunho manualmente.";
      setSymbolCreateStep("fields");
    } catch (error) {
      showSymbolCreateError(`${error.message || "A leitura por IA falhou."} Você ainda pode preencher os campos manualmente.`);
      byId("symbol-create-draft-status").textContent = "A sugestão não foi gerada; os campos podem ser preenchidos manualmente.";
      setSymbolCreateStep("fields");
    } finally {
      if (state.symbolCreate === editor) {
        button.disabled = false;
        button.innerHTML = "Ler recorte e sugerir campos <span aria-hidden=\"true\">→</span>";
      }
    }
  }

  async function saveSymbolAndClassifyCandidate(event) {
    event.preventDefault();
    const editor = state.symbolCreate;
    if (!editor) return;
    const button = byId("symbol-create-save");
    button.disabled = true;
    button.textContent = "Salvando item e ocorrência…";
    showSymbolCreateError("");
    try {
      const imageBlob = await cropBlob();
      const form = new FormData(byId("symbol-create-form"));
      const visualProfile = symbolCreateVisualProfile();
      form.set("visualProfile", JSON.stringify(visualProfile));
      form.set("visualDescription", symbolCreateVisualSummary(visualProfile));
      form.set("aliases", JSON.stringify(String(form.get("aliases") || "").split(/[\n,;]/).map((value) => value.trim()).filter(Boolean)));
      form.set("measurementType", byId("symbol-create-measurement").value);
      form.set("changeNote", "Criado durante a conferência de uma planta");
      form.set("bbox", JSON.stringify(editor.bbox));
      form.append("referenceImages", imageBlob, "simbolo-da-planta.png");
      const result = await request(`/api/v1/analyses/${state.analysisId}/candidates/${encodeURIComponent(editor.candidate.candidateId)}/create-symbol`, { method: "POST", body: form });
      const itemName = result.item?.name || byId("symbol-create-name").value.trim();
      if (state.groupCatalogRegistration && result.item?.id) { state.groupCreatedItemId = result.item.id; state.groupCreatedItemName = result.item.name || itemName; }
      state.groupCatalogRegistration = false;
      byId("symbol-create-dialog").close();
      state.selectedCandidateId = null;
      await reloadData();
      showToast(`${itemName} foi salvo na biblioteca v1 e vinculado à ocorrência.`);
    } catch (error) {
      state.groupCatalogRegistration = false;
      showSymbolCreateError(error.message || "Não foi possível salvar o item.");
    } finally {
      if (state.symbolCreate === editor) {
        button.disabled = false;
        button.textContent = "Salvar item e ocorrência";
      }
    }
  }

  async function reloadData() {
    const [analysisPayload, catalogPayload, sheetsPayload, findingsPayload, candidatesPayload, tracePayload, groupPayload] = await Promise.all([request(`/api/v1/analyses/${state.analysisId}`), request(`/api/v1/analyses/${state.analysisId}/catalog`), request(`/api/v1/analyses/${state.analysisId}/sheets`), request(`/api/v1/analyses/${state.analysisId}/findings`), request(`/api/v1/analyses/${state.analysisId}/candidates`), request(`/api/v1/analyses/${state.analysisId}/events`), request(`/api/v1/analyses/${state.analysisId}/review-groups`).catch((error) => { if (error.status !== 404) console.warn("Conferência por grupos indisponível", error); return null; })]);
    state.analysis = analysisPayload.analysis; state.sheets = sheetsPayload.sheets; state.findings = findingsPayload.findings; state.candidates = candidatesPayload.candidates || [];
    state.catalog = catalogPayload.items || [];
    state.traceEvents = tracePayload.events || [];
    state.traceMeta = { ...emptyTraceMeta(), ...tracePayload };
    state.groupReviewAvailable = Array.isArray(groupPayload?.pages) && groupPayload.pages.length > 0;
    state.reviewGroups = groupPayload?.pages || [];
    if (!state.groupReviewAvailable) state.groupReviewMode = false;
    else state.groupReviewMode = true;
    if (!state.currentSheetId || !state.sheets.some((sheet) => sheet.id === state.currentSheetId)) state.currentSheetId = state.sheets[0]?.id || null;
    renderAnalysis(); renderTrace(); renderSheets(); await renderViewer({ preserveView: true }); renderFindings();
    if (state.analysis.status === "approved") void verifyCurrentReportAvailability();
    await loadHistory();
    if (processingStatuses.includes(state.analysis.status)) schedulePoll(); else clearTimeout(state.pollTimer);
  }

  // Enquanto processa, só a análise e o trace mudam; pranchas, achados e histórico chegam quando ela termina.
  async function refreshProgress() {
    const analysisId = state.analysisId;
    const [analysisPayload, tracePayload] = await Promise.all([request(`/api/v1/analyses/${analysisId}`), request(`/api/v1/analyses/${analysisId}/events`)]);
    if (analysisId !== state.analysisId || workScreen.hidden) return;
    state.analysis = analysisPayload.analysis;
    state.traceEvents = tracePayload.events || [];
    state.traceMeta = { ...emptyTraceMeta(), ...tracePayload };
    if (!processingStatuses.includes(state.analysis.status)) { await reloadData(); return; }
    renderAnalysis(); renderTrace();
    schedulePoll();
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(async () => {
      try {
        await refreshProgress();
      } catch (error) {
        showToast(error.message || "Não foi possível atualizar a análise.");
        if (state.analysis && processingStatuses.includes(state.analysis.status)) schedulePoll();
      }
    }, 1500);
  }

  const traceLabels = {
    analysis_started: "Análise iniciada",
    analysis_progress: "Etapa atualizada",
    pdf_inspection_started: "Leitura do PDF iniciada",
    pdf_inspection_completed: "PDF separado em pranchas",
    it4_references_started: "Referências IT4 preparadas",
    it4_references_completed: "Referências IT4 prontas",
    muse_page_started: "Comparação visual iniciada",
    muse_page_layout_stage_started: "Separação de áreas iniciada",
    muse_page_layout_started: "Muse lendo a prancha inteira",
    muse_page_layout_completed: "Áreas da prancha delimitadas",
    muse_page_layout_uncertain: "Área da planta mantida para revisão",
    muse_page_layout_failed: "Delimitação da planta falhou",
    muse_visual_description_batch_started: "Muse descrevendo candidatos",
    muse_visual_description_batch_completed: "Lote de descrições concluído",
    muse_visual_description_batch_failed: "Lote de descrições falhou",
    muse_visual_descriptions_completed: "Descrições visuais concluídas",
    muse_legacy_fallback_started: "Fallback visual anterior iniciado",
    muse_legacy_fallback_completed: "Sugestões visuais para conferência",
    muse_legacy_fallback_failed: "Fallback visual anterior falhou",
    muse_batch_started: "Lote visual enviado",
    muse_batch_heartbeat: "Worker ainda processando lote",
    muse_batch_completed: "Lote visual concluído",
    muse_batch_failed: "Lote visual falhou",
    muse_page_completed: "Prancha comparada",
    muse_page_failed: "Prancha visual falhou",
    gemini_page_started: "Gemini comparando os candidatos",
    gemini_page_layout_stage_started: "Gemini iniciou a separação de áreas",
    gemini_page_layout_started: "Gemini lendo a prancha inteira",
    gemini_page_layout_completed: "Gemini delimitou as áreas da prancha",
    gemini_page_layout_uncertain: "Gemini manteve a área da planta para revisão",
    gemini_page_layout_failed: "Gemini não delimitou a planta",
    gemini_visual_description_batch_started: "Gemini descrevendo candidatos",
    gemini_visual_description_batch_completed: "Lote de descrições do Gemini concluído",
    gemini_visual_description_batch_failed: "Lote de descrições do Gemini falhou",
    gemini_visual_descriptions_completed: "Descrições visuais do Gemini concluídas",
    gemini_legacy_fallback_started: "Fallback visual do Gemini iniciado",
    gemini_legacy_fallback_completed: "Sugestões visuais do Gemini para conferência",
    gemini_legacy_fallback_failed: "Fallback visual do Gemini falhou",
    gemini_batch_started: "Lote Gemini enviado",
    gemini_batch_heartbeat: "Worker aguardando lote Gemini",
    gemini_batch_completed: "Lote Gemini concluído",
    gemini_batch_failed: "Lote Gemini falhou",
    gemini_page_completed: "Gemini concluiu a prancha",
    gemini_page_failed: "Análise visual Gemini falhou",
    gemini_configuration_invalid: "Configuração do Gemini incompleta",
    gemini_visual_description_unavailable: "Gemini indisponível para descrever os candidatos",
    gemini_selected_with_jev_visual_description: "Gemini descrevendo candidatos para Jev",
    jev_page_started: "Jev avaliando os candidatos",
    jev_batch_started: "Enviando lote de decisões ao Jev",
    jev_decision_context_prepared: "Formato do símbolo, textos próximos e IT4 enviados ao Jev",
    jev_batch_heartbeat: "Jev ainda avaliando o lote",
    jev_batch_completed: "Lote Jev concluído",
    jev_batch_failed: "Lote Jev falhou",
    jev_retry_batch_started: "Reavaliando candidatos com descrição ampliada",
    jev_retry_context_prepared: "Descrição ampliada e saída anterior enviadas ao Jev",
    jev_retry_batch_heartbeat: "Jev ainda reavaliando candidatos",
    jev_retry_batch_completed: "Segunda avaliação do Jev concluída",
    jev_retry_batch_failed: "Segunda avaliação do Jev falhou",
    jev_retry_round_completed: "Melhores saídas das duas avaliações escolhidas",
    jev_skipped_no_visual_vectors: "Jev não consultado: sem vetor visual",
    jev_skipped_no_eligible_candidates: "Jev sem opções IT4 compatíveis",
    jev_configuration_invalid: "Configuração do Jev incompleta",
    jev_selected_over_muse: "Jev configurado como classificador prioritário",
    ai_skipped_no_active_scope: "Sem itens ativos na legenda",
    ai_skipped_empty_catalog: "Catálogo IT4 vazio",
    jev_page_completed: "Jev concluiu a prancha",
    jev_page_failed: "Decisão Jev falhou",
    candidate_validation_completed: "Candidatos preservados para revisão",
    pipeline_output_saving_started: "Salvando resultado da análise",
    pipeline_output_saved: "Resultado salvo",
    reports_generation_started: "Gerando relatórios",
    reports_generated: "Relatórios gerados",
    queue_job_active: "Worker assumiu o processamento",
    analysis_queue_recovered: "Análise recuperada e reenfileirada",
    analysis_worker_heartbeat: "Worker ainda processando a análise",
    queue_job_stalled: "Worker perdeu a comunicação",
    queue_job_failed: "Falha registrada na fila",
    queue_job_completed: "Fila recebeu a conclusão",
    analysis_marked_failed: "Análise marcada como falha",
    analysis_ready: "Análise pronta",
    analysis_failed: "Análise falhou"
  };

  function traceDetails(event) {
    const priority = ["stage", "page", "pageNumber", "pageType", "confidence", "regionCount", "candidatesBefore", "candidatesInPlanAreas", "candidatesOutsidePlanAreas", "attempt", "batchIndex", "batchCount", "processedCandidates", "totalCandidates", "requested", "described", "returned", "suggestionsForReview", "autoApproved", "retryCandidates", "candidatesWithShapeDescription", "candidatesWithSpatialText", "candidatesWithExpandedShape", "candidatesWithRetryText", "candidatesWithVisualVectors", "candidates", "it4ItemDescriptions", "candidatesWithProjectText", "candidatesWithLocalVisualRanking", "selectedAttempt1", "selectedAttempt2", "retryChangedChoices", "retryImprovedScores", "retryAutoAccepted", "classified", "decisions", "pages", "progressPercent", "percent", "status", "elapsedMs", "durationMs", "warnings", "reason", "message", "model", "jevModel", "filename", "maxPages", "previewDpi", "visionDpi"];
    const fieldLabels = { candidatesWithShapeDescription: "com forma descrita", candidatesWithSpatialText: "com texto posicionado", candidatesWithExpandedShape: "com geometria ampliada", candidatesWithRetryText: "com textos alinhados", retryCandidates: "reenviados", selectedAttempt1: "melhor saída na tentativa 1", selectedAttempt2: "melhor saída na tentativa 2", retryChangedChoices: "mudaram a escolha", retryImprovedScores: "segunda saída com pontuação maior", retryAutoAccepted: "segunda tentativa liberou" };
    const hidden = ["timestamp", "level", "event", "analysisId", "workerInstanceId", "processId", "jobId"];
    const values = Object.entries(event)
      .filter(([key]) => !hidden.includes(key))
      .sort(([left], [right]) => {
        const leftRank = priority.indexOf(left);
        const rightRank = priority.indexOf(right);
        return (leftRank < 0 ? priority.length : leftRank) - (rightRank < 0 ? priority.length : rightRank);
      })
      .map(([key, value]) => `${fieldLabels[key] || key}: ${typeof value === "object" ? JSON.stringify(value) : value}`)
      .slice(0, 4);
    return values.join(" · ");
  }

  function renderTrace() {
    const list = byId("trace-list");
    const events = state.traceEvents || [];
    const totalEvents = Number(state.traceMeta?.totalEvents || events.length);
    const time = traceTime(state.traceMeta?.lastEventAt);
    const settled = list.dataset.analysisId === String(state.analysisId);
    list.dataset.analysisId = String(state.analysisId);
    swapText(byId("trace-count"), `${totalEvents} ${totalEvents === 1 ? "evento" : "eventos"}${time ? ` · última ${time}` : ""}`, { animate: settled });
    if (!events.length) { list.innerHTML = `<p class="trace-empty">O processo aparecerá aqui conforme a análise avançar.</p>`; return; }
    // O trace é append-only: a posição absoluta no arquivo identifica cada evento entre pollings.
    const visible = events.slice(-80);
    const firstIndex = Math.max(0, totalEvents - events.length) + events.length - visible.length;
    const keyed = visible.map((event, index) => ({ event, key: `${firstIndex + index}:${event.event}:${event.timestamp || ""}` }));
    const keys = new Set(keyed.map(({ key }) => key));
    const wasNearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
    const rendered = settled ? [...list.querySelectorAll(".trace-event")] : [];
    rendered.filter((node) => !keys.has(node.dataset.key)).forEach((node) => node.remove());
    const kept = rendered.filter((node) => node.isConnected);
    if (!settled || kept.some((node, index) => node.dataset.key !== keyed[index].key)) {
      list.innerHTML = keyed.map(({ event, key }) => traceEventHtml(event, key)).join("");
      list.scrollTop = list.scrollHeight;
      return;
    }
    const fresh = keyed.slice(kept.length);
    if (!fresh.length) return;
    list.querySelector(".trace-empty")?.remove();
    list.insertAdjacentHTML("beforeend", fresh.map(({ event, key }, index) => traceEventHtml(event, key, Math.min(index, 6))).join(""));
    list.querySelectorAll(".trace-event.is-entering").forEach((node) => window.setTimeout(() => node.classList.remove("is-entering"), 1800));
    if (wasNearBottom) list.scrollTo({ top: list.scrollHeight, behavior: reducedMotion.matches ? "auto" : "smooth" });
  }

  function traceEventHtml(event, key, enterIndex = null) {
    const date = event.timestamp ? new Date(event.timestamp) : null;
    const time = date && !Number.isNaN(date.getTime()) ? date.toLocaleTimeString("pt-BR") : "—";
    const label = traceLabels[event.event] || event.event;
    const details = traceDetails(event);
    const enterClass = enterIndex === null ? "" : " is-entering";
    const enterStyle = enterIndex === null ? "" : ` style="--enter-index: ${enterIndex}"`;
    return `<div class="trace-event ${escapeAttr(event.level || "info")}${enterClass}"${enterStyle} data-key="${escapeAttr(key)}"><time>${escapeHtml(time)}</time><div><strong>${escapeHtml(label)}</strong>${details ? `<small>${escapeHtml(details)}</small>` : ""}</div></div>`;
  }

  async function loadTrace() {
    if (!state.analysisId) return;
    try {
      const payload = await request(`/api/v1/analyses/${state.analysisId}/events`);
      state.traceEvents = payload.events || [];
      state.traceMeta = { ...emptyTraceMeta(), ...payload };
      renderTrace();
      if (state.analysis) renderAnalysis();
    } catch { /* diagnóstico não pode interromper a revisão */ }
  }

  function renderSummary() {
    const summary = state.analysis?.summary; if (!summary) return;
    const approved = state.analysis.status === "approved";
    const pendingCandidates = Number(summary.unclassifiedCandidates || 0) + Number(summary.ambiguousCandidates || 0);
    const highConfidenceJev = state.findings.filter((finding) => finding.reviewStatus === "suggested" && finding.confidence === "alta" && finding.source === "jev").length;
    const reportItemIds = [...new Set([...(state.analysis.activeItemIds || []), ...state.findings.filter((finding) => finding.reviewStatus !== "rejected").map((finding) => finding.itemId)])];
    byId("summary-accepted").textContent = String(approved ? summary.acceptedFindings : summary.totalFindings);
    byId("summary-accepted-label").textContent = approved ? "Ocorrências consideradas" : "Sugestões encontradas";
    byId("summary-accepted-help").textContent = approved ? "aceitas ou corrigidas" : "não rejeitadas até agora";
    byId("summary-items").textContent = String(reportItemIds.length);
    byId("summary-sheets").textContent = String(summary.countedSheets);
    byId("summary-state").textContent = approved ? "Aprovado" : summary.pendingReview || pendingCandidates ? "Revisar" : "Pronto";
    const reportAvailability = state.backgroundArtifactAvailability[state.analysisId];
    byId("summary-state-help").textContent = approved
      ? reportAvailability?.csv === true && reportAvailability?.md === true
        ? "Relatórios disponíveis"
        : reportAvailability?.checking || !reportAvailability
          ? "Verificando arquivos"
          : "Disponibilidade não confirmada"
      : summary.pendingReview
        ? `${summary.pendingReview} para conferir${highConfidenceJev ? ` · ${highConfidenceJev} Jev alta confiança` : ""}`
        : pendingCandidates
          ? `${pendingCandidates} ponto(s) precisam de decisão`
          : "Aprovação ainda necessária";
  }

  function renderResults() {
    const ready = ["ready_for_review", "approved"].includes(state.analysis?.status); byId("results-section").hidden = !ready; if (!ready) return;
    const approved = state.analysis.status === "approved";
    byId("results-title").textContent = approved ? "Resumo para download" : "Prévia da quantificação";
    const availability = state.backgroundArtifactAvailability[state.analysisId];
    if (!approved) {
      byId("results-help").textContent = "Os números abaixo são sugestões. Confira as marcações; os relatórios ficam pendentes até a aprovação.";
    } else if (!availability || availability.checking) {
      byId("results-help").textContent = "A análise foi aprovada. Verificando no servidor se a planilha e o relatório estão disponíveis.";
    } else if (availability.csv === true && availability.md === true) {
      byId("results-help").textContent = "Os arquivos foram localizados no servidor e refletem somente as ocorrências aprovadas ou corrigidas.";
    } else if (availability.csv === true || availability.md === true) {
      byId("results-help").textContent = "Um dos relatórios foi localizado. O outro ainda não foi encontrado no servidor.";
    } else if (availability.csv === false && availability.md === false) {
      byId("results-help").textContent = "O servidor não localizou os arquivos de relatório desta análise aprovada.";
    } else {
      byId("results-help").textContent = "A análise foi aprovada, mas a disponibilidade dos arquivos não pôde ser confirmada.";
    }
    const body = byId("results-body");
    const reportItemIds = [...new Set([...(state.analysis.activeItemIds || []), ...state.findings.filter((finding) => finding.reviewStatus !== "rejected").map((finding) => finding.itemId)])];
    body.innerHTML = reportItemIds.map((itemId) => { const item = state.catalog.find((candidate) => candidate.id === itemId); const total = state.findings.filter((finding) => finding.itemId === itemId && finding.reviewStatus !== "rejected").length; const line = item?.measurementType === "line_area"; return `<tr><td>${escapeHtml(item?.name || itemId)}</td><td>${escapeHtml(item?.category || "")}</td><td>${escapeHtml(item?.unit || "")}</td><td>${line ? "—" : total}</td><td class="table-status ${approved ? "approved" : ""}">${line ? "Revisar medição" : approved ? "Aprovado" : "Rascunho"}</td></tr>`; }).join("");
    const base = `/api/v1/analyses/${state.analysisId}`;
    byId("dossier-link").href = `${base}/dossier.md`;
    byId("dossier-link").hidden = false;
    byId("dossier-reflection-button").hidden = Boolean(state.principal && ![
      "analyses.review_own", "analyses.review_team", "analyses.review_all"
    ].some(principalHas));
    if (state.dossierReflectionAnalysisId !== state.analysisId) {
      state.dossierReflectionAnalysisId = state.analysisId;
      state.dossierReflection = null;
      void loadDossierReflection();
    }
    byId("csv-link").href = `${base}/artifacts/csv`;
    byId("md-link").href = `${base}/artifacts/md`;
    byId("csv-link").hidden = !approved || availability?.csv !== true;
    byId("md-link").hidden = !approved || availability?.md !== true;
  }

  function renderDossierReflection() {
    const section = byId("dossier-reflection");
    const record = state.dossierReflection;
    section.hidden = !record;
    byId("dossier-reflection-button").textContent = record ? "Atualizar reflexão" : "Gerar reflexão da IA";
    if (!record) return;
    byId("dossier-reflection-summary").textContent = record.reflection?.summary || "A reflexão não trouxe um resumo.";
    const eventNumber = Number(record.basedOnSequenceNumber || 0);
    const citations = Array.isArray(record.reflection?.sourceEventSequenceNumbers)
      ? record.reflection.sourceEventSequenceNumbers.map((sequence) => "#" + sequence).join(", ")
      : "sem citações";
    byId("dossier-reflection-meta").textContent = (record.provider || "IA") + " · " + (record.model || "modelo sem nome") + " · cita " + citations + " · baseada nos eventos até " + eventNumber;
    const renderList = (id, items) => {
      const list = byId(id);
      const values = Array.isArray(items) ? items : [];
      list.replaceChildren(...(values.length ? values : ["Nenhum ponto registrado."]).map((value) => {
        const item = document.createElement("li");
        item.textContent = String(value);
        return item;
      }));
    };
    renderList("dossier-reflection-observations", record.reflection?.observations);
    renderList("dossier-reflection-opportunities", record.reflection?.improvementOpportunities);
    renderList("dossier-reflection-limitations", record.reflection?.limitations);
  }

  async function loadDossierReflection() {
    const analysisId = state.analysisId;
    if (!analysisId) return;
    try {
      const payload = await request("/api/v1/analyses/" + analysisId + "/dossier");
      if (state.analysisId !== analysisId) return;
      const event = [...(payload.events || [])].reverse().find((entry) => entry.eventType === "ai_reflection_generated");
      state.dossierReflection = event?.payload || null;
      renderDossierReflection();
    } catch { /* o dossiê continua disponível para download mesmo sem carregar a reflexão */ }
  }

  uploadForm.addEventListener("submit", async (event) => {
    event.preventDefault(); const file = fileInput.files[0]; if (!file) { byId("file-error").textContent = "Escolha a planta em PDF para começar."; byId("file-error").hidden = false; return; }
    setStartLoading(true);
    try { const formData = new FormData(uploadForm); const payload = await request("/api/v1/analyses", { method: "POST", body: formData }); state.analysisId = payload.analysis.id; rememberAnalysis(state.analysisId); state.analysis = payload.analysis; state.traceEvents = []; state.traceMeta = emptyTraceMeta(); state.currentSheetId = null; showWork(); await reloadData(); } catch (error) { byId("file-error").textContent = error.message; byId("file-error").hidden = false; } finally { setStartLoading(false); }
  });
  fileInput.addEventListener("change", () => setFile(fileInput.files[0]));
  ["dragenter", "dragover"].forEach((eventName) => dropzone.addEventListener(eventName, (event) => { event.preventDefault(); dropzone.classList.add("dragging"); }));
  ["dragleave", "drop"].forEach((eventName) => dropzone.addEventListener(eventName, (event) => { event.preventDefault(); dropzone.classList.remove("dragging"); }));
  dropzone.addEventListener("drop", (event) => { const file = event.dataTransfer.files[0]; if (file) { const transfer = new DataTransfer(); transfer.items.add(file); fileInput.files = transfer.files; setFile(file); } });
  dropzone.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); fileInput.click(); } });
  byId("new-analysis-button").addEventListener("click", () => { clearTimeout(state.pollTimer); state.analysisId = null; state.analysis = null; state.findings = []; state.candidates = []; state.history = { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null, busy: false }; state.traceEvents = []; state.traceMeta = emptyTraceMeta(); state.sheets = []; state.currentSheetId = null; state.selectedCandidateId = null; state.zoom = 1; state.pan = null; state.drag = null; resetResizeState(); clearViewerMode(); renderHistory(); fileInput.value = ""; byId("project-name").value = ""; byId("file-title").textContent = "Arraste o PDF aqui"; byId("file-subtitle").textContent = "ou clique para escolher um arquivo"; showStart(); });
  byId("continue-later-button").addEventListener("click", () => { clearTimeout(state.pollTimer); state.moveFindingId = null; state.addItemId = null; resetResizeState(); clearViewerMode(); showStart(); showToast("Tudo certo — a análise continua no servidor. Você pode voltar quando quiser."); });
  byId("background-filter-form").addEventListener("submit", (event) => { event.preventDefault(); applyBackgroundFilters(); });
  byId("clear-history-filters").addEventListener("click", () => {
    byId("background-search").value = "";
    byId("background-status-filter").value = "";
    applyBackgroundFilters();
  });
  byId("background-list").addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button") : null;
    if (!target) return;
    if (target.hasAttribute("data-open-analysis")) { void openAnalysis(target.dataset.openAnalysis); return; }
    if (target.hasAttribute("data-edit-analysis")) {
      state.backgroundEditingId = target.dataset.editAnalysis;
      renderBackgroundHistory();
      const input = byId(`background-name-${state.backgroundEditingId}`);
      input?.focus();
      input?.select();
      return;
    }
    if (target.hasAttribute("data-cancel-analysis-name")) { state.backgroundEditingId = null; renderBackgroundHistory(); return; }
    if (target.hasAttribute("data-delete-analysis")) openBackgroundDeleteDialog(target.dataset.deleteAnalysis);
  });
  byId("background-list").addEventListener("submit", (event) => {
    const form = event.target instanceof HTMLFormElement ? event.target.closest("[data-edit-analysis-name]") : null;
    if (!form) return;
    event.preventDefault();
    void saveBackgroundAnalysisName(form);
  });
  byId("delete-analysis-form").addEventListener("submit", (event) => { event.preventDefault(); void deleteBackgroundAnalysis(); });
  byId("cancel-delete-analysis").addEventListener("click", () => byId("delete-analysis-dialog").close());
  byId("close-delete-analysis").addEventListener("click", () => byId("delete-analysis-dialog").close());
  byId("delete-analysis-dialog").addEventListener("close", () => { if (!byId("confirm-delete-analysis").disabled) state.backgroundDeletingId = null; });
  document.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[data-api-download]") : null;
    if (!link || link.hidden) return;
    event.preventDefault();
    void downloadApiFile(link.href, link.dataset.downloadFallback).catch((error) => showToast(error.message || "Não foi possível baixar o arquivo."));
  });
  byId("refresh-history-button").addEventListener("click", () => void refreshBackgroundCard({ checkArtifacts: true }));
  byId("load-more-analyses").addEventListener("click", () => void refreshBackgroundCard({ append: true }));
  byId("retry-button").addEventListener("click", async () => {
    if (!state.analysisId) return;
    if (state.analysis?.status !== "failed") {
      await reloadData().then(() => showToast("Situação atualizada.")).catch((error) => showToast(error.message));
      return;
    }
    const button = byId("retry-button");
    state.retryingAnalysis = true;
    button.disabled = true;
    button.textContent = "Preparando nova tentativa…";
    try {
      await request(`/api/v1/analyses/${encodeURIComponent(state.analysisId)}/retry`, { method: "POST" });
      await reloadData();
      showToast("Análise reenfileirada. O PDF original continua preservado.");
    } catch (error) {
      showToast(error.message || "Não foi possível reprocessar esta análise.");
    } finally {
      state.retryingAnalysis = false;
      button.disabled = false;
    }
  });
  byId("dossier-reflection-button").addEventListener("click", async () => {
    const button = byId("dossier-reflection-button");
    button.disabled = true;
    button.textContent = "Muse refletindo…";
    try {
      const payload = await request("/api/v1/analyses/" + state.analysisId + "/dossier/reflection", { method: "POST" });
      state.dossierReflection = payload.event?.payload || null;
      renderDossierReflection();
      showToast(payload.reused ? "A reflexão atual já estava registrada." : "Reflexão do Muse registrada no dossiê.");
    } catch (error) {
      showToast(error.message || "Não foi possível gerar a reflexão do Muse.");
      button.textContent = state.dossierReflection ? "Atualizar reflexão" : "Gerar reflexão da IA";
    } finally { button.disabled = false; }
  });
  byId("trace-panel").addEventListener("toggle", () => { if (byId("trace-panel").open) void loadTrace(); });
  byId("filter-pending").addEventListener("click", () => { state.showAll = false; byId("filter-pending").classList.add("active"); byId("filter-all").classList.remove("active"); renderFindings(); });
  byId("filter-all").addEventListener("click", () => { state.showAll = true; byId("filter-all").classList.add("active"); byId("filter-pending").classList.remove("active"); renderFindings(); });
  byId("review-mode-groups").addEventListener("click", () => { state.groupReviewMode = true; renderFindings(); });
  byId("review-mode-list").addEventListener("click", () => { state.groupReviewMode = false; renderFindings(); });
  byId("undo-button").addEventListener("click", () => void (state.groupReviewMode ? undoGroupDecision() : applyHistory("undo")));
  byId("redo-button").addEventListener("click", () => void applyHistory("redo"));
  byId("zoom-out").addEventListener("click", () => stepZoom(-1));
  byId("zoom-in").addEventListener("click", () => stepZoom(1));
  byId("zoom-fit").addEventListener("click", () => setZoom(1));
  byId("viewer-fullscreen-button").addEventListener("click", () => { void toggleWorkspaceFullscreen(); });
  document.addEventListener("fullscreenchange", () => {
    const active = document.fullscreenElement === workspace;
    if (active) {
      workspace.classList.add("workspace-fullscreen");
    } else if (!state.fullscreenFallback) {
      workspace.classList.remove("workspace-fullscreen");
      document.body.classList.remove("workspace-fullscreen-open");
      restoreSidebarsAfterFullscreen();
      restoreToastAfterFullscreen();
    }
    updateFullscreenButton();
    refreshViewerAfterFullscreen();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !state.fullscreenFallback || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    exitFullscreenFallback();
  });
  const viewerStage = byId("viewer-stage");
  byId("save-resize-button").addEventListener("click", () => void saveResize());
  byId("cancel-resize-button").addEventListener("click", cancelResize);
  viewerStage.addEventListener("wheel", (event) => {
    if (!event.ctrlKey || byId("sheet-image").hidden) return;
    event.preventDefault();
    const direction = event.deltaY < 0 ? 1 : -1;
    stepZoom(direction, { clientX: event.clientX, clientY: event.clientY });
  }, { passive: false });
  viewerStage.addEventListener("pointerdown", (event) => {
    if (state.addItemId || state.addNewSymbolDraft) {
      if (event.button !== 0 || !eventIsInsideImage(event)) return;
      const point = imagePointFromEvent(event);
      if (!point) return;
      state.addOccurrenceDraft = {
        pointerId: event.pointerId,
        start: point,
        end: point,
        startClientX: event.clientX,
        startClientY: event.clientY,
        moved: false
      };
      viewerStage.setPointerCapture?.(event.pointerId);
      viewerStage.classList.add("selecting-occurrence");
      event.preventDefault();
      return;
    }
    if (event.button !== 0 || byId("sheet-image").hidden || state.addItemId || state.addNewSymbolDraft || state.moveFindingId || state.resizeFindingId || state.resizeCandidateId || state.resizeSession) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button, a, select")) return;
    const size = canvasSize();
    state.drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, startPan: state.pan || centeredPan(size), moved: false };
    state.didPan = false;
    viewerStage.setPointerCapture?.(event.pointerId);
    viewerStage.classList.add("panning");
    event.preventDefault();
  });
  viewerStage.addEventListener("pointermove", (event) => {
    const occurrenceDraft = state.addOccurrenceDraft;
    if (occurrenceDraft && occurrenceDraft.pointerId === event.pointerId) {
      occurrenceDraft.end = imagePointFromEvent(event) || occurrenceDraft.end;
      if (Math.abs(event.clientX - occurrenceDraft.startClientX) > 3 || Math.abs(event.clientY - occurrenceDraft.startClientY) > 3) {
        occurrenceDraft.moved = true;
      }
      renderMarkers();
      event.preventDefault();
      return;
    }
    if (state.resizeSession && state.resizeSession.pointerId === event.pointerId) {
      const point = imagePointFromEvent(event);
      if (point) {
        state.resizeDraft = resizeBbox(state.resizeSession.startBbox, state.resizeSession.handle, point);
        updateResizeOverlay();
      }
      event.preventDefault();
      return;
    }
    if (!state.drag || state.drag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - state.drag.startX;
    const deltaY = event.clientY - state.drag.startY;
    if (Math.abs(deltaX) > 3 || Math.abs(deltaY) > 3) state.drag.moved = true;
    state.pan = clampPan({ x: state.drag.startPan.x + deltaX, y: state.drag.startPan.y + deltaY }, canvasSize());
    applyCanvasTransform();
    event.preventDefault();
  });
  const finishResize = (event) => {
    if (!state.resizeSession || state.resizeSession.pointerId !== event.pointerId) return;
    state.resizeSession.element.releasePointerCapture?.(event.pointerId);
    state.resizeSession = null;
    viewerStage.classList.remove("resizing");
    renderMarkers();
  };
  const finishPan = (event) => {
    if (!state.drag || state.drag.pointerId !== event.pointerId) return;
    if (state.drag.moved) {
      state.didPan = true;
      setTimeout(() => { state.didPan = false; }, 0);
    }
    viewerStage.releasePointerCapture?.(event.pointerId);
    viewerStage.classList.remove("panning");
    state.drag = null;
  };
  viewerStage.addEventListener("pointerup", finishResize);
  viewerStage.addEventListener("pointercancel", finishResize);
  viewerStage.addEventListener("pointerup", (event) => finishAddOccurrenceSelection(event));
  viewerStage.addEventListener("pointercancel", (event) => finishAddOccurrenceSelection(event, { canceled: true }));
  viewerStage.addEventListener("pointerup", finishPan);
  viewerStage.addEventListener("pointercancel", finishPan);
  byId("approve-button").addEventListener("click", async () => { const button = byId("approve-button"); button.disabled = true; try { const payload = await request(`/api/v1/analyses/${state.analysisId}/approve`, { method: "POST" }); byId("approval-review-blocker")?.remove(); state.analysis = payload.analysis; await reloadData(); showToast("Análise aprovada. Os relatórios estão prontos para download."); } catch (error) { showApprovalBlocker(error); showToast(error.message); } finally { button.disabled = false; } });

  function setAddDialogStep(step) {
    const creating = step === "create";
    byId("add-existing-item-step").hidden = creating;
    byId("add-existing-item-step").disabled = creating;
    byId("add-new-symbol-step").hidden = !creating;
    byId("add-new-symbol-step").disabled = !creating;
    byId("add-new-symbol-back").hidden = !creating;
    byId("add-submit-button").textContent = creating ? "Salvar item e delimitar área" : "Selecionar área →";
  }

  function openAddOccurrenceDialog() {
    if (!state.currentSheetId) { showToast("Escolha uma prancha antes de adicionar um item."); return; }
    state.addItemId = null;
    state.addNewSymbolDraft = null;
    clearViewerMode();
    byId("add-form").reset();
    setAddDialogStep("existing");
    const items = reviewCatalogItems();
    byId("add-item").innerHTML = catalogOptions(items);
    const canCreateSymbol = !state.principal || principalHas("library.write");
    byId("add-new-symbol-button").hidden = !canCreateSymbol;
    const categories = [...new Set(state.catalog.map((item) => item.category).filter(Boolean))].sort((left, right) => left.localeCompare(right, "pt-BR"));
    byId("add-new-symbol-categories").innerHTML = categories.map((category) => `<option value="${escapeAttr(category)}"></option>`).join("");
    if (!items.length && !canCreateSymbol) { showToast("O catálogo está vazio e sua conta não pode cadastrar itens na biblioteca."); return; }
    byId("add-dialog").showModal();
  }

  byId("add-occurrence-button").addEventListener("click", openAddOccurrenceDialog);
  byId("add-new-symbol-button").addEventListener("click", () => {
    if (state.principal && !principalHas("library.write")) { showToast("Sua conta não pode cadastrar itens na biblioteca."); return; }
    setAddDialogStep("create");
    byId("add-new-symbol-name").focus();
  });
  byId("add-new-symbol-back").addEventListener("click", () => setAddDialogStep("existing"));
  byId("close-dialog").addEventListener("click", () => byId("add-dialog").close());
  byId("cancel-add").addEventListener("click", () => byId("add-dialog").close());
  byId("add-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!byId("add-new-symbol-step").disabled) {
      state.addNewSymbolDraft = {
        name: byId("add-new-symbol-name").value.trim(),
        category: byId("add-new-symbol-category").value.trim(),
        description: byId("add-new-symbol-description").value.trim(),
        aliases: byId("add-new-symbol-aliases").value.split(/[\n,;]/).map((value) => value.trim()).filter(Boolean),
        unit: byId("add-new-symbol-unit").value.trim(),
        measurementType: byId("add-new-symbol-measurement").value
      };
      state.addItemId = null;
    } else {
      state.addItemId = byId("add-item").value;
      state.addNewSymbolDraft = null;
    }
    byId("add-dialog").close();
    setViewerMode("Arraste para delimitar o símbolo na planta");
    showToast("Clique e arraste ao redor do símbolo. A área selecionada será adicionada à prancha.");
  });
  byId("discard-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const note = byId("discard-note").value.trim();
    const selectedCode = byId("discard-reason").value;
    if (!selectedCode) {
      showToast("Escolha o motivo do descarte para registrar esta correção.");
      byId("discard-reason").focus();
      return;
    }
    const discard = { discardReasonCode: selectedCode, ...(note ? { discardReasonNote: note } : {}) };
    settleDiscardReason(discard);
    byId("discard-dialog").close();
  });
  byId("discard-cancel").addEventListener("click", () => byId("discard-dialog").close());
  byId("discard-close").addEventListener("click", () => byId("discard-dialog").close());
  byId("discard-dialog").addEventListener("close", () => settleDiscardReason(null));
  byId("symbol-create-close").addEventListener("click", () => byId("symbol-create-dialog").close());
  byId("symbol-create-cancel").addEventListener("click", () => byId("symbol-create-dialog").close());
  byId("symbol-create-dialog").addEventListener("click", (event) => { if (event.target === byId("symbol-create-dialog")) byId("symbol-create-dialog").close(); });
  byId("symbol-create-dialog").addEventListener("close", () => {
    closeSymbolCreateState();
    if (state.analysisId) { renderMarkers(); renderFindings(); }
  });
  byId("symbol-create-manual").addEventListener("click", () => {
    byId("symbol-create-draft-status").textContent = "Preencha os campos. A imagem será mantida como referência do item.";
    showSymbolCreateError("");
    setSymbolCreateStep("fields");
  });
  byId("symbol-create-back").addEventListener("click", () => { setSymbolCreateStep("area"); showSymbolCreateError(""); });
  byId("symbol-create-read-image").addEventListener("click", () => { void draftSymbolFromCrop(); });
  byId("symbol-create-form").addEventListener("submit", saveSymbolAndClassifyCandidate);
  byId("symbol-crop-zoom-out").addEventListener("click", () => {
    const editor = state.symbolCreate;
    if (editor) { editor.zoom = symbolCropZoomSteps[Math.max(0, symbolCropZoomSteps.indexOf(editor.zoom) - 1)]; renderSymbolCrop({ centerSelection: true }); }
  });
  byId("symbol-crop-zoom-in").addEventListener("click", () => {
    const editor = state.symbolCreate;
    if (editor) { editor.zoom = symbolCropZoomSteps[Math.min(symbolCropZoomSteps.length - 1, symbolCropZoomSteps.indexOf(editor.zoom) + 1)]; renderSymbolCrop({ centerSelection: true }); }
  });
  byId("symbol-crop-stage").addEventListener("wheel", (event) => {
    if ((!event.ctrlKey && !event.metaKey) || !state.symbolCreate?.image?.naturalWidth) return;
    event.preventDefault();
    event.stopPropagation();
    const index = symbolCropZoomSteps.indexOf(state.symbolCreate.zoom);
    const nextIndex = Math.max(0, Math.min(symbolCropZoomSteps.length - 1, index + (event.deltaY < 0 ? 1 : -1)));
    if (nextIndex !== index) zoomSymbolCropAtCursor(symbolCropZoomSteps[nextIndex], event.clientX, event.clientY);
  }, { passive: false });
  const cropSelection = byId("symbol-crop-selection");
  cropSelection.addEventListener("pointerdown", (event) => {
    const editor = state.symbolCreate;
    if (!editor || event.button !== 0) return;
    const handle = event.target.closest("[data-symbol-crop-handle]")?.dataset.symbolCropHandle || null;
    editor.gesture = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, bbox: { ...editor.bbox }, handle };
    cropSelection.setPointerCapture?.(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  });
  cropSelection.addEventListener("pointermove", updateSymbolCropFromGesture);
  const finishCropGesture = (event) => {
    const editor = state.symbolCreate;
    if (!editor?.gesture || editor.gesture.pointerId !== event.pointerId) return;
    cropSelection.releasePointerCapture?.(event.pointerId);
    editor.gesture = null;
    scheduleSymbolCropPreview();
  };
  cropSelection.addEventListener("pointerup", finishCropGesture);
  cropSelection.addEventListener("pointercancel", finishCropGesture);
  window.addEventListener("resize", () => {
    if (state.symbolCreate?.image?.naturalWidth) {
      state.symbolCreate.fitScale = null;
      renderSymbolCrop({ centerSelection: true });
    }
  });
  byId("viewer-stage").addEventListener("click", async (event) => {
    if (state.didPan) { state.didPan = false; return; }
    if (state.addItemId) return;
    if (!state.currentSheetId || (!state.addItemId && !state.moveFindingId)) return;
    const image = byId("sheet-image"); if (image.hidden) return; const rect = image.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return; const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)); const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)); const bbox = { x: Math.min(.976, Math.max(0, x - .012)), y: Math.min(.976, Math.max(0, y - .012)), width: .024, height: .024, coordinateSpace: "normalized" };
    try { if (state.moveFindingId) await request(`/api/v1/analyses/${state.analysisId}/findings/${state.moveFindingId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "move", bbox }) }); else await request(`/api/v1/analyses/${state.analysisId}/findings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sheetId: state.currentSheetId, itemId: state.addItemId, bbox }) }); state.addItemId = null; state.moveFindingId = null; clearViewerMode(); await reloadData(); showToast("Ocorrência atualizada na planta."); } catch (error) { showToast(error.message); }
  });

  byId("toggle-document-sidebar").addEventListener("click", () => {
    const collapsed = !state.sidebar.document;
    setSidebar("document", collapsed);
    if (workspace.classList.contains("workspace-fullscreen") && state.fullscreenPreviousDocumentCollapsed !== null) state.fullscreenPreviousDocumentCollapsed = collapsed;
  });
  byId("toggle-review-sidebar").addEventListener("click", () => {
    const collapsed = !state.sidebar.review;
    setSidebar("review", collapsed);
    if (workspace.classList.contains("workspace-fullscreen") && state.fullscreenPreviousReviewCollapsed !== null) state.fullscreenPreviousReviewCollapsed = collapsed;
  });
  document.querySelectorAll("[data-sidebar-open]").forEach((button) => button.addEventListener("click", () => setSidebar(button.dataset.sidebarOpen, false)));
  initializeSidebarState();
  bindSheetList();
  updateWorkspaceResizers = setupWorkspaceResizers();
  renderHistory();

  document.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
    const key = event.key.toLowerCase();
    if (key === "z") {
      event.preventDefault();
      if (state.groupReviewMode && !event.shiftKey) void undoGroupDecision();
      else void applyHistory(event.shiftKey ? "redo" : "undo");
    } else if (key === "y") {
      event.preventDefault();
      void applyHistory("redo");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (!state.groupReviewMode || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
    const key = event.key.toLowerCase();
    if (key === "n") { event.preventDefault(); nextReviewGroup(); return; }
    if (key === "enter") {
      const group = currentReviewGroups().find((entry) => entry.groupId === state.selectedGroupId);
      if (group?.status === "pending" && group.confidence === "alta" && group.suggestions?.[0]) { event.preventDefault(); void decideGroup(group, "confirm", group.suggestions[0].itemId); }
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    const markerPositionObserver = new ResizeObserver(() => positionMarkerLayer());
    markerPositionObserver.observe(byId("viewer-stage"));
    markerPositionObserver.observe(byId("sheet-image"));
  }

  window.addEventListener("resize", () => { if (state.currentSheetId) { applyZoom(); renderMarkers(); } });

  function escapeHtml(value) { return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]); }
  function escapeAttr(value) { return escapeHtml(value); }

  byId("logout-button").addEventListener("click", async () => {
    await fetch("/api/v1/auth/session", { method: "DELETE", credentials: "same-origin", headers: authHeaders() }).catch(() => undefined);
    state.principal = null;
    renderAnalysisAccess();
    window.location.assign("/login?next=%2Fapp");
  });

  void fetch("/api/v1/auth/session/check", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Pragma": "no-cache" },
    body: "{}"
  }).then(async (response) => {
    if (response.status === 401) { redirectToLogin(); return; }
    if (!response.ok) { showToast("Não foi possível verificar sua sessão. Atualize a página para tentar novamente."); return; }
    const payload = await response.json();
    state.principal = payload.principal || null;
    renderAnalysisAccess();
    const rememberedAnalysis = new URLSearchParams(window.location.search).get("analysis") || localStorage.getItem(analysisStorageKey) || readAnalysisIds()[0];
    if (rememberedAnalysis) void openAnalysis(rememberedAnalysis);
    else void refreshBackgroundCard();
  }).catch(() => undefined);
})();
