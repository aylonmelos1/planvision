(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const state = { user: null, expiresAt: null, permissions: [], users: [], audit: [], pendingRegistrations: [], toastTimer: 0, pendingConfirm: null };

  async function api(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    headers.set("Cache-Control", "no-cache");
    headers.set("Pragma", "no-cache");
    const response = await fetch(url, { ...options, headers, credentials: "same-origin", cache: "no-store" });
    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.includes("application/json") ? await response.json() : {};
    if (!response.ok) {
      const error = new Error(payload?.error?.message || payload?.message || `Não foi possível concluir a operação (${response.status})`);
      error.status = response.status;
      error.code = payload?.error?.code;
      throw error;
    }
    return payload;
  }

  function unwrap(payload, keys = []) {
    if (Array.isArray(payload)) return payload;
    for (const key of keys) if (Array.isArray(payload?.[key])) return payload[key];
    if (Array.isArray(payload?.data)) return payload.data;
    return payload?.data || payload;
  }

  function normalizeUser(value) {
    const source = value?.user || value?.principal || value || {};
    return {
      id: String(source.id || source.userId || ""),
      username: String(source.username || ""),
      displayName: String(source.displayName || source.name || source.username || "Usuário"),
      email: String(source.email || ""),
      emailVerified: Boolean(source.emailVerified),
      registrationStatus: String(source.registrationStatus || "approved"),
      active: source.active !== false,
      superadmin: Boolean(source.superadmin || source.isSuperadmin),
      managerUserId: source.managerUserId || null,
      createdAt: source.createdAt || source.created_at || null,
      permissions: Array.isArray(source.permissions) ? source.permissions.map(normalizeGrant) : []
    };
  }

  function normalizeGrant(grant) {
    if (typeof grant === "string") return { permissionKey: grant, canDelegate: false };
    const permission = grant.permission || grant.permissionKey || grant.key || "";
    return {
      permissionKey: String(typeof permission === "object" ? permission.key || permission.id || "" : permission),
      canDelegate: Boolean(grant.canDelegate || grant.can_delegate)
    };
  }

  function showLogin(_message = "") {
    const destination = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.location.replace(`/login?next=${encodeURIComponent(destination.startsWith("/") && !destination.startsWith("//") ? destination : "/access.html")}`);
  }

  function showAccess() {
    $("session-loading").hidden = true;
    $("access-view").hidden = false;
    $("logout-button").hidden = false;
    $("current-user").textContent = `${state.user.displayName} · @${state.user.username || "conta"}`;
    $("current-role").textContent = state.user.superadmin ? "Superadministrador" : canManageUsers() ? "Gestor de acesso" : "Usuário";
    $("session-expiry").textContent = state.expiresAt ? `Sessão até ${formatDate(state.expiresAt)}` : "";
    const canManage = canManageUsers();
    document.querySelectorAll("[data-access-management]").forEach((node) => { node.hidden = !canManage; });
  }

  function toast(message, isError = false) {
    const element = $("toast");
    element.textContent = message;
    element.classList.toggle("error", isError);
    element.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { element.hidden = true; }, 4200);
  }

  function setNotice(message, isError = false) {
    const node = isError ? $("page-error") : $("page-status");
    const other = isError ? $("page-status") : $("page-error");
    other.hidden = true;
    node.textContent = message;
    node.hidden = !message;
  }

  function formatDate(value) {
    if (!value) return "Data não informada";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" }).format(date);
  }

  function permissionKey(permission) {
    return String(permission.key || permission.permissionKey || permission.id || "");
  }

  function permissionLabel(permission) {
    return String(permission.label || permission.name || permission.title || permissionKey(permission));
  }

  function groupLabel(group) {
    return ({ analysis: "Análises", library: "Biblioteca", administration: "Administração" })[group] || group;
  }

  function permissionDescription(permission) {
    if (permission.description || permission.help) return String(permission.description || permission.help);
    const descriptions = {
      "analyses.create": "Enviar uma planta e iniciar uma nova análise.",
      "analyses.read_own": "Consultar análises que você iniciou.",
      "analyses.read_team": "Consultar análises de pessoas da sua equipe.",
      "analyses.read_all": "Consultar todas as análises do sistema.",
      "analyses.review_own": "Conferir e alterar ocorrências das próprias análises.",
      "analyses.review_team": "Conferir e alterar ocorrências da equipe.",
      "analyses.review_all": "Conferir e alterar ocorrências de todas as análises.",
      "library.read": "Consultar itens e descrições da biblioteca de símbolos.",
      "library.write": "Criar, editar e desativar itens da biblioteca.",
      "admin.settings": "Alterar configurações de execução de Muse e Jev.",
      "admin.users": "Criar contas e administrar acessos da equipe.",
      "access.delegate": "Repassar permissões que você recebeu com direito de delegação.",
      "learning.read": "Consultar registros e resultados de aprendizado humano."
    };
    return descriptions[permissionKey(permission)] || permissionKey(permission);
  }

  function mayDelegatePermission(permission) {
    return Boolean(state.user?.superadmin || state.user?.permissions.some((grant) => grant.permissionKey === permissionKey(permission) && grant.canDelegate));
  }

  function canManageUsers() {
    if (state.user?.superadmin) return true;
    const hasAdminGrant = state.user?.permissions.some((grant) => grant.permissionKey === "admin.users");
    const canDelegateAdmin = mayDelegatePermission("admin.users");
    const hasDelegationAccess = state.user?.permissions.some((grant) => grant.permissionKey === "access.delegate");
    return Boolean(hasAdminGrant && canDelegateAdmin && hasDelegationAccess);
  }

  function renderInitialPermissions() {
    const target = $("initial-permission-list");
    target.replaceChildren();
    const available = state.permissions.filter((permission) => state.user?.superadmin || (permission.delegable && mayDelegatePermission(permission)));
    if (!available.length) {
      const note = document.createElement("p");
      note.className = "empty-inline";
      note.textContent = "Você pode criar a conta, mas não recebeu permissão delegável para conceder acessos iniciais.";
      target.append(note);
      return;
    }
    let lastGroup = "";
    for (const permission of available) {
      const group = groupLabel(String(permission.group || ""));
      if (group !== lastGroup) {
        const heading = document.createElement("h4");
        heading.className = "initial-permission-group";
        heading.textContent = group;
        target.append(heading);
        lastGroup = group;
      }
      const row = document.createElement("div");
      row.className = "initial-permission-row";
      const grantLabel = document.createElement("label");
      grantLabel.className = "initial-grant-label";
      const grant = document.createElement("input");
      grant.type = "checkbox";
      grant.dataset.initialPermission = permissionKey(permission);
      const copy = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = permissionLabel(permission);
      const description = document.createElement("small");
      description.textContent = permissionDescription(permission);
      copy.append(title, description);
      grantLabel.append(grant, copy);

      const delegateLabel = document.createElement("label");
      delegateLabel.className = "initial-delegate-label";
      const delegate = document.createElement("input");
      delegate.type = "checkbox";
      delegate.disabled = true;
      delegate.dataset.initialDelegate = permissionKey(permission);
      delegate.setAttribute("aria-label", `Permitir delegação de ${permissionLabel(permission)} pelo novo usuário`);
      grant.addEventListener("change", () => { delegate.disabled = !grant.checked || !permission.delegable; if (!grant.checked) delegate.checked = false; });
      delegateLabel.append(delegate, document.createTextNode("Pode delegar"));
      row.append(grantLabel, delegateLabel);
      target.append(row);
    }
  }

  function renderCatalog() {
    const target = $("permission-catalog");
    target.replaceChildren();
    $("permissions-empty").hidden = state.permissions.length > 0;
    let lastGroup = "";
    for (const permission of state.permissions) {
      const rawGroup = String(permission.group || "");
      const group = groupLabel(rawGroup);
      if (group && group !== lastGroup) {
        const groupHeading = document.createElement("h3");
        groupHeading.className = "catalog-group";
        groupHeading.textContent = group;
        target.append(groupHeading);
        lastGroup = group;
      }
      const row = document.createElement("div");
      row.className = "catalog-item";
      const title = document.createElement("strong");
      title.textContent = permissionLabel(permission);
      const description = document.createElement("p");
      description.textContent = permissionDescription(permission);
      const badge = document.createElement("span");
      const delegable = Boolean(permission.delegable || permission.canDelegate);
      badge.className = `catalog-badge${delegable ? " delegable" : ""}`;
      badge.textContent = delegable ? "Pode ser delegada" : "Não delegável";
      row.append(title, description, badge);
      target.append(row);
    }
    renderInitialPermissions();
  }

  function makePermissionControls(user, permission, grant) {
    const row = document.createElement("div");
    row.className = "permission-row-wrap";
    const label = document.createElement("label");
    label.className = "permission-row";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(grant);
    input.dataset.userId = user.id;
    input.dataset.permission = permissionKey(permission);
    input.setAttribute("aria-label", `${grant ? "Revogar" : "Conceder"} ${permissionLabel(permission)} para ${user.displayName}`);
    const copy = document.createElement("span");
    copy.append(document.createTextNode(permissionLabel(permission)));
    const hint = document.createElement("small");
    hint.textContent = grant ? "Acesso concedido" : permission.delegable ? "Pode ser delegada" : "Apenas concedida por administrador autorizado";
    copy.append(hint);
    const mayEdit = mayDelegatePermission(permission);
    if (!user.active || user.superadmin || !mayEdit) input.disabled = true;
    if (!mayEdit && user.active && !user.superadmin) hint.textContent = grant ? "Acesso concedido · você não pode alterá-lo" : "Você não pode delegar esta permissão";
    label.append(input, copy);

    const delegationLabel = document.createElement("label");
    delegationLabel.className = "delegate-row";
    const delegation = document.createElement("input");
    delegation.type = "checkbox";
    delegation.checked = Boolean(grant?.canDelegate);
    delegation.disabled = !grant || !permission.delegable || !user.active || user.superadmin || !mayEdit;
    delegation.setAttribute("aria-label", `Permitir que ${user.displayName} delegue ${permissionLabel(permission)}`);
    delegation.addEventListener("change", () => changeDelegation(user, permission, delegation, Boolean(grant?.canDelegate)));
    delegationLabel.append(delegation, document.createTextNode("Pode repassar este acesso"));

    input.addEventListener("change", () => changePermission(user, permission, input, delegation, grant));
    row.append(label, delegationLabel);
    return row;
  }

  function renderUsers() {
    const target = $("users-list");
    target.replaceChildren();
    const term = $("user-search").value.trim().toLocaleLowerCase("pt-BR");
    const statusFilter = $("user-status-filter").value;
    const manageableUsers = state.users.filter((user) => user.registrationStatus !== "pending");
    const users = manageableUsers.filter((user) => {
      const matchesTerm = !term || `${user.displayName} ${user.username} ${user.email}`.toLocaleLowerCase("pt-BR").includes(term);
      const matchesStatus = statusFilter === "all"
        || (statusFilter === "pending" && user.registrationStatus === "pending")
        || (statusFilter === "active" && user.active && user.registrationStatus !== "pending")
        || (statusFilter === "inactive" && !user.active && user.registrationStatus !== "pending");
      return matchesTerm && matchesStatus;
    });
    $("user-count").textContent = String(manageableUsers.length);
    $("users-empty").hidden = users.length !== 0;
    if (!users.length) {
      const filtered = manageableUsers.length > 0;
      $("users-empty-title").textContent = filtered ? "Nenhum resultado" : "Nenhum usuário subordinado";
      $("users-empty-copy").textContent = filtered ? "Ajuste a busca ou o filtro de situação." : "Crie uma conta para começar a delegar acessos.";
    }

    for (const user of users) {
      const card = document.createElement("article");
      card.className = `user-card${user.active ? "" : " inactive"}`;
      const head = document.createElement("div");
      head.className = "user-card-head";
      const identity = document.createElement("div");
      const name = document.createElement("h3");
      name.className = "user-name";
      name.textContent = user.displayName;
      const meta = document.createElement("p");
      meta.className = "user-meta";
      meta.textContent = `@${user.username}${user.email ? ` · ${user.email}${user.emailVerified ? "" : " · e-mail não confirmado"}` : " · sem e-mail"}${user.superadmin ? " · Superadministrador" : ""}`;
      identity.append(name, meta);
      const status = document.createElement("span");
      const pendingRegistration = user.registrationStatus === "pending";
      const rejectedRegistration = user.registrationStatus === "rejected";
      status.className = `user-state${user.active && !pendingRegistration && !rejectedRegistration ? "" : " off"}`;
      status.textContent = pendingRegistration ? "Aguardando aprovação" : rejectedRegistration ? "Cadastro recusado" : (user.active ? "Ativo" : "Desativado");
      head.append(identity, status);

      const controls = document.createElement("div");
      controls.className = "user-controls";
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = user.active ? "deactivate" : "activate";
      toggle.textContent = user.active ? "Desativar conta" : "Reativar conta";
      toggle.disabled = user.superadmin || pendingRegistration || rejectedRegistration;
      toggle.addEventListener("click", () => confirmActiveChange(user));
      controls.append(toggle);

      const emailForm = document.createElement("form");
      emailForm.className = "user-email-form";
      emailForm.hidden = true;
      const emailLabel = document.createElement("label");
      emailLabel.textContent = "E-mail de contato e recuperação";
      const emailInput = document.createElement("input");
      emailInput.type = "email";
      emailInput.maxLength = 254;
      emailInput.required = true;
      emailInput.autocomplete = "email";
      emailInput.value = user.email;
      emailInput.setAttribute("aria-label", `E-mail de ${user.displayName}`);
      emailLabel.append(emailInput);
      const emailActions = document.createElement("div");
      emailActions.className = "user-email-actions";
      const sendCode = document.createElement("button");
      sendCode.type = "submit";
      sendCode.className = "primary-button";
      sendCode.textContent = "Enviar código para confirmar endereço";
      const cancelEmail = document.createElement("button");
      cancelEmail.type = "button";
      cancelEmail.className = "quiet-button";
      cancelEmail.textContent = "Cancelar";
      cancelEmail.addEventListener("click", () => { emailForm.hidden = true; emailButton.focus(); });
      emailActions.append(sendCode, cancelEmail);
      emailForm.append(emailLabel, emailActions);
      const emailButton = document.createElement("button");
      emailButton.type = "button";
      emailButton.textContent = user.email ? "Alterar e-mail" : "Cadastrar e-mail";
      emailButton.disabled = user.superadmin || pendingRegistration || rejectedRegistration;
      emailButton.addEventListener("click", () => { emailForm.hidden = !emailForm.hidden; if (!emailForm.hidden) emailInput.focus(); });
      controls.append(emailButton);
      emailForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!emailForm.reportValidity()) return;
        sendCode.disabled = true;
        try {
          const challenge = await api(`/api/v1/admin/access/users/${encodeURIComponent(user.id)}/email/challenge`, {
            method: "POST",
            body: JSON.stringify({ email: emailInput.value.trim() })
          });
          sessionStorage.setItem("planvision-auth-challenge", JSON.stringify({
            challengeId: String(challenge.challengeId || ""),
            deliveryHint: String(challenge.deliveryHint || ""),
            flow: "email_update",
            destination: "/access.html",
            userId: user.id
          }));
          window.location.assign("/verify");
        } catch (error) {
          sendCode.disabled = false;
          toast(error.message || "Não foi possível enviar o código de confirmação.", true);
          if (error.status === 401) showLogin("Sua sessão expirou. Entre novamente.");
        }
      });

      const permissions = document.createElement("details");
      permissions.className = "user-permissions";
      const summary = document.createElement("summary");
      const grantCount = user.permissions.length;
      summary.textContent = `Permissões diretas · ${grantCount}`;
      permissions.append(summary);
      const permissionControls = document.createElement("div");
      permissionControls.className = "permission-controls-list";
      const heading = document.createElement("h4");
      heading.textContent = "Conceder, revogar ou permitir delegação";
      permissionControls.append(heading);
      for (const permission of state.permissions) {
        const key = permissionKey(permission);
        const grant = user.permissions.find((item) => item.permissionKey === key);
        permissionControls.append(makePermissionControls(user, permission, grant));
      }
      permissions.append(permissionControls);
      card.append(head, controls, emailForm, permissions);
      target.append(card);
    }
  }

  function renderRegistrationQueue() {
    const section = $("registration-review");
    if (!section) return;
    const visible = Boolean(state.user?.superadmin);
    section.hidden = !visible;
    if (!visible) return;
    const target = $("registration-list");
    target.replaceChildren();
    $("registration-count").textContent = String(state.pendingRegistrations.length);
    $("registrations-empty").hidden = state.pendingRegistrations.length > 0;

    for (const registration of state.pendingRegistrations) {
      const card = document.createElement("article");
      card.className = "registration-card";
      const heading = document.createElement("div");
      heading.className = "registration-card-heading";
      const identity = document.createElement("div");
      const title = document.createElement("h4");
      title.textContent = registration.displayName;
      const details = document.createElement("p");
      details.textContent = `@${registration.username} · ${registration.email || "sem e-mail"}${registration.createdAt ? ` · recebido ${formatDate(registration.createdAt)}` : ""}`;
      identity.append(title, details);
      const verified = document.createElement("span");
      verified.className = `user-state${registration.emailVerified ? "" : " off"}`;
      verified.textContent = registration.emailVerified ? "E-mail confirmado" : "E-mail não confirmado";
      heading.append(identity, verified);

      const managerLabel = document.createElement("label");
      managerLabel.className = "registration-manager";
      managerLabel.textContent = "Gestor responsável";
      const managerSelect = document.createElement("select");
      managerSelect.setAttribute("aria-label", `Gestor de ${registration.displayName}`);
      const managers = new Map();
      if (state.user?.active) managers.set(state.user.id, state.user);
      for (const user of state.users) {
        if (user.active && user.registrationStatus === "approved") managers.set(user.id, user);
      }
      const noManager = document.createElement("option");
      noManager.value = "";
      noManager.textContent = "Sem gestor direto";
      managerSelect.append(noManager);
      for (const manager of managers.values()) {
        const option = document.createElement("option");
        option.value = manager.id;
        option.textContent = manager.id === state.user?.id ? `${manager.displayName} (você)` : manager.displayName;
        option.selected = manager.id === state.user?.id;
        managerSelect.append(option);
      }
      managerLabel.append(managerSelect);

      const grantFieldset = document.createElement("fieldset");
      grantFieldset.className = "registration-grants";
      const legend = document.createElement("legend");
      legend.textContent = "Permissões iniciais";
      grantFieldset.append(legend);
      if (!state.permissions.length) {
        const empty = document.createElement("p");
        empty.className = "empty-inline";
        empty.textContent = "Carregando catálogo de permissões…";
        grantFieldset.append(empty);
      } else {
        for (const permission of state.permissions) {
          const label = document.createElement("label");
          label.className = "registration-grant-option";
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.value = permissionKey(permission);
          checkbox.dataset.registrationGrant = permissionKey(permission);
          const copy = document.createElement("span");
          copy.textContent = permissionLabel(permission);
          label.append(checkbox, copy);
          grantFieldset.append(label);
        }
      }

      const actions = document.createElement("div");
      actions.className = "registration-actions";
      const approve = document.createElement("button");
      approve.type = "button";
      approve.className = "primary-button";
      approve.textContent = "Aprovar e conceder acessos";
      approve.addEventListener("click", async () => {
        const permissions = [...grantFieldset.querySelectorAll("[data-registration-grant]:checked")].map((input) => ({ permission: input.dataset.registrationGrant, canDelegate: false }));
        if (!permissions.length) { toast("Escolha pelo menos uma permissão antes de aprovar.", true); return; }
        approve.disabled = true;
        try {
          await api(`/api/v1/admin/access/registrations/${encodeURIComponent(registration.id)}/approve`, {
            method: "POST",
            body: JSON.stringify({ managerUserId: managerSelect.value || undefined, permissions })
          });
          await Promise.all([loadPendingRegistrations(), loadUsers(), loadAudit()]);
          toast(`Cadastro de ${registration.displayName} aprovado.`);
        } catch (error) {
          approve.disabled = false;
          toast(error.message || "Não foi possível aprovar este cadastro.", true);
          if (error.status === 401) showLogin("Sua sessão expirou. Entre novamente.");
        }
      });
      const reject = document.createElement("button");
      reject.type = "button";
      reject.className = "quiet-button";
      reject.textContent = "Recusar cadastro";
      reject.addEventListener("click", async () => {
        const confirmed = await askConfirmation("Recusar cadastro?", `A conta de ${registration.displayName} não poderá entrar no PlanVision.`, "Recusar");
        if (!confirmed) return;
        reject.disabled = true;
        try {
          await api(`/api/v1/admin/access/registrations/${encodeURIComponent(registration.id)}/reject`, { method: "POST", body: JSON.stringify({}) });
          await Promise.all([loadPendingRegistrations(), loadUsers(), loadAudit()]);
          toast(`Cadastro de ${registration.displayName} recusado.`);
        } catch (error) {
          reject.disabled = false;
          toast(error.message || "Não foi possível recusar este cadastro.", true);
          if (error.status === 401) showLogin("Sua sessão expirou. Entre novamente.");
        }
      });
      actions.append(approve, reject);
      card.append(heading, managerLabel, grantFieldset, actions);
      target.append(card);
    }
  }

  function auditDescription(item) {
    const action = String(item.action || item.eventType || item.type || "Alteração de acesso");
    const labels = {
      user_created: "Conta criada", user_enabled: "Conta ativada", user_disabled: "Conta desativada",
      permission_granted: "Permissão concedida", permission_revoked: "Permissão revogada",
      profile_updated: "Perfil atualizado", password_changed: "Senha alterada",
      granted: "Permissão concedida", revoked: "Permissão revogada"
    };
    return labels[action] || action.replaceAll("_", " ");
  }

  function renderAudit() {
    const target = $("audit-list");
    target.replaceChildren();
    $("audit-empty").hidden = state.audit.length > 0;
    const people = new Map([[state.user?.id, state.user], ...state.users.map((user) => [user.id, user])]);
    for (const item of state.audit) {
      const row = document.createElement("article");
      row.className = "audit-row";
      const time = document.createElement("time");
      const created = item.createdAt || item.created_at || item.timestamp || item.occurredAt;
      if (created) {
        const date = new Date(created);
        if (!Number.isNaN(date.getTime())) time.dateTime = date.toISOString();
      }
      time.textContent = formatDate(created);
      const action = document.createElement("strong");
      action.textContent = auditDescription(item);
      const detail = document.createElement("p");
      const actorRecord = people.get(item.actorUserId);
      const targetRecord = people.get(item.targetUserId);
      const actor = item.actorDisplayName || item.actorUsername || actorRecord?.displayName || item.actor || (item.actorUserId ? `${String(item.actorUserId).slice(0, 8)}…` : "Sistema");
      const subject = item.subjectDisplayName || item.targetUsername || targetRecord?.displayName || item.target || (item.targetUserId ? `${String(item.targetUserId).slice(0, 8)}…` : "");
      const permission = item.permissionLabel || item.permissionKey || item.permission || "";
      detail.textContent = [actor ? `Por ${actor}` : "", subject ? `para ${subject}` : "", permission].filter(Boolean).join(" · ");
      row.append(time, action, detail);
      target.append(row);
    }
  }

  async function loadUsers() {
    const actorId = state.user?.id;
    $("users-loading").hidden = false;
    try {
      const payload = await api("/api/v1/admin/access/users/query", { method: "POST", body: "{}" });
      if (state.user?.id !== actorId) return;
      const list = unwrap(payload, ["users", "items", "subordinates"]);
      state.users = (Array.isArray(list) ? list : []).map(normalizeUser).filter((user) => user.id !== state.user?.id);
      renderUsers();
    } finally {
      $("users-loading").hidden = true;
    }
  }

  async function loadPendingRegistrations() {
    if (!state.user?.superadmin) {
      state.pendingRegistrations = [];
      renderRegistrationQueue();
      return;
    }
    const actorId = state.user.id;
    $("registrations-loading").hidden = false;
    try {
      const payload = await api("/api/v1/admin/access/registrations/pending", { method: "POST", body: "{}" });
      if (state.user?.id !== actorId) return;
      const list = unwrap(payload, ["registrations", "users", "items"]);
      state.pendingRegistrations = (Array.isArray(list) ? list : []).map(normalizeUser);
      renderRegistrationQueue();
    } finally {
      $("registrations-loading").hidden = true;
    }
  }

  async function loadPermissions() {
    const payload = await api("/api/v1/admin/access/permissions");
    const list = unwrap(payload, ["permissions", "items"]);
    state.permissions = Array.isArray(list) ? list : [];
    renderCatalog();
    renderUsers();
  }

  async function loadAudit() {
    const actorId = state.user?.id;
    $("audit-loading").hidden = false;
    try {
      const payload = await api("/api/v1/admin/access/audit", { method: "POST", body: "{}" });
      if (state.user?.id !== actorId) return;
      const list = unwrap(payload, ["events", "audit", "items"]);
      state.audit = Array.isArray(list) ? list.slice(0, 100) : [];
      renderAudit();
    } finally {
      $("audit-loading").hidden = true;
    }
  }

  async function refreshAll() {
    const actorId = state.user?.id;
    if (!canManageUsers()) {
      setNotice("Seu perfil não tem alçada para administrar usuários. Você ainda pode consultar sua conta e voltar às análises.");
      return;
    }
    setNotice("");
    const tasks = [
      { label: "usuários subordinados", load: loadUsers },
      { label: "catálogo de permissões", load: loadPermissions },
      { label: "histórico de acessos", load: loadAudit }
    ];
    if (state.user?.superadmin) tasks.push({ label: "cadastros pendentes", load: loadPendingRegistrations });
    const results = await Promise.allSettled(tasks.map(({ load }) => load()));
    if (state.user?.id !== actorId) return;
    renderRegistrationQueue();
    const failures = results.flatMap((result, index) => result.status === "rejected"
      ? [{ label: tasks[index].label, error: result.reason }]
      : []);
    const authFailure = failures.find((result) => result.error?.status === 401);
    if (authFailure) return showLogin("Sua sessão expirou. Entre novamente.");
    if (failures.length) {
      const csrfFailures = failures.filter((result) => result.error?.code === "CSRF_ORIGIN_REJECTED");
      if (csrfFailures.length) {
        setNotice(`A validação de origem bloqueou o carregamento de ${csrfFailures.map((result) => result.label).join(", ")}. Atualize a página e tente novamente.`, true);
      } else {
        const denied = failures.filter((result) => result.error?.status === 403).map((result) => result.label);
        setNotice(denied.length
          ? `A API negou acesso a: ${denied.join(", ")}. Confira as permissões desta conta.`
          : `Não foi possível carregar ${failures.map((result) => result.label).join(", ")}: ${failures[0].error?.message || "erro inesperado"}`, true);
      }
    }
  }

  async function changePermission(user, permission, checkbox, delegation, previousGrant) {
    const key = permissionKey(permission);
    checkbox.disabled = true;
    try {
      if (checkbox.checked) {
        await api(`/api/v1/admin/access/users/${encodeURIComponent(user.id)}/permissions/${encodeURIComponent(key)}`, {
          method: "PUT", body: JSON.stringify({ canDelegate: Boolean(permission.delegable && delegation.checked) })
        });
        toast(`Acesso concedido: ${permissionLabel(permission)}.`);
      } else {
        await api(`/api/v1/admin/access/users/${encodeURIComponent(user.id)}/permissions/${encodeURIComponent(key)}`, { method: "DELETE" });
        toast(`Acesso revogado: ${permissionLabel(permission)}.`);
      }
      await Promise.all([loadUsers(), loadAudit()]);
    } catch (error) {
      checkbox.checked = Boolean(previousGrant);
      checkbox.disabled = false;
      delegation.checked = Boolean(previousGrant?.canDelegate);
      delegation.disabled = !previousGrant || !permission.delegable || !user.active || user.superadmin;
      toast(error.message || "Não foi possível alterar a permissão.", true);
      if (error.status === 401) showLogin("Sua sessão expirou. Entre novamente.");
    }
  }

  async function changeDelegation(user, permission, checkbox, previousValue) {
    checkbox.disabled = true;
    try {
      await api(`/api/v1/admin/access/users/${encodeURIComponent(user.id)}/permissions/${encodeURIComponent(permissionKey(permission))}`, {
        method: "PUT", body: JSON.stringify({ canDelegate: checkbox.checked })
      });
      await Promise.all([loadUsers(), loadAudit()]);
      toast(checkbox.checked ? "Delegação liberada para esta permissão." : "Delegação removida.");
    } catch (error) {
      checkbox.checked = previousValue;
      checkbox.disabled = false;
      toast(error.message || "Não foi possível alterar a delegação.", true);
      if (error.status === 401) showLogin("Sua sessão expirou. Entre novamente.");
    }
  }

  function askConfirmation(title, copy, actionLabel) {
    return new Promise((resolve) => {
      const dialog = $("confirm-dialog");
      $("confirm-title").textContent = title;
      $("confirm-copy").textContent = copy;
      $("confirm-accept").textContent = actionLabel;
      const finish = (event) => {
        dialog.removeEventListener("close", finish);
        resolve(dialog.returnValue === "confirm");
      };
      dialog.addEventListener("close", finish, { once: true });
      dialog.showModal();
      $("confirm-cancel").focus();
    });
  }

  async function confirmActiveChange(user) {
    const next = !user.active;
    const confirmed = await askConfirmation(next ? "Reativar conta?" : "Desativar conta?", next
      ? `A conta de ${user.displayName} poderá entrar novamente.`
      : `A conta de ${user.displayName} perderá o acesso ao PlanVision.`, next ? "Reativar" : "Desativar");
    if (!confirmed) return;
    try {
      await api(`/api/v1/admin/access/users/${encodeURIComponent(user.id)}/active`, { method: "PATCH", body: JSON.stringify({ active: next }) });
      await Promise.all([loadUsers(), loadAudit()]);
      toast(next ? "Conta reativada." : "Conta desativada.");
    } catch (error) {
      toast(error.message || "Não foi possível alterar a conta.", true);
      if (error.status === 401) showLogin("Sua sessão expirou. Entre novamente.");
    }
  }

  async function checkSession() {
    try {
      const payload = await window.planVisionAuthSession?.refresh();
      if (payload?.authenticated === false) return showLogin();
      if (!payload?.principal) return showLogin("A gestão de usuários requer uma conta individual vinculada ao banco de dados.");
      const user = normalizeUser(payload.principal);
      if (state.user && state.user.id !== user.id) {
        state.users = [];
        state.audit = [];
        state.pendingRegistrations = [];
        renderUsers();
        renderAudit();
        renderRegistrationQueue();
      }
      state.user = user;
      state.expiresAt = payload.expiresAt || null;
      showAccess();
      await refreshAll();
    } catch (error) {
      if (error.status === 401) return showLogin();
      showLogin(error.message || "Não foi possível validar sua sessão.");
    }
  }

  $("logout-button").addEventListener("click", async () => {
    try { await api("/api/v1/auth/session", { method: "DELETE" }); }
    catch (error) { if (error.status !== 401) toast(error.message, true); }
    state.user = null;
    state.expiresAt = null;
    showLogin("Sessão encerrada.");
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void checkSession();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void checkSession();
  });

  $("show-create").addEventListener("click", () => {
    $("create-form").hidden = false;
    $("show-create").hidden = true;
    $("new-display-name").focus();
  });

  function closeCreateForm() {
    $("create-form").reset();
    $("create-form").hidden = true;
    $("show-create").hidden = false;
    $("create-error").hidden = true;
    $("show-create").focus();
  }

  $("cancel-create").addEventListener("click", closeCreateForm);
  $("create-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("create-submit");
    const error = $("create-error");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    error.hidden = true;
    $("create-progress").textContent = "Criando conta e registrando os acessos…";
    try {
      await api("/api/v1/admin/access/users", {
        method: "POST",
        body: JSON.stringify({
          displayName: $("new-display-name").value.trim(),
          username: $("new-username").value.trim(),
          email: $("new-email").value.trim(),
          password: $("new-password").value,
          permissions: [...document.querySelectorAll("[data-initial-permission]:checked")].map((grant) => {
            const delegation = [...document.querySelectorAll("[data-initial-delegate]")].find((item) => item.dataset.initialDelegate === grant.dataset.initialPermission);
            return { permission: grant.dataset.initialPermission, canDelegate: Boolean(delegation?.checked) };
          })
        })
      });
      closeCreateForm();
      await Promise.all([loadUsers(), loadAudit()]);
      toast("Conta criada com os acessos iniciais selecionados.");
    } catch (failure) {
      error.textContent = failure.message || "Não foi possível criar o usuário.";
      error.hidden = false;
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      $("create-progress").textContent = "";
    }
  });

  $("refresh-audit").addEventListener("click", async () => {
    try { await loadAudit(); toast("Histórico atualizado."); }
    catch (error) { toast(error.message || "Não foi possível carregar o histórico.", true); }
  });

  $("refresh-registrations").addEventListener("click", async () => {
    try { await loadPendingRegistrations(); toast("Cadastros pendentes atualizados."); }
    catch (error) { toast(error.message || "Não foi possível carregar os cadastros pendentes.", true); }
  });

  $("user-search").addEventListener("input", renderUsers);
  $("user-status-filter").addEventListener("change", renderUsers);

  checkSession();
})();
