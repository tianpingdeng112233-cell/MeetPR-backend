export interface HandoffPlan {
  id: string;
  start_date: string;
  created_at: string;
  published_at: string | null;
  latest_record_at: string | null;
  days: readonly { is_rest: boolean; completed_at: string | null }[];
}

const time = (value: string | null): number => (value === null ? -Infinity : Date.parse(value));
const textOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
type PlanOrder = Pick<HandoffPlan, 'start_date' | 'created_at' | 'id'>;
const createdOrder = (a: PlanOrder, b: PlanOrder): number =>
  time(a.created_at) - time(b.created_at) || textOrder(a.id, b.id);

export function handoffOrder(a: PlanOrder, b: PlanOrder): number {
  return textOrder(a.start_date, b.start_date) || createdOrder(a, b);
}

export function trainingProgress(plan: HandoffPlan) {
  const days = plan.days.filter((day) => !day.is_rest);
  return {
    total_training_days: days.length,
    completed_training_days: days.filter((day) => day.completed_at !== null).length,
  };
}

export function currentPlanId(plans: readonly HandoffPlan[]): string | null {
  const anchor = plans
    .filter((plan) => plan.days.some((day) => !day.is_rest) && plan.latest_record_at !== null)
    .sort(handoffOrder)
    .at(-1);
  if (anchor?.days.some((day) => !day.is_rest && day.completed_at === null)) return anchor.id;
  const next = [...plans]
    .sort(handoffOrder)
    .find(
      (plan) =>
        (!anchor || handoffOrder(plan, anchor) > 0) &&
        plan.days.some((day) => !day.is_rest && day.completed_at === null),
    );
  return (
    next?.id ??
    [...plans].sort((a, b) => time(b.published_at) - time(a.published_at) || createdOrder(b, a))[0]
      ?.id ??
    null
  );
}

export function handoffStatus(
  plan: HandoffPlan,
  current: HandoffPlan | undefined,
): 'current' | 'upcoming' | 'past' {
  if (plan.id === current?.id) return 'current';
  return current &&
    handoffOrder(plan, current) > 0 &&
    plan.days.some((day) => !day.is_rest && day.completed_at === null)
    ? 'upcoming'
    : 'past';
}

export function visibleToLegacyStudent(
  plan: HandoffPlan,
  current: HandoffPlan | undefined,
): boolean {
  return (
    !current ||
    plan.id === current.id ||
    handoffOrder(plan, current) <= 0 ||
    plan.latest_record_at !== null
  );
}

interface OrderedDay {
  plan: PlanOrder;
  week_number: number;
  day_of_week: number;
  sort_order: number;
  id: string;
}

export function trainingDayOrder(a: OrderedDay, b: OrderedDay): number {
  return (
    handoffOrder(a.plan, b.plan) ||
    a.week_number - b.week_number ||
    a.day_of_week - b.day_of_week ||
    a.sort_order - b.sort_order ||
    textOrder(a.id, b.id)
  );
}
