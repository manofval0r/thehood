# File Storage - Cybersecurity 300L

Course files, folders, video indexes and video thumbnails live on a `storage`
branch of the public GitHub repository `manofval0r/thehood`.

## Where things live

- `index/files.json` - the file index (uploaded files plus overrides for moved
  or renamed archive files).
- `index/folders.json` - folders staff made, including empty ones.
- `index/videos.json` - course videos.
- `course-files/<course-slug>/<timestamp>-<file>` - uploaded file bytes.
- `video-thumbs/<youtube-id>.jpg` - video thumbnails fetched by the server.

Archive files stay in `website/public/courses/` on `main` and are still served
from the site's own `/courses/...` paths. The site merges them with the index
automatically.

Uploaded files and thumbnails are served from
`https://raw.githubusercontent.com/manofval0r/thehood/storage/...`, which is
public, free and sends permissive CORS headers.

## Environment

- `GITHUB_STORAGE_TOKEN` - required for uploads, folder changes, video changes
  and deletions. A fine-grained or classic token with contents write access to
  `manofval0r/thehood`. Set it in Vercel for Production/Preview and locally in
  `website/.env.local`.
- `GITHUB_STORAGE_REPO` - optional, defaults to `manofval0r/thehood`.
- `GITHUB_STORAGE_BRANCH` - optional, defaults to `storage`.
- `GITHUB_PERSONAL_ACCESS_TOKEN` - fallback if `GITHUB_STORAGE_TOKEN` is unset.

Reads work without a token from the public raw URL. Writes need the token.

## Setup and checks

From `website/`:

```sh
node tools/migrate-files.js
```

This creates the `storage` branch with empty index files if it is missing and
prints the current counts. It never overwrites existing indexes.

Reads don't need a token. Writes go through the Git Data API as one commit per
action, so an uploaded file and its index row land together.

## Other Supabase features

Staff sign-in, assignments, comments, the bulletin, push subscriptions and
attendance still use Supabase. Those features stay unavailable until the
Supabase project is restored or replaced. Course pages, viewers, search, file
counts, videos and the archive work from GitHub storage alone.

## UI rules

- Spell: Cybersecurity (one word, no hyphen).
- Touch targets: 44px minimum.
- Desktop verified: 1280 / 1440.
- Mobile verified: 390 / 320.
- Light and dark schemes both verified.
