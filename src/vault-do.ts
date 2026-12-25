/**
 * The vault as a Durable Object (SQLite storage): "owner" (everything the
 * server keeps, see ./vault.ts), "demo" (the same for demo mode) and "keyring"
 * (the generated encryption key).
 * All share one class: another class would need a new migration in every
 * deployed copy's config.
 */
import { DurableObject } from "cloudflare:workers";
import { randomKeyHex } from "./crypto.js";
import type { Env } from "./env.js";
import type { Money } from "./esun/client.js";
import { Vault, type CredentialInfo, type Ending, type LoginBy, type OrderSettings, type SetupParts, type StoredEvent } from "./vault.js";

export class EsunVault extends DurableObject<Env> {
  private vault: Vault;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.vault = new Vault(ctx.storage);
  }

  /** Only called on the "keyring" instance. */
  async generatedKey(): Promise<string> {
    let key = await this.ctx.storage.get<string>("generated-key");
    if (!key) {
      key = randomKeyHex();
      await this.ctx.storage.put("generated-key", key);
    }
    return key;
  }

  credentials() {
    return this.vault.credentials();
  }
  saveCredentials(sealed: string, info: Omit<CredentialInfo, "savedAt">) {
    return this.vault.saveCredentials(sealed, info);
  }
  clearCredentials(version?: number) {
    return this.vault.clearCredentials(version);
  }
  settings() {
    return this.vault.settings();
  }
  saveSettings(change: Partial<OrderSettings>, version?: number) {
    return this.vault.saveSettings(change, version);
  }
  async keepSetupPart(id: string, part: keyof SetupParts, sealed: string, ttlMs: number): Promise<number | null> {
    const until = await this.vault.keepSetupPart(id, part, sealed, ttlMs);
    if (until !== null) await this.ctx.storage.setAlarm(until);
    return until;
  }
  setupParts(id: string) {
    return this.vault.setupParts(id);
  }
  finishSetup(id: string, parts: SetupParts, sealed: string, info: Omit<CredentialInfo, "savedAt">) {
    return this.vault.finishSetup(id, parts, sealed, info);
  }
  replaceCredentials(version: number, sealed: string, info: Omit<CredentialInfo, "savedAt">) {
    return this.vault.replaceCredentials(version, sealed, info);
  }
  endConnection(id: string, how: Ending, ttlMs: number) {
    return this.vault.endConnection(id, how, ttlMs);
  }
  async dropSetup(): Promise<void> {
    await this.vault.dropSetup();
  }
  /** Deletes the files and password of steps nobody finished. */
  async alarm(): Promise<void> {
    const later = await this.vault.dropSetup(true);
    if (later !== null) await this.ctx.storage.setAlarm(later);
  }
  rateLimit(bucket: string, limit: number, windowMs: number) {
    return this.vault.rateLimit(bucket, limit, windowMs);
  }
  loginAttempt(by: LoginBy) {
    return this.vault.loginAttempt(by);
  }
  loginAnswered() {
    return this.vault.loginAnswered();
  }
  pinAttempt(client: string, pinTag: string) {
    return this.vault.pinAttempt(client, pinTag);
  }
  pinCorrect(client: string, at: number) {
    return this.vault.pinCorrect(client, at);
  }
  cacheGet(key: string) {
    return this.vault.cacheGet(key);
  }
  cacheLookup(key: string) {
    return this.vault.cacheLookup(key);
  }
  cachePut(key: string, sealed: string, ttlMs: number, generation?: number) {
    return this.vault.cachePut(key, sealed, ttlMs, generation);
  }
  cacheDrop(prefix?: string) {
    return this.vault.cacheDrop(prefix);
  }
  reserveOrder(amountTwd: number, orderValueTwd?: number, shrinks?: boolean, money?: Money) {
    return this.vault.reserveOrder(amountTwd, orderValueTwd, shrinks, money);
  }
  releaseOrder(day: string, amountTwd: number, money?: Money) {
    return this.vault.releaseOrder(day, amountTwd, money);
  }
  budget(money?: Money) {
    return this.vault.budget(money);
  }
  createTicket(id: string, sealed: string, ttlMs: number) {
    return this.vault.createTicket(id, sealed, ttlMs);
  }
  takeTicket(id: string, by?: OrderSettings["confirm"]) {
    return this.vault.takeTicket(id, by);
  }
  peekTicket(id: string) {
    return this.vault.peekTicket(id);
  }
  declineTicket(id: string, result: string) {
    return this.vault.declineTicket(id, result);
  }
  settleTicket(id: string, result: string) {
    return this.vault.settleTicket(id, result);
  }
  ticketResult(id: string) {
    return this.vault.ticketResult(id);
  }
  answeredTickets() {
    return this.vault.answeredTickets();
  }
  appendEvent(e: Omit<StoredEvent, "seq">) {
    return this.vault.appendEvent(e);
  }
  orderSnapshot() {
    return this.vault.orderSnapshot();
  }
  commitOrderChanges(version: number, events: Omit<StoredEvent, "seq">[], sealed: string, ttlMs: number, key: number) {
    return this.vault.commitOrderChanges(version, events, sealed, ttlMs, key);
  }
  events(afterSeq: number, limit?: number) {
    return this.vault.events(afterSeq, limit);
  }
  lastEventSeq() {
    return this.vault.lastEventSeq();
  }
}
