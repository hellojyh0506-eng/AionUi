/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

export const CHECKIN_RESET_HOUR_CST = 8;
export const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Returns the active daily check-in cycle key (`YYYY-MM-DD`) based on a
 * Beijing Time (UTC+8) 08:00 boundary:
 * - `08:00:00 CST` to next day `07:59:59 CST` shares the same cycle key.
 */
export function getCheckinCycleKey(nowMs: number = Date.now()): string {
  const shifted = new Date(nowMs + CST_OFFSET_MS - CHECKIN_RESET_HOUR_CST * 3600 * 1000);
  const year = shifted.getUTCFullYear();
  const month = pad2(shifted.getUTCMonth() + 1);
  const day = pad2(shifted.getUTCDate());
  return `${year}-${month}-${day}`;
}

/**
 * Returns the Unix timestamp (in ms) of the next 08:00:00 CST reset boundary.
 */
export function getNextCheckinResetMs(nowMs: number = Date.now()): number {
  const shiftedMs = nowMs + CST_OFFSET_MS - CHECKIN_RESET_HOUR_CST * 3600 * 1000;
  const nextShiftedDayStartMs = (Math.floor(shiftedMs / DAY_MS) + 1) * DAY_MS;
  return nextShiftedDayStartMs - CST_OFFSET_MS + CHECKIN_RESET_HOUR_CST * 3600 * 1000;
}

/**
 * Returns milliseconds remaining until the next 08:00:00 CST boundary (clamped to >= 1000ms).
 */
export function msUntilNextCheckinCycle(nowMs: number = Date.now()): number {
  return Math.max(1000, getNextCheckinResetMs(nowMs) - nowMs);
}

/**
 * Returns hours remaining in the current check-in bonus window (preferring server `expiredTimeSec` when valid).
 */
export function getHoursLeftInCheckinCycle(expiredTimeSec?: number, nowMs: number = Date.now()): number {
  if (expiredTimeSec && expiredTimeSec > 0) {
    return Math.max(1, Math.ceil((expiredTimeSec * 1000 - nowMs) / 3600000));
  }
  return Math.max(1, Math.ceil((getNextCheckinResetMs(nowMs) - nowMs) / 3600000));
}
