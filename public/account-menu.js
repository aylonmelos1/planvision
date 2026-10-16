(() => {
  "use strict";

  const root = document.querySelector("[data-account-menu]");
  if (!root) return;
  const nextRedirectStorageKey = "planvision-auth-next-redirect";

  root.innerHTML = `
    <button class="account-menu-trigger" type="button" aria-label="Abrir menu da conta" aria-expanded="false">
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="8" r="3.25"/><path d="M4.8 20c.45-3.55 3.05-5.65 7.2-5.65s6.75 2.1 7.2 5.65"/></svg>
    </button>
    <div class="account-menu-panel" hidden>
      <div class="account-menu-identity"><strong data-account-name>Conta PlanVision</strong><span data-account-username></span></div>
      <div class="account-menu-links" aria-label="Áreas do PlanVision"></div>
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

  function canAccessAnalysisWorkspace(principal, grants) {
    return principal?.superadmin || [
      "analyses.create", "analyses.read_own", "analyses.read_team", "analyses.read_all",
      "analyses.review_own", "analyses.review_team", "analyses.review_all"
    ].some((permission) => has(principal, grants, permission));
  }

  function canManageUsers(principal, grants) {
    if (principal?.superadmin) return true;
    return has(principal, grants, "admin.users") &&
      grants.some((grant) => grant.key === "admin.users" && grant.canDelegate) &&
      has(principal, grants, "access.delegate");
  }

  function renderLinks(principal, grants) {
    const links = [];
    if (canAccessAnalysisWorkspace(principal, grants)) links.push(["/app", "Análises"]);
    if (has(principal, grants, "library.read")) links.push(["/admin.html", "Biblioteca de símbolos"]);
    if (canManageUsers(principal, grants)) links.push(["/access.html#access-management", "Usuários e permissões"]);
    // Every authenticated user can reach their own profile and security settings.
    links.push(["/account.html", "Configurações do usuário"]);
    if (has(principal, grants, "admin.settings")) links.push(["/settings.html", "Configurações do sistema"]);

    const container = root.querySelector(".account-menu-links");
    container.replaceChildren();
    for (const [href, label] of links) {
      const link = document.createElement("a");
      link.href = href;
      link.textContent = label;
      container.append(link);
    }
  }

  function markCurrentPage() {
    const path = window.location.pathname.replace(/\/+$/, "") || "/app";
    for (const link of root.querySelectorAll(".account-menu-links a")) {
      link.removeAttribute("aria-current");
      const target = new URL(link.href).pathname.replace(/\/+$/, "") || "/app";
      if (target === path || (target === "/app" && path.startsWith("/app/"))) link.setAttribute("aria-current", "page");
    }
  }

  function applyPrincipal(principal) {
    if (!principal) {
      root.hidden = true;
      root.querySelector(".account-menu-links").replaceChildren();
      return;
    }
    const grants = grantsOf(principal);
    renderLinks(principal, grants);
    root.querySelector("[data-account-name]").textContent = principal.displayName || principal.username || "Conta PlanVision";
    root.querySelector("[data-account-username]").textContent = principal.email || (principal.username ? `@${principal.username}` : "Sessão autenticada");
    root.hidden = false;
    markCurrentPage();
  }

  let sessionRequest;
  async function refreshSession() {
    if (sessionRequest) return sessionRequest;
    sessionRequest = (async () => {
      try {
        const response = await fetch("/api/v1/auth/session/check", {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", "Pragma": "no-cache" },
          body: "{}"
        });
        if (!response.ok) {
          applyPrincipal(null);
          return null;
        }
        const payload = await response.json();
        if (!payload.authenticated || !payload.principal) {
          applyPrincipal(null);
          return null;
        }
        try { sessionStorage.removeItem(nextRedirectStorageKey); } catch { /* session storage can be unavailable */ }
        applyPrincipal(payload.principal);
        return payload;
      } catch {
        applyPrincipal(null);
        return null;
      } finally {
        sessionRequest = undefined;
      }
    })();
    return sessionRequest;
  }

  window.planVisionAuthSession = {
    refresh: refreshSession,
    updatePrincipal: applyPrincipal
  };

  void refreshSession();
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void refreshSession();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refreshSession();
  });
})();
