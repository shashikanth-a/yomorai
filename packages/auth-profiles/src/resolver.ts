/**
 * Supplies browser state for one execution (AUTH-001..006).
 *
 * Portable: it uses WebCrypto through `@yomorai/security` and the engine's
 * ports, nothing else. Secrets stay inside this module and the browser
 * context: they are never put into an error, a log line or an audit record.
 */
import { restrictStorageState } from '@yomorai/browser';
import type { BrowserProvider, Clock, MetadataStore, OpResult, SecretStore } from '@yomorai/core';
import type { AuthResolver } from '@yomorai/engine';
import {
  BUILTIN_VIEWPORTS,
  concreteOrigins,
  isOriginPattern,
  originMatches,
  YomoraiError,
  type AuditInput,
  type AuthProfile,
  type Environment,
  type RepoConfig,
  type Scenario,
  type ScenarioStep,
} from '@yomorai/schemas';
import { loadProfileSecret, PROFILE_KEY_SECRET, secretValuesOf, type ProfileSecretPayload } from './secrets.ts';

export interface HumanAuthRequest {
  reviewId: string;
  executionId: string;
  repository: string;
  environment: Environment;
  profileId: string;
  /** Where the person signs in. Always on one of the profile's declared origins. */
  loginUrl: string;
  /** Selector that exists only once signed in; null when the profile declares no login flow. */
  successSelector: string | null;
  origins: string[];
  /** When the session stops being usable (AUTH-002). */
  expiresAt: string;
}

export interface HumanAuthSession {
  /** Time-limited link for maintainers, or null when the browser opens on the user's own machine. */
  sessionUrl: string | null;
  expiresAt: string;
  /**
   * Resolves with the browser state once the login is confirmed, or with null
   * if the session ended without one. Must stop and clean up when `signal` aborts.
   */
  waitForCompletion(signal: AbortSignal): Promise<{ storageState: unknown } | null>;
}

/**
 * How a person completes a login the engine must not automate (AUTH-002).
 *
 * Two implementations exist. `localHeadedChannel()` in `./node.ts` opens a
 * visible Chromium on the machine running the review. The remote channel is
 * supplied by the Worker host: `open` creates a remote browser session at
 * `loginUrl`, starts a live view of it and returns that view's time-limited
 * URL as `sessionUrl`; `waitForCompletion` resolves with the session's storage
 * state when the operator confirms the login (or `successSelector` appears),
 * with null when the operator reports failure, and closes the remote session
 * when `signal` aborts. A remote session cannot outlive the provider's own
 * limits, so the host should cap `humanTimeoutMinutes` accordingly.
 */
export interface HumanAuthChannel {
  open(input: HumanAuthRequest): Promise<HumanAuthSession>;
}

export interface AuthResolverDeps {
  config: RepoConfig;
  store: Pick<MetadataStore, 'getAuthProfile'>;
  /** Must hold the profile key under `YOMORAI_PROFILE_KEY` for `authenticated` profiles. */
  secrets: SecretStore;
  browser: BrowserProvider;
  coordinator: {
    awaitHumanAuth(reviewId: string): Promise<OpResult>;
    /** Puts the review back to `running` once the login is confirmed, where the host exposes it. */
    resumeFromHumanAuth?(reviewId: string, actor: string): Promise<OpResult>;
  };
  audit: (record: AuditInput) => Promise<void>;
  /** Required for `human_assisted` profiles. */
  humanAuth?: HumanAuthChannel | null;
  /** Tells maintainers where to sign in (check-run text, dashboard, terminal). */
  notify?: (info: { reviewId: string; profileId: string; environment: Environment; sessionUrl: string | null; expiresAt: string }) => Promise<void>;
  /** Receives secret values learned at run time (session cookies) so the host can redact them too. */
  registerSecrets?: (values: string[]) => void;
  clock: Clock;
  sleep(ms: number): Promise<void>;
  analysis: RepoConfig['analysis'];
}

type StateInput = Parameters<AuthResolver['stateFor']>[0];

const PLACEHOLDER = /\{\{\s*credentials\.([A-Za-z0-9_-]+)\s*\}\}/g;
const LOGIN_VIEWPORT = 'desktop-1440';
const SUCCESS_TIMEOUT_MS = 15_000;
const ACTOR = { type: 'system' as const, id: 'auth-profiles' };

/** Replaces `{{credentials.<name>}}` in the text of `type` steps. No other step kind receives a secret. */
export function substituteCredentials(steps: ScenarioStep[], credentials: Record<string, string>, profileId: string): ScenarioStep[] {
  return steps.map((step) => {
    if (step.action !== 'type') return step;
    const text = step.text.replace(PLACEHOLDER, (_all, name: string) => {
      const value = Object.hasOwn(credentials, name) ? credentials[name] : undefined;
      if (typeof value !== 'string')
        throw new YomoraiError('invalid_config', 'The login flow of authentication profile "' + profileId + '" refers to credential "' + name + '", which is not stored for it.');
      return value;
    });
    return { ...step, text };
  });
}

export function createAuthResolver(deps: AuthResolverDeps): AuthResolver {
  const iso = (ms: number) => new Date(ms).toISOString();

  function profileFor(input: StateInput): AuthProfile {
    const { profileId, environment } = input;
    const profile = Object.hasOwn(deps.config.authProfiles, profileId) ? deps.config.authProfiles[profileId] : undefined;
    if (!profile) throw new YomoraiError('invalid_config', 'Unknown authentication profile "' + profileId + '".');
    if (profile.environment !== environment)
      throw new YomoraiError('invalid_config', 'Authentication profile "' + profileId + '" is for ' + profile.environment + ' and cannot be used in ' + environment + '.');
    // AUTH-005: configuration validation rejects this too; the check is repeated where the profile is used.
    if (environment === 'production' && profile.readOnly !== true)
      throw new YomoraiError('invalid_config', 'Production authentication profile "' + profileId + '" is not declared readOnly: true and will not be loaded.');
    let origin: string;
    try {
      origin = new URL(input.baseUrl).origin;
    } catch {
      throw new YomoraiError('invalid_config', 'The deployment URL for authentication profile "' + profileId + '" is not a URL.');
    }
    // AUTH-006: credentials are typed, and state is applied, only on declared origins.
    if (!profile.origins.includes(origin)) {
      // DEPLOY-007: a deployment found through a pattern has a host of its own, which no profile can declare ahead.
      const byPattern = deps.config.environments[environment].origins.some((e) => isOriginPattern(e) && originMatches(origin, e));
      throw new YomoraiError(
        'origin_not_allowed',
        byPattern
          ? 'Authentication profile "' + profileId + '" not applied: the ' + environment + ' host ' + origin + ' was matched by a pattern, and a profile signs in only on the exact origins it lists.'
          : 'Authentication profile "' + profileId + '" does not declare the origin ' + origin + '; its credentials are not used there.',
      );
    }
    return profile;
  }

  const audit = (input: StateInput, action: AuditInput['action'], outcome: AuditInput['outcome'], reason: string) =>
    deps.audit({
      actor: ACTOR,
      action,
      target: { repository: input.repository, reviewId: input.reviewId, executionId: input.executionId, subject: 'auth-profile:' + input.profileId + ':' + input.environment },
      outcome,
      reason,
      timestamp: iso(deps.clock.now()),
    });

  const restricted = (profile: AuthProfile, storageState: unknown) => ({ origins: [...profile.origins], storageState: restrictStorageState(storageState, profile.origins) });

  async function load(input: StateInput): Promise<ProfileSecretPayload> {
    let payload: ProfileSecretPayload | null;
    try {
      const keyHex = await deps.secrets.get(PROFILE_KEY_SECRET);
      if (!keyHex) throw new YomoraiError('invalid_config', 'The secret ' + PROFILE_KEY_SECRET + ' is not set, so authentication profiles cannot be decrypted.');
      payload = await loadProfileSecret({ store: deps.store, keyHex, repository: input.repository, environment: input.environment, profileId: input.profileId });
      if (!payload) throw new YomoraiError('invalid_config', 'Nothing is stored for authentication profile "' + input.profileId + '" in ' + input.environment + '.');
    } catch (error) {
      // AUDIT-001: failed loads are recorded as well. The reason is a fixed word, never error text.
      await audit(input, 'credential_accessed', 'failure', 'profile_load_failed');
      throw error instanceof YomoraiError ? error : new YomoraiError('invalid_config', 'Authentication profile "' + input.profileId + '" could not be loaded.');
    }
    await audit(input, 'credential_accessed', 'success', payload.storageState !== undefined ? 'stored_state_loaded' : 'credentials_loaded');
    return payload;
  }

  async function scriptedLogin(input: StateInput, profile: AuthProfile, payload: ProfileSecretPayload) {
    const { profileId, environment } = input;
    const login = profile.login;
    if (!login) throw new YomoraiError('invalid_config', 'Authentication profile "' + profileId + '" has neither a stored browser state nor a login flow.');
    const flow = substituteCredentials(login.steps, payload.credentials ?? {}, profileId);
    const steps: ScenarioStep[] = [{ action: 'navigate', path: login.path }, ...flow, { action: 'waitFor', target: { css: login.success }, state: 'visible', timeoutMs: SUCCESS_TIMEOUT_MS }];
    const scenario: Scenario = {
      id: 'auth-login-' + profileId,
      name: 'Sign in (' + profileId + ')',
      route: login.path,
      viewport: LOGIN_VIEWPORT,
      authProfile: null,
      sources: ['configured'],
      impact: 'configured',
      priority: 0,
      requires: [],
      steps,
      removedInProduction: [],
      productionStopBefore: null,
      status: 'planned',
      notes: [],
    };
    const env = deps.config.environments[environment];
    const request = (suffix: string, stopBefore: number | null, capture: boolean) => ({
      executionId: input.executionId + suffix,
      environment,
      baseUrl: input.baseUrl,
      scenario,
      viewport: BUILTIN_VIEWPORTS[LOGIN_VIEWPORT]!,
      viewportName: LOGIN_VIEWPORT,
      allowedOrigins: concreteOrigins(env.origins, input.baseUrl),
      // AUTH-005: the production request guard stays active while signing in.
      safeRequests: env.safeRequests,
      ignoredRequests: env.ignoredRequests,
      analysis: deps.analysis,
      stopBefore,
      auth: null,
      captureStorageState: capture,
      audits: { axe: false, focusOrder: false },
    });
    const challenged = (kind: 'captcha' | 'mfa') =>
      new YomoraiError(
        'auth_challenge_detected',
        'The sign-in page for authentication profile "' +
          profileId +
          '" presents ' +
          (kind === 'captcha' ? 'a CAPTCHA' : 'a multi-factor challenge') +
          '. It is not solved or bypassed; use a human_assisted profile for this identity.',
        { details: { challenge: kind, profileId } },
      );

    // AUTH-003: look at the page first, without typing. A challenge on it ends the login before any credential is entered.
    const firstInput = steps.findIndex((s) => s.action === 'type');
    if (firstInput > 0) {
      const probe = await deps.browser.execute(request('-login-probe', firstInput, false));
      if (probe.authChallenge) throw challenged(probe.authChallenge);
    }

    const result = await deps.browser.execute(request('-login', null, true));
    // The result holds the typed values and the page as it was; nothing of it leaves this function except the state.
    if (result.authChallenge) throw challenged(result.authChallenge);
    if (!result.steps.completed) {
      const failed = result.steps.steps.find((s) => s.outcome !== 'succeeded');
      const where = failed
        ? failed.index === steps.length - 1
          ? 'the success selector did not appear'
          : 'step ' + failed.index + ' (' + failed.action + ') ended as ' + failed.outcome
        : 'the flow did not complete';
      throw new YomoraiError('not_authorized', 'The login flow of authentication profile "' + profileId + '" did not sign in: ' + where + '.', {
        details: { profileId, ...(failed ? { step: failed.index, outcome: failed.outcome } : {}) },
      });
    }
    if (result.storageState === undefined) throw new YomoraiError('provider_unavailable', 'The browser provider ' + deps.browser.name + ' did not return the session state after signing in.');
    deps.registerSecrets?.(secretValuesOf({ storageState: result.storageState }));
    // Used for this execution only: the captured state is returned, never stored.
    return restricted(profile, result.storageState);
  }

  async function humanAssisted(input: StateInput, profile: AuthProfile) {
    const { profileId, reviewId } = input;
    if (!deps.humanAuth) throw new YomoraiError('invalid_config', 'Authentication profile "' + profileId + '" needs a person to sign in, and this host has no way to open a session for one.');
    const timeoutMs = profile.humanTimeoutMinutes * 60_000;
    const paused = await deps.coordinator.awaitHumanAuth(reviewId);
    if (!paused.ok) throw new YomoraiError('stale_review', 'The review could not wait for a human login: ' + paused.reason + '.');
    const expiresAt = iso(deps.clock.now() + timeoutMs);
    const abort = new AbortController();
    try {
      const session = await deps.humanAuth.open({
        reviewId,
        executionId: input.executionId,
        repository: input.repository,
        environment: input.environment,
        profileId,
        loginUrl: input.baseUrl.replace(/\/+$/, '') + (profile.login?.path ?? '/'),
        successSelector: profile.login?.success ?? null,
        origins: [...profile.origins],
        expiresAt,
      });
      // The session link is a capability; it goes to maintainers, not into the audit log.
      await audit(input, 'human_auth_requested', 'success', 'awaiting_human_auth until ' + expiresAt);
      await deps.notify?.({ reviewId, profileId, environment: input.environment, sessionUrl: session.sessionUrl, expiresAt: session.expiresAt });

      const TIMED_OUT = Symbol('timeout');
      const completion = session.waitForCompletion(abort.signal).then(
        (r) => r,
        () => null,
      );
      const outcome = await Promise.race([completion, deps.sleep(timeoutMs).then(() => TIMED_OUT)]);
      if (outcome === TIMED_OUT || outcome === null) {
        const reason = outcome === TIMED_OUT ? 'human_auth_timeout' : 'session_ended_without_login';
        await audit(input, 'human_auth_completed', 'failure', reason);
        throw new YomoraiError(
          'human_auth_timeout',
          outcome === TIMED_OUT
            ? 'Nobody completed the login for authentication profile "' + profileId + '" within ' + profile.humanTimeoutMinutes + ' minutes.'
            : 'The login session for authentication profile "' + profileId + '" ended before a login was confirmed.',
          { details: { profileId, reason } },
        );
      }
      const state = (outcome as { storageState: unknown }).storageState;
      deps.registerSecrets?.(secretValuesOf({ storageState: state }));
      const resumed = await deps.coordinator.resumeFromHumanAuth?.(reviewId, ACTOR.id);
      if (resumed && !resumed.ok) throw new YomoraiError('stale_review', 'The review could not resume after the human login: ' + resumed.reason + '.');
      await audit(input, 'human_auth_completed', 'success', 'login_confirmed');
      return restricted(profile, state);
    } finally {
      // Ends the session in every case: confirmed, timed out or failed.
      abort.abort();
    }
  }

  return {
    async stateFor(input) {
      const profile = profileFor(input);
      if (profile.mode === 'human_assisted') return humanAssisted(input, profile);
      const payload = await load(input);
      if (payload.storageState !== undefined && payload.storageState !== null) {
        deps.registerSecrets?.(secretValuesOf(payload));
        return restricted(profile, payload.storageState);
      }
      deps.registerSecrets?.(secretValuesOf(payload));
      return scriptedLogin(input, profile, payload);
    },
  };
}
