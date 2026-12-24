import "server-only";

/**
 * The course storage branch.
 *
 * Course files, folders, videos and their thumbnails live on a `storage`
 * branch of the public repository rather than in a bucket. The objects are
 * served from raw.githubusercontent.com, which is free and public, and the
 * index files are small JSON documents committed beside them.
 *
 * Writes go through the Git Data API so one action is one commit: the bytes
 * and the index entry land together or not at all. Reads use the contents
 * API when a token is configured (fresh, and never CDN-stale) and fall back
 * to the public raw URL when it is not.
 */

const DEFAULT_REPO = "manofval0r/thehood";
const DEFAULT_BRANCH = "storage";

export const STORAGE_INDEX = {
  files: "index/files.json",
  folders: "index/folders.json",
  videos: "index/videos.json",
} as const;

export function storageRepo(): string {
  return process.env.GITHUB_STORAGE_REPO?.trim() || DEFAULT_REPO;
}

export function storageBranch(): string {
  return process.env.GITHUB_STORAGE_BRANCH?.trim() || DEFAULT_BRANCH;
}

export function storageRawBase(): string {
  return `https://raw.githubusercontent.com/${storageRepo()}/${storageBranch()}`;
}

/** The public address of an object on the storage branch. */
export function storageRawUrl(path: string): string {
  return `${storageRawBase()}/${path
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

function storageToken(): string | null {
  return (
    process.env.GITHUB_STORAGE_TOKEN?.trim() ||
    process.env.GITHUB_PERSONAL_ACCESS_TOKEN?.trim() ||
    null
  );
}

export function isStorageWriteConfigured(): boolean {
  return storageToken() !== null;
}

function requireToken(): string {
  const token = storageToken();
  if (!token) {
    throw new Error(
      "GitHub storage is not configured: set GITHUB_STORAGE_TOKEN to a token that can write to " +
        `${storageRepo()}.`
    );
  }
  return token;
}

function encodePath(path: string): string {
  return path
    .split("/")
    .map(encodeURIComponent)
    .join("/");
}

interface GhResponse {
  status: number;
  ok: boolean;
  text: string;
  json<T>(): T;
}

async function gh(
  path: string,
  method = "GET",
  body?: unknown
): Promise<GhResponse> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${requireToken()}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "cybersecurity-300l",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const text = await res.text().catch(() => "");
  return {
    status: res.status,
    ok: res.ok,
    text,
    json<T>() {
      return JSON.parse(text) as T;
    },
  };
}

async function ghJson<T>(res: GhResponse, what: string): Promise<T> {
  if (!res.ok) {
    throw new Error(
      `GitHub ${what} failed (${res.status}): ${res.text.slice(0, 300)}`
    );
  }
  return res.json<T>();
}

/** Read a JSON document from the storage branch, or the fallback when it is absent. */
export async function readStorageJson<T>(
  path: string,
  fallback: T
): Promise<T> {
  const token = storageToken();
  const url = token
    ? `https://api.github.com/repos/${storageRepo()}/contents/${encodePath(
        path
      )}?ref=${encodeURIComponent(storageBranch())}`
    : storageRawUrl(path);

  const res = await fetch(url, {
    headers: token
      ? {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github.raw+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "cybersecurity-300l",
        }
      : { "User-Agent": "cybersecurity-300l" },
    cache: "no-store",
  });

  if (res.status === 404) return fallback;
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `GitHub storage returned ${res.status} reading ${path}: ${text.slice(
        0,
        200
      )}`
    );
  }
  const text = await res.text();
  return (text.trim() ? JSON.parse(text) : fallback) as T;
}

export type StorageChange =
  | { path: string; content: string | Uint8Array }
  | { path: string; remove: true };

function isRemove(change: StorageChange): change is { path: string; remove: true } {
  return "remove" in change && change.remove === true;
}

/**
 * Commit a set of writes and removals to the storage branch.
 *
 * The branch is created as an orphan branch on the first commit, so the
 * storage branch never carries the repository's source tree. A 422 from the
 * ref update means somebody else committed first; the tree is rebuilt on
 * the new head and the whole commit is retried.
 */
export async function commitStorage(
  changes: StorageChange[],
  message: string
): Promise<void> {
  if (changes.length === 0) return;

  const repo = storageRepo();
  const branch = storageBranch();

  // shortcut: concurrent staff edits are last-writer-wins, upgrade to a
  // merge-on-retry index update if more than one person edits resources at once.
  for (let attempt = 0; attempt < 4; attempt++) {
    const refRes = await gh(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
    let parentSha: string | null = null;
    let baseTree: string | null = null;

    if (refRes.ok) {
      const ref = refRes.json<{ object: { sha: string } }>();
      parentSha = ref.object.sha;
      const commit = await ghJson<{ tree: { sha: string } }>(
        await gh(`/repos/${repo}/git/commits/${parentSha}`),
        "commit read"
      );
      baseTree = commit.tree.sha;
    } else if (refRes.status !== 404) {
      await ghJson(refRes, "branch read");
    }

    const tree: {
      path: string;
      mode: string;
      type: string;
      sha: string | null;
    }[] = [];

    for (const change of changes) {
      if (isRemove(change)) {
        tree.push({
          path: change.path,
          mode: "100644",
          type: "blob",
          sha: null,
        });
        continue;
      }

      const bytes =
        typeof change.content === "string"
          ? Buffer.from(change.content, "utf8")
          : Buffer.from(change.content);
      const blob = await ghJson<{ sha: string }>(
        await gh(`/repos/${repo}/git/blobs`, "POST", {
          content: bytes.toString("base64"),
          encoding: "base64",
        }),
        "blob create"
      );
      tree.push({
        path: change.path,
        mode: "100644",
        type: "blob",
        sha: blob.sha,
      });
    }

    const newTree = await ghJson<{ sha: string }>(
      await gh(`/repos/${repo}/git/trees`, "POST", {
        tree,
        ...(baseTree ? { base_tree: baseTree } : {}),
      }),
      "tree create"
    );

    const newCommit = await ghJson<{ sha: string }>(
      await gh(`/repos/${repo}/git/commits`, "POST", {
        message,
        tree: newTree.sha,
        parents: parentSha ? [parentSha] : [],
      }),
      "commit create"
    );

    const update = parentSha
      ? await gh(
          `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`,
          "PATCH",
          { sha: newCommit.sha, force: false }
        )
      : await gh(`/repos/${repo}/git/refs`, "POST", {
          ref: `refs/heads/${branch}`,
          sha: newCommit.sha,
        });

    if (update.ok) return;
    if (update.status === 422) continue;
    await ghJson(update, "branch update");
  }

  throw new Error("The storage branch was busy. Try again.");
}

/** Create the storage branch with empty indexes if it does not exist yet. */
export async function ensureStorageBranch(): Promise<void> {
  const res = await gh(
    `/repos/${storageRepo()}/git/ref/heads/${encodeURIComponent(storageBranch())}`
  );
  if (res.ok) return;
  if (res.status !== 404) await ghJson(res, "branch read");

  await commitStorage(
    [
      { path: STORAGE_INDEX.files, content: "[]\n" },
      { path: STORAGE_INDEX.folders, content: "[]\n" },
      { path: STORAGE_INDEX.videos, content: "[]\n" },
    ],
    "chore(storage): create the course storage branch"
  );
}
