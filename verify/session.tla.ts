// EsunSession's shared login, restated: the session object imports the
// Workers runtime, which the checker can't load. A Durable Object runs other
// calls while it awaits E.SUN or another object, so each such await is its
// own step; storage answers in order, so reading it is part of the step it's
// in. Two reads hold the same token when E.SUN stops taking it, and the owner
// saves a new key, which logs in with it. E.SUN may refuse any login: that key's
// isn't tried again, except once by the owner, who asks about the key they saw:
// another may be saved and refused before the question arrives. One more read
// stops between reading the key and using it, for as long as the rest takes.

type Reader = "a" | "b";
type Session = { token: number; version: number };
type Read = { phase: "idle" | "waiting" | "sending" | "waitingFresh" | "retrying" | "done" | "failed"; login: number; token: number };

const idle: Read = { phase: "idle", login: 0, token: 0 };

let savedVersion = 1;
let loadedVersion = 1;
// The newest key any call has read
let newest = 1;
let session: Session | null = { token: 1, version: 1 };
// The sealed copy in the object's storage, read back after a restart
let stored: Session | null = { token: 1, version: 1 };
let inFlight: { id: number; version: number }[] = [];
// The login new callers join, 0 for none
let loggingIn = 0;
let lastLogin = 0;
// Each login's token is new, so comparing tokens here is comparing session
// objects there
let tokensIssued = 1;
let expiredUpTo = 0;
// Logins a refused token started, by key version (not ones it joined, not the owner's)
let refusalLogins = [0, 0, 0];
let read: Record<Reader, Read> = { a: idle, b: idle };
let reconfigure: { phase: "idle" | "waiting" | "ok" | "refused"; login: number; version: number; loginVersion: number } = { phase: "idle", login: 0, version: 0, loginVersion: 0 };
// The version of the key in the object's record of a refused login, 0 for none
let refusedVersion = 0;
// E.SUN's last answer to a login with each key
let lastAnswer: ("none" | "ok" | "refused")[] = ["none", "ok", "none"];
let triedUnasked = false;
let askedAgain = false;
// The key version the owner's question is about while it's on its way, 0 for none
let asking = 0;
// The key version the slow read holds, 0 before and after
let held = 0;
let slowReadCame = false;

const credentials = () => {
  newest = savedVersion;
  if (loadedVersion !== savedVersion) {
    loadedVersion = savedVersion;
    session = null;
  }
  return loadedVersion;
};

// One step here as in the object, which keeps a restored session only if no
// other call set or dropped one while it waited, and only of the loaded key
const restore = (version: number) => {
  if (session === null && loadedVersion === version && stored !== null && stored.version === version) session = stored;
};

const drop = () => {
  session = null;
  stored = null;
};

const joinable = (version: number) => inFlight.some((l) => l.id === loggingIn && l.version === version);

// The login to wait for, or null when E.SUN refused this key's
const startLogin = (version: number, again = 0) => {
  if (joinable(version)) return loggingIn;
  if (refusedVersion === version && again !== version) return null;
  if (version < newest) return null;
  if (lastAnswer[version] === "refused" && again !== version) triedUnasked = true;
  lastLogin += 1;
  inFlight = [...inFlight, { id: lastLogin, version }];
  loggingIn = lastLogin;
  return lastLogin;
};

const remember = (version: number, refused: boolean) => {
  lastAnswer = lastAnswer.map((a, v) => (v !== version ? a : refused ? "refused" : "ok"));
  if (refusedVersion > version) return;
  refusedVersion = refused ? version : 0;
};

// A session to use now, the id of the login to wait for, or null
const login = (fresh: boolean): Session | number | null => {
  const version = credentials();
  if (!fresh) {
    restore(version);
    if (session !== null && session.version === version) return session;
  }
  return startLogin(version);
};

const relogin = (refused: number): Session | number | null => {
  const version = credentials();
  restore(version);
  if (session !== null && session.token !== refused && session.version === version) return session;
  if (joinable(version)) return loggingIn;
  drop();
  const id = startLogin(version);
  if (id !== null) refusalLogins = refusalLogins.map((n, v) => (v === version ? n + 1 : n));
  return id;
};

export const tokenExpires = () => {
  if (expiredUpTo !== 0) return;
  expiredUpTo = tokensIssued;
};

export const begin = (r: Reader) => {
  if (read[r].phase !== "idle") return;
  const s = login(false);
  if (s === null) read = { ...read, [r]: { phase: "failed", login: 0, token: 0 } };
  else read = { ...read, [r]: typeof s === "number" ? { phase: "waiting", login: s, token: 0 } : { phase: "sending", login: 0, token: s.token } };
};

export const answer = (r: Reader) => {
  const { phase, token } = read[r];
  const refused = token <= expiredUpTo;
  if (phase === "retrying") read = { ...read, [r]: { ...read[r], phase: refused ? "failed" : "done" } };
  if (phase !== "sending") return;
  if (!refused) {
    read = { ...read, [r]: { ...read[r], phase: "done" } };
    return;
  }
  const s = relogin(token);
  if (s === null) read = { ...read, [r]: { phase: "failed", login: 0, token: 0 } };
  else read = { ...read, [r]: typeof s === "number" ? { phase: "waitingFresh", login: s, token: 0 } : { phase: "retrying", login: 0, token: s.token } };
};

// A login answers; only one with the key now loaded becomes the session
export const loginDone = (i: 0 | 1 | 2) => {
  const done = inFlight[i];
  if (done === undefined) return;
  remember(done.version, false);
  tokensIssued += 1;
  const s: Session = { token: tokensIssued, version: done.version };
  if (loadedVersion === done.version) {
    session = s;
    stored = s;
  }
  inFlight = inFlight.filter((l) => l.id !== done.id);
  if (loggingIn === done.id) loggingIn = 0;
  for (const r of ["a", "b"] as const) {
    const w = read[r];
    if (w.login !== done.id) continue;
    if (w.phase === "waiting") read = { ...read, [r]: { phase: "sending", login: 0, token: s.token } };
    if (w.phase === "waitingFresh") read = { ...read, [r]: { phase: "retrying", login: 0, token: s.token } };
  }
  if (reconfigure.phase === "waiting" && reconfigure.login === done.id) reconfigure = { ...reconfigure, phase: "ok", loginVersion: done.version };
};

export const loginRefused = (i: 0 | 1 | 2) => {
  const done = inFlight[i];
  if (done === undefined) return;
  remember(done.version, true);
  inFlight = inFlight.filter((l) => l.id !== done.id);
  if (loggingIn === done.id) loggingIn = 0;
  for (const r of ["a", "b"] as const) if (read[r].login === done.id) read = { ...read, [r]: { phase: "failed", login: 0, token: 0 } };
  if (reconfigure.phase === "waiting" && reconfigure.login === done.id) reconfigure = { ...reconfigure, phase: "refused" };
};

export const slowReadReadsKey = () => {
  if (slowReadCame) return;
  slowReadCame = true;
  newest = savedVersion;
  held = savedVersion;
};

export const slowReadGoesOn = () => {
  if (held === 0) return;
  if (loadedVersion < held) {
    loadedVersion = held;
    session = null;
  }
  restore(held);
  if (session === null || session.version !== held) startLogin(held);
  held = 0;
};

export const ownerAsksAgain = () => {
  if (askedAgain || refusedVersion === 0) return;
  askedAgain = true;
  asking = refusedVersion;
};

export const ownerTriesAgain = () => {
  if (asking === 0) return;
  startLogin(credentials(), asking);
  asking = 0;
};

export const ownerSavesNewKey = () => {
  if (savedVersion !== 1) return;
  savedVersion = 2;
};

export const reconfigureAfterSave = () => {
  if (reconfigure.phase !== "idle" || savedVersion !== 2) return;
  drop();
  const version = credentials();
  const id = startLogin(version);
  reconfigure = id === null ? { ...reconfigure, phase: "refused" } : { phase: "waiting", login: id, version, loginVersion: 0 };
};

// One refused token costs one fresh login, not one per request that held it.
// A new key needs its own, since a login with the old key can't stand in.
export const oneLoginPerExpiry = () => refusalLogins.every((n) => n <= 1);

// "Key saved and logged in" only after a login with that key
export const saveTestsNewKey = () => reconfigure.phase !== "ok" || reconfigure.loginVersion === reconfigure.version;

// More wrong tries could lock the owner's account
export const refusedLoginIsTriedOnlyByTheOwner = () => !triedUnasked;

export const sessionUsesLoadedKey = () => session === null || session.version === loadedVersion;
