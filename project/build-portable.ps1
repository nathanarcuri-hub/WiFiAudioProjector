param(
    [string]$NodeDirectory,
    [string]$Dotnet = 'dotnet.exe'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (!$NodeDirectory) {
    $NodeDirectory = Split-Path -Parent (Get-Command node.exe -ErrorAction Stop).Source
}
$NodeDirectory = (Resolve-Path -LiteralPath $NodeDirectory).Path
$node = Join-Path $NodeDirectory 'node.exe'
$npmCli = Join-Path $NodeDirectory 'node_modules/npm/bin/npm-cli.js'
$nodePlatform = & $node -p 'process.platform + "/" + process.arch + "/" + process.versions.node.split(".")[0]'
if ($LASTEXITCODE -ne 0 -or $nodePlatform -ne 'win32/x64/22' -or !(Test-Path -LiteralPath $npmCli)) {
    throw 'Use the official Windows x64 Node.js 22 distribution with npm.'
}

function Invoke-Checked([string]$command, [string[]]$arguments) {
    & $command @arguments
    if ($LASTEXITCODE -ne 0) { throw "$command exited with code $LASTEXITCODE." }
}

function Copy-PackageFile([string]$relative, [string]$destination) {
    $target = Join-Path $destination $relative
    New-Item -ItemType Directory -Force (Split-Path -Parent $target) | Out-Null
    Copy-Item -LiteralPath (Join-Path $root $relative) -Destination $target
}

$stage = Join-Path $root ('.tools/portable-' + [Guid]::NewGuid().ToString('N'))
$runtime = Join-Path $stage 'runtime'
$dependencies = Join-Path $stage 'dependencies'
$publish = Join-Path $stage 'publish'
$release = Join-Path $root 'release'
$payload = Join-Path $stage 'payload.zip'
$built = $false
New-Item -ItemType Directory -Force $runtime, $dependencies, $publish, $release | Out-Null

Push-Location -LiteralPath $root
try {
    Invoke-Checked $node @($npmCli, 'ci', '--ignore-scripts', '--no-audit', '--no-fund')
    Invoke-Checked $node @($npmCli, 'run', 'build')

    foreach ($item in @('package.json', 'package-lock.json', 'project/apps/host/package.json', 'project/packages/protocol/package.json')) {
        Copy-PackageFile $item $dependencies
    }
    Push-Location -LiteralPath $dependencies
    try {
        Invoke-Checked $node @($npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund')
    } finally {
        Pop-Location
    }

    $modules = Join-Path $runtime 'node_modules'
    & robocopy.exe (Join-Path $dependencies 'node_modules') $modules /E /XJ /XD .bin '@wifi-audio-projector' /XF '.package-lock.json' /NJH /NJS /NFL /NDL /R:0 /W:0
    if ($LASTEXITCODE -ge 8) { throw 'Could not assemble runtime dependencies.' }
    if (!(Test-Path -LiteralPath (Join-Path $modules '@roamhq/wrtc-win32-x64/wrtc.node'))) {
        throw 'The Windows WebRTC addon is missing from the runtime payload.'
    }
    $protocol = Join-Path $modules '@wifi-audio-projector/protocol'
    New-Item -ItemType Directory -Force $protocol | Out-Null
    Copy-Item -LiteralPath 'project/packages/protocol/package.json', 'project/packages/protocol/dist' -Destination $protocol -Recurse

    Copy-PackageFile 'project/apps/host/package.json' $runtime
    $hostDir = Join-Path $runtime 'project/apps/host'
    Copy-Item -LiteralPath 'project/apps/host/dist' -Destination $hostDir -Recurse
    $public = Join-Path $hostDir 'public'
    New-Item -ItemType Directory -Force $public | Out-Null
    foreach ($item in @('receiver.html', 'receiver.js', 'receiver-rtc.html', 'receiver-rtc.js', 'receiver-controls.js', 'receiver.css', 'coffee-cup.png', 'settings-gear.png', 'receiver-worklet.js', 'sw.js', 'manifest.webmanifest')) {
        Copy-Item -LiteralPath (Join-Path 'project/apps/host/public' $item) -Destination $public
    }
    Copy-Item -LiteralPath $node -Destination $runtime
    Copy-Item -LiteralPath (Join-Path $NodeDirectory 'LICENSE') -Destination (Join-Path $runtime 'Node-LICENSE.txt')

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($runtime, $payload, [IO.Compression.CompressionLevel]::Optimal, $false)
    Invoke-Checked $Dotnet @(
        'publish', 'project/native/windows-capture-helper/WindowsCaptureHelper.csproj',
        '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true', '-o', $publish,
        '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true',
        '-p:EnableCompressionInSingleFile=true', '-p:DebugType=None', "-p:PortablePayload=$payload"
    )
    $artifact = Join-Path $release 'WifiAudioProjector.Exe'
    Copy-Item -LiteralPath (Join-Path $publish 'WiFiAudioProjector.exe') -Destination $artifact -Force
    $built = $true
    Get-Item -LiteralPath $artifact
    Get-FileHash -LiteralPath $artifact
} finally {
    Pop-Location
    # Retain the staging directory on failure for inspecting restore and publish output.
    if ($built) {
        $resolvedStage = (Resolve-Path -LiteralPath $stage).Path
        $toolsRoot = (Resolve-Path -LiteralPath (Join-Path $root '.tools')).Path
        if ((Split-Path -Parent $resolvedStage) -eq $toolsRoot -and (Split-Path -Leaf $resolvedStage) -like 'portable-*') {
            Remove-Item -LiteralPath $resolvedStage -Recurse -Force
        }
    }
}
