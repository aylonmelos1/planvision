export const ACCESS_PERMISSIONS = [
  { key: "analyses.create", group: "analysis", label: "Criar análises", delegable: true },
  { key: "analyses.read_own", group: "analysis", label: "Ver as próprias análises", delegable: true },
  { key: "analyses.read_team", group: "analysis", label: "Ver análises da equipe", delegable: true },
  { key: "analyses.read_all", group: "analysis", label: "Ver todas as análises", delegable: false },
  { key: "analyses.review_own", group: "analysis", label: "Conferir as próprias análises", delegable: true },
  { key: "analyses.review_team", group: "analysis", label: "Conferir análises da equipe", delegable: true },
  { key: "analyses.review_all", group: "analysis", label: "Conferir todas as análises", delegable: false },
  { key: "library.read", group: "library", label: "Consultar a biblioteca", delegable: true },
  { key: "library.write", group: "library", label: "Editar a biblioteca", delegable: true },
  { key: "admin.settings", group: "administration", label: "Gerenciar configurações", delegable: false },
  { key: "admin.users", group: "administration", label: "Gerenciar usuários da equipe", delegable: true },
  { key: "access.delegate", group: "administration", label: "Delegar permissões que possui", delegable: true },
  { key: "learning.read", group: "administration", label: "Consultar dados de aprendizado", delegable: false }
] as const;

export type AccessPermission = typeof ACCESS_PERMISSIONS[number]["key"];

export type AccessUser = {
  id: string;
  username: string;
  displayName: string;
  email?: string;
  emailVerified?: boolean;
  registrationStatus?: "pending" | "approved" | "rejected";
  managerUserId?: string;
  active: boolean;
  superadmin: boolean;
  createdAt: string;
};

export type AccessGrant = {
  permission: AccessPermission;
  canDelegate: boolean;
  grantedByUserId?: string;
  grantedAt: string;
};

export type Principal = AccessUser & {
  permissions: AccessGrant[];
};

export type AuthSession = {
  principal: Principal;
  expiresAt: string;
};

export type AccessAuditRecord = {
  id: number;
  actorUserId?: string;
  targetUserId?: string;
  action: string;
  permission?: AccessPermission;
  details: Record<string, unknown>;
  createdAt: string;
};

export function normalizeUsername(username: string): string {
  return username.trim().normalize("NFKC").toLocaleLowerCase("pt-BR");
}

export type CreateAccessUserInput = {
  username: string;
  displayName: string;
  email?: string;
  passwordHash: string;
  managerUserId?: string;
  createdByUserId?: string;
  superadmin?: boolean;
  permissionGrants?: Array<{ permission: AccessPermission; canDelegate: boolean }>;
};

export type AuthChallengePurpose = "registration" | "login" | "email_update" | "password_reset";
export type AuthChallengeMethod = "email" | "totp";

export type EncryptedTotpSecret = {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  authTag: Uint8Array;
};

export type AuthRateLimit = {
  bucketHash: string;
  action: string;
  maxRequests: number;
  windowMs: number;
};

export type CreateAuthChallengeInput = {
  id: string;
  purpose: AuthChallengePurpose;
  method?: AuthChallengeMethod;
  totpVersion?: number;
  email: string;
  emailNormalized: string;
  userId?: string;
  username?: string;
  displayName?: string;
  passwordHash?: string;
  codeHash: string;
  createdAt: string;
  expiresAt: string;
};

export type AuthChallengeVerification<T> =
  | { status: "verified"; value: T }
  | { status: "invalid" | "conflict" };

export type PendingRegistrationApproval = {
  managerUserId?: string;
  grants: Array<{ permission: AccessPermission; canDelegate: boolean }>;
};

export type SetAccessGrantInput = {
  userId: string;
  permission: AccessPermission;
  canDelegate: boolean;
  grantedByUserId?: string;
};

export interface AccessControlRepository {
  bootstrapSuperadmin(input: CreateAccessUserInput & { email?: string }): Promise<void>;
  findUserByUsername(username: string): Promise<(AccessUser & { passwordHash: string; permissions: AccessGrant[]; totpEnabled?: boolean; totpVersion?: number }) | undefined>;
  findRecoverableUserByEmail(emailNormalized: string): Promise<{ id: string; email: string } | undefined>;
  findUserCredentials(userId: string): Promise<(AccessUser & { passwordHash: string; permissions: AccessGrant[] }) | undefined>;
  updateOwnProfile(userId: string, displayName: string): Promise<AccessUser>;
  changeOwnPassword(input: { userId: string; expectedPasswordHash: string; newPasswordHash: string; currentSessionTokenHash?: string; changedAt: string }): Promise<void>;
  recoverSuperadminPassword(input: { usernameNormalized: string; newPasswordHash: string; recoveredAt: string }): Promise<void>;
  createUser(input: CreateAccessUserInput): Promise<AccessUser>;
  emailAvailable(emailNormalized: string, exceptUserId?: string): Promise<boolean>;
  checkAuthRateLimits(rateLimits: AuthRateLimit[], now: string): Promise<boolean>;
  createAuthChallenge(input: CreateAuthChallengeInput): Promise<void>;
  cancelAuthChallenge(id: string, now: string): Promise<void>;
  getLoginChallenge(id: string): Promise<{ method: AuthChallengeMethod; userId: string } | undefined>;
  isTotpEnabled(userId: string): Promise<boolean>;
  getTotpLoginSecret(userId: string): Promise<EncryptedTotpSecret | undefined>;
  getPendingTotpSecret(userId: string, now: string): Promise<EncryptedTotpSecret | undefined>;
  setPendingTotpSecret(input: { userId: string; secret: EncryptedTotpSecret; expiresAt: string; updatedAt: string }): Promise<boolean>;
  confirmTotpEnrollment(input: { userId: string; matchedStep: number; recoveryCodeHashes: string[]; now: string }): Promise<boolean>;
  verifyTotpLoginChallenge(input: {
    id: string;
    now: string;
    matchedStep?: number;
    recoveryCodeHash?: string;
    sessionTokenHash: string;
    sessionExpiresAt: string;
  }): Promise<AuthChallengeVerification<AuthSession>>;
  disableTotp(input: { userId: string; matchedStep?: number; recoveryCodeHash?: string; now: string }): Promise<boolean>;
  verifyRegistrationChallenge(input: { id: string; codeHash: string; now: string }): Promise<AuthChallengeVerification<AccessUser>>;
  verifyLoginChallenge(input: { id: string; codeHash: string; now: string; sessionTokenHash: string; sessionExpiresAt: string }): Promise<AuthChallengeVerification<AuthSession>>;
  createPasswordLoginSession(input: {
    userId: string;
    expectedPasswordHash: string;
    sessionTokenHash: string;
    sessionExpiresAt: string;
    now: string;
  }): Promise<AuthSession | undefined>;
  verifyEmailUpdateChallenge(input: { id: string; userId: string; codeHash: string; now: string }): Promise<AuthChallengeVerification<AccessUser>>;
  completePasswordResetChallenge(input: { id: string; codeHash: string; newPasswordHash: string; now: string }): Promise<AuthChallengeVerification<true>>;
  listPendingRegistrations(): Promise<Principal[]>;
  approveRegistration(input: { userId: string; actorUserId: string; managerUserId?: string; grants: Array<{ permission: AccessPermission; canDelegate: boolean }> }): Promise<AccessUser>;
  rejectRegistration(userId: string, actorUserId: string): Promise<AccessUser>;
  listUsers(): Promise<Principal[]>;
  getUserDisplayNames?(userIds: string[]): Promise<Record<string, string>>;
  setUserActive(userId: string, active: boolean, actorUserId: string): Promise<AccessUser>;
  setPermissionGrant(input: SetAccessGrantInput): Promise<void>;
  removePermissionGrant(userId: string, permission: AccessPermission, actorUserId: string): Promise<void>;
  saveSession(userId: string, tokenHash: string, expiresAt: string): Promise<void>;
  resolveSession(tokenHash: string, now: string): Promise<AuthSession | undefined>;
  revokeSession(tokenHash: string, revokedAt: string, actorUserId?: string): Promise<void>;
  revokeUserSessions(userId: string, revokedAt: string): Promise<void>;
  userManages(managerId: string, subordinateId: string): Promise<boolean>;
  managedUserIds(managerId: string): Promise<string[]>;
  grantAudit(input: {
    actorUserId: string;
    targetUserId: string;
    permission?: AccessPermission;
    action: "granted" | "revoked" | "user_created" | "user_enabled" | "user_disabled" | "session_started" | "session_ended";
    canDelegate?: boolean;
  }): Promise<void>;
  listAccessAudit(targetUserIds?: string[], limit?: number): Promise<AccessAuditRecord[]>;
}

export function hasPermission(principal: Principal, permission: AccessPermission): boolean {
  if (principal.superadmin) return true;
  const includedPermissions: Partial<Record<AccessPermission, AccessPermission[]>> = {
    "analyses.create": ["analyses.read_own"],
    "analyses.review_own": ["analyses.read_own"],
    "analyses.review_team": ["analyses.read_team"],
    "analyses.review_all": ["analyses.read_all"],
    "library.write": ["library.read"]
  };
  return principal.permissions.some((grant) => grant.permission === permission || includedPermissions[grant.permission]?.includes(permission));
}

export function hasDelegablePermission(principal: Principal, permission: AccessPermission): boolean {
  const definition = ACCESS_PERMISSIONS.find((candidate) => candidate.key === permission);
  return principal.superadmin || Boolean(definition?.delegable && principal.permissions.some((grant) => grant.permission === permission && grant.canDelegate));
}

/** Permission needed to open the analysis workspace, independent of any one action within it. */
export function canAccessAnalysisWorkspace(principal: Principal): boolean {
  const analysisPermissions: AccessPermission[] = [
    "analyses.create", "analyses.read_own", "analyses.read_team", "analyses.read_all",
    "analyses.review_own", "analyses.review_team", "analyses.review_all"
  ];
  return principal.superadmin || analysisPermissions.some((permission) => hasPermission(principal, permission));
}

/** Keep the access API, email update flow, and protected admin page on one delegation rule. */
export function canManageUsers(principal: Principal): boolean {
  return principal.superadmin || (
    hasPermission(principal, "admin.users") &&
    hasDelegablePermission(principal, "admin.users") &&
    hasPermission(principal, "access.delegate")
  );
}

export function canReadAnalysis(principal: Principal, ownerUserId?: string, isTeamMember = false): boolean {
  if (principal.superadmin || hasPermission(principal, "analyses.read_all")) return true;
  if (ownerUserId === principal.id) return hasPermission(principal, "analyses.read_own");
  return isTeamMember && hasPermission(principal, "analyses.read_team");
}

export function canReviewAnalysis(principal: Principal, ownerUserId?: string, isTeamMember = false): boolean {
  if (principal.superadmin || hasPermission(principal, "analyses.review_all")) return true;
  if (ownerUserId === principal.id) return hasPermission(principal, "analyses.review_own");
  return isTeamMember && hasPermission(principal, "analyses.review_team");
}
