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

# The review gallery (-Set gallery): one entry per screenshot of the 0.3.0 Windows review, same numbers and names. 'Home' states are the
# host's Manage window at its default size.
$home_ = @{ GG_STEP = 'manage'; GG_ENGINE = 'pill' }
function G([hashtable]$extra) { $h = @{}; $home_.GetEnumerator() | ForEach-Object { $h[$_.Key] = $_.Value }; $extra.GetEnumerator() | ForEach-Object { $h[$_.Key] = $_.Value }; $h }
$gallery = [ordered]@{
  '01-setup-welcome'                = @{ GG_STEP = 'welcome' }
  '02-setup-side'                   = @{ GG_STEP = 'side'; GG_SIDE = 'host' }
  '03-setup-game'                   = @{ GG_STEP = 'game'; GG_SIDE = 'host' }
  '04-setup-game-github'            = @{ GG_STEP = 'game'; GG_SIDE = 'host'; GG_GAME = 'github' }
  '05-setup-game-newrepo'           = @{ GG_STEP = 'game'; GG_SIDE = 'host'; GG_GAME = 'github'; GG_REPO = 'new' }
  '06-setup-invite-join'            = @{ GG_STEP = 'invite'; GG_SIDE = 'join' }
  '07-setup-run-waiting'            = @{ GG_STEP = 'run'; GG_SIDE = 'host'; GG_STATE = 'waiting' }
  '08-setup-run-tools'              = @{ GG_STEP = 'run'; GG_SIDE = 'host'; GG_STATE = 'tools' }
  '09-setup-run-failed'             = @{ GG_STEP = 'run'; GG_SIDE = 'host'; GG_STATE = 'failed' }
  '10-home-studio'                  = G @{ GG_MANAGE = 'studio'; GG_STANDUP = '1' }
  '11-home-games'                   = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought' }
  '12-home-engine-notbought'        = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'notbought' }
  '13-home-invites'                 = G @{ GG_MANAGE = 'invites'; GG_MANAGE_FRESH = '1' }
  '14-home-requests'                = G @{ GG_MANAGE = 'requests' }
  '15-home-people'                  = G @{ GG_MANAGE = 'people' }
  '16-home-settings'                = G @{ GG_MANAGE = 'settings' }
  '17-home-joined-member-view'      = G @{ GG_SIDE = 'join' }
  '18-home-studio-narrow'           = G @{ GG_MANAGE = 'studio'; GG_STANDUP = '1'; GG_SIZE = '760x598' }
  '19-home-studio-wide'             = G @{ GG_MANAGE = 'studio'; GG_STANDUP = '1'; GG_SIZE = '1084x858' }
  '20-home-games-narrow'            = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_SIZE = '760x598' }
  '21-home-engine-installed-wide'   = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'installed'; GG_SIZE = '1084x858' }
  '22-games-agent-card'             = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_AGENT = '1' }
  '23-games-add-pending'            = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_ADD = 'working' }
  '24-games-add-failed-access'      = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_ADD = 'access' }
  '25-games-add-failed-taken'       = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_ADD = 'taken' }
  '26-games-game-settings'          = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_SETTINGS = 'my-game' }
  '27-games-add-folder'             = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'folder' }
  '28-games-add-new-local'          = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'new' }
  '29-games-add-github-ready'       = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'ready' }
  '30-games-add-github-create'      = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'create' }
  '31-games-add-github-signedout'   = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'signedout' }
  '32-games-add-github-fetching'    = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'fetching' }
  '33-games-add-github-signingin'   = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'signingin' }
  '34-games-add-github-missing'     = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'missing' }
  '35-engine-justbought-installing' = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'justbought' }
  '36-engine-installed'             = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'installed' }
  '37-engine-update-available'      = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'update' }
  '38-engine-no-agent'              = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'noagent' }
  '39-engine-failed'                = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'failed' }
  '40-engine-member'                = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'member' }
  '41-engine-member-not-installed'  = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'member'; GG_INSTALLED = '0' }
  '42-engine-ended'                 = G @{ GG_MANAGE = 'engine'; GG_ENGINE = 'ended' }
  '43-engine-joined'                = G @{ GG_SIDE = 'join'; GG_MANAGE = 'engine'; GG_ENGINE = 'installed' }
  '44-purchase-pitch'               = G @{ GG_ENGINE = 'pitch' }
  '45-purchase-panel-engine'        = G @{ GG_ENGINE = 'panel' }
  '46-purchase-panel-plans-annual'  = G @{ GG_ENGINE = 'plans' }
  '47-purchase-paying'              = G @{ GG_ENGINE = 'paying' }
  '48-purchase-finishing'           = G @{ GG_ENGINE = 'finishing' }
  '49-purchase-done-engine'         = G @{ GG_ENGINE = 'done' }
  '50-purchase-done-member'         = G @{ GG_ENGINE = 'done'; GG_PLAN = 'annual' }
  '51-purchase-done-joined'         = G @{ GG_SIDE = 'join'; GG_ENGINE = 'done' }
  '52-purchase-unlocking'           = G @{ GG_ENGINE = 'unlocking' }
  '53-purchase-unlocked'            = G @{ GG_ENGINE = 'unlocked' }
  '54-purchase-paste-key-error'     = G @{ GG_ENGINE = 'panel'; GG_PASTE = '1' }
  '55-purchase-error'               = G @{ GG_ENGINE = 'panel'; GG_ERROR = '1' }
  '56-sidebar-pill'                 = G @{ GG_ENGINE = 'pill' }
  '57-sidebar-pill-member-badge'    = G @{ GG_ENGINE = 'member' }
  '58-sidebar-ended-popover'        = G @{ GG_ENGINE = 'ended'; GG_POPOVER = '1' }
  '59-sidebar-ended'                = G @{ GG_ENGINE = 'ended' }
  '60-update-banner-available'      = G @{ GG_ENGINE = 'notbought'; GG_UPDATE = 'available' }
  '61-update-banner-notes'          = G @{ GG_ENGINE = 'notbought'; GG_UPDATE = 'notes' }
  '62-update-banner-working'        = G @{ GG_ENGINE = 'notbought'; GG_UPDATE = 'working' }
  '63-update-banner-failed'         = G @{ GG_ENGINE = 'notbought'; GG_UPDATE = 'failed' }
  '64-update-settings-available'    = G @{ GG_MANAGE = 'settings'; GG_UPDATE = 'available'; GG_UPDATE_AUTO = 'on' }
  '65-update-banner-narrow'         = G @{ GG_ENGINE = 'notbought'; GG_UPDATE = 'available'; GG_SIZE = '760x598' }
  # Not in the 0.3.0 gallery: the extra views that prove the fixes (a short window, a long tab scrolled to its foot).
  'x1-games-short-window'           = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_ADD = 'access'; GG_SIZE = '620x560' }
  'x2-games-failed-scrolled'        = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_ADD = 'access'; GG_SCROLL = 'end' }
  'x3-add-github-short-window'      = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'ready'; GG_SIZE = '620x560' }
  'x4-add-create-short-window'      = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'github'; GG_GH = 'create'; GG_SIZE = '620x560' }
  'x5-add-folder-short-window'      = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_ADD = 'folder'; GG_SIZE = '620x560' }
  'x6-game-settings-short-window'   = G @{ GG_MANAGE = 'games'; GG_ENGINE = 'notbought'; GG_GAME_SETTINGS = 'my-game'; GG_SIZE = '620x560' }
  'x7-purchase-panel-short-window'  = G @{ GG_ENGINE = 'panel'; GG_PASTE = '1'; GG_SIZE = '620x560' }
  'x8-setup-github-short-window'    = @{ GG_STEP = 'game'; GG_SIDE = 'host'; GG_GAME = 'github'; GG_SIZE = '620x640' }
}
$all = [ordered]@{}
if ($Set -in 'gallery')        { $gallery.GetEnumerator() | ForEach-Object { $all[$_.Key] = $_.Value } }
if ($Set -in 'tabs', 'all')   { $tabs.GetEnumerator()   | ForEach-Object { $all[$_.Key] = $_.Value } }
if ($Set -in 'setup', 'all')  { $setup.GetEnumerator()  | ForEach-Object { $all[$_.Key] = $_.Value } }
if ($Set -in 'manage', 'all') { $manage.GetEnumerator() | ForEach-Object { $all[$_.Key] = $_.Value } }
if ($Set -in 'engine', 'all') { $engine.GetEnumerator() | ForEach-Object { $all[$_.Key] = $_.Value } }

$names = 'GG_SNAPSHOT','GG_FAKE','GG_STEP','GG_SIDE','GG_STATE','GG_MANAGE','GG_MANAGE_FRESH','GG_ENGINE','GG_PLAN','GG_POPOVER','GG_STANDUP','GG_ERROR','GG_GAME','GG_REPO','GG_AGENT','GG_GAMES_DIR','GG_GAME_SETTINGS','GG_GAME_ADD','GG_GH','GG_ADD','GG_INSTALLED','GG_DATA_DIR','GG_LICENSE_FILE','GG_MEMBERSHIP_FILE','GG_UPDATE','GG_UPDATE_CHECK','GG_UPDATE_AUTO','GG_SIZE','GG_PASTE','GG_SCROLL','GG_DELAY','GG_HOME','GG_LOCAL','GG_WEB_PROBE'
foreach ($name in $all.Keys) {
  if ($Only.Count -gt 0 -and $Only -notcontains $name) { continue }
  foreach ($n in $names) { Remove-Item "Env:$n" -ErrorAction SilentlyContinue }
  $env:GG_SNAPSHOT = Join-Path $Out "$name.png"
  $env:GG_FAKE = '1'
  $env:GG_DATA_DIR = Join-Path $env:TEMP 'gg-snapshot-data'
  foreach ($kv in $all[$name].GetEnumerator()) { Set-Item "Env:$($kv.Key)" $kv.Value }
  Remove-Item $env:GG_SNAPSHOT -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath $Exe -PassThru -RedirectStandardError (Join-Path $Out "$name.err") -RedirectStandardOutput (Join-Path $Out "$name.out")
  $null = $p.Handle   # keeps the exit code readable after the process ends
  if (-not $p.WaitForExit(45000)) { Stop-Process -Id $p.Id -Force; "$name : timed out" }
  elseif (-not (Test-Path $env:GG_SNAPSHOT)) { "$name : FAILED, exit $($p.ExitCode), no picture" }
  else { "$name : exit $($p.ExitCode)" }
}
foreach ($n in $names) { Remove-Item "Env:$n" -ErrorAction SilentlyContinue }
