param([switch]$Test, [string]$MagpieExe, [string]$BunExe="bun", [string]$RelayCertificate)
$ErrorActionPreference="Stop"
$PSNativeCommandUseErrorActionPreference=$true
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
 go build -trimpath -ldflags "-s -w" -o bin/link-client.exe ./client
 if($Test){
  go vet ./...
  go test -count=1 -timeout 90s ./...
  go build -trimpath -ldflags "-s -w" -o bin/link-relay.exe ./relay
  if($MagpieExe){$env:LINK_TEST_MAGPIE=(Resolve-Path -LiteralPath $MagpieExe).Path}
  & $BunExe test test
 }
 $env:GOOS="linux"
 go build -trimpath -ldflags "-s -w" -o bin/link-relay-linux-amd64 ./relay
 $version=(Get-Content package.json -Raw|ConvertFrom-Json).version
 $stage=Join-Path $PSScriptRoot ".artifacts/package"
 if($RelayCertificate){$stage=Join-Path $stage "private"}
 $client=Join-Path $stage "oerroot-magpie-link"
 $relay=Join-Path $stage "magpie-link-relay"
 New-Item -ItemType Directory -Force -Path "$client/bin","$client/docs",$relay | Out-Null
 Copy-Item -LiteralPath "bin/link-client.exe" -Destination "$client/bin"
 $packageName="magpie-link-$version-windows-amd64"
 if($RelayCertificate){
  $pem=Get-Content -Raw -LiteralPath $RelayCertificate
  if($pem -notmatch '\A\s*-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\s]+-----END CERTIFICATE-----\s*\z'){throw 'Expected one public certificate'}
  Copy-Item -LiteralPath $RelayCertificate -Destination "$client/bin/relay.pem" -Force
  $packageName+="-private"
 }
 foreach($folder in "ui","lib","page"){
  New-Item -ItemType Directory -Force "$client/$folder"|Out-Null
  Get-ChildItem -LiteralPath $folder -File | Copy-Item -Destination "$client/$folder" -Force
 }
 Copy-Item -LiteralPath "index.mjs","package.json","README.md" -Destination $client -Force
 Copy-Item -LiteralPath "docs/PLUGIN.md" -Destination "$client/docs" -Force
 Copy-Item -LiteralPath "bin/link-relay-linux-amd64" -Destination "$relay/link-relay" -Force
 Copy-Item -LiteralPath "relay/Caddyfile.example","relay/magpie-link-relay.service","docs/PLUGIN.md" -Destination $relay -Force
 Compress-Archive -LiteralPath $client -DestinationPath "dist/$packageName.zip" -Force
 tar -czf "dist/magpie-link-$version-linux-amd64.tar.gz" -C $stage magpie-link-relay
} finally {
 foreach($k in $vars){[Environment]::SetEnvironmentVariable($k,$before[$k])}
 Pop-Location
}
