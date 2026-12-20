plugins { id("com.android.application") }
android {
    namespace = "dev.candysweet.datalens.reader"
    compileSdk = 36
    defaultConfig {
        applicationId = "dev.candysweet.datalens.reader.demo"
        minSdk = 26
        targetSdk = 36
        versionCode = 2
        versionName = "0.2-parity-fixture"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
