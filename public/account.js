(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const labels = {
    "analyses.create": "Criar análises",
    "analyses.read_own": "Ver as próprias análises",
    "analyses.read_team": "Ver análises da equipe",
    "analyses.read_all": "Ver todas as análises",
    "analyses.review_own": "Conferir as próprias análises",
    "analyses.review_team": "Conferir análises da equipe",
    "analyses.review_all": "Conferir todas as análises",
    "library.read": "Consultar biblioteca",
    "library.write": "Editar biblioteca",
    "admin.settings": "Configurações do sistema",
    "admin.users": "Gerenciar usuários",
    "access.delegate": "Delegar permissões",
    "learning.read": "Consultar aprendizado"
  };

  function goToLogin() {
    const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.location.replace(`/login?next=${encodeURIComponent(next)}`);
  }

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload?.error?.message || "Não foi possível concluir a operação.");
      error.status = response.status;
      error.code = payload?.error?.code;
      if (response.status === 401) goToLogin();
      throw error;
    }
    return payload;
  }

  function feedback(message, error = false) {
    const element = $("account-feedback");
    element.textContent = message;
    element.classList.toggle("error", error);
    element.hidden = !message;
  }

  function renderPermissions(principal) {
    const target = $("permission-list");
    target.replaceChildren();
    if (principal.superadmin) {
      const pill = document.createElement("span");
      pill.className = "permission-pill";
      pill.textContent = "Administração global";
      target.append(pill);
      return;
    }
    const direct = new Set((principal.permissions || []).map((grant) => {
      if (typeof grant === "string") return grant;
      const value = grant.permission ?? grant.permissionKey ?? grant.key ?? "";
      return typeof value === "object" ? String(value.key ?? value.id ?? "") : String(value);
    }));
    const implications = {
      "analyses.create": ["analyses.read_own"],
      "analyses.review_own": ["analyses.read_own"],
      "analyses.review_team": ["analyses.read_team"],
      "analyses.review_all": ["analyses.read_all"],
      "library.write": ["library.read"]
    };
    const effective = new Set(direct);
    for (const key of direct) for (const implied of implications[key] || []) effective.add(implied);
    if (!effective.size) {
      const empty = document.createElement("p");
      empty.className = "permission-empty";
      empty.textContent = "Nenhuma permissão específica foi concedida a esta conta.";
      target.append(empty);
      return;
    }
    for (const key of effective) {
      const pill = document.createElement("span");
      pill.className = "permission-pill";
      pill.textContent = labels[key] || key;
      if (!direct.has(key)) pill.title = "Acesso incluído por outra permissão efetiva.";
      target.append(pill);
    }
  }

  function renderProfile(principal) {
    $("account-email").textContent = principal.email || "E-mail não informado";
    $("account-username").textContent = principal.username ? `@${principal.username}` : "Usuário não informado";
    $("display-name").value = principal.displayName || principal.username || "";
    renderPermissions(principal);
  }

  $("profile-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("profile-save");
    button.disabled = true;
    feedback("Salvando seu nome…");
    try {
      const result = await api("/api/v1/auth/profile", {
        method: "PATCH",
        body: JSON.stringify({ displayName: $("display-name").value.trim() })
      });
      window.planVisionAuthSession?.updatePrincipal(result.profile);
      renderProfile(result.profile);
      feedback("Nome atualizado e registrado no histórico de acesso.");
    } catch (error) {
      feedback(error.message || "Não foi possível atualizar seu nome.", true);
    } finally { button.disabled = false; }
  });

  $("password-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("password-save");
    const newPassword = $("password-new").value;
    if (newPassword !== $("password-confirm").value) {
      feedback("A confirmação da nova senha não confere.", true);
      $("password-confirm").focus();
      return;
    }
    button.disabled = true;
    feedback("Atualizando sua senha…");
    try {
      await api("/api/v1/auth/password", {
        method: "PUT",
        body: JSON.stringify({ currentPassword: $("password-current").value, newPassword })
      });
      $("password-form").reset();
      feedback("Senha atualizada. As outras sessões foram encerradas.");
    } catch (error) {
      feedback(error.message || "Não foi possível atualizar sua senha.", true);
    } finally { button.disabled = false; }
  });

  $("logout-button").addEventListener("click", async () => {
    try { await api("/api/v1/auth/session", { method: "DELETE" }); } catch { /* a sessão pode já ter expirado */ }
    window.location.replace("/login");
  });

  function syncActiveSection() {
    const activeId = window.location.hash.slice(1) || "profile";
    document.querySelectorAll("[data-account-section]").forEach((link) => {
      if (link.dataset.accountSection === activeId) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    });
  }

  document.querySelectorAll("[data-account-section]").forEach((link) => {
    link.addEventListener("click", () => {
      window.setTimeout(syncActiveSection, 0);
    });
  });
  window.addEventListener("hashchange", syncActiveSection);
  syncActiveSection();

  let profileRefreshId = 0;
  let currentProfileId = "";
  async function refreshProfile() {
    const refreshId = ++profileRefreshId;
    try {
      const session = await window.planVisionAuthSession?.refresh();
      const profile = session?.principal;
      if (!profile) return goToLogin();
      if (refreshId !== profileRefreshId) return;
      if (currentProfileId && currentProfileId !== profile.id) {
        $("password-form").reset();
        feedback("");
      }
      currentProfileId = profile.id;
      renderProfile(profile);
      $("account-loading").hidden = true;
      $("account-view").hidden = false;
      const target = window.location.hash.slice(1);
      if (target && document.getElementById(target) && !$("account-view").dataset.loaded) {
        requestAnimationFrame(() => document.getElementById(target).scrollIntoView({ block: "start" }));
      }
      $("account-view").dataset.loaded = "true";
    } catch (error) {
      if (refreshId !== profileRefreshId) return;
      if (error.status === 401) return goToLogin();
      $("account-loading").textContent = error.message || "Não foi possível carregar suas configurações.";
    }
  }

  void refreshProfile();
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void refreshProfile();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refreshProfile();
  });
})();
