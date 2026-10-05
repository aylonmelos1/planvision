(() => {
  "use strict";

  const page = document.body.dataset.page;
  const query = new URLSearchParams(window.location.search);
  const challengeStorageKey = "planvision-auth-challenge";
  const $ = (id) => document.getElementById(id);

  function safeNext(value) {
    const fallback = "/app";
    if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /[\u0000-\u001f]/.test(value)) return fallback;
    try {
      const destination = new URL(value, window.location.origin);
      if (destination.origin !== window.location.origin) return fallback;
      if (["/login", "/login/", "/cadastro", "/cadastro/", "/register", "/register/", "/verify", "/verify/"].includes(destination.pathname)) return fallback;
      return `${destination.pathname}${destination.search}${destination.hash}`;
    } catch {
      return fallback;
    }
  }

  const next = safeNext(query.get("next"));

  function setError(message) {
    const error = $("auth-error");
    if (!error) return;
    error.textContent = message || "";
    error.hidden = !message;
  }

  function setNotice(message, kind = "success") {
    const notice = $("auth-notice");
    if (!notice) return;
    notice.textContent = message || "";
    notice.hidden = !message;
    notice.dataset.kind = kind;
    notice.classList.toggle("notice-error", kind === "error");
  }

  function setBusy(form, busy, label) {
    const button = form.querySelector("button[type='submit']");
    const text = form.querySelector(".button-label");
    const spinner = form.querySelector(".button-spinner");
    form.toggleAttribute("aria-busy", busy);
    form.classList.toggle("is-submitting", busy);
    button.disabled = busy;
    if (busy) {
      button.dataset.idleLabel = text.textContent;
      text.textContent = label || "Aguarde…";
    } else {
      text.textContent = button.dataset.idleLabel || text.textContent;
    }
    spinner.hidden = !busy;
  }

  async function post(path, data) {
    const response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(data)
    });
    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.includes("application/json") ? await response.json().catch(() => ({})) : {};
    if (!response.ok) {
      const error = new Error(payload?.error?.message || payload?.message || "Não foi possível concluir agora. Tente novamente.");
      error.status = response.status;
      error.code = payload?.error?.code;
      throw error;
    }
    return payload;
  }

  function startVerification({ challengeId, deliveryHint, flow, destination, userId }) {
    if (!challengeId) throw new Error("A solicitação foi aceita, mas não recebemos o identificador da confirmação. Tente novamente.");
    sessionStorage.setItem(challengeStorageKey, JSON.stringify({ challengeId: String(challengeId), deliveryHint: String(deliveryHint || ""), flow, destination: destination || "/app", userId: userId || "" }));
    window.location.assign("/verify");
  }

  async function redirectIfAlreadyAuthenticated() {
    try {
      const response = await fetch("/api/v1/auth/session", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (!response.ok) return false;
      const payload = await response.json().catch(() => ({}));
      if (!payload.authenticated) return false;
      window.location.replace(next);
      return true;
    } catch {
      return false;
    }
  }

  function updateAuthLinks() {
    const encodedNext = encodeURIComponent(next);
    const loginHref = `/login?next=${encodedNext}`;
    let challenge;
    try { challenge = JSON.parse(sessionStorage.getItem(challengeStorageKey) || "null"); } catch { challenge = null; }
    const back = $("verify-back-link");
    const restart = $("verify-restart-link");
    if (back) back.href = challenge?.flow === "register" ? "/cadastro" : challenge?.flow === "email_update" ? "/access.html" : loginHref;
    if (restart) restart.href = challenge?.flow === "register" ? "/cadastro" : challenge?.flow === "email_update" ? "/access.html" : loginHref;
  }

  if (page === "login") {
    void redirectIfAlreadyAuthenticated();
    const form = $("login-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      setError("");
      setNotice("");
      if (!form.reportValidity()) return;
      setBusy(form, true, "Verificando credenciais…");
      try {
        const payload = await post("/api/v1/auth/login/challenge", {
          username: $("username").value.trim(),
          password: $("password").value
        });
        $("password").value = "";
        startVerification({ challengeId: payload.challengeId, deliveryHint: payload.deliveryHint, flow: "login", destination: next });
      } catch (error) {
        $("password").value = "";
        setError(error.message || "Não foi possível iniciar sua confirmação.");
        setBusy(form, false);
      }
    });
  }

  if (page === "register") {
    void redirectIfAlreadyAuthenticated();
    const form = $("register-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      setError("");
      setNotice("");
      if (!form.reportValidity()) return;
      setBusy(form, true, "Criando solicitação…");
      const password = $("password").value;
      try {
        const payload = await post("/api/v1/auth/register", {
          username: $("username").value.trim(),
          displayName: $("display-name").value.trim(),
          email: $("email").value.trim(),
          password
        });
        $("password").value = "";
        startVerification({ challengeId: payload.challengeId, deliveryHint: payload.deliveryHint, flow: "register" });
      } catch (error) {
        $("password").value = "";
        setError(error.message || "Não foi possível criar o pedido de cadastro.");
        setBusy(form, false);
      }
    });
  }

  if (page === "verify") {
    updateAuthLinks();
    let challenge;
    try { challenge = JSON.parse(sessionStorage.getItem(challengeStorageKey) || "null"); } catch { challenge = null; }
    const flow = ["register", "email_update"].includes(challenge?.flow) ? challenge.flow : "login";
    const challengeId = typeof challenge?.challengeId === "string" ? challenge.challengeId : "";
    const deliveryHint = typeof challenge?.deliveryHint === "string" ? challenge.deliveryHint : "";
    const verifyNext = safeNext(challenge?.destination);
    const userId = typeof challenge?.userId === "string" ? challenge.userId : "";
    const form = $("verify-form");
    const challengeMissing = !challengeId;
    if (deliveryHint) $("delivery-copy").textContent = `Enviamos um código de confirmação para ${deliveryHint}.`;
    if (flow === "login") {
      $("page-title").textContent = "Confirme seu acesso";
      $("code-hint").textContent = "Digite o código de seis dígitos enviado ao seu e-mail. Ele expira em 10 minutos.";
      form.querySelector("button[type='submit'] .button-label").textContent = "Confirmar e entrar";
      $("verify-help").textContent = "Não recebeu? Confira a caixa de spam ou volte ao login para solicitar outro código.";
    }
    if (challengeMissing) {
      setError("Esta confirmação não está mais disponível. Volte e solicite um novo código.");
      form.hidden = true;
    }
    if (flow === "register") {
      $("page-title").textContent = "Valide seu endereço de e-mail";
      $("code-hint").textContent = "Após a confirmação, seu cadastro aguardará a liberação de acesso.";
    } else if (flow === "email_update") {
      $("page-title").textContent = "Confirme o novo e-mail";
      $("delivery-copy").textContent = "Enviamos um código ao endereço informado. A alteração só será salva depois da confirmação.";
      $("code-hint").textContent = "O endereço anterior continua no perfil até este código ser confirmado.";
      $("verify-help").textContent = "Para solicitar outro código, volte ao gerenciamento de usuários.";
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      setError("");
      if (challengeMissing || !form.reportValidity()) return;
      setBusy(form, true, "Confirmando código…");
      const code = $("code").value.trim();
      try {
        if (flow === "register") {
          const payload = await post("/api/v1/auth/register/verify", { challengeId, code });
          $("code").value = "";
          if (payload.registered !== true || payload.pendingApproval !== true) throw new Error("O e-mail foi confirmado, mas não recebemos a confirmação de cadastro pendente. Entre em contato com a administração.");
          sessionStorage.removeItem(challengeStorageKey);
          form.hidden = true;
          $("verify-help").hidden = true;
          $("approval-complete").hidden = false;
          setNotice("Seu endereço foi confirmado.");
          return;
        }

        if (flow === "email_update") {
          if (!userId) throw new Error("A confirmação não identifica a conta. Volte ao gerenciamento e solicite outro código.");
          await post(`/api/v1/admin/access/users/${encodeURIComponent(userId)}/email/verify`, { challengeId, code });
          $("code").value = "";
          sessionStorage.removeItem(challengeStorageKey);
          form.hidden = true;
          $("verify-help").hidden = true;
          $("approval-complete").hidden = false;
          $("approval-complete-title").textContent = "E-mail atualizado";
          $("approval-complete-copy").textContent = "O endereço foi confirmado e já poderá receber os códigos de acesso da conta.";
          $("approval-complete-link").href = "/access.html";
          $("approval-complete-link").textContent = "Voltar ao gerenciamento";
          setNotice("Novo endereço de e-mail confirmado.");
          return;
        }

        const payload = await post("/api/v1/auth/login/verify", { challengeId, code });
        $("code").value = "";
        if (payload.authenticated !== true) throw new Error("O código foi recebido, mas a sessão não foi confirmada. Tente entrar novamente.");
        sessionStorage.removeItem(challengeStorageKey);
        window.location.replace(verifyNext);
      } catch (error) {
        $("code").value = "";
        setError(error.message || "Não foi possível confirmar esse código.");
        setBusy(form, false);
      }
    });
  }
})();
