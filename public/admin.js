(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const state = { items: [], editing: null, wizardStep: 0, imageDraft: null, imageDraftRequestId: 0 };
  const loginView = $("login-view");
  const adminView = $("admin-view");

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  }

  function toast(message, error = false) {
    const element = $("toast");
    element.textContent = message;
    element.classList.toggle("error", error);
    element.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { element.hidden = true; }, 4200);
  }

  async function api(url, options = {}) {
    const response = await fetch(url, { ...options, credentials: "same-origin" });
    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.includes("application/json") ? await response.json() : await response.text();
    if (!response.ok) {
      if (response.status === 401 && url !== "/api/v1/admin/session") showLogin();
      if (payload?.error?.code === "ADMIN_AUTH_NOT_CONFIGURED") $("login-setup-help").hidden = false;
      throw new Error(payload?.error?.message || "Não foi possível concluir a operação");
    }
    return payload;
  }

  function showLogin() {
    loginView.hidden = false;
    adminView.hidden = true;
    $("logout-button").hidden = true;
  }

  function showAdmin() {
    loginView.hidden = true;
    adminView.hidden = false;
    $("logout-button").hidden = false;
  }

  function aliasesFromField() {
    return $("item-aliases").value.split(/[\n,;]/).map((alias) => alias.trim()).filter(Boolean);
  }

  function textLines(value) {
    return String(value || "").split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
  }

  function profileSummary(profile) {
    const sections = [];
    const global = [profile?.globalForm?.silhouette, ...(profile?.globalForm?.composition || [])].filter(Boolean);
    if (global.length) sections.push(`Grandes formas: ${[...new Set(global)].join("; ")}`);
    const appearance = [
      ...(profile?.appearance?.colors || []).map((color) => `cor ${color}`),
      ...(profile?.appearance?.fillAndTexture || []),
      profile?.appearance?.lineStyle
    ].filter(Boolean);
    if (appearance.length) sections.push(`Cores e texturas: ${[...new Set(appearance)].join("; ")}`);
    if (profile?.specificFeatures?.length) sections.push(`Formas específicas: ${[...new Set(profile.specificFeatures)].join("; ")}`);
    if (profile?.notObserved?.length) sections.push(`Não observado: ${[...new Set(profile.notObserved)].join("; ")}`);
    return sections.join(". ").slice(0, 4000);
  }

  function visualProfileForForm() {
    const globalLines = textLines($("item-visual-global").value);
    const inherited = state.imageDraft?.visualProfile || state.editing?.visualProfile || {};
    return {
      schemaVersion: "planvision.visual-description.v1",
      source: "human_reviewed",
      globalForm: { silhouette: globalLines[0] || "", composition: globalLines.slice(1) },
      appearance: {
        colors: textLines($("item-visual-colors").value),
        fillAndTexture: textLines($("item-visual-appearance").value),
        lineStyle: $("item-visual-line-style").value.trim()
      },
      specificFeatures: textLines($("item-visual-details").value),
      notObserved: Array.isArray(inherited.notObserved) ? inherited.notObserved : [],
      observationConfidence: inherited.observationConfidence || undefined
    };
  }

  function fillVisualProfile(profile, fallbackDescription = "", onlyEmpty = false) {
    const globalText = [profile?.globalForm?.silhouette, ...(profile?.globalForm?.composition || [])].filter(Boolean).join("\n");
    const fields = [
      ["item-visual-global", globalText],
      ["item-visual-colors", (profile?.appearance?.colors || []).join("\n")],
      ["item-visual-appearance", (profile?.appearance?.fillAndTexture || []).join("\n")],
      ["item-visual-line-style", profile?.appearance?.lineStyle || ""],
      ["item-visual-details", (profile?.specificFeatures || []).join("\n") || fallbackDescription]
    ];
    for (const [id, value] of fields) if (value && (!onlyEmpty || !$(id).value.trim())) $(id).value = value;
  }

  function renderExistingImages(item) {
    const container = $("existing-images");
    const images = item?.referenceImages || [];
    container.hidden = images.length === 0;
    container.innerHTML = images.map((image) => `<div class="existing-image"><img src="${escapeHtml(image.imageUrl)}" alt="Foto de referência de ${escapeHtml(item.name)}"><label><input type="checkbox" value="${escapeHtml(image.id)}" class="remove-image"> Remover</label></div>`).join("");
  }

  const wizardSteps = ["Imagens", "Identificação", "Descrição", "Contagem"];

  function setWizardStep(step) {
    state.wizardStep = Math.max(0, Math.min(wizardSteps.length - 1, step));
    document.querySelectorAll("[data-step-panel]").forEach((panel) => {
      panel.hidden = Number(panel.dataset.stepPanel) !== state.wizardStep;
    });
    document.querySelectorAll("[data-step-indicator]").forEach((indicator) => {
      const active = Number(indicator.dataset.stepIndicator) === state.wizardStep;
      if (active) indicator.setAttribute("aria-current", "step");
      else indicator.removeAttribute("aria-current");
      indicator.classList.toggle("complete", Number(indicator.dataset.stepIndicator) < state.wizardStep);
    });
    $("wizard-position").textContent = `Etapa ${state.wizardStep + 1} de ${wizardSteps.length} · ${wizardSteps[state.wizardStep]}`;
  }

  function openEditor() {
    $("editor-card").hidden = false;
    setWizardStep(0);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function renderImageDraft(draft) {
    const labels = {
      name: "Nome sugerido",
      category: "Categoria sugerida",
      description: "Significado sugerido",
      aliases: "Códigos legíveis"
    };
    const container = $("image-draft-fields");
    container.replaceChildren();
    let displayed = 0;
    for (const [key, label] of Object.entries(labels)) {
      const value = key === "aliases" ? (draft.aliases || []).join(", ") : draft[key];
      if (!value) continue;
      const row = document.createElement("div");
      row.className = "image-draft-field";
      const term = document.createElement("dt");
      term.textContent = label;
      const description = document.createElement("dd");
      description.textContent = value;
      row.append(term, description);
      container.appendChild(row);
      displayed += 1;
    }
    const visualSuggestion = draft.visualProfile ? profileSummary(draft.visualProfile) : draft.visualDescription;
    if (visualSuggestion) {
      const row = document.createElement("div");
      row.className = "image-draft-field visual-profile-draft";
      const term = document.createElement("dt");
      term.textContent = "Descrição visual em camadas";
      const description = document.createElement("dd");
      description.textContent = visualSuggestion;
      row.append(term, description);
      container.appendChild(row);
      displayed += 1;
    }
    $("image-draft-summary").textContent = displayed
      ? "Sugestões preenchidas nos campos vazios. Confira a leitura abaixo e revise os campos nas próximas etapas."
      : "A IA não encontrou informação suficiente para sugerir campos. Você pode preencher manualmente.";
    $("image-draft-applied").hidden = true;
    $("image-draft-card").hidden = false;
    return displayed;
  }

  function applyDraftToEmptyFields(draft) {
    const fields = {
      name: "item-name",
      category: "item-category",
      description: "item-description"
    };
    let applied = 0;
    for (const [key, id] of Object.entries(fields)) {
      if (!$(id).value.trim() && draft[key]) {
        $(id).value = draft[key];
        applied += 1;
      }
    }
    if (!$("item-aliases").value.trim() && draft.aliases?.length) {
      $("item-aliases").value = draft.aliases.join(", ");
      applied += 1;
    }
    if (draft.visualProfile) {
      const before = ["item-visual-global", "item-visual-colors", "item-visual-appearance", "item-visual-line-style", "item-visual-details"]
        .filter((id) => !$(id).value.trim()).length;
      fillVisualProfile(draft.visualProfile, draft.visualDescription || "", true);
      const after = ["item-visual-global", "item-visual-colors", "item-visual-appearance", "item-visual-line-style", "item-visual-details"]
        .filter((id) => !$(id).value.trim()).length;
      applied += before - after;
    } else if (draft.visualDescription && !$("item-visual-details").value.trim()) {
      $("item-visual-details").value = draft.visualDescription;
      applied += 1;
    }
    return applied;
  }

  function clearImageDraft() {
    state.imageDraftRequestId += 1;
    state.imageDraft = null;
    $("read-image-draft").disabled = false;
    $("image-draft-card").hidden = true;
    $("image-draft-fields").replaceChildren();
    $("image-draft-applied").hidden = true;
    $("image-assist-status").textContent = "";
  }

  function validateCurrentStep() {
    const panel = document.querySelector(`[data-step-panel="${state.wizardStep}"]`);
    const invalid = [...(panel?.querySelectorAll("[required]") || [])].find((field) => !field.checkValidity());
    if (!invalid) return true;
    invalid.reportValidity();
    invalid.focus();
    return false;
  }

  function resetEditor() {
    state.editing = null;
    clearImageDraft();
    $("symbol-form").reset();
    $("item-id").value = "";
    $("change-note").value = "Cadastro inicial";
    $("editor-kicker").textContent = "NOVO SÍMBOLO";
    $("editor-title").textContent = "Adicionar à biblioteca";
    $("editor-card").hidden = true;
    $("existing-images").hidden = true;
    $("existing-images").replaceChildren();
    $("editing-id").textContent = "";
    $("form-error").hidden = true;
    $("image-draft-card").hidden = true;
    $("image-draft-fields").replaceChildren();
    $("image-draft-applied").hidden = true;
    setWizardStep(0);
  }

  function editItem(id) {
    const item = state.items.find((candidate) => candidate.id === id);
    if (!item) return;
    state.editing = item;
    $("item-id").value = item.id;
    $("item-name").value = item.name;
    $("item-category").value = item.category;
    $("item-unit").value = item.unit;
    $("item-measurement").value = item.measurementType;
    $("item-description").value = item.description || "";
    fillVisualProfile(item.visualProfile, item.visualDescription || "");
    $("item-aliases").value = (item.aliases || []).join(", ");
    $("change-note").value = "Atualização da definição do símbolo";
    $("item-images").value = "";
    $("editor-kicker").textContent = `EDITANDO · V${item.itemVersion}`;
    $("editor-title").textContent = item.name;
    $("editing-id").textContent = `ID do banco: ${item.id}`;
    renderExistingImages(item);
    $("form-error").hidden = true;
    clearImageDraft();
    openEditor();
  }

  function renderItems() {
    const query = $("search-items").value.trim().toLocaleLowerCase("pt-BR");
    const includeInactive = $("show-inactive").checked;
    const items = state.items.filter((item) => (includeInactive || item.active)
      && (!query || [item.name, item.id, item.category, item.description, ...(item.aliases || [])].join(" ").toLocaleLowerCase("pt-BR").includes(query)));
    $("item-count").textContent = String(items.length);
    const count = (provenance) => state.items.filter((item) => item.provenance === provenance).length;
    $("library-status").textContent = `${state.items.filter((item) => item.active).length} ativos · ${state.items.filter((item) => !item.active).length} desativados · Seed IT4: ${count("it4_seed_original")} originais, ${count("it4_seed_edited")} editados · Cadastro próprio: ${count("custom_original")} originais, ${count("custom_edited")} editados. Edições criam novas versões.`;
    const grid = $("items-grid");
    if (!items.length) {
      grid.innerHTML = `<div class="symbol-empty">Nenhum item encontrado com esse filtro.</div>`;
      return;
    }
    grid.innerHTML = items.map((item) => {
      const edited = item.itemVersion > 1;
      const provenance = item.origin === "it4"
        ? `SEED IT4 CURADO · ${edited ? `EDITADO · V${item.itemVersion}` : "ORIGINAL · V1"}`
        : `CADASTRO PRÓPRIO · ${edited ? `EDITADO · V${item.itemVersion}` : "ORIGINAL · V1"}`;
      const provenanceClass = item.origin === "it4" ? (edited ? "seed-edited" : "seed-original") : (edited ? "custom-edited" : "custom-original");
      const meaning = item.description
        ? `<p class="symbol-description"><strong>Significado:</strong> ${escapeHtml(item.description)}</p>`
        : `<p class="symbol-description missing"><strong>Significado:</strong> não cadastrado</p>`;
      const visualDescription = item.visualDescription
        ? `<p class="symbol-description visual"><strong>Descrição visual:</strong> ${escapeHtml(item.visualDescription)}</p>`
        : `<p class="symbol-description missing"><strong>Descrição visual:</strong> ${item.origin === "it4" ? "não consta neste seed" : "não cadastrada"}</p>`;
      return `<article class="symbol-card ${item.active ? "" : "inactive"}">
      <div class="symbol-card-head"><div><h3>${escapeHtml(item.name)}</h3><div class="symbol-meta">${escapeHtml(item.category)} · ${escapeHtml(item.measurementType === "line_area" ? "linha/área" : item.unit)}</div><div class="symbol-id">ID do banco: ${escapeHtml(item.id)}</div></div><span class="state-pill ${item.active ? "" : "off"}">${item.active ? "ATIVO" : "DESATIVADO"}</span></div>
      <div class="provenance-pill ${provenanceClass}">${provenance}</div>
      ${meaning}${visualDescription}
      ${(item.referenceImages || []).length ? `<div class="symbol-images">${item.referenceImages.map((image) => `<img src="${escapeHtml(image.imageUrl)}" alt="${escapeHtml(image.caption || item.name)}" loading="lazy">`).join("")}</div>` : ""}
      <div class="symbol-actions"><button type="button" data-action="edit" data-id="${escapeHtml(item.id)}">Editar</button><button type="button" data-action="versions" data-id="${escapeHtml(item.id)}">Ver versões</button><button type="button" data-action="active" data-id="${escapeHtml(item.id)}" data-active="${!item.active}">${item.active ? "Desativar" : "Reativar"}</button></div>
    </article>`;
    }).join("");
  }

  async function loadItems() {
    const payload = await api("/api/v1/admin/symbols?includeInactive=true");
    state.items = payload.items;
    renderItems();
    $("library-version").textContent = `Catálogo ativo · ${payload.items.filter((item) => item.active).length} itens`;
    $("library-version").title = `Versão do retrato: ${payload.version}`;
  }

  async function openVersions(itemId) {
    const item = state.items.find((candidate) => candidate.id === itemId);
    if (!item) return;
    const payload = await api(`/api/v1/admin/symbols/${encodeURIComponent(itemId)}/versions`);
    $("versions-title").textContent = `${item.name} · ${payload.versions.length} versão(ões)`;
    $("versions-list").innerHTML = payload.versions.map((version) => {
      const provenance = version.version === 1
        ? item.origin === "it4" ? "Seed inicial do catálogo curado IT4" : "Cadastro próprio inicial"
        : `Edição registrada · item ${item.origin === "it4" ? "originado do seed IT4" : "de cadastro próprio"}`;
      return `<article class="version-row"><strong>Versão ${version.version} · ${escapeHtml(version.name)}</strong><span class="version-origin">${provenance}</span><time>${new Date(version.createdAt).toLocaleString("pt-BR")}</time><p>${escapeHtml(version.changeNote || "Sem nota registrada")}</p><p>${escapeHtml(version.description)}</p><p>${(version.referenceImageIds || []).length} foto(s) associada(s)</p></article>`;
    }).join("");
    $("versions-dialog").showModal();
  }

  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("login-error").hidden = true;
    try {
      await api("/api/v1/admin/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: $("admin-password").value }) });
      $("admin-password").value = "";
      showAdmin();
      await loadItems();
    } catch (error) {
      $("login-error").textContent = error.message;
      $("login-error").hidden = false;
    }
  });

  $("create-item").addEventListener("click", () => {
    resetEditor();
    $("editor-kicker").textContent = "NOVO SÍMBOLO";
    $("editor-title").textContent = "Adicionar à biblioteca";
    openEditor();
  });

  document.querySelectorAll("[data-next-step]").forEach((button) => button.addEventListener("click", () => {
    if (validateCurrentStep()) setWizardStep(state.wizardStep + 1);
  }));
  document.querySelectorAll("[data-previous-step]").forEach((button) => button.addEventListener("click", () => setWizardStep(state.wizardStep - 1)));

  async function requestImageDraft() {
    const files = [...$("item-images").files];
    if (files.length === 0) {
      $("image-assist-status").textContent = "Selecione ao menos uma foto antes de pedir a leitura.";
      return;
    }
    if (files.length > 6) {
      $("image-assist-status").textContent = "Selecione no máximo seis fotos por envio.";
      return;
    }
    const button = $("read-image-draft");
    const requestId = ++state.imageDraftRequestId;
    button.disabled = true;
    $("image-assist-status").textContent = "Lendo as fotos…";
    const formData = new FormData();
    for (const file of files) formData.append("referenceImages", file);
    try {
      const payload = await api("/api/v1/admin/symbols/image-draft", { method: "POST", body: formData });
      if (requestId !== state.imageDraftRequestId) return;
      state.imageDraft = payload.draft;
      const applied = applyDraftToEmptyFields(state.imageDraft);
      const suggested = renderImageDraft(state.imageDraft);
      if (applied > 0) {
        $("image-draft-applied").textContent = `${applied} campo(s) vazio(s) preenchido(s) como rascunho. Edite se necessário e salve a versão quando estiver pronto.`;
        $("image-draft-applied").hidden = false;
      } else if (suggested > 0) {
        $("image-draft-applied").textContent = "Os campos que já tinham conteúdo foram preservados. Compare com as sugestões e edite manualmente se quiser usá-las.";
        $("image-draft-applied").hidden = false;
      }
      $("image-assist-status").textContent = suggested > 0 ? "Rascunho pronto para revisar." : "Não foi possível sugerir campos desta vez.";
    } catch (error) {
      if (requestId !== state.imageDraftRequestId) return;
      $("image-assist-status").textContent = error.message;
    } finally {
      if (requestId === state.imageDraftRequestId) button.disabled = false;
    }
  }

  $("item-images").addEventListener("change", () => {
    clearImageDraft();
    if ($("item-images").files.length > 0) void requestImageDraft();
  });
  $("read-image-draft").addEventListener("click", () => void requestImageDraft());

  document.addEventListener("paste", (event) => {
    if ($("editor-card").hidden) return;
    const clipboardItems = [...(event.clipboardData?.items || [])];
    const pastedImages = clipboardItems
      .filter((item) => item.kind === "file" && ["image/png", "image/jpeg", "image/webp"].includes(item.type))
      .map((item, index) => {
        const image = item.getAsFile();
        if (!image) return null;
        const extension = image.type === "image/jpeg" ? "jpg" : image.type === "image/webp" ? "webp" : "png";
        return new File([image], `imagem-colada-${Date.now()}-${index + 1}.${extension}`, {
          type: image.type,
          lastModified: Date.now()
        });
      })
      .filter(Boolean);
    if (pastedImages.length === 0) return;

    event.preventDefault();
    const currentImages = [...$("item-images").files];
    if (currentImages.length + pastedImages.length > 6) {
      $("image-assist-status").textContent = "O limite é de seis imagens por envio. Remova algumas fotos antes de colar outras.";
      return;
    }

    const transfer = new DataTransfer();
    for (const image of [...currentImages, ...pastedImages]) transfer.items.add(image);
    $("item-images").files = transfer.files;
    if (state.wizardStep !== 0) setWizardStep(0);
    $("item-images").dispatchEvent(new Event("change", { bubbles: true }));
  });

  $("symbol-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const requiredFields = [...$("symbol-form").querySelectorAll("[required]")];
    const invalid = requiredFields.find((field) => !field.checkValidity());
    if (invalid) {
      const panel = invalid.closest("[data-step-panel]");
      if (panel) setWizardStep(Number(panel.dataset.stepPanel));
      invalid.reportValidity();
      invalid.focus();
      return;
    }
    const button = $("symbol-form").querySelector("button[type=submit]");
    button.disabled = true;
    $("form-error").hidden = true;
    const formData = new FormData();
    const visualProfile = visualProfileForForm();
    const visualDescription = profileSummary(visualProfile);
    $("item-visual-profile").value = JSON.stringify(visualProfile);
    $("item-visual-description").value = visualDescription;
    const fields = { name: "item-name", description: "item-description", visualDescription: "item-visual-description", category: "item-category", unit: "item-unit", measurementType: "item-measurement", changeNote: "change-note" };
    for (const [key, id] of Object.entries(fields)) formData.append(key, $(id).value);
    formData.append("visualProfile", $("item-visual-profile").value);
    formData.append("aliases", JSON.stringify(aliasesFromField()));
    formData.append("removeImageIds", JSON.stringify([...document.querySelectorAll(".remove-image:checked")].map((input) => input.value)));
    for (const file of $("item-images").files) formData.append("referenceImages", file);
    const itemId = $("item-id").value;
    try {
      await api(itemId ? `/api/v1/admin/symbols/${encodeURIComponent(itemId)}` : "/api/v1/admin/symbols", {
        method: itemId ? "PUT" : "POST", body: formData
      });
      resetEditor();
      await loadItems();
      toast(itemId ? "Nova versão salva. Ela será usada em análises novas." : "Símbolo cadastrado e ativo para novas análises.");
    } catch (error) {
      $("form-error").textContent = error.message;
      $("form-error").hidden = false;
    } finally { button.disabled = false; }
  });

  $("items-grid").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const { action, id } = button.dataset;
    try {
      if (action === "edit") editItem(id);
      if (action === "versions") await openVersions(id);
      if (action === "active") {
        const active = button.dataset.active === "true";
        const item = state.items.find((candidate) => candidate.id === id);
        const verb = active ? "reativar" : "desativar";
        if (!window.confirm(`Deseja ${verb} “${item?.name || id}”? As análises anteriores continuarão preservadas.`)) return;
        await api(`/api/v1/admin/symbols/${encodeURIComponent(id)}/active`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ active }) });
        await loadItems();
        toast(active ? "Símbolo reativado para novas análises." : "Símbolo desativado; versões antigas foram preservadas.");
      }
    } catch (error) { toast(error.message, true); }
  });

  $("cancel-edit").addEventListener("click", resetEditor);
  $("search-items").addEventListener("input", renderItems);
  $("show-inactive").addEventListener("change", () => loadItems().catch((error) => toast(error.message, true)));
  $("close-versions").addEventListener("click", () => $("versions-dialog").close());
  $("logout-button").addEventListener("click", async () => {
    try { await api("/api/v1/admin/session", { method: "DELETE" }); } catch { /* a session may have expired already */ }
    showLogin();
  });

  api("/api/v1/admin/session").then(async () => { showAdmin(); await loadItems(); }).catch((error) => {
    showLogin();
    if (error.message.includes("ADMIN_PASSWORD")) $("login-setup-help").hidden = false;
  });
})();
