import "server-only";

import { cacheLife, cacheTag, updateTag } from "next/cache";
import {
  STORAGE_INDEX,
  commitStorage,
  ensureStorageBranch,
  readStorageJson,
  storageRawBase,
  type StorageChange,
} from "@/lib/github-store";
import { COURSES } from "@/lib/resources";

/**
 * The videos that belong to a course.
 *
 * A lecture recording, or a recording of somebody else's lecture that is
 * worth a student's afternoon. It is indexed with the course so that it
 * sits with the slides and the notes rather than in a document somewhere.
 *
 * The thumbnail is kept on the `storage` branch of the repository, beside
 * the course files. YouTube's picture is fetched once, by the server, and
 * the reader gets it from this site's own branch address, because a page
 * that asks somebody else's server for an image tells that server who was
 * reading. The video itself is YouTube's, and a reader who presses play
 * loads it from there, from the embed that does not set tracking cookies
 * until it is played.
 */

export interface CourseVideo {
  id: string;
  course: string;
  title: string;
  youtube_id: string;
  note: string | null;
  position: number;
  thumb_path: string | null;
  added_by: string | null;
  created_at: string;
}

const BUCKET = "video-thumbs";

/** YouTube's picture of a video. */
const THUMBNAILS = [
  "maxresdefault.jpg",
  "hqdefault.jpg",
  "sddefault.jpg",
];

/**
 * The eleven characters YouTube calls a video, from whatever the lecturer
 * pasted.
 *
 * People paste every shape of link there is: the watch link with the
 * tracking on it, the short one, the embed one, a shorts link, a live link,
 * and sometimes the eleven characters on their own.
 */
export function parseYoutubeId(input: string): string | null {
  const value = input.trim();
  if (!value) return null;

  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;

  const patterns = [
    /[?&]v=([A-Za-z0-9_-]{11})/,
    /youtu\.be\/([A-Za-z0-9_-]{11})/,
    /youtube\.com\/embed\/([A-Za-z0-9_-]{11})/,
    /youtube\.com\/shorts\/([A-Za-z0-9_-]{11})/,
    /youtube\.com\/live\/([A-Za-z0-9_-]{11})/,
    /youtube\.com\/v\/([A-Za-z0-9_-]{11})/,
  ];

  for (const pattern of patterns) {
    const found = pattern.exec(value);
    if (found) return found[1];
  }
  return null;
}

/** The address of the picture we keep. */
export function thumbnailUrl(video: CourseVideo): string | null {
  if (!video.thumb_path) return null;
  return `${thumbBaseUrl()}/${video.thumb_path
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

/** The address the pictures are served from, on this site's storage branch. */
export function thumbBaseUrl(): string {
  return `${storageRawBase()}/${BUCKET}`;
}

/** The embed address, which is the one that does not track until it plays. */
export function embedUrl(video: CourseVideo): string {
  return `https://www.youtube-nocookie.com/embed/${video.youtube_id}?rel=0&modestbranding=1`;
}

/** The page on YouTube, for a reader who would rather go there. */
export function watchUrl(video: CourseVideo): string {
  return `https://www.youtube.com/watch?v=${video.youtube_id}`;
}

/* --------------------------------------------------------------- reading */

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function readVideoRows(): Promise<CourseVideo[]> {
  const rows = await readStorageJson<CourseVideo[]>(STORAGE_INDEX.videos, []);
  return Array.isArray(rows) ? rows : [];
}

async function saveVideoRows(
  rows: CourseVideo[],
  message: string,
  extra: StorageChange[] = []
): Promise<void> {
  await commitStorage(
    [...extra, { path: STORAGE_INDEX.videos, content: jsonText(rows) }],
    message
  );
}

function byCoursePosition(a: CourseVideo, b: CourseVideo): number {
  return (
    a.position - b.position ||
    (a.created_at ?? "").localeCompare(b.created_at ?? "")
  );
}

/** The videos of a course, in the order the staff put them in. */
export async function getCourseVideos(course: string): Promise<CourseVideo[]> {
  "use cache";
  cacheLife("hours");
  cacheTag("videos");

  try {
    const rows = await readVideoRows();
    return rows.filter((row) => row.course === course).sort(byCoursePosition);
  } catch (error) {
    console.error("videos: the GitHub videos index could not be read", error);
    return [];
  }
}

/** The videos of every course, for the staff area. */
export async function getAllVideos(): Promise<CourseVideo[]> {
  "use cache";
  cacheLife("hours");
  cacheTag("videos");

  try {
    const rows = await readVideoRows();
    return rows.sort(
      (a, b) =>
        a.course.localeCompare(b.course) || byCoursePosition(a, b)
    );
  } catch (error) {
    console.error("videos: the GitHub videos index could not be read", error);
    return [];
  }
}

/* --------------------------------------------------------------- writing */

/** Makes sure the storage branch exists. Safe to run again. */
export async function ensureThumbBucket(): Promise<void> {
  await ensureStorageBranch();
}

interface Thumbnail {
  path: string;
  bytes: Uint8Array;
}

/**
 * Fetches the picture of a video so it can be kept with the bytes.
 *
 * The fetch is on the server. YouTube sends three sizes and only one of
 * them is always there, so they are tried in turn and the first that
 * answers is the one that is kept. A video with no picture is not a
 * failure: the card draws its own mark instead.
 */
async function fetchThumbnail(youtubeId: string): Promise<Thumbnail | null> {
  for (const name of THUMBNAILS) {
    try {
      const res = await fetch(
        `https://i.ytimg.com/vi/${youtubeId}/${name}`,
        { signal: AbortSignal.timeout(10000) }
      );
      if (!res.ok) continue;

      const bytes = new Uint8Array(await res.arrayBuffer());
      // The "not found" picture is a grey box, and it is small.
      if (bytes.length < 1500) continue;

      return { path: `${youtubeId}.jpg`, bytes };
    } catch {
      // Try the next size.
    }
  }
  return null;
}

/** Add a video to a course. */
export async function addVideo(args: {
  course: string;
  url: string;
  title: string;
  note?: string;
  addedBy: string;
}): Promise<CourseVideo> {
  const youtubeId = parseYoutubeId(args.url);
  if (!youtubeId) {
    throw new Error(
      "That does not look like a YouTube link. Paste the link from the Share button, or the eleven characters of the video id."
    );
  }

  const title = args.title.trim() || `Video ${youtubeId}`;
  const rows = await readVideoRows();
  if (
    rows.some(
      (row) => row.course === args.course && row.youtube_id === youtubeId
    )
  ) {
    throw new Error("That video is already on this course.");
  }

  const thumb = await fetchThumbnail(youtubeId);

  // The order the videos appear in. A plain count rather than a clock: a
  // clock is a number too large for the column, and an order that is the
  // order they were added is the one anybody expects.
  const position =
    rows
      .filter((row) => row.course === args.course)
      .reduce((max, row) => Math.max(max, row.position || 0), 0) + 1;

  const row: CourseVideo = {
    id: `vid_${crypto.randomUUID().slice(0, 8)}_${Date.now().toString(36)}`,
    course: args.course,
    title,
    youtube_id: youtubeId,
    note: args.note?.trim() || null,
    position,
    thumb_path: thumb?.path ?? null,
    added_by: args.addedBy,
    created_at: new Date().toISOString(),
  };

  await saveVideoRows(
    [...rows, row],
    `feat(videos): add ${title} to ${args.course}`,
    thumb
      ? [{ path: `${BUCKET}/${thumb.path}`, content: thumb.bytes }]
      : []
  );

  updateTag("videos");
  return row;
}

/** Take a video off a course. */
export async function removeVideo(id: string): Promise<void> {
  const rows = await readVideoRows();
  const row = rows.find((video) => video.id === id);
  if (!row) return;

  const remaining = rows.filter((video) => video.id !== id);
  const sharedThumb = remaining.some(
    (video) => video.thumb_path && video.thumb_path === row.thumb_path
  );
  const extra: StorageChange[] =
    row.thumb_path && !sharedThumb
      ? [{ path: `${BUCKET}/${row.thumb_path}`, remove: true }]
      : [];

  await saveVideoRows(
    remaining,
    `feat(videos): remove ${row.title} from ${row.course}`,
    extra
  );
  updateTag("videos");
}

/** Change what a video is called and what it says. */
export async function updateVideo(
  id: string,
  title: string,
  note: string
): Promise<void> {
  const rows = await readVideoRows();
  if (!rows.some((video) => video.id === id)) return;

  const next = rows.map((video) =>
    video.id === id
      ? { ...video, title: title.trim(), note: note.trim() || null }
      : video
  );

  await saveVideoRows(next, `feat(videos): update video ${id}`);
  updateTag("videos");
}

/** The courses that can have videos, for the staff area. */
export function videoCourses() {
  return COURSES.map((c) => ({ code: c.code, title: c.title }));
}
