// The stream object's decisions, minute by minute, with an order open all
// along and nobody polling; restated because the object needs the Workers
// runtime. How long E.SUN keeps a connection isn't known: here every one
// opens and then lives for `lifetime` minutes. One that lasted a minute
// resets the backoff to 2 seconds, so its reconnect falls in the same minute.
const HOUR = 60;
const CHECK = 5;
const GRACE = 15;
const MAX_RECONNECTS_PER_HOUR = 20;
const END = 100;

let lifetime: 0 | 1 | 2 | 60 = 0;
let now = 0;
let ws = false;
let openedAt = 0;
let checkedAt = -CHECK;
// The last time today's orders were read, by a check or on connecting
let readAt = 0;
let retryAt = 0;
let reconnects: number[] = [];
let alarm = 0;

const run = () => {
  const inGrace = now < 1 + GRACE;
  const unwatched = !ws && now < retryAt;
  if (now - checkedAt >= CHECK && (!inGrace || unwatched)) checkedAt = readAt = now;
  if (!ws && now >= retryAt) {
    reconnects = reconnects.filter((t) => now - t < HOUR);
    if (reconnects.length >= MAX_RECONNECTS_PER_HOUR) retryAt = reconnects[0]! + HOUR;
    else {
      reconnects = [...reconnects, now];
      ws = true;
      openedAt = readAt = now;
    }
  }
  alarm = ws ? now + 1 : Math.min(retryAt, Math.max(now + 1, checkedAt + CHECK));
};

export const orderIsWatched = (each: 1 | 2 | 60) => {
  if (lifetime !== 0) return;
  lifetime = each;
  now = 1;
  run();
};

export const minutePasses = () => {
  if (lifetime === 0 || now >= END) return;
  now += 1;
  if (ws && now - openedAt >= lifetime) {
    ws = false;
    run();
    return;
  }
  if (now >= alarm) run();
};

// The check interval, and a minute's tick: with no socket, reading the orders is the only way to see a change
export const openOrdersAreCheckedWhileDisconnected = () => lifetime === 0 || ws || now - readAt <= CHECK + 1;
