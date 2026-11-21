// Copy this file to secrets.h (same folder) and fill it in. secrets.h is git-ignored.
// Only 2.4 GHz Wi-Fi works with the ESP32-S3.
#pragma once

#define WIFI_SSID "name-of-your-wifi"
#define WIFI_PASSWORD "password-of-your-wifi"

// The relay (AndroidPilot Relay) the car connects to: IP or name of the machine that runs it, and its port.
#define RELAY_HOST "192.168.178.170"
#define RELAY_PORT 8080
// #define RELAY_TLS 1                        // 1 = wss:// (relay behind HTTPS, usually port 443)
// The lobby this car joins on the relay (the standard is "Default") and its password. The Default lobby has no password: leave it empty.
#define RELAY_LOBBY "Default"
#define RELAY_PASSWORD ""

// Room = the name of this car in the lobby. Letters, digits, - and _ (max 32), e.g. car1, car2, esp1.
// The lobby treats rooms named "...-rear" as rear cameras, so do not end the name with -rear.
#define ROOM "esp1"

// Needed for OTA updates (OTA stays off while this is empty). Choose something long: anybody on the network who knows it can
// replace the firmware of the car. The same value is used automatically by `pio run -e ota -t upload`.
#define OTA_PASSWORD "choose-a-long-password"

// Name on the network: the board is reachable as esppilot.local
// #define HOSTNAME "esppilot"
