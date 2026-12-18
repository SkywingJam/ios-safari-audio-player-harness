// PEQ profiles used by scenarios. "A" is the prototype's default test profile (same text as
// harness/pages/prototypes/index.html DEFAULT_A), "B" is its preamp alone, "off" is bypass.
export const PROFILE_A = `Preamp: -4.2 dB
Filter  1: ON  LSC  Fc 40 Hz  Gain -3 dB  Q 0.71
Filter  2: ON  PK  Fc 130 Hz  Gain 2.5 dB  Q 0.5
Filter  3: ON  PK  Fc 1500 Hz  Gain -1 dB  Q 0.5
Filter  4: ON  PK  Fc 3460 Hz  Gain 3.5 dB  Q 1.7
Filter  5: ON  PK  Fc 6250 Hz  Gain -4.5 dB  Q 7
Filter  6: ON  PK  Fc 8000 Hz  Gain -4 dB  Q 3
Filter  7: ON  PK  Fc 10000 Hz  Gain 1 dB  Q 2
Filter  8: ON  PK  Fc 10100 Hz  Gain 4 dB  Q 3
Filter  9: ON  PK  Fc 12100 Hz  Gain -4 dB  Q 8
Filter 10: ON  PK  Fc 14148 Hz  Gain -10 dB  Q 8`;
export const PROFILE_B = 'Preamp: -4.2 dB';

export const PROFILES = { off: null, A: PROFILE_A, B: PROFILE_B };
