// Copy this file to secrets.h (same folder) and fill it in. secrets.h is git-ignored.
// Without secrets.h the firmware keeps the Wi-Fi radio off and behaves exactly as before.
//
// Only 2.4 GHz networks work with the ESP8266.
#pragma once

#define WIFI_SSID "name-of-your-wifi"
#define WIFI_PASSWORD "password-of-your-wifi"

// Needed for OTA updates (OTA stays off while this is empty). Choose something long: anybody on the network who knows
// it can replace the firmware of the car controller. The same value is used automatically by `pio run -e ota -t upload`.
#define OTA_PASSWORD "choose-a-long-password"

// Name on the network: the board is reachable as rc-car.local
// #define HOSTNAME "rc-car"
