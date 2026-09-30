(() => {
  "use strict";

  const state = {
    analysisId: null,
    analysis: null,
    sheets: [],
    findings: [],
    candidates: [],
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
    previewUrl: null,
    pollTimer: null,
    backgroundTimer: null,
    toastTimer: null,
    zoom: 1,
    pan: null,
    drag: null,
    didPan: false,
    resizeFindingId: null,
    resizeDraft: null,
    resizeSession: null,
    history: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null, busy: false },
    sidebar: { document: false, review: false }
  };

  const $ = (selector) => document.querySelector(selector);
  const byId = (id) => document.getElementById(id);
  const startScreen = byId("start-screen");
  const workScreen = byId("work-screen");
  const workspace = byId("workspace");
  const uploadForm = byId("upload-form");
  const dropzone = byId("dropzone");
  const fileInput = byId("pdf-file");
  const analysisStorageKey = "planvision-analysis-id";
  const analysisHistoryKey = "planvision-analysis-history";
  const layoutStorageKey = "planvision-workspace-layout";
  const processingStatuses = ["queued", "inspecting", "detecting", "validating"];

  class ApiError extends Error { constructor(message, code, status) { super(message); this.code = code; this.status = status; } }

  function authHeaders() {
    const password = sessionStorage.getItem("planvision-password");
    return password ? { "x-planvision-password": password } : {};
  }

  async function request(url, options = {}, retry = true) {
    const headers = { ...authHeaders(), ...(options.headers || {}) };
    const response = await fetch(url, { ...options, headers });
    if (response.status === 401 && retry) {
      const password = window.prompt("Informe a senha de acesso do PlanVision:");
      if (password) { sessionStorage.setItem("planvision-password", password); return request(url, options, false); }
    }
    const contentType = response.headers.get("content-type") || "";
    const body = contentType.includes("application/json") ? await response.json() : await response.text();
    if (!response.ok) throw new ApiError(body?.error?.message || "Não foi possível concluir a operação", body?.error?.code, response.status);
    return body;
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
    undo.disabled = state.history.busy || !state.history.canUndo;
    redo.disabled = state.history.busy || !state.history.canRedo;
    const undoTitle = state.history.undoLabel ? `Desfazer: ${state.history.undoLabel} (Ctrl+Z)` : "Desfazer (Ctrl+Z)";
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
    if (state.resizeFindingId || state.addItemId || state.moveFindingId) {
      state.addItemId = null; state.moveFindingId = null; resetResizeState(); clearViewerMode();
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
    startScreen.hidden = true;
    workScreen.hidden = false;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function showStart() {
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
      try { localStorage.setItem(layoutStorageKey, JSON.stringify(state.sidebar)); } catch { /* layout é apenas uma preferência */ }
    }
    requestAnimationFrame(() => {
      if (state.currentSheetId) { applyZoom(); renderMarkers(); }
    });
  }

  function initializeSidebarState() {
    loadLayoutPreferences();
    setSidebar("document", state.sidebar.document, false);
    setSidebar("review", state.sidebar.review, false);
  }

  function statusInfo(status) {
    return ({ queued: ["Na fila", "QUE NA FILA", "status-queued"], inspecting: ["Lendo PDF", "LENDO PDF", "status-inspecting"], detecting: ["Encontrando símbolos", "LOCALIZANDO SÍMBOLOS", "status-detecting"], validating: ["Preparando revisão", "PREPARANDO REVISÃO", "status-validating"], ready_for_review: ["Pronto para conferir", "PRONTO PARA CONFERÊNCIA", "status-ready"], approved: ["Aprovado", "APROVADO", "status-approved"], failed: ["Falhou", "ATENÇÃO", "status-failed"] })[status] || [status, "ANÁLISE", "status-queued"];
  }

  function backgroundDescription(analysis) {
    const [label] = statusInfo(analysis.status);
    if (processingStatuses.includes(analysis.status)) return [`${label} em segundo plano`, `${analysis.progressStage} · você pode voltar quando estiver pronto.`];
    if (analysis.status === "ready_for_review") return ["Pronta para conferência", "Abra para revisar as marcações antes de aprovar."];
    if (analysis.status === "approved") return ["Relatórios liberados", "Abra para baixar a planilha e o relatório."];
    return ["Análise com atenção", "Abra para ver o erro e enviar o arquivo novamente."];
  }

  async function refreshBackgroundCard() {
    if (startScreen.hidden) return;
    clearTimeout(state.backgroundTimer);
    const card = byId("background-card");
    const list = byId("background-list");
    const ids = readAnalysisIds();
    if (!ids.length) { card.hidden = true; list.innerHTML = ""; return; }
    const records = (await Promise.all(ids.slice(0, 5).map(async (id) => {
      try { return (await request(`/api/v1/analyses/${id}`)).analysis; }
      catch { forgetAnalysis(id); return null; }
    }))).filter(Boolean);
    if (startScreen.hidden) return;
    if (!records.length) { card.hidden = true; list.innerHTML = ""; return; }
    list.innerHTML = records.map((analysis) => {
      const [label, help] = backgroundDescription(analysis);
      return `<div class="background-item"><div class="background-item-copy"><strong>${escapeHtml(analysis.name)}</strong><small>${escapeHtml(label)} · ${escapeHtml(help)}</small></div><button class="small-button" type="button" data-open-analysis="${escapeAttr(analysis.id)}">Acompanhar →</button></div>`;
    }).join("");
    card.hidden = false;
    if (records.some((analysis) => processingStatuses.includes(analysis.status))) {
      state.backgroundTimer = setTimeout(() => refreshBackgroundCard().catch(() => undefined), 5000);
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
    resetResizeState();
    clearViewerMode();
    rememberAnalysis(id);
    showWork();
    try {
      await loadCatalog();
      await reloadData();
    } catch (error) {
      forgetAnalysis(id);
      state.analysisId = null;
      state.analysis = null;
      showStart();
      showToast(error.message || "Não foi possível reabrir esta análise.");
    }
  }

  function renderAnalysis() {
    const analysis = state.analysis; if (!analysis) return;
    const info = statusInfo(analysis.status);
    const processing = processingStatuses.includes(analysis.status);
    const failed = analysis.status === "failed";
    const complete = analysis.status === "ready_for_review" || analysis.status === "approved";
    const percent = complete ? 100 : Math.max(0, Math.min(99, Number(analysis.progressPercent) || 0));
    byId("analysis-name").textContent = analysis.name;
    byId("analysis-kicker").textContent = failed ? "ANÁLISE ENCERRADA" : analysis.status === "approved" ? "ANÁLISE CONCLUÍDA" : analysis.status === "ready_for_review" ? "ANÁLISE PRONTA" : "ANÁLISE EM ANDAMENTO";
    byId("analysis-file").textContent = `${analysis.originalFilename} · criada em ${new Date(analysis.createdAt).toLocaleString("pt-BR")}`;
    const badge = byId("analysis-status"); badge.textContent = info[0]; badge.className = `status-badge ${info[2]}`;
    byId("progress-kicker").textContent = info[1];
    byId("progress-stage").textContent = analysis.progressStage;
    byId("progress-percent").textContent = failed ? "Interrompida" : `${percent}%`;
    byId("progress-bar").style.width = `${percent}%`;
    byId("progress-help").textContent = analysis.status === "ready_for_review"
      ? "As marcações estão prontas. Confira os itens pendentes antes de aprovar."
      : analysis.status === "approved"
        ? "Relatórios liberados para download."
        : failed
          ? "O processamento foi interrompido. O PDF original foi preservado."
          : "Você pode sair desta tela: a análise continua no servidor e ficará disponível para voltar depois.";
    byId("progress-activity").textContent = activityMessage(analysis);
    const traceNeedsAttention = state.traceEvents.some((event) => ["jev_skipped_no_visual_vectors", "jev_batch_failed", "jev_retry_batch_failed", "jev_page_failed", "queue_job_stalled"].includes(event.event));
    if (state.traceAutoOpenedForAnalysisId !== state.analysisId) {
      if (processing || traceNeedsAttention) byId("trace-panel").open = true;
      state.traceAutoOpenedForAnalysisId = state.analysisId;
    }
    byId("trace-summary").textContent = processing
      ? "Acompanhe as etapas, os lotes e a atividade do worker."
      : "Confira quais etapas e classificadores foram executados.";
    byId("progress-card").classList.toggle("is-stale", processing && state.traceMeta?.lastEventAt && Date.now() - new Date(state.traceMeta.lastEventAt).getTime() >= 120000);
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
    renderWarnings(); renderSummary(); renderResults();
  }

  function renderWarnings() {
    const warnings = state.analysis?.summary?.warnings || [];
    const panel = byId("warning-panel"); panel.hidden = warnings.length === 0;
    byId("warning-list").innerHTML = warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("");
  }

  function renderSheets() {
    byId("sheet-count").textContent = String(state.sheets.length);
    const list = byId("sheet-list");
    if (!state.sheets.length) { list.innerHTML = `<div class="sheet-empty">Nenhuma prancha foi preparada ainda.</div>`; return; }
    list.innerHTML = state.sheets.map((sheet) => `<button class="sheet-button ${sheet.id === state.currentSheetId ? "active" : ""}" data-sheet-id="${escapeAttr(sheet.id)}" type="button"><span class="sheet-thumb"><img data-thumb="${escapeAttr(sheet.previewUrl)}" alt=""></span><span><strong>${escapeHtml(sheet.name || `Prancha ${sheet.pageNumber}`)}</strong><small>Página ${sheet.pageNumber} · ${sheet.sheetType === "plan" ? "planta" : sheet.sheetType}</small></span></button>`).join("");
    list.querySelectorAll(".sheet-button").forEach((button) => button.addEventListener("click", () => selectSheet(button.dataset.sheetId)));
    list.querySelectorAll("img[data-thumb]").forEach((image) => loadImage(image, image.dataset.thumb));
  }

  async function loadImage(image, url) {
    try {
      if (!sessionStorage.getItem("planvision-password")) {
        image.src = url;
        if (image.decode) await image.decode().catch(() => undefined);
        return;
      }
      const response = await fetch(url, { headers: authHeaders() });
      if (!response.ok) throw new Error("preview");
      const blob = await response.blob();
      image.src = URL.createObjectURL(blob);
      if (image.decode) await image.decode().catch(() => undefined);
    } catch { image.removeAttribute("src"); }
  }

  function waitForLayout() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  }

  function selectSheet(sheetId) {
    state.currentSheetId = sheetId; state.selectedFindingId = null; state.selectedCandidateId = null; state.moveFindingId = null; state.addItemId = null; state.resizeFindingId = null; state.resizeDraft = null; state.resizeSession = null; clearViewerMode();
    renderSheets(); renderViewer(); renderFindings();
  }

  function currentSheet() { return state.sheets.find((sheet) => sheet.id === state.currentSheetId); }
  function currentFindings() { return state.findings.filter((finding) => finding.sheetId === state.currentSheetId); }
  function currentCandidates() { return state.candidates.filter((candidate) => candidate.sheetId === state.currentSheetId); }

  const zoomSteps = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15];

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

  async function renderViewer() {
    const sheet = currentSheet(); const image = byId("sheet-image"); const empty = byId("viewer-empty");
    if (!sheet) { image.hidden = true; empty.hidden = false; state.zoom = 1; state.pan = null; applyZoom(); byId("marker-layer").innerHTML = ""; return; }
    empty.hidden = true; image.hidden = false; byId("current-sheet-label").textContent = `PRANCHA ${sheet.pageNumber}`; byId("current-sheet-name").textContent = sheet.name || `Página ${sheet.pageNumber}`;
    state.zoom = 1; state.pan = null;
    applyZoom();
    await loadImage(image, sheet.previewUrl); applyZoom(); await waitForLayout(); positionMarkerLayer();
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
    byId("viewer-stage").classList.toggle("placement-mode", !resize && Boolean(state.addItemId || state.moveFindingId));
  }

  function clearViewerMode() {
    byId("viewer-mode").hidden = true;
    byId("viewer-mode-actions").hidden = true;
    byId("viewer-mode-text").textContent = "";
    byId("viewer-stage").classList.remove("placement-mode", "resizing");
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

  function resizeBbox(startBbox, handle, point) {
    const minimum = .003;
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
    if (!finding) return;
    const overlay = event.currentTarget.closest("[data-resize-overlay]");
    const overlayRect = overlay?.getBoundingClientRect();
    const handles = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
    const anchors = { nw: [0, 0], n: [.5, 0], ne: [1, 0], e: [1, .5], se: [1, 1], s: [.5, 1], sw: [0, 1], w: [0, .5] };
    const handle = overlayRect && handles.reduce((closest, candidate) => {
      const [anchorX, anchorY] = anchors[candidate];
      const distance = ((event.clientX - (overlayRect.left + overlayRect.width * anchorX)) ** 2) + ((event.clientY - (overlayRect.top + overlayRect.height * anchorY)) ** 2);
      return distance < closest.distance ? { name: candidate, distance } : closest;
    }, { name: event.currentTarget.dataset.resizeHandle, distance: Number.POSITIVE_INFINITY }).name;
    const startBbox = copyBbox(state.resizeDraft || finding.bbox);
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
      const box = markerGeometry(candidate.bbox, false, true);
      const selected = candidate.candidateId === state.selectedCandidateId;
      const label = candidate.status === "ambiguous" ? "Classificação ambígua" : "Candidato não classificado";
      return `<button class="marker candidate-marker ${candidate.status} ${selected ? "selected" : ""}" title="${escapeAttr(label)}" aria-label="${escapeAttr(`${label} ${index + 1}`)}" data-candidate-id="${escapeAttr(candidate.candidateId)}" style="left:${box.x * 100}%;top:${box.y * 100}%;width:${box.width * 100}%;height:${box.height * 100}%"></button>`;
    }).join("");
    const resizeFinding = findings.find((finding) => finding.id === state.resizeFindingId);
    const resizeOverlay = resizeFinding && state.resizeDraft
      ? `<div class="resize-overlay" data-resize-overlay aria-label="Área da ocorrência em ajuste" style="${resizeBboxStyle(state.resizeDraft)}">${["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((handle) => `<button class="resize-handle ${handle}" type="button" data-resize-handle="${handle}" title="Ajustar ${handle}" aria-label="Ajustar alça ${handle}"></button>`).join("")}</div>`
      : "";
    layer.innerHTML = `${findingMarkers}${candidateMarkers}${resizeOverlay}`;
    layer.querySelectorAll(".marker:not(.candidate-marker)").forEach((marker) => marker.addEventListener("click", (event) => { event.stopPropagation(); beginResize(marker.dataset.findingId); document.querySelector(`[data-card-id="${CSS.escape(marker.dataset.findingId)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }));
    layer.querySelectorAll("[data-candidate-id]").forEach((marker) => marker.addEventListener("click", (event) => { event.stopPropagation(); state.selectedCandidateId = marker.dataset.candidateId; state.selectedFindingId = null; renderMarkers(); renderFindings(); document.querySelector(`[data-candidate-card-id="${CSS.escape(state.selectedCandidateId)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }));
    layer.querySelectorAll("[data-resize-handle]").forEach((handle) => handle.addEventListener("pointerdown", startResizePointer));
  }

  function bindFindingList(list) {
    list.querySelectorAll(".finding-card").forEach((card) => card.addEventListener("click", () => { state.selectedFindingId = card.dataset.cardId; renderMarkers(); renderFindings(); }));
    list.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", (event) => { event.stopPropagation(); updateFinding(button.dataset.findingId, button.dataset.action); }));
    list.querySelectorAll("[data-reclassify]").forEach((select) => select.addEventListener("change", (event) => { event.stopPropagation(); if (select.value) updateFinding(select.dataset.findingId, "reclassify", { itemId: select.value }); }));
  }

  function renderFindings() {
    const all = currentFindings(); const pending = all.filter((finding) => finding.reviewStatus === "suggested" && finding.confidence !== "alta");
    const highConfidence = all.filter((finding) => finding.reviewStatus !== "rejected" && finding.confidence === "alta");
    const autoApproved = all.filter((finding) => finding.reviewStatus === "accepted" && finding.evidence?.autoApproved);
    const highConfidencePending = highConfidence.filter((finding) => finding.reviewStatus === "suggested");
    const pendingCandidates = currentCandidates().filter((candidate) => candidate.status === "ambiguous" || candidate.status === "unclassified");
    const activeFindings = all.filter((finding) => finding.reviewStatus !== "rejected");
    byId("finding-count").textContent = String(activeFindings.length);
    byId("pending-count").textContent = String(pending.length);

    const sourceNames = { vector: "leitura vetorial", cv: "visão local", ocr: "OCR", jev: "Jev", muse: "Muse", manual: "inclusão manual" };
    const sourceCounts = new Map();
    activeFindings.forEach((finding) => sourceCounts.set(finding.source || "visual", (sourceCounts.get(finding.source || "visual") || 0) + 1));
    const sourceSummary = [...sourceCounts.entries()].map(([source, count]) => `${count} ${sourceNames[source] || source}`).join(", ");
    const breakdown = [];
    if (activeFindings.length) breakdown.push(`${activeFindings.length} ocorrências registradas: ${sourceSummary}.`);
    if (pending.length) breakdown.push(`${pending.length} precisam de conferência individual.`);
    if (autoApproved.length) breakdown.push(`${autoApproved.length} ocorrência(s) de alta confiança com nota mínima de 7/10 foram aprovadas automaticamente.`);
    if (highConfidencePending.length) breakdown.push(`${highConfidencePending.length} outra(s) ocorrência(s) de alta confiança aparecem abaixo e serão incluídas na aprovação final.`);
    if (pendingCandidates.length) breakdown.push(`${pendingCandidates.length} candidatos ainda não têm uma correspondência segura e não entram no total.`);
    if (state.analysis?.status === "ready_for_review" && activeFindings.length && !(state.analysis?.summary?.acceptedFindings > 0)) breakdown.push("Nenhuma sugestão foi aprovada ainda.");
    const reviewBreakdown = byId("review-breakdown");
    reviewBreakdown.textContent = breakdown.join(" ");
    reviewBreakdown.hidden = breakdown.length === 0;

    const visible = state.showAll ? all : pending;
    const list = byId("finding-list");
    byId("finding-empty").hidden = visible.length !== 0;
    list.hidden = visible.length === 0;
    list.innerHTML = visible.map((finding) => findingCard(finding)).join("");
    bindFindingList(list);

    const highConfidenceSection = byId("high-confidence-review");
    const highConfidenceList = byId("high-confidence-list");
    byId("high-confidence-count").textContent = String(highConfidence.length);
    highConfidenceSection.hidden = state.showAll || highConfidence.length === 0;
    highConfidenceList.innerHTML = highConfidence.map((finding) => findingCard(finding)).join("");
    bindFindingList(highConfidenceList);

    const candidateReview = byId("candidate-review");
    byId("candidate-pending-count").textContent = String(pendingCandidates.length);
    candidateReview.hidden = pendingCandidates.length === 0;
    byId("candidate-list").innerHTML = pendingCandidates.map((candidate) => candidateCard(candidate)).join("");
    byId("candidate-list").querySelectorAll(".candidate-card").forEach((card) => card.addEventListener("click", () => { state.selectedCandidateId = card.dataset.candidateCardId; state.selectedFindingId = null; renderMarkers(); renderFindings(); }));
    byId("candidate-list").querySelectorAll("[data-candidate-action]").forEach((button) => button.addEventListener("click", (event) => { event.stopPropagation(); updateCandidate(button.dataset.candidateId, button.dataset.candidateAction); }));
    byId("candidate-list").querySelectorAll("[data-candidate-classify]").forEach((select) => select.addEventListener("change", (event) => { event.stopPropagation(); if (select.value) updateCandidate(select.dataset.candidateId, "classify", select.value); }));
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

  function findingCard(finding) {
    const status = finding.reviewStatus === "accepted" && finding.evidence?.autoApproved
      ? "Aprovada automaticamente · alta confiança"
      : finding.reviewStatus === "suggested" && finding.confidence === "alta" ? "Alta confiança · pronta para aprovação" : finding.reviewStatus === "suggested" ? "Precisa conferir" : finding.reviewStatus === "rejected" ? "Descartado" : finding.reviewStatus === "corrected" ? "Corrigido" : "Aceito";
    const choices = catalogOptions(reviewCatalogItems(), finding.itemId);
    const sourceLabel = ({ vector: "Leitura vetorial", cv: "Visão local", ocr: "OCR", jev: "Jev", muse: "Muse", manual: "Adicionado manualmente" })[finding.source] || finding.source || "visual";
    const score = Number(finding.evidence?.confidenceScore);
    const confidenceScore = Number.isFinite(score) ? `<b class="confidence-score">${Math.max(0, Math.min(10, Math.floor(score * 10)))}/10</b>` : "";
    const confidenceTitle = Number.isFinite(score) ? `Índice de confiança ${Math.round(score * 100)}%; notas a partir de 7/10 podem ser aprovadas automaticamente.` : "Nível de confiança da evidência";
    return `<article class="finding-card ${finding.reviewStatus} ${finding.id === state.selectedFindingId ? "selected" : ""}" data-card-id="${escapeAttr(finding.id)}"><div class="finding-top"><div><strong>${escapeHtml(finding.item?.name || finding.itemId)}</strong><small>${escapeHtml(status)} · ${escapeHtml(sourceLabel)}</small></div><span class="confidence ${finding.confidence}" title="${escapeAttr(confidenceTitle)}"><span>${escapeHtml(finding.confidence)}</span>${confidenceScore}</span></div><div class="finding-reason">${escapeHtml(finding.evidence?.reason || "Sugestão encontrada na planta")}</div>${visualEvidenceLine(finding.evidence)}<div class="finding-actions">${finding.reviewStatus !== "accepted" && finding.reviewStatus !== "corrected" ? `<button type="button" data-action="accept" data-finding-id="${escapeAttr(finding.id)}">✓ Aceitar</button>` : ""}${finding.reviewStatus !== "rejected" ? `<button type="button" class="reject-action" data-action="reject" data-finding-id="${escapeAttr(finding.id)}">× Descartar</button><button type="button" data-action="move" data-finding-id="${escapeAttr(finding.id)}">⌖ Corrigir posição</button><button type="button" data-action="resize" data-finding-id="${escapeAttr(finding.id)}">▣ Ajustar área</button>` : ""}<select class="reclassify-select" data-reclassify="true" data-finding-id="${escapeAttr(finding.id)}" aria-label="Reclassificar item"><option value="">Reclassificar item…</option>${choices}</select></div></article>`;
  }

  function candidateCard(candidate) {
    const ambiguous = candidate.status === "ambiguous";
    const alternatives = (candidate.alternatives || []).map((alternative) => alternative.item?.name || alternative.itemId).filter(Boolean);
    const choices = catalogOptions(reviewCatalogItems(candidate));
    const scopeHint = state.analysis?.activeItemIds?.length
      ? "As sugestões aparecem primeiro. Os demais itens IT4 e as sinalizações da planta ficam disponíveis na lista."
      : "A legenda não foi associada; mostramos todos os itens IT4 e os códigos de sinalização da planta para você escolher.";
    const jevConfidence = Number(candidate.evidence?.modelConfidence);
    const suggestion = candidate.evidence?.source === "jev"
      ? alternatives.length
        ? `O Jev sugere ${escapeHtml(alternatives[0])}${Number.isFinite(jevConfidence) ? ` (confiança ${Math.round(jevConfidence * 100)}%)` : ""}. Confira a opção antes de confirmar.`
        : "O Jev avaliou este candidato, mas não encontrou uma correspondência segura."
      : alternatives.length ? `Possíveis correspondências: ${alternatives.map(escapeHtml).join(", ")}.` : "A marcação foi encontrada, mas ainda não recebeu uma correspondência segura.";
    return `<article class="candidate-card ${ambiguous ? "ambiguous" : "unclassified"} ${candidate.candidateId === state.selectedCandidateId ? "selected" : ""}" data-candidate-card-id="${escapeAttr(candidate.candidateId)}"><div class="finding-top"><div><strong>${ambiguous ? "Escolha a correspondência" : "Item não classificado"}</strong><small>${escapeHtml(candidate.evidence?.anchorText ? `Rótulo próximo: ${candidate.evidence.anchorText}` : "Símbolo visual sem rótulo seguro")}</small></div><span class="confidence baixa">conferir</span></div><div class="finding-reason">${suggestion}</div>${visualEvidenceLine(candidate.evidence)}<small class="candidate-scope-hint">${escapeHtml(scopeHint)}</small><small class="candidate-action-hint">Escolha uma opção para confirmar; a seleção é salva automaticamente.</small><div class="candidate-actions"><select data-candidate-classify="true" data-candidate-id="${escapeAttr(candidate.candidateId)}" aria-label="Escolher item para o candidato"><option value="">Escolher o item correspondente…</option>${choices}</select><button type="button" class="reject-action" data-candidate-action="reject" data-candidate-id="${escapeAttr(candidate.candidateId)}">Descartar</button></div></article>`;
  }

  function resetResizeState() {
    state.resizeFindingId = null;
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
    state.resizeFindingId = findingId;
    state.resizeDraft = copyBbox(finding.bbox);
    state.resizeSession = null;
    setViewerMode("Arraste os cantos ou as bordas para ajustar a área", { resize: true });
    renderMarkers();
    renderFindings();
    showToast("Ajuste a caixa até ela cobrir somente o item. Depois salve a área.");
  }

  async function saveResize() {
    const findingId = state.resizeFindingId;
    const bbox = state.resizeDraft && copyBbox(state.resizeDraft);
    if (!findingId || !bbox) return;
    const button = byId("save-resize-button");
    button.disabled = true;
    try {
      await request(`/api/v1/analyses/${state.analysisId}/findings/${findingId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "resize", bbox }) });
      resetResizeState();
      clearViewerMode();
      await reloadData();
      showToast("Área da ocorrência ajustada.");
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  function cancelResize() {
    if (!state.resizeFindingId) return;
    resetResizeState();
    clearViewerMode();
    renderMarkers();
    renderFindings();
    showToast("Ajuste da área cancelado.");
  }

  async function updateFinding(findingId, action, extra = {}) {
    if (action === "resize") { beginResize(findingId); return; }
    if (state.resizeFindingId) { resetResizeState(); clearViewerMode(); }
    if (action === "move") { state.moveFindingId = findingId; setViewerMode("Clique na posição correta na planta"); showToast("Agora clique na posição correta da ocorrência."); return; }
    try { await request(`/api/v1/analyses/${state.analysisId}/findings/${findingId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...extra }) }); await reloadData(); showToast(action === "reject" ? "Ocorrência descartada." : "Ocorrência atualizada."); } catch (error) { showToast(error.message); }
  }

  async function updateCandidate(candidateId, action, itemId) {
    try {
      await request(`/api/v1/analyses/${state.analysisId}/candidates/${encodeURIComponent(candidateId)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...(itemId ? { itemId } : {}) }) });
      state.selectedCandidateId = null;
      await reloadData();
      showToast(action === "reject" ? "Candidato descartado." : "Candidato classificado e incluído na revisão.");
    } catch (error) { showToast(error.message); }
  }

  async function reloadData() {
    const [analysisPayload, sheetsPayload, findingsPayload, candidatesPayload, tracePayload] = await Promise.all([request(`/api/v1/analyses/${state.analysisId}`), request(`/api/v1/analyses/${state.analysisId}/sheets`), request(`/api/v1/analyses/${state.analysisId}/findings`), request(`/api/v1/analyses/${state.analysisId}/candidates`), request(`/api/v1/analyses/${state.analysisId}/events`)]);
    state.analysis = analysisPayload.analysis; state.sheets = sheetsPayload.sheets; state.findings = findingsPayload.findings; state.candidates = candidatesPayload.candidates || [];
    state.traceEvents = tracePayload.events || [];
    state.traceMeta = { ...emptyTraceMeta(), ...tracePayload };
    if (!state.currentSheetId || !state.sheets.some((sheet) => sheet.id === state.currentSheetId)) state.currentSheetId = state.sheets[0]?.id || null;
    renderAnalysis(); renderTrace(); renderSheets(); await renderViewer(); renderFindings();
    await loadHistory();
    if (processingStatuses.includes(state.analysis.status)) schedulePoll(); else clearTimeout(state.pollTimer);
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(async () => {
      try {
        await reloadData();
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
    muse_batch_started: "Lote visual enviado",
    muse_batch_heartbeat: "Worker ainda processando lote",
    muse_batch_completed: "Lote visual concluído",
    muse_batch_failed: "Lote visual falhou",
    muse_page_completed: "Prancha comparada",
    muse_page_failed: "Prancha visual falhou",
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
    jev_configuration_invalid: "Configuração do Jev incompleta",
    jev_selected_over_muse: "Jev configurado como classificador prioritário",
    ai_skipped_no_active_scope: "Sem itens ativos na legenda",
    jev_page_completed: "Jev concluiu a prancha",
    jev_page_failed: "Decisão Jev falhou",
    candidate_validation_completed: "Candidatos preservados para revisão",
    pipeline_output_saving_started: "Salvando resultado da análise",
    pipeline_output_saved: "Resultado salvo",
    reports_generation_started: "Gerando relatórios",
    reports_generated: "Relatórios gerados",
    queue_job_active: "Worker assumiu o processamento",
    analysis_worker_heartbeat: "Worker ainda processando a análise",
    queue_job_stalled: "Worker perdeu a comunicação",
    queue_job_failed: "Falha registrada na fila",
    queue_job_completed: "Fila recebeu a conclusão",
    analysis_marked_failed: "Análise marcada como falha",
    analysis_ready: "Análise pronta",
    analysis_failed: "Análise falhou"
  };

  function traceDetails(event) {
    const priority = ["stage", "page", "pageNumber", "attempt", "batchIndex", "batchCount", "processedCandidates", "totalCandidates", "retryCandidates", "candidatesWithShapeDescription", "candidatesWithSpatialText", "candidatesWithExpandedShape", "candidatesWithRetryText", "candidatesWithVisualVectors", "candidates", "it4ItemDescriptions", "candidatesWithProjectText", "candidatesWithLocalVisualRanking", "selectedAttempt1", "selectedAttempt2", "retryChangedChoices", "retryImprovedScores", "retryAutoAccepted", "classified", "decisions", "pages", "progressPercent", "percent", "status", "elapsedMs", "durationMs", "warnings", "reason", "message", "model", "jevModel", "filename", "maxPages", "previewDpi", "visionDpi"];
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
    byId("trace-count").textContent = `${totalEvents} ${totalEvents === 1 ? "evento" : "eventos"}${time ? ` · última ${time}` : ""}`;
    if (!events.length) { list.innerHTML = `<p class="trace-empty">O processo aparecerá aqui conforme a análise avançar.</p>`; return; }
    list.innerHTML = events.slice(-80).map((event) => {
      const date = event.timestamp ? new Date(event.timestamp) : null;
      const time = date && !Number.isNaN(date.getTime()) ? date.toLocaleTimeString("pt-BR") : "—";
      const label = traceLabels[event.event] || event.event;
      return `<div class="trace-event ${escapeAttr(event.level || "info")}"><time>${escapeHtml(time)}</time><div><strong>${escapeHtml(label)}</strong>${traceDetails(event) ? `<small>${escapeHtml(traceDetails(event))}</small>` : ""}</div></div>`;
    }).join("");
    list.scrollTop = list.scrollHeight;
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
    byId("summary-state-help").textContent = approved ? "Relatórios liberados" : summary.pendingReview ? `${summary.pendingReview} para conferir${highConfidenceJev ? ` · ${highConfidenceJev} Jev alta confiança` : ""}` : pendingCandidates ? `${pendingCandidates} ponto(s) precisam de decisão` : "Aprovação ainda necessária";
  }

  function renderResults() {
    const ready = ["ready_for_review", "approved"].includes(state.analysis?.status); byId("results-section").hidden = !ready; if (!ready) return;
    const approved = state.analysis.status === "approved";
    byId("results-title").textContent = approved ? "Resumo para download" : "Prévia da quantificação";
    byId("results-help").textContent = approved ? "Os arquivos refletem somente as ocorrências aceitas ou corrigidas." : "Os números abaixo são sugestões. Confira as marcações e aprove a análise para liberar os arquivos.";
    const body = byId("results-body");
    const reportItemIds = [...new Set([...(state.analysis.activeItemIds || []), ...state.findings.filter((finding) => finding.reviewStatus !== "rejected").map((finding) => finding.itemId)])];
    body.innerHTML = reportItemIds.map((itemId) => { const item = state.catalog.find((candidate) => candidate.id === itemId); const total = state.findings.filter((finding) => finding.itemId === itemId && finding.reviewStatus !== "rejected").length; const line = item?.measurementType === "line_area"; return `<tr><td>${escapeHtml(item?.name || itemId)}</td><td>${escapeHtml(item?.category || "")}</td><td>${escapeHtml(item?.unit || "")}</td><td>${line ? "—" : total}</td><td class="table-status ${approved ? "approved" : ""}">${line ? "Revisar medição" : approved ? "Aprovado" : "Rascunho"}</td></tr>`; }).join("");
    const base = `/api/v1/analyses/${state.analysisId}/artifacts`; byId("csv-link").href = `${base}/csv`; byId("md-link").href = `${base}/md`; byId("csv-link").hidden = !approved; byId("md-link").hidden = !approved;
  }

  async function loadCatalog() { const payload = await request("/api/v1/catalog/items"); state.catalog = payload.items; }

  uploadForm.addEventListener("submit", async (event) => {
    event.preventDefault(); const file = fileInput.files[0]; if (!file) { byId("file-error").textContent = "Escolha a planta em PDF para começar."; byId("file-error").hidden = false; return; }
    setStartLoading(true);
    try { const formData = new FormData(uploadForm); const payload = await request("/api/v1/analyses", { method: "POST", body: formData }); state.analysisId = payload.analysis.id; rememberAnalysis(state.analysisId); state.analysis = payload.analysis; state.traceEvents = []; state.traceMeta = emptyTraceMeta(); state.currentSheetId = null; showWork(); await loadCatalog(); await reloadData(); } catch (error) { byId("file-error").textContent = error.message; byId("file-error").hidden = false; } finally { setStartLoading(false); }
  });
  fileInput.addEventListener("change", () => setFile(fileInput.files[0]));
  ["dragenter", "dragover"].forEach((eventName) => dropzone.addEventListener(eventName, (event) => { event.preventDefault(); dropzone.classList.add("dragging"); }));
  ["dragleave", "drop"].forEach((eventName) => dropzone.addEventListener(eventName, (event) => { event.preventDefault(); dropzone.classList.remove("dragging"); }));
  dropzone.addEventListener("drop", (event) => { const file = event.dataTransfer.files[0]; if (file) { const transfer = new DataTransfer(); transfer.items.add(file); fileInput.files = transfer.files; setFile(file); } });
  dropzone.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); fileInput.click(); } });
  byId("new-analysis-button").addEventListener("click", () => { clearTimeout(state.pollTimer); state.analysisId = null; state.analysis = null; state.findings = []; state.candidates = []; state.history = { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null, busy: false }; state.traceEvents = []; state.traceMeta = emptyTraceMeta(); state.sheets = []; state.currentSheetId = null; state.selectedCandidateId = null; state.zoom = 1; state.pan = null; state.drag = null; resetResizeState(); clearViewerMode(); renderHistory(); fileInput.value = ""; byId("project-name").value = ""; byId("file-title").textContent = "Arraste o PDF aqui"; byId("file-subtitle").textContent = "ou clique para escolher um arquivo"; showStart(); });
  byId("continue-later-button").addEventListener("click", () => { clearTimeout(state.pollTimer); state.moveFindingId = null; state.addItemId = null; resetResizeState(); clearViewerMode(); showStart(); showToast("Tudo certo — a análise continua no servidor. Você pode voltar quando quiser."); });
  byId("background-list").addEventListener("click", (event) => { const button = event.target.closest("[data-open-analysis]"); if (button) void openAnalysis(button.dataset.openAnalysis); });
  byId("retry-button").addEventListener("click", () => { if (state.analysisId) reloadData().then(() => showToast("Situação atualizada.")).catch((error) => showToast(error.message)); });
  byId("trace-panel").addEventListener("toggle", () => { if (byId("trace-panel").open) void loadTrace(); });
  byId("filter-pending").addEventListener("click", () => { state.showAll = false; byId("filter-pending").classList.add("active"); byId("filter-all").classList.remove("active"); renderFindings(); });
  byId("filter-all").addEventListener("click", () => { state.showAll = true; byId("filter-all").classList.add("active"); byId("filter-pending").classList.remove("active"); renderFindings(); });
  byId("undo-button").addEventListener("click", () => void applyHistory("undo"));
  byId("redo-button").addEventListener("click", () => void applyHistory("redo"));
  byId("zoom-out").addEventListener("click", () => stepZoom(-1));
  byId("zoom-in").addEventListener("click", () => stepZoom(1));
  byId("zoom-fit").addEventListener("click", () => setZoom(1));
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
    if (event.button !== 0 || byId("sheet-image").hidden || state.addItemId || state.moveFindingId || state.resizeFindingId || state.resizeSession) return;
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
  viewerStage.addEventListener("pointerup", finishPan);
  viewerStage.addEventListener("pointercancel", finishPan);
  byId("approve-button").addEventListener("click", async () => { const button = byId("approve-button"); button.disabled = true; try { const payload = await request(`/api/v1/analyses/${state.analysisId}/approve`, { method: "POST" }); state.analysis = payload.analysis; await reloadData(); showToast("Análise aprovada. Os relatórios estão prontos para download."); } catch (error) { showToast(error.message); } finally { button.disabled = false; } });

  byId("add-occurrence-button").addEventListener("click", () => { if (!state.currentSheetId) { showToast("Escolha uma prancha antes de adicionar um item."); return; } const select = byId("add-item"); const items = reviewCatalogItems(); select.innerHTML = catalogOptions(items); if (!items.length) { showToast("O catálogo IT4 ainda não foi carregado."); return; } byId("add-dialog").showModal(); });
  byId("close-dialog").addEventListener("click", () => byId("add-dialog").close()); byId("cancel-add").addEventListener("click", () => byId("add-dialog").close());
  byId("add-form").addEventListener("submit", (event) => { event.preventDefault(); state.addItemId = byId("add-item").value; byId("add-dialog").close(); setViewerMode("Clique no símbolo correspondente na planta"); showToast("Agora clique no ponto correspondente na planta."); });
  byId("viewer-stage").addEventListener("click", async (event) => {
    if (state.didPan) { state.didPan = false; return; }
    if (!state.currentSheetId || (!state.addItemId && !state.moveFindingId)) return;
    const image = byId("sheet-image"); if (image.hidden) return; const rect = image.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return; const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)); const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)); const bbox = { x: Math.min(.976, Math.max(0, x - .012)), y: Math.min(.976, Math.max(0, y - .012)), width: .024, height: .024, coordinateSpace: "normalized" };
    try { if (state.moveFindingId) await request(`/api/v1/analyses/${state.analysisId}/findings/${state.moveFindingId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "move", bbox }) }); else await request(`/api/v1/analyses/${state.analysisId}/findings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sheetId: state.currentSheetId, itemId: state.addItemId, bbox }) }); state.addItemId = null; state.moveFindingId = null; clearViewerMode(); await reloadData(); showToast("Ocorrência atualizada na planta."); } catch (error) { showToast(error.message); }
  });

  byId("toggle-document-sidebar").addEventListener("click", () => setSidebar("document", !state.sidebar.document));
  byId("toggle-review-sidebar").addEventListener("click", () => setSidebar("review", !state.sidebar.review));
  document.querySelectorAll("[data-sidebar-open]").forEach((button) => button.addEventListener("click", () => setSidebar(button.dataset.sidebarOpen, false)));
  initializeSidebarState();
  renderHistory();

  document.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
    const key = event.key.toLowerCase();
    if (key === "z") {
      event.preventDefault();
      void applyHistory(event.shiftKey ? "redo" : "undo");
    } else if (key === "y") {
      event.preventDefault();
      void applyHistory("redo");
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

  const rememberedAnalysis = new URLSearchParams(window.location.search).get("analysis") || localStorage.getItem(analysisStorageKey) || readAnalysisIds()[0];
  if (rememberedAnalysis) {
    void openAnalysis(rememberedAnalysis);
  } else void refreshBackgroundCard();
})();
