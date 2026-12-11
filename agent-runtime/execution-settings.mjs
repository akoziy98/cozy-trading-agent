import { z } from 'zod';

const executionSettings = z.object({
  accountSnapshotMaxAgeMs: z.number().int().min(250).max(30_000),
  orderbookMaxAgeMs: z.number().int().min(250).max(30_000),
  marketSlippageBps: z.number().int().min(0).max(1_000),
});

export function readExecutionSettings(value) {
  const parsed = executionSettings.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
