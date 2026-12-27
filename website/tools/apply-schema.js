/**
 * Apply website/db/schema.sql to the PostgreSQL database in DATABASE_URL.
 *
 *   node tools/apply-schema.js
 */
const fs = require("fs");
const path = require("path");
const _pg = require("postgres");
const postgres = _pg.default || _pg;

function loadEnvLocal() {
  const envPath = path.join(__dirname, "..", ".env.local");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

async function main() {
  loadEnvLocal();
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    console.error("DATABASE_URL is not set. Add it to website/.env.local or your environment.");
    process.exit(1);
  }
  const schemaPath = path.join(__dirname, "..", "db", "schema.sql");
  const ddl = fs.readFileSync(schemaPath, "utf8");
  const isLocal = /localhost|127\.0\.0\.1/.test(url);
  const sql = postgres(url, {
    prepare: false,
    max: 1,
    ssl: isLocal ? false : "require",
  });
  try {
    await sql.unsafe(ddl);
    console.log("Applied schema.sql successfully.");
  } finally {
    await sql.end();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
