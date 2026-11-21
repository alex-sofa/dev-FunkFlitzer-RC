// Output mode switch, in its own file so camera_pins.h (included before config.h) can use it: -DOUTPUT_HBRIDGE=1 selects the DC motor driver mode.
#pragma once
#ifndef OUTPUT_HBRIDGE
#define OUTPUT_HBRIDGE 0
#endif
