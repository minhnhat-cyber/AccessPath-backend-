param(
  [switch]$SkipOsm,
  [switch]$LocalOnly,
  [switch]$MongoOnly,
  [switch]$IncludeFinishedTraffy
)

$ErrorActionPreference = 'Stop'
$BackendRoot = Split-Path -Parent $PSScriptRoot
Set-Location $BackendRoot

# Load .env into current process environment without printing secrets
$EnvFile = Join-Path $BackendRoot '.env'
if (Test-Path $EnvFile) {
  Get-Content $EnvFile | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith('#')) { return }
    $idx = $line.IndexOf('=')
    if ($idx -lt 1) { return }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
    if ($k -and -not [Environment]::GetEnvironmentVariable($k, 'Process')) {
      [Environment]::SetEnvironmentVariable($k, $v, 'Process')
    }
  }
}

$HasMongo = [bool][Environment]::GetEnvironmentVariable('MONGODB_URI', 'Process')
$ImportFlags = @()
if (-not $MongoOnly) { $ImportFlags += '--save' }
if (-not $LocalOnly -and $HasMongo) { $ImportFlags += '--mongo' }
if (-not $ImportFlags.Count) {
  throw 'MongoOnly was requested, but MONGODB_URI is not configured in .env or environment.'
}

Write-Host "AccessPath Thai Data Sync" -ForegroundColor Cyan
Write-Host "Targets: $($ImportFlags -join ', ')"
if (-not $HasMongo -and -not $LocalOnly) {
  Write-Host "Note: MONGODB_URI not found -> saving to .path-data only." -ForegroundColor Yellow
}

$Campuses = @('huamak', 'suvarnabhumi')
$RawDir = Join-Path $BackendRoot 'data\raw'
$PreparedDir = Join-Path $BackendRoot 'data\prepared'
New-Item -ItemType Directory -Force -Path $RawDir | Out-Null
New-Item -ItemType Directory -Force -Path $PreparedDir | Out-Null

# 1. Pull OSM Overpass for both campuses
if (-not $SkipOsm) {
  foreach ($campus in $Campuses) {
    Write-Host "`n[OSM] Pulling Overpass data for $campus..." -ForegroundColor Green
    & node scripts/import-paths.mjs $campus osm @ImportFlags
    if ($LASTEXITCODE -ne 0) {
      Write-Host "[OSM] Failed for $campus (check internet / Overpass status)." -ForegroundColor Yellow
    }
  }
}

# 2. Convert & import raw Thai datasets placed in data/raw/
$Rules = @(
  @{ Pattern = 'traffy*.csv'; Preset = 'traffy'; Source = 'riskpoint' },
  @{ Pattern = 'crosswalk*.*'; Preset = 'crosswalk'; Source = 'crosswalk' },
  @{ Pattern = 'flood*.*'; Preset = 'flood'; Source = 'flood' },
  @{ Pattern = 'goodwalk*.*'; Preset = 'goodwalk'; Source = 'goodwalk' }
)

foreach ($rule in $Rules) {
  $files = Get-ChildItem -Path $RawDir -Filter $rule.Pattern -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Extension -match '^\.(csv|json|geojson)$' }
  if (-not $files) { continue }

  foreach ($campus in $Campuses) {
    $preparedFiles = @()
    foreach ($f in $files) {
      $outPath = Join-Path $PreparedDir ("$campus-$($rule.Preset)-$($f.BaseName).geojson")
      $prepArgs = @('scripts/prepare-thai-data.mjs', $campus, $rule.Preset, $f.FullName, '--out', $outPath)
      if ($rule.Preset -eq 'traffy' -and $IncludeFinishedTraffy) {
        $prepArgs += '--include-finished'
      }
      Write-Host "`n[$($rule.Preset)] Preparing $($f.Name) for $campus..." -ForegroundColor Green
      & node @prepArgs
      if ($LASTEXITCODE -eq 0 -and (Test-Path $outPath)) {
        $preparedFiles += $outPath
      } else {
        Write-Host "[$($rule.Preset)] No usable records for $campus in $($f.Name) (skipped)." -ForegroundColor DarkYellow
      }
    }

    if ($preparedFiles.Count -gt 0) {
      Write-Host "[$($rule.Source)] Importing $($preparedFiles.Count) prepared file(s) for $campus..." -ForegroundColor Cyan
      & node scripts/import-paths.mjs $campus $rule.Source @preparedFiles @ImportFlags
      if ($LASTEXITCODE -ne 0) {
        Write-Host "[$($rule.Source)] Import failed for $campus." -ForegroundColor Red
      }
    }
  }
}

# 3. Direct campus survey CSV files (survey-huamak.csv, survey-suvarnabhumi.csv)
foreach ($campus in $Campuses) {
  $surveyPath = Join-Path $RawDir "survey-$campus.csv"
  if (Test-Path $surveyPath) {
    Write-Host "`n[survey] Importing $surveyPath for $campus..." -ForegroundColor Cyan
    & node scripts/import-paths.mjs $campus survey $surveyPath @ImportFlags
  }
}

Write-Host "`nDone. Set PATH_DATA_STORE=mongo in .env to serve from MongoDB, or leave unset to read .path-data." -ForegroundColor Green
