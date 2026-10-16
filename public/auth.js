(() => {
  "use strict";

  const page = document.body.dataset.page;
  const query = new URLSearchParams(window.location.search);
  const challengeStorageKey = "planvision-auth-challenge";
  const nextRedirectStorageKey = "planvision-auth-next-redirect";
  const nextRedirectGuardMs = 30_000;
  const $ = (id) => document.getElementById(id);

  function safeNext(value) {
    const fallback = "/app";
    if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /[\u0000-\u001f]/.test(value)) return fallback;
    try {
      const destination = new URL(value, window.location.origin);
      if (destination.origin !== window.location.origin) return fallback;
      if (["/login", "/login/", "/cadastro", "/cadastro/", "/register", "/register/", "/esqueci-senha", "/forgot-password", "/verify", "/verify/"].includes(destination.pathname)) return fallback;
      return `${destination.pathname}${destination.search}${destination.hash}`;
    } catch {
      return fallback;
    }
  }

  const next = safeNext(query.get("next"));
  if (page === "login" && query.has("next")) {
    query.delete("next");
    const remainingQuery = query.toString();
    const cleanUrl = `${window.location.pathname}${remainingQuery ? `?${remainingQuery}` : ""}${window.location.hash}`;
    try { window.history.replaceState(window.history.state, "", cleanUrl); } catch { /* URL cleanup must not block login */ }
  }

  function clearNextRedirectAttempt() {
    try { sessionStorage.removeItem(nextRedirectStorageKey); } catch { /* storage can be unavailable */ }
  }

  function nextRedirectAttempt() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(nextRedirectStorageKey) || "null");
      if (!saved || typeof saved.destination !== "string" || !Number.isFinite(saved.at)) return undefined;
      const age = Date.now() - saved.at;
      if (age < 0 || age > nextRedirectGuardMs) {
        clearNextRedirectAttempt();
        return undefined;
      }
      return safeNext(saved.destination);
    } catch {
      clearNextRedirectAttempt();
      return undefined;
    }
  }

  function navigateToNext(destination = next) {
    const safeDestination = safeNext(destination);
    try {
      sessionStorage.setItem(nextRedirectStorageKey, JSON.stringify({ destination: safeDestination, at: Date.now() }));
    } catch { /* the navigation can still proceed without the loop guard */ }
    window.location.replace(safeDestination);
  }

  document.querySelectorAll("[data-password-toggle]").forEach((toggle) => {
    toggle.addEventListener("click", () => {
      const input = $(toggle.dataset.passwordToggle);
      if (!input) return;
      const reveal = input.type === "password";
      input.type = reveal ? "text" : "password";
      toggle.textContent = reveal ? "Ocultar" : "Mostrar";
      toggle.setAttribute("aria-label", `${reveal ? "Ocultar" : "Mostrar"} senha`);
      toggle.setAttribute("aria-pressed", String(reveal));
    });
  });

  function installPasswordChecklist() {
    const input = $("password");
    const rules = $("password-rules");
    if (!input || !rules) return () => true;
    const checks = [
      ["length", (value) => value.length >= 12],
      ["uppercase", (value) => /\p{Lu}/u.test(value)],
      ["lowercase", (value) => /\p{Ll}/u.test(value)],
      ["number", (value) => /\p{N}/u.test(value)]
    ];
    const update = () => {
      const value = input.value;
      let satisfied = 0;
      for (const [name, check] of checks) {
        const row = rules.querySelector(`[data-password-rule="${name}"]`);
        const valid = check(value);
        satisfied += Number(valid);
        row.dataset.valid = String(valid);
        row.querySelector("span").textContent = valid ? "✓" : "○";
      }
      const complete = satisfied === checks.length;
      input.setCustomValidity(complete ? "" : "A senha precisa cumprir os quatro requisitos indicados.");
      const status = $("password-policy-status");
      if (status) status.textContent = value ? (complete ? "Senha pronta para continuar." : `${checks.length - satisfied} requisito(s) pendente(s).`) : "";
      return complete;
    };
    input.addEventListener("input", update);
    update();
    return update;
  }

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

  function startVerification({ challengeId, deliveryHint, method, flow, destination, userId }) {
    if (!challengeId) throw new Error("A solicitação foi aceita, mas não recebemos o identificador da confirmação. Tente novamente.");
    sessionStorage.setItem(challengeStorageKey, JSON.stringify({ challengeId: String(challengeId), deliveryHint: String(deliveryHint || ""), method: method === "totp" ? "totp" : "email", flow, destination: destination || "/app", userId: userId || "" }));
    window.location.assign("/verify");
  }

  async function redirectIfAlreadyAuthenticated() {
    const previousRedirect = nextRedirectAttempt();
    try {
      const response = await fetch("/api/v1/auth/session/check", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: "{}"
      });
      if (!response.ok) return false;
      const payload = await response.json().catch(() => ({}));
      if (!payload.authenticated) {
        if (previousRedirect === next) clearNextRedirectAttempt();
        return false;
      }
      if (previousRedirect === next) {
        setNotice("O destino solicitado retornou ao login. Interrompi a navegação automática para evitar um ciclo; confira sua sessão e tente novamente.", "error");
        return false;
      }
      navigateToNext(next);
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
        if (payload.authenticated === true) {
          sessionStorage.removeItem(challengeStorageKey);
          navigateToNext(next);
          return;
        }
        if (payload.method !== "totp") {
          throw new Error("O servidor solicitou uma confirmação por e-mail, mas esse método está desativado. O serviço de autenticação precisa ser atualizado.");
        }
        startVerification({ challengeId: payload.challengeId, deliveryHint: payload.deliveryHint, method: payload.method, flow: "login", destination: next });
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
    const updatePasswordChecklist = installPasswordChecklist();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      setError("");
      setNotice("");
      if (!form.reportValidity()) return;
      if (!updatePasswordChecklist()) return;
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
        updatePasswordChecklist();
        startVerification({ challengeId: payload.challengeId, deliveryHint: payload.deliveryHint, flow: "register" });
      } catch (error) {
        $("password").value = "";
        updatePasswordChecklist();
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
    const loginMethod = challenge?.method === "totp" ? "totp" : "email";
    const verifyNext = safeNext(challenge?.destination);
    const userId = typeof challenge?.userId === "string" ? challenge.userId : "";
    const form = $("verify-form");
    const challengeMissing = !challengeId;
    if (deliveryHint) $("delivery-copy").textContent = `Enviamos um código de confirmação para ${deliveryHint}.`;
    if (flow === "login") {
      $("page-title").textContent = loginMethod === "totp" ? "Confirme com seu autenticador" : "Confirme seu acesso";
      $("delivery-copy").textContent = loginMethod === "totp"
        ? "Abra o aplicativo autenticador associado à sua conta e informe o código atual."
        : deliveryHint ? `Enviamos um código de confirmação para ${deliveryHint}.` : "Enviamos um código de confirmação ao e-mail associado à sua conta.";
      $("code-hint").textContent = loginMethod === "totp"
        ? "Digite o código de seis dígitos do aplicativo ou um código de recuperação ainda não utilizado."
        : "Digite o código de seis dígitos enviado ao seu e-mail. Ele expira em 10 minutos.";
      $("code").maxLength = 64;
      $("code").inputMode = loginMethod === "totp" ? "text" : "numeric";
      $("code").previousElementSibling.textContent = loginMethod === "totp" ? "Código do aplicativo ou de recuperação" : "Código enviado por e-mail";
      const asideCopy = $("verify-aside-copy");
      if (asideCopy && loginMethod === "totp") asideCopy.textContent = "Use o código temporário do aplicativo autenticador vinculado à sua conta.";
      form.querySelector("button[type='submit'] .button-label").textContent = "Confirmar e entrar";
      $("verify-help").textContent = loginMethod === "totp"
        ? "Sem o aplicativo? Use um dos códigos de recuperação guardados ao ativar a verificação em duas etapas."
        : "Não recebeu? Confira a caixa de spam ou volte ao login para solicitar outro código.";
    }
    if (flow === "login" && challengeId && challenge?.method !== "totp") {
      $("page-title").textContent = "Acesse com sua senha";
      $("delivery-copy").textContent = "O código por e-mail deixou de ser usado para entrar. Volte ao login e informe seu usuário e senha.";
      form.hidden = true;
      $("verify-help").textContent = "A verificação em duas etapas, quando ativada, usa o aplicativo autenticador configurado na sua conta.";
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
          setBusy(form, false);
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
          setBusy(form, false);
          form.hidden = true;
          $("verify-help").hidden = true;
          $("approval-complete").hidden = false;
          $("approval-complete-title").textContent = "E-mail atualizado";
          $("approval-complete-copy").textContent = "O endereço foi confirmado e poderá ser usado para recuperar a senha e receber comunicações da conta.";
          $("approval-complete-link").href = "/access.html";
          $("approval-complete-link").textContent = "Voltar ao gerenciamento";
          setNotice("Novo endereço de e-mail confirmado.");
          return;
        }

        const payload = await post("/api/v1/auth/login/verify", { challengeId, code });
        $("code").value = "";
        if (payload.authenticated !== true) throw new Error("O código foi recebido, mas a sessão não foi confirmada. Tente entrar novamente.");
        sessionStorage.removeItem(challengeStorageKey);
        navigateToNext(verifyNext);
      } catch (error) {
        $("code").value = "";
        setError(error.message || "Não foi possível confirmar esse código.");
        setBusy(form, false);
      }
    });
  }

  if (page === "password-reset") {
    const requestForm = $("reset-request-form");
    const resetForm = $("reset-complete-form");
    const completePanel = $("reset-complete");
    const updatePasswordChecklist = installPasswordChecklist();
    let challengeId = "";
    let requestedEmail = "";

    requestForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      setError("");
      setNotice("");
      if (!requestForm.reportValidity()) return;
      setBusy(requestForm, true, "Verificando solicitação…");
      requestedEmail = $("reset-email").value.trim();
      try {
        const payload = await post("/api/v1/auth/password-reset/challenge", { email: requestedEmail });
        challengeId = typeof payload.challengeId === "string" ? payload.challengeId : "";
        if (!challengeId) throw new Error("Não foi possível iniciar a recuperação agora. Tente novamente.");
        setBusy(requestForm, false);
        setNotice("Se o endereço estiver associado a uma conta ativa, enviamos um código. Confira também o spam.");
        requestForm.hidden = true;
        resetForm.hidden = false;
        $("reset-email-display").textContent = requestedEmail;
        $("reset-code").focus();
      } catch (error) {
        setError(error.message || "Não foi possível iniciar a recuperação agora.");
        setBusy(requestForm, false);
      }
    });

    const confirmPassword = $("confirm-password");
    const updatePasswordMatch = () => {
      confirmPassword.setCustomValidity(confirmPassword.value && confirmPassword.value !== $("password").value
        ? "As senhas precisam ser iguais."
        : "");
    };
    $("password").addEventListener("input", updatePasswordMatch);
    confirmPassword.addEventListener("input", updatePasswordMatch);

    resetForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      setError("");
      if (!challengeId || !resetForm.reportValidity() || !updatePasswordChecklist()) return;
      updatePasswordMatch();
      if (!confirmPassword.reportValidity()) return;
      setBusy(resetForm, true, "Atualizando senha…");
      try {
        await post("/api/v1/auth/password-reset/complete", {
          challengeId,
          code: $("reset-code").value.trim(),
          newPassword: $("password").value
        });
        $("password").value = "";
        confirmPassword.value = "";
        $("reset-code").value = "";
        setBusy(resetForm, false);
        resetForm.hidden = true;
        completePanel.hidden = false;
        $("reset-email-display").textContent = requestedEmail;
      } catch (error) {
        $("reset-code").value = "";
        setError(error.message || "Não foi possível redefinir a senha.");
        setBusy(resetForm, false);
      }
    });

    $("reset-change-email").addEventListener("click", () => {
      setError("");
      setNotice("");
      resetForm.hidden = true;
      requestForm.hidden = false;
      challengeId = "";
      $("reset-email").focus();
    });
  }
})();
