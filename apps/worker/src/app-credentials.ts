import { createRedactor, decryptBlob, encryptBlob } from '@yomorai/security';
import { SealedCredentialsRow, StoredAppCredentials, YomoraiError, type ErrorCode } from '@yomorai/schemas';
import type { SqlDriver } from '@yomorai/storage';

/**
 * The GitHub App's credentials when the setup page created the App
 * (DEPLOYOPS-010). A deployment from the "Deploy to Cloudflare" button cannot
 * be given them as secrets, because GitHub creates them only after the Worker
 * exists, and a Worker cannot write Secrets Store secrets. They are kept in
 * the deployment's own D1 database instead, sealed with AES-256-GCM under
 * `YOMORAI_CREDENTIALS_KEY`:
 *
 *   - a random 96-bit IV per record;
 *   - additional authenticated data naming the table, the record and the key
 *     version (fixed `v1`: a new key means a new record, see docs), so a
 *     ciphertext moved to another record or relabelled does not decrypt.
 *
 * One source for all five App values, never a mix of two Apps: when
 * `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are Worker secrets, all five
 * come from the secrets and nothing stored is read; otherwise all five come
 * from the stored record. A stored record that does not decrypt is a
 * configuration error, never "not configured", so a damaged record cannot
 * reopen the setup page.
 */

/** The one record the setup page writes. */
export const APP_RECORD = 'github_app';

/** What the Worker answers when the GitHub App's credentials are not set (main's wording). */
export const CREDENTIALS_NOT_SET = 'The GitHub App credentials are not set.';

/** The environment names the stored credentials stand in for. Each is in SECRET_NAMES or harmless (the App id, the client id). */
export const APP_ENV_NAMES = ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'] as const;

export interface SealedRecord {
  name: string;
  iv: string;
  ciphertext: string;
  keyVersion: string;
  createdAt: string;
}

export const credentialsAad = (name: string, keyVersion: string): string => 'yomorai|app_credentials|' + name + '|' + keyVersion;

/** The key as 64 hex characters, or a configuration error that says what is wrong without echoing it. */
export function credentialsKeyOf(settings: { YOMORAI_CREDENTIALS_KEY?: string | undefined }): string {
  const key = (settings.YOMORAI_CREDENTIALS_KEY ?? '').trim();
  if (!key) throw new YomoraiError('invalid_config', 'Secret YOMORAI_CREDENTIALS_KEY is not set; it encrypts the stored GitHub App credentials.');
  if (!/^[0-9a-fA-F]{64}$/.test(key)) throw new YomoraiError('invalid_config', 'Secret YOMORAI_CREDENTIALS_KEY must be 64 hex characters (32 bytes), for example from `openssl rand -hex 32`.');
  return key.toLowerCase();
}

/** The key version written with every record. There is no in-place rotation: a new key means a new record (docs). */
export const KEY_VERSION = 'v1';

/** Whether any of the App's secret names is set (DEPLOYOPS-008: the setup page then stays closed). */
export const anyAppSecret = (settings: Record<string, unknown>): boolean => APP_ENV_NAMES.some((name) => isSet(settings[name]));

export async function sealCredentials(keyHex: string, keyVersion: string, credentials: StoredAppCredentials, name: string = APP_RECORD): Promise<SealedRecord> {
  const valid = StoredAppCredentials.parse(credentials);
  const blob = await encryptBlob(keyHex, keyVersion, credentialsAad(name, keyVersion), JSON.stringify(valid));
  return { name, iv: blob.iv, ciphertext: blob.ciphertext, keyVersion, createdAt: valid.createdAt };
}

/** A row validated with its schema (AGENTS.md rule 7): a malformed IV, ciphertext or label is a configuration error. */
function parseRow(raw: unknown): SealedCredentialsRow {
  const parsed = SealedCredentialsRow.safeParse(raw);
  if (!parsed.success) throw new YomoraiError('invalid_config', 'The stored GitHub App credentials record is malformed (' + (parsed.error.issues[0]?.path.join('.') ?? 'row') + ').');
  return parsed.data;
}

const rowOf = (record: SealedRecord): SealedCredentialsRow =>
  parseRow({ name: record.name, iv: record.iv, ciphertext: record.ciphertext, key_version: record.keyVersion, created_at: record.createdAt });

export async function openCredentials(keyHex: string, record: SealedRecord): Promise<StoredAppCredentials> {
  rowOf(record);
  let plain: string;
  try {
    plain = await decryptBlob(keyHex, credentialsAad(record.name, record.keyVersion), { v: 1, keyVersion: record.keyVersion, iv: record.iv, ciphertext: record.ciphertext });
  } catch {
    // Wrong key, altered ciphertext or IV, or a record moved or relabelled: AES-GCM cannot tell them apart.
    throw new YomoraiError(
      'invalid_config',
      'The stored GitHub App credentials (key version ' +
        record.keyVersion +
        ') do not decrypt with YOMORAI_CREDENTIALS_KEY. Restore the key they were stored with, or delete the record and run the setup again.',
    );
  }
  const parsed = StoredAppCredentials.safeParse(JSON.parse(plain));
  if (!parsed.success) throw new YomoraiError('invalid_config', 'The stored GitHub App credentials are not in the expected shape.');
  return parsed.data;
}

export async function readSealed(driver: SqlDriver, name: string = APP_RECORD): Promise<SealedRecord | null> {
  type Row = { name: string; iv: string; ciphertext: string; key_version: string; created_at: string };
  let rows: Row[];
  try {
    rows = await driver.all<Row>('SELECT name, iv, ciphertext, key_version, created_at FROM app_credentials WHERE name = ?', [name]);
  } catch (error) {
    // Schema version 3 adds the table (DEPLOYOPS-005): a database behind it cannot say whether an App was set up.
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) {
      throw new YomoraiError('schema_out_of_date', 'The database has no app_credentials table yet; apply the migrations with the deploy command.', { cause: error });
    }
    throw error;
  }
  const raw = rows[0];
  if (!raw) return null;
  const row = parseRow(raw);
  return { name: row.name, iv: row.iv, ciphertext: row.ciphertext, keyVersion: row.key_version, createdAt: row.created_at };
}

/** Store the record once. A second setup racing the first loses: the primary key refuses it. */
export async function writeSealed(driver: SqlDriver, record: SealedRecord): Promise<boolean> {
  rowOf(record);
  const { changes } = await driver.run('INSERT INTO app_credentials (name, iv, ciphertext, key_version, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING', [
    record.name,
    record.iv,
    record.ciphertext,
    record.keyVersion,
    record.createdAt,
  ]);
  return changes === 1;
}

/** Whether the Worker's own secrets configure the App. Nothing stored is then read at all. */
export const appInSecrets = (settings: Record<string, unknown>): boolean => isSet(settings.GITHUB_APP_ID) && isSet(settings.GITHUB_APP_PRIVATE_KEY);
const isSet = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/* ------------------------------------------------- redaction of stored values */

/**
 * Secret values of stored credentials this isolate has decrypted (through the resolver) or received from GitHub
 * (the setup page). Loggers built with `liveRedaction` and stores given `redactedValues` as a function add them,
 * whichever environment they were built from. What this covers, exactly: the logs and audit records of an isolate
 * from the moment that isolate holds the values. An isolate that never reads the record (for example a repository
 * agent that only coordinates) never holds the values, so it has nothing to redact; values that reach it in data
 * from another isolate (an error message, for instance) are not redacted there.
 */
const storedValues = new Set<string>();
/** Bumped whenever a value is added, so redactors know when to rebuild. */
let storedVersion = 0;

/** Remember the secret values of `credentials` for redaction: the key, its base64 body and lines, and the two secrets. */
export function rememberSecretValues(credentials: Pick<StoredAppCredentials, 'privateKeyPem' | 'webhookSecret' | 'clientSecret'>): void {
  const pem = credentials.privateKeyPem;
  const lines = pem
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('-----'));
  for (const value of [pem, pem.trim(), lines.join(''), ...lines, credentials.webhookSecret, credentials.clientSecret]) {
    if (value.length >= 6 && !storedValues.has(value)) {
      storedValues.add(value);
      storedVersion++;
    }
  }
}

/**
 * MODEL-004: remember other secret values this isolate has read, such as a model key under a name the repository
 * chose (`apiKeySecret`), so that loggers and stores built before redact them too. Values shorter than 6 characters
 * are ignored, as for the credentials above.
 */
export function rememberRedactedValues(values: readonly string[]): void {
  for (const value of values) {
    if (value.length >= 6 && !storedValues.has(value)) {
      storedValues.add(value);
      storedVersion++;
    }
  }
}

export const storedSecretValues = (): string[] => [...storedValues];

/** `values` (the environment's secrets) and the stored secret values this isolate knows, without duplicates. */
export const withStoredSecretValues = (values: readonly string[]): string[] => [...new Set([...values, ...storedValues])];

/* ------------------------------------------------------------ resolution */

/**
 * How the API answers when the App's configuration could not be established:
 * a configuration or schema error keeps its code and says so; anything else
 * (a D1 read that failed) is a transient `provider_unavailable`, worth a retry.
 */
export function configurationFailure(error: unknown): { code: ErrorCode; message: string; retryable: boolean } {
  if (error instanceof YomoraiError) return { code: error.code, message: error.message, retryable: error.retryable };
  return { code: 'provider_unavailable', message: 'The deployment could not read its configuration from the database. Try again shortly.', retryable: true };
}

/** The environment names filled from stored credentials. */
export function asSettings(credentials: StoredAppCredentials): Record<(typeof APP_ENV_NAMES)[number], string> {
  return {
    GITHUB_APP_ID: credentials.appId,
    GITHUB_APP_PRIVATE_KEY: credentials.privateKeyPem,
    GITHUB_WEBHOOK_SECRET: credentials.webhookSecret,
    GITHUB_CLIENT_ID: credentials.clientId,
    GITHUB_CLIENT_SECRET: credentials.clientSecret,
  };
}

/**
 * `env` with all five App values taken from the stored credentials, so every consumer (the GitHub client, the
 * webhook check, the sign-in, the redactor) sees one App. Only called when the secrets do not configure the App;
 * a stray secret of another App (a webhook secret, a client id) is replaced, never mixed in. The original stays
 * the prototype, so a binding that is not an own enumerable property is still reached.
 */
export function overlayStored<E extends object>(env: E, credentials: StoredAppCredentials): E {
  return Object.assign(Object.create(env) as E, env, asSettings(credentials));
}

/**
 * A redaction function for `base` (the environment's secrets, computed once by the caller) and the stored
 * secret values of the isolate. Values that become known later (the setup page receiving credentials, the
 * isolate reading the stored record) are covered by loggers built before: the redactor is rebuilt when the
 * set of stored values has changed, which a version counter says without looking at the values.
 */
export function liveRedaction(base: readonly string[]): (text: string) => string {
  let version = storedVersion;
  let redactor = createRedactor(withStoredSecretValues(base));
  return (text) => {
    if (version !== storedVersion) {
      version = storedVersion;
      redactor = createRedactor(withStoredSecretValues(base));
    }
    return redactor.redact(text);
  };
}

export interface StoredAppResolverOptions {
  now(): number;
  /** How long a found App is trusted before the record is read again. A replaced or deleted record takes effect within this. */
  ttlMs: number;
  /** How long "no App stored" is trusted (before setup, every request would otherwise read D1). */
  noneTtlMs: number;
  /**
   * DEPLOYOPS-010: how long a found App may still be served when reading the record again fails (D1 unreachable),
   * counted from the last successful read. Decryption failures are never bridged: they mean the record changed.
   */
  maxStaleMs: number;
  onStale?(error: unknown, ageMs: number): void;
}

type CacheEntry = { at: number; fingerprint: string | null; env: object; failedAt?: number };

/**
 * The resolver of the App's environment, with a per-isolate cache. While the stored record is
 * unchanged (same key version, IV and ciphertext) the same derived object is
 * returned, so caches keyed by it (the API host, the GitHub clients and their
 * installation tokens) survive. A found App is read again after `ttlMs`; "none"
 * is trusted for `noneTtlMs`. When reading again fails, a found App is served
 * for up to `maxStaleMs` after its last successful read, so webhooks keep
 * verifying through a short database outage.
 */
export function storedAppResolver(opts: StoredAppResolverOptions) {
  const cache = new WeakMap<object, CacheEntry>();
  async function resolve<E extends object>(env: E, driver: SqlDriver): Promise<E> {
    if (appInSecrets(env as Record<string, unknown>)) return env;
    const now = opts.now();
    const hit = cache.get(env);
    if (hit && now - hit.at < (hit.fingerprint === null ? opts.noneTtlMs : opts.ttlMs)) return hit.env as E;
    // A read failed recently and the stale window is open: serve the entry without asking D1 again until `ttlMs`
    // after that failure, so an outage is not hit by every request.
    if (hit?.failedAt !== undefined && hit.fingerprint !== null && now - hit.failedAt < opts.ttlMs && now - hit.at < opts.maxStaleMs) return hit.env as E;
    let sealed: SealedRecord | null;
    try {
      sealed = await readSealed(driver);
    } catch (error) {
      const transient = !(error instanceof YomoraiError);
      if (transient && hit && hit.fingerprint !== null && now - hit.at < opts.maxStaleMs) {
        hit.failedAt = now;
        opts.onStale?.(error, now - hit.at);
        return hit.env as E;
      }
      throw error;
    }
    if (!sealed) {
      cache.set(env, { at: now, fingerprint: null, env });
      return env;
    }
    const fingerprint = sealed.keyVersion + '|' + sealed.iv + '|' + sealed.ciphertext;
    if (hit && hit.fingerprint === fingerprint) {
      hit.at = now;
      delete hit.failedAt;
      return hit.env as E;
    }
    const credentials = await openCredentials(credentialsKeyOf(env as { YOMORAI_CREDENTIALS_KEY?: string }), sealed);
    rememberSecretValues(credentials);
    const derived = overlayStored(env, credentials);
    cache.set(env, { at: now, fingerprint, env: derived });
    return derived;
  }
  /** Drop what is known for `env`: the setup page has just stored an App. */
  const forget = (env: object): void => void cache.delete(env);
  return Object.assign(resolve, { forget });
}
