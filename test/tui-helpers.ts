import type {
  ObservationHistoryEntry,
  ObservationListItem,
  TimelineEvent,
} from "../src/service/memory-service.js";
import { createInitialState, type TuiState } from "../src/tui/model.js";

export const FIXED_NOW = Date.parse("2026-01-01T00:05:00Z");

export function makeObservation(
  overrides: Partial<ObservationListItem> = {}
): ObservationListItem {
  const id = overrides.id ?? "obs-1";
  const timestamp = overrides.updated_at ?? "2026-01-01 00:00:00";
  return {
    id,
    project_id: "project-1",
    category: "decision",
    title: overrides.title ?? `Observation ${id}`,
    content: overrides.content ?? "Observation body.",
    topic_key: overrides.topic_key ?? "auth",
    status: "active",
    superseded_by: null,
    supersedes: null,
    scope: "project",
    agent: null,
    session_id: null,
    tags: null,
    files: null,
    created_at: overrides.created_at ?? timestamp,
    updated_at: timestamp,
    entities: [],
    is_current: true,
    ...overrides,
  };
}

export function makeHistoryEntry(
  overrides: Partial<ObservationHistoryEntry> = {}
): ObservationHistoryEntry {
  return makeObservation(overrides as Partial<ObservationListItem>);
}

export function makeTimelineEvent(
  overrides: Partial<TimelineEvent> = {}
): TimelineEvent {
  return {
    id: overrides.id ?? "event-1",
    type: overrides.type ?? "observation",
    source_type: overrides.source_type ?? "observation",
    timestamp: overrides.timestamp ?? "2026-01-01 00:00:00",
    scope: overrides.scope ?? "project",
    summary: overrides.summary ?? "decision: Something happened",
    title: overrides.title ?? "Something happened",
    category: overrides.category ?? "decision",
    status: overrides.status ?? "active",
    key: overrides.key ?? "auth",
    project_id: overrides.project_id ?? "project-1",
    ...overrides,
  };
}

export function baseState(overrides: Partial<TuiState> = {}): TuiState {
  const initial = createInitialState(
    { name: "demo", root: "/tmp/demo", branch: "main" },
    FIXED_NOW
  );
  return {
    ...initial,
    ...overrides,
    data: { ...initial.data, ...(overrides.data ?? {}) },
    search: overrides.search ?? initial.search,
    overlay: overrides.overlay ?? initial.overlay,
  };
}
