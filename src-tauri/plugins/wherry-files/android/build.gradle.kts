// The Android half of wherry-files, a Gradle library module that Tauri's
// build wires into gen/android (tauri.settings.gradle, generated), so no
// file under gen/ is edited for it. Versions follow gen/android's own
// (compileSdk 36, minSdk 24, Kotlin 1.9) and Tauri's first-party plugins.
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "app.wherry.files"
    compileSdk = 36

    // No keep rules of our own: tauri-android's consumer rules already keep
    // every @TauriPlugin class and its @Command methods through R8.
    defaultConfig {
        minSdk = 24
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
}

dependencies {
    // Tauri's plugin API (Plugin, Invoke, JSObject, the annotations). The
    // rest is the platform's own MediaStore.
    implementation(project(":tauri-android"))
}
