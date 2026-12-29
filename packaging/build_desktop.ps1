# Rebuild the native WebView2 host without installing an SDK. For offline builds,
# pass the pinned NuGet archive via build_exe.ps1 -WebView2Package <path>.
[CmdletBinding()]
param([string]$WebView2Package, [string]$Python)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $Python) { $Python = Join-Path $root '.venv\Scripts\python.exe' }
$cache = Join-Path $root 'build\webview2'
$target = Join-Path $cache 'host'
$null = New-Item -ItemType Directory -Force -Path $target
$version = '1.0.3405.78'
$digest = 'D035807B2AABA871E8C014759626F566E96934E6CE6F0587056EE81D5228C373'
if (-not $WebView2Package) {
    $file = "microsoft.web.webview2.$version.nupkg"
    $WebView2Package = Join-Path $cache $file
    if (-not (Test-Path -LiteralPath $WebView2Package -PathType Leaf)) {
        $uri = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/$file"
        Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile "$WebView2Package.tmp" -TimeoutSec 180
        Move-Item -LiteralPath "$WebView2Package.tmp" -Destination $WebView2Package
    }
}
$archive = Get-Item -LiteralPath $WebView2Package
if ((Get-FileHash -LiteralPath $archive.FullName -Algorithm SHA256).Hash -ne $digest) {
    throw "Expected Microsoft.Web.WebView2 $version ($digest). Check $archive"
}

$arch = if ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($archive.FullName)
try {
    foreach ($name in 'lib/net462/Microsoft.Web.WebView2.Core.dll',
                      'lib/net462/Microsoft.Web.WebView2.WinForms.dll',
                      "build/native/$arch/WebView2Loader.dll", 'LICENSE.txt', 'NOTICE.txt') {
        $entry = $zip.GetEntry($name)
        [IO.Compression.ZipFileExtensions]::ExtractToFile(
            $entry, (Join-Path $target $entry.Name), $true
        )
    }
} finally {
    $zip.Dispose()
}

$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
$exe = Join-Path $target 'NaiWa.Window.exe'
$appVersion = (Get-Content -LiteralPath (Join-Path $root 'web\package.json') -Raw | ConvertFrom-Json).version
if ($appVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid application version.' }
$versionFile = Join-Path $cache 'AssemblyVersion.cs'
Set-Content -LiteralPath $versionFile -Encoding ASCII -Value "[assembly: System.Reflection.AssemblyVersion(`"$appVersion.0`")]"
$options = @(
    '/nologo', '/target:winexe', "/platform:$arch", '/optimize+', '/codepage:65001',
    "/out:$exe", "/win32icon:$root\docs\assets\app-icon.ico",
    "/win32manifest:$PSScriptRoot\window.manifest",
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
    "/reference:$target\Microsoft.Web.WebView2.Core.dll",
    "/reference:$target\Microsoft.Web.WebView2.WinForms.dll",
    "$PSScriptRoot\Window.cs", "$PSScriptRoot\NativeFrame.cs", "$PSScriptRoot\SystemTray.cs",
    "$PSScriptRoot\CourseFolderDialog.cs", $versionFile
)
& $compiler @options
if ($LASTEXITCODE) { throw 'WebView2 host compilation failed.' }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'window.config') -Destination "$exe.config" -Force
& $Python (Join-Path $PSScriptRoot 'build_identity.py')
if ($LASTEXITCODE) { throw 'Build identity generation failed.' }
