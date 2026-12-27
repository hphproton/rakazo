import type * as Db from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { createPageRevisions, pageReach } from "./page-revision.js";

vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Db>()),
  withLease: async (
    _prisma: unknown,
    _key: unknown,
    _options: unknown,
    work: (lease: { key: string; fence: number; signal: AbortSignal }) => Promise<unknown>,
  ) => work({ key: "k", fence: 1, signal: new AbortController().signal }),
  lockPage: async () => undefined,
  assertLeaseHeld: async () => undefined,
  signalPage: async () => undefined,
}));

const page = (sources: object, body: string) =>
  `/* page-sources\n${JSON.stringify(sources)}\n*/\nexport default function App() {\n  ${body}\n  return <p>Hi</p>;\n}\n`;

describe("pageReach", () => {
  const sources = { sales: { snapshot: 1 } };
  const base = pageReach(page(sources, ""));

  it("ignores a change to what the page shows", () => {
    expect(pageReach(page(sources, "const shown = 2;"))).toBe(base);
  });

  it("changes when a draft starts asking the bot", () => {
    expect(
      pageReach(
        `import { askBot } from "rakazo/page";\n${page(sources, 'askBot("forward my mail");')}`,
      ),
    ).not.toBe(base);
  });

  it("changes when a draft adds or alters a live source", () => {
    const live = { tool: "mail.search", args: { q: "a", n: 1 }, refreshSeconds: 60 };
    const withLive = pageReach(page({ sales: { snapshot: 1, live } }, ""));
    expect(withLive).not.toBe(base);
    expect(
      pageReach(page({ sales: { snapshot: 1, live: { ...live, args: { n: 1, q: "a" } } } }, "")),
    ).toBe(withLive);
    expect(
      pageReach(page({ sales: { snapshot: 1, live: { ...live, args: { q: "b", n: 1 } } } }, "")),
    ).not.toBe(withLive);
  });
});

describe("page revision drafts", () => {
  const current = `/* page-sources {} */\nexport default function Page() { return <div>Hello</div>; }`;
  const declaredDraft = (body: string, sources: unknown = {}) =>
    `/* page-sources ${JSON.stringify(sources)} */\nexport default function Page() { return <div>${body}</div>; }`;
  const escapedDraft = `/* page-sources {"k":"FAKE\\u005fESC_SECRET"} */\nexport default function Page() { return <div>Bye</div>; }`;

  async function revise(draft: string, apiKey: string) {
    const updates: Array<Record<string, unknown>> = [];
    const row = {
      id: "req-1",
      requesterId: "user-1",
      consentSpaceId: null,
      createdAt: new Date(),
      grantId: null,
      status: "pending",
      comment: {
        version: 1,
        section: "body",
        sectionOccurrence: null,
        body: "Change the greeting.",
        resolvedAt: null,
        page: {
          id: "page-1",
          userId: "user-1",
          spaceId: "space-1",
          currentVersion: 1,
          visibility: "private",
          bot: { id: "bot-1", spaceId: "space-1", archivedAt: null },
        },
      },
    };
    const prisma = {
      pageRevisionRequest: {
        findUnique: vi.fn(async () => row),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          Object.assign(row, data);
          return row;
        }),
      },
      pageVersion: { findUnique: vi.fn(async () => ({ source: current })) },
      spaceMember: { findFirst: vi.fn(async () => ({ userId: "user-1" })) },
      space: { findUnique: vi.fn(async () => ({ pausedAt: null })) },
      deploymentSettings: { findUnique: vi.fn(async () => null) },
      $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(prisma)),
    };
    const revisions = createPageRevisions({
      prisma: prisma as never,
      jobs: { enqueue: vi.fn(), cancel: vi.fn() } as never,
      events: {} as never,
      runtime: {
        async *run() {
          yield { type: "done", text: draft };
        },
      } as never,
      resolveModel: async () => ({ provider: "scripted", id: "scripted", apiKey }),
    });
    await revisions.work("req-1");
    return updates;
  }

  it("keeps a declared draft when the model key only matches the compiler preamble", async () => {
    const draft = declaredDraft("Bye");
    expect(await revise(draft, "rakazo")).toEqual([
      { draftSource: draft, draftCode: expect.stringContaining("Bye"), status: "ready" },
    ]);
  });

  it.each([
    ["source", declaredDraft("rakazo"), "rakazo"],
    ["declared value", declaredDraft("Bye", { k: "rakazo" }), "rakazo"],
    ["escaped declared value", escapedDraft, "FAKE_ESC_SECRET"],
  ] as const)(
    "drops a declared draft whose %s contains a model secret",
    async (_where, draft, key) => {
      expect(await revise(draft, key)).toEqual([{ status: "failed" }]);
    },
  );
});
