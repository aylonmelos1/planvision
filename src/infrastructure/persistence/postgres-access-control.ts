import { randomUUID, timingSafeEqual } from "node:crypto";
import { Pool, PoolClient } from "pg";
import { PlanvisionError } from "../../domain/errors";
import {
  AccessAuditRecord,
  AccessControlRepository,
  AccessGrant,
  AccessPermission,
  AccessUser,
  AuthChallengeMethod,
  AuthChallengeVerification,
  CreateAuthChallengeInput,
  EncryptedTotpSecret,
  AuthRateLimit,
  AuthSession,
  CreateAccessUserInput,
  Principal,
  SetAccessGrantInput,
  normalizeUsername
} from "../../domain/access-control";

type DbRow = Record<string, unknown>;

function asIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function challengeHashMatches(stored: unknown, submitted: string): boolean {
  const expected = Buffer.from(String(stored || ""), "utf8");
  const actual = Buffer.from(submitted, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function accessUser(row: DbRow): AccessUser {
  return {
    id: String(row.id),
    username: String(row.username),
    displayName: String(row.display_name),
    email: row.email ? String(row.email) : undefined,
    emailVerified: Boolean(row.email_verified_at),
    registrationStatus: (String(row.registration_status || "approved") as AccessUser["registrationStatus"]),
    managerUserId: row.manager_user_id ? String(row.manager_user_id) : undefined,
    active: Boolean(row.active),
    superadmin: Boolean(row.superadmin),
    createdAt: asIso(row.created_at)
  };
}

function grantsFrom(rows: DbRow[]): AccessGrant[] {
  return rows.map((row) => ({
    permission: String(row.permission_key) as AccessPermission,
    canDelegate: Boolean(row.can_delegate),
    grantedByUserId: row.granted_by_user_id ? String(row.granted_by_user_id) : undefined,
    grantedAt: asIso(row.granted_at)
  }));
}

function principal(row: DbRow, grants: AccessGrant[]): Principal {
  return { ...accessUser(row), permissions: grants };
}

function totpSecret(row: DbRow | undefined): EncryptedTotpSecret | undefined {
  if (!row?.totp_secret_ciphertext || !row.totp_secret_iv || !row.totp_secret_auth_tag) return undefined;
  return {
    ciphertext: Buffer.from(row.totp_secret_ciphertext as Uint8Array),
    iv: Buffer.from(row.totp_secret_iv as Uint8Array),
    authTag: Buffer.from(row.totp_secret_auth_tag as Uint8Array)
  };
}

export class PostgresAccessControlRepository implements AccessControlRepository {
  public constructor(private readonly pool: Pool) {}

  private async insertAudit(client: PoolClient, input: {
    actorUserId?: string;
    targetUserId: string;
    action: string;
    permission?: AccessPermission;
    details?: Record<string, unknown>;
  }): Promise<void> {
    await client.query(
      `INSERT INTO access_audit_events(actor_user_id,target_user_id,action,permission_key,details)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [input.actorUserId || null, input.targetUserId, input.action, input.permission || null, JSON.stringify(input.details || {})]
    );
  }

  async bootstrapSuperadmin(input: CreateAccessUserInput & { email?: string }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", ["planvision:bootstrap-superadmin"]);
      const existing = await client.query("SELECT 1 FROM access_users LIMIT 1");
      if (!existing.rowCount) {
        const userId = randomUUID();
        await client.query(
          `INSERT INTO access_users
             (id,username,username_normalized,display_name,email,email_normalized,email_verified_at,password_hash,active,superadmin,registration_status)
           VALUES ($1,$2,$3,$4,$5,$6,CASE WHEN $5::text IS NULL THEN NULL ELSE now() END,$7,TRUE,TRUE,'approved')`,
          [userId, input.username.trim(), normalizeUsername(input.username), input.displayName.trim(), input.email?.trim() || null,
            input.email?.trim().toLowerCase() || null, input.passwordHash]
        );
        await this.insertAudit(client, {
          actorUserId: userId,
          targetUserId: userId,
          action: "user_created",
          details: { source: "environment_bootstrap", superadmin: true }
        });
      } else if (input.email?.trim()) {
        // ADMIN_EMAIL is an operator supplied bootstrap identity. It can only fill a missing address
        // for the matching superadmin; it never replaces an existing address.
        await client.query(
          `UPDATE access_users
           SET email=$2,email_normalized=$3,email_verified_at=now(),updated_at=now()
           WHERE username_normalized=$1 AND superadmin=TRUE AND (email_normalized IS NULL OR email_verified_at IS NULL)`,
          [normalizeUsername(input.username), input.email.trim(), input.email.trim().toLowerCase()]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async findUserByUsername(username: string): Promise<(AccessUser & { passwordHash: string; permissions: AccessGrant[]; totpEnabled: boolean; totpVersion: number }) | undefined> {
    const result = await this.pool.query(
      "SELECT * FROM access_users WHERE username_normalized=$1",
      [normalizeUsername(username)]
    );
    if (!result.rowCount) return undefined;
    const row = result.rows[0] as DbRow;
    const grants = await this.pool.query(
      "SELECT * FROM access_user_permission_grants WHERE user_id=$1 ORDER BY permission_key",
      [row.id]
    );
    return {
      ...accessUser(row),
      passwordHash: String(row.password_hash),
      permissions: grantsFrom(grants.rows as DbRow[]),
      totpEnabled: Boolean(row.totp_enabled_at),
      totpVersion: Number(row.totp_version || 0)
    };
  }

  async findRecoverableUserByEmail(emailNormalized: string): Promise<{ id: string; email: string } | undefined> {
    const result = await this.pool.query(
      `SELECT id,email FROM access_users
       WHERE email_normalized=$1 AND email_verified_at IS NOT NULL
         AND active=TRUE AND registration_status='approved'
       LIMIT 1`,
      [emailNormalized]
    );
    if (!result.rowCount) return undefined;
    const row = result.rows[0] as DbRow;
    return { id: String(row.id), email: String(row.email) };
  }

  async findUserCredentials(userId: string): Promise<(AccessUser & { passwordHash: string; permissions: AccessGrant[] }) | undefined> {
    const result = await this.pool.query("SELECT * FROM access_users WHERE id=$1 AND active=TRUE", [userId]);
    if (!result.rowCount) return undefined;
    const row = result.rows[0] as DbRow;
    const grants = await this.pool.query(
      "SELECT * FROM access_user_permission_grants WHERE user_id=$1 ORDER BY permission_key",
      [userId]
    );
    return { ...accessUser(row), passwordHash: String(row.password_hash), permissions: grantsFrom(grants.rows as DbRow[]) };
  }

  async updateOwnProfile(userId: string, displayName: string): Promise<AccessUser> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        "UPDATE access_users SET display_name=$2,updated_at=now() WHERE id=$1 AND active=TRUE RETURNING *",
        [userId, displayName]
      );
      if (!result.rowCount) throw new PlanvisionError("USER_NOT_FOUND", "Conta não encontrada ou desativada", 404);
      await this.insertAudit(client, { actorUserId: userId, targetUserId: userId, action: "profile_updated" });
      await client.query("COMMIT");
      return accessUser(result.rows[0] as DbRow);
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async changeOwnPassword(input: { userId: string; expectedPasswordHash: string; newPasswordHash: string; currentSessionTokenHash?: string; changedAt: string }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        "UPDATE access_users SET password_hash=$3,updated_at=$4 WHERE id=$1 AND active=TRUE AND password_hash=$2 RETURNING id",
        [input.userId, input.expectedPasswordHash, input.newPasswordHash, input.changedAt]
      );
      if (!result.rowCount) throw new PlanvisionError("PASSWORD_CHANGED_CONCURRENTLY", "A senha mudou durante esta operação. Entre novamente e tente de novo.", 409);
      await client.query(
        `UPDATE access_sessions SET revoked_at=$2
         WHERE user_id=$1 AND revoked_at IS NULL
           AND ($3::char(64) IS NULL OR token_hash<>$3)`,
        [input.userId, input.changedAt, input.currentSessionTokenHash || null]
      );
      await this.insertAudit(client, { actorUserId: input.userId, targetUserId: input.userId, action: "password_changed" });
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async recoverSuperadminPassword(input: { usernameNormalized: string; newPasswordHash: string; recoveredAt: string }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", ["planvision:superadmin-recovery"]);
      const account = await client.query(
        "SELECT id FROM access_users WHERE username_normalized=$1 AND superadmin=TRUE AND active=TRUE FOR UPDATE",
        [input.usernameNormalized]
      );
      if (!account.rowCount) throw new PlanvisionError("SUPERADMIN_NOT_FOUND", "Conta superadministradora ativa não encontrada", 404);
      const userId = String((account.rows[0] as DbRow).id);
      await client.query(
        "UPDATE access_users SET password_hash=$2,updated_at=$3 WHERE id=$1",
        [userId, input.newPasswordHash, input.recoveredAt]
      );
      await client.query(
        "UPDATE access_sessions SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL",
        [userId, input.recoveredAt]
      );
      await this.insertAudit(client, {
        actorUserId: userId,
        targetUserId: userId,
        action: "superadmin_recovered",
        details: { source: "local_operator_cli" }
      });
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async createUser(input: CreateAccessUserInput): Promise<AccessUser> {
    const id = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `INSERT INTO access_users
           (id,username,username_normalized,display_name,email,email_normalized,password_hash,manager_user_id,created_by_user_id,active,superadmin,registration_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,FALSE,'approved') RETURNING *`,
        [id, input.username.trim(), normalizeUsername(input.username), input.displayName.trim(), input.email?.trim() || null,
          input.email?.trim().toLowerCase() || null, input.passwordHash,
          input.managerUserId || null, input.createdByUserId || null]
      );
      if (input.createdByUserId) await this.insertAudit(client, {
        actorUserId: input.createdByUserId,
        targetUserId: id,
        action: "user_created"
      });
      for (const grant of input.permissionGrants || []) {
        await client.query(
          `INSERT INTO access_user_permission_grants(user_id,permission_key,can_delegate,granted_by_user_id)
           VALUES ($1,$2,$3,$4)`,
          [id, grant.permission, grant.canDelegate, input.createdByUserId || null]
        );
        if (input.createdByUserId) await this.insertAudit(client, {
          actorUserId: input.createdByUserId,
          targetUserId: id,
          action: "permission_granted",
          permission: grant.permission,
          details: { canDelegate: grant.canDelegate }
        });
      }
      await client.query("COMMIT");
      return accessUser(result.rows[0] as DbRow);
    } catch (error) {
      await client.query("ROLLBACK");
      if (error && typeof error === "object" && (error as DbRow).code === "23505") {
        if (String((error as DbRow).constraint || "").includes("email_normalized")) {
          throw new PlanvisionError("EMAIL_IN_USE", "Esse endereço já está associado a outra conta", 409);
        }
        throw new PlanvisionError("USERNAME_TAKEN", "Esse nome de usuário já está em uso", 409);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async listUsers(): Promise<Principal[]> {
    const users = await this.pool.query("SELECT * FROM access_users ORDER BY created_at,id");
    if (!users.rowCount) return [];
    const ids = (users.rows as DbRow[]).map((row) => String(row.id));
    const grantsResult = await this.pool.query(
      "SELECT * FROM access_user_permission_grants WHERE user_id=ANY($1::uuid[]) ORDER BY permission_key",
      [ids]
    );
    const grantsByUser = new Map<string, AccessGrant[]>();
    for (const row of grantsResult.rows as DbRow[]) {
      const userId = String(row.user_id);
      grantsByUser.set(userId, [...(grantsByUser.get(userId) || []), ...grantsFrom([row])]);
    }
    return (users.rows as DbRow[]).map((row) => principal(row, grantsByUser.get(String(row.id)) || []));
  }

  async getUserDisplayNames(userIds: string[]): Promise<Record<string, string>> {
    const ids = [...new Set(userIds.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))];
    if (!ids.length) return {};
    const result = await this.pool.query(
      "SELECT id,display_name FROM access_users WHERE id=ANY($1::uuid[])",
      [ids]
    );
    return Object.fromEntries((result.rows as DbRow[]).map((row) => [String(row.id), String(row.display_name)]));
  }

  async emailAvailable(emailNormalized: string, exceptUserId?: string): Promise<boolean> {
    const result = await this.pool.query(
      "SELECT 1 FROM access_users WHERE email_normalized=$1 AND ($2::uuid IS NULL OR id<>$2) LIMIT 1",
      [emailNormalized, exceptUserId || null]
    );
    return !result.rowCount;
  }

  async checkAuthRateLimits(rateLimits: AuthRateLimit[], now: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Keep the limiter in PostgreSQL so API instances and restarts share the same limits.
      for (const limit of rateLimits) {
        const result = await client.query(
          `INSERT INTO auth_rate_limits(action,bucket_hash,window_started_at,request_count,updated_at)
           VALUES ($1,$2,$3,1,$3)
           ON CONFLICT(action,bucket_hash) DO UPDATE SET
             window_started_at=CASE
               WHEN auth_rate_limits.window_started_at + ($4 * interval '1 millisecond') <= $3 THEN $3
               ELSE auth_rate_limits.window_started_at END,
             request_count=CASE
               WHEN auth_rate_limits.window_started_at + ($4 * interval '1 millisecond') <= $3 THEN 1
               ELSE auth_rate_limits.request_count + 1 END,
             updated_at=$3
           RETURNING request_count`,
          [limit.action, limit.bucketHash, now, limit.windowMs]
        );
        if (Number((result.rows[0] as DbRow | undefined)?.request_count || 0) > limit.maxRequests) {
          await client.query("COMMIT");
          return false;
        }
      }
      await client.query("DELETE FROM auth_rate_limits WHERE updated_at < $1::timestamptz - interval '2 days'", [now]);
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async createAuthChallenge(input: CreateAuthChallengeInput): Promise<void> {
    await this.pool.query("DELETE FROM auth_challenges WHERE expires_at < $1::timestamptz - interval '1 day' OR consumed_at < $1::timestamptz - interval '1 day'", [input.createdAt]);
    await this.pool.query(
      `INSERT INTO auth_challenges
         (id,purpose,method,totp_version,user_id,email,email_normalized,username,display_name,password_hash,code_hash,created_at,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [input.id, input.purpose, input.method || "email", input.totpVersion ?? null, input.userId || null, input.email, input.emailNormalized,
        input.username || null, input.displayName || null, input.passwordHash || null,
        input.codeHash, input.createdAt, input.expiresAt]
    );
  }

  async cancelAuthChallenge(id: string, now: string): Promise<void> {
    await this.pool.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1 AND consumed_at IS NULL", [id, now]);
  }

  async getLoginChallenge(id: string): Promise<{ method: AuthChallengeMethod; userId: string } | undefined> {
    const result = await this.pool.query(
      "SELECT method,user_id FROM auth_challenges WHERE id=$1 AND purpose='login' AND consumed_at IS NULL",
      [id]
    );
    if (!result.rowCount) return undefined;
    const row = result.rows[0] as DbRow;
    return { method: String(row.method) as AuthChallengeMethod, userId: String(row.user_id) };
  }

  async isTotpEnabled(userId: string): Promise<boolean> {
    const result = await this.pool.query("SELECT totp_enabled_at FROM access_users WHERE id=$1 AND active=TRUE", [userId]);
    return Boolean((result.rows[0] as DbRow | undefined)?.totp_enabled_at);
  }

  async getTotpLoginSecret(userId: string): Promise<EncryptedTotpSecret | undefined> {
    const result = await this.pool.query(
      `SELECT totp_secret_ciphertext,totp_secret_iv,totp_secret_auth_tag
       FROM access_users WHERE id=$1 AND active=TRUE AND registration_status='approved' AND totp_enabled_at IS NOT NULL`,
      [userId]
    );
    return totpSecret(result.rows[0] as DbRow | undefined);
  }

  async getPendingTotpSecret(userId: string, now: string): Promise<EncryptedTotpSecret | undefined> {
    const result = await this.pool.query(
      `SELECT totp_secret_ciphertext,totp_secret_iv,totp_secret_auth_tag
       FROM access_users
       WHERE id=$1 AND active=TRUE AND registration_status='approved' AND totp_enabled_at IS NULL
         AND totp_pending_expires_at > $2::timestamptz`,
      [userId, now]
    );
    return totpSecret(result.rows[0] as DbRow | undefined);
  }

  async setPendingTotpSecret(input: { userId: string; secret: EncryptedTotpSecret; expiresAt: string; updatedAt: string }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE access_users
       SET totp_secret_ciphertext=$2,totp_secret_iv=$3,totp_secret_auth_tag=$4,
           totp_pending_expires_at=$5,updated_at=$6
       WHERE id=$1 AND active=TRUE AND registration_status='approved' AND totp_enabled_at IS NULL`,
      [input.userId, input.secret.ciphertext, input.secret.iv, input.secret.authTag, input.expiresAt, input.updatedAt]
    );
    return Boolean(result.rowCount);
  }

  async confirmTotpEnrollment(input: { userId: string; matchedStep: number; recoveryCodeHashes: string[]; now: string }): Promise<boolean> {
    if (!Number.isSafeInteger(input.matchedStep) || input.recoveryCodeHashes.length < 1
      || input.recoveryCodeHashes.some((codeHash) => !/^[a-f0-9]{64}$/.test(codeHash))) return false;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const userResult = await client.query(
        `SELECT totp_pending_expires_at,totp_enabled_at,totp_last_used_step,
                totp_secret_ciphertext,totp_secret_iv,totp_secret_auth_tag
         FROM access_users
         WHERE id=$1 AND active=TRUE AND registration_status='approved'
         FOR UPDATE`,
        [input.userId]
      );
      const row = userResult.rows[0] as DbRow | undefined;
      const validPending = row && !row.totp_enabled_at && row.totp_pending_expires_at
        && new Date(String(row.totp_pending_expires_at)).getTime() > new Date(input.now).getTime()
        && totpSecret(row);
      if (!validPending || (row?.totp_last_used_step !== null && row?.totp_last_used_step !== undefined
        && input.matchedStep <= Number(row.totp_last_used_step))) {
        await client.query("COMMIT");
        return false;
      }
      await client.query(
        `UPDATE access_users
         SET totp_enabled_at=$2,totp_last_used_step=$3,totp_pending_expires_at=NULL,
             totp_version=totp_version+1,updated_at=$2
         WHERE id=$1`,
        [input.userId, input.now, input.matchedStep]
      );
      await client.query("DELETE FROM access_totp_recovery_codes WHERE user_id=$1", [input.userId]);
      for (const codeHash of input.recoveryCodeHashes) {
        await client.query(
          "INSERT INTO access_totp_recovery_codes(user_id,code_hash,created_at) VALUES ($1,$2,$3)",
          [input.userId, codeHash, input.now]
        );
      }
      await this.insertAudit(client, {
        actorUserId: input.userId,
        targetUserId: input.userId,
        action: "totp_enabled",
        details: { recoveryCodeCount: input.recoveryCodeHashes.length }
      });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async verifyRegistrationChallenge(input: { id: string; codeHash: string; now: string }): Promise<AuthChallengeVerification<AccessUser>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const challengeResult = await client.query(
        "SELECT * FROM auth_challenges WHERE id=$1 AND purpose='registration' FOR UPDATE",
        [input.id]
      );
      const challenge = challengeResult.rows[0] as DbRow | undefined;
      if (!challenge || challenge.consumed_at || new Date(String(challenge.expires_at)).getTime() <= new Date(input.now).getTime() || Number(challenge.attempt_count) >= Number(challenge.max_attempts)) {
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      if (!challengeHashMatches(challenge.code_hash, input.codeHash)) {
        await client.query(
          `UPDATE auth_challenges SET attempt_count=attempt_count+1,
             consumed_at=CASE WHEN attempt_count+1 >= max_attempts THEN $2 ELSE consumed_at END
           WHERE id=$1`,
          [input.id, input.now]
        );
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      const id = randomUUID();
      const userResult = await client.query(
        `INSERT INTO access_users
           (id,username,username_normalized,display_name,email,email_normalized,email_verified_at,password_hash,active,superadmin,registration_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,FALSE,FALSE,'pending')
         ON CONFLICT DO NOTHING RETURNING *`,
        [id, challenge.username, normalizeUsername(String(challenge.username)), challenge.display_name,
          challenge.email, challenge.email_normalized, input.now, challenge.password_hash]
      );
      await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [input.id, input.now]);
      if (!userResult.rowCount) {
        await client.query("COMMIT");
        return { status: "conflict" };
      }
      const user = accessUser(userResult.rows[0] as DbRow);
      await this.insertAudit(client, {
        targetUserId: user.id,
        action: "user_created",
        details: { source: "self_registration", emailVerified: true, registrationStatus: "pending" }
      });
      await client.query("COMMIT");
      return { status: "verified", value: user };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async verifyLoginChallenge(input: { id: string; codeHash: string; now: string; sessionTokenHash: string; sessionExpiresAt: string }): Promise<AuthChallengeVerification<AuthSession>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT c.id AS challenge_id,c.user_id AS challenge_user_id,c.email_normalized AS challenge_email_normalized,
                c.code_hash AS challenge_code_hash,c.attempt_count AS challenge_attempt_count,
                c.max_attempts AS challenge_max_attempts,c.expires_at AS challenge_expires_at,
                c.consumed_at AS challenge_consumed_at,u.*
         FROM auth_challenges c JOIN access_users u ON u.id=c.user_id
         WHERE c.id=$1 AND c.purpose='login' AND c.method='email' FOR UPDATE OF c,u`,
        [input.id]
      );
      const row = result.rows[0] as DbRow | undefined;
      if (!row || row.challenge_consumed_at || new Date(String(row.challenge_expires_at)).getTime() <= new Date(input.now).getTime() || Number(row.challenge_attempt_count) >= Number(row.challenge_max_attempts)) {
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      if (!challengeHashMatches(row.challenge_code_hash, input.codeHash)) {
        await client.query(
          `UPDATE auth_challenges SET attempt_count=attempt_count+1,
             consumed_at=CASE WHEN attempt_count+1 >= max_attempts THEN $2 ELSE consumed_at END
           WHERE id=$1`,
          [row.challenge_id, input.now]
        );
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      if (!Boolean(row.active) || String(row.registration_status) !== "approved") {
        await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [row.challenge_id, input.now]);
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      // The challenge is sent to the address on record. The first successful OTP also verifies it.
      const currentAddress = await client.query("SELECT 1 FROM access_users WHERE id=$1 AND email_normalized=$2", [row.challenge_user_id, row.challenge_email_normalized]);
      if (!currentAddress.rowCount) {
        await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [row.challenge_id, input.now]);
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [row.challenge_id, input.now]);
      await client.query(
        "UPDATE access_users SET email_verified_at=COALESCE(email_verified_at,$2),updated_at=CASE WHEN email_verified_at IS NULL THEN $2 ELSE updated_at END WHERE id=$1",
        [row.challenge_user_id, input.now]
      );
      await client.query(
        "INSERT INTO access_sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,$4)",
        [randomUUID(), row.challenge_user_id, input.sessionTokenHash, input.sessionExpiresAt]
      );
      await this.insertAudit(client, { actorUserId: String(row.challenge_user_id), targetUserId: String(row.challenge_user_id), action: "session_started" });
      const grantsResult = await client.query("SELECT * FROM access_user_permission_grants WHERE user_id=$1 ORDER BY permission_key", [row.challenge_user_id]);
      await client.query("COMMIT");
      return {
        status: "verified",
        value: { principal: principal(row, grantsFrom(grantsResult.rows as DbRow[])), expiresAt: input.sessionExpiresAt }
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async verifyTotpLoginChallenge(input: {
    id: string;
    now: string;
    matchedStep?: number;
    recoveryCodeHash?: string;
    sessionTokenHash: string;
    sessionExpiresAt: string;
  }): Promise<AuthChallengeVerification<AuthSession>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT c.id AS challenge_id,c.totp_version AS challenge_totp_version,
                c.attempt_count AS challenge_attempt_count,c.max_attempts AS challenge_max_attempts,
                c.expires_at AS challenge_expires_at,c.consumed_at AS challenge_consumed_at,u.*
         FROM auth_challenges c JOIN access_users u ON u.id=c.user_id
         WHERE c.id=$1 AND c.purpose='login' AND c.method='totp' FOR UPDATE OF c,u`,
        [input.id]
      );
      const row = result.rows[0] as DbRow | undefined;
      if (!row || row.challenge_consumed_at || new Date(String(row.challenge_expires_at)).getTime() <= new Date(input.now).getTime()
        || Number(row.challenge_attempt_count) >= Number(row.challenge_max_attempts)) {
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      if (!Boolean(row.active) || String(row.registration_status) !== "approved"
        || !row.totp_enabled_at || Number(row.challenge_totp_version) !== Number(row.totp_version)) {
        await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [row.challenge_id, input.now]);
        await client.query("COMMIT");
        return { status: "invalid" };
      }

      let validTotp = false;
      if (Number.isSafeInteger(input.matchedStep) && input.matchedStep !== undefined
        && input.matchedStep > Number(row.totp_last_used_step ?? -1)) {
        await client.query("UPDATE access_users SET totp_last_used_step=$2 WHERE id=$1", [row.id, input.matchedStep]);
        validTotp = true;
      }
      let validRecovery = false;
      if (!validTotp && input.recoveryCodeHash && /^[a-f0-9]{64}$/.test(input.recoveryCodeHash)) {
        const consumed = await client.query(
          `UPDATE access_totp_recovery_codes SET used_at=$3
           WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL RETURNING 1`,
          [row.id, input.recoveryCodeHash, input.now]
        );
        validRecovery = Boolean(consumed.rowCount);
      }
      if (!validTotp && !validRecovery) {
        await client.query(
          `UPDATE auth_challenges SET attempt_count=attempt_count+1,
             consumed_at=CASE WHEN attempt_count+1 >= max_attempts THEN $2 ELSE consumed_at END
           WHERE id=$1`,
          [row.challenge_id, input.now]
        );
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [row.challenge_id, input.now]);
      await client.query(
        "INSERT INTO access_sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,$4)",
        [randomUUID(), row.id, input.sessionTokenHash, input.sessionExpiresAt]
      );
      if (validRecovery) {
        await this.insertAudit(client, {
          actorUserId: String(row.id),
          targetUserId: String(row.id),
          action: "totp_recovery_used"
        });
      }
      await this.insertAudit(client, { actorUserId: String(row.id), targetUserId: String(row.id), action: "session_started" });
      const grantsResult = await client.query("SELECT * FROM access_user_permission_grants WHERE user_id=$1 ORDER BY permission_key", [row.id]);
      await client.query("COMMIT");
      return {
        status: "verified",
        value: { principal: principal(row, grantsFrom(grantsResult.rows as DbRow[])), expiresAt: input.sessionExpiresAt }
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async createPasswordLoginSession(input: {
    userId: string;
    expectedPasswordHash: string;
    sessionTokenHash: string;
    sessionExpiresAt: string;
    now: string;
  }): Promise<AuthSession | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const userResult = await client.query(
        "SELECT * FROM access_users WHERE id=$1 FOR UPDATE",
        [input.userId]
      );
      const row = userResult.rows[0] as DbRow | undefined;
      if (!row || String(row.password_hash) !== input.expectedPasswordHash
        || !Boolean(row.active) || String(row.registration_status) !== "approved"
        || row.totp_enabled_at) {
        await client.query("COMMIT");
        return undefined;
      }

      await client.query(
        "INSERT INTO access_sessions(id,user_id,token_hash,created_at,expires_at) VALUES ($1,$2,$3,$4,$5)",
        [randomUUID(), input.userId, input.sessionTokenHash, input.now, input.sessionExpiresAt]
      );
      await this.insertAudit(client, {
        actorUserId: input.userId,
        targetUserId: input.userId,
        action: "session_started"
      });
      const grantsResult = await client.query(
        "SELECT * FROM access_user_permission_grants WHERE user_id=$1 ORDER BY permission_key",
        [input.userId]
      );
      await client.query("COMMIT");
      return {
        principal: principal(row, grantsFrom(grantsResult.rows as DbRow[])),
        expiresAt: input.sessionExpiresAt
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async disableTotp(input: { userId: string; matchedStep?: number; recoveryCodeHash?: string; now: string }): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const userResult = await client.query(
        `SELECT active,registration_status,totp_enabled_at,totp_last_used_step
         FROM access_users WHERE id=$1 FOR UPDATE`,
        [input.userId]
      );
      const row = userResult.rows[0] as DbRow | undefined;
      if (!row || !Boolean(row.active) || String(row.registration_status) !== "approved" || !row.totp_enabled_at) {
        await client.query("COMMIT");
        return false;
      }
      let accepted = false;
      let recoveryUsed = false;
      if (Number.isSafeInteger(input.matchedStep) && input.matchedStep !== undefined
        && input.matchedStep > Number(row.totp_last_used_step ?? -1)) {
        accepted = true;
      } else if (input.recoveryCodeHash && /^[a-f0-9]{64}$/.test(input.recoveryCodeHash)) {
        const consumed = await client.query(
          `UPDATE access_totp_recovery_codes SET used_at=$3
           WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL RETURNING 1`,
          [input.userId, input.recoveryCodeHash, input.now]
        );
        accepted = Boolean(consumed.rowCount);
        recoveryUsed = accepted;
      }
      if (!accepted) {
        await client.query("COMMIT");
        return false;
      }
      await client.query(
        `UPDATE access_users
         SET totp_secret_ciphertext=NULL,totp_secret_iv=NULL,totp_secret_auth_tag=NULL,
             totp_pending_expires_at=NULL,totp_enabled_at=NULL,totp_last_used_step=NULL,
             totp_version=totp_version+1,updated_at=$2
         WHERE id=$1`,
        [input.userId, input.now]
      );
      await client.query("DELETE FROM access_totp_recovery_codes WHERE user_id=$1", [input.userId]);
      if (recoveryUsed) {
        await this.insertAudit(client, {
          actorUserId: input.userId,
          targetUserId: input.userId,
          action: "totp_recovery_used"
        });
      }
      await this.insertAudit(client, {
        actorUserId: input.userId,
        targetUserId: input.userId,
        action: "totp_disabled"
      });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async verifyEmailUpdateChallenge(input: { id: string; userId: string; codeHash: string; now: string }): Promise<AuthChallengeVerification<AccessUser>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const challengeResult = await client.query(
        "SELECT * FROM auth_challenges WHERE id=$1 AND user_id=$2 AND purpose='email_update' FOR UPDATE",
        [input.id, input.userId]
      );
      const challenge = challengeResult.rows[0] as DbRow | undefined;
      if (!challenge || challenge.consumed_at || new Date(String(challenge.expires_at)).getTime() <= new Date(input.now).getTime() || Number(challenge.attempt_count) >= Number(challenge.max_attempts)) {
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      if (!challengeHashMatches(challenge.code_hash, input.codeHash)) {
        await client.query(
          `UPDATE auth_challenges SET attempt_count=attempt_count+1,
             consumed_at=CASE WHEN attempt_count+1 >= max_attempts THEN $2 ELSE consumed_at END WHERE id=$1`,
          [input.id, input.now]
        );
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      const update = await client.query(
        `UPDATE access_users SET email=$2,email_normalized=$3,email_verified_at=$4,updated_at=$4
         WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM access_users other WHERE other.email_normalized=$3 AND other.id<>$1)
         RETURNING *`,
        [input.userId, challenge.email, challenge.email_normalized, input.now]
      );
      await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [input.id, input.now]);
      if (!update.rowCount) {
        await client.query("COMMIT");
        return { status: "conflict" };
      }
      await this.insertAudit(client, {
        actorUserId: input.userId,
        targetUserId: input.userId,
        action: "email_updated",
        details: { emailVerified: true }
      });
      await client.query("COMMIT");
      return { status: "verified", value: accessUser(update.rows[0] as DbRow) };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async completePasswordResetChallenge(input: { id: string; codeHash: string; newPasswordHash: string; now: string }): Promise<AuthChallengeVerification<true>> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const challengeResult = await client.query(
        "SELECT * FROM auth_challenges WHERE id=$1 AND purpose='password_reset' FOR UPDATE",
        [input.id]
      );
      const challenge = challengeResult.rows[0] as DbRow | undefined;
      if (!challenge || challenge.consumed_at
        || new Date(String(challenge.expires_at)).getTime() <= new Date(input.now).getTime()
        || Number(challenge.attempt_count) >= Number(challenge.max_attempts)) {
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      if (!challengeHashMatches(challenge.code_hash, input.codeHash)) {
        await client.query(
          `UPDATE auth_challenges SET attempt_count=attempt_count+1,
             consumed_at=CASE WHEN attempt_count+1 >= max_attempts THEN $2 ELSE consumed_at END
           WHERE id=$1`,
          [input.id, input.now]
        );
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      if (!challenge.user_id) {
        await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [input.id, input.now]);
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      const accountResult = await client.query(
        `SELECT id FROM access_users
         WHERE id=$1 AND email_normalized=$2 AND email_verified_at IS NOT NULL
           AND active=TRUE AND registration_status='approved'
         FOR UPDATE`,
        [challenge.user_id, challenge.email_normalized]
      );
      const account = accountResult.rows[0] as DbRow | undefined;
      if (!account) {
        await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [input.id, input.now]);
        await client.query("COMMIT");
        return { status: "invalid" };
      }
      const userId = String(account.id);
      await client.query("UPDATE access_users SET password_hash=$2,updated_at=$3 WHERE id=$1", [userId, input.newPasswordHash, input.now]);
      await client.query("UPDATE access_sessions SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL", [userId, input.now]);
      await client.query("UPDATE auth_challenges SET consumed_at=$2 WHERE id=$1", [input.id, input.now]);
      await this.insertAudit(client, {
        actorUserId: userId,
        targetUserId: userId,
        action: "password_changed",
        details: { source: "email_recovery" }
      });
      await client.query("COMMIT");
      return { status: "verified", value: true };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async listPendingRegistrations(): Promise<Principal[]> {
    const users = await this.pool.query("SELECT * FROM access_users WHERE registration_status='pending' ORDER BY created_at,id");
    if (!users.rowCount) return [];
    return (users.rows as DbRow[]).map((row) => principal(row, []));
  }

  async approveRegistration(input: { userId: string; actorUserId: string; managerUserId?: string; grants: Array<{ permission: AccessPermission; canDelegate: boolean }> }): Promise<AccessUser> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `UPDATE access_users SET registration_status='approved',active=TRUE,manager_user_id=$2,updated_at=now()
         WHERE id=$1 AND registration_status='pending' AND email_verified_at IS NOT NULL RETURNING *`,
        [input.userId, input.managerUserId || null]
      );
      if (!result.rowCount) throw new PlanvisionError("PENDING_REGISTRATION_NOT_FOUND", "Cadastro pendente não encontrado ou sem e-mail verificado", 404);
      for (const grant of input.grants) {
        await client.query(
          `INSERT INTO access_user_permission_grants(user_id,permission_key,can_delegate,granted_by_user_id)
           VALUES ($1,$2,$3,$4)`,
          [input.userId, grant.permission, grant.canDelegate, input.actorUserId]
        );
        await this.insertAudit(client, {
          actorUserId: input.actorUserId,
          targetUserId: input.userId,
          action: "permission_granted",
          permission: grant.permission,
          details: { canDelegate: grant.canDelegate, source: "registration_approval" }
        });
      }
      await this.insertAudit(client, {
        actorUserId: input.actorUserId,
        targetUserId: input.userId,
        action: "registration_approved",
        details: { managerUserId: input.managerUserId || null, initialGrantCount: input.grants.length }
      });
      await client.query("COMMIT");
      return accessUser(result.rows[0] as DbRow);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async rejectRegistration(userId: string, actorUserId: string): Promise<AccessUser> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `UPDATE access_users SET registration_status='rejected',active=FALSE,updated_at=now()
         WHERE id=$1 AND registration_status='pending' RETURNING *`,
        [userId]
      );
      if (!result.rowCount) throw new PlanvisionError("PENDING_REGISTRATION_NOT_FOUND", "Cadastro pendente não encontrado", 404);
      await this.insertAudit(client, { actorUserId, targetUserId: userId, action: "registration_rejected" });
      await client.query("COMMIT");
      return accessUser(result.rows[0] as DbRow);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async setUserActive(userId: string, active: boolean, actorUserId: string): Promise<AccessUser> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        "UPDATE access_users SET active=$2,updated_at=now() WHERE id=$1 AND superadmin=FALSE RETURNING *",
        [userId, active]
      );
      if (!result.rowCount) throw new PlanvisionError("USER_NOT_FOUND_OR_PROTECTED", "Usuário não encontrado ou não pode ser desativado", 404);
      if (!active) await client.query("UPDATE access_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [userId]);
      await this.insertAudit(client, { actorUserId, targetUserId: userId, action: active ? "user_enabled" : "user_disabled" });
      await client.query("COMMIT");
      return accessUser(result.rows[0] as DbRow);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async setPermissionGrant(input: SetAccessGrantInput): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO access_user_permission_grants(user_id,permission_key,can_delegate,granted_by_user_id)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT(user_id,permission_key) DO UPDATE SET
           can_delegate=EXCLUDED.can_delegate,granted_by_user_id=EXCLUDED.granted_by_user_id,granted_at=now()`,
        [input.userId, input.permission, input.canDelegate, input.grantedByUserId || null]
      );
      if (input.grantedByUserId) await this.insertAudit(client, {
        actorUserId: input.grantedByUserId,
        targetUserId: input.userId,
        action: "permission_granted",
        permission: input.permission,
        details: { canDelegate: input.canDelegate }
      });
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async removePermissionGrant(userId: string, permission: AccessPermission, actorUserId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM access_user_permission_grants WHERE user_id=$1 AND permission_key=$2", [userId, permission]);
      await this.insertAudit(client, { actorUserId, targetUserId: userId, action: "permission_revoked", permission });
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async saveSession(userId: string, tokenHash: string, expiresAt: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO access_sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,$4)",
        [randomUUID(), userId, tokenHash, expiresAt]
      );
      await this.insertAudit(client, { actorUserId: userId, targetUserId: userId, action: "session_started" });
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async resolveSession(tokenHash: string, now: string): Promise<AuthSession | undefined> {
    const sessionResult = await this.pool.query(
      `SELECT s.expires_at,u.*
       FROM access_sessions s JOIN access_users u ON u.id=s.user_id
       WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>$2 AND u.active=TRUE AND u.registration_status='approved'`,
      [tokenHash, now]
    );
    if (!sessionResult.rowCount) return undefined;
    const row = sessionResult.rows[0] as DbRow;
    const grantResult = await this.pool.query(
      "SELECT * FROM access_user_permission_grants WHERE user_id=$1 ORDER BY permission_key",
      [row.id]
    );
    await this.pool.query("UPDATE access_sessions SET last_seen_at=$2 WHERE token_hash=$1", [tokenHash, now]);
    return {
      principal: principal(row, grantsFrom(grantResult.rows as DbRow[])),
      expiresAt: asIso(row.expires_at)
    };
  }

  async revokeSession(tokenHash: string, revokedAt: string, actorUserId?: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query("UPDATE access_sessions SET revoked_at=$2 WHERE token_hash=$1 AND revoked_at IS NULL RETURNING user_id", [tokenHash, revokedAt]);
      if (result.rowCount && actorUserId) await this.insertAudit(client, { actorUserId, targetUserId: actorUserId, action: "session_ended" });
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async revokeUserSessions(userId: string, revokedAt: string): Promise<void> {
    await this.pool.query("UPDATE access_sessions SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL", [userId, revokedAt]);
  }

  async userManages(managerId: string, subordinateId: string): Promise<boolean> {
    const result = await this.pool.query(
      `WITH RECURSIVE team(id) AS (
         SELECT id FROM access_users WHERE manager_user_id=$1
         UNION ALL
         SELECT u.id FROM access_users u JOIN team t ON u.manager_user_id=t.id
       ) SELECT 1 FROM team WHERE id=$2 LIMIT 1`,
      [managerId, subordinateId]
    );
    return Boolean(result.rowCount);
  }

  async managedUserIds(managerId: string): Promise<string[]> {
    const result = await this.pool.query(
      `WITH RECURSIVE team(id) AS (
         SELECT id FROM access_users WHERE manager_user_id=$1
         UNION ALL
         SELECT u.id FROM access_users u JOIN team t ON u.manager_user_id=t.id
       ) SELECT id FROM team ORDER BY id`,
      [managerId]
    );
    return (result.rows as DbRow[]).map((row) => String(row.id));
  }

  async grantAudit(input: {
    actorUserId: string;
    targetUserId: string;
    permission?: AccessPermission;
    action: "granted" | "revoked" | "user_created" | "user_enabled" | "user_disabled" | "session_started" | "session_ended";
    canDelegate?: boolean;
  }): Promise<void> {
    const action = input.action === "granted" ? "permission_granted" : input.action === "revoked" ? "permission_revoked" : input.action;
    await this.pool.query(
      `INSERT INTO access_audit_events(actor_user_id,target_user_id,action,permission_key,details)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [input.actorUserId, input.targetUserId, action, input.permission || null,
        JSON.stringify(input.canDelegate === undefined ? {} : { canDelegate: input.canDelegate })]
    );
  }

  async listAccessAudit(targetUserIds?: string[], limit = 200): Promise<AccessAuditRecord[]> {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const result = targetUserIds
      ? await this.pool.query(
        "SELECT * FROM access_audit_events WHERE target_user_id=ANY($1::uuid[]) ORDER BY id DESC LIMIT $2",
        [targetUserIds, boundedLimit]
      )
      : await this.pool.query("SELECT * FROM access_audit_events ORDER BY id DESC LIMIT $1", [boundedLimit]);
    return (result.rows as DbRow[]).map((row) => ({
      id: Number(row.id),
      actorUserId: row.actor_user_id ? String(row.actor_user_id) : undefined,
      targetUserId: row.target_user_id ? String(row.target_user_id) : undefined,
      action: String(row.action),
      permission: row.permission_key ? String(row.permission_key) as AccessPermission : undefined,
      details: row.details && typeof row.details === "object" ? row.details as Record<string, unknown> : {},
      createdAt: asIso(row.created_at)
    }));
  }
}
