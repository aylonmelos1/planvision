(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const state = { settings: [], databaseAvailable: false, encryptionReady: false, toastTimer: 0 };

  async function api(url, options = {}) {
    const response = await fetch(url, { ...options, credentials: "same-origin", headers: { "Content-Type": "application/json", ...(options.headers || {}) } });
    const payload = response.headers.get("content-type")?.includes("application/json") ? await response.json() : {};
    if (!response.ok) {
      if (response.status === 401 && url !== "/api/v1/admin/session") showLogin();
      if (payload?.error?.code === "ADMIN_AUTH_NOT_CONFIGURED") $("login-setup-help").hidden = false;
      throw new Error(payload?.error?.message || "Não foi possível concluir a operação");
    }
    return payload;
  }

  function showLogin(error = "") {
    $("login-view").hidden = false;
    $("settings-view").hidden = true;
    $("logout-button").hidden = true;
    $("login-error").textContent = error;
    $("login-error").hidden = !error;
  }

  function showSettings() {
    $("login-view").hidden = true;
    $("settings-view").hidden = false;
    $("logout-button").hidden = false;
  }

  function toast(message, isError = false) {
    const item = $("toast");
    item.textContent = message;
    item.classList.toggle("error", isError);
    item.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { item.hidden = true; }, 4500);
  }

  function sourceText(source) {
    return ({ database: "Salvo no banco", environment: "Valor do ambiente (.env)", default: "Valor padrão", "database-cleared": "Chave removida no banco" })[source] || source;
  }

  function rangeText(value) {
    return `${Math.round(Number(value) * 100)}%`;
  }

  function buildControl(setting) {
    const wrap = document.createElement("div");
    wrap.className = "setting-control";
    if (setting.kind === "boolean") {
      const label = document.createElement("label");
      label.className = "setting-switch";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = Boolean(setting.value);
      input.dataset.key = setting.key;
      input.dataset.kind = "boolean";
      input.setAttribute("role", "switch");
      const track = document.createElement("span");
      track.className = "setting-switch-track";
      const stateText = document.createElement("span");
      stateText.className = "setting-switch-state";
      stateText.textContent = input.checked ? "Ativado" : "Desativado";
      input.addEventListener("change", () => { stateText.textContent = input.checked ? "Ativado" : "Desativado"; });
      label.append(input, track, stateText);
      wrap.append(label);
      return wrap;
    }
    if (setting.kind === "range") {
      const line = document.createElement("div");
      line.className = "setting-range-line";
      const input = document.createElement("input");
      input.type = "range";
      input.min = String(setting.min ?? 0);
      input.max = String(setting.max ?? 1);
      input.step = String(setting.step ?? 0.01);
      input.value = String(setting.value ?? setting.min ?? 0);
      input.dataset.key = setting.key;
      input.dataset.kind = "range";
      const output = document.createElement("span");
      output.className = "setting-range-value";
      output.textContent = rangeText(input.value);
      input.addEventListener("input", () => { output.textContent = rangeText(input.value); });
      line.append(input, output);
      wrap.append(line);
      return wrap;
    }
    if (setting.kind === "select") {
      const select = document.createElement("select");
      select.dataset.key = setting.key;
      select.dataset.kind = "select";
      const options = setting.options || [];
      for (const optionValue of options) {
        const option = document.createElement("option");
        option.value = optionValue;
        option.textContent = optionValue;
        select.append(option);
      }
      const customOption = document.createElement("option");
      customOption.value = "__custom__";
      customOption.textContent = "Outro…";
      select.append(customOption);
      const custom = document.createElement("input");
      custom.type = "text";
      custom.className = "setting-custom-value";
      custom.placeholder = "Identificador personalizado";
      custom.dataset.key = setting.key;
      custom.dataset.kind = "custom-select";
      const current = String(setting.value ?? "");
      const isKnown = options.includes(current);
      select.value = isKnown ? current : "__custom__";
      custom.value = isKnown ? "" : current;
      custom.hidden = select.value !== "__custom__";
      select.addEventListener("change", () => { custom.hidden = select.value !== "__custom__"; });
      wrap.append(select, custom);
      return wrap;
    }
    if (setting.kind === "secret") {
      const status = document.createElement("span");
      status.className = "secret-status";
      status.textContent = setting.secretConfigured ? `Chave configurada · ${sourceText(setting.source)}` : "Nenhuma chave configurada";
      const input = document.createElement("input");
      input.type = "password";
      input.autocomplete = "new-password";
      input.placeholder = setting.secretConfigured ? "Deixe em branco para manter a chave atual" : "Cole a chave da API";
      input.dataset.key = setting.key;
      input.dataset.kind = "secret";
      input.disabled = !state.encryptionReady;
      wrap.append(status, input);
      if (setting.secretConfigured) {
        const label = document.createElement("label");
        label.className = "secret-clear";
        const clear = document.createElement("input");
        clear.type = "checkbox";
        clear.dataset.key = setting.key;
        clear.dataset.kind = "clear-secret";
        label.append(clear, document.createTextNode(setting.source === "database" ? "Desativar a chave salva" : "Desativar a chave do ambiente"));
        wrap.append(label);
      }
      return wrap;
    }
    const input = document.createElement("input");
    input.type = setting.kind === "integer" ? "number" : "text";
    if (setting.kind === "integer") {
      input.min = String(setting.min ?? 0);
      input.max = String(setting.max ?? 1_000_000);
      input.step = String(setting.step ?? 1);
    }
    input.value = String(setting.value ?? "");
    input.dataset.key = setting.key;
    input.dataset.kind = setting.kind;
    wrap.append(input);
    return wrap;
  }

  function renderSettings(data) {
    state.settings = data.settings || [];
    state.databaseAvailable = Boolean(data.databaseAvailable);
    state.encryptionReady = Boolean(data.encryptionReady);
    const notice = $("settings-notice");
    notice.classList.remove("warning");
    const messages = [];
    if (data.appliesToNextOperation) messages.push("Configurações salvas e ativas: API e worker consultam o banco no início de cada nova operação. Análises já iniciadas mantêm a configuração com que começaram.");
    if (!state.databaseAvailable) messages.push("PostgreSQL não está configurado. Você pode consultar os valores, mas não salvá-los.");
    if (!state.encryptionReady) messages.push("Para editar chaves de API, configure SETTINGS_ENCRYPTION_KEY no .env antes de salvar.");
    notice.textContent = messages.join(" ");
    notice.hidden = messages.length === 0;
    notice.classList.toggle("warning", !state.databaseAvailable || !state.encryptionReady);
    $("save-settings").disabled = !state.databaseAvailable;

    const container = $("settings-groups");
    container.replaceChildren();
    for (const [groupId, title, description] of [
      ["analysis", "Análise de plantas", "Limites e resolução da leitura local de PDFs."],
      ["jev", "Jev", "Classificação de candidatos e parâmetros de confiança."],
      ["muse", "Muse", "Leitura visual de imagens e sugestões de cadastro."]
    ]) {
      const group = document.createElement("section");
      group.className = "settings-group";
      const heading = document.createElement("h2");
      heading.textContent = title;
      const intro = document.createElement("p");
      intro.textContent = description;
      const list = document.createElement("div");
      list.className = "settings-list";
      for (const setting of state.settings.filter((item) => item.group === groupId)) {
        const row = document.createElement("div");
        row.className = "setting-row";
        const copy = document.createElement("div");
        copy.className = "setting-copy";
        const label = document.createElement("strong");
        label.textContent = setting.label;
        const help = document.createElement("small");
        help.textContent = `${setting.description} · ${sourceText(setting.source)}`;
        copy.append(label, help);
        const control = buildControl(setting);
        if (setting.source === "database" || setting.source === "database-cleared") {
          const resetLabel = document.createElement("label");
          resetLabel.className = "secret-clear";
          const reset = document.createElement("input");
          reset.type = "checkbox";
          reset.dataset.key = setting.key;
          reset.dataset.kind = "reset-setting";
          resetLabel.append(reset, document.createTextNode("Voltar a usar o valor do ambiente (.env)"));
          control.append(resetLabel);
        }
        row.append(copy, control);
        list.append(row);
      }
      group.append(heading, intro, list);
      container.append(group);
    }
  }

  async function loadSettings() {
    try {
      renderSettings(await api("/api/v1/admin/settings"));
      showSettings();
    } catch (error) {
      if (!$("login-view").hidden) return;
      $("settings-error").textContent = error.message;
      $("settings-error").hidden = false;
    }
  }

  async function saveSettings() {
    const button = $("save-settings");
    button.disabled = true;
    $("settings-error").hidden = true;
    try {
      const values = {};
      const secrets = {};
      const clearSecrets = [];
      const resetKeys = [...document.querySelectorAll('[data-kind="reset-setting"]:checked')].map((input) => input.dataset.key);
      for (const input of document.querySelectorAll("[data-key][data-kind]")) {
        const key = input.dataset.key;
        if (resetKeys.includes(key) && input.dataset.kind !== "reset-setting") continue;
        switch (input.dataset.kind) {
          case "boolean": values[key] = input.checked; break;
          case "range": values[key] = Number(input.value); break;
          case "integer": values[key] = Number(input.value); break;
          case "text": values[key] = input.value; break;
          case "select": {
            const custom = document.querySelector(`[data-kind="custom-select"][data-key="${CSS.escape(key)}"]`);
            values[key] = input.value === "__custom__" ? custom.value.trim() : input.value;
            break;
          }
          case "secret": if (input.value.trim()) secrets[key] = input.value.trim(); break;
          case "clear-secret": if (input.checked) clearSecrets.push(key); break;
          case "reset-setting": break;
        }
      }
      if (clearSecrets.some((key) => secrets[key] || resetKeys.includes(key))) throw new Error("Escolha uma ação para cada chave: atualizar, desativar ou voltar ao .env.");
      const data = await api("/api/v1/admin/settings", { method: "PUT", body: JSON.stringify({ values, secrets, clearSecrets, resetKeys }) });
      renderSettings(data);
      toast(data.appliesToNextOperation ? "Salvas e ativas. As próximas operações já usarão esses valores." : "Configurações salvas.");
    } catch (error) {
      $("settings-error").textContent = error.message;
      $("settings-error").hidden = false;
      button.disabled = !state.databaseAvailable;
    }
  }

  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("login-error").hidden = true;
    try {
      await api("/api/v1/admin/session", { method: "POST", body: JSON.stringify({ password: $("admin-password").value }) });
      $("admin-password").value = "";
      await loadSettings();
    } catch (error) { showLogin(error.message); }
  });
  $("save-settings").addEventListener("click", saveSettings);
  $("logout-button").addEventListener("click", async () => {
    await api("/api/v1/admin/session", { method: "DELETE" }).catch(() => undefined);
    showLogin();
  });

  api("/api/v1/admin/session").then(loadSettings).catch((error) => showLogin(error.message === "Entre na sessão administrativa para continuar" ? "" : error.message));
})();
