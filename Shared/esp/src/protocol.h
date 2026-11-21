// Control frame shared by browser (control.js), phone app (ControlFrame.kt) and this firmware.
// Definition and reference vectors: Shared/protocol/PROTOCOL.md and vectors.txt. Keep the implementations in sync.
// This file is shared by AndroidPilot_Bridge and ESPPilot (PlatformIO library in Shared/esp).
#pragma once
#include <stdint.h>
#include <string.h>

namespace proto {

constexpr uint8_t SYNC = 0xA5;
constexpr uint8_t FRAME_LEN = 6;
constexpr uint8_t FLAG_ARM = 0x01;
constexpr uint8_t FLAG_LIGHTS = 0x02;  // independent of ARM

struct Command {
  uint8_t seq;
  int8_t steer;     // -100 .. +100 (percent, + = right)
  int8_t throttle;  // -100 .. +100 (percent, + = forward)
  uint8_t flags;
};

// CRC-8, polynomial 0x07, init 0, no reflection.
inline uint8_t crc8(const uint8_t* data, uint8_t len) {
  uint8_t crc = 0;
  for (uint8_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (uint8_t b = 0; b < 8; b++) crc = (crc & 0x80) ? (uint8_t)((crc << 1) ^ 0x07) : (uint8_t)(crc << 1);
  }
  return crc;
}

// Byte-stream parser: tolerant of garbage (e.g. the ESP8266 boot ROM message) and of lost bytes.
class Parser {
 public:
  // Returns true when `out` holds a complete, CRC-valid command.
  bool feed(uint8_t byte, Command& out) {
    buf_[len_++] = byte;
    for (;;) {
      while (len_ > 0 && buf_[0] != SYNC) dropFirst();
      if (len_ < FRAME_LEN) return false;
      if (crc8(buf_, FRAME_LEN - 1) == buf_[FRAME_LEN - 1]) {
        out.seq = buf_[1];
        out.steer = clamp100((int8_t)buf_[2]);
        out.throttle = clamp100((int8_t)buf_[3]);
        out.flags = buf_[4];
        len_ = 0;
        return true;
      }
      dropFirst();  // bad CRC: this SYNC was a false start, look for the next one
      if (len_ < FRAME_LEN) return false;
    }
  }

  /** Bytes thrown away so far (garbage between frames, frames with a bad CRC). For the debug page. */
  uint32_t dropped() const { return dropped_; }

 private:
  static int8_t clamp100(int8_t v) { return v > 100 ? 100 : (v < -100 ? -100 : v); }
  void dropFirst() {
    len_--;
    dropped_++;
    memmove(buf_, buf_ + 1, len_);
  }
  uint32_t dropped_ = 0;
  uint8_t buf_[FRAME_LEN] = {0};
  uint8_t len_ = 0;
};

}  // namespace proto
