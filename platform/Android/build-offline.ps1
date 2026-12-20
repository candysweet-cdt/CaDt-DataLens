[CmdletBinding()]
param(
 [Parameter(Mandatory)][string]$AndroidSdk,
 [Parameter(Mandatory)][string]$GradleLib,
 [string]$Jdk=$env:JAVA_HOME,
 [string]$RemoteVectors,
 [switch]$LanFixture
)
# Reproducible fallback if the Android Gradle Plugin is unavailable offline.
# Only SDK/Gradle distribution reads; no network, installation, credential stores or adb.
$ErrorActionPreference='Stop'
function Run([string]$Exe,[string[]]$A) {& $Exe @A; if($LASTEXITCODE -ne 0){throw "$Exe failed ($LASTEXITCODE)"}}
$bt=Join-Path $AndroidSdk 'build-tools/37.0.0'
$platform=Join-Path $AndroidSdk 'platforms/android-36/android.jar'
$lib=(Resolve-Path -LiteralPath $GradleLib).Path
$std=(Get-Item (Join-Path $lib 'kotlin-stdlib-2.3.21.jar')).FullName
$android=Join-Path $PSScriptRoot 'app/src/main'
$out=Join-Path $PSScriptRoot ('out/'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $out
$java=Join-Path $Jdk bin/java.exe
$jar=Join-Path $Jdk bin/jar.exe
$compiler='org.jetbrains.kotlin.cli.jvm.K2JVMCompiler'
$names=@('kotlin-compiler-embeddable-2.3.21.jar','kotlin-stdlib-2.3.21.jar','kotlin-script-runtime-2.3.21.jar','kotlin-reflect-2.3.21.jar','kotlinx-coroutines-core-jvm-1.10.2.jar','annotations-24.0.1.jar')
$cp=(($names | ForEach-Object {(Get-Item (Join-Path $lib $_)).FullName}) -join ';')
$sources=@(Get-ChildItem -LiteralPath (Join-Path $android 'java') -Filter '*.kt' -Recurse -File | ForEach-Object FullName)
$sourceManifest=Join-Path $android 'AndroidManifest.xml'
$package='dev.candysweet.datalens.reader.demo'
$launcher='dev.candysweet.datalens.reader.ReaderActivity'
$packageName='DataLens-Reader-parity-fixture.apk'
$version='0.2-parity-fixture'
if($LanFixture) {
    $extra=Join-Path $PSScriptRoot 'fixture-lan/src/main'
    $sourceManifest=Join-Path $extra 'AndroidManifest.xml'
    $sources+=@(Get-ChildItem -LiteralPath (Join-Path $extra 'java') -Filter '*.kt' -Recurse -File | ForEach-Object FullName)
    $package='dev.candysweet.datalens.reader.lanfixture'
    $launcher='dev.candysweet.datalens.reader.FixtureLanActivity'
    $packageName='DataLens-LAN-acceptance-only.apk'
    $version='0.2-lan-acceptance'
}
Run $java (@('-Xmx640m','-cp',$cp,$compiler,'-no-stdlib','-no-reflect','-jvm-target','17','-classpath',"$platform;$std",'-d',"$out/app.jar")+$sources)
Run $java (@('-Xmx480m','-cp',$cp,$compiler,'-no-stdlib','-no-reflect','-jvm-target','17','-classpath',$std,'-d',"$out/test.jar") + @($sources|Where-Object { $_ -notlike '*LocalResumeStorage.kt' -and $_ -notlike '*ReaderActivity.kt' -and $_ -notlike '*StudioViews.kt' -and $_ -notlike '*StudioDialogs.kt' -and $_ -notlike '*AttachmentReview.kt' -and $_ -notlike '*ExternalMonitor.kt' -and $_ -notlike '*FixtureLanActivity.kt' -and $_ -notlike '*ApprovedWifiNetwork.kt' }) + @(Join-Path $PSScriptRoot 'tools/Smoke.kt'))
Run $java @('-cp',"$out/test.jar;$std",'dev.candysweet.datalens.reader.SmokeKt')
if($RemoteVectors) {
    $vectors=(Get-Item -LiteralPath $RemoteVectors).FullName
    $wire=@($sources | Where-Object {$_ -like '*StudioModel.kt' -or $_ -like '*ToolFooterRefresh.kt' -or $_ -like '*RemoteProjection.kt' -or $_ -like '*RemoteWire.kt' -or $_ -like '*AndroidReadJson.kt' -or $_ -like '*LocalResumeCodec.kt' -or $_ -like '*ReadingAnchors.kt'})
    Run $java (@('-Xmx480m','-cp',$cp,$compiler,'-no-stdlib','-no-reflect','-jvm-target','17','-classpath',$std,'-d',"$out/wire-test.jar") + $wire + @(Join-Path $PSScriptRoot 'tools/WireVectors.kt'))
    Run $java @('-cp',"$out/wire-test.jar;$std",'dev.candysweet.datalens.reader.WireVectorsKt',$vectors)
}
if($LanFixture) {
    $fixtureTest=@($sources | Where-Object {$_ -like '*RemoteReadContract.kt' -or $_ -like '*V1HttpsRead.kt' -or $_ -like '*RemoteProjection.kt' -or $_ -like '*RemoteWire.kt' -or $_ -like '*AndroidReadJson.kt' -or $_ -like '*StudioModel.kt' -or $_ -like '*ToolFooterRefresh.kt' -or $_ -like '*LocalResumeCodec.kt' -or $_ -like '*ReadingAnchors.kt' -or $_ -like '*FixtureLanConfig.kt' -or $_ -like '*ExistingWifiPermit.kt'})
    Run $java (@('-Xmx480m','-cp',$cp,$compiler,'-no-stdlib','-no-reflect','-jvm-target','17','-classpath',$std,'-d',"$out/lan-test.jar") + $fixtureTest + @(Join-Path $PSScriptRoot 'tools/LanFixtureVectors.kt'))
    # Offline disposable CA for verifying actual X.509 acceptance vs wrong pin; never packaged or trusted by OS.
    $testKey="$out/test-ca.jks"; $publicCa="$out/test-ca.der"
    $keyTool=Join-Path $Jdk 'bin/keytool.exe'
    $env:DATALENS_ONETIME_TEST_CA=[guid]::NewGuid().ToString('N')
    try {
        Run $keyTool @('-genkeypair','-keystore',$testKey,'-alias','lan-fixture-ca','-keyalg','RSA','-keysize','2048','-validity','1','-ext','BC=CA:true','-storepass:env','DATALENS_ONETIME_TEST_CA','-keypass:env','DATALENS_ONETIME_TEST_CA','-dname','CN=DataLens Isolated Acceptance Vector CA')
        Run $keyTool @('-exportcert','-keystore',$testKey,'-alias','lan-fixture-ca','-storepass:env','DATALENS_ONETIME_TEST_CA','-file',$publicCa)
        Run $java @('-cp',"$out/lan-test.jar;$std",'dev.candysweet.datalens.reader.LanFixtureVectorsKt',$publicCa)
    } finally {
        Remove-Item Env:DATALENS_ONETIME_TEST_CA -ErrorAction SilentlyContinue
        if(Test-Path -LiteralPath $testKey){Remove-Item -LiteralPath $testKey}
        if(Test-Path -LiteralPath $publicCa){Remove-Item -LiteralPath $publicCa}
    }
}
# The IDE/Gradle manifest uses a relative launcher name; materialize namespace and fully qualified activity.
[xml]$manifest=Get-Content -Raw -Encoding UTF8 $sourceManifest
$manifest.DocumentElement.SetAttribute('package',$package)
$null=$manifest.manifest.application.activity.SetAttribute('name','http://schemas.android.com/apk/res/android',$launcher)
$manifest.Save("$out/AndroidManifest.xml")
Run "$bt/aapt2.exe" @('compile','--dir',"$android/res",'-o',"$out/resources.zip")
Run "$bt/aapt2.exe" @('link','--manifest',"$out/AndroidManifest.xml",'--min-sdk-version','26','--target-sdk-version','36','--version-code','2','--version-name',$version,'-I',$platform,'-o',"$out/base.apk","$out/resources.zip")
Run $java @('-Xmx768m','-cp',"$bt/lib/d8.jar",'com.android.tools.r8.D8','--thread-count','2','--min-api','26','--lib',$platform,'--output',$out,"$out/app.jar",$std)
Run $jar @('uf',"$out/base.apk",'-C',$out,'classes.dex')
Run "$bt/zipalign.exe" @('-f','-p','4',"$out/base.apk","$out/aligned.apk")
# Isolated disposable signing identity, never use a user's stored keys.
$ks="$out/demo.jks"
$env:DATALENS_ONETIME_SIGN=[Guid]::NewGuid().ToString('N')
try {
 Run (Join-Path $Jdk 'bin/keytool.exe') @('-genkeypair','-keystore',$ks,'-alias','local-demo','-keyalg','RSA','-keysize','2048','-validity','365','-storepass:env','DATALENS_ONETIME_SIGN','-keypass:env','DATALENS_ONETIME_SIGN','-dname','CN=DataLens Offline Demo')
 Run $java @('-jar',"$bt/lib/apksigner.jar",'sign','--ks',$ks,'--ks-pass','env:DATALENS_ONETIME_SIGN','--out',"$out/$packageName","$out/aligned.apk")
 Run $java @('-jar',"$bt/lib/apksigner.jar",'verify','--verbose',"$out/$packageName")
 Run "$bt/zipalign.exe" @('-c','-p','4',"$out/$packageName")
 $badging=& "$bt/aapt.exe" dump badging "$out/$packageName" | Out-String
 if($LASTEXITCODE -ne 0 -or !$badging.Contains("launchable-activity: name='$launcher'") -or !$badging.Contains("package: name='$package'")){throw 'APK launcher/package boundary mismatch'}
 Write-Output $badging
 $permissionOutput = & "$bt/aapt.exe" dump permissions "$out/$packageName" | Out-String
 if($LASTEXITCODE -ne 0){throw 'Could not read APK manifest permissions'}
 if([bool]($permissionOutput -match 'android\.permission\.INTERNET') -ne [bool]$LanFixture){throw 'Network permission mismatch between APK profiles'}
 if($permissionOutput.Contains("android.permission.ACCESS_NETWORK_STATE") -ne [bool]$LanFixture){throw 'Network state permission mismatch between APK profiles'}
 $classes = & $jar tf "$out/app.jar" | Out-String
 if($LASTEXITCODE -ne 0){throw 'Could not inspect APK class inputs'}
 foreach($isolatedType in @('FixtureLanConfig','FixtureLanActivity','ExistingWifiPermit','ApprovedWifiNetwork')){
    if($classes.Contains($isolatedType+'.class') -ne [bool]$LanFixture){throw 'Fixture-only class mismatch between APK profiles'}
 }
 Write-Output ("APK_PROFILE_SEPARATION_OK fixture="+[bool]$LanFixture)
} finally {
 Remove-Item Env:DATALENS_ONETIME_SIGN -ErrorAction SilentlyContinue
 if (Test-Path -LiteralPath $ks) { Remove-Item -LiteralPath $ks }
}
Get-FileHash -LiteralPath "$out/$packageName" -Algorithm SHA256
Write-Output "APK=$out/$packageName"