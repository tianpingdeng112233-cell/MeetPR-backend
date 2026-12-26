export interface WarmupOverrides {
  added: string[];
  removed: string[];
  order: string[] | null;
}

export interface WarmupContent {
  name: string;
  items: (
    | { kind: 'heading'; text: string }
    | {
        kind: 'exercise';
        exercise_id: string;
        name: string;
        name_en: string | null;
        volume: string;
        note: string | null;
      }
  )[];
}

// Callers supply live templates in created_at, id order. Map insertion order
// preserves that order for everything not explicitly placed by the coach.
export function warmupsForDay<T extends { id: string; families: string[] }>(
  templates: readonly T[],
  day: { is_rest: boolean; is_placeholder: boolean; exercise_families: (string | null)[] },
  overrides: WarmupOverrides | null,
): T[] {
  if (day.is_rest || day.is_placeholder || !day.exercise_families.length) return [];
  const families = new Set(day.exercise_families);
  families.add('all');
  const selected = new Map<string, T>();
  for (const template of templates) {
    if (overrides?.removed.includes(template.id)) continue;
    if (
      overrides?.added.includes(template.id) ||
      template.families.some((family) => families.has(family))
    )
      selected.set(template.id, template);
  }
  const ordered: T[] = [];
  for (const id of overrides?.order ?? []) {
    const template = selected.get(id);
    if (template) ordered.push(template);
    selected.delete(id);
  }
  return [...ordered, ...selected.values()];
}
