[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$GradleLib,
    [string]$Jdk=$env:JAVA_HOME
)
# Build standalone JVM fixture consumer; does not start local servers or run against user data.
$ErrorActionPreference='Stop'
$lib=(Resolve-Path -LiteralPath $GradleLib).Path
$std=(Get-Item -LiteralPath (Join-Path $lib 'kotlin-stdlib-2.3.21.jar')).FullName
$java=(Get-Item -LiteralPath (Join-Path $Jdk 'bin/java.exe')).FullName
$names=@('kotlin-compiler-embeddable-2.3.21.jar','kotlin-stdlib-2.3.21.jar','kotlin-script-runtime-2.3.21.jar','kotlin-reflect-2.3.21.jar','kotlinx-coroutines-core-jvm-1.10.2.jar','annotations-24.0.1.jar')
$cp=(($names | ForEach-Object {(Get-Item (Join-Path $lib $_)).FullName}) -join ';')
$project=(Get-Item -LiteralPath (Join-Path $PSScriptRoot '..')).FullName
$app=Join-Path $project 'app/src/main/java/dev/candysweet/datalens/reader'
$out=Join-Path $project 'wire-live'
[void][IO.Directory]::CreateDirectory($out)
$sources=@('StudioModel.kt','ToolFooterRefresh.kt','LocalResumeCodec.kt','ReadingAnchors.kt','RemoteProjection.kt','RemoteWire.kt','RemoteReadContract.kt','AndroidReadJson.kt','V1HttpsRead.kt') | ForEach-Object { Join-Path $app $_ }
$jar=Join-Path $out 'wire-live.jar'
& $java '-Xmx640m' '-cp' $cp 'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler' '-no-stdlib' '-no-reflect' '-jvm-target' '17' '-classpath' $std '-d' $jar @sources (Join-Path $PSScriptRoot 'LoopbackV1.kt')
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
Write-Output ("CLASS_PATH=$jar;$std")
Write-Output 'MAIN_CLASS=dev.candysweet.datalens.reader.LoopbackV1Kt'