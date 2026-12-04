import type { AccountPlan } from '@yomorai/ai';

/** MODEL-015: the deployment's plan from its settings (`YOMORAI_PLAN`: `free` or `paid`), else none. */
export const planOf = (settings: Record<string, string | undefined>): AccountPlan | null => (settings.YOMORAI_PLAN === 'paid' || settings.YOMORAI_PLAN === 'free' ? settings.YOMORAI_PLAN : null);
