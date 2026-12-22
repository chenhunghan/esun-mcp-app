// The stream object's decisions around the emerging board's close, in minutes
// after 14:00; restated because the object needs the Workers runtime. The
// order trades until 15:00; its span and the stream's window both end at
// 15:05. Connecting can fail, which backs off up to 5 minutes (4 with the
// jitter), and so can reading the orders. The order may have been placed at
// 14:52, which holds off checks while a socket is open or being opened.
// Frames aren't relied on: the last fill's may be lost with the socket.
const CHECK = 5;
const TRADING_ENDS = 60;
const WINDOW_ENDS = 65;
const GRACE = 15;
const FINAL_CHECK = 15;

let now = 50;
let graceUntil = 0;
let ws = false;
let checkedAt = 40;
let retryAt = 0;
let finalCheckBy = 0;
let alarm: number | null = 50;
let filled = false;
let recorded = false;
let failures = 0;
let gaveUp = false;

const check = (readable: boolean) => {
  checkedAt = readable ? now : now - CHECK + 1;
  if (readable) recorded = filled;
  return readable;
};

export const placeOrderAt1452 = () => {
  if (now !== 52 || graceUntil !== 0) return;
  graceUntil = now + GRACE;
  checkedAt = 0;
  alarm = now;
};

export const lastFill = () => {
  if (filled || now > TRADING_ENDS) return;
  filled = true;
};

export const alarmRings = (connects: boolean, backoff: 4 | 5, readable: boolean) => {
  if (alarm === null || now < alarm) return;
  if (now >= WINDOW_ENDS) {
    ws = false;
    if (finalCheckBy !== 0 && !check(readable)) {
      if (now < finalCheckBy) {
        alarm = now + 1;
        return;
      }
      gaveUp = true;
    }
    finalCheckBy = 0;
    alarm = null;
    return;
  }
  finalCheckBy = now + FINAL_CHECK;
  const inGrace = now < graceUntil;
  const unwatched = !ws && now < retryAt;
  if (now - checkedAt >= CHECK && (!inGrace || unwatched)) check(readable);
  if (!inGrace && recorded) {
    // No shares left open
    ws = false;
    finalCheckBy = 0;
    alarm = null;
    return;
  }
  if (!ws && now >= retryAt) {
    if (connects) {
      ws = true;
      retryAt = 0;
      failures = 0;
      if (readable) recorded = filled;
    } else {
      failures = Math.min(failures + 1, 8);
      // 2, 4, 8, 16, 32 and 64 seconds come first
      retryAt = now + (failures <= 5 ? 1 : failures <= 7 ? 2 : backoff);
    }
  }
  alarm = ws ? now + 1 : Math.min(retryAt, Math.max(now + 1, checkedAt + CHECK));
};

export const socketCloses = () => {
  if (!ws) return;
  ws = false;
  retryAt = now;
  alarm = now;
};

export const minutePasses = () => {
  if (now >= 85 || (alarm !== null && alarm <= now)) return;
  now += 1;
};

// Unless E.SUN couldn't be read for ten minutes after the close
export const everyFillIsRecordedBeforeTheStreamSleeps = () => alarm !== null || !filled || recorded || (gaveUp && now >= WINDOW_ENDS + 10);
