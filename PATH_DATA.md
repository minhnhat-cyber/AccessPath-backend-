# AccessPath pedestrian data

Run the examples from the backend directory with Node.js 26. The import command validates input by default. Use `--save` or `--mongo` to persist a snapshot.

## Survey an AU campus

Copy `data/survey-template.csv` to `survey.csv` and save it as UTF-8. Record one observed location per row. Use a unique `segmentId` and WGS84 decimal coordinates in `lat` and `lon`. Exclude personal identifiers, surveyor routes and simulated observations.

| Field | Values |
| --- | --- |
| `highway` | `footway`, `path`, `pedestrian`, `steps` or `crossing`. Survey rows with a segment ID default to `footway`. |
| `widthM`, `kerbHeightM`, `restAreaDistanceM` | Metres |
| `slopePercent` | Signed percentage in the survey direction |
| `steps` | Number of steps |
| `ramp`, `wheelchairRamp`, `lighting`, `covered`, `tactilePaving`, `audibleSignal` | 1 for yes, 0 for no. Leave unknown values blank. |
| `kerb` | `raised`, `lowered` or `flush` |
| `smoothness` | OSM classification such as `bad` |
| `floodRisk` | 1 for low, 2 for moderate or 3 for high historical risk at that point. Avoid applying area-wide ratings to individual points. |

```powershell
node scripts/import-paths.mjs suvarnabhumi survey survey.csv
node scripts/import-paths.mjs suvarnabhumi survey survey.csv --save
```

Review `accepted` and `rejected` before saving. The importer keeps the first valid row per ID within a source and rejects coordinates outside the campus bounding box (±0.01 degrees). The box includes nearby streets, so check campus boundaries separately. Only LineString geometry supports length estimates.

## Import other sources

```powershell
node scripts/import-paths.mjs huamak osm --save
node scripts/import-paths.mjs suvarnabhumi osm access.geojson paths.geojson --save
node scripts/import-paths.mjs huamak crosswalk crossings.csv
node scripts/import-paths.mjs huamak flood flood.geojson
node scripts/import-paths.mjs chiangmai inclusive_mobility.csv
```

Omit input files for `osm` to fetch two Overpass layers with up to 300 features each. Credit [© OpenStreetMap contributors, ODbL](https://www.openstreetmap.org/copyright) when reusing data.

The `survey`, `au`, `crosswalk`, `flood`, `goodwalk`, `riskpoint` and `osm` sources accept CSV, JSON arrays or GeoJSON FeatureCollections. Supply an `id` or `segmentId`. Use Point or LineString geometry with longitude first. The crosswalk importer sets `highway=crossing`. Convert spreadsheets, PDFs, Thai column names and other coordinate systems to the expected format first. See the [Thai data guide](data/raw/README.md). Check reuse rights and coverage near AU before importing.

The Chiang Mai command calculates median `speed_kmh` for walking and wheelchair travel, including stops. It stores no GPS tracks and does not apply these speeds to AU routes.

Sources include [Bangkok Crosswalk](https://data.go.th/dataset/crosswalk_50), [Flood Risk](https://data.go.th/dataset/flood_risk), [GoodWalk](https://urbandata.theurbanis.com/opendata/gw) and [Inclusive Mobility in Chiang Mai](https://data.mendeley.com/datasets/yfkgwtrmh4/1).

## Store and display snapshots

`--save` replaces the entire snapshot for one campus and source in `.path-data/`. Pass all files for that source together. An import with no valid rows leaves the existing snapshot intact. Each snapshot can contain up to 2,000 features and 8 MB.

For MongoDB, configure `MONGODB_URI` and `MONGODB_DB` locally. Use `--mongo` to write to `pathSnapshots` and set `PATH_DATA_STORE=mongo` for the backend to read it. Keep credentials out of Git.

The map requests `/api/osm?campus=huamak&layer=local` or the equivalent for `suvarnabhumi`. The backend caches results for 60 seconds and returns up to 2,000 points and segments combined per campus. Reopen the route after an update. A nearby feature may belong to a different path. Missing data cannot establish accessibility.

For each feature and profile, `trialPoints` uses the highest score among conditions with sufficient data. Steps without a wheelchair ramp use the separate `possibleWheelchairBlock` flag instead of a zero score. These experimental scores are uncalibrated and do not affect Trust Points or route ranking. Blank fields provide no evidence about darkness, rain or missing seating.
