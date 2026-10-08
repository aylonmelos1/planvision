(() => {
  "use strict";

  const storageKey = "planvision-theme";
  const root = document.documentElement;
  const preference = window.matchMedia("(prefers-color-scheme: dark)");
  const moonIcon = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20.2 15.2A8.7 8.7 0 0 1 8.8 3.8 8.8 8.8 0 1 0 20.2 15.2Z"/></svg>';
  const sunIcon = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/></svg>';

  function savedPreference() {
    try {
      const value = localStorage.getItem(storageKey);
      return value === "dark" || value === "light" ? value : null;
    } catch {
      return null;
    }
  }

  function ensureToggle() {
    const panel = document.querySelector(".account-menu-panel");
    if (panel && !panel.querySelector("[data-theme-toggle]")) {
      const logout = panel.querySelector(".account-menu-logout");
      const button = document.createElement("button");
      button.className = "theme-toggle account-menu-theme";
      button.type = "button";
      button.dataset.themeToggle = "";
      panel.insertBefore(button, logout || null);
      return;
    }

    const nav = document.querySelector(".site-nav");
    const header = nav || document.querySelector(".auth-header, .error-header");
    if (header && !header.querySelector("[data-theme-toggle]")) {
      const button = document.createElement("button");
      button.className = "theme-toggle";
      button.type = "button";
      button.dataset.themeToggle = "";
      button.title = "Alternar tema claro e escuro";
      const cta = nav?.querySelector(".button");
      header.insertBefore(button, cta || null);
      return;
    }

    const shell = document.querySelector(".security-totp-page .shell");
    if (shell && !shell.querySelector("[data-theme-toggle]")) {
      const button = document.createElement("button");
      button.className = "theme-toggle security-theme-toggle";
      button.type = "button";
      button.dataset.themeToggle = "";
      button.title = "Alternar tema claro e escuro";
      shell.insertBefore(button, shell.firstChild);
    }
  }

  function apply(theme, persist = false) {
    root.dataset.theme = theme;
    const isDark = theme === "dark";
    document.querySelectorAll("[data-theme-toggle]").forEach((button) => {
      button.innerHTML = `${isDark ? sunIcon : moonIcon}<span>${isDark ? "Tema claro" : "Tema escuro"}</span>`;
      button.setAttribute("aria-label", isDark ? "Ativar tema claro" : "Ativar tema escuro");
      button.setAttribute("aria-pressed", String(isDark));
      button.title = isDark ? "Ativar tema claro" : "Ativar tema escuro";
    });
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", isDark ? "#0b1723" : "#102a43");
    if (persist) {
      try { localStorage.setItem(storageKey, theme); } catch { /* The selected theme still applies for this page. */ }
    }
  }

  ensureToggle();
  apply(root.dataset.theme === "dark" ? "dark" : "light");

  document.addEventListener("click", (event) => {
    if (!event.target.closest("[data-theme-toggle]")) return;
    apply(root.dataset.theme === "dark" ? "light" : "dark", true);
  });

  preference.addEventListener?.("change", (event) => {
    if (!savedPreference()) apply(event.matches ? "dark" : "light");
  });

  window.addEventListener("storage", (event) => {
    if (event.key === storageKey && (event.newValue === "dark" || event.newValue === "light")) apply(event.newValue);
  });
})();
