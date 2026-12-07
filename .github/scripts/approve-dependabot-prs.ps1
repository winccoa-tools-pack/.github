param(
  [switch]$Approve,
  [switch]$DryRun,
  [string]$Org = 'winccoa-tools-pack',
  [string[]]$Repo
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

$total = 0
$approved = 0
$skipped = 0
$failed = 0

foreach ($repoName in $repos) {
  $repoName = $repoName.Trim()
  if (-not $repoName) { continue }

  $fullName = if ($repoName.Contains('/')) { $repoName } else { "$Org/$repoName" }
  $prs = @((& gh pr list -R $fullName --state open --limit 100 --json number,title,url,reviewDecision,isDraft,author | ConvertFrom-Json) | Where-Object { $_.author.login -eq 'app/dependabot' })

  foreach ($pr in $prs) {
    $total++
    $number = $pr.number

    if ($pr.reviewDecision -eq 'APPROVED') {
      $skipped++
      continue
    }
    if ($pr.isDraft) {
      $skipped++
      continue
    }

    if (-not $Approve -or $DryRun) {
      Write-Output "DRY-RUN $fullName#$number $($pr.title)"
      continue
    }

    try {
      & gh pr review $number -R $fullName --approve 2>&1 | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'gh pr review failed' }
      $approved++
      Write-Output "APPROVED $fullName#$number $($pr.title)"
    } catch {
      $failed++
      Write-Error "FAILED $fullName#$number $($_.Exception.Message)"
    }
  }
}

Write-Output "SUMMARY open=$total approved=$approved skipped=$skipped failed=$failed dry-run=$(-not $Approve -or $DryRun)"
if ($failed -gt 0) { exit 1 }
