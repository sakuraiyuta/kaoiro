// Filter for the running-agent model menu (issue 1853).

export const MODEL_FILTER_MIN = 10;

export interface FilterableModel {
  display_name: string;
  value: string;
  resolved_model?: string;
}

/** Keeps the entries whose display_name, value or resolved_model contains
 *  the query, compared case-insensitively after trimming. A blank query keeps
 *  every entry in its original order. */
export function filterModels<T extends FilterableModel>(
  models: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...models];
  return models.filter((m) =>
    [m.display_name, m.value, m.resolved_model ?? ""].some((text) =>
      text.toLowerCase().includes(needle),
    ),
  );
}
