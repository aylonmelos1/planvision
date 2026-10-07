import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import { compare, hash } from "bcryptjs";
import { PlanvisionError } from "../domain/errors";
import {
  ACCESS_PERMISSIONS,
  AccessControlRepository,
  AccessPermission,
  AccessUser,
  AuthChallengePurpose,
  AuthRateLimit,
  AuthSession,
  Principal,
  canManageUsers,
  normalizeUsername
} from "../domain/access-control";
import { EmailCodePurpose, EmailCodeSender } from "../infrastructure/email-code-sender";
import {
  TOTP_ENROLLMENT_TTL_MS,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  matchingTotpStep,
  recoveryCodeHash,
  totpProvisioningUri
} from "./totp";

export const AUTH_CHALLENGE_TTL_MS = 10 * 60 * 1_000;
export const AUTH_RATE_WINDOW_MS = 15 * 60 * 1_000;
const PASSWORD_HASH_ROUNDS = 12;
const MAX_CODE_ATTEMPTS = 5;
const DUMMY_PASSWORD_HASH = hash("planvision-invalid-account-timing", PASSWORD_HASH_ROUNDS);

export type RegistrationInput = {
  username: string;
  displayName: string;
  email: string;
  password: string;
};

export type ChallengeResponse = { challengeId: string; method: "email" | "totp"; deliveryHint?: string };
export type BeginLoginResponse = ChallengeResponse | { token: string; session: AuthSession };

function normalizeEmail(email: string): string {
  return email.trim().normalize("NFKC").toLocaleLowerCase("en-US");
}

function validEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function maskEmail(email: string): string {
  const [name = "", domain = ""] = email.split("@", 2);
  const visible = name.length <= 2 ? name.slice(0, 1) : `${name.slice(0, 1)}${"•".repeat(Math.min(name.length - 1, 5))}`;
  return `${visible}@${domain}`;
}

function rateHash(secret: string, type: string, value: string): string {
  return createHmac("sha256", secret).update(`${type}:${value}`).digest("hex");
}

function codeHash(secret: string, challengeId: string, code: string): string {
  return createHmac("sha256", secret).update(`challenge:${challengeId}:${code}`).digest("hex");
}

function randomCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function passwordMeetsPolicy(password: string): boolean {
  return password.length >= 12 && password.length <= 200
    && /\p{Lu}/u.test(password)
    && /\p{Ll}/u.test(password)
    && /\p{N}/u.test(password);
}

function assertChallengeCode(code: string): void {
  if (!/^\d{6}$/.test(code)) throw new PlanvisionError("INVALID_VERIFICATION_CODE", "Informe o código de seis dígitos", 400);
}

function authCodePurpose(purpose: Exclude<AuthChallengePurpose, "login">): EmailCodePurpose {
  return purpose;
}

export type EmailAuthenticationRuntime = {
  sender: EmailCodeSender;
  challengeSecret?: string;
  totpEncryptionKey?: string;
};

type EmailAuthenticationRuntimeProvider = () => Promise<EmailAuthenticationRuntime>;

export class EmailAuthenticationService {
  private readonly getRuntime: EmailAuthenticationRuntimeProvider;

  public constructor(
    private readonly repository: AccessControlRepository,
    senderOrProvider: EmailCodeSender | EmailAuthenticationRuntimeProvider,
    challengeSecret?: string
  ) {
    this.getRuntime = typeof senderOrProvider === "function"
      ? senderOrProvider
      : async () => ({ sender: senderOrProvider, challengeSecret });
  }

  public async beginRegistration(input: RegistrationInput, clientKey: string, now = new Date()): Promise<ChallengeResponse> {
    const runtime = await this.requireRuntime(true);
    const username = input.username.trim().normalize("NFKC");
    const normalizedUsername = normalizeUsername(username);
    const displayName = input.displayName.trim();
    const email = input.email.trim();
    const emailNormalized = normalizeEmail(email);
    if (username.length < 2 || username.length > 80 || !displayName || displayName.length > 120 || !validEmail(emailNormalized)) {
      throw new PlanvisionError("INVALID_REGISTRATION", "Confira nome de usuário, nome completo e e-mail", 400);
    }
    if (!passwordMeetsPolicy(input.password)) {
      throw new PlanvisionError("WEAK_PASSWORD", "A senha precisa ter ao menos 12 caracteres, uma letra maiúscula, uma minúscula e um número", 400);
    }
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "register-ip", clientKey, 10, AUTH_RATE_WINDOW_MS),
      this.rateLimit(runtime.challengeSecret!, "register-email", emailNormalized, 3, 60 * 60 * 1_000)
    ], now);
    if (await this.repository.findUserByUsername(normalizedUsername) || !await this.repository.emailAvailable(emailNormalized)) {
      throw new PlanvisionError("REGISTRATION_UNAVAILABLE", "Não foi possível iniciar o cadastro com esses dados", 409);
    }
    const passwordHash = await hash(input.password, PASSWORD_HASH_ROUNDS);
    return this.issueChallenge({
      purpose: "registration", email, emailNormalized, username, displayName, passwordHash
    }, [
      this.rateLimit(runtime.challengeSecret!, "register-email-code", emailNormalized, 3, 60 * 60 * 1_000)
    ], runtime, now);
  }

  public async verifyRegistration(challengeId: string, code: string, now = new Date()): Promise<{ registered: true; pendingApproval: true }> {
    const runtime = await this.requireRuntime();
    assertChallengeCode(code);
    const result = await this.repository.verifyRegistrationChallenge({
      id: challengeId,
      codeHash: codeHash(runtime.challengeSecret!, challengeId, code),
      now: now.toISOString()
    });
    if (result.status === "conflict") throw new PlanvisionError("REGISTRATION_UNAVAILABLE", "Não foi possível concluir o cadastro com esses dados", 409);
    if (result.status !== "verified") throw new PlanvisionError("INVALID_OR_EXPIRED_CODE", "O código é inválido ou expirou", 401);
    return { registered: true, pendingApproval: true };
  }

  public async beginPasswordReset(email: string, clientKey: string, now = new Date()): Promise<{ challengeId: string; requested: true }> {
    const runtime = await this.requireRuntime();
    const emailNormalized = normalizeEmail(email);
    if (!validEmail(emailNormalized)) throw new PlanvisionError("INVALID_EMAIL", "Informe um endereço de e-mail válido", 400);
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "password-reset-ip", clientKey, 10, AUTH_RATE_WINDOW_MS),
      this.rateLimit(runtime.challengeSecret!, "password-reset-email", emailNormalized, 4, 60 * 60 * 1_000)
    ], now);

    const account = await this.repository.findRecoverableUserByEmail(emailNormalized);
    const id = randomUUID();
    const code = randomCode();
    const canSendToAccount = Boolean(account && runtime.sender.isConfigured());
    await this.repository.createAuthChallenge({
      id,
      purpose: "password_reset",
      email: canSendToAccount ? account!.email : "",
      emailNormalized: canSendToAccount ? emailNormalized : "",
      userId: canSendToAccount ? account!.id : undefined,
      codeHash: codeHash(runtime.challengeSecret!, id, code),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + AUTH_CHALLENGE_TTL_MS).toISOString()
    });

    if (canSendToAccount) {
      try {
        await runtime.sender.sendCode({ to: account!.email, code, purpose: "password_reset" });
      } catch {
        // Keep the public response identical for known and unknown addresses.
        await this.repository.cancelAuthChallenge(id, now.toISOString());
      }
    }
    return { challengeId: id, requested: true };
  }

  public async completePasswordReset(challengeId: string, code: string, newPassword: string, clientKey: string, now = new Date()): Promise<{ reset: true }> {
    const runtime = await this.requireRuntime();
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "password-reset-verify-ip", clientKey, 20, AUTH_RATE_WINDOW_MS),
      this.rateLimit(runtime.challengeSecret!, "password-reset-verify-challenge", challengeId, 5, AUTH_CHALLENGE_TTL_MS)
    ], now);
    assertChallengeCode(code);
    if (!passwordMeetsPolicy(newPassword)) {
      throw new PlanvisionError("WEAK_PASSWORD", "A senha precisa ter ao menos 12 caracteres, uma letra maiúscula, uma minúscula e um número", 400);
    }
    const newPasswordHash = await hash(newPassword, PASSWORD_HASH_ROUNDS);
    const result = await this.repository.completePasswordResetChallenge({
      id: challengeId,
      codeHash: codeHash(runtime.challengeSecret!, challengeId, code),
      newPasswordHash,
      now: now.toISOString()
    });
    if (result.status !== "verified") throw new PlanvisionError("INVALID_OR_EXPIRED_CODE", "O código é inválido ou expirou. Solicite uma nova recuperação", 401);
    return { reset: true };
  }

  public async beginLogin(username: string, password: string, clientKey: string, now = new Date()): Promise<BeginLoginResponse> {
    const runtime = await this.requireRuntime();
    const normalizedUsername = normalizeUsername(username);
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "login-ip", clientKey, 10, AUTH_RATE_WINDOW_MS),
      this.rateLimit(runtime.challengeSecret!, "login-identity", normalizedUsername || "empty", 8, AUTH_RATE_WINDOW_MS)
    ], now);
    const user = normalizedUsername ? await this.repository.findUserByUsername(normalizedUsername) : undefined;
    const passwordHash = user?.passwordHash || await DUMMY_PASSWORD_HASH;
    const passwordMatches = await compare(password, passwordHash);
    if (!user || !passwordMatches) throw new PlanvisionError("INVALID_CREDENTIALS", "Usuário ou senha incorretos", 401);
    if (user.registrationStatus === "pending") throw new PlanvisionError("ACCOUNT_PENDING_APPROVAL", "Cadastro recebido e aguardando aprovação de um administrador", 403);
    if (user.registrationStatus === "rejected" || !user.active) throw new PlanvisionError("ACCOUNT_DISABLED", "Esta conta não está habilitada para acesso", 403);
    if (user.totpEnabled) {
      await this.enforceLimits([
        this.rateLimit(runtime.challengeSecret!, "login-totp-ip", clientKey, 10, AUTH_RATE_WINDOW_MS),
        this.rateLimit(runtime.challengeSecret!, "login-totp-identity", normalizedUsername, 8, AUTH_RATE_WINDOW_MS)
      ], now);
      const challengeId = randomUUID();
      await this.repository.createAuthChallenge({
        id: challengeId,
        purpose: "login",
        method: "totp",
        totpVersion: user.totpVersion,
        email: user.email || "totp@local.invalid",
        emailNormalized: user.email ? normalizeEmail(user.email) : "totp@local.invalid",
        userId: user.id,
        codeHash: codeHash(runtime.challengeSecret!, challengeId, randomUUID()),
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + AUTH_CHALLENGE_TTL_MS).toISOString()
      });
      return { challengeId, method: "totp" };
    }
    const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    const expiresAt = new Date(now.getTime() + 8 * 60 * 60 * 1_000).toISOString();
    const session = await this.repository.createPasswordLoginSession({
      userId: user.id,
      expectedPasswordHash: user.passwordHash,
      sessionTokenHash: createHash("sha256").update(token).digest("hex"),
      sessionExpiresAt: expiresAt,
      now: now.toISOString()
    });
    if (!session) {
      throw new PlanvisionError("LOGIN_STATE_CHANGED", "As configurações da conta mudaram. Tente entrar novamente", 409);
    }
    return { token, session };
  }

  public async verifyLogin(challengeId: string, code: string, clientKey: string, now = new Date()): Promise<{ token: string; session: AuthSession }> {
    const runtime = await this.requireRuntime();
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "verify-ip", clientKey, 30, AUTH_RATE_WINDOW_MS)
    ], now);
    const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    const expiresAt = new Date(now.getTime() + 8 * 60 * 60 * 1_000).toISOString();
    const loginChallenge = this.repository.getLoginChallenge
      ? await this.repository.getLoginChallenge(challengeId)
      : undefined;
    const sessionTokenHash = createHash("sha256").update(token).digest("hex");
    let result: Awaited<ReturnType<AccessControlRepository["verifyLoginChallenge"]>>;
    if (loginChallenge?.method === "totp") {
      await this.enforceLimits([
        this.rateLimit(runtime.challengeSecret!, "verify-totp-user", loginChallenge.userId, 10, AUTH_RATE_WINDOW_MS),
        this.rateLimit(runtime.challengeSecret!, "verify-totp-challenge", challengeId, 5, AUTH_CHALLENGE_TTL_MS)
      ], now);
      const submitted = code.trim();
      let matchedStep: number | undefined;
      let recoveryHash: string | undefined;
      if (/^\d{6}$/.test(submitted)) {
        const encrypted = await this.repository.getTotpLoginSecret(loginChallenge.userId);
        if (encrypted) {
          const secret = decryptTotpSecret(encrypted, runtime.totpEncryptionKey, loginChallenge.userId);
          matchedStep = matchingTotpStep(secret, submitted, now);
        }
      } else {
        recoveryHash = recoveryCodeHash(submitted);
      }
      result = await this.repository.verifyTotpLoginChallenge({
        id: challengeId,
        now: now.toISOString(),
        matchedStep,
        recoveryCodeHash: recoveryHash,
        sessionTokenHash,
        sessionExpiresAt: expiresAt
      });
    } else {
      throw new PlanvisionError("INVALID_OR_EXPIRED_CODE", "Esta confirmação não está mais disponível. Entre novamente com sua senha", 401);
    }
    if (result.status !== "verified") throw new PlanvisionError("INVALID_OR_EXPIRED_CODE", "O código é inválido ou expirou", 401);
    return { token, session: result.value };
  }

  public async totpStatus(actor: Principal): Promise<{ enabled: boolean }> {
    return { enabled: await this.repository.isTotpEnabled(actor.id) };
  }

  public async beginTotpEnrollment(actor: Principal, now = new Date()): Promise<{ secret: string; provisioningUri: string; expiresAt: string }> {
    const runtime = await this.requireRuntime();
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "totp-enrollment-start-user", actor.id, 5, AUTH_RATE_WINDOW_MS)
    ], now);
    if (await this.repository.isTotpEnabled(actor.id)) {
      throw new PlanvisionError("TOTP_ALREADY_ENABLED", "A autenticação em duas etapas já está ativa nesta conta", 409);
    }
    const secret = generateTotpSecret();
    const expiresAt = new Date(now.getTime() + TOTP_ENROLLMENT_TTL_MS).toISOString();
    const saved = await this.repository.setPendingTotpSecret({
      userId: actor.id,
      secret: encryptTotpSecret(secret, runtime.totpEncryptionKey, actor.id),
      expiresAt,
      updatedAt: now.toISOString()
    });
    if (!saved) throw new PlanvisionError("TOTP_ENROLLMENT_UNAVAILABLE", "Não foi possível iniciar a ativação de duas etapas para esta conta", 409);
    const issuer = "PlanVision";
    return {
      secret,
      provisioningUri: totpProvisioningUri({ secret, issuer, account: actor.email || actor.username }),
      expiresAt
    };
  }

  public async confirmTotpEnrollment(actor: Principal, code: string, clientKey: string, now = new Date()): Promise<{ enabled: true; recoveryCodes: string[] }> {
    const runtime = await this.requireRuntime();
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "totp-enrollment-ip", clientKey, 12, AUTH_RATE_WINDOW_MS),
      this.rateLimit(runtime.challengeSecret!, "totp-enrollment-user", actor.id, 8, AUTH_RATE_WINDOW_MS)
    ], now);
    assertChallengeCode(code);
    const encrypted = await this.repository.getPendingTotpSecret(actor.id, now.toISOString());
    if (!encrypted) throw new PlanvisionError("TOTP_ENROLLMENT_EXPIRED", "A ativação expirou. Gere uma nova chave e tente novamente", 409);
    const secret = decryptTotpSecret(encrypted, runtime.totpEncryptionKey, actor.id);
    const matchedStep = matchingTotpStep(secret, code, now);
    if (matchedStep === undefined) throw new PlanvisionError("INVALID_TOTP_CODE", "O código do aplicativo autenticador está incorreto ou expirou", 401);
    const recoveryCodes = generateRecoveryCodes();
    const confirmed = await this.repository.confirmTotpEnrollment({
      userId: actor.id,
      matchedStep,
      recoveryCodeHashes: recoveryCodes.map((recoveryCode) => recoveryCodeHash(recoveryCode)!),
      now: now.toISOString()
    });
    if (!confirmed) throw new PlanvisionError("TOTP_ENROLLMENT_EXPIRED", "A ativação expirou ou já foi concluída. Gere uma nova chave se necessário", 409);
    return { enabled: true, recoveryCodes };
  }

  public async disableTotp(actor: Principal, code: string, clientKey: string, now = new Date()): Promise<{ enabled: false }> {
    const runtime = await this.requireRuntime();
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "totp-disable-ip", clientKey, 8, AUTH_RATE_WINDOW_MS),
      this.rateLimit(runtime.challengeSecret!, "totp-disable-user", actor.id, 5, AUTH_RATE_WINDOW_MS)
    ], now);
    let matchedStep: number | undefined;
    let recoveryHash: string | undefined;
    if (/^\d{6}$/.test(code.trim())) {
      const encrypted = await this.repository.getTotpLoginSecret(actor.id);
      if (encrypted) {
        const secret = decryptTotpSecret(encrypted, runtime.totpEncryptionKey, actor.id);
        matchedStep = matchingTotpStep(secret, code.trim(), now);
      }
    } else {
      recoveryHash = recoveryCodeHash(code);
    }
    const disabled = await this.repository.disableTotp({
      userId: actor.id,
      matchedStep,
      recoveryCodeHash: recoveryHash,
      now: now.toISOString()
    });
    if (!disabled) throw new PlanvisionError("INVALID_TOTP_CODE", "Código TOTP ou código de recuperação inválido", 401);
    return { enabled: false };
  }

  public async requestUserEmailUpdate(actor: Principal, userId: string, email: string, clientKey: string, now = new Date()): Promise<ChallengeResponse> {
    const runtime = await this.requireRuntime(true);
    this.assertUserManagement(actor);
    const target = await this.findManagedUser(actor, userId);
    const normalizedEmail = normalizeEmail(email);
    if (!validEmail(normalizedEmail)) throw new PlanvisionError("INVALID_EMAIL", "Informe um endereço de e-mail válido", 400);
    if (!await this.repository.emailAvailable(normalizedEmail, target.id)) throw new PlanvisionError("EMAIL_IN_USE", "Esse endereço já está associado a outra conta", 409);
    await this.enforceLimits([
      this.rateLimit(runtime.challengeSecret!, "email-update-ip", clientKey, 8, AUTH_RATE_WINDOW_MS),
      this.rateLimit(runtime.challengeSecret!, "email-update-user", userId, 4, 60 * 60 * 1_000),
      this.rateLimit(runtime.challengeSecret!, "email-update-target", normalizedEmail, 4, 60 * 60 * 1_000)
    ], now);
    return this.issueChallenge({ purpose: "email_update", userId, email: email.trim(), emailNormalized: normalizedEmail }, [], runtime, now);
  }

  public async verifyUserEmailUpdate(actor: Principal, userId: string, challengeId: string, code: string, now = new Date()): Promise<AccessUser> {
    const runtime = await this.requireRuntime();
    this.assertUserManagement(actor);
    await this.findManagedUser(actor, userId);
    assertChallengeCode(code);
    const result = await this.repository.verifyEmailUpdateChallenge({
      id: challengeId,
      userId,
      codeHash: codeHash(runtime.challengeSecret!, challengeId, code),
      now: now.toISOString()
    });
    if (result.status === "conflict") throw new PlanvisionError("EMAIL_IN_USE", "Esse endereço já está associado a outra conta", 409);
    if (result.status !== "verified") throw new PlanvisionError("INVALID_OR_EXPIRED_CODE", "O código é inválido ou expirou", 401);
    return result.value;
  }

  public async listPendingRegistrations(actor: Principal): Promise<Principal[]> {
    if (!actor.superadmin) throw new PlanvisionError("ACCESS_DENIED", "Somente um superadministrador pode aprovar novos cadastros", 403);
    return this.repository.listPendingRegistrations();
  }

  public async approveRegistration(
    actor: Principal,
    userId: string,
    input: { managerUserId?: string; permissions?: Array<{ permission: string; canDelegate?: boolean }> }
  ): Promise<AccessUser> {
    if (!actor.superadmin) throw new PlanvisionError("ACCESS_DENIED", "Somente um superadministrador pode aprovar novos cadastros", 403);
    const permissions = input.permissions || [];
    if (new Set(permissions.map((grant) => grant.permission)).size !== permissions.length) {
      throw new PlanvisionError("DUPLICATE_PERMISSION", "Cada permissão pode ser escolhida apenas uma vez", 400);
    }
    const grants = permissions.map((grant) => {
      const definition = ACCESS_PERMISSIONS.find((candidate) => candidate.key === grant.permission);
      if (!definition) throw new PlanvisionError("UNKNOWN_PERMISSION", "Permissão desconhecida", 400);
      return { permission: grant.permission as AccessPermission, canDelegate: Boolean(grant.canDelegate && definition.delegable) };
    });
    const managerUserId = input.managerUserId;
    if (managerUserId) {
      const manager = (await this.repository.listUsers()).find((user) => user.id === managerUserId);
      if (!manager?.active || manager.registrationStatus !== "approved") throw new PlanvisionError("INVALID_MANAGER", "Escolha um gestor ativo e aprovado", 400);
    }
    return this.repository.approveRegistration({ userId, actorUserId: actor.id, managerUserId, grants });
  }

  public async rejectRegistration(actor: Principal, userId: string): Promise<AccessUser> {
    if (!actor.superadmin) throw new PlanvisionError("ACCESS_DENIED", "Somente um superadministrador pode recusar novos cadastros", 403);
    return this.repository.rejectRegistration(userId, actor.id);
  }

  private async issueChallenge(
    input: Omit<Parameters<AccessControlRepository["createAuthChallenge"]>[0], "id" | "purpose" | "codeHash" | "createdAt" | "expiresAt">
      & { purpose: Exclude<AuthChallengePurpose, "login"> },
    sendRateLimits: AuthRateLimit[],
    runtime: EmailAuthenticationRuntime,
    now: Date
  ): Promise<ChallengeResponse> {
    await this.enforceLimits(sendRateLimits, now);
    const id = randomUUID();
    const code = randomCode();
    await this.repository.createAuthChallenge({
      ...input,
      id,
      codeHash: codeHash(runtime.challengeSecret!, id, code),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + AUTH_CHALLENGE_TTL_MS).toISOString()
    });
    try {
      await runtime.sender.sendCode({ to: input.email, code, purpose: authCodePurpose(input.purpose) });
    } catch {
      await this.repository.cancelAuthChallenge(id, now.toISOString());
      throw new PlanvisionError("EMAIL_DELIVERY_UNAVAILABLE", "Não foi possível enviar o código agora. Tente novamente mais tarde", 503);
    }
    return { challengeId: id, method: "email", deliveryHint: maskEmail(input.email) };
  }

  private async enforceLimits(limits: AuthRateLimit[], now: Date): Promise<void> {
    const accepted = await this.repository.checkAuthRateLimits(limits, now.toISOString());
    if (!accepted) throw new PlanvisionError("AUTH_RATE_LIMITED", "Muitas tentativas. Aguarde alguns minutos e tente novamente", 429);
  }

  private rateLimit(secret: string, action: string, value: string, maxRequests: number, windowMs: number): AuthRateLimit {
    return { action, bucketHash: rateHash(secret, action, value || "empty"), maxRequests, windowMs };
  }

  private async requireRuntime(requireSender = false): Promise<EmailAuthenticationRuntime> {
    const runtime = await this.getRuntime();
    this.requireChallengeSecret(runtime.challengeSecret);
    if (requireSender && !runtime.sender.isConfigured()) throw new PlanvisionError("EMAIL_DELIVERY_UNAVAILABLE", "O envio de e-mail não está configurado", 503);
    return runtime;
  }

  private requireChallengeSecret(secret?: string): string {
    if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
      throw new PlanvisionError("AUTH_CHALLENGE_NOT_CONFIGURED", "O segredo de autenticação não está configurado neste processo", 503);
    }
    return secret;
  }

  private assertUserManagement(actor: Principal): void {
    if (!canManageUsers(actor)) {
      throw new PlanvisionError("ACCESS_DENIED", "Você não tem autorização para gerenciar acessos", 403);
    }
  }

  private async findManagedUser(actor: Principal, userId: string): Promise<AccessUser> {
    const target = (await this.repository.listUsers()).find((user) => user.id === userId);
    if (!target) throw new PlanvisionError("USER_NOT_FOUND", "Conta não encontrada", 404);
    if (!actor.superadmin && actor.id !== userId && !await this.repository.userManages(actor.id, userId)) {
      throw new PlanvisionError("ACCESS_DENIED", "Você só pode administrar pessoas subordinadas a você", 403);
    }
    return target;
  }
}
