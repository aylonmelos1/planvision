import { createHash } from "node:crypto";
import { compare, hash } from "bcryptjs";
import { describe, expect, it, vi } from "vitest";
import { AccessControlService } from "../src/application/access-control";
import { AccessControlRepository, Principal, canManageUsers, canReadAnalysis, canReviewAnalysis, hasDelegablePermission, hasPermission, normalizeUsername } from "../src/domain/access-control";

const reviewer: Principal = {
  id: "reviewer-id",
  username: "revisor",
  displayName: "Revisor",
  active: true,
  superadmin: false,
  createdAt: "2026-10-03T00:00:00.000Z",
  permissions: [
    { permission: "analyses.read_own", canDelegate: false, grantedAt: "2026-10-03T00:00:00.000Z" },
    { permission: "analyses.review_own", canDelegate: false, grantedAt: "2026-10-03T00:00:00.000Z" }
  ]
};

describe("access control", () => {
  it("aplica capacidades implícitas somente dentro do escopo do usuário", () => {
    expect(hasPermission({ ...reviewer, permissions: [{ permission: "library.write", canDelegate: false, grantedAt: "2026-10-03T00:00:00.000Z" }] }, "library.read")).toBe(true);
    expect(canReadAnalysis(reviewer, reviewer.id)).toBe(true);
    expect(canReviewAnalysis(reviewer, reviewer.id)).toBe(true);
    expect(canReadAnalysis(reviewer, "someone-else", false)).toBe(false);
    expect(canReviewAnalysis(reviewer, "someone-else", false)).toBe(false);
  });

  it("exige a capacidade administrativa delegável e nunca delega uma permissão marcada como não delegável", () => {
    const delegatedManager: Principal = {
      ...reviewer,
      permissions: [
        { permission: "admin.users", canDelegate: true, grantedAt: "2026-10-03T00:00:00.000Z" },
        { permission: "access.delegate", canDelegate: false, grantedAt: "2026-10-03T00:00:00.000Z" }
      ]
    };
    expect(canManageUsers(delegatedManager)).toBe(true);
    expect(canManageUsers({ ...delegatedManager, permissions: delegatedManager.permissions.slice(0, 1) })).toBe(false);
    expect(canManageUsers({
      ...delegatedManager,
      permissions: delegatedManager.permissions.map((grant) => grant.permission === "admin.users" ? { ...grant, canDelegate: false } : grant)
    })).toBe(false);
    expect(hasDelegablePermission({ ...reviewer, permissions: [
      { permission: "analyses.read_all", canDelegate: true, grantedAt: "2026-10-03T00:00:00.000Z" }
    ] }, "analyses.read_all")).toBe(false);
  });

  it("normaliza o nome de usuário antes de consultar a conta", () => {
    expect(normalizeUsername("  José  ")).toBe("josé");
  });

  it("grava somente o hash do token opaco e resolve a sessão por hash", async () => {
    const passwordHash = await hash("uma-senha-de-teste-com-12", 4);
    let storedDigest = "";
    const savedPrincipal = { ...reviewer, passwordHash, permissions: reviewer.permissions };
    const repository = {
      findUserByUsername: vi.fn(async (username: string) => username === "revisor" ? savedPrincipal : undefined),
      saveSession: vi.fn(async (_userId: string, tokenHash: string) => { storedDigest = tokenHash; }),
      resolveSession: vi.fn(async (tokenHash: string) => tokenHash === storedDigest
        ? { principal: reviewer, expiresAt: "2026-10-03T08:00:00.000Z" }
        : undefined)
    } as unknown as AccessControlRepository;
    const service = new AccessControlService(repository);
    const login = await service.login(" REVISOR ", "uma-senha-de-teste-com-12", new Date("2026-10-03T00:00:00.000Z"));

    expect(repository.findUserByUsername).toHaveBeenCalledWith("revisor");
    expect(login.token).not.toBe(storedDigest);
    expect(storedDigest).toBe(createHash("sha256").update(login.token).digest("hex"));
    expect(storedDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(await service.resolveSession(login.token, new Date("2026-10-03T00:00:01.000Z"))).toMatchObject({ principal: { id: reviewer.id } });
  });

  it("valida as permissões delegáveis antes de criar a conta e envia grants para a gravação atômica", async () => {
    const actor: Principal = {
      ...reviewer,
      permissions: [
        { permission: "admin.users", canDelegate: true, grantedAt: "2026-10-03T00:00:00.000Z" },
        { permission: "access.delegate", canDelegate: true, grantedAt: "2026-10-03T00:00:00.000Z" },
        { permission: "library.read", canDelegate: true, grantedAt: "2026-10-03T00:00:00.000Z" }
      ]
    };
    const repository = {
      emailAvailable: vi.fn(async () => true),
      createUser: vi.fn(async (input: { permissionGrants?: Array<{ permission: string; canDelegate: boolean }> }) => ({
        id: "new-user", username: "operador", displayName: "Operador", managerUserId: actor.id,
        active: true, superadmin: false, createdAt: "2026-10-03T00:00:00.000Z", permissionGrants: input.permissionGrants
      })),
      setPermissionGrant: vi.fn(async () => undefined)
    } as unknown as AccessControlRepository;
    const service = new AccessControlService(repository);
    const created = await service.createUser(actor, {
      username: " Operador ", displayName: " Operador ", email: "operador@example.com", password: "senha-forte-com-mais-de-12",
      permissions: [{ permission: "library.read", canDelegate: true }]
    });

    expect(created.id).toBe("new-user");
    expect(repository.createUser).toHaveBeenCalledWith(expect.objectContaining({
      username: "operador",
      managerUserId: actor.id,
      permissionGrants: [{ permission: "library.read", canDelegate: true }],
      passwordHash: expect.stringMatching(/^\$2[aby]\$/)
    }));
    expect(repository.setPermissionGrant).not.toHaveBeenCalled();
    await expect(service.createUser(actor, {
      username: "limitado", displayName: "Limitado", email: "limitado@example.com", password: "senha-forte-com-mais-de-12",
      permissions: [{ permission: "analyses.read_all", canDelegate: false }]
    })).rejects.toMatchObject({ code: "PERMISSION_NOT_DELEGABLE" });
    expect(repository.createUser).toHaveBeenCalledTimes(1);
  });

  it("salva o novo nome e troca a senha somente após conferir a atual", async () => {
    const currentHash = await hash("senha-atual-forte-2026", 4);
    const updatedUser = { ...reviewer, displayName: "Nome Atualizado" };
    const repository = {
      updateOwnProfile: vi.fn(async (_userId: string, displayName: string) => ({ ...updatedUser, displayName })),
      findUserCredentials: vi.fn(async () => ({ ...reviewer, passwordHash: currentHash })),
      changeOwnPassword: vi.fn(async () => undefined)
    } as unknown as AccessControlRepository;
    const service = new AccessControlService(repository);

    expect(await service.updateOwnProfile(reviewer, "  Novo Nome  ")).toMatchObject({ displayName: "Novo Nome" });
    await expect(service.changeOwnPassword(reviewer, "senha-incorreta", "senha-nova-forte-2026", "session-token"))
      .rejects.toMatchObject({ code: "INVALID_CURRENT_PASSWORD" });
    expect(repository.changeOwnPassword).not.toHaveBeenCalled();

    await service.changeOwnPassword(reviewer, "senha-atual-forte-2026", "senha-nova-forte-2026", "session-token", new Date("2026-10-05T12:00:00.000Z"));
    const change = vi.mocked(repository.changeOwnPassword).mock.calls[0][0];
    expect(change.userId).toBe(reviewer.id);
    expect(change.currentSessionTokenHash).toBe(createHash("sha256").update("session-token").digest("hex"));
    expect(change.newPasswordHash).not.toBe("senha-nova-forte-2026");
    expect(await compare("senha-nova-forte-2026", change.newPasswordHash)).toBe(true);
  });

  it("prepara recuperação local somente para a conta existente identificada e aplica a política de senha", async () => {
    const repository = {
      recoverSuperadminPassword: vi.fn(async () => undefined)
    } as unknown as AccessControlRepository;
    const service = new AccessControlService(repository);

    await expect(service.recoverSuperadminPassword("  ADMIN  ", "senha-curta"))
      .rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    expect(repository.recoverSuperadminPassword).not.toHaveBeenCalled();

    await service.recoverSuperadminPassword("  ADMIN  ", "nova-senha-segura-2026", new Date("2026-10-05T12:00:00.000Z"));
    const recovery = vi.mocked(repository.recoverSuperadminPassword).mock.calls[0][0];
    expect(recovery.usernameNormalized).toBe("admin");
    expect(recovery.recoveredAt).toBe("2026-10-05T12:00:00.000Z");
    expect(await compare("nova-senha-segura-2026", recovery.newPasswordHash)).toBe(true);
  });
});
