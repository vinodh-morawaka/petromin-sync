import dotenv from "dotenv";
dotenv.config();

import dns from "node:dns";
import https from "node:https";
import axios from "axios";
import pino from "pino";
import { MongoClient } from "mongodb";
import { z } from "zod";

// Prefer IPv4 to dodge quirky IPv6 DNS timeouts
dns.setDefaultResultOrder?.("ipv4first");

// -------- Logger --------
const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  transport: process.env.NODE_ENV === "production" ? undefined : { target: "pino-pretty" }
});

// -------- Config --------
const CONFIG = {
  apiUrl:
    process.env.API_URL ||
    "https://en.petromin-nissan.com/api/vss/cars/live/Petromin-live-en",
  mongoUri: mustEnv("MONGO_URI"),
  mongoDb: process.env.MONGO_DB || "vehicles",
  mongoCollection: process.env.MONGO_COLLECTION || "petromin_nissan",
  httpTimeoutMs: 60_000,
  httpRetries: 3,
  retrySleepMs: 1_500,
  uniqueKeyPriority: [
    ["slug", "model_spec_code"],
    ["id"],
    ["slug"]
  ],
  flattenArrayObjectsToStrings: true,
  nameLikeFields: ["name", "label", "title", "color_name"],
  produceCsvSiblings: true,
  bulkChunkSize: 500
};

// TLS keep-alive to play nice with CDNs
const httpsAgent = new https.Agent({ keepAlive: true });

// -------- Validation (flexible, passes through extra keys) --------
const VehicleDocSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    slug: z.string().min(1),
    model_label: z.string().optional(),
    model_spec_code: z.string().min(1)
  })
  .passthrough();

// -------- Utils --------
function mustEnv(key) {
  const v = process.env[key];
  if (!v || !v.trim()) {
    logger.error({ key }, "Missing required environment variable");
    process.exit(2);
  }
  return v.trim();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toKey(s) {
  return String(s).trim().replace(/[^\w]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
}
const slugify = (s) => toKey(String(s).replace(/\s+/g, "-"));

function flattenDict(obj, parent = "", sep = "_") {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    const nk = parent ? `${parent}${sep}${toKey(k)}` : toKey(k);
    if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flattenDict(v, nk, sep));
    else out[nk] = v;
  }
  return out;
}

function simplifyArrayOfObjects(arr, names) {
  return arr.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    for (const f of names) {
      if (Object.hasOwn(item, f) && ["string", "number"].includes(typeof item[f])) {
        return String(item[f]);
      }
    }
    return flattenDict(item);
  });
}

function flattenRecord(raw) {
  const flat = {};
  for (const [k, v] of Object.entries(raw || {})) {
    const base = toKey(k);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(flat, flattenDict(v, base));
    } else if (Array.isArray(v)) {
      flat[base] =
        CONFIG.flattenArrayObjectsToStrings && v.length && v.every((x) => x && typeof x === "object" && !Array.isArray(x))
          ? simplifyArrayOfObjects(v, CONFIG.nameLikeFields)
          : v;
    } else {
      flat[base] = v;
    }
  }
  if (CONFIG.produceCsvSiblings) {
    for (const [k, v] of Object.entries({ ...flat })) {
      if (Array.isArray(v) && v.every((x) => ["string", "number"].includes(typeof x))) {
        flat[`${k}_csv`] = v.map(String).join("|");
      }
    }
  }
  return flat;
}

function best(d, candidates) {
  for (const c of candidates) {
    const k = toKey(c);
    if (k in d && d[k] !== undefined && d[k] !== null && String(d[k]).trim() !== "") return d[k];
  }
  return null;
}

function ensureSlug(val, fallbacks, d) {
  if (typeof val === "string" && val.trim()) return slugify(val);
  const parts = [];
  for (const f of fallbacks) {
    const v = best(d, [f]);
    if (v) parts.push(String(v));
  }
  if (parts.length) return slugify(parts.join("-"));
  const v = best(d, ["id", "code"]) ?? "unknown";
  return slugify(`vehicle-${v}`);
}

function pickUniqueKey(doc, priority) {
  for (const fields of priority) {
    const ok = fields.every((f) => f in doc && doc[f] !== null && doc[f] !== "" && !(Array.isArray(doc[f]) && !doc[f].length));
    if (ok) return fields;
  }
  return null;
}

// -------- HTTP with retries --------
async function httpGetJson(url, { timeout, retries }) {
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await axios.get(url, {
        timeout,
        httpsAgent,
        headers: { Accept: "application/json", "User-Agent": "petromin-sync/1.0 (+node axios)" },
        maxRedirects: 5,
        decompress: true
      });
      return res.data;
    } catch (e) {
      lastErr = e;
      logger.warn({ attempt: attempt + 1, code: e.code, message: e.message }, "GET failed; retrying…");
      if (attempt < retries - 1) await sleep(CONFIG.retrySleepMs);
    }
  }
  throw lastErr;
}

// -------- Prepare docs --------
function prepareDocuments(rawItem) {
  const flat = flattenRecord(rawItem);

  const idVal = best(flat, ["id", "model_id", "code"]);
  if (idVal !== null) flat.id = idVal;

  const slugVal = best(flat, ["slug", "model_slug", "url_key"]);
  flat.slug = ensureSlug(slugVal, ["brand", "model_label", "name"], flat);

  if (!flat.model_label) {
    const candidate = best(flat, ["model", "model_name", "name", "label"]);
    if (candidate) flat.model_label = String(candidate);
  }

  for (const key of ["model_spec_code", "version_code", "grade_code", "grade", "variant", "trim"]) {
    const k = toKey(key);
    if (k in flat && (typeof flat[k] === "string" || typeof flat[k] === "number")) {
      flat.model_spec_code = String(flat[k]);
      break;
    }
  }
  if (!flat.model_spec_code) flat.model_spec_code = flat.version_code ? String(flat.version_code) : "base";

  return [flat];
}

// -------- Mongo helpers --------
async function ensureUniqueIndex(coll, priority) {
  for (const fields of priority) {
    try {
      await coll.createIndex(Object.fromEntries(fields.map((f) => [f, 1])), {
        unique: true,
        name: `${fields.join("_")}_unique`
      });
      logger.info({ index: fields }, "Unique index ensured");
      return fields;
    } catch (e) {
      logger.warn({ fields, error: e.message }, "Could not create unique index; trying next");
    }
  }
  logger.warn("Proceeding without a unique index (no viable key set)");
  return null;
}

async function bulkInChunksWithStats(coll, ops, size = CONFIG.bulkChunkSize) {
  const totals = { attempted: ops.length, inserted: 0, updated: 0, matched: 0, modified: 0 };

  for (let i = 0; i < ops.length; i += size) {
    const chunk = ops.slice(i, i + size);
    const res = await coll.bulkWrite(chunk, { ordered: false });

    // MongoDB BulkWriteResult fields we care about
    const upserted = res.upsertedCount || 0;      // new docs created by upsert
    const modified = res.modifiedCount || 0;      // existing docs actually changed
    const matched = res.matchedCount || 0;        // docs that matched filter (includes modified and unchanged)

    totals.inserted += upserted;
    totals.updated  += modified;
    totals.matched  += matched;
    totals.modified += modified; // (kept for clarity; we use updated = modified)
  }

  // Derive unchanged = matched - updated
  totals.unchanged = Math.max(0, totals.matched - totals.updated);
  return totals;
}


function findFirstArrayOfObjects(obj, depth = 0, maxDepth = 4) {
  if (!obj || depth > maxDepth) return null;
  if (Array.isArray(obj) && obj.some(x => x && typeof x === "object" && !Array.isArray(x))) return obj;
  if (typeof obj === "object") {
    for (const v of Object.values(obj)) {
      const found = findFirstArrayOfObjects(v, depth + 1, maxDepth);
      if (found) return found;
    }
  }
  return null;
}

// -------- Main --------
async function main() {
  logger.info({ api: CONFIG.apiUrl }, "Starting vehicle sync");

  // 1) Fetch
  const data = await httpGetJson(CONFIG.apiUrl, {
    timeout: CONFIG.httpTimeoutMs,
    retries: CONFIG.httpRetries
  });

  // 2) Normalize payload shape → array of dicts
  let payload = undefined;  // 👈 declare first

  if (Array.isArray(data)) {
    payload = data;
  } else if (data && typeof data === "object") {
    const candidates = ["data", "results", "items", "vehicles", "cars"];
    for (const c of candidates) {
      if (Array.isArray(data[c])) {
        payload = data[c];
        break;
      }
    }
    // dict-of-dicts fallback
    if (!payload && Object.values(data).every((v) => v && typeof v === "object")) {
      payload = Object.values(data);
    }
  }

  // auto-discover nested array-of-objects as final fallback
  if (!Array.isArray(payload)) {
    const auto = findFirstArrayOfObjects(data);
    if (auto) {
      payload = auto;
      logger.info({ len: payload.length }, "Payload normalized via auto-discovery");
    }
  }

  if (!Array.isArray(payload)) {
    logger.error({ sampleType: typeof data }, "Unrecognized JSON structure from API");
    process.exit(3);
  }

  // 3) Flatten items
  const items = payload.flatMap((p) =>
    Array.isArray(p) ? p.filter((x) => x && typeof x === "object") : typeof p === "object" ? [p] : []
  );
  if (!items.length) {
    logger.warn("No vehicle records found in API response");
    return;
  }
  logger.debug({ items: items.length, sampleKeys: Object.keys(items[0] || {}) }, "Items discovered");

  // 4) Prepare docs
  const docs = [];
  for (const raw of items) {
    for (const d of prepareDocuments(raw)) {
      if (!d.slug) d.slug = slugifySoft(d.model_label || "vehicle-unknown");
      if (!d.model_spec_code) d.model_spec_code = d.version_code ? String(d.version_code) : "base";
      docs.push(d);
    }
  }
  if (!docs.length) {
    logger.warn("Nothing to write after processing");
    return;
  }

  // 5) Write to Mongo
  const client = new MongoClient(CONFIG.mongoUri, { serverSelectionTimeoutMS: 10_000 });
  try {
    await client.connect();
    const coll = client.db(CONFIG.mongoDb).collection(CONFIG.mongoCollection);

    await ensureUniqueIndex(coll, CONFIG.uniqueKeyPriority);

    const ops = [];
    for (const d of docs) {
      let keyFields = pickUniqueKey(d, CONFIG.uniqueKeyPriority) || ["slug", "model_spec_code"];
      const selector = Object.fromEntries(keyFields.map((k) => [k, d[k]]));
      ops.push({
        updateOne: {
          filter: selector,
          update: { $set: d, $setOnInsert: { _created_at: new Date() }, $currentDate: { _updated_at: true } },
          upsert: true
        }
      });
    }

    if (!ops.length) {
      logger.info("No ops generated; exiting");
      return;
    }

    const stats = await bulkInChunksWithStats(coll, ops, CONFIG.bulkChunkSize);
    const collectionCount = await coll.estimatedDocumentCount();

    logger.info(
      {
        attempted: stats.attempted,
        inserted: stats.inserted,
        updated: stats.updated,
        unchanged: stats.unchanged,
        collectionCount
      },
      "Sync summary"
    );


    const count = await coll.estimatedDocumentCount();
    logger.info({ attempted: ops.length, collectionCount: count }, "Sync finished");
  } finally {
    await client.close().catch(() => {});
  }
}

// CLI entry
if (process.argv[1]?.endsWith("sync_vehicles.mjs")) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error({ err: err?.message, stack: err?.stack }, "Fatal error during sync");
      process.exit(1);
    });
}

