param([ValidatePattern('^[a-zA-Z0-9._-]+$')][string]$Revision = 'main')

$ErrorActionPreference = 'Stop'

function Install-RequiredTool([string]$PackageId) {
    if (-not (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
        throw "WinGet is required to install $PackageId. Install App Installer from the Microsoft Store and run this command again."
    }

    & winget.exe install --exact --id $PackageId --source winget
    if ($LASTEXITCODE -ne 0) { throw "WinGet could not install $PackageId." }

    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machinePath;$userPath;" + $env:Path
}

function Test-NodeVersion {
    if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) { return $false }
    $major = & node.exe -p "process.versions.node.split('.')[0]"
    return ($LASTEXITCODE -eq 0 -and [int]$major -ge 24)
}

if (-not (Test-NodeVersion) -or -not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    Install-RequiredTool 'OpenJS.NodeJS.LTS'
}
if (-not (Test-NodeVersion)) { throw 'Select Node.js 24 or newer and run the installer again.' }
if (-not (Get-Command gh.exe -ErrorAction SilentlyContinue)) { Install-RequiredTool 'GitHub.cli' }
if (-not (Get-Command gh.exe -ErrorAction SilentlyContinue)) { throw 'GitHub CLI was not found on PATH.' }

$archive = "https://codeload.github.com/SerTimBerrners-Lee/work-analysis/tar.gz/$Revision"
& npm.cmd install --global $archive
if ($LASTEXITCODE -ne 0) { throw 'Could not install work-analysis.' }

$prefix = (& npm.cmd prefix --global).Trim()
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $prefix 'work-analysis.cmd'))) {
    throw 'The work-analysis command was not found in the global npm directory.'
}
if (($env:Path -split ';') -notcontains $prefix) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    if (([Environment]::ExpandEnvironmentVariables("$machinePath;$userPath") -split ';') -notcontains $prefix) {
        [Environment]::SetEnvironmentVariable('Path', ("$userPath;$prefix").TrimStart(';'), 'User')
    }
    $env:Path += ";$prefix"
}
Write-Host 'Installed. Run work-analysis (or work-analysis.cmd in PowerShell).'
