import { describe, expect, it, vi } from "vitest";
import { sessionOf, streamOf, type Env } from "../src/env.js";

describe("the objects that talk to E.SUN", () => {
  it.each([
    ["ESUN", sessionOf],
    ["STREAM", streamOf],
  ] as const)("%s is asked for near Taiwan, whichever call creates it", (binding, stubOf) => {
    const get = vi.fn();
    stubOf({ [binding]: { idFromName: (n: string) => n, get } } as unknown as Env);
    expect(get).toHaveBeenCalledExactlyOnceWith("owner", { locationHint: "apac-ne" });
  });
});
