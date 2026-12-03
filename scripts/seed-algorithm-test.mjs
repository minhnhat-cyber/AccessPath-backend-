import assert from "node:assert/strict";
import nextEnv from "@next/env";
import { MongoClient } from "mongodb";
import { withExpiry } from "../lib/obstacle-lifecycle.ts";
import { computeChallenge, computeTrust, evaluateAndRankRoutes } from "../../frontend/src/engine/routeEvaluator.ts";

const DATABASE = "accesspath_algorithm_test";
const now = new Date().toISOString();
const [lat, lng] = [13.7556, 100.6258];
const impact = (wheelchair, vision, mobility) => ({ wheelchair, vision, mobility });
const stepImpact = impact("impassable", "difficult", "difficult");
const report = (id, reporterId, reporterGroup, impacts) => ({
  id: `test-report-${id}`, reporterId: `test-person-${reporterId}`, reporterName: `Test reporter ${reporterId}`,
  reporterGroup, impacts, timestamp: now, description: "Synthetic observation for algorithm testing only."
});
const obstacle = (id, title, coords, type, reports, options = {}) => ({
  id: `test-algorithm-${id}`, campus: "huamak", title: `[TEST] ${title}`, locationName: "Hua Mak test area",
  coords, type, duration: "permanent", tags: [], reports, stillThereCount: 0, clearedCount: 0,
  clearedByGroups: [], adminVerified: false, archived: false, observedAt: now, updatedAt: now, ...options
});

const stairs = obstacle("stairs", "Steps confirmed by two reporters", [lat, lng], "Stairs without ramp", [
  report("stairs-a", "A", "wheelchair", stepImpact), report("stairs-b", "B", "mobility", stepImpact)
]);
const fixtures = [
  stairs,
  obstacle("tactile", "Blocked tactile paving reported once", [lat + 0.00009, lng + 0.00004], "Blocked tactile paving", [
    report("tactile", "C", "vision", impact("passable", "impassable", "difficult"))
  ], { duration: "temporary" }),
  obstacle("curb", "Admin-verified curb issue", [lat + 0.00048, lng + 0.00030], "Missing curb ramp", [
    report("curb", "D", "wheelchair", impact("difficult", "passable", "difficult"))
  ], { adminVerified: true }),
  obstacle("far-stairs", "Steps outside the duplicate radius", [lat + 0.00042, lng], "Stairs without ramp", [
    report("far", "E", "mobility", stepImpact)
  ]),
  obstacle("old-work", "Roadwork due for recheck", [lat + 0.00026, lng + 0.00034], "Construction / roadwork", [
    { ...report("work", "F", "mobility", impact("difficult", "difficult", "difficult")),
      timestamp: new Date(Date.now() - 8 * 86_400_000).toISOString() }
  ], { duration: "temporary", observedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() })
];

async function run() {
  nextEnv.loadEnvConfig(process.cwd());
  const uri = process.env.MONGODB_URI?.trim();
  const currentDatabase = process.env.MONGODB_DB?.trim() || "accesspath";
  if (!uri || currentDatabase === DATABASE) {
    throw new Error("Configure MONGODB_URI and run from the normal backend environment, not the test profile.");
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 6000 });
  try {
    const collection = client.db(DATABASE).collection("obstacles");
    await collection.createIndex({ location: "2dsphere" });
    const seed = await collection.bulkWrite(fixtures.map((entry) => ({
      updateOne: {
        filter: { _id: entry.id },
        update: {
          $setOnInsert: {
            obstacle: entry, version: 1, updatedAt: new Date(entry.updatedAt),
            location: { type: "Point", coordinates: [entry.coords[1], entry.coords[0]] }, confirmations: []
          }
        },
        upsert: true
      }
    })));

    const rows = await collection.find({ _id: { $in: fixtures.map(({ id }) => id) } }).toArray();
    assert.equal(rows.length, fixtures.length);
    const near = await collection.find({
      "obstacle.campus": "huamak", "obstacle.type": "Stairs without ramp",
      location: { $near: { $geometry: { type: "Point", coordinates: [lng + 0.00005, lat] }, $maxDistance: 20 } }
    }, { projection: { _id: 1 } }).toArray();
    assert.deepEqual(near.map(({ _id }) => _id), [stairs.id]);
    assert.equal(computeChallenge(stairs, "wheelchair"), "impassable");
    assert.equal(computeChallenge(stairs, "vision"), "difficult");
    assert.equal(computeTrust(stairs, "wheelchair").status, "confirmed");
    const repeated = { ...stairs, reports: [stairs.reports[0], { ...stairs.reports[0], id: "test-repeat" }] };
    assert.equal(computeTrust(repeated, "wheelchair").distinctReporters, 1);
    assert.equal(computeTrust(repeated, "wheelchair").status, "unverified");
    assert.equal(computeTrust(withExpiry(fixtures[4]), "wheelchair").status, "needs_recheck");
    const originId = "test-from", destinationId = "test-to";
    const candidate = (id, offset, distanceMeters) => ({
      id, campus: "huamak", originId, destinationId, provider: "google_baseline", providerLabel: "Synthetic",
      name: id, distanceMeters, durationMinutes: 2, polyline: [[lat + offset, lng - 0.0004], [lat + offset, lng + 0.0004]], steps: []
    });
    const ranked = evaluateAndRankRoutes([candidate("short", 0, 100), candidate("longer", 0.00065, 140)], fixtures, "wheelchair");
    assert.equal(ranked.routes[0]?.id, "longer");
    console.log(`Seeded ${rows.length} test obstacles in ${DATABASE} (${seed.upsertedCount} new).`);
    console.log("Passed: group impact, trust, repeat reporter, 20 m duplicate lookup and route ranking.");
    console.table(fixtures.map((entry) => {
      const trust = computeTrust(withExpiry(entry), "wheelchair");
      return { obstacle: entry.title, challenge: computeChallenge(entry, "wheelchair"), trust: trust.trustScore, state: trust.status };
    }));
  } finally {
    await client.close();
  }
}

run().catch((error) => {
  console.error("Test data setup failed.", error instanceof assert.AssertionError ? error.message : error?.name ?? "Error");
  process.exitCode = 1;
});
