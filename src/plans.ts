import type { AppUser } from './entity/User';

export const BASE_PLANS = {
  free: { messages: 3, reactions: 9, perMessage: 3 },
  plus: { messages: 10, reactions: 30, perMessage: 5 },
  creator: { messages: 40, reactions: 150, perMessage: 20 },
} as const;
export type PlanId = keyof typeof BASE_PLANS | 'custom';
export const SPECIAL_OCCASION_REACTIONS = 10;
// Existing fixed guest allowances use a future reset date.
export const FIXED_RESET_DATE = '2999-01-19T00:00:00Z';

export function monthStart(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export function needsUsageReset(lastReset: Date | string | null | undefined, now = new Date()): boolean {
  if (!lastReset) return true;
  const last = new Date(lastReset);
  return isNaN(last.getTime()) || last < monthStart(now);
}

// Writes roll over counters lazily. Show the same effective allowance before the first write.
export function planDetails(user: AppUser, now = new Date()) {
  const reset = needsUsageReset(user.last_usage_reset_date, now);
  return {
    planId: user.plan_id ?? 'custom',
    specialOccasionCredits: user.special_occasion_credits ?? 0,
    maxMessagesPerMonth: user.max_messages_per_month ?? null,
    maxReactionsPerMonth: user.max_reactions_per_month ?? null,
    maxReactionsPerMessage: user.max_reactions_per_message ?? null,
    currentMessagesThisMonth: reset ? 0 : user.current_messages_this_month ?? 0,
    reactionsReceivedThisMonth: reset ? 0 : user.reactions_received_this_month ?? 0,
    lastUsageResetDate: user.last_usage_reset_date ? new Date(user.last_usage_reset_date).toISOString() : null,
  };
}
