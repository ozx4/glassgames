<#
Draws the Studio Manager's states to PNG files with sample data and no ggd (snapshot mode), one app run per state, and quits
each. It needs a signed-in desktop: from an SSH session, run it as a scheduled task in the user's session (see README.md).

  powershell -NoProfile -ExecutionPolicy Bypass -File snapshots.ps1 -Exe GlassGames.exe -Out C:\shots [-Only name,name] [-Set manage|setup|engine|tabs|all]

The variables are the Mac app's (App.swift): GG_STEP, GG_SIDE, GG_STATE, GG_MANAGE, GG_ENGINE, GG_PLAN, GG_POPOVER.
#>
param(
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][string]$Out,
  [string[]]$Only = @(),
  [string]$Set = 'all'
)
$ErrorActionPreference = 'Continue'
$Only = @($Only | ForEach-Object { $_ -split ',' } | Where-Object { $_ })   # -File passes a comma list as one string
New-Item -ItemType Directory -Force $Out | Out-Null

$setup = [ordered]@{
  'setup-welcome'        = @{ GG_STEP = 'welcome' }
  'setup-side'           = @{ GG_STEP = 'side'; GG_SIDE = 'host' }
  'setup-game'           = @{ GG_STEP = 'game'; GG_SIDE = 'host' }
  'setup-game-github'    = @{ GG_STEP = 'game'; GG_SIDE = 'host'; GG_GAME = 'github' }
  'setup-game-newrepo'   = @{ GG_STEP = 'game'; GG_SIDE = 'host'; GG_GAME = 'github'; GG_REPO = 'new' }
  'setup-invite'         = @{ GG_STEP = 'invite'; GG_SIDE = 'join' }
  'setup-run-waiting'    = @{ GG_STEP = 'run'; GG_SIDE = 'host'; GG_STATE = 'waiting' }
  'setup-run-tools'      = @{ GG_STEP = 'run'; GG_SIDE = 'host'; GG_STATE = 'tools' }
  'setup-run-failed'     = @{ GG_STEP = 'run'; GG_SIDE = 'host'; GG_STATE = 'failed' }
}
$manage = [ordered]@{
  'home-host'            = @{ GG_STEP = 'manage'; GG_MANAGE = 'studio'; GG_STANDUP = '1'; GG_ENGINE = 'pill' }
  'manage-invites'       = @{ GG_STEP = 'manage'; GG_MANAGE = 'invites'; GG_MANAGE_FRESH = '1'; GG_ENGINE = 'pill' }
  'manage-requests'      = @{ GG_STEP = 'manage'; GG_MANAGE = 'requests'; GG_ENGINE = 'pill' }
  'manage-people'        = @{ GG_STEP = 'manage'; GG_MANAGE = 'people'; GG_ENGINE = 'pill' }
  'manage-settings'      = @{ GG_STEP = 'manage'; GG_MANAGE = 'settings'; GG_ENGINE = 'pill' }
  'home-join'            = @{ GG_STEP = 'manage'; GG_SIDE = 'join'; GG_ENGINE = 'pill' }
}
$engine = [ordered]@{
  'pitch'                = @{ GG_STEP = 'manage'; GG_ENGINE = 'pitch'; GG_STANDUP = '1' }
  'panel'                = @{ GG_STEP = 'manage'; GG_ENGINE = 'panel'; GG_STANDUP = '1' }
  'plans'                = @{ GG_STEP = 'manage'; GG_ENGINE = 'plans'; GG_STANDUP = '1' }
  'paying'               = @{ GG_STEP = 'manage'; GG_ENGINE = 'paying'; GG_STANDUP = '1' }
  'finishing'            = @{ GG_STEP = 'manage'; GG_ENGINE = 'finishing'; GG_STANDUP = '1' }
  'done'                 = @{ GG_STEP = 'manage'; GG_ENGINE = 'done'; GG_STANDUP = '1' }
  'done-member'          = @{ GG_STEP = 'manage'; GG_ENGINE = 'done'; GG_PLAN = 'annual'; GG_STANDUP = '1' }
  'done-join'            = @{ GG_STEP = 'manage'; GG_SIDE = 'join'; GG_ENGINE = 'done' }
  'unlocking'            = @{ GG_STEP = 'manage'; GG_ENGINE = 'unlocking'; GG_STANDUP = '1' }
  'unlocked'             = @{ GG_STEP = 'manage'; GG_ENGINE = 'unlocked'; GG_STANDUP = '1' }
  'member'               = @{ GG_STEP = 'manage'; GG_ENGINE = 'member'; GG_STANDUP = '1' }
  'ended'                = @{ GG_STEP = 'manage'; GG_ENGINE = 'ended'; GG_STANDUP = '1' }
  'ended-popover'        = @{ GG_STEP = 'manage'; GG_ENGINE = 'ended'; GG_POPOVER = '1'; GG_STANDUP = '1' }
  'error'                = @{ GG_STEP = 'manage'; GG_ENGINE = 'panel'; GG_ERROR = '1'; GG_STANDUP = '1' }
}
# The Games and Engine tabs (names match the Mac's GG_ENGINE states).
$tabs = [ordered]@{
  'games'                = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought' }
  'games-agent'          = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_AGENT = '1' }
  'games-pending'        = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_ADD = 'working' }
  'games-failed'         = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_ADD = 'access' }
  'games-settings'       = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_SETTINGS = 'my-game' }
  'games-add-folder'     = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'folder' }
  'games-add-github'     = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'ready' }
  'games-add-create'     = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'create' }
  'games-add-signedout'  = @{ GG_STEP = 'manage'; GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'signedout' }
  'engine-notbought'     = @{ GG_STEP = 'manage'; GG_MANAGE = 'engine'; GG_ENGINE = 'notbought' }
  'engine-justbought'    = @{ GG_STEP = 'manage'; GG_MANAGE = 'engine'; GG_ENGINE = 'justbought' }
  'engine-installed'     = @{ GG_STEP = 'manage'; GG_MANAGE = 'engine'; GG_ENGINE = 'installed' }
  'engine-update'        = @{ GG_STEP = 'manage'; GG_MANAGE = 'engine'; GG_ENGINE = 'update' }
  'engine-noagent'       = @{ GG_STEP = 'manage'; GG_MANAGE = 'engine'; GG_ENGINE = 'noagent' }
  'engine-failed'        = @{ GG_STEP = 'manage'; GG_MANAGE = 'engine'; GG_ENGINE = 'failed' }
  'engine-member'        = @{ GG_STEP = 'manage'; GG_MANAGE = 'engine'; GG_ENGINE = 'member' }
  'engine-ended'         = @{ GG_STEP = 'manage'; GG_MANAGE = 'engine'; GG_ENGINE = 'ended' }
  'engine-join'          = @{ GG_STEP = 'manage'; GG_SIDE = 'join'; GG_MANAGE = 'engine'; GG_ENGINE = 'installed' }
}
$all = [ordered]@{}
if ($Set -in 'tabs', 'all')   { $tabs.GetEnumerator()   | ForEach-Object { $all[$_.Key] = $_.Value } }
if ($Set -in 'setup', 'all')  { $setup.GetEnumerator()  | ForEach-Object { $all[$_.Key] = $_.Value } }
if ($Set -in 'manage', 'all') { $manage.GetEnumerator() | ForEach-Object { $all[$_.Key] = $_.Value } }
if ($Set -in 'engine', 'all') { $engine.GetEnumerator() | ForEach-Object { $all[$_.Key] = $_.Value } }

$names = 'GG_SNAPSHOT','GG_FAKE','GG_STEP','GG_SIDE','GG_STATE','GG_MANAGE','GG_MANAGE_FRESH','GG_ENGINE','GG_PLAN','GG_POPOVER','GG_STANDUP','GG_ERROR','GG_GAME','GG_REPO','GG_AGENT','GG_GAMES_DIR','GG_GAME_SETTINGS','GG_GAME_ADD','GG_GH','GG_ADD','GG_INSTALLED','GG_DATA_DIR','GG_LICENSE_FILE','GG_MEMBERSHIP_FILE'
foreach ($name in $all.Keys) {
  if ($Only.Count -gt 0 -and $Only -notcontains $name) { continue }
  foreach ($n in $names) { Remove-Item "Env:$n" -ErrorAction SilentlyContinue }
  $env:GG_SNAPSHOT = Join-Path $Out "$name.png"
  $env:GG_FAKE = '1'
  $env:GG_DATA_DIR = Join-Path $env:TEMP 'gg-snapshot-data'
  foreach ($kv in $all[$name].GetEnumerator()) { Set-Item "Env:$($kv.Key)" $kv.Value }
  Remove-Item $env:GG_SNAPSHOT -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath $Exe -PassThru -RedirectStandardError (Join-Path $Out "$name.err") -RedirectStandardOutput (Join-Path $Out "$name.out")
  if (-not $p.WaitForExit(45000)) { Stop-Process -Id $p.Id -Force; "$name : timed out" } else { "$name : exit $($p.ExitCode)" }
}
foreach ($n in $names) { Remove-Item "Env:$n" -ErrorAction SilentlyContinue }
