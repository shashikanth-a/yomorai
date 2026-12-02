import { z } from 'zod';
import { IsoTime } from './common.ts';

/**
 * DEPLOYOPS-009: the part of GitHub's answer to
 * `POST /app-manifests/{code}/conversions` that the setup page keeps. GitHub
 * returns more fields; they are dropped.
 * https://docs.github.com/en/rest/apps/apps#create-a-github-app-from-a-manifest
 */
export const ManifestConversion = z.object({
  id: z.number().int().positive(),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  pem: z.string().includes('PRIVATE KEY'),
  webhook_secret: z.string().min(1),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  html_url: z.url({ protocol: /^https$/ }),
  owner: z
    .object({ login: z.string().min(1) })
    .nullable()
    .optional(),
});
export type ManifestConversion = z.infer<typeof ManifestConversion>;

/** DEPLOYOPS-010: the GitHub App credentials as the deployment stores them (encrypted) in its own database. */
export const StoredAppCredentials = z.strictObject({
  appId: z.string().regex(/^\d+$/),
  slug: z.string().min(1),
  privateKeyPem: z.string().includes('PRIVATE KEY'),
  webhookSecret: z.string().min(1),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  htmlUrl: z.url({ protocol: /^https$/ }),
  owner: z.string().nullable(),
  createdAt: IsoTime,
});
export type StoredAppCredentials = z.infer<typeof StoredAppCredentials>;

/**
 * DEPLOYOPS-010: a row of `app_credentials` as D1 returns it. A row whose IV or
 * ciphertext is not hex of the right shape is rejected here, before decryption.
 */
export const SealedCredentialsRow = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  iv: z.string().regex(/^[0-9a-f]{24}$/, 'expected a 96-bit IV as 24 hex characters'),
  // At least the 16-byte GCM tag, and whole bytes.
  ciphertext: z.string().regex(/^(?:[0-9a-f]{2}){17,}$/, 'expected hex ciphertext with its tag'),
  key_version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  created_at: IsoTime,
});
export type SealedCredentialsRow = z.infer<typeof SealedCredentialsRow>;

/** DEPLOYOPS-008: the token form of the setup page. */
export const SetupTokenForm = z.object({ token: z.string().max(1024) });

/** DEPLOYOPS-009: the App form of the setup page. GitHub App names are at most 34 characters. */
export const SetupAppForm = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 .-]{0,33}$/, 'Use 1 to 34 letters, digits, spaces, dots or dashes for the name.'),
  organization: z
    .string()
    .trim()
    .regex(/^(?:[A-Za-z0-9][A-Za-z0-9-]{0,38})?$/, 'That is not a GitHub organization name.')
    .optional()
    .transform((v) => (v ? v : null)),
});
export type SetupAppForm = z.infer<typeof SetupAppForm>;

/** DEPLOYOPS-009: GitHub's redirect back to the setup callback. */
export const SetupCallbackQuery = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  state: z.string().regex(/^[0-9a-f]{64}$/),
});
