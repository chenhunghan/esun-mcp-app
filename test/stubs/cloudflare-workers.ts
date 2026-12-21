// `cloudflare:workers` exists only in workerd; the OAuth provider imports it at load.
export class DurableObject {
  constructor(
    public ctx: unknown,
    public env: unknown,
  ) {}
}
export class WorkerEntrypoint {}
export class RpcTarget {}
export const env = {};
