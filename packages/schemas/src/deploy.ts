import { z } from 'zod';

/**
 * DEPLOYOPS-012: one Durable Object migration of a Worker configuration, as Wrangler writes it.
 * https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/
 */
export const DurableObjectMigration = z.strictObject({
  tag: z.string().min(1),
  new_classes: z.array(z.string().min(1)).optional(),
  new_sqlite_classes: z.array(z.string().min(1)).optional(),
  deleted_classes: z.array(z.string().min(1)).optional(),
  renamed_classes: z.array(z.strictObject({ from: z.string().min(1), to: z.string().min(1) })).optional(),
});
export type DurableObjectMigration = z.infer<typeof DurableObjectMigration>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Names that look like secrets: a value of that kind belongs in `wrangler secret put`, never in a file. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|CREDENTIALS_KEY)$/;

/**
 * DEPLOYOPS-012: the values that make the committed `apps/worker/wrangler.jsonc` one deployment's configuration.
 * Kept in a local, uncommitted file; `yomorai deploy-config` writes `wrangler.deploy.jsonc` from both. No secrets.
 */
export const DeployValues = z.strictObject({
  /** The Worker's name, when it is not the template's. */
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .optional(),
  /** The Cloudflare account, when Wrangler should not ask. */
  accountId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  /** The D1 database id `wrangler d1 create` printed. */
  databaseId: z
    .string()
    .regex(UUID, 'expected the database id that `wrangler d1 create` printed')
    .refine((v) => v !== '00000000-0000-0000-0000-000000000000', 'the all-zero database id is the template placeholder'),
  databaseName: z.string().min(1).optional(),
  bucketName: z.string().min(1).optional(),
  /** False when this deployment runs no Lighthouse container (it has no PERF_RUNNER binding then). */
  container: z.boolean().default(true),
  /** Plain variables over the template's (plan, models, browser limits, trace destinations). Never secrets. */
  vars: z
    .record(
      z
        .string()
        .regex(/^[A-Z][A-Z0-9_]*$/)
        .refine((name) => !SECRET_NAME.test(name), 'this looks like a secret; set it with `wrangler secret put`, not in a file'),
      z.string(),
    )
    .default({}),
  /**
   * The Durable Object migrations this deployment has applied, in order, when they differ from the template's
   * (a deployment created before a class existed). Applied migrations never change; new classes are appended.
   */
  durableObjectMigrations: z.array(DurableObjectMigration).min(1).optional(),
});
export type DeployValues = z.infer<typeof DeployValues>;
export type DeployValuesInput = z.input<typeof DeployValues>;
