import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Fetch } from "judgy";
import { Assessor } from "./assess.ts";

const KEY = "test-key";
const roots: string[] = [];
let savedKey: string | undefined;
let networkGuard: ReturnType<typeof spyOn> | undefined;

/** Create a temporary repository from a map of repo-relative paths to file contents. */
const fixture = async (files: Record<string, string | Uint8Array>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contextrie-assess-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
};

beforeEach(() => {
  savedKey = process.env.TYPESAFE_AI_API_KEY;
  process.env.TYPESAFE_AI_API_KEY = KEY;
  // Every test injects its own fetch; reaching the global one would be a live call, so it fails instead.
  networkGuard = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in tests"));
});

afterEach(async () => {
  if (savedKey === undefined) delete process.env.TYPESAFE_AI_API_KEY;
  else process.env.TYPESAFE_AI_API_KEY = savedKey;
  networkGuard?.mockRestore();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface SentRequest {
  url: string;
  headers: Record<string, string>;
  body: {
    model: string;
    state: string;
    questions: Record<string, { type: string; instructions: string; criteria: unknown }>;
  };
}

/**
 * A fake Jev endpoint shaped like TypeSafe's System One API: the answer to the one bool question travels
 * under the wire key `q0` as `{ type: "noul", noul: <probability of true> }`. `answer` maps the request's
 * state text to that probability, or to a whole Response.
 */
const fakeJev = (answer: (state: string) => number | Response = () => 0.9) => {
  const sent: SentRequest[] = [];
  const fetch: Fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as SentRequest["body"];
    sent.push({ url: String(input), headers: init?.headers as Record<string, string>, body });
    const result = answer(body.state);
    return result instanceof Response ? result : Response.json({ answers: { q0: { type: "noul", noul: result } } });
  };
  return { fetch, sent };
};

const SUPPORT_RECORD = [
  "purpose: Explains company policies to customers.",
  "entries:",
  "  - refunds.md:",
  "      description: Explains when a customer can request a refund.",
  "      references:",
  "        - path: /policies/refunds.md",
  "          why: The refund deadline quoted here comes from this policy.",
  "",
].join("\n");

/** The refund example from issue #66, plus an unlinked mention in /guide.md. */
const refundRepo = (extra: Record<string, string> = {}) =>
  fixture({
    ".contextrie": "purpose: Demo.\nentries:\n  - docs/\n  - policies/\n  - guide.md: A guide.\n",
    "docs/.contextrie": "purpose: Documentation.\nentries:\n  - support/\n",
    "docs/support/.contextrie": SUPPORT_RECORD,
    "docs/support/refunds.md": "# Refunds\nCustomers can request a refund within 30 days.\n",
    "policies/.contextrie": "purpose: Company policies.\nentries:\n  - refunds.md: Refund policy.\n",
    "policies/refunds.md": "Refunds are allowed within 14 days.\n",
    "guide.md": "# Guide\nSee policies/refunds.md for the deadline.\nNothing else.\n",
    ...extra,
  });

describe("Assessor.assess", () => {
  test("judges the blocks of an entry citing the changed path and lines mentioning it", async () => {
    const root = await refundRepo();
    const jev = fakeJev((state) => (state.includes("/docs/support/refunds.md") ? 0.91 : 0.2));

    const result = await new Assessor(root).assess(["/policies/refunds.md"], {
      note: "The refund deadline is now 14 days.",
      fetch: jev.fetch,
    });

    expect(result).toEqual({
      changed: ["/policies/refunds.md"],
      model: "jev-latest",
      skipped: [],
      errors: [],
      diagnostics: [],
      judged: true,
      passages: [
        {
          path: "/docs/support/refunds.md",
          changed: "/policies/refunds.md",
          line: 1,
          end: 2,
          text: "# Refunds\nCustomers can request a refund within 30 days.",
          reason: {
            kind: "reference",
            record: "/docs/support/",
            references: [
              { path: "/policies/refunds.md", why: "The refund deadline quoted here comes from this policy." },
            ],
            description: "Explains when a customer can request a refund.",
          },
          judgment: { status: "judged", needsEdit: true, probability: 0.91 },
        },
        {
          path: "/guide.md",
          changed: "/policies/refunds.md",
          line: 2,
          end: 2,
          text: "See policies/refunds.md for the deadline.",
          reason: { kind: "mention" },
          judgment: { status: "judged", needsEdit: false, probability: 0.2 },
        },
      ],
      files: ["/docs/support/refunds.md"],
    });
  });

  test("sends one focused bool question per passage to Jev with the passage, description, why and note", async () => {
    const root = await refundRepo();
    const jev = fakeJev();

    await new Assessor(root).assess(["/policies/refunds.md"], {
      note: "The refund deadline is now 14 days.",
      model: "jev-preview",
      fetch: jev.fetch,
    });

    expect(jev.sent).toHaveLength(2);
    const [reference, mention] = jev.sent;
    expect(reference?.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(reference?.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(reference?.body).toEqual({
      model: "jev-preview",
      state: [
        "Changed path: /policies/refunds.md",
        "What changed: The refund deadline is now 14 days.",
        "/docs/support/refunds.md records that it relies on:",
        "- /policies/refunds.md: The refund deadline quoted here comes from this policy.",
        "Description of /docs/support/refunds.md: Explains when a customer can request a refund.",
        "Passage from /docs/support/refunds.md, lines 1-2:",
        "# Refunds",
        "Customers can request a refund within 30 days.",
      ].join("\n"),
      questions: {
        q0: {
          type: "noul",
          instructions: "Given that /policies/refunds.md changed, does this passage need an edit?",
          criteria: {
            true: "The passage relies on /policies/refunds.md, and the change may have made it wrong, outdated or broken.",
            false: "The passage is still accurate after the change, or it does not rely on /policies/refunds.md.",
          },
        },
      },
    });
    expect(mention?.body.state).toBe(
      [
        "Changed path: /policies/refunds.md",
        "What changed: The refund deadline is now 14 days.",
        "/guide.md mentions /policies/refunds.md without recording a reference to it.",
        "Passage from /guide.md, line 2:",
        "See policies/refunds.md for the deadline.",
      ].join("\n"),
    );
  });

  test("finds entries and directories citing an ancestor directory of the changed path", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Demo.\nentries:\n  - faq.md:\n      description: Common questions.\n      references:\n        - path: /policies/\n        - path: /policies/refunds.md\n          why: Quotes the deadline.\n  - help/\n",
      "help/.contextrie": "purpose: Customer help pages.\nreferences:\n  - path: /policies\n    why: Help pages summarize every policy.\nentries: []\n",
      "faq.md": "Q: How long do refunds take?\n",
      "policies/refunds.md": "14 days.\n",
      "unrelated/.contextrie": "purpose: Other.\nreferences:\n  - path: /policies/shipping.md\n  - path: /pol\nentries: []\n",
    });
    const jev = fakeJev();

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: jev.fetch });

    expect(result.passages.map(({ path, line, text, reason }) => ({ path, line, text, reason }))).toEqual([
      {
        path: "/faq.md",
        line: 1,
        text: "Q: How long do refunds take?",
        reason: {
          kind: "reference",
          record: "/",
          references: [{ path: "/policies/" }, { path: "/policies/refunds.md", why: "Quotes the deadline." }],
          description: "Common questions.",
        },
      },
      {
        path: "/help/",
        line: undefined,
        text: "Customer help pages.",
        reason: {
          kind: "reference",
          record: "/help/",
          references: [{ path: "/policies", why: "Help pages summarize every policy." }],
        },
      },
    ]);
    expect(jev.sent[1]?.body.state).toBe(
      [
        "Changed path: /policies/refunds.md",
        "/help/ records that it relies on:",
        "- /policies: Help pages summarize every policy.",
        "Purpose of /help/:",
        "Customer help pages.",
      ].join("\n"),
    );
  });

  test("a reference to the root cites every path, and a reference to a descendant does not cite its directory", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Demo.\nentries:\n  - all.md:\n      description: Everything.\n      references:\n        - path: /\n  - one.md:\n      description: One policy.\n      references:\n        - path: /policies/refunds.md\n",
      "all.md": "All.\n",
      "one.md": "One.\n",
      "policies/refunds.md": "14 days.\n",
    });

    const result = await new Assessor(root).assess(["/policies/"], { fetch: fakeJev().fetch });

    expect(result.changed).toEqual(["/policies/"]);
    expect(result.passages.map(({ path }) => path)).toEqual(["/all.md"]);
  });

  test("splits a citing file into passages of at most 40 lines", async () => {
    const text = Array.from({ length: 85 }, (_, index) => `line ${index + 1}`).join("\n");
    const root = await refundRepo({ "docs/support/refunds.md": `${text}\n` });

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: fakeJev().fetch });

    const blocks = result.passages.filter(({ path }) => path === "/docs/support/refunds.md");
    expect(blocks.map(({ line, end }) => [line, end])).toEqual([
      [1, 40],
      [41, 80],
      [81, 85],
    ]);
    expect(blocks[2]?.text).toBe("line 81\nline 82\nline 83\nline 84\nline 85");
  });

  test("a citing file that is empty, skipped or missing has no passages", async () => {
    const cite = (name: string) =>
      `  - ${name}:\n      description: Cites the policy.\n      references:\n        - path: /policies/refunds.md\n`;
    const root = await refundRepo({
      "docs/support/.contextrie": `${SUPPORT_RECORD}${cite("photo.png")}${cite("missing.md")}`,
      "docs/support/refunds.md": "",
      "docs/support/photo.png": "\u0000binary",
    });

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: fakeJev().fetch });

    expect(result.passages.map(({ path }) => path)).toEqual(["/guide.md"]);
    expect(result.skipped).toEqual([{ path: "/docs/support/photo.png", reason: "binary" }]);
    expect(result.errors).toEqual([]);
  });

  test("an unlinked mention is the file name or path as a whole segment, outside the changed and citing files", async () => {
    const root = await refundRepo({
      "guide.md": [
        "See refunds.md.",
        "Read /policies/refunds.md first.",
        "old-refunds.md is different.",
        "So is refunds.mdx, refunds.md.bak and policies/xrefunds.md.",
        "But refunds.md, (refunds.md) and `refunds.md` count.",
        "Refunds.MD does not: names are case-sensitive.",
        "",
      ].join("\n"),
      "policies/refunds.md": "This file is refunds.md.\n",
      "docs/support/refunds.md": "See /policies/refunds.md.\n",
    });

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: fakeJev().fetch });

    expect(result.passages.map(({ path, line, reason }) => [path, line, reason.kind])).toEqual([
      ["/docs/support/refunds.md", 1, "reference"],
      ["/guide.md", 1, "mention"],
      ["/guide.md", 2, "mention"],
      ["/guide.md", 5, "mention"],
    ]);
  });

  test("a changed directory is recognized without a trailing slash and mentioned by its name followed by a slash", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Demo.\nentries: []\n",
      "policies/refunds.md": "Mentions policies/ inside the changed directory.\n",
      "guide.md": "Our policies are strict.\nSee policies/refunds.md.\nSee mypolicies/ instead.\n",
    });

    const result = await new Assessor(root).assess(["/policies", "/policies/"], { fetch: fakeJev().fetch });

    expect(result.changed).toEqual(["/policies/"]);
    expect(result.passages.map(({ path, line }) => [path, line])).toEqual([
      ["/guide.md", 2],
      ["/policies/refunds.md", 1],
    ]);
  });

  test("assesses a deleted path and leaves out an entry that is the changed path itself", async () => {
    const root = await fixture({
      ".contextrie": "purpose: Demo.\nentries:\n  - docs/\n  - notes.md:\n      description: Notes.\n      references:\n        - path: /docs/gone.md\n",
      "docs/.contextrie": "purpose: Docs.\nentries:\n  - a.md:\n      description: A.\n      references:\n        - path: /docs/\n",
      "docs/a.md": "Links to gone.md.\n",
      "notes.md": "Notes.\n",
    });

    const deleted = await new Assessor(root).assess(["/docs/gone.md"], { fetch: fakeJev().fetch });
    const self = await new Assessor(root).assess(["/docs/a.md"], { fetch: fakeJev().fetch });

    expect(deleted.passages.map(({ path, reason }) => [path, reason.kind])).toEqual([
      ["/docs/a.md", "reference"],
      ["/notes.md", "reference"],
    ]);
    expect(self.passages).toEqual([]);
  });

  test("orders passages by path, line and changed path, whatever the order of the changed paths", async () => {
    const root = await refundRepo({ "guide.md": "refunds.md and shipping.md\n", "policies/shipping.md": "Ship.\n" });
    const asked: string[] = [];
    const jev = fakeJev((state) => {
      asked.push(state.split("\n")[0] ?? "");
      return 0.6;
    });

    const forward = await new Assessor(root).assess(["/policies/shipping.md", "/policies/refunds.md"], { fetch: jev.fetch });
    const backward = await new Assessor(root).assess(["/policies/refunds.md", "/policies/shipping.md"], {
      fetch: jev.fetch,
    });

    expect(forward.passages.map(({ path, line, changed }) => [path, line, changed])).toEqual([
      ["/docs/support/refunds.md", 1, "/policies/refunds.md"],
      ["/guide.md", 1, "/policies/refunds.md"],
      ["/guide.md", 1, "/policies/shipping.md"],
    ]);
    expect(backward.passages).toEqual(forward.passages);
    expect(backward.changed).toEqual(["/policies/refunds.md", "/policies/shipping.md"]);
    expect(asked.slice(0, 3)).toEqual(asked.slice(3));
    expect(forward.files).toEqual(["/docs/support/refunds.md", "/guide.md"]);
  });

  test("reports a failed Jev request or a malformed answer on its passage without dropping the others", async () => {
    const root = await refundRepo({ "faq.md": "See refunds.md too.\n" });
    const jev = fakeJev((state) => {
      if (state.includes("/faq.md")) return Response.json({ detail: "Upstream overloaded." }, { status: 503 });
      if (state.includes("/guide.md")) return Response.json({ answers: { q0: { type: "noul", noul: 1.7 } } });
      return 0.8;
    });

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: jev.fetch });

    expect(result.judged).toBe(true);
    expect(result.passages.map(({ path, judgment }) => [path, judgment])).toEqual([
      ["/docs/support/refunds.md", { status: "judged", needsEdit: true, probability: 0.8 }],
      ["/faq.md", { status: "failed", message: "jev responded with HTTP 503: Upstream overloaded." }],
      ["/guide.md", { status: "failed", message: "Expected noul to be between 0 and 1." }],
    ]);
    expect(result.files).toEqual(["/docs/support/refunds.md"]);
  });

  test("reports a fetch that throws as a failed judgment", async () => {
    const root = await refundRepo();
    const fetch: Fetch = () => Promise.reject(new TypeError("connection refused"));

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch });

    expect(result.passages.map(({ judgment }) => judgment)).toEqual([
      { status: "failed", message: "The jev request failed. (connection refused)" },
      { status: "failed", message: "The jev request failed. (connection refused)" },
    ]);
    expect(result.files).toEqual([]);
  });

  test("without TYPESAFE_AI_API_KEY, returns the candidates unjudged with a message and sends nothing", async () => {
    const root = await refundRepo();
    const jev = fakeJev();

    for (const key of [undefined, ""]) {
      if (key === undefined) delete process.env.TYPESAFE_AI_API_KEY;
      else process.env.TYPESAFE_AI_API_KEY = key;

      const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: jev.fetch });

      expect(result.judged).toBe(false);
      expect(result.message).toBe("TYPESAFE_AI_API_KEY is not set, so the passages were not judged.");
      expect(result.passages.map(({ path, judgment }) => [path, judgment])).toEqual([
        ["/docs/support/refunds.md", { status: "unjudged" }],
        ["/guide.md", { status: "unjudged" }],
      ]);
      expect(result.files).toEqual([]);
    }
    expect(jev.sent).toEqual([]);
    expect(networkGuard).not.toHaveBeenCalled();
  });

  test("never puts the API key in the result", async () => {
    const root = await refundRepo();

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: fakeJev().fetch });

    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  test("normalizes changed paths, drops duplicates and keeps a blank note out", async () => {
    const root = await refundRepo();
    const jev = fakeJev();

    const result = await new Assessor(root).assess(["/policies/./refunds.md", "/docs/../policies/refunds.md"], {
      note: "   ",
      fetch: jev.fetch,
    });

    expect(result.changed).toEqual(["/policies/refunds.md"]);
    expect(jev.sent.every(({ body }) => !body.state.includes("What changed"))).toBe(true);
  });

  test("throws a RangeError for no paths, a path that is not repository-rooted or escapes the root, and an empty model", async () => {
    const root = await refundRepo();
    const assessor = new Assessor(root);

    await expect(assessor.assess([])).rejects.toThrow(new RangeError("No changed paths to assess"));
    await expect(assessor.assess(["policies/refunds.md"])).rejects.toThrow(RangeError);
    await expect(assessor.assess(["/../outside.md"])).rejects.toThrow(RangeError);
    await expect(assessor.assess(["/policies/refunds.md"], { model: " " })).rejects.toThrow(
      new RangeError("The model name is empty"),
    );
  });

  test("respects ignore and reports skipped files and load diagnostics", async () => {
    const root = await refundRepo({
      ".contextrie": "purpose: Demo.\nentries: []\nignore:\n  - generated/**\n",
      "generated/copy.md": "refunds.md\n",
      "image.bin": "refunds.md\u0000",
      "broken/.contextrie": "purpose: [unclosed\n",
    });

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: fakeJev().fetch });

    expect(result.passages.map(({ path }) => path)).toEqual(["/docs/support/refunds.md", "/guide.md"]);
    expect(result.skipped).toEqual([{ path: "/image.bin", reason: "binary" }]);
    expect(result.diagnostics).toMatchObject([{ kind: "syntax", path: "/broken/.contextrie" }]);
  });

  test("never surfaces an ignored nested record or ignored file, and still searches its directory's other files", async () => {
    const root = await refundRepo({
      ".contextrie": "purpose: Demo.\nentries: []\nignore:\n  - vendor/.contextrie\n  - vendor/skip.md\n",
      "vendor/.contextrie": [
        "purpose: Vendored copies.",
        "references:",
        "  - path: /policies/refunds.md",
        "entries:",
        "  - copy.md:",
        "      description: A copy.",
        "      references:",
        "        - path: /policies/refunds.md",
        "",
      ].join("\n"),
      "vendor/copy.md": "Plain copy.\n",
      "vendor/notes.md": "See refunds.md.\n",
      "vendor/skip.md": "See refunds.md.\n",
    });

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: fakeJev().fetch });

    expect(result.passages.map(({ path, reason }) => [path, reason.kind])).toEqual([
      ["/docs/support/refunds.md", "reference"],
      ["/guide.md", "mention"],
      ["/vendor/notes.md", "mention"],
    ]);
    expect(result.diagnostics).toEqual([]);
  });

  // Root can read any file, so the permission fixture only works for other users.
  test.skipIf(process.getuid?.() === 0)("reports citing and mentioning files that cannot be read", async () => {
    const root = await refundRepo({ "locked.md": "refunds.md\n" });
    await chmod(join(root, "docs/support/refunds.md"), 0o000);
    await chmod(join(root, "locked.md"), 0o000);

    const result = await new Assessor(root).assess(["/policies/refunds.md"], { fetch: fakeJev().fetch });

    expect(result.errors.map(({ path }) => path)).toEqual(["/docs/support/refunds.md", "/locked.md"]);
    expect(result.passages.map(({ path }) => path)).toEqual(["/guide.md"]);
  });
});
