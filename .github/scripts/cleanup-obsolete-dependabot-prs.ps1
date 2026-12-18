[CmdletBinding(PositionalBinding = $false)]
param(
  [switch]$Apply,
  [switch]$DryRun,
  [switch]$Label,
  [string]$Org = 'winccoa-tools-pack',
  [string]$Repo,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Extra
)

$ErrorActionPreference = 'Stop'
foreach ($arg in $Extra) {
  switch ($arg) {
    '--dry-run' { $DryRun = $true }
    '--apply' { $Apply = $true }
    '--aply' { $Apply = $true }
    '--label' { $Label = $true }
    default { throw "Unknown argument: $arg" }
  }
}
if ($Apply -and $DryRun) { throw 'Choose either dry-run or apply, not both.' }
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw 'GitHub CLI (gh) is required.' }
if ($Org -notmatch '^[A-Za-z0-9-]+$') { throw 'Invalid organization name.' }
if ($Repo -and $Repo -notmatch '^[A-Za-z0-9_.-]+$') { throw 'Repo must be a repository name, not owner/repo.' }

$message = "The dependabot.yml entry that created this PR has been deleted so this PR can't be recreated. Please close the PR so Dependabot can create a new one with the current dependabot.yml."
$labelName = 'dependabot/config-entry-deleted'
$search = "org:$Org is:pr is:open `"The dependabot.yml entry that created this PR`""
if ($Repo) { $search += " repo:$Org/$Repo" }
$query = [uri]::EscapeDataString($search)

function Get-GhJson {
  param([string[]]$Arguments)
  $result = & gh @Arguments
  if ($LASTEXITCODE -ne 0) { throw "GitHub CLI failed: gh $($Arguments -join ' ')" }
  return ($result | ConvertFrom-Json)
}

function Test-Match {
  param([string]$FullRepo, [int]$Number)
  $pr = Get-GhJson -Arguments @('api', "repos/$FullRepo/pulls/$Number")
  if ($pr.state -ne 'open' -or $pr.user.login -ne 'dependabot[bot]') { return $false }
  $page = 1
  do {
    $comments = @(Get-GhJson -Arguments @('api', "repos/$FullRepo/issues/$Number/comments?per_page=100&page=$page"))
    foreach ($comment in $comments) {
      if ($comment.user.login -eq 'dependabot[bot]' -and $null -ne $comment.body -and $comment.body.Contains($message)) { return $true }
    }
    $page++
  } while ($comments.Count -eq 100)
  return $false
}

$page = 1
$candidates = @()
do {
  $result = Get-GhJson -Arguments @('api', "search/issues?q=$query&per_page=100&page=$page")
  if ($result.incomplete_results) { throw 'GitHub search returned incomplete results; no changes made.' }
  if ($result.total_count -gt 1000) { throw 'GitHub search exceeded 1,000 results; narrow the search using -Repo.' }
  foreach ($item in $result.items) {
    $fullRepo = $item.repository_url -replace '^https://api\.github\.com/repos/', ''
    if ($fullRepo -notmatch "^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$" -or -not $fullRepo.StartsWith("$Org/", [StringComparison]::OrdinalIgnoreCase)) {
      throw "Unexpected repository URL: $($item.repository_url)"
    }
    if (Test-Match $fullRepo $item.number) {
      $candidates += [pscustomobject]@{ Repo = $fullRepo; Number = $item.number; Title = $item.title; Url = $item.html_url }
    }
  }
  $page++
} while ($result.items.Count -eq 100 -and $page -le 10)

foreach ($match in $candidates) {
  $action = if ($Label) { 'LABEL' } else { 'CLOSE' }
  if (-not $Apply) {
    Write-Output "DRY-RUN $action $($match.Url) $($match.Title)"
    continue
  }
  if (-not (Test-Match $match.Repo $match.Number)) {
    Write-Warning "Skipped $($match.Url): PR or Dependabot comment no longer matches."
    continue
  }
  if ($Label) {
    $labels = @(Get-GhJson -Arguments @('label', 'list', '--repo', $match.Repo, '--limit', '1000', '--json', 'name'))
    if (-not @($labels | Where-Object { $_.name -eq $labelName }).Count) {
      & gh label create $labelName --repo $match.Repo --color 'd93f0b' --description 'Dependabot cannot recreate this PR because its configuration entry was deleted.'
      if ($LASTEXITCODE -ne 0) { throw "Could not create label in $($match.Repo)" }
    }
    & gh pr edit $match.Number --repo $match.Repo --add-label $labelName
  } else {
    & gh pr close $match.Number --repo $match.Repo
  }
  if ($LASTEXITCODE -ne 0) { throw "$action failed for $($match.Url)" }
  Write-Output "$action $($match.Url) $($match.Title)"
}
Write-Output "SUMMARY matching=$($candidates.Count) mode=$(if ($Apply) { 'apply' } else { 'dry-run' }) action=$(if ($Label) { 'label' } else { 'close' })"
Write-Output 'Note: results depend on GitHub search indexing and account access.'
