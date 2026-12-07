param(
  [switch]$Failed,
  [switch]$Blocked,
  [switch]$Dependabot,
  [string]$Org = 'winccoa-tools-pack',
  [string[]]$Repo,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  throw 'GitHub CLI (gh) is required.'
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

$badConclusions = @('FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE')
$rows = @()

foreach ($repoName in $repos) {
  $repoName = $repoName.Trim()
  if (-not $repoName) { continue }

  $fullName = if ($repoName.Contains('/')) { $repoName } else { "$Org/$repoName" }
  $prs = @((& gh pr list -R $fullName --state open --limit 100 --json number,title,url,author,reviewDecision,mergeStateStatus,isDraft,statusCheckRollup | ConvertFrom-Json))

  foreach ($pr in $prs) {
    $author = $pr.author.login
    if ($Dependabot -and $author -ne 'app/dependabot') { continue }

    $failedChecks = @($pr.statusCheckRollup | Where-Object {
      $_.conclusion -in $badConclusions
    } | ForEach-Object { $_.name })

    $blocked = $pr.mergeStateStatus -in @('DIRTY', 'BLOCKED', 'BEHIND') -or
               $pr.reviewDecision -eq 'CHANGES_REQUESTED'

    if ($Failed -and $failedChecks.Count -eq 0) { continue }
    if ($Blocked -and -not $blocked) { continue }

    $rows += [pscustomobject]@{
      repo = $fullName
      number = $pr.number
      title = $pr.title
      author = $author
      state = $pr.mergeStateStatus
      review = $pr.reviewDecision
      failedChecks = ($failedChecks -join ', ')
      url = $pr.url
    }
  }
}

if ($Json) {
  $rows | ConvertTo-Json -Depth 4
  exit 0
}

if ($rows.Count -eq 0) {
  Write-Output 'No matching open pull requests.'
  exit 0
}

$rows | Format-Table repo,number,author,state,review,failedChecks,title -AutoSize
Write-Output "SUMMARY matching=$($rows.Count)"
