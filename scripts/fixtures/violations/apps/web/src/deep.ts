import { ReviewReport } from '@yomorai/schemas/src/review.ts';
export const parse = (v: unknown) => ReviewReport.parse(v);
