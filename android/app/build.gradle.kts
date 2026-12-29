plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val envVersionCode = System.getenv("ANDROID_VERSION_CODE")?.toIntOrNull() ?: 30200
val keystoreFilePath = System.getenv("NAI_KEYSTORE_FILE") ?: ""
val keystorePassword = System.getenv("NAI_KEYSTORE_PASSWORD") ?: ""
val keyAliasValue = System.getenv("NAI_KEY_ALIAS") ?: ""
val keyPasswordValue = System.getenv("NAI_KEY_PASSWORD") ?: ""
val hasReleaseSigning =
    keystoreFilePath.isNotBlank() &&
        file(keystoreFilePath).exists() &&
        keystorePassword.isNotBlank() &&
        keyAliasValue.isNotBlank() &&
        keyPasswordValue.isNotBlank()

android {
    namespace = "com.naiatelier.android"
    compileSdk = 35
    ndkVersion = "27.2.12479018"

    defaultConfig {
        applicationId = "com.naiatelier.android"
        minSdk = 26
        targetSdk = 35
        versionCode = envVersionCode
        versionName = "3.2.0"

        externalNativeBuild {
            cmake {
                cppFlags += "-std=c++17"
                arguments += "-DANDROID_STL=c++_shared"
            }
        }

        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(keystoreFilePath)
                storePassword = keystorePassword
                storeType = "PKCS12"
                keyAlias = keyAliasValue
                keyPassword = keyPasswordValue
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
        debug {
            isDebuggable = true
        }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    sourceSets {
        getByName("main") {
            jniLibs.srcDirs("src/main/cpp/libnode/bin")
        }
    }

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }

    androidResources {
        noCompress += listOf("zip")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
}
