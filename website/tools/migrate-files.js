/**
 * Sets up and checks the GitHub storage branch.
 *
 * Course files, folders, videos and thumbnails live on a `storage` branch
 * of the repository. This script creates that branch with empty indexes
 * when it is missing and reports what the indexes hold. It never overwrites
 * an existing index.
 *
 * Run: node tools/migrate-files.js
 *
 * Uses GITHUB_STORAGE_TOKEN, or GITHUB_PERSONAL_ACCESS_TOKEN, or falls back
 * to `gh auth token` on a developer machine.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const REPO = process.env.GITHUB_STORAGE_REPO || "manofval0r/thehood";
const BRANCH = process.env.GITHUB_STORAGE_BRANCH || "storage";
const INDEXES = {
  files: "index/files.json",
  folders: "index/folders.json",
  videos: "index/videos.json",
};

function loadEnv() {
  const file = path.join(ROOT, ".env.local");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

function readToken() {
  if (process.env.GITHUB_STORAGE_TOKEN) return process.env.GITHUB_STORAGE_TOKEN;
  if (process.env.GITHUB_PERSONAL_ACCESS_TOKEN) {
    return process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  }
  try {
    return execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

loadEnv();
const TOKEN = readToken();
if (!TOKEN) {
  console.error(
    "FAIL: no GitHub token. Set GITHUB_STORAGE_TOKEN or sign in with gh."
  );
  process.exit(1);
}

async function gh(
  apiPath,
  method = "GET",
  body,
  accept = "application/vnd.github+json"
) {
  const res = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "cybersecurity-300l",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text().catch(() => "");
  return {
    status: res.status,
    ok: res.ok,
    text,
    json() {
      return JSON.parse(text);
    },
  };
}

async function must(res, what) {
  if (!res.ok) {
    throw new Error(`${what} failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
  return res.json();
}

async function commit(entries, message) {
  const ref = await gh(`/repos/${REPO}/git/ref/heads/${encodeURIComponent(BRANCH)}`);
  let parent = null;
  let baseTree = null;
  if (ref.ok) {
    parent = ref.json().object.sha;
    const commitData = await must(
      await gh(`/repos/${REPO}/git/commits/${parent}`),
      "commit read"
    );
    baseTree = commitData.tree.sha;
  } else if (ref.status !== 404) {
    await must(ref, "branch read");
  }

  const tree = [];
  for (const entry of entries) {
    const bytes = Buffer.from(entry.content, "utf8");
    const blob = await must(
      await gh(`/repos/${REPO}/git/blobs`, "POST", {
        content: bytes.toString("base64"),
        encoding: "base64",
      }),
      "blob create"
    );
    tree.push({ path: entry.path, mode: "100644", type: "blob", sha: blob.sha });
  }

  const newTree = await must(
    await gh(`/repos/${REPO}/git/trees`, "POST", {
      tree,
      ...(baseTree ? { base_tree: baseTree } : {}),
    }),
    "tree create"
  );
  const newCommit = await must(
    await gh(`/repos/${REPO}/git/commits`, "POST", {
      message,
      tree: newTree.sha,
      parents: parent ? [parent] : [],
    }),
    "commit create"
  );

  if (parent) {
    const update = await gh(
      `/repos/${REPO}/git/refs/heads/${encodeURIComponent(BRANCH)}`,
      "PATCH",
      { sha: newCommit.sha, force: false }
    );
    if (!update.ok) {
      throw new Error(`branch update failed (${update.status}): ${update.text}`);
    }
  } else {
    const create = await gh(`/repos/${REPO}/git/refs`, "POST", {
      ref: `refs/heads/${BRANCH}`,
      sha: newCommit.sha,
    });
    if (!create.ok) {
      throw new Error(`branch create failed (${create.status}): ${create.text}`);
    }
  }
}

async function readIndex(apiPath) {
  const res = await gh(
    `/repos/${REPO}/contents/${apiPath}?ref=${encodeURIComponent(BRANCH)}`,
    "GET",
    undefined,
    "application/vnd.github.raw+json"
  );
  if (res.status === 404) return null;
  if (!res.ok) await must(res, `read ${apiPath}`);
  const text = res.text;
  return text.trim() ? JSON.parse(text) : [];
}

async function main() {
  console.log(`storage branch: ${REPO}@${BRANCH}`);

  const ref = await gh(`/repos/${REPO}/git/ref/heads/${encodeURIComponent(BRANCH)}`);
  if (ref.status === 404) {
    await commit(
      [
        { path: INDEXES.files, content: "[]\n" },
        { path: INDEXES.folders, content: "[]\n" },
        { path: INDEXES.videos, content: "[]\n" },
      ],
      "chore(storage): create the course storage branch"
    );
    console.log("branch: created");
  } else if (!ref.ok) {
    await must(ref, "branch read");
  } else {
    console.log("branch: already there");
  }

  const current = {
    files: await readIndex(INDEXES.files),
    folders: await readIndex(INDEXES.folders),
    videos: await readIndex(INDEXES.videos),
  };
  const missing = Object.entries(INDEXES)
    .filter(([key]) => current[key] === null)
    .map(([, apiPath]) => ({ path: apiPath, content: "[]\n" }));
  if (missing.length > 0) {
    await commit(missing, "chore(storage): add missing index files");
    for (const [key, apiPath] of Object.entries(INDEXES)) {
      if (current[key] === null) current[key] = await readIndex(apiPath);
    }
    console.log(`index: added ${missing.length} missing file(s)`);
  }

  const files = current.files ?? [];
  const folders = current.folders ?? [];
  const videos = current.videos ?? [];
  const uploads = files.filter((f) => f.source === "upload").length;
  console.log(
    `ok: ${files.length} file rows (${uploads} uploaded), ${folders.length} folders, ${videos.length} videos`
  );
}

main().catch((error) => {
  console.error("FAIL: " + (error && error.message ? error.message : error));
  process.exit(1);
});
