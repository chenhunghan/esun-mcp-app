import { expect, it } from "vitest";
import worker from "../src/index.js";

const visit = (url: string) => worker.fetch(new Request(url) as never, {} as never, {} as ExecutionContext);

it("moves plain HTTP to HTTPS before anything is answered", async () => {
  const res = await visit("http://esun.example.workers.dev/authorize?a=1");
  expect([res.status, res.headers.get("Location")]).toEqual([308, "https://esun.example.workers.dev/authorize?a=1"]);
});
