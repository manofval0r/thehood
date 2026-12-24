import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  STORAGE_INDEX,
  commitStorage,
  readStorageJson,
  storageRawUrl,
  type StorageChange,
} from "@/lib/github-store";
import { folderOf } from "@/lib/file-tree";

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
  headers: Headers;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function textResponse(text: string, status = 200): Response {
  return new Response(text, { status });
}

function stubFetch(
  handler: (call: Call, index: number) => Response | Promise<Response>
): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: init?.method ?? "GET",
        body:
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined,
        headers: new Headers(init?.headers),
      };
      calls.push(call);
      return handler(call, calls.length - 1);
    })
  );
  return calls;
}

const saved = {
  token: process.env.GITHUB_STORAGE_TOKEN,
  fallback: process.env.GITHUB_PERSONAL_ACCESS_TOKEN,
  repo: process.env.GITHUB_STORAGE_REPO,
  branch: process.env.GITHUB_STORAGE_BRANCH,
};

beforeEach(() => {
  process.env.GITHUB_STORAGE_TOKEN = "test-token";
  delete process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  delete process.env.GITHUB_STORAGE_REPO;
  delete process.env.GITHUB_STORAGE_BRANCH;
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [key, value] of [
    ["GITHUB_STORAGE_TOKEN", saved.token],
    ["GITHUB_PERSONAL_ACCESS_TOKEN", saved.fallback],
    ["GITHUB_STORAGE_REPO", saved.repo],
    ["GITHUB_STORAGE_BRANCH", saved.branch],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("GitHub storage paths", () => {
  it("builds raw URLs on the storage branch with encoded segments", () => {
    expect(storageRawUrl("course-files/cyb-305/Week 1/notes.pdf")).toBe(
      "https://raw.githubusercontent.com/manofval0r/thehood/storage/course-files/cyb-305/Week%201/notes.pdf"
    );
  });

  it("finds the folder of an uploaded file from its storage URL", () => {
    expect(
      folderOf({
        url: "https://raw.githubusercontent.com/manofval0r/thehood/storage/course-files/cyb-305/1700-notes.pdf",
      })
    ).toBe("");
    expect(
      folderOf({
        folder: "Assessment 1",
        url: "https://raw.githubusercontent.com/manofval0r/thehood/storage/course-files/cyb-305/1700-notes.pdf",
      })
    ).toBe("Assessment 1");
    expect(
      folderOf({
        url: "/courses/Digital Forensics CYB305/CYB305 Lab Evidence Manual/SOURCE_EVIDENCE/E01.eml",
      })
    ).toBe("CYB305 Lab Evidence Manual/SOURCE_EVIDENCE");
  });
});

describe("readStorageJson", () => {
  it("reads through the contents API when a token is configured", async () => {
    const calls = stubFetch(() =>
      textResponse(JSON.stringify([{ id: "up_1" }]))
    );
    const rows = await readStorageJson<{ id: string }[]>(
      STORAGE_INDEX.files,
      []
    );
    expect(rows).toEqual([{ id: "up_1" }]);
    expect(calls[0].url).toBe(
      "https://api.github.com/repos/manofval0r/thehood/contents/index/files.json?ref=storage"
    );
    expect(calls[0].headers.get("Authorization")).toBe("Bearer test-token");
  });

  it("falls back to the public raw URL without a token and returns the fallback on 404", async () => {
    delete process.env.GITHUB_STORAGE_TOKEN;
    let calls = stubFetch(() => textResponse("[]"));
    expect(await readStorageJson(STORAGE_INDEX.videos, [])).toEqual([]);
    expect(calls[0].url).toBe(
      "https://raw.githubusercontent.com/manofval0r/thehood/storage/index/videos.json"
    );
    expect(calls[0].headers.get("Authorization")).toBeNull();

    calls = stubFetch(() => textResponse("", 404));
    expect(await readStorageJson(STORAGE_INDEX.folders, [])).toEqual([]);
  });
});

describe("commitStorage", () => {
  it("creates an orphan storage branch with all writes in one commit", async () => {
    const calls = stubFetch((call) => {
      if (call.method === "GET" && call.url.includes("/git/ref/heads/")) {
        return textResponse("", 404);
      }
      if (call.method === "POST" && call.url.endsWith("/git/blobs")) {
        return jsonResponse({ sha: "blob-sha" }, 201);
      }
      if (call.method === "POST" && call.url.endsWith("/git/trees")) {
        return jsonResponse({ sha: "tree-sha" }, 201);
      }
      if (call.method === "POST" && call.url.endsWith("/git/commits")) {
        return jsonResponse({ sha: "commit-sha" }, 201);
      }
      if (call.method === "POST" && call.url.endsWith("/git/refs")) {
        return jsonResponse({ ref: "refs/heads/storage" }, 201);
      }
      return textResponse(`unexpected ${call.method} ${call.url}`, 500);
    });

    const changes: StorageChange[] = [
      { path: STORAGE_INDEX.files, content: "[]\n" },
      { path: "course-files/cyb-305/a.pdf", content: new Uint8Array([1, 2, 3]) },
      { path: "course-files/old.pdf", remove: true },
    ];
    await commitStorage(changes, "feat(files): upload a.pdf");

    const blobs = calls.filter((call) => call.url.endsWith("/git/blobs"));
    expect(blobs).toHaveLength(2);
    expect(blobs[0].body).toMatchObject({
      content: Buffer.from("[]\n", "utf8").toString("base64"),
      encoding: "base64",
    });
    expect(blobs[1].body).toMatchObject({
      content: Buffer.from([1, 2, 3]).toString("base64"),
    });

    const tree = calls.find((call) => call.url.endsWith("/git/trees"));
    expect(tree?.body?.base_tree).toBeUndefined();
    const entries = tree?.body?.tree as { path: string; sha: string | null }[];
    expect(entries.map((entry) => entry.path)).toEqual([
      STORAGE_INDEX.files,
      "course-files/cyb-305/a.pdf",
      "course-files/old.pdf",
    ]);
    expect(entries[2].sha).toBeNull();

    const commit = calls.find((call) => call.url.endsWith("/git/commits"));
    expect(commit?.body).toMatchObject({
      message: "feat(files): upload a.pdf",
      tree: "tree-sha",
      parents: [],
    });

    const ref = calls.find((call) => call.url.endsWith("/git/refs"));
    expect(ref?.body).toMatchObject({
      ref: "refs/heads/storage",
      sha: "commit-sha",
    });
  });

  it("rebuilds the commit and retries when the ref moves under it", async () => {
    let reads = 0;
    let patches = 0;
    const calls = stubFetch((call) => {
      if (call.method === "GET" && call.url.includes("/git/ref/heads/")) {
        reads += 1;
        return jsonResponse({
          object: { sha: reads === 1 ? "parent-1" : "parent-2" },
        });
      }
      if (call.method === "GET" && call.url.includes("/git/commits/")) {
        return jsonResponse({
          tree: { sha: call.url.endsWith("parent-1") ? "tree-1" : "tree-2" },
        });
      }
      if (call.url.endsWith("/git/blobs")) {
        return jsonResponse({ sha: "blob" }, 201);
      }
      if (call.url.endsWith("/git/trees")) {
        return jsonResponse({ sha: "new-tree" }, 201);
      }
      if (call.url.endsWith("/git/commits")) {
        return jsonResponse({ sha: "new-commit" }, 201);
      }
      if (call.method === "PATCH" && call.url.includes("/git/refs/heads/")) {
        patches += 1;
        return patches === 1
          ? jsonResponse({ message: "not a fast forward" }, 422)
          : jsonResponse({ ref: "refs/heads/storage" });
      }
      return textResponse(`unexpected ${call.method} ${call.url}`, 500);
    });

    await commitStorage(
      [{ path: STORAGE_INDEX.videos, content: "[]\n" }],
      "feat(videos): update"
    );

    expect(reads).toBe(2);
    expect(patches).toBe(2);
    const trees = calls.filter((call) => call.url.endsWith("/git/trees"));
    expect(trees[0].body?.base_tree).toBe("tree-1");
    expect(trees[1].body?.base_tree).toBe("tree-2");
    const commits = calls.filter((call) => call.url.endsWith("/git/commits"));
    expect(commits[0].body?.parents).toEqual(["parent-1"]);
    expect(commits[1].body?.parents).toEqual(["parent-2"]);
  });
});
