// ESPPilot settings: output pins, servo / ESC ranges, camera, safety. Everything has a default; override with build flags.
#pragma once
#include <Arduino.h>
#include "esp_camera.h"

// ---- output pins (defaults for the ESP32-S3 presets: free, not used by the camera, flash, PSRAM or USB) ---------
// camera_pins.h sets other defaults for the AI-Thinker ESP32-CAM (its free pins are different).
#ifndef PIN_STEER
#define PIN_STEER 1       // steering servo signal
#endif
#ifndef PIN_THROTTLE
#define PIN_THROTTLE 2    // brushed ESC signal
#endif
#ifndef PIN_LIGHTS
#define PIN_LIGHTS 21     // lights output (servo-style pulse, see README); on some boards GPIO21 also drives an SD-card or user LED
#endif

// On-board lights LED, switched together with the lights output (-1 = none). Set by the AI-Thinker preset in camera_pins.h.
#ifndef PIN_LIGHTS_LED
#define PIN_LIGHTS_LED -1
#endif

// ---- output mode ------------------------------------------------------------------------------------------------
// OUTPUT_HBRIDGE=0 (default): steering servo + brushed ESC + lights, RC pulses (see below).
// OUTPUT_HBRIDGE=1 (-DOUTPUT_HBRIDGE=1, set by the AI-Thinker envs): the two DC motors of a cheap car are driven through the car's own driver chips
// (MX1919 drive, MX08L steering): two PWM inputs per motor (INA PWM + INB low = one way, INB PWM + INA low = the other, both low = coast), two low-side
// LEDs, optional shunt (motor current) and battery voltage readings. Pins: camera_pins.h, wiring: hardware/PINOUT.md. Web test page: /drive.
#ifndef OUTPUT_HBRIDGE
#define OUTPUT_HBRIDGE 0
#endif
#if OUTPUT_HBRIDGE
constexpr int HB_PWM_HZ = 20000;       // the MX1919 datasheet specifies its switching at 20 kHz
constexpr int HB_PWM_BITS = 10;        // 1024 steps
// Mapping of the Cockpit's -100..+100 % to duty cycle (percent): below the dead zone the motor is off; above it the duty rises from MIN to MAX.
// The steering has a return spring: duty is roughly proportional to the deflection. MIN is the duty at which the motor just moves (find it by trial).
constexpr int DRIVE_DEADZONE = 3, DRIVE_MIN_DUTY = 50, DRIVE_MAX_DUTY = 100;   // measured: the motor needs >= 50 %; command 0..100 % maps to duty 50..100 %
constexpr int STEER_DEADZONE = 5, STEER_MIN_DUTY = 50, STEER_MAX_DUTY = 100;   // same range as the drive motor
constexpr int STEER_HYSTERESIS = 20;   // steering: a command that falls more than this many percent below its peak releases to zero at once (see hbridge.h)
constexpr bool DRIVE_INVERT = false;   // true if "forward" runs backwards
constexpr bool STEER_INVERT = true;    // true if "right" steers left (it did on the S3 car, so inverted)
constexpr uint32_t WEB_FAILSAFE_MS = 600;   // web test page: no command for this long => all outputs off
constexpr float SHUNT_OHM = 0.05f;     // R050 on the car board
constexpr float VBAT_RATIO = 0.2023f;  // divider pad: 1.639 V at 8.1 V battery
#endif

// ---- RC pulses -------------------------------------------------------------------------------------------------
constexpr int PWM_FREQ_HZ = 50;
constexpr int PWM_BITS = 14;
constexpr int US_CENTER = 1500;
// Output range at +-100 %. Start conservative; widen up to 500 (= 1000..2000 us) once the car behaves.
constexpr int STEER_RANGE_US = 400;
constexpr int THROTTLE_RANGE_US = 250;
constexpr int STEER_TRIM_US = 0;         // mechanical centre correction
#if !OUTPUT_HBRIDGE
constexpr bool STEER_INVERT = false;
#endif
constexpr bool THROTTLE_INVERT = false;
constexpr int LIGHTS_OFF_US = 1000;
constexpr int LIGHTS_ON_US = 2000;

// ---- safety ----------------------------------------------------------------------------------------------------
constexpr uint32_t FAILSAFE_MS = 250;    // no valid control frame for this long => HOLD: motors neutral at once, but the car stays armed and the lights stay as they are
constexpr uint32_t FAILSAFE_HARD_MS = 1500;   // still nothing after this long => full failsafe: disarmed (re-arming needs a disarm first), lights off
// Why two stages: on a congested Wi-Fi the commands arrive in bursts with gaps of a few hundred ms; a full failsafe at every gap threw the car out of armed state
// and made the lights flicker.
constexpr int8_t ARM_MAX_THROTTLE = 5;   // throttle must be within +-5 % to arm

// ---- camera ----------------------------------------------------------------------------------------------------
// Lower resolution / more compression = faster frames = less delay. VGA at about 20 fps is the starting point.
#ifndef CAM_FRAME_SIZE
#define CAM_FRAME_SIZE FRAMESIZE_VGA       // FRAMESIZE_QVGA 320x240, _VGA 640x480, _SVGA 800x600
#endif
#ifndef CAM_JPEG_QUALITY
#define CAM_JPEG_QUALITY 12                // 10 (best) .. 63 (smallest); 12 is a good start for VGA
#endif
#ifndef CAM_MAX_FPS
#define CAM_MAX_FPS 25
#endif
#ifndef CAM_VFLIP
#define CAM_VFLIP 0                        // 1 if the camera is mounted upside down
#endif
#ifndef CAM_HMIRROR
#define CAM_HMIRROR 0
#endif
constexpr int CAM_XCLK_HZ = 17000000;   // 17 MHz: rock solid on the S3 car; at 20 MHz the video stalled and the relay link dropped (also adjustable on the /cam page)
// The camera is started this long after boot (Wi-Fi, relay and OTA run in the meantime). Spreads the start-up current peaks out:
// a weak 5 V supply browns out when camera and Wi-Fi start together. Set 0 for an immediate start (-DCAM_START_DELAY_MS=0).
#ifndef CAM_START_DELAY_MS
#define CAM_START_DELAY_MS 30000UL
#endif

// ---- timing ----------------------------------------------------------------------------------------------------
constexpr uint32_t STATUS_PERIOD_MS = 1000;  // status line to the cockpit and the serial monitor
