// The stream object's decisions about one order over four weekdays, in minutes
// from the first midnight; restated because the object needs the Workers
// runtime. One of the days may be a holiday, which the server can't know. An
// order sent before its session ends trades that day; one sent later or on a
// holiday waits as a pre-order for the next trading day. Nothing fills it, the
// socket always connects, and reading the orders fails a few times.
type Session = "regular" | "after_hours" | "emerging";

const DAY = 1440;
const OPEN = 510;
const CLOSE = 905;
const CHECK = 5;
const GRACE = 15;
const FINAL_CHECK = 15;
const SPAN: Record<Session, [number, number]> = { regular: [510, 815], after_hours: [840, 875], emerging: [540, 905] };
// When the last call is, five minutes before the span ends
const REPORTS = 5;

let session: Session = "regular";
let holiday = 9;
let now = 0;
let sentAt = 0;
let alarm: number | null = null;
let graceUntil = 0;
let armed = false;
let waiting = false;
let spanDay = -1;
let checkedAt = 0;
let finalCheckBy = 0;
let failed = 0;

const at = (day: number, minute: number) => day * DAY + minute;
const today = () => Math.floor(now / DAY);
const inWindow = () => now % DAY >= OPEN && now % DAY < CLOSE;
const nextOpen = () => at(now % DAY < OPEN ? today() : today() + 1, OPEN);

const trades = () => [0, 1, 2, 3].find((d) => d !== holiday && sentAt < at(d, SPAN[session][1] - REPORTS)) ?? 3;

const check = (readable: boolean) => {
  checkedAt = readable ? now : now - CHECK + 1;
  if (!readable) return false;
  // Any order with open shares counts as live in its session, also on a holiday
  spanDay = now < at(today(), SPAN[session][1]) && now < at(trades() + 1, 0) ? today() : -1;
  waiting = now < at(trades(), OPEN);
  return true;
};

export const send = (when: 420 | 600 | 820 | 870 | 892 | 1200, kind: Session, off: 0 | 1 | 2 | 9) => {
  if (sentAt !== 0) return;
  session = kind;
  holiday = off;
  now = when;
  sentAt = when;
  graceUntil = when + GRACE;
  armed = true;
  alarm = when;
};

export const alarmRings = (readable: boolean) => {
  if (alarm === null || (!readable && failed >= 2)) return;
  if (!readable) failed += 1;
  now = alarm;
  if (!inWindow()) {
    if (finalCheckBy !== 0 && !check(readable) && now < finalCheckBy) {
      alarm = now + 1;
      return;
    }
    spanDay = -1;
    checkedAt = 0;
    finalCheckBy = 0;
    alarm = armed || waiting ? nextOpen() : null;
    return;
  }
  finalCheckBy = now + FINAL_CHECK;
  const inGrace = now < graceUntil;
  const from = at(spanDay, SPAN[session][0]);
  const to = at(spanDay, SPAN[session][1]);
  const due = now - checkedAt >= CHECK || (spanDay >= 0 && checkedAt < to && to <= now);
  const checked = !due || inGrace || check(readable);
  if (!inGrace) {
    const start = at(spanDay, SPAN[session][0]);
    if (spanDay < 0 || now < start || now >= at(spanDay, SPAN[session][1])) {
      if (!checked) alarm = now + 1;
      else if (spanDay >= 0 && now < start) alarm = start;
      else {
        armed = waiting;
        finalCheckBy = 0;
        alarm = waiting ? nextOpen() : null;
      }
      return;
    }
  }
  if (!checked) {
    alarm = now + 1;
    return;
  }
  // It rings each minute: those that change nothing are drawn together
  const marks = [now + 60, at(today(), CLOSE), graceUntil, from, to, at(spanDay, SPAN[session][1])];
  alarm = Math.min(...marks.filter((m) => m > now));
};

const over = () => sentAt !== 0 && now >= at(trades(), SPAN[session][1] - REPORTS);

export const theOrderIsWatchedUntilItsSessionIsOver = () => sentAt === 0 || over() || (alarm !== null && alarm <= Math.max(now + 60, at(trades(), SPAN[session][0])));

export const theStreamSleepsSoonAfter = () => !over() || alarm === null || alarm <= at(trades() + 1, OPEN + 5);
