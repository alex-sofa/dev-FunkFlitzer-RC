// Camera pin presets. Pick one with a build flag, e.g. -DCAMERA_MODEL_XIAO_S3_SENSE
// (default: CAMERA_MODEL_ESP32S3_EYE, also used by the Freenove ESP32-S3-WROOM CAM and many generic "ESP32-S3-CAM" boards).
// CAMERA_MODEL_AI_THINKER is the classic ESP32 board AI-Thinker ESP32-CAM (ESP32-S, early testing); env esp32cam sets it.
//
// CHECK THE PINS AGAINST THE SCHEMATIC OF YOUR BOARD. They are written down from the vendors' usual layouts, not tested on your
// board; a wrong mapping shows up as "Camera init failed" (0x105 / 0x20001) in the serial monitor. Boards that match none of the
// presets: copy one block and change the numbers.
//
// A preset may also set the default output pins (PIN_STEER, PIN_THROTTLE, PIN_LIGHTS) for its board; config.h has the S3 defaults.
#pragma once
#include "config_mode.h"

#if !defined(CAMERA_MODEL_ESP32S3_EYE) && !defined(CAMERA_MODEL_XIAO_S3_SENSE) && !defined(CAMERA_MODEL_AI_THINKER)
#define CAMERA_MODEL_ESP32S3_EYE
#endif

#if defined(CAMERA_MODEL_AI_THINKER)
// AI-Thinker ESP32-CAM (ESP32-S, OV2640, 4 MB PSRAM). GPIO0 is the camera clock, GPIO32 powers the camera down (PWDN).
#define CAM_PIN_PWDN 32
#define CAM_PIN_RESET -1
#define CAM_PIN_XCLK 0
#define CAM_PIN_SIOD 26
#define CAM_PIN_SIOC 27
#define CAM_PIN_Y9 35
#define CAM_PIN_Y8 34
#define CAM_PIN_Y7 39
#define CAM_PIN_Y6 36
#define CAM_PIN_Y5 21
#define CAM_PIN_Y4 19
#define CAM_PIN_Y3 18
#define CAM_PIN_Y2 5
#define CAM_PIN_VSYNC 25
#define CAM_PIN_HREF 23
#define CAM_PIN_PCLK 22
// Free pins on this board: 12, 13, 14, 15 (and 2, 4 which are the SD card / flash LED). GPIO12 must be LOW at power-up (strapping,
// a high level makes the module fail to boot), GPIO2 must not be pulled high while flashing, GPIO4 drives the very bright flash
// LED, GPIO16 is the PSRAM chip select, GPIO1/3 are the serial port. 13 / 14 / 15 are the cleanest; the throttle gets 13 because
// that pin has no boot-time activity at all (14 shows a short PWM burst and 15 is high during boot).
#ifndef PIN_THROTTLE
#define PIN_THROTTLE 13   // brushed ESC signal
#endif
#ifndef PIN_STEER
#define PIN_STEER 14      // steering servo signal
#endif
#ifndef PIN_LIGHTS
#define PIN_LIGHTS 15     // lights output (servo-style pulse)
#endif
// The very bright white flash LED on GPIO4 (transistor driven, active high) follows the lights, in parallel with PIN_LIGHTS.
// It draws a lot of current: with a weak 5 V supply it can brown the board out (README). -DPIN_LIGHTS_LED=-1 switches it off.
#ifndef PIN_LIGHTS_LED
#define PIN_LIGHTS_LED 4
#endif

#if OUTPUT_HBRIDGE
// DC motor driver pins (see hardware/PINOUT.md). The six free GPIOs, chosen for their boot behaviour: IO12 / IO2 must be low at power-up (the driver inputs'
// pull-downs do that), IO13 has no boot activity (drive motor), IO15 is high at boot and IO14 shows a PWM burst (steering input and an LED: harmless).
// IO4 also drives the very bright flash LED: LED_A uses it as an open input when off.
#define PIN_DRIVE_INA 13
#define PIN_DRIVE_INB 12
#define PIN_STEER_INA 2
#define PIN_STEER_INB 15
#define PIN_LED_A 4
#define PIN_LED_B 14
#define PIN_LED_ONBOARD 33   // the small red LED on the back, lit by driving the pin LOW
#define LED_ONBOARD_LOW 1
#define PIN_SHUNT -1    // no usable analog pin on this board (ADC1 pins are taken by the camera, ADC2 fails with Wi-Fi)
#define PIN_VBAT -1     // voltage protection dropped on this board
#endif

#endif

#if defined(CAMERA_MODEL_ESP32S3_EYE)
// ESP32-S3-EYE layout, shared by the Freenove ESP32-S3-WROOM CAM and many generic boards (OV2640 / OV5640)
#define CAM_PIN_PWDN -1
#define CAM_PIN_RESET -1
#define CAM_PIN_XCLK 15
#define CAM_PIN_SIOD 4
#define CAM_PIN_SIOC 5
#define CAM_PIN_Y9 16
#define CAM_PIN_Y8 17
#define CAM_PIN_Y7 18
#define CAM_PIN_Y6 12
#define CAM_PIN_Y5 10
#define CAM_PIN_Y4 8
#define CAM_PIN_Y3 9
#define CAM_PIN_Y2 11
#define CAM_PIN_VSYNC 6
#define CAM_PIN_HREF 7
#define CAM_PIN_PCLK 13
#if OUTPUT_HBRIDGE
// DC motor driver pins (hardware/PINOUT.md): nothing else uses them on this layout; GPIO38 / 39 are the SD slot lines of the Freenove board (low-side LEDs
// tolerate a pull-up there; no SD card), GPIO1 / 2 are ADC1 pins for the shunt and the battery divider.
#define PIN_STEER_INA 47   // on the right header row, next to IO21 and IO41 / IO42 (all motor wires on one side)
#define PIN_STEER_INB 21
#define PIN_DRIVE_INA 41
#define PIN_DRIVE_INB 42
#define PIN_LED_A 38    // the only external LED (low side, see PINOUT.md); the board's RGB LED is the second one
#define PIN_LED_B -1
#define PIN_LED_RGB 48  // on-board RGB LED (WS2812), follows the LED switch
#define PIN_SHUNT 1
#define PIN_VBAT 2
#endif

#elif defined(CAMERA_MODEL_XIAO_S3_SENSE)
// Seeed Studio XIAO ESP32S3 Sense
#define CAM_PIN_PWDN -1
#define CAM_PIN_RESET -1
#define CAM_PIN_XCLK 10
#define CAM_PIN_SIOD 40
#define CAM_PIN_SIOC 39
#define CAM_PIN_Y9 48
#define CAM_PIN_Y8 11
#define CAM_PIN_Y7 12
#define CAM_PIN_Y6 14
#define CAM_PIN_Y5 16
#define CAM_PIN_Y4 18
#define CAM_PIN_Y3 17
#define CAM_PIN_Y2 15
#define CAM_PIN_VSYNC 38
#define CAM_PIN_HREF 47
#define CAM_PIN_PCLK 13
#if OUTPUT_HBRIDGE && !defined(PIN_DRIVE_INA)
#error "OUTPUT_HBRIDGE on the XIAO ESP32S3 Sense: pins not decided yet. Define PIN_DRIVE_INA/INB, PIN_STEER_INA/INB, PIN_LED_A/B, PIN_SHUNT, PIN_VBAT with -D flags (see hardware/PINOUT.md)."
#endif
#endif
