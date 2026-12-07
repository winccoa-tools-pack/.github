param(
  [switch]$Apply,
  [switch]$DryRun,
  [string]$Org = 'winccoa-tools-pack',
  [string[]]$Repo,
  [string]$Branch = 'feature/style-fix-develop',
  [string]$TempRoot = 'C:\ws\_tmp-style-fix'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  throw 'GitHub CLI (gh) is required.'
}
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw 'git is required.'
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw 'npm is required.'
}

& gh auth status 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw 'Run gh auth login before using this script.'
}

if ($Repo.Count -eq 0) {
  $repos = @((& gh repo list $Org --limit 100 --no-archived --json name | ConvertFrom-Json).name)
} else {
  $repos = $Repo
}

if (-not $Apply -or $DryRun) {
  $Apply = $false
}

New-Item -ItemType Directory -Force $TempRoot | Out-Null
$label = 'merge-in-3-days-without-review'
$summary = [ordered]@{
  repos = 0
  runnable = 0
  skipped = 0
  changed = 0
  prs = 0
  failed = 0
}

foreach ($repoName in $repos) {
  $repoName = $repoName.Trim()
  if (-not $repoName) { continue }
  $fullName = if ($repoName.Contains('/')) { $repoName } else { "$Org/$repoName" }
  $summary.repos++

  $rawPackage = ''
  try {
    $rawPackage = & gh api -H 'Accept: application/vnd.github.raw' "repos/$fullName/contents/package.json?ref=develop" 2>$null | Out-String
  } catch {
    $rawPackage = ''
  }
  if ($LASTEXITCODE -ne 0 -or -not $rawPackage.Trim()) {
    Write-Output "SKIP $fullName no package.json on develop"
    $summary.skipped++
    continue
  }

  try {
    $package = $rawPackage | ConvertFrom-Json
  } catch {
    Write-Output "SKIP $fullName package.json is not valid JSON"
    $summary.skipped++
    continue
  }

  $scripts = @($package.scripts.PSObject.Properties.Name)
  $styleCommand = $null
  $styleCheckCommand = $null

  if ($scripts -contains 'style-fix') {
    $styleCommand = 'npm run style-fix'
  } elseif ($scripts -contains 'lint:fix' -and $scripts -contains 'format') {
    $styleCommand = 'npm run lint:fix'
  } elseif ($scripts -contains 'lint:fix') {
    $styleCommand = 'npm run lint:fix'
  } elseif ($scripts -contains 'format:fix') {
    $styleCommand = 'npm run format:fix'
  } elseif ($scripts -contains 'format') {
    $styleCommand = 'npm run format'
  }

  if ($scripts -contains 'style-check') {
    $styleCheckCommand = 'npm run style-check'
  } elseif ($scripts -contains 'format:check' -and $scripts -contains 'lint') {
    $styleCheckCommand = 'npm run lint && npm run format:check'
  } elseif ($scripts -contains 'format:check') {
    $styleCheckCommand = 'npm run format:check'
  } elseif ($scripts -contains 'lint') {
    $styleCheckCommand = 'npm run lint'
  }

  if (-not $styleCommand) {
    Write-Output "SKIP $fullName no style-fix command"
    $summary.skipped++
    continue
  }

  $summary.runnable++
  if (-not $Apply) {
    Write-Output "DRY-RUN $fullName fix=$styleCommand check=$styleCheckCommand"
    continue
  }

  $dir = Join-Path $TempRoot ($fullName.Replace('/', '_'))
  if (Test-Path $dir) { Remove-Item $dir -Recurse -Force }

  try {
    gh repo clone $fullName $dir 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'gh repo clone failed' }

    git -C $dir fetch -q origin 2>&1 | Out-Null
    git -C $dir reset -q --hard 2>&1 | Out-Null
    git -C $dir clean -fdq 2>&1 | Out-Null
    git -C $dir checkout -q -B $Branch origin/develop 2>&1 | Out-Null

    if (Test-Path (Join-Path $dir 'package-lock.json')) {
      npm --prefix $dir ci --ignore-scripts --no-audit --no-fund 2>&1 | Out-Null
    } else {
      npm --prefix $dir install --ignore-scripts --no-audit --no-fund 2>&1 | Out-Null
    }
    if ($LASTEXITCODE -ne 0) { throw 'npm dependency install failed' }

    Push-Location $dir
    try {
      Invoke-Expression $styleCommand
      if ($LASTEXITCODE -ne 0) { throw "fix command failed: $styleCommand" }

      if ($styleCommand -ne 'npm run style-fix') {
        if ($scripts -contains 'lint:fix' -and $scripts -contains 'format') {
          npm run format
          if ($LASTEXITCODE -ne 0) { throw 'npm run format failed' }
        }
        if ($scripts -contains 'lint:md:fix') {
          npm run lint:md:fix
          if ($LASTEXITCODE -ne 0) { throw 'npm run lint:md:fix failed' }
        }
        if ($scripts -contains 'format:md') {
          npm run format:md
          if ($LASTEXITCODE -ne 0) { throw 'npm run format:md failed' }
        }
      }
    } finally {
      Pop-Location
    }

    $changes = git -C $dir status --porcelain
    if (-not $changes) {
      Write-Output "NO-CHANGE $fullName"
      $summary.skipped++
      continue
    }

    $summary.changed++

    if ($styleCheckCommand) {
      Push-Location $dir
      try {
        Invoke-Expression $styleCheckCommand
        if ($LASTEXITCODE -ne 0) { throw "style check failed: $styleCheckCommand" }
      } finally {
        Pop-Location
      }
    }

    git -C $dir add -A 2>&1 | Out-Null
    git -C $dir diff --cached --check 2>&1 | Out-Null
    git -C $dir commit -q -m 'chore(style): apply repository style fixes' 2>&1 | Out-Null
    git -C $dir push -q -u --force-with-lease origin $Branch 2>&1 | Out-Null

    $existing = gh pr list -R $fullName --head $Branch --state open --json number --jq '.[0].number' 2>$null
    if (-not $existing) {
      $body = "Applies the repository's existing npm style fixes on `develop`.`n`n- Fix command: `$styleCommand``n- Validation: `$styleCheckCommand``n- The PR is labeled `merge-in-3-days-without-review` for the org's semi-automatic 3-day workflow.`n`nThis PR contains formatting/lint changes only."
      $prUrl = gh pr create -R $fullName --base develop --head $Branch --title 'chore(style): apply repository style fixes' --body $body 2>&1 | Select-Object -Last 1
      if ($prUrl -match '/pull/(\d+)') { $existing = $Matches[1] }
    }

    if ($existing) {
      gh label view $label -R $fullName 2>&1 | Out-Null
      if ($LASTEXITCODE -ne 0) {
        gh label create $label -R $fullName --description 'Allow merge after a three-day review countdown' --color 'F9D0C4' 2>&1 | Out-Null
      }
      gh pr edit $existing -R $fullName --add-label $label 2>&1 | Out-Null
      Write-Output "PR $fullName#$existing label=$label"
      $summary.prs++
    }
  } catch {
    $summary.failed++
    Write-Error "FAILED $fullName $($_.Exception.Message)"
  }
}

Write-Output "SUMMARY repos=$($summary.repos) runnable=$($summary.runnable) changed=$($summary.changed) prs=$($summary.prs) skipped=$($summary.skipped) failed=$($summary.failed) dry-run=$(-not $Apply)"
if ($summary.failed -gt 0) { exit 1 }
