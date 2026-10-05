import { createHash, createHmac } from "node:crypto";
import { compare, hash } from "bcryptjs";
import { describe, expect, it, vi } from "vitest";
import { EmailAuthenticationService } from "../src/application/email-authentication";
import { AccessControlRepository, AuthSession, Principal } from "../src/domain/access-control";
import { EmailCodeSender } from "../src/infrastructure/email-code-sender";

const pepper = "auth-challenge-test-secret-which-is-longer-than-32-bytes";
const principal: Principal = {
  id: "user-1",
  username: "operador",
  displayName: "Operador",
  email: "operador@example.com",
  emailVerified: false,
  registrationStatus: "approved",
  active: true,
  superadmin: false,
  createdAt: "2026-10-05T12:00:00.000Z",
  permissions: []
};

function setup(overrides: Partial<AccessControlRepository> = {}, senderOverrides: Partial<EmailCodeSender> = {}) {
  const sent: Array<{ to: string; code: string; purpose: string }> = [];
  const repository = {
    findUserByUsername: vi.fn(async () => undefined),
    emailAvailable: vi.fn(async () => true),
    checkAuthRateLimits: vi.fn(async () => true),
    createAuthChallenge: vi.fn(async () => undefined),
    cancelAuthChallenge: vi.fn(async () => undefined),
    verifyRegistrationChallenge: vi.fn(async () => ({ status: "invalid" as const })),
    verifyLoginChallenge: vi.fn(async () => ({ status: "invalid" as const })),
    verifyEmailUpdateChallenge: vi.fn(async () => ({ status: "invalid" as const })),
    listUsers: vi.fn(async () => []),
    listPendingRegistrations: vi.fn(async () => []),
    approveRegistration: vi.fn(async () => ({ ...principal, active: true })),
    rejectRegistration: vi.fn(async () => ({ ...principal, active: false, registrationStatus: "rejected" as const })),
    userManages: vi.fn(async () => false),
    ...overrides
  } as unknown as AccessControlRepository;
  const sender: EmailCodeSender = {
    isConfigured: () => true,
    sendCode: async (input) => { sent.push(input); },
    ...senderOverrides
  };
  return { service: new EmailAuthenticationService(repository, sender, pepper), repository, sent };
}

describe("email authentication challenges", () => {
  it("stores a peppered HMAC, sends the code, and only completes registration as pending", async () => {
    let registration: { id: string; codeHash: string; passwordHash?: string; emailNormalized: string } | undefined;
    const user = { ...principal, registrationStatus: "pending" as const, active: false, emailVerified: true };
    const { service, repository, sent } = setup({
      createAuthChallenge: vi.fn(async (input) => { registration = input; }),
      verifyRegistrationChallenge: vi.fn(async (input) => {
        expect(input.codeHash).toBe(createHmac("sha256", pepper).update(`challenge:${input.id}:${sent[0].code}`).digest("hex"));
        return { status: "verified" as const, value: user };
      })
    });

    const challenge = await service.beginRegistration({
      username: " Operador ", displayName: " Operador da Planta ", email: "Operador@Example.com",
      password: "senha-segura-para-cadastro-2026"
    }, "127.0.0.1", new Date("2026-10-05T12:00:00.000Z"));

    expect(challenge).toMatchObject({ challengeId: expect.any(String), deliveryHint: "O•••••@Example.com" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "Operador@Example.com", purpose: "registration" });
    expect(sent[0].code).toMatch(/^\d{6}$/);
    expect(registration?.codeHash).toBe(createHmac("sha256", pepper).update(`challenge:${registration?.id}:${sent[0].code}`).digest("hex"));
    expect(registration?.codeHash).not.toBe(sent[0].code);
    expect(await compare("senha-segura-para-cadastro-2026", registration?.passwordHash || "")).toBe(true);
    expect(registration?.emailNormalized).toBe("operador@example.com");
    await expect(service.verifyRegistration(challenge.challengeId, sent[0].code)).resolves.toEqual({ registered: true, pendingApproval: true });
    expect(repository.verifyRegistrationChallenge).toHaveBeenCalledOnce();
  });

  it("does not create or send a login challenge for unapproved accounts", async () => {
    const passwordHash = await hash("senha-segura-para-cadastro-2026", 4);
    const { service, repository, sent } = setup({
      findUserByUsername: vi.fn(async () => ({ ...principal, passwordHash, active: false, registrationStatus: "pending" as const }))
    });
    await expect(service.beginLogin("operador", "senha-segura-para-cadastro-2026", "127.0.0.1"))
      .rejects.toMatchObject({ code: "ACCOUNT_PENDING_APPROVAL", status: 403 });
    expect(repository.createAuthChallenge).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("fails explicitly for accounts without email and verifies unverified admin email only with the OTP", async () => {
    const passwordHash = await hash("senha-segura-para-cadastro-2026", 4);
    const noEmail = setup({
      findUserByUsername: vi.fn(async () => ({ ...principal, email: undefined, passwordHash }))
    });
    await expect(noEmail.service.beginLogin("operador", "senha-segura-para-cadastro-2026", "127.0.0.1"))
      .rejects.toMatchObject({ code: "ACCOUNT_EMAIL_REQUIRED" });

    const session: AuthSession = { principal: { ...principal, emailVerified: true }, expiresAt: "2026-10-05T20:00:00.000Z" };
    const configured = setup({
      findUserByUsername: vi.fn(async () => ({ ...principal, passwordHash })),
      verifyLoginChallenge: vi.fn(async () => ({ status: "verified" as const, value: session }))
    });
    const challenge = await configured.service.beginLogin("operador", "senha-segura-para-cadastro-2026", "127.0.0.1");
    const result = await configured.service.verifyLogin(challenge.challengeId, configured.sent[0].code, "127.0.0.1", new Date("2026-10-05T12:00:00.000Z"));
    const verifyInput = vi.mocked(configured.repository.verifyLoginChallenge).mock.calls[0][0];
    expect(result.session.principal.emailVerified).toBe(true);
    expect(verifyInput.sessionTokenHash).toBe(createHash("sha256").update(result.token).digest("hex"));
    expect(verifyInput.sessionTokenHash).not.toBe(result.token);
  });

  it("stops on persistent rate limits and cancels an undeliverable challenge without leaking provider details", async () => {
    const limited = setup({ checkAuthRateLimits: vi.fn(async () => false) });
    await expect(limited.service.beginRegistration({
      username: "operador", displayName: "Operador", email: "operador@example.com", password: "senha-segura-para-cadastro-2026"
    }, "127.0.0.1")).rejects.toMatchObject({ code: "AUTH_RATE_LIMITED", status: 429 });
    expect(limited.repository.createAuthChallenge).not.toHaveBeenCalled();

    const failedDelivery = setup({}, { sendCode: vi.fn(async () => { throw new Error("provider response contained credentials"); }) });
    await expect(failedDelivery.service.beginRegistration({
      username: "operador", displayName: "Operador", email: "operador@example.com", password: "senha-segura-para-cadastro-2026"
    }, "127.0.0.1")).rejects.toMatchObject({ code: "EMAIL_DELIVERY_UNAVAILABLE", status: 503 });
    expect(failedDelivery.repository.cancelAuthChallenge).toHaveBeenCalledOnce();
  });
});
