# Thai pedestrian data imports

Place source files in `data/raw/` using the filename prefixes below. Run the script from the backend directory.

```powershell
.\scripts\sync-thai-data.ps1
```

The script fetches OpenStreetMap data through Overpass for Hua Mak and Suvarnabhumi. It filters local datasets by campus bounding box (±0.01 degrees), normalizes Thai and English columns and writes intermediate GeoJSON files to `data/prepared/`.

By default, the script saves snapshots in `.path-data/` and also writes to the MongoDB collection `pathSnapshots` when `MONGODB_URI` is configured. Set `PATH_DATA_STORE=mongo` in the backend's local `.env` to serve snapshots from MongoDB. See the [import guide](../../PATH_DATA.md) for validation and replacement rules.

## Input files

| Example filename | Source and coverage | Campus |
| --- | --- | --- |
| `traffy-bangkok.csv` | [Traffy Fondue Bangkok](https://bangkok.traffy.in.th) CSV export or Kaggle's `bangkok_traffy.csv`. Reports cover damaged sidewalks, vendors, obstacles, flooding and lighting. | Hua Mak |
| `crosswalk-bangkok.csv` or `.geojson` | [Bangkok Crosswalk](https://data.go.th/dataset/crosswalk_50) covers 50 districts. | Hua Mak |
| `flood-bangkok.csv` or `.geojson` | Historical flood risk points from [Bangkok Flood Risk](https://data.go.th/dataset/flood_risk) or [BKK Risk Map](https://cpudapp.bangkok.go.th/riskbkk/). | Hua Mak |
| `goodwalk-bangkok.geojson` or `.csv` | [GoodWalk / The Urbanis](https://urbandata.theurbanis.com/) provides walkability, lighting and infrastructure data. | Hua Mak |
| `survey-suvarnabhumi.csv` | Record 20–30 field observations using the [survey template](../survey-template.csv). | Suvarnabhumi |
| `survey-huamak.csv` | Optional field survey using the [same template](../survey-template.csv). | Hua Mak |

## Script options

```powershell
# Save locally without writing to MongoDB.
.\scripts\sync-thai-data.ps1 -LocalOnly

# Skip Overpass and process local inputs.
.\scripts\sync-thai-data.ps1 -SkipOsm

# Include resolved Traffy Fondue tickets for historical analysis.
.\scripts\sync-thai-data.ps1 -IncludeFinishedTraffy
```
