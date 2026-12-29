param([switch]$ClientOnly, [switch]$Test, [string]$MagpieExe, [string]$BunExe="bun", [string]$RelayCertificate)
$ErrorActionPreference="Stop"
function Invoke-LinkBuildCommand([string]$Program, [string[]]$Arguments) {
 & $Program @Arguments
 if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}
Push-Location $PSScriptRoot
$vars="GOOS","GOARCH","CGO_ENABLED","LINK_TEST_MAGPIE","PATH","GOPATH","GOCACHE","GOTMPDIR","TEMP","TMP"
$before=@{}
foreach($k in $vars){$before[$k]=[Environment]::GetEnvironmentVariable($k)}
try {
 if(Test-Path "_local/toolchain/go/bin/go.exe"){$env:PATH="$PSScriptRoot\_local\toolchain\go\bin;$env:PATH"}
 $env:GOPATH="$PSScriptRoot\.artifacts\gopath"
 $env:GOCACHE="$PSScriptRoot\.artifacts\build"
 $env:GOTMPDIR=(New-Item -ItemType Directory -Force ".artifacts/tmp").FullName
 $env:TEMP=$env:GOTMPDIR
 $env:TMP=$env:GOTMPDIR
 $env:GOARCH="amd64"
 $env:CGO_ENABLED="0"
 $env:GOOS="windows"
 New-Item bin,dist -ItemType Directory -Force | Out-Null
 Invoke-LinkBuildCommand go @("build","-trimpath","-buildvcs=false","-ldflags","-s -w","-o","bin/link-client.exe","./client")
 if($ClientOnly){return}
 if($Test){
  Invoke-LinkBuildCommand go @("vet","./...")
  Invoke-LinkBuildCommand go @("test","-count=1","-timeout","90s","./...")
  Invoke-LinkBuildCommand go @("build","-trimpath","-ldflags","-s -w","-o","bin/link-relay.exe","./relay")
  $env:LINK_TEST_MAGPIE=$null
  if($MagpieExe){$env:LINK_TEST_MAGPIE=(Resolve-Path -LiteralPath $MagpieExe).Path}
  Invoke-LinkBuildCommand $BunExe @("test","test")
 }
 $env:GOOS="linux"
 Invoke-LinkBuildCommand go @("build","-trimpath","-ldflags","-s -w","-o","bin/link-relay-linux-amd64","./relay")
 $version=(Get-Content package.json -Raw|ConvertFrom-Json).version
 $stage=Join-Path $PSScriptRoot ".artifacts/package"
 if($RelayCertificate){$stage=Join-Path $stage "private"}
 $client=Join-Path $stage "oerroot-magpie-link"
 $relay=Join-Path $stage "magpie-link-relay"
 $packageName="magpie-link-$version-windows-amd64"
 $files = @(
  "bin/link-client.exe","index.mjs","package.json","README.md","docs/PLUGIN.md",
  "ui/app.js","ui/index.html","ui/style.css","page/boot.js","page/index.html",
  "page/icon.svg","lib/link.mjs","lib/page-service.mjs","lib/paths.mjs"
 )
 if($RelayCertificate){
  $pem=Get-Content -Raw -LiteralPath $RelayCertificate
  if($pem -cnotmatch '\A\s*-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\s]+-----END CERTIFICATE-----\s*\z'){throw 'Expected one public certificate'}
  $certificate=[Security.Cryptography.X509Certificates.X509Certificate2]::CreateFromPem($pem)
  try{
   if($certificate.NotAfter -le (Get-Date) -or $certificate.NotBefore -gt (Get-Date)){throw 'Invalid certificate dates'}
   if($certificate.Extensions | Where-Object {$_ -is [Security.Cryptography.X509Certificates.X509BasicConstraintsExtension] -and $_.CertificateAuthority}){throw 'Expected a server certificate'}
  }finally{$certificate.Dispose()}
  $packageName+="-private"
  $files+="bin/relay.pem"
 }
 $archive=Join-Path $stage "$packageName.zip"
 New-Item -ItemType Directory -Force -Path $client,$relay | Out-Null
 $stream=[IO.File]::Open($archive,[IO.FileMode]::Create)
 try{
  $zip=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Create)
  try{
   foreach($file in $files){
    $dest=Join-Path $client $file
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest)|Out-Null
    if($file -eq "bin/relay.pem"){[IO.File]::WriteAllText($dest,$pem)}
    else{Copy-Item -LiteralPath $file -Destination $dest -Force}
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$dest,"oerroot-magpie-link/$file")|Out-Null
   }
  }finally{$zip.Dispose()}
 }finally{$stream.Dispose()}
 Copy-Item -LiteralPath $archive -Destination "dist/$packageName.zip" -Force
 Copy-Item -LiteralPath "bin/link-relay-linux-amd64" -Destination "$relay/link-relay" -Force
 [IO.File]::WriteAllText("$relay/install.sh",[IO.File]::ReadAllText("$PSScriptRoot/relay/install.sh").Replace("`r`n","`n"),[Text.UTF8Encoding]::new($false))
 Copy-Item -LiteralPath "relay/Caddyfile.example","relay/magpie-link-relay.service","docs/PLUGIN.md" -Destination $relay -Force
 $relayFiles="link-relay","install.sh","Caddyfile.example","magpie-link-relay.service","PLUGIN.md" | ForEach-Object {"magpie-link-relay/$_"}
 Invoke-LinkBuildCommand tar (@("-czf","dist/magpie-link-$version-linux-amd64.tar.gz","-C",$stage)+$relayFiles)
} finally {
 foreach($k in $vars){[Environment]::SetEnvironmentVariable($k,$before[$k])}
 Pop-Location
}
