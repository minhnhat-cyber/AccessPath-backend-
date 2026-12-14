import { z } from "zod";

const group = z.enum(["wheelchair", "vision", "mobility"]);
const impact = z.enum(["passable", "difficult", "impassable"]);
export const pathContextSchema = z.enum([
  "ground_sidewalk",
  "stairs",
  "ramp",
  "overpass_bridge",
  "indoor_upper_floor",
  "crossing"
]);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const timestamp = z.iso.datetime({ offset: true });

const report = z.object({
  id,
  reporterId: id,
  reporterName: z.string().max(120),
  reporterGroup: group.optional(),
  reportedGroups: z.array(group).max(3).optional(),
  timestamp,
  impacts: z.object({ wheelchair: impact, vision: impact, mobility: impact }),
  description: z.string().max(4000),
  photo: z.string().max(2_800_000)
    .regex(/^data:image\/(?:jpeg|png|webp|gif|heic|heif|avif);base64,[A-Za-z0-9+/]+={0,2}$/).optional()
});

export const obstacleSchema = z.object({
  id,
  campus: z.enum(["huamak", "suvarnabhumi"]),
  title: z.string().min(1).max(200),
  locationName: z.string().max(240),
  coords: z.tuple([z.number().min(-90).max(90), z.number().min(-180).max(180)]),
  type: z.enum([
    "Stairs without ramp", "Missing curb ramp", "Blocked tactile paving",
    "Crossing without audible signal", "Uneven or broken sidewalk",
    "Sidewalk obstruction / vendor", "Construction / roadwork", "Other"
  ]),
  duration: z.enum(["permanent", "temporary"]),
  pathContext: pathContextSchema.optional(),
  tags: z.array(z.enum([
    "tactile_blocked", "no_curb_ramp", "no_audible_crossing", "stairs_no_ramp",
    "uneven_surface", "narrow_sidewalk", "construction"
  ])).max(7),
  reopenFrom: timestamp.optional(),
  reports: z.array(report).min(1).max(250),
  stillThereCount: z.number().int().min(0).max(10_000),
  clearedCount: z.number().int().min(0).max(10_000),
  clearedByGroups: z.array(group).max(3),
  expired: z.boolean().optional(),
  updatedAt: timestamp
});

export type ObstacleInput = z.infer<typeof obstacleSchema>;
export type Group = z.infer<typeof group>;
export type PathContext = z.infer<typeof pathContextSchema>;
export type ObstacleRecord = Omit<ObstacleInput, "reports"> & {
  reports: (ObstacleInput["reports"][number] & { inactive?: boolean; stale?: boolean })[];
  adminVerified: boolean;
  archived?: boolean;
  observedAt?: string;
  rechecking?: boolean;
};
