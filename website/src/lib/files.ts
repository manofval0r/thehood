import "server-only";

import { cacheLife, cacheTag, updateTag } from "next/cache";
import {
  STORAGE_INDEX,
  commitStorage,
  ensureStorageBranch,
  readStorageJson,
  storageRawUrl,
  type StorageChange,
} from "@/lib/github-store";
import {
  cleanPath,
  folderName,
  folderOf,
  parentPath,
  pathChain,
} from "@/lib/file-tree";
import { COURSES } from "@/lib/resources";
import { ARCHIVE } from "@/lib/archive";

/**
 * The file index and the upload path.
 *
 * Two kinds of file, one index:
 *
 *   - An archive file lives in the repository and is served from the site's
 *     own public folder. It is in the index so the course page, the search
 *     and the counts all agree about what exists.
 *   - An uploaded file lives on the `storage` branch of the repository and
 *     was added by staff through the staff area. It can be removed from
 *     here.
 *
 * The index and the uploaded bytes live on that branch as JSON and Git
 * objects. The index is cached and tagged. An upload calls
 * updateTag("files"), so the course page, the search and the counts all pick
 * the change up on the next request instead of waiting for the cache to age
 * out.
 */

export type FileType = "pdf" | "pptx" | "xlsx" | "doc" | "other";

export interface CourseFile {
  id: string;
  /** The course code the file belongs to. */
  course: string;
  title: string;
  type: FileType;
  url: string;
  size: number | null;
  source: "archive" | "upload";
  /** The key in the course-files folder. Null for an archive file. */
  storage_path?: string | null;
  uploaded_by?: string | null;
  uploaded_at?: string;
  /**
   * The folder inside the course.
   *
   * Null for an archive file, which takes the folder its address implies.
   * Staff set it when they move something, or when they upload into a
   * folder.
   */
  folder?: string | null;
}

interface FolderRow {
  id: string;
  course: string;
  path: string;
}

/** Supabase's free tier allows far more than this per object. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** The storage branch is always readable; writes need GITHUB_STORAGE_TOKEN. */
export function isConfigured(): boolean {
  return true;
}

/* --------------------------------------------------------------- reading */

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function readIndexRows(): Promise<CourseFile[]> {
  const rows = await readStorageJson<CourseFile[]>(STORAGE_INDEX.files, []);
  return Array.isArray(rows) ? rows : [];
}

async function readFolderRows(): Promise<FolderRow[]> {
  const rows = await readStorageJson<FolderRow[]>(STORAGE_INDEX.folders, []);
  return Array.isArray(rows) ? rows : [];
}

async function saveIndexRows(
  rows: CourseFile[],
  message: string,
  extra: StorageChange[] = []
): Promise<void> {
  await commitStorage(
    [
      ...extra,
      { path: STORAGE_INDEX.files, content: jsonText(rows) },
    ],
    message
  );
}

async function saveFolderRows(
  rows: FolderRow[],
  message: string,
  extra: StorageChange[] = []
): Promise<void> {
  await commitStorage(
    [
      ...extra,
      { path: STORAGE_INDEX.folders, content: jsonText(rows) },
    ],
    message
  );
}

async function readIndex(): Promise<CourseFile[]> {
  "use cache";
  cacheLife("hours");
  cacheTag("files");

  return readIndexRows();
}

/**
 * The archive, from the scan.
 *
 * The files in the repository are the archive. They are also in the index,
 * but the index is a database and a database can be missing, empty or
 * unmigrated, and a course page that shows nothing because a table was not
 * populated is a worse failure than a duplicated row.
 *
 * So the scan is merged in behind the index: anything the index already
 * knows about wins, anything it does not is filled in from the scan. Once
 * the migration has run the merge adds nothing.
 *
 * The scan is a list of what is in the folder, written when the site was
 * built. It knows every file, including the ones the hand-written manifest
 * never listed, and it knows which folder each one is in.
 */
function archiveFiles(): Record<string, CourseFile[]> {
  const out: Record<string, CourseFile[]> = {};
  for (const course of COURSES) out[course.code] = [];

  for (const entry of ARCHIVE) {
    if (!out[entry.course]) out[entry.course] = [];
    out[entry.course].push({
      id: entry.id,
      course: entry.course,
      title: entry.title,
      type: typeForName(entry.url),
      url: entry.url,
      size: entry.size || null,
      folder: entry.folder,
      source: "archive",
    });
  }
  return out;
}

/** A file size as a human would read it, for the card. */
export function fileSize(bytes: number | null): string | undefined {
  if (!bytes) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Puts the index and the archive together.
 *
 * The archive is the truth about the files in the repository: what they
 * are called, how big they are, which folder they are in. It is written
 * when the site is built, from what is actually in the folder.
 *
 * The index is the truth about the files staff added, and about where a
 * member of staff has moved or renamed an archive file. So an archive file
 * keeps its address and its type from the scan, and takes its title and
 * folder from the index when the index has a row for it.
 */
function mergeArchive(rows: CourseFile[]): CourseFile[] {
  const index = new Map(rows.map((r) => [r.id, r]));

  // The files staff uploaded are theirs alone.
  const out: CourseFile[] = rows.filter((r) => r.source === "upload");

  for (const file of Object.values(archiveFiles()).flat()) {
    const override = index.get(file.id);
    out.push(
      override
        ? {
            ...file,
            title: override.title || file.title,
            folder:
              override.folder === undefined
                ? file.folder
                : override.folder ?? "",
          }
        : file
    );
  }
  return out;
}

/**
 * The files for one course.
 *
 * The index is cached and tagged, so the course pages stay prerendered and
 * an upload still reaches them within a request. The archive is merged in
 * outside the cache, because the archive is part of the code rather than
 * part of the database, and a cached copy of it would go on serving the
 * list the site had when it was last built.
 */
export async function getCourseFiles(courseCode: string): Promise<CourseFile[]> {
  try {
    const merged = mergeArchive(await readIndex());
    return merged.filter((r) => r.course === courseCode);
  } catch (error) {
    console.error("files: the GitHub file index could not be read", error);
    return archiveFiles()[courseCode] ?? [];
  }
}

/** The whole index, for the search and the counts. */
export async function getAllFiles(): Promise<CourseFile[]> {
  try {
    return mergeArchive(await readIndex());
  } catch (error) {
    console.error("files: the GitHub file index could not be read", error);
    return Object.values(archiveFiles()).flat();
  }
}

/** The index grouped by course code. */
export async function getFilesByCourse(): Promise<Record<string, CourseFile[]>> {
  const out: Record<string, CourseFile[]> = {};
  for (const course of COURSES) out[course.code] = [];

  for (const file of await getAllFiles()) {
    if (!out[file.course]) out[file.course] = [];
    out[file.course].push(file);
  }
  return out;
}

/**
 * One file, by its id.
 *
 * The viewer is addressed by the file's id rather than by its address, so
 * that a link to a file keeps working when the file is renamed, and so that
 * the id is the only thing in the address that can be guessed.
 *
 * Not cached, and that is deliberate. The archive is part of the code rather
 * than part of the database, and a cached copy of it would go on serving the
 * list the site had when it was last built. The index read inside it is
 * cached, so this costs the same as the index does.
 */
export async function getFileById(id: string): Promise<CourseFile | null> {
  if (!id) return null;
  const all = await getAllFiles();
  return all.find((f) => f.id === id) ?? null;
}

/* -------------------------------------------------------------- writing */

/** The file type, from the extension. */
export function typeForName(name: string): FileType {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "pdf") return "pdf";
  if (ext === "pptx" || ext === "ppt") return "pptx";
  if (ext === "xlsx" || ext === "xls" || ext === "csv") return "xlsx";
  if (["doc", "docx", "txt", "rtf", "odt"].includes(ext)) return "doc";
  return "other";
}

/** A file name that is safe to put in a URL and in a bucket key. */
export function safeName(name: string): string {
  return (
    name
      .normalize("NFKD")
      .replace(/[^\w.\- ]+/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 120) || "file"
  );
}

function slugFor(code: string): string {
  const course = COURSES.find((c) => c.code === code);
  return course ? course.slug : safeName(code).toLowerCase();
}

/** The public URL of an object on the storage branch. */
export function publicUrl(path: string): string {
  return storageRawUrl(`course-files/${path}`);
}

function duplicateTitle(course: string, title: string, folder: string): Error {
  return new Error(
    `There is already a file called "${title}"${
      folder ? ` in ${folder}` : ""
    } on ${course}. Give it a different name, or remove the one that is there.`
  );
}

function archiveRow(id: string): CourseFile | null {
  for (const files of Object.values(archiveFiles())) {
    const found = files.find((f) => f.id === id);
    if (found) return found;
  }
  return null;
}

/**
 * Store a file and index it.
 *
 * The bytes and the index row are one commit on the storage branch, so a
 * file is never in the index without its bytes and the bytes are never
 * stored without a way to reach them.
 */
export async function uploadFile(args: {
  course: string;
  title: string;
  file: File;
  uploadedBy: string;
  /** The folder inside the course. Empty for the top of it. */
  folder?: string;
}): Promise<CourseFile> {
  if (args.file.size > MAX_UPLOAD_BYTES) {
    throw new Error(
      `That file is ${(args.file.size / 1024 / 1024).toFixed(1)} MB. The limit is 25 MB.`
    );
  }

  const folder = args.folder ? cleanPath(args.folder) || null : null;
  const rows = await readIndexRows();
  const clash = mergeArchive(rows).some(
    (f) =>
      f.course === args.course &&
      folderOf(f) === (folder ?? "") &&
      f.title === args.title
  );
  if (clash) {
    throw duplicateTitle(args.course, args.title, folder ?? "");
  }

  const path = `${slugFor(args.course)}/${Date.now()}-${safeName(args.file.name)}`;
  const bytes = new Uint8Array(await args.file.arrayBuffer());

  const row: CourseFile = {
    id: `up_${crypto.randomUUID().slice(0, 8)}_${Date.now().toString(36)}`,
    course: args.course,
    title: args.title,
    type: typeForName(args.file.name),
    url: publicUrl(path),
    size: args.file.size,
    source: "upload",
    storage_path: path,
    uploaded_by: args.uploadedBy,
    uploaded_at: new Date().toISOString(),
    folder,
  };

  await saveIndexRows(
    [...rows, row],
    `feat(files): upload ${args.title} to ${args.course}`,
    [{ path: `course-files/${path}`, content: bytes }]
  );

  return row;
}

/**
 * Remove an uploaded file.
 *
 * Only uploads can be removed. An archive file lives in the repository, and
 * taking it out of the index would leave the file itself sitting in the
 * public folder with nothing pointing at it.
 */
export async function deleteFile(id: string): Promise<void> {
  const rows = await readIndexRows();
  const row = rows.find((r) => r.id === id);
  if (!row) return;

  if (row.source !== "upload" || !row.storage_path) {
    throw new Error(
      "That file lives in the repository and cannot be removed from here."
    );
  }

  await saveIndexRows(
    rows.filter((r) => r.id !== id),
    `feat(files): remove ${row.title} from ${row.course}`,
    [{ path: `course-files/${row.storage_path}`, remove: true }]
  );
}

/**
 * Change what a file is called.
 *
 * Only the title changes. The name of the file itself does not, because
 * changing it would break the link, and the row in the index is the link.
 */
export async function renameFile(id: string, title: string): Promise<void> {
  const rows = await readIndexRows();
  const existing = rows.find((r) => r.id === id);
  let next: CourseFile[];
  let base: CourseFile;

  if (existing) {
    base = existing;
    next = rows.map((r) => (r.id === id ? { ...r, title } : r));
  } else {
    // Archive files have no row until staff move or rename one. The row is an
    // override: the scan still supplies the address, size and type.
    const archive = archiveRow(id);
    if (!archive) return;
    base = archive;
    next = [...rows, { ...archive, storage_path: null, title }];
  }

  const folder = folderOf(base);
  const clash = mergeArchive(next).some(
    (f) =>
      f.id !== id &&
      f.course === base.course &&
      folderOf(f) === folder &&
      f.title === title
  );
  if (clash) {
    throw duplicateTitle(base.course, title, folder);
  }

  await saveIndexRows(next, `feat(files): rename ${id} to ${title}`);
}

/** Makes sure the storage branch exists. Safe to run again. */
export async function ensureBucket(): Promise<void> {
  await ensureStorageBranch();
}

/* -------------------------------------------------------------- folders */

/**
 * Whether a path is the folder itself or something inside it.
 *
 * `startsWith` alone is not enough: "Foo" starts with "F", and "Foobar"
 * starts with "Foo", but neither is inside the other. The slash is what
 * makes a path a path.
 */
function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** Change the start of a path, keeping everything below it. */
function replaceRoot(path: string, from: string, to: string): string {
  return path === from ? to : `${to}${path.slice(from.length)}`;
}

/**
 * The folders staff made in a course.
 *
 * These are the folders that exist on their own. The folders that files
 * imply are worked out from the files themselves, and the two are put
 * together by the tree.
 */
export async function getCourseFolders(course: string): Promise<string[]> {
  "use cache";
  cacheLife("hours");
  cacheTag("files");

  try {
    const rows = await readFolderRows();
    return rows.filter((row) => row.course === course).map((row) => row.path);
  } catch (error) {
    console.error("files: the GitHub folders index could not be read", error);
    return [];
  }
}

/**
 * The folders staff made, by course.
 *
 * These are the folders that exist on their own. The folders that files
 * imply are worked out from the files themselves, and the two are put
 * together by the tree.
 */
export async function getFoldersByCourse(): Promise<Record<string, string[]>> {
  "use cache";
  cacheLife("hours");
  cacheTag("files");

  const out: Record<string, string[]> = {};
  try {
    const rows = await readFolderRows();
    for (const row of rows) {
      if (!out[row.course]) out[row.course] = [];
      out[row.course].push(row.path);
    }
    return out;
  } catch (error) {
    console.error("files: the GitHub folders index could not be read", error);
    return out;
  }
}

/**
 * Put a file in a folder.
 *
 * The file does not move on disk and the object does not move on the
 * storage branch. The index says where it is, and that is what a student is
 * shown and what a zip is built from. So a move is one field and it is
 * instant.
 */
export async function moveFileToFolder(
  id: string,
  folder: string
): Promise<void> {
  const target = cleanPath(folder) || null;
  const rows = await readIndexRows();
  const existing = rows.find((r) => r.id === id) ?? null;
  const base = existing ?? archiveRow(id);
  if (!base) {
    throw new Error("That file no longer exists. Refresh and try again.");
  }

  const candidate = existing
    ? rows
    : [...rows, { ...base, storage_path: null, folder: base.folder ?? null }];
  const clash = mergeArchive(candidate).some(
    (f) =>
      f.id !== id &&
      f.course === base.course &&
      folderOf(f) === (target ?? "") &&
      f.title === base.title
  );
  if (clash) {
    throw duplicateTitle(base.course, base.title, target ?? "");
  }

  const next = existing
    ? rows.map((r) => (r.id === id ? { ...r, folder: target } : r))
    : candidate.map((r) => (r.id === id ? { ...r, folder: target } : r));
  await saveIndexRows(
    next,
    `feat(files): move ${base.title} to ${target ?? "the top of " + base.course}`
  );
  updateTag("files");
}

/** Make a folder in a course. A slash in the path makes nested folders. */
export async function createFolder(course: string, path: string): Promise<void> {
  const clean = cleanPath(path);
  if (!clean) throw new Error("A folder needs a name.");

  const rows = await readFolderRows();
  if (!rows.some((row) => row.course === course && row.path === clean)) {
    await saveFolderRows(
      [
        ...rows,
        { id: `fd_${crypto.randomUUID()}`, course, path: clean },
      ],
      `feat(files): create folder ${course}/${clean}`
    );
  }
  updateTag("files");
}

/**
 * Make several folders in one request.
 *
 * A folder upload can bring a whole tree with it: Week 1, Week 1/Slides,
 * Week 1/Source. Sending one action per folder would be slow and would
 * revalidate the page after every insert, so the paths go together and a
 * path that already exists is ignored rather than treated as a mistake.
 */
export async function createFolders(
  course: string,
  paths: string[]
): Promise<void> {
  const clean = [
    ...new Set(paths.map((path) => cleanPath(path)).filter(Boolean)),
  ];
  if (clean.length > 0) {
    const rows = await readFolderRows();
    const existing = new Set(
      rows.filter((row) => row.course === course).map((row) => row.path)
    );
    const added = clean
      .filter((path) => !existing.has(path))
      .map((path) => ({
        id: `fd_${crypto.randomUUID()}`,
        course,
        path,
      }));
    if (added.length > 0) {
      await saveFolderRows(
        [...rows, ...added],
        `feat(files): create folders in ${course}`
      );
    }
  }
  updateTag("files");
}

/**
 * Move a folder and everything under it into another folder.
 *
 * A folder is a prefix on the files below it, not a row that owns them, so a
 * move rewrites the prefix on every file and every declared folder in the
 * subtree. The whole tree moves or none of it does: the collisions are all
 * checked before the first write, and both indexes land in one commit.
 */
async function relocateFolder(
  course: string,
  from: string,
  target: string
): Promise<void> {
  const source = cleanPath(from);
  const destination = cleanPath(target);
  if (!source) throw new Error("The top of the course cannot be moved.");
  if (!destination) throw new Error("A folder needs a name.");
  if (source === destination) return;
  if (isUnder(destination, source)) {
    throw new Error("A folder cannot be moved inside itself.");
  }

  const [allFiles, folderRows] = await Promise.all([
    readIndexRows(),
    readFolderRows(),
  ]);
  const courseFiles = allFiles.filter((row) => row.course === course);
  const courseFolders = folderRows.filter((row) => row.course === course);
  const effective = mergeArchive(courseFiles).filter(
    (file) => file.course === course
  );

  /*
   * Every folder that exists, whether staff declared it or a file implies
   * it. The ancestors are included, because a declared "A/B" means "A" is a
   * folder even when it has no row of its own.
   */
  const allFolders = new Set<string>();
  for (const row of courseFolders) {
    for (const path of pathChain(row.path)) {
      if (path) allFolders.add(path);
    }
  }
  for (const file of effective) {
    const path = folderOf(file);
    if (!path) continue;
    for (const segment of pathChain(path)) {
      if (segment) allFolders.add(segment);
    }
  }

  if (!allFolders.has(source)) {
    throw new Error("That folder no longer exists. Refresh and try again.");
  }

  const parent = parentPath(destination);
  if (parent && !allFolders.has(parent)) {
    throw new Error("The destination folder no longer exists.");
  }
  if (allFolders.has(destination)) {
    throw new Error(
      `There is already a folder called "${folderName(destination)}" in ${
        parent || "the top of the course"
      }.`
    );
  }

  const movedFiles = effective.filter((file) =>
    isUnder(folderOf(file), source)
  );
  const movedIds = new Set(movedFiles.map((file) => file.id));

  // A file moved into a folder that already has the same title would break
  // the index's uniqueness rule halfway through the move.
  const occupied = new Set<string>();
  for (const file of effective) {
    if (movedIds.has(file.id)) continue;
    occupied.add(`${folderOf(file)}\u0000${file.title}`);
  }
  for (const file of movedFiles) {
    const folder = replaceRoot(folderOf(file), source, destination);
    const key = `${folder}\u0000${file.title}`;
    if (occupied.has(key)) {
      throw new Error(
        `"${file.title}" already exists in ${
          parent || "the top of the course"
        }. Rename it or move it first.`
      );
    }
    occupied.add(key);
  }

  // A folder path collision would leave two branches claiming one name.
  const stayingFolders = new Set<string>();
  for (const path of allFolders) {
    if (!isUnder(path, source)) stayingFolders.add(path);
  }
  for (const path of allFolders) {
    if (path === source || !isUnder(path, source)) continue;
    const next = replaceRoot(path, source, destination);
    if (stayingFolders.has(next)) {
      throw new Error(`There is already a folder at "${next}".`);
    }
  }

  const nextFiles = allFiles.slice();
  for (const file of movedFiles) {
    const folder = replaceRoot(folderOf(file), source, destination);
    const index = nextFiles.findIndex((row) => row.id === file.id);
    if (index >= 0) {
      nextFiles[index] = { ...nextFiles[index], folder };
    } else {
      // An archive file that only existed through the scan needs a row now
      // that its folder differs from the folder its address implies.
      nextFiles.push({ ...file, folder });
    }
  }

  const movingFolders = courseFolders.filter((folder) =>
    isUnder(folder.path, source)
  );
  const nextFolders = folderRows.map((folder) =>
    folder.course === course && isUnder(folder.path, source)
      ? { ...folder, path: replaceRoot(folder.path, source, destination) }
      : folder
  );

  // A folder that only existed because files were in it has no row to move.
  if (!movingFolders.some((folder) => folder.path === source)) {
    nextFolders.push({
      id: `fd_${crypto.randomUUID()}`,
      course,
      path: destination,
    });
  }

  await commitStorage(
    [
      { path: STORAGE_INDEX.files, content: jsonText(nextFiles) },
      { path: STORAGE_INDEX.folders, content: jsonText(nextFolders) },
    ],
    `feat(files): move folder ${course}/${source} to ${destination}`
  );
  updateTag("files");
}

/**
 * Move a folder into another folder, keeping its own name.
 *
 * `toParent` is the folder it should sit in; an empty string is the top of
 * the course. The source folder cannot be moved into itself or one of its
 * own children.
 */
export async function moveFolder(
  course: string,
  from: string,
  toParent: string
): Promise<void> {
  const source = cleanPath(from);
  if (!source) throw new Error("The top of the course cannot be moved.");
  const parent = cleanPath(toParent);
  const target = parent ? `${parent}/${folderName(source)}` : folderName(source);
  await relocateFolder(course, source, target);
}

/**
 * Rename a folder.
 *
 * Everything inside it moves with it, so a student looking for the manual
 * finds it under the new name and not under the old one. A slash is not
 * allowed: this is a rename, not a move. Use `moveFolder` for that.
 */
export async function renameFolder(
  course: string,
  from: string,
  to: string
): Promise<void> {
  const source = cleanPath(from);
  const name = cleanPath(to);
  if (!source) throw new Error("The top of the course cannot be renamed.");
  if (!name || name.includes("/")) {
    throw new Error("A folder name cannot contain a slash.");
  }
  const parent = parentPath(source);
  await relocateFolder(
    course,
    source,
    parent ? `${parent}/${name}` : name
  );
}

/**
 * Remove a folder.
 *
 * Only an empty one. A folder with something in it is not removed and its
 * contents are not thrown away, because the person pressing the button
 * wanted the folder gone and not the material.
 */
export async function deleteFolder(course: string, path: string): Promise<void> {
  const target = cleanPath(path);
  if (!target) throw new Error("The top of the course cannot be removed.");

  const [files, folders] = await Promise.all([
    readIndexRows(),
    readFolderRows(),
  ]);
  const occupied = mergeArchive(
    files.filter((file) => file.course === course)
  ).some((file) => isUnder(folderOf(file), target));
  if (occupied) {
    throw new Error(
      "That folder still has files in it. Move them out first, or remove them."
    );
  }

  /*
   * The folder itself may not have a row: a parent can exist only because a
   * child path was declared. Any row below the target, including one of
   * those implicit parents' children, means this is not a leaf.
   */
  const hasChildFolder = folders.some(
    (folder) =>
      folder.course === course &&
      folder.path !== target &&
      isUnder(folder.path, target)
  );
  if (hasChildFolder) {
    throw new Error("That folder has folders inside it. Empty them first.");
  }

  await saveFolderRows(
    folders.filter(
      (folder) => !(folder.course === course && folder.path === target)
    ),
    `feat(files): remove folder ${course}/${target}`
  );
  updateTag("files");
}
