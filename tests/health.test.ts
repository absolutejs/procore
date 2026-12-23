import { beforeEach, expect, test } from "bun:test";
import { createProcoreClient, ProcoreError } from "../src";
import { clearProcoreHealthLog, createProcoreHealthChecks } from "../src/health";
import { procoreHealthEvents } from "../src/healthLog";

type Fetch = NonNullable<Parameters<typeof createProcoreClient>[0]["fetch"]>;
const client = (fetch: Fetch, extra = {}) =>
  createProcoreClient({
    environment: "sandbox",
    accessToken: async () => "private-token",
    fetch,
    ...extra,
  });
const status = (code: number): Fetch => async () =>
  new Response("PRIVATE vendor body", { status: code });
const events = () =>
  procoreHealthEvents("api").map(({ key, kind }) => [key, kind]);
const check = async () => {
  const [found] = createProcoreHealthChecks({ graceMs: 0 });
  if (!found) throw new Error("no check");
  return found.check();
};

beforeEach(clearProcoreHealthLog);

test("each operation is recorded, a failure in Procore's terms", async () => {
  const hang: Fetch = (_url, init) =>
    new Promise((_, reject) =>
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
    );
  const cases: [Fetch, string, object?][] = [
    [status(401), "credentials"],
    [status(403), "permission"],
    [status(429), "busy"],
    [status(502), "down"],
    [async () => new Response("<html>"), "protocol"],
    [async () => new Response(JSON.stringify([{ id: "x" }])), "protocol"],
    [
      async () => {
        throw new TypeError("fetch failed");
      },
      "down",
    ],
    [hang, "timeout", { timeoutMs: 5 }],
    [
      async () => new Response(JSON.stringify([{ id: 1, name: "A" }])),
      "configuration",
      { maxBytes: 4 },
    ],
  ];
  for (const [fetch, kind, extra] of cases) {
    clearProcoreHealthLog();
    await expect(client(fetch, extra).vendors("42", "13")).rejects.toBeInstanceOf(
      ProcoreError,
    );
    expect(events()).toEqual([["vendors", kind]]);
  }
  clearProcoreHealthLog();
  await client(async () => new Response(JSON.stringify([{ id: 1, name: "A" }]))).vendors("42", "13");
  expect(events()).toEqual([["vendors", "success"]]);
});

test("codes and outcomes stay as they were", async () => {
  const hang: Fetch = (_url, init) =>
    new Promise((_, reject) =>
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
    );
  await expect(client(hang, { timeoutMs: 5 }).companies()).rejects.toMatchObject({
    code: "UNAVAILABLE",
    outcome: "rejected",
  });
});

test("a refused token fails at once, naming nothing private", async () => {
  await client(status(401))
    .companies()
    .catch(() => {});
  const result = await check();
  expect(result.status).toBe("fail");
  expect(result.message).toBe("Procore requests failed: it refuses the app's token");
  expect(result.observed?.failing).toEqual(["companies"]);
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|private-token/);
});

test("the caller's own mistakes and abort aren't recorded", async () => {
  const c = client(async () => new Response("[]"));
  await expect(c.projects("not-an-id")).rejects.toMatchObject({ code: "INVALID_ID" });
  await expect(c.deliveryLogs("42", "13", "2026-02-30")).rejects.toMatchObject({
    code: "INVALID_DATE",
  });
  const controller = new AbortController();
  const aborting = client(
    (_url, init) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      ),
    { signal: controller.signal },
  );
  const pending = aborting.companies();
  await Bun.sleep(5);
  controller.abort();
  await expect(pending).rejects.toBeInstanceOf(ProcoreError);
  expect(events()).toEqual([]);
});
