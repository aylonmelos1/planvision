(() => {
  const statusCopy = document.querySelector("#status-copy");
  const statusPill = document.querySelector("#status-pill");
  const setupArea = document.querySelector("#setup-area");
  const disableArea = document.querySelector("#disable-area");
  const enrollment = document.querySelector("#enrollment");
  const message = document.querySelector("#message");
  const recoveryArea = document.querySelector("#recovery-area");

  async function request(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error?.message || "Não foi possível concluir a operação.");
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function showMessage(text, kind = "") {
    message.textContent = text;
    message.className = `message ${kind}`;
  }

  function renderStatus(enabled) {
    statusCopy.textContent = enabled
      ? "Sua conta exige um código do aplicativo autenticador para entrar."
      : "Adicione uma camada extra de segurança à sua conta.";
    statusPill.textContent = enabled ? "Ativada" : "Desativada";
    statusPill.className = `pill ${enabled ? "on" : "off"}`;
    setupArea.hidden = enabled;
    disableArea.hidden = !enabled;
  }

  async function loadStatus() {
    try {
      const status = await request("/api/v1/auth/totp/status");
      renderStatus(Boolean(status.enabled));
    } catch (error) {
      statusCopy.textContent = error.status === 401
        ? "Entre na sua conta para gerenciar a verificação em duas etapas."
        : error.message;
      statusPill.textContent = error.status === 401 ? "Sessão necessária" : "Indisponível";
      statusPill.className = "pill off";
      setupArea.hidden = true;
      disableArea.hidden = true;
    }
  }

  document.querySelector("#start-setup").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    showMessage("");
    try {
      const result = await request("/api/v1/auth/totp/enrollment", { method: "POST", body: "{}" });
      document.querySelector("#secret-key").textContent = result.secret;
      const provisioningLink = document.querySelector("#provisioning-link");
      provisioningLink.href = result.provisioningUri;
      provisioningLink.textContent = "Abrir cadastro no aplicativo autenticador";
      const expiry = new Date(result.expiresAt);
      document.querySelector("#expires-copy").textContent = `Esta chave expira às ${expiry.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}.`;
      enrollment.hidden = false;
      button.hidden = true;
      document.querySelector("#confirm-code").focus();
    } catch (error) {
      showMessage(error.message, "error");
      button.disabled = false;
    }
  });

  document.querySelector("#copy-secret").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.querySelector("#secret-key").textContent);
      showMessage("Chave copiada.", "success");
    } catch {
      showMessage("Não foi possível copiar. Selecione a chave manualmente.", "error");
    }
  });

  document.querySelector("#confirm-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const code = document.querySelector("#confirm-code").value.trim();
      const result = await request("/api/v1/auth/totp/enrollment/verify", {
        method: "POST",
        body: JSON.stringify({ code })
      });
      const list = document.querySelector("#recovery-codes");
      list.replaceChildren(...result.recoveryCodes.map((value) => {
        const item = document.createElement("li");
        const code = document.createElement("code");
        code.textContent = value;
        item.append(code);
        return item;
      }));
      recoveryArea.hidden = false;
      enrollment.hidden = true;
      document.querySelector("#start-setup").hidden = true;
      document.querySelector("#secret-key").textContent = "";
      document.querySelector("#provisioning-link").removeAttribute("href");
      document.querySelector("#provisioning-link").textContent = "";
      document.querySelector("#confirm-code").value = "";
      renderStatus(true);
      showMessage("Verificação em duas etapas ativada.", "success");
    } catch (error) {
      showMessage(error.message, "error");
      submit.disabled = false;
    }
  });

  document.querySelector("#copy-recovery").addEventListener("click", async () => {
    const codes = [...document.querySelectorAll("#recovery-codes code")].map((item) => item.textContent).join("\n");
    try {
      await navigator.clipboard.writeText(codes);
      showMessage("Códigos de recuperação copiados.", "success");
    } catch {
      showMessage("Não foi possível copiar. Selecione os códigos manualmente.", "error");
    }
  });

  document.querySelector("#disable-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const code = document.querySelector("#disable-code").value.trim();
      await request("/api/v1/auth/totp/disable", { method: "POST", body: JSON.stringify({ code }) });
      document.querySelector("#disable-code").value = "";
      recoveryArea.hidden = true;
      renderStatus(false);
      document.querySelector("#start-setup").hidden = false;
      showMessage("Verificação em duas etapas desativada.", "success");
    } catch (error) {
      showMessage(error.message, "error");
    } finally {
      submit.disabled = false;
    }
  });

  void loadStatus();
  window.addEventListener("pagehide", () => {
    document.querySelector("#secret-key").textContent = "";
    document.querySelector("#provisioning-link").removeAttribute("href");
    document.querySelector("#provisioning-link").textContent = "";
    document.querySelector("#recovery-codes").replaceChildren();
  });
})();
