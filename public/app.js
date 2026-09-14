(() => {
  "use strict";

  const state = {
    analysisId: null,
    analysis: null,
    sheets: [],
    findings: [],
    catalog: [],
    currentSheetId: null,
    selectedFindingId: null,
    showAll: false,
    moveFindingId: null,
    addItemId: null,
    previewUrl: null,
    pollTimer: null,
    backgroundTimer: null,
    toastTimer: null,
    zoom: 1
  };

  const $ = (selector) => document.querySelector(selector);
  const byId = (id) => document.getElementById(id);
  const startScreen = byId("start-screen");
  const workScreen = byId("work-screen");
  const uploadForm = byId("upload-form");
  const dropzone = byId("dropzone");
  const fileInput = byId("pdf-file");
  const analysisStorageKey = "planvision-analysis-id";
  const analysisHistoryKey = "planvision-analysis-history";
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

  function statusInfo(status) {
    return ({ queued: ["Na fila", "QUE NA FILA", "status-queued"], inspecting: ["Lendo PDF", "LENDO PDF", "status-inspecting"], detecting: ["Encontrando símbolos", "LOCALIZANDO SÍMBOLOS", "status-detecting"], validating: ["Preparando revisão", "PREPARANDO REVISÃO", "status-validating"], ready_for_review: ["Pronto para conferir", "PRONTO PARA CONFERÊNCIA", "status-ready"], approved: ["Aprovado", "APROVADO", "status-approved"], failed: ["Falhou", "ATENÇÃO", "status-failed"] })[status] || [status, "ANÁLISE", "status-queued"];
  }

  function backgroundDescription(analysis) {
    const [label] = statusInfo(analysis.status);
    if (processingStatuses.includes(analysis.status)) return [`${label} em segundo plano`, `${analysis.progressStage} · você pode voltar quando estiver pronto.`];
    if (analysis.status === "ready_for_review") return ["Pronta para conferência", "Abra para revisar as marcações antes de aprovar."];
    if (analysis.status === "approved") return ["Relatórios liberados", "Abra para baixar a planilha e o relatório."];
    return ["Análise com atenção", "Abra para ver o erro e tentar novamente."];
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
    state.currentSheetId = null;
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
    byId("analysis-name").textContent = analysis.name;
    byId("analysis-file").textContent = `${analysis.originalFilename} · criada em ${new Date(analysis.createdAt).toLocaleString("pt-BR")}`;
    const badge = byId("analysis-status"); badge.textContent = info[0]; badge.className = `status-badge ${info[2]}`;
    byId("progress-kicker").textContent = info[1];
    byId("progress-stage").textContent = analysis.progressStage;
    byId("progress-percent").textContent = `${analysis.progressPercent}%`;
    byId("progress-bar").style.width = `${Math.max(0, Math.min(100, analysis.progressPercent))}%`;
    byId("progress-help").textContent = analysis.status === "ready_for_review" ? "As marcações estão prontas. Confira os itens pendentes antes de aprovar." : analysis.status === "approved" ? "Relatórios liberados para download." : "Você pode sair desta tela: a análise continua no servidor e ficará disponível para voltar depois.";
    byId("approve-button").hidden = !["ready_for_review"].includes(analysis.status);
    byId("continue-later-button").hidden = !state.analysisId || analysis.status === "failed";
    byId("workspace").hidden = !["ready_for_review", "approved"].includes(analysis.status);
    byId("progress-card").hidden = analysis.status === "approved";
    byId("error-card").hidden = analysis.status !== "failed";
    byId("analysis-error").textContent = analysis.errorMessage || "Tente enviar o PDF novamente.";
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
    state.currentSheetId = sheetId; state.selectedFindingId = null; state.moveFindingId = null;
    renderSheets(); renderViewer(); renderFindings();
  }

  function currentSheet() { return state.sheets.find((sheet) => sheet.id === state.currentSheetId); }
  function currentFindings() { return state.findings.filter((finding) => finding.sheetId === state.currentSheetId); }

  const zoomSteps = [1, 1.25, 1.5, 2, 2.5, 3, 4];

  function applyZoom() {
    const image = byId("sheet-image");
    const stage = byId("viewer-stage");
    const fitted = state.zoom === 1;
    image.style.width = fitted ? "" : `${state.zoom * 100}%`;
    image.style.maxWidth = fitted ? "" : "none";
    image.style.maxHeight = fitted ? "" : "none";
    stage.classList.toggle("zoomed", !fitted);
    byId("zoom-level").textContent = fitted ? "Ajustar" : `${Math.round(state.zoom * 100)}%`;
    byId("zoom-out").disabled = fitted || image.hidden;
    byId("zoom-in").disabled = state.zoom >= zoomSteps[zoomSteps.length - 1] || image.hidden;
    byId("zoom-fit").disabled = fitted || image.hidden;
    renderMarkers();
  }

  function setZoom(value, pointer) {
    const index = zoomSteps.reduce((best, step, candidateIndex) => Math.abs(step - value) < Math.abs(zoomSteps[best] - value) ? candidateIndex : best, 0);
    const next = zoomSteps[index];
    if (next === state.zoom) return;
    const stage = byId("viewer-stage");
    const image = byId("sheet-image");
    const ratio = next / state.zoom;
    const stageRect = stage.getBoundingClientRect();
    const imageRect = image.getBoundingClientRect();
    const hasPointerAnchor = Boolean(pointer && !image.hidden && imageRect.width > 0 && pointer.clientX >= imageRect.left && pointer.clientX <= imageRect.right && pointer.clientY >= imageRect.top && pointer.clientY <= imageRect.bottom);
    const pointerAnchor = hasPointerAnchor ? {
      x: (pointer.clientX - imageRect.left) / imageRect.width,
      y: (pointer.clientY - imageRect.top) / imageRect.height,
      viewportX: pointer.clientX - stageRect.left,
      viewportY: pointer.clientY - stageRect.top
    } : null;
    const focusX = stage.scrollLeft + stage.clientWidth / 2;
    const focusY = stage.scrollTop + stage.clientHeight / 2;
    state.zoom = next;
    applyZoom();
    if (next > 1) {
      if (pointerAnchor) {
        const updatedStageRect = stage.getBoundingClientRect();
        const updatedImageRect = image.getBoundingClientRect();
        const contentLeft = updatedImageRect.left - updatedStageRect.left + stage.scrollLeft;
        const contentTop = updatedImageRect.top - updatedStageRect.top + stage.scrollTop;
        stage.scrollLeft = Math.max(0, contentLeft + pointerAnchor.x * updatedImageRect.width - pointerAnchor.viewportX);
        stage.scrollTop = Math.max(0, contentTop + pointerAnchor.y * updatedImageRect.height - pointerAnchor.viewportY);
      } else {
        stage.scrollLeft = Math.max(0, focusX * ratio - stage.clientWidth / 2);
        stage.scrollTop = Math.max(0, focusY * ratio - stage.clientHeight / 2);
      }
    } else {
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }
    renderMarkers();
  }

  async function renderViewer() {
    const sheet = currentSheet(); const image = byId("sheet-image"); const empty = byId("viewer-empty");
    if (!sheet) { image.hidden = true; empty.hidden = false; state.zoom = 1; applyZoom(); byId("marker-layer").innerHTML = ""; return; }
    empty.hidden = true; image.hidden = false; byId("current-sheet-label").textContent = `PRANCHA ${sheet.pageNumber}`; byId("current-sheet-name").textContent = sheet.name || `Página ${sheet.pageNumber}`;
    state.zoom = 1;
    applyZoom();
    await loadImage(image, sheet.previewUrl); applyZoom(); await waitForLayout(); positionMarkerLayer();
  }

  function positionMarkerLayer() {
    const layer = byId("marker-layer"); const image = byId("sheet-image"); const stage = byId("viewer-stage");
    if (image.hidden || image.getBoundingClientRect().width <= 0) return;
    const imageRect = image.getBoundingClientRect(); const stageRect = stage.getBoundingClientRect();
    // Convert viewport coordinates back to the scroll content coordinates.
    // This keeps the layer anchored while the stage scrolls and preserves
    // sub-pixel alignment when the image is vertically centered at fit mode.
    layer.style.width = `${imageRect.width}px`;
    layer.style.height = `${imageRect.height}px`;
    layer.style.left = `${imageRect.left - stageRect.left + stage.scrollLeft}px`;
    layer.style.top = `${imageRect.top - stageRect.top + stage.scrollTop}px`;
  }

  function renderMarkers() {
    const layer = byId("marker-layer"); const findings = currentFindings();
    positionMarkerLayer();
    layer.innerHTML = findings.map((finding, index) => `<button class="marker ${finding.reviewStatus} ${finding.id === state.selectedFindingId ? "selected" : ""}" title="${escapeAttr(finding.item?.name || "Ocorrência")}" aria-label="${escapeAttr(finding.item?.name || `Ocorrência ${index + 1}`)}" data-finding-id="${escapeAttr(finding.id)}" style="left:${finding.bbox.x * 100}%;top:${finding.bbox.y * 100}%;width:${Math.max(finding.bbox.width * 100, 0.8)}%;height:${Math.max(finding.bbox.height * 100, 0.8)}%"></button>`).join("");
    layer.querySelectorAll(".marker").forEach((marker) => marker.addEventListener("click", (event) => { event.stopPropagation(); state.selectedFindingId = marker.dataset.findingId; renderMarkers(); renderFindings(); document.querySelector(`[data-card-id="${CSS.escape(state.selectedFindingId)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }));
  }

  function renderFindings() {
    const all = currentFindings(); const pending = all.filter((finding) => finding.reviewStatus === "suggested" && finding.confidence !== "alta");
    byId("finding-count").textContent = String(all.filter((finding) => finding.reviewStatus !== "rejected").length);
    byId("pending-count").textContent = String(pending.length);
    const visible = state.showAll ? all : pending;
    const list = byId("finding-list");
    byId("finding-empty").hidden = visible.length !== 0;
    list.hidden = visible.length === 0;
    list.innerHTML = visible.map((finding) => findingCard(finding)).join("");
    list.querySelectorAll(".finding-card").forEach((card) => card.addEventListener("click", () => { state.selectedFindingId = card.dataset.cardId; renderMarkers(); renderFindings(); }));
    list.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", (event) => { event.stopPropagation(); updateFinding(button.dataset.findingId, button.dataset.action); }));
    list.querySelectorAll("[data-reclassify]").forEach((select) => select.addEventListener("change", (event) => { event.stopPropagation(); if (select.value) updateFinding(select.dataset.findingId, "reclassify", { itemId: select.value }); }));
  }

  function findingCard(finding) {
    const status = finding.reviewStatus === "suggested" ? "Precisa conferir" : finding.reviewStatus === "rejected" ? "Descartado" : finding.reviewStatus === "corrected" ? "Corrigido" : "Aceito";
    const choices = state.catalog.filter((item) => state.analysis.activeItemIds.includes(item.id)).map((item) => `<option value="${escapeAttr(item.id)}" ${item.id === finding.itemId ? "selected" : ""}>${escapeHtml(item.name)}</option>`).join("");
    return `<article class="finding-card ${finding.reviewStatus} ${finding.id === state.selectedFindingId ? "selected" : ""}" data-card-id="${escapeAttr(finding.id)}"><div class="finding-top"><div><strong>${escapeHtml(finding.item?.name || finding.itemId)}</strong><small>${escapeHtml(status)} · ${escapeHtml(finding.source || "visual")}</small></div><span class="confidence ${finding.confidence}">${escapeHtml(finding.confidence)}</span></div><div class="finding-reason">${escapeHtml(finding.evidence?.reason || "Sugestão encontrada na planta")}</div><div class="finding-actions">${finding.reviewStatus !== "accepted" && finding.reviewStatus !== "corrected" ? `<button type="button" data-action="accept" data-finding-id="${escapeAttr(finding.id)}">✓ Aceitar</button>` : ""}${finding.reviewStatus !== "rejected" ? `<button type="button" class="reject-action" data-action="reject" data-finding-id="${escapeAttr(finding.id)}">× Descartar</button><button type="button" data-action="move" data-finding-id="${escapeAttr(finding.id)}">⌖ Corrigir posição</button>` : ""}<select class="reclassify-select" data-reclassify="true" data-finding-id="${escapeAttr(finding.id)}" aria-label="Reclassificar item"><option value="">Reclassificar item…</option>${choices}</select></div></article>`;
  }

  async function updateFinding(findingId, action, extra = {}) {
    if (action === "move") { state.moveFindingId = findingId; byId("viewer-mode").textContent = "Clique na posição correta na planta"; byId("viewer-mode").hidden = false; showToast("Agora clique na posição correta da ocorrência."); return; }
    try { await request(`/api/v1/analyses/${state.analysisId}/findings/${findingId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...extra }) }); await reloadData(); showToast(action === "reject" ? "Ocorrência descartada." : "Ocorrência atualizada."); } catch (error) { showToast(error.message); }
  }

  async function reloadData() {
    const [analysisPayload, sheetsPayload, findingsPayload] = await Promise.all([request(`/api/v1/analyses/${state.analysisId}`), request(`/api/v1/analyses/${state.analysisId}/sheets`), request(`/api/v1/analyses/${state.analysisId}/findings`)]);
    state.analysis = analysisPayload.analysis; state.sheets = sheetsPayload.sheets; state.findings = findingsPayload.findings;
    if (!state.currentSheetId || !state.sheets.some((sheet) => sheet.id === state.currentSheetId)) state.currentSheetId = state.sheets[0]?.id || null;
    renderAnalysis(); renderSheets(); await renderViewer(); renderFindings();
    if (["queued", "inspecting", "detecting", "validating"].includes(state.analysis.status)) schedulePoll(); else clearTimeout(state.pollTimer);
  }

  function schedulePoll() { clearTimeout(state.pollTimer); state.pollTimer = setTimeout(() => reloadData().catch((error) => showToast(error.message)), 1500); }

  function renderSummary() {
    const summary = state.analysis?.summary; if (!summary) return;
    const approved = state.analysis.status === "approved";
    byId("summary-accepted").textContent = String(approved ? summary.acceptedFindings : summary.totalFindings);
    byId("summary-accepted-label").textContent = approved ? "Ocorrências consideradas" : "Sugestões encontradas";
    byId("summary-accepted-help").textContent = approved ? "aceitas ou corrigidas" : "não rejeitadas até agora";
    byId("summary-items").textContent = String(summary.activeItems);
    byId("summary-sheets").textContent = String(summary.countedSheets);
    byId("summary-state").textContent = approved ? "Aprovado" : summary.pendingReview ? "Revisar" : "Pronto";
    byId("summary-state-help").textContent = approved ? "Relatórios liberados" : summary.pendingReview ? `${summary.pendingReview} ocorrência(s) pendente(s)` : "Aprovação ainda necessária";
  }

  function renderResults() {
    const ready = ["ready_for_review", "approved"].includes(state.analysis?.status); byId("results-section").hidden = !ready; if (!ready) return;
    const approved = state.analysis.status === "approved";
    byId("results-title").textContent = approved ? "Resumo para download" : "Prévia da quantificação";
    byId("results-help").textContent = approved ? "Os arquivos refletem somente as ocorrências aceitas ou corrigidas." : "Os números abaixo são sugestões. Confira as marcações e aprove a análise para liberar os arquivos.";
    const body = byId("results-body");
    body.innerHTML = (state.analysis.activeItemIds || []).map((itemId) => { const item = state.catalog.find((candidate) => candidate.id === itemId); const total = state.findings.filter((finding) => finding.itemId === itemId && finding.reviewStatus !== "rejected").length; const line = item?.measurementType === "line_area"; return `<tr><td>${escapeHtml(item?.name || itemId)}</td><td>${escapeHtml(item?.category || "")}</td><td>${escapeHtml(item?.unit || "")}</td><td>${line ? "—" : total}</td><td class="table-status ${approved ? "approved" : ""}">${line ? "Revisar medição" : approved ? "Aprovado" : "Rascunho"}</td></tr>`; }).join("");
    const base = `/api/v1/analyses/${state.analysisId}/artifacts`; byId("csv-link").href = `${base}/csv`; byId("md-link").href = `${base}/md`; byId("csv-link").hidden = !approved; byId("md-link").hidden = !approved;
  }

  async function loadCatalog() { const payload = await request("/api/v1/catalog/items"); state.catalog = payload.items; }

  uploadForm.addEventListener("submit", async (event) => {
    event.preventDefault(); const file = fileInput.files[0]; if (!file) { byId("file-error").textContent = "Escolha a planta em PDF para começar."; byId("file-error").hidden = false; return; }
    setStartLoading(true);
    try { const formData = new FormData(uploadForm); const payload = await request("/api/v1/analyses", { method: "POST", body: formData }); state.analysisId = payload.analysis.id; rememberAnalysis(state.analysisId); state.analysis = payload.analysis; state.currentSheetId = null; showWork(); await loadCatalog(); await reloadData(); } catch (error) { byId("file-error").textContent = error.message; byId("file-error").hidden = false; } finally { setStartLoading(false); }
  });
  fileInput.addEventListener("change", () => setFile(fileInput.files[0]));
  ["dragenter", "dragover"].forEach((eventName) => dropzone.addEventListener(eventName, (event) => { event.preventDefault(); dropzone.classList.add("dragging"); }));
  ["dragleave", "drop"].forEach((eventName) => dropzone.addEventListener(eventName, (event) => { event.preventDefault(); dropzone.classList.remove("dragging"); }));
  dropzone.addEventListener("drop", (event) => { const file = event.dataTransfer.files[0]; if (file) { const transfer = new DataTransfer(); transfer.items.add(file); fileInput.files = transfer.files; setFile(file); } });
  dropzone.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); fileInput.click(); } });
  byId("new-analysis-button").addEventListener("click", () => { clearTimeout(state.pollTimer); state.analysisId = null; state.analysis = null; state.findings = []; state.sheets = []; state.currentSheetId = null; state.zoom = 1; fileInput.value = ""; byId("project-name").value = ""; byId("file-title").textContent = "Arraste o PDF aqui"; byId("file-subtitle").textContent = "ou clique para escolher um arquivo"; showStart(); });
  byId("continue-later-button").addEventListener("click", () => { clearTimeout(state.pollTimer); state.moveFindingId = null; state.addItemId = null; byId("viewer-mode").hidden = true; showStart(); showToast("Tudo certo — a análise continua no servidor. Você pode voltar quando quiser."); });
  byId("background-list").addEventListener("click", (event) => { const button = event.target.closest("[data-open-analysis]"); if (button) void openAnalysis(button.dataset.openAnalysis); });
  byId("retry-button").addEventListener("click", () => { if (state.analysisId) reloadData().catch((error) => showToast(error.message)); });
  byId("filter-pending").addEventListener("click", () => { state.showAll = false; byId("filter-pending").classList.add("active"); byId("filter-all").classList.remove("active"); renderFindings(); });
  byId("filter-all").addEventListener("click", () => { state.showAll = true; byId("filter-all").classList.add("active"); byId("filter-pending").classList.remove("active"); renderFindings(); });
  byId("zoom-out").addEventListener("click", () => setZoom(state.zoom - 0.25));
  byId("zoom-in").addEventListener("click", () => setZoom(state.zoom + 0.25));
  byId("zoom-fit").addEventListener("click", () => setZoom(1));
  byId("viewer-stage").addEventListener("wheel", (event) => {
    if (!event.ctrlKey || byId("sheet-image").hidden) return;
    event.preventDefault();
    const currentIndex = Math.max(0, zoomSteps.indexOf(state.zoom));
    const direction = event.deltaY < 0 ? 1 : -1;
    const nextIndex = Math.max(0, Math.min(zoomSteps.length - 1, currentIndex + direction));
    setZoom(zoomSteps[nextIndex], { clientX: event.clientX, clientY: event.clientY });
  }, { passive: false });
  byId("approve-button").addEventListener("click", async () => { const button = byId("approve-button"); button.disabled = true; try { const payload = await request(`/api/v1/analyses/${state.analysisId}/approve`, { method: "POST" }); state.analysis = payload.analysis; await reloadData(); showToast("Análise aprovada. Os relatórios estão prontos para download."); } catch (error) { showToast(error.message); } finally { button.disabled = false; } });

  byId("add-occurrence-button").addEventListener("click", () => { if (!state.currentSheetId) { showToast("Escolha uma prancha antes de adicionar um item."); return; } const select = byId("add-item"); select.innerHTML = state.catalog.filter((item) => state.analysis.activeItemIds.includes(item.id)).map((item) => `<option value="${escapeAttr(item.id)}">${escapeHtml(item.name)}</option>`).join(""); if (!select.options.length) { showToast("Não encontramos itens ativos na legenda desta planta."); return; } byId("add-dialog").showModal(); });
  byId("close-dialog").addEventListener("click", () => byId("add-dialog").close()); byId("cancel-add").addEventListener("click", () => byId("add-dialog").close());
  byId("add-form").addEventListener("submit", (event) => { event.preventDefault(); state.addItemId = byId("add-item").value; byId("add-dialog").close(); byId("viewer-mode").textContent = "Clique no símbolo correspondente na planta"; byId("viewer-mode").hidden = false; showToast("Agora clique no ponto correspondente na planta."); });
  byId("viewer-stage").addEventListener("click", async (event) => {
    if (!state.currentSheetId || (!state.addItemId && !state.moveFindingId)) return;
    const image = byId("sheet-image"); if (image.hidden) return; const rect = image.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return; const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)); const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)); const bbox = { x: Math.min(.976, Math.max(0, x - .012)), y: Math.min(.976, Math.max(0, y - .012)), width: .024, height: .024, coordinateSpace: "normalized" };
    try { if (state.moveFindingId) await request(`/api/v1/analyses/${state.analysisId}/findings/${state.moveFindingId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "move", bbox }) }); else await request(`/api/v1/analyses/${state.analysisId}/findings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sheetId: state.currentSheetId, itemId: state.addItemId, bbox }) }); state.addItemId = null; state.moveFindingId = null; byId("viewer-mode").hidden = true; await reloadData(); showToast("Ocorrência atualizada na planta."); } catch (error) { showToast(error.message); }
  });

  if (typeof ResizeObserver !== "undefined") {
    const markerPositionObserver = new ResizeObserver(() => positionMarkerLayer());
    markerPositionObserver.observe(byId("viewer-stage"));
    markerPositionObserver.observe(byId("sheet-image"));
  }

  window.addEventListener("resize", () => { if (state.currentSheetId) renderMarkers(); });

  function escapeHtml(value) { return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]); }
  function escapeAttr(value) { return escapeHtml(value); }

  const rememberedAnalysis = new URLSearchParams(window.location.search).get("analysis") || localStorage.getItem(analysisStorageKey) || readAnalysisIds()[0];
  if (rememberedAnalysis) {
    void openAnalysis(rememberedAnalysis);
  } else void refreshBackgroundCard();
})();
