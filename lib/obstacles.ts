import { BSON, MongoServerError } from "mongodb";
import type { Collection } from "mongodb";
import { getDatabase } from "./accesspath-db";
import type { Group, ObstacleInput, ObstacleRecord } from "./obstacle-schema";

type ObstacleDocument = {
  _id: string;
  obstacle: ObstacleRecord;
  location: { type: "Point"; coordinates: [longitude: number, latitude: number] };
  version: number;
  updatedAt: Date;
  confirmations?: { accountId: string; group: Group; value: "still_there" | "cleared" }[];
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

export async function saveObstacle(collection: Collection<ObstacleDocument>, incoming: ObstacleInput, reporter: { id: string; name: string }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const previous = await collection.findOne({ _id: incoming.id });
    const saved = previous?.obstacle;
    const reports = new Map(saved?.reports.map((report) => [report.id, report]));
    const received = new Date().toISOString();
    for (const report of incoming.reports.filter((item) => item.reporterId === reporter.id)) {
      if (!reports.has(report.id)) reports.set(report.id, {
        ...report, reporterId: reporter.id, reporterName: reporter.name, timestamp: received
      });
    }
    if (saved && reports.size === saved.reports.length) return saved;
    if (!reports.size) return null;

    const obstacle: ObstacleRecord = {
      ...(saved ?? incoming),
      tags: [...new Set([...(saved?.tags ?? []), ...incoming.tags])],
      reports: [...reports.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)),
      adminVerified: saved?.adminVerified ?? false,
      archived: false, expired: false, observedAt: received, updatedAt: received,
      stillThereCount: 0, clearedCount: 0, clearedByGroups: []
    };
    const [lat, lng] = obstacle.coords;
    const document: ObstacleDocument = {
      _id: incoming.id,
      obstacle,
      location: { type: "Point", coordinates: [lng, lat] },
      version: (previous?.version ?? 0) + 1,
      updatedAt: new Date(received),
      confirmations: []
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
  actor: { id: string; group: Group; role: "admin" | "user" },
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const document = await collection.findOne({ _id: id });
    if (!document) return { status: 404, error: "Obstacle not found" };
    const current = document.obstacle;
    const now = new Date();
    const obstacle = { ...current, updatedAt: now.toISOString() };
    const confirmations = [...(document.confirmations ?? [])];
    if (action === "verify" || action === "archive") {
      if (actor.role !== "admin") return { status: 403, error: "Admin access required" };
      if (action === "archive" && current.clearedCount < 3) {
        return { status: 409, error: "Three cleared confirmations are required" };
      }
      if (action === "verify") obstacle.adminVerified = true;
      else obstacle.archived = true;
    } else {
      if (current.archived) return { status: 409, error: "This obstacle is archived" };
      if (confirmations.some(({ accountId }) => accountId === actor.id)) {
        return { status: 409, error: "You already confirmed this obstacle" };
      }
      confirmations.push({ accountId: actor.id, group: actor.group, value: action });
      if (action === "still_there") {
        obstacle.stillThereCount++;
        obstacle.observedAt = now.toISOString();
        obstacle.expired = false;
      } else {
        obstacle.clearedCount++;
        obstacle.clearedByGroups = [...new Set([...obstacle.clearedByGroups, actor.group])];
      }
      if (obstacle.duration === "temporary" && obstacle.clearedCount >= Math.max(2, obstacle.stillThereCount)) {
        const groups: Group[] = ["wheelchair", "vision", "mobility"];
        obstacle.archived = groups.every((group) => {
          const reporters = new Set<string>();
          const levels = obstacle.reports
            .filter((report) => {
              if (reporters.has(report.reporterId) || (report.reportedGroups && !report.reportedGroups.includes(group))) return false;
              reporters.add(report.reporterId);
              return true;
            })
            .map((report) => ["passable", "difficult", "impassable"].indexOf(report.impacts[group]))
            .sort((a, b) => a - b);
          return levels[Math.floor(levels.length / 2)] !== 2 || obstacle.clearedByGroups.includes(group);
        });
      }
    }
    const result = await collection.updateOne({ _id: id, version: document.version }, {
      $set: { obstacle, confirmations, updatedAt: now }, $inc: { version: 1 }
    });
    if (result.matchedCount) return { status: 200, obstacle };
  }
  return { status: 409, error: "Obstacle changed. Retry the update." };
}
