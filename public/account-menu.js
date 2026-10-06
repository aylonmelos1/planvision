(() => {
  "use strict";

  const root = document.querySelector("[data-account-menu]");
  if (!root) return;

  root.innerHTML = `
    <button class="account-menu-trigger" type="button" aria-label="Abrir menu da conta" aria-expanded="false">
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="8" r="3.25"/><path d="M4.8 20c.45-3.55 3.05-5.65 7.2-5.65s6.75 2.1 7.2 5.65"/></svg>
    </button>
    <div class="account-menu-panel" hidden>
      <div class="account-menu-identity"><strong data-account-name>Conta PlanVision</strong><span data-account-username></span></div>
      <div class="account-menu-links" aria-label="Áreas do PlanVision">
        <a id="analysis-entry-link" href="/app">Análises</a>
        <a id="library-entry-link" href="/admin.html" hidden>Biblioteca de símbolos</a>
        <a id="users-entry-link" href="/access.html#access-management" hidden>Usuários e permissões</a>
        <a id="security-entry-link" href="/account.html">Configurações do usuário</a>
        <a id="settings-entry-link" href="/settings.html" hidden>Configurações do sistema</a>
      </div>
      <button id="logout-button" class="account-menu-logout" type="button">Sair da conta</button>
    </div>`;

  const trigger = root.querySelector(".account-menu-trigger");
  const panel = root.querySelector(".account-menu-panel");
  const close = () => {
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  };
  trigger.addEventListener("click", () => {
    const opening = panel.hidden;
    panel.hidden = !opening;
    trigger.setAttribute("aria-expanded", String(opening));
    if (opening) panel.querySelector("a:not([hidden])")?.focus();
  });
  panel.addEventListener("click", (event) => {
    if (event.target.closest("a")) close();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!root.contains(event.target)) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      close();
      trigger.focus();
    }
  });

  function grantsOf(principal) {
    return (Array.isArray(principal?.permissions) ? principal.permissions : []).map((grant) => {
      if (typeof grant === "string") return { key: grant, canDelegate: false };
      const permission = grant?.permission ?? grant?.permissionKey ?? grant?.key ?? "";
      return {
        key: typeof permission === "object" ? String(permission.key ?? permission.id ?? "") : String(permission),
        canDelegate: Boolean(grant?.canDelegate ?? grant?.can_delegate)
      };
    });
  }

  function has(principal, grants, key) {
    if (principal?.superadmin) return true;
    const implied = {
      "library.write": ["library.read"],
      "analyses.create": ["analyses.read_own"],
      "analyses.review_own": ["analyses.read_own"],
      "analyses.review_team": ["analyses.read_team"],
      "analyses.review_all": ["analyses.read_all"]
    };
    return grants.some((grant) => grant.key === key || (implied[grant.key] || []).includes(key));
  }

  function markCurrentPage() {
    const path = window.location.pathname.replace(/\/+$/, "") || "/app";
    for (const link of root.querySelectorAll(".account-menu-links a")) {
      const target = new URL(link.href).pathname.replace(/\/+$/, "") || "/app";
      if (target === path || (target === "/app" && path.startsWith("/app/"))) link.setAttribute("aria-current", "page");
    }
  }

  void fetch("/api/v1/auth/session", { credentials: "same-origin", cache: "no-store" }).then(async (response) => {
    if (!response.ok) return;
    const payload = await response.json();
    const principal = payload.principal;
    if (!principal) return;
    const grants = grantsOf(principal);
    root.querySelector("#library-entry-link").hidden = !has(principal, grants, "library.read");
    const mayDelegateUserManagement = principal.superadmin || (grants.some((grant) => grant.key === "admin.users" && grant.canDelegate) && has(principal, grants, "access.delegate"));
    root.querySelector("#users-entry-link").hidden = !mayDelegateUserManagement;
    root.querySelector("#settings-entry-link").hidden = !has(principal, grants, "admin.settings");
    root.querySelector("[data-account-name]").textContent = principal.displayName || principal.username || "Conta PlanVision";
    root.querySelector("[data-account-username]").textContent = principal.email || (principal.username ? `@${principal.username}` : "Sessão autenticada");
    root.hidden = false;
    markCurrentPage();
  }).catch(() => undefined);
})();
