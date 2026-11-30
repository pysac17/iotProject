#pragma once
#include <Arduino.h>
// Shared between collin (fills it in) and sachi (sends it as JSON).
// Fields match the progress report's Data schema.

enum class FocusState { Focused, Restless, Away };

struct Telemetry {
  int        lightPct;      // 0..100
  float      tempC;
  float      motionRmsG;
  int        motionSpikes;
  FocusState state;
  uint32_t   sessionS;
};
