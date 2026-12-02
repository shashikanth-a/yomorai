/**
 * GitHub App manifest (GH-004). The default variant requests the minimum the
 * engine needs; `test-export` differs only by `contents: write`, which is
 * what opening a pull request with exported tests requires.
 *
 * https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */
export type ManifestVariant = 'default' | 'test-export';

export interface AppManifestInput {
  name: string;
  /** Homepage of the deployment. */
  url: string;
  webhookUrl: string;
  variant: ManifestVariant;
  description?: string;
  redirectUrl?: string;
  /** OAuth callback URLs of the App's user sign-in (the dashboard's `/auth/github/callback`). */
  callbackUrls?: string[];
}

export interface AppManifest {
  name: string;
  url: string;
  description?: string;
  redirect_url?: string;
  callback_urls?: string[];
  hook_attributes: { url: string; active: true };
  public: false;
  default_permissions: {
    checks: 'write';
    pull_requests: 'write';
    issues: 'write';
    contents: 'read' | 'write';
    deployments: 'read';
    metadata: 'read';
  };
  default_events: ['pull_request', 'issue_comment', 'check_run', 'check_suite', 'deployment_status'];
}

export function appManifest(input: AppManifestInput): AppManifest {
  return {
    name: input.name,
    url: input.url,
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.redirectUrl === undefined ? {} : { redirect_url: input.redirectUrl }),
    ...(input.callbackUrls === undefined ? {} : { callback_urls: [...input.callbackUrls] }),
    hook_attributes: { url: input.webhookUrl, active: true },
    public: false,
    default_permissions: {
      checks: 'write',
      pull_requests: 'write',
      issues: 'write',
      contents: input.variant === 'test-export' ? 'write' : 'read',
      deployments: 'read',
      metadata: 'read',
    },
    default_events: ['pull_request', 'issue_comment', 'check_run', 'check_suite', 'deployment_status'],
  };
}
