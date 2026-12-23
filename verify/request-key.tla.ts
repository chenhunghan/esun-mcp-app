// One request of the session object, restated because the object needs the
// Workers runtime. It reads the saved key, opens it, and logs in unless
// there's a login for that key, or fails when another call has read a newer
// key by then. Each await on the vault or E.SUN is its own step, and the owner
// may save a new key or remove it between any two, or another call may log in
// with the key saved by then. A market-data token is asked for with the same
// login.
type Key = 1 | 2;
type Phase = "idle" | "opening" | "hasKey" | "loggingIn" | "sealingLogin" | "ready" | "sent" | "sealingMarketToken" | "done" | "failed";

let saved: Key | 0 = 1;
let newKeySaved = false;
let removals = 0;
let loaded: Key | 0 = 0;
// The newest key any call has read
let newest: Key | 0 = 0;
let session: { id: number; key: Key } | null = null;
let logins = 0;
let storedLogin: Key | 0 = 0;
let storedMarketToken: Key | 0 = 0;

let phase: Phase = "idle";
let requests = 0;
// What this request holds
let key: Key | 0 = 0;
let removalsSeen = 0;
let login: { id: number; key: Key } | null = null;
let forgetting = false;

export const ownerSavesNewKey = () => {
  if (newKeySaved || forgetting) return;
  newKeySaved = true;
  saved = 2;
};

export const ownerRemovesKey = () => {
  if (saved === 0 || forgetting || removals > 0) return;
  saved = 0;
  forgetting = true;
};

export const forget = () => {
  if (!forgetting) return;
  forgetting = false;
  removals += 1;
  loaded = 0;
  session = null;
  storedLogin = 0;
  storedMarketToken = 0;
};

export const anotherCallLogsIn = () => {
  if (saved === 0 || forgetting || loaded >= saved) return;
  logins += 1;
  newest = saved;
  loaded = saved;
  session = { id: logins, key: saved };
  storedLogin = saved;
};

export const readSavedKey = () => {
  if (phase !== "idle" || requests >= 2) return;
  requests += 1;
  removalsSeen = removals;
  if (saved === 0) {
    loaded = 0;
    phase = "failed";
    return;
  }
  key = saved;
  newest = saved;
  phase = loaded === key ? "hasKey" : "opening";
};

export const openKey = () => {
  if (phase !== "opening" || key === 0) return;
  if (removals === removalsSeen && loaded < key) {
    loaded = key;
    session = null;
  }
  phase = "hasKey";
};

export const findLogin = () => {
  if (phase !== "hasKey" || key === 0) return;
  login = session !== null && session.key === key ? session : null;
  phase = login !== null ? "ready" : key < newest ? "failed" : "loggingIn";
};

export const esunAnswersLogin = () => {
  if (phase !== "loggingIn" || key === 0) return;
  logins += 1;
  login = { id: logins, key };
  if (loaded === key) {
    session = login;
    phase = "sealingLogin";
  } else phase = "ready";
};

export const storeLogin = () => {
  if (phase !== "sealingLogin" || login === null) return;
  if (session !== null && session.id === login.id) storedLogin = login.key;
  phase = "ready";
};

export const send = () => {
  if (phase !== "ready") return;
  phase = "sent";
};

export const fugleAnswers = () => {
  if (phase !== "sent") return;
  phase = "sealingMarketToken";
};

export const storeMarketToken = () => {
  if (phase !== "sealingMarketToken" || key === 0) return;
  if (loaded === key) storedMarketToken = key;
  phase = "done";
};

export const nextRequest = () => {
  if (phase !== "done" && phase !== "failed") return;
  phase = "idle";
  key = 0;
  login = null;
};

export const signedWithTheTokensOwnKey = () => phase !== "sent" || (login !== null && login.key === key);

export const nothingLeftOfARemovedKey = () => saved !== 0 || forgetting || (storedLogin === 0 && storedMarketToken === 0);
