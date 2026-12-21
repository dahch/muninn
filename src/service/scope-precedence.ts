/**
 * Scope precedence resolution, shared by every effective memory view.
 *
 * Chain identity stays `(key, category, scope)`: a project observation and a
 * global observation with the same key never share a chain or storage row.
 * Precedence is purely a read-time rule: for the same `(topicKey, category)`,
 * an active `project` entry shadows the active `global` entry. Effective views
 * hide shadowed globals by default and annotate them (`shadowed: true`,
 * `shadowedBy: <project id>`) only when a caller opts in with
 * `includeShadowed`.
 */
export interface ScopeShadowable {
  id: string;
  category: string;
  topic_key: string | null;
  status?: string | null;
  scope?: string | null;
}

export type ShadowedObservation<T> = T & {
  shadowed?: boolean;
  shadowedBy?: string | null;
};

/** Identity used for shadowing: one category and one non-empty topic key. */
export function scopeShadowIdentity(
  category: string,
  topicKey: string | null | undefined
): string | null {
  if (typeof topicKey !== "string") return null;
  const key = topicKey.trim();
  if (!key) return null;
  return `${category}\u0000${key}`;
}

/**
 * Builds the active project-entry index for shadowing. Callers pass rows
 * newest-first; the first active project row wins deterministically.
 */
export function buildScopeShadowIndex(
  projectObservations: ReadonlyArray<ScopeShadowable>
): Map<string, string> {
  const index = new Map<string, string>();
  for (const observation of projectObservations) {
    if (observation.status && observation.status !== "active") continue;
    if (observation.scope && observation.scope !== "project") continue;
    const identity = scopeShadowIdentity(
      observation.category,
      observation.topic_key
    );
    if (!identity || index.has(identity)) continue;
    index.set(identity, observation.id);
  }
  return index;
}

/**
 * Applies project-over-global precedence to global observations. Shadowed
 * entries are removed unless `includeShadowed` is true; when kept they carry
 * `shadowed: true` and the shadowing project observation id in `shadowedBy`.
 */
export function applyScopePrecedence<T extends ScopeShadowable>(
  observations: ReadonlyArray<T>,
  projectShadowIndex: ReadonlyMap<string, string>,
  options: { includeShadowed?: boolean | null } = {}
): Array<ShadowedObservation<T>> {
  const includeShadowed = options.includeShadowed === true;
  const resolved: Array<ShadowedObservation<T>> = [];
  for (const observation of observations) {
    if (observation.status && observation.status !== "active") {
      resolved.push(observation);
      continue;
    }
    const isGlobal = observation.scope === "global";
    const identity = isGlobal
      ? scopeShadowIdentity(observation.category, observation.topic_key)
      : null;
    const shadowedBy = identity
      ? projectShadowIndex.get(identity)
      : undefined;
    if (!shadowedBy) {
      resolved.push(observation);
      continue;
    }
    if (!includeShadowed) continue;
    resolved.push({ ...observation, shadowed: true, shadowedBy });
  }
  return resolved;
}
