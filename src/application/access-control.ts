import { createHash, randomBytes } from "node:crypto";
import { compare, hash } from "bcryptjs";
import { PlanvisionError } from "../domain/errors";
import {
  ACCESS_PERMISSIONS,
  AccessControlRepository,
  AccessPermission,
  AccessUser,
  AuthSession,
  Principal,
  canManageUsers,
  hasDelegablePermission,
  hasPermission,
  normalizeUsername
} from "../domain/access-control";

export const ACCESS_SESSION_TTL_MS = 8 * 60 * 60 * 1_000;
const BCRYPT_ROUNDS = 12;

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class AccessControlService {
  public constructor(private readonly repository: AccessControlRepository) {}

  public async bootstrapSuperadmin(username: string, password: string, email?: string): Promise<void> {
    if (!username.trim() || !password) return;
    const passwordHash = await hash(password, BCRYPT_ROUNDS);
    await this.repository.bootstrapSuperadmin({
      username: username.trim(),
      displayName: username.trim(),
      email: email?.trim(),
      passwordHash,
      superadmin: true
    });
  }

  public async login(username: string, password: string, now = new Date()): Promise<{ token: string; session: AuthSession }> {
    const normalized = normalizeUsername(username);
    if (!normalized || !password) throw new PlanvisionError("INVALID_CREDENTIALS", "Usuário ou senha incorretos", 401);
    const user = await this.repository.findUserByUsername(normalized);
    const passwordMatches = user ? await compare(password, user.passwordHash) : false;
    if (!user?.active || !passwordMatches) throw new PlanvisionError("INVALID_CREDENTIALS", "Usuário ou senha incorretos", 401);
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + ACCESS_SESSION_TTL_MS).toISOString();
    await this.repository.saveSession(user.id, tokenDigest(token), expiresAt);
    return {
      token,
      session: { principal: this.publicPrincipal(user), expiresAt }
    };
  }

  public async resolveSession(token: string | undefined, now = new Date()): Promise<AuthSession | undefined> {
    if (!token) return undefined;
    return this.repository.resolveSession(tokenDigest(token), now.toISOString());
  }

  public async logout(token: string | undefined, now = new Date()): Promise<void> {
    if (!token) return;
    const session = await this.resolveSession(token, now);
    await this.repository.revokeSession(tokenDigest(token), now.toISOString(), session?.principal.id);
  }

  public async revokeAllSessions(userId: string, now = new Date()): Promise<void> {
    await this.repository.revokeUserSessions(userId, now.toISOString());
  }

  public async updateOwnProfile(actor: Principal, displayName: string): Promise<Principal> {
    const normalized = displayName.trim();
    if (!normalized || normalized.length > 120) {
      throw new PlanvisionError("INVALID_PROFILE", "O nome precisa ter entre 1 e 120 caracteres", 400);
    }
    const updated = await this.repository.updateOwnProfile(actor.id, normalized);
    return { ...actor, displayName: updated.displayName };
  }

  public async changeOwnPassword(
    actor: Principal,
    currentPassword: string,
    newPassword: string,
    currentSessionToken: string | undefined,
    now = new Date()
  ): Promise<void> {
    if (!currentPassword || currentPassword.length > 200) {
      throw new PlanvisionError("INVALID_CURRENT_PASSWORD", "Informe sua senha atual", 400);
    }
    if (newPassword.length < 12 || newPassword.length > 200) {
      throw new PlanvisionError("WEAK_PASSWORD", "A nova senha precisa ter entre 12 e 200 caracteres", 400);
    }
    const user = await this.repository.findUserCredentials(actor.id);
    if (!user?.active) throw new PlanvisionError("USER_NOT_FOUND", "Conta não encontrada ou desativada", 404);
    if (!await compare(currentPassword, user.passwordHash)) {
      throw new PlanvisionError("INVALID_CURRENT_PASSWORD", "A senha atual não confere", 401);
    }
    if (await compare(newPassword, user.passwordHash)) {
      throw new PlanvisionError("PASSWORD_UNCHANGED", "Escolha uma senha diferente da atual", 400);
    }
    await this.repository.changeOwnPassword({
      userId: actor.id,
      expectedPasswordHash: user.passwordHash,
      newPasswordHash: await hash(newPassword, BCRYPT_ROUNDS),
      currentSessionTokenHash: currentSessionToken ? tokenDigest(currentSessionToken) : undefined,
      changedAt: now.toISOString()
    });
  }

  /** Break-glass recovery is used only by the local operator CLI. It never creates or promotes an account. */
  public async recoverSuperadminPassword(username: string, newPassword: string, now = new Date()): Promise<void> {
    if (newPassword.length < 12 || newPassword.length > 200) {
      throw new PlanvisionError("WEAK_PASSWORD", "A nova senha precisa ter entre 12 e 200 caracteres", 400);
    }
    const usernameNormalized = normalizeUsername(username);
    if (!usernameNormalized) throw new PlanvisionError("SUPERADMIN_NOT_FOUND", "Conta superadministradora não encontrada", 404);
    await this.repository.recoverSuperadminPassword({
      usernameNormalized,
      newPasswordHash: await hash(newPassword, BCRYPT_ROUNDS),
      recoveredAt: now.toISOString()
    });
  }

  public userManages(managerId: string, subordinateId: string): Promise<boolean> {
    return this.repository.userManages(managerId, subordinateId);
  }

  public managedUserIds(managerId: string): Promise<string[]> {
    return this.repository.managedUserIds(managerId);
  }

  public async getUserDisplayNames(userIds: string[]): Promise<Record<string, string>> {
    if (!userIds.length || !this.repository.getUserDisplayNames) return {};
    return this.repository.getUserDisplayNames([...new Set(userIds)]);
  }

  public async createUser(
    actor: Principal,
    input: { username: string; displayName: string; email: string; password: string; managerUserId?: string; permissions?: Array<{ permission: AccessPermission; canDelegate?: boolean }> }
  ): Promise<AccessUser> {
    this.requireUserManagement(actor);
    const managerUserId = actor.superadmin ? input.managerUserId : actor.id;
    if (managerUserId && !actor.superadmin && managerUserId !== actor.id && !await this.repository.userManages(actor.id, managerUserId)) {
      throw new PlanvisionError("ACCESS_DENIED", "Você só pode criar usuários dentro da sua equipe", 403);
    }
    const password = input.password;
    if (password.length < 12) throw new PlanvisionError("WEAK_PASSWORD", "A senha precisa ter pelo menos 12 caracteres", 400);
    const email = input.email.trim();
    const emailNormalized = email.normalize("NFKC").toLocaleLowerCase("en-US");
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNormalized)) {
      throw new PlanvisionError("INVALID_EMAIL", "Informe um endereço de e-mail válido", 400);
    }
    if (!await this.repository.emailAvailable(emailNormalized)) {
      throw new PlanvisionError("EMAIL_IN_USE", "Esse endereço já está associado a outra conta", 409);
    }
    if (new Set((input.permissions || []).map((grant) => grant.permission)).size !== (input.permissions || []).length) {
      throw new PlanvisionError("DUPLICATE_PERMISSION", "Cada permissão pode ser escolhida apenas uma vez", 400);
    }
    const permissionGrants = (input.permissions || []).map((grant) => {
      const definition = ACCESS_PERMISSIONS.find((candidate) => candidate.key === grant.permission);
      if (!definition) throw new PlanvisionError("UNKNOWN_PERMISSION", "Permissão desconhecida", 400);
      if (!actor.superadmin && (!definition.delegable || !hasDelegablePermission(actor, grant.permission))) {
        throw new PlanvisionError("PERMISSION_NOT_DELEGABLE", "Você não pode conceder uma permissão que não recebeu para delegar", 403);
      }
      return {
        permission: grant.permission,
        canDelegate: Boolean(grant.canDelegate && definition.delegable && (actor.superadmin || hasDelegablePermission(actor, grant.permission)))
      };
    });
    const created = await this.repository.createUser({
      username: normalizeUsername(input.username),
      displayName: input.displayName.trim(),
      email,
      passwordHash: await hash(password, BCRYPT_ROUNDS),
      managerUserId,
      createdByUserId: actor.id,
      permissionGrants
    });
    return created;
  }

  public async listUsers(actor: Principal): Promise<Principal[]> {
    this.requireUserManagement(actor);
    const users = await this.repository.listUsers();
    if (actor.superadmin) return users;
    const visible: Principal[] = [];
    for (const user of users) {
      if (user.id === actor.id || await this.repository.userManages(actor.id, user.id)) visible.push(user);
    }
    return visible;
  }

  public async listAudit(actor: Principal) {
    this.requireUserManagement(actor);
    if (actor.superadmin) return this.repository.listAccessAudit(undefined, 500);
    const users = await this.listUsers(actor);
    return this.repository.listAccessAudit(users.map((user) => user.id), 500);
  }

  public async setPermission(actor: Principal, userId: string, permission: AccessPermission, canDelegate: boolean): Promise<void> {
    this.requireUserManagement(actor);
    if (!actor.superadmin && !await this.repository.userManages(actor.id, userId)) {
      throw new PlanvisionError("ACCESS_DENIED", "Você só pode alterar acessos de pessoas subordinadas a você", 403);
    }
    const definition = ACCESS_PERMISSIONS.find((candidate) => candidate.key === permission);
    if (!definition) throw new PlanvisionError("UNKNOWN_PERMISSION", "Permissão desconhecida", 400);
    if (!actor.superadmin && !hasDelegablePermission(actor, permission)) {
      throw new PlanvisionError("PERMISSION_NOT_DELEGABLE", "Você não pode conceder uma permissão que não recebeu para delegar", 403);
    }
    const mayDelegate = Boolean(canDelegate && definition.delegable && (actor.superadmin || hasDelegablePermission(actor, permission)));
    await this.repository.setPermissionGrant({ userId, permission, canDelegate: mayDelegate, grantedByUserId: actor.id });
  }

  public async revokePermission(actor: Principal, userId: string, permission: AccessPermission): Promise<void> {
    this.requireUserManagement(actor);
    const definition = ACCESS_PERMISSIONS.find((candidate) => candidate.key === permission);
    if (!definition) throw new PlanvisionError("UNKNOWN_PERMISSION", "Permissão desconhecida", 400);
    if (!actor.superadmin && !await this.repository.userManages(actor.id, userId)) {
      throw new PlanvisionError("ACCESS_DENIED", "Você só pode alterar acessos de pessoas subordinadas a você", 403);
    }
    if (!actor.superadmin && (!definition.delegable || !hasDelegablePermission(actor, permission))) {
      throw new PlanvisionError("PERMISSION_NOT_DELEGABLE", "Você não pode revogar uma permissão que não recebeu para delegar", 403);
    }
    await this.repository.removePermissionGrant(userId, permission, actor.id);
  }

  public async setUserActive(actor: Principal, userId: string, active: boolean): Promise<AccessUser> {
    this.requireUserManagement(actor);
    if (!actor.superadmin && !await this.repository.userManages(actor.id, userId)) {
      throw new PlanvisionError("ACCESS_DENIED", "Você só pode administrar pessoas subordinadas a você", 403);
    }
    return this.repository.setUserActive(userId, active, actor.id);
  }

  private requireUserManagement(actor: Principal): void {
    if (!canManageUsers(actor)) {
      throw new PlanvisionError("ACCESS_DENIED", "Você não tem autorização para gerenciar acessos", 403);
    }
  }

  private publicPrincipal(user: AccessUser & { permissions: Principal["permissions"] }): Principal {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      email: user.email,
      emailVerified: user.emailVerified,
      registrationStatus: user.registrationStatus,
      managerUserId: user.managerUserId,
      active: user.active,
      superadmin: user.superadmin,
      createdAt: user.createdAt,
      permissions: user.permissions
    };
  }
}
