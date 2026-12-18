$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '..\scripts\cleanup-obsolete-dependabot-prs.ps1'
$global:message = "The dependabot.yml entry that created this PR has been deleted so this PR can't be recreated. Please close the PR so Dependabot can create a new one with the current dependabot.yml."
$global:mutations = @()
$global:prReads = 0
$global:becomesClosed = $false
$global:spoof = $false
$global:incomplete = $false

function global:gh {
  $global:LASTEXITCODE = 0
  $arguments = @($args)
  if ($arguments[0] -eq 'api' -and $arguments[1] -like 'search/issues*') {
    return (@{ total_count = 2; incomplete_results = $global:incomplete; items = @(
      @{ number = 1; title = 'Bot PR'; html_url = 'https://github.com/winccoa-tools-pack/demo/pull/1'; repository_url = 'https://api.github.com/repos/winccoa-tools-pack/demo' },
      @{ number = 2; title = 'Human PR'; html_url = 'https://github.com/winccoa-tools-pack/demo/pull/2'; repository_url = 'https://api.github.com/repos/winccoa-tools-pack/demo' }
    ) } | ConvertTo-Json -Depth 8 -Compress)
  }
  if ($arguments[0] -eq 'api' -and $arguments[1] -match '/pulls/(\d+)$') {
    $number = $Matches[1]
    if ($number -eq '1') { $global:prReads++ }
    $state = if ($number -eq '1' -and $global:becomesClosed -and $global:prReads -gt 1) { 'closed' } else { 'open' }
    $author = if ($number -eq '1') { 'dependabot[bot]' } else { 'human' }
    return (@{ state = $state; user = @{ login = $author } } | ConvertTo-Json -Compress)
  }
  if ($arguments[0] -eq 'api' -and $arguments[1] -like '*/comments?*') {
    $author = if ($global:spoof) { 'human' } else { 'dependabot[bot]' }
    return (ConvertTo-Json -InputObject @(@{ user = @{ login = $author }; body = $global:message }) -Depth 5 -Compress)
  }
  if ($arguments[0] -eq 'label' -and $arguments[1] -eq 'list') { return '[]' }
  if ($arguments[0] -eq 'pr' -or ($arguments[0] -eq 'label' -and $arguments[1] -eq 'create')) {
    $global:mutations += ($arguments -join ' ')
    return
  }
  throw "Unexpected gh invocation: $($arguments -join ' ')"
}

try {
  $out = @(& $script --dry-run)
  if (($out -join "`n") -notmatch 'DRY-RUN CLOSE .*pull/1' -or $global:mutations.Count -ne 0) { throw 'Dry-run failed' }

  $global:prReads = 0
  $out = @(& $script --apply)
  if ($global:mutations.Count -ne 1 -or $global:mutations[0] -notmatch '^pr close 1 ') { throw 'Apply closed the wrong PR' }

  $global:mutations = @()
  $global:prReads = 0
  $global:becomesClosed = $true
  $out = @(& $script --apply)
  if ($global:mutations.Count -ne 0) { throw 'Changed PR was not rechecked' }

  $global:becomesClosed = $false
  $global:prReads = 0
  $out = @(& $script --label --aply)
  if ($global:mutations.Count -ne 2 -or $global:mutations[0] -notmatch '^label create ' -or $global:mutations[1] -notmatch '^pr edit 1 ') { throw 'Label apply failed' }

  $global:mutations = @()
  $global:spoof = $true
  $out = @(& $script --apply)
  if ($global:mutations.Count -ne 0) { throw 'Human comment was trusted' }
  $global:spoof = $false
  $global:incomplete = $true
  try { & $script --apply; throw 'Incomplete search was accepted' }
  catch { if ($_.Exception.Message -notmatch 'incomplete results') { throw } }
  if ($global:mutations.Count -ne 0) { throw 'Incomplete search made changes' }

  try { & $script --dry-run --apply; throw 'Conflicting flags were accepted' }
  catch { if ($_.Exception.Message -notmatch 'Choose either dry-run or apply') { throw } }
  Write-Output 'All cleanup script tests passed.'
} finally {
  Remove-Item function:\gh
}
