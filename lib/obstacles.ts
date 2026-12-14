import { blockerVotes } from "./impactPolicy";
import { BSON, MongoServerError } from "mongodb";
import type { Collection } from "mongodb";
import { getDatabase } from "./accesspath-db";
import { withExpiry } from "./obstacle-lifecycle";
import type { Group, ObstacleInput, ObstacleRecord } from "./obstacle-schema";

type Confirmation = { accountId: string; group: Group; groupConfirmed?: boolean; value: "still_there" | "cleared" };

export type ObstacleDocument = {
  _id: string;
  obstacle: ObstacleRecord;
  location: { type: "Point"; coordinates: [longitude: number, latitude: number] };
  version: number;
  updatedAt: Date;
  confirmations?: Confirmation[];
  confirmationHistory?: { endedAt: string; nextReportId: string; votes: Confirmation[] }[];
};

let collectionPromise: Promise<Collection<ObstacleDocument>> | undefined;

export function getObstacleCollection() {
  collectionPromise ??= (async () => {
      const database = await getDatabase();
      const collection = database.collection<ObstacleDocument>("obstacles");
      await collection.createIndexes([
        { key: { location: "2dsphere" } },
        { key: { "obstacle.campus": 1, updatedAt: -1 } }
      ]);
      return collection;
  })().catch((error) => {
    collectionPromise = undefined;
    throw error;
  });
  return collectionPromise;
}

export class ObstacleSizeError extends Error {}
export class ObstacleWriteConflictError extends Error {}

export async function saveObstacle(
  collection: Collection<ObstacleDocument>,
  incoming: ObstacleInput,
  reporter: { id: string; name: string; accessibilityGroup?: Group; role?: "admin" | "user" },
  role: "admin" | "user" = reporter.role ?? "user"
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const previous = await collection.findOne({ _id: incoming.id });
    const saved = previous?.obstacle;
    const existing = saved?.reports ?? [];
    const known = new Set(existing.map(report => report.id));
    const received = new Date().toISOString();
    const additions = incoming.reports.filter(report => {
      if (report.reporterId !== reporter.id || known.has(report.id)) return false;
      known.add(report.id);
      return true;
    }).map(report => ({ ...report, reporterId: reporter.id, reporterName: reporter.name, reporterGroup: reporter.accessibilityGroup, timestamp: received }));
    if (!additions.length) return saved ?? null;
    const reopening = saved?.archived === true;
    if (reopening && incoming.reopenFrom !== saved.updatedAt) throw new ObstacleWriteConflictError();
    const isExpired = Boolean(saved && (saved.expired === true || withExpiry(saved).expired === true));
    const resetCycle = reopening || (isExpired && !saved?.rechecking);
    const history = reopening ? existing.map(report => ({ ...report, inactive: true }))
      : isExpired ? existing.map(report => ({ ...report, stale: true })) : existing;
    const reports: ObstacleRecord["reports"] = [...additions, ...history];

    const activeReporters = new Set(
      reports.filter(report => !report.inactive && !report.stale).map(report => report.reporterId)
    ).size;
    const canBePermanent = role === "admin" || activeReporters >= 2;
    let duration: ObstacleRecord["duration"];
    if (saved && !reopening) {
      if (saved.duration === "permanent") {
        duration = "permanent";
      } else if (incoming.duration === "permanent" && canBePermanent) {
        duration = "permanent";
      } else {
        duration = saved.duration;
      }
    } else {
      duration = incoming.duration === "permanent" && canBePermanent ? "permanent" : "temporary";
    }

    const resolvedPathContext = incoming.pathContext ?? saved?.pathContext;
    const preserveActiveCycle = Boolean(saved) && !resetCycle;

    const obstacle: ObstacleRecord = {
      ...(saved ?? incoming),
      ...(resolvedPathContext ? { pathContext: resolvedPathContext } : {}),
      duration,
      tags: [...new Set([...(saved?.tags ?? []), ...incoming.tags])],
      reports,
      reopenFrom: undefined,
      rechecking: false, adminVerified: !resetCycle && (saved?.adminVerified ?? false),
      archived: false, expired: false, observedAt: received, updatedAt: received,
      stillThereCount: preserveActiveCycle ? saved!.stillThereCount : 0,
      clearedCount: preserveActiveCycle ? saved!.clearedCount : 0,
      clearedByGroups: preserveActiveCycle ? saved!.clearedByGroups : []
    };
    const confirmationHistory = [...(previous?.confirmationHistory ?? [])];
    if (resetCycle && previous?.confirmations?.length) {
      confirmationHistory.push({ endedAt: received, nextReportId: additions[0].id, votes: previous.confirmations });
    }
    const [lat, lng] = obstacle.coords;
    const document: ObstacleDocument = {
      _id: incoming.id,
      obstacle,
      location: { type: "Point", coordinates: [lng, lat] },
      version: (previous?.version ?? 0) + 1,
      updatedAt: new Date(received),
      confirmationHistory,
      confirmations: preserveActiveCycle ? previous?.confirmations ?? [] : []
    };
    if (obstacle.reports.length > 250 || BSON.calculateObjectSize(document) > 8 * 1024 * 1024) {
      throw new ObstacleSizeError();
    }
    if (previous) {
      const result = await collection.replaceOne({ _id: document._id, version: previous.version }, document);
      if (result.matchedCount) return obstacle;
    } else {
      try {
        await collection.insertOne(document);
        return obstacle;
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      }
    }
  }
  throw new ObstacleWriteConflictError();
}

export async function changeObstacle(
  collection: Collection<ObstacleDocument>,
  id: string,
  action: "still_there" | "cleared" | "verify" | "archive",
  actor: { id: string; group?: Group; role: "admin" | "user" },
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const document = await collection.findOne({ _id: id });
    if (!document) return { status: 404, error: "Obstacle not found" };
    const current = document.obstacle;
    const now = new Date();
    const obstacle = { ...current, updatedAt: now.toISOString() };
    if (current.archived) return { status: 409, error: "This obstacle is archived" };
    // The first new observation after expiry opens one cycle, even if it is a
    // cleared vote. Further cleared votes must accumulate without reviving it.
    const reset = !current.rechecking && (current.expired || withExpiry(current).expired);
    const history = [...(document.confirmationHistory ?? [])];
    if (reset) {
      if (document.confirmations?.length) {
        history.push({ endedAt: now.toISOString(), nextReportId: "action-" + action, votes: document.confirmations });
      }
      obstacle.reports = current.reports.map(report => ({ ...report, stale: true }));
      obstacle.adminVerified = false;
      obstacle.clearedCount = obstacle.stillThereCount = 0;
      obstacle.clearedByGroups = [];
      obstacle.rechecking = true;
      obstacle.expired = true;
    }
    const confirmations = reset ? [] : [...(document.confirmations ?? [])];
    if (action === "verify" || action === "archive") {
      if (actor.role !== "admin") return { status: 403, error: "Admin access required" };
      if (action === "archive" && obstacle.clearedCount < 3) {
        return { status: 409, error: "Three cleared confirmations are required" };
      }
      if (action === "verify") {
        obstacle.adminVerified = true;
        obstacle.observedAt = now.toISOString();
        obstacle.rechecking = obstacle.expired = false;
      }
      else obstacle.archived = true;
    } else {
      if (!actor.group) return { status: 409, error: "Confirm your profile before voting." };
      if (confirmations.some(({ accountId }) => accountId === actor.id)) {
        return { status: 409, error: "You already confirmed this obstacle" };
      }
      confirmations.push({ accountId: actor.id, group: actor.group, groupConfirmed: true, value: action });
      // Legacy votes still count toward the total, but an implicit account
      // default cannot satisfy a profile-specific removal condition.
      obstacle.clearedByGroups = [...new Set(confirmations
        .filter(vote => vote.value === "cleared" && vote.groupConfirmed)
        .map(vote => vote.group))];
      if (action === "still_there") {
        obstacle.stillThereCount++;
        obstacle.observedAt = now.toISOString();
        obstacle.rechecking = obstacle.expired = false;
      } else {
        obstacle.clearedCount++;
      }
      if (obstacle.duration === "temporary" && obstacle.clearedCount >= Math.max(2, obstacle.stillThereCount)) {
        const groups: Group[] = ["wheelchair", "vision", "mobility"];
        obstacle.archived = groups.every((group) => {
          return blockerVotes(obstacle.reports, group) === 0 || obstacle.clearedByGroups.includes(group);
        });
      }
    }
    const result = await collection.updateOne({ _id: id, version: document.version }, {
      $set: { obstacle, confirmations, confirmationHistory: history, updatedAt: now }, $inc: { version: 1 }
    });
    if (result.matchedCount) return { status: 200, obstacle };
  }
  return { status: 409, error: "Obstacle changed. Retry the update." };
}
