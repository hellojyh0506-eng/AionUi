/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  getCheckinCycleKey,
  getHoursLeftInCheckinCycle,
  getNextCheckinResetMs,
  msUntilNextCheckinCycle,
} from '@/renderer/utils/dailyCheckinCycle';

describe('dailyCheckinCycle (08:00 CST boundary)', () => {
  it('rolls the cycle key over at 08:00:00 Beijing Time (UTC+8)', () => {
    const beforeEight = Date.parse('2026-12-02T07:59:59+08:00');
    const atEight = Date.parse('2026-12-02T08:00:00+08:00');
    const lateNight = Date.parse('2026-12-02T23:59:59+08:00');
    const earlyNextMorning = Date.parse('2026-12-03T07:59:59+08:00');
    const nextEight = Date.parse('2026-12-03T08:00:00+08:00');

    expect(getCheckinCycleKey(beforeEight)).toBe('2026-12-01');
    expect(getCheckinCycleKey(atEight)).toBe('2026-12-02');
    expect(getCheckinCycleKey(lateNight)).toBe('2026-12-02');
    expect(getCheckinCycleKey(earlyNextMorning)).toBe('2026-12-02');
    expect(getCheckinCycleKey(nextEight)).toBe('2026-12-03');
  });

  it('computes the exact next 08:00:00 CST reset timestamp and remaining delay', () => {
    const t0759 = Date.parse('2026-12-02T07:59:00+08:00');
    expect(getNextCheckinResetMs(t0759)).toBe(Date.parse('2026-12-02T08:00:00+08:00'));
    expect(msUntilNextCheckinCycle(t0759)).toBe(60_000);

    const t0800 = Date.parse('2026-12-02T08:00:00+08:00');
    expect(getNextCheckinResetMs(t0800)).toBe(Date.parse('2026-12-03T08:00:00+08:00'));
    expect(msUntilNextCheckinCycle(t0800)).toBe(24 * 3600 * 1000);
  });

  it('computes remaining hours from expiredTimeSec or next 08:00 CST reset', () => {
    const t0900 = Date.parse('2026-12-02T09:00:00+08:00');
    expect(getHoursLeftInCheckinCycle(undefined, t0900)).toBe(23);

    const customExpSec = Math.floor(Date.parse('2026-12-02T11:30:00+08:00') / 1000);
    expect(getHoursLeftInCheckinCycle(customExpSec, t0900)).toBe(3);
  });
});
