plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.example.remotestream"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.example.remotestream"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        jniLibs.pickFirsts += "**/libjingle_peerconnection_so.so"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")

    // Prebuilt, maintained libwebrtc for Android (org.webrtc.* package).
    // NOTE: version not verified against Maven Central from the build sandbox;
    // bump to the latest 1.3.x if Gradle sync can't find it.
    implementation("io.getstream:stream-webrtc-android:1.3.8")

    // WebSocket signaling
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // USB-OTG serial to the RC controller board (FTDI, CP210x, CH340, PL2303, CDC/ACM). LGPL 2.1.
    implementation("com.github.mik3y:usb-serial-for-android:3.8.1")

    // USB webcams (UVC) on the OTG port as the second video stream. Apache 2.0, Maven Central; brings its own native libs (libusb, libuvc).
    implementation("com.herohan:UVCAndroid:1.0.13")

    testImplementation("junit:junit:4.13.2")
}
