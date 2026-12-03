import type { ObstacleRecord } from "./obstacle-schema";

const DEFAULT_RECHECK_HOURS = 72;
const RECHECK_HOURS: Partial<Record<ObstacleRecord["type"], number>> = {
  "Sidewalk obstruction / vendor": 24,
  "Construction / roadwork": 168
};

export function withExpiry(obstacle: ObstacleRecord, now = Date.now()): ObstacleRecord {
  if (obstacle.duration !== "temporary" || obstacle.archived) return obstacle;
  const observed = Date.parse(obstacle.observedAt ?? obstacle.reports[0]?.timestamp ?? obstacle.updatedAt);
  const hours = RECHECK_HOURS[obstacle.type] ?? DEFAULT_RECHECK_HOURS;
  return { ...obstacle, expired: Number.isFinite(observed) && now - observed >= hours * 3_600_000 };
}
