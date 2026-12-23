/** Stands in for `cloudflare:workers` in the local build: the same Durable Object classes, run by this folder's host. */
export class DurableObject<Env = unknown> {
  protected ctx: DurableObjectState;
  protected env: Env;
  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
