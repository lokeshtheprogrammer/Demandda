import { createHash, createHmac, randomBytes } from "node:crypto";
import { Pool } from "pg";

export const token = () => randomBytes(32).toString("base64url");
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const emailLookupHmac = (secret: string, email: string) =>
  createHmac("sha256", secret).update(email.trim().toLowerCase()).digest("hex");
export const sessionSeconds = 8 * 60 * 60;
export const attemptSeconds = 5 * 60;

type Attempt = { state: string; nonce: string; verifier: string };

export class IdentityStore {
  readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: 5,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
    });
    this.pool.on("error", () =>
      process.stderr.write("Demandda identity database connection was lost\n"),
    );
  }

  async withinRateLimit(key: string) {
    const result = await this.pool.query<{ hits: number }>(
      `INSERT INTO identity_rate_window (key, window_start, hits)
       VALUES ($1, date_trunc('minute', now()), 1)
       ON CONFLICT (key, window_start) DO UPDATE SET hits = least(identity_rate_window.hits + 1, 21)
       RETURNING hits`,
      [digest(key)],
    );
    return result.rows[0].hits <= 20;
  }

  async begin(binding: string, attempt: Attempt) {
    await this.pool.query(
      "INSERT INTO oidc_login_attempt VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))",
      [
        digest(binding),
        attempt.state,
        attempt.nonce,
        attempt.verifier,
        attemptSeconds,
      ],
    );
  }

  async consume(binding: string, state: string) {
    const result = await this.pool.query<Attempt>(
      "DELETE FROM oidc_login_attempt WHERE binding_hash = $1 AND state = $2 AND expires_at > now() RETURNING state, nonce, verifier",
      [digest(binding), state],
    );
    return result.rows[0];
  }

  async issue(
    issuer: string,
    subject: string,
    emailLookup: string,
    prior: string | undefined,
  ) {
    const connection = await this.pool.connect();
    try {
      await connection.query("BEGIN");
      await connection.query(
        "INSERT INTO user_account (oidc_issuer, oidc_subject) VALUES ($1, $2) ON CONFLICT (oidc_issuer, oidc_subject) DO NOTHING",
        [issuer, subject],
      );
      await connection.query(
        "UPDATE user_account SET email_lookup_hmac = $3, updated_at = statement_timestamp() WHERE oidc_issuer = $1 AND oidc_subject = $2",
        [issuer, subject, emailLookup],
      );
      const user = await connection.query<{ id: string }>(
        "SELECT id FROM user_account WHERE oidc_issuer = $1 AND oidc_subject = $2 AND status = 'ACTIVE'",
        [issuer, subject],
      );
      if (!user.rows[0]) {
        await connection.query("ROLLBACK");
        return undefined;
      }
      if (prior)
        await connection.query(
          "DELETE FROM identity_session WHERE token_hash = $1",
          [digest(prior)],
        );
      const session = token();
      await connection.query(
        "INSERT INTO identity_session VALUES ($1, $2, now() + make_interval(secs => $3))",
        [digest(session), user.rows[0].id, sessionSeconds],
      );
      await connection.query("COMMIT");
      return session;
    } catch (error) {
      await connection.query("ROLLBACK");
      throw error;
    } finally {
      connection.release();
    }
  }

  async user(session: string) {
    const result = await this.pool.query<{ id: string }>(
      `SELECT account.id FROM identity_session session
       JOIN user_account account ON account.id = session.user_id
       WHERE session.token_hash = $1 AND session.expires_at > now() AND account.status = 'ACTIVE'`,
      [digest(session)],
    );
    return result.rows[0];
  }

  async revoke(session: string) {
    await this.pool.query(
      "DELETE FROM identity_session WHERE token_hash = $1",
      [digest(session)],
    );
  }

  async prune() {
    await this.pool.query(
      "DELETE FROM oidc_login_attempt WHERE expires_at <= now()",
    );
    await this.pool.query(
      "DELETE FROM identity_session WHERE expires_at <= now()",
    );
    await this.pool.query(
      "DELETE FROM identity_rate_window WHERE window_start < now() - interval '10 minutes'",
    );
  }
}
