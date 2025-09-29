import dotenv from "dotenv";
dotenv.config();

import dns from "node:dns";
import https from "node:https";
import axios from "axios";              // ✅ make sure axios is imported
import { MongoClient } from "mongodb";

// Prefer IPv4 (avoids ISP/VPN IPv6 quirks)
dns.setDefaultResultOrder?.("ipv4first");

// Use TLS 1.2 and keep-alive agent
const httpsAgent = new https.Agent({
  keepAlive: true,
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.2"
});

async function main() {
  console.log("=== ENV ===");
  console.log("API_URL:", process.env.API_URL || "(missing)");
  console.log("MONGO_URI:", process.env.MONGO_URI ? "(set)" : "(missing)");
  console.log("MONGO_DB:", process.env.MONGO_DB || "(missing)");
  console.log("MONGO_COLLECTION:", process.env.MONGO_COLLECTION || "(missing)");

  console.log("\n=== API ===");
  try {
    const r = await axios.get(
      process.env.API_URL || "https://en.petromin-nissan.com/api/vss/cars/live/Petromin-live-en",
      {
        timeout: 60000,
        httpsAgent,
        headers: { Accept: "application/json", "User-Agent": "petromin-sync/1.0" }
      }
    );

    const body = r.data;
    if (Array.isArray(body)) {
      console.log("API OK:", r.status, "array len=", body.length);
      console.log("First item keys:", Object.keys(body[0] || {}).slice(0, 20));
    } else {
      console.log("API OK:", r.status, "payload type=object");
      console.log("Top-level keys:", Object.keys(body || {}).slice(0, 20));
    }
  } catch (e) {
    console.error("API ERROR:", e.code || "", e.message);
    process.exit(3);
  }

  console.log("\n=== MONGO ===");
  const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    console.log("Mongo connected OK");
    const coll = client.db(process.env.MONGO_DB).collection(process.env.MONGO_COLLECTION);
    const count = await coll.estimatedDocumentCount();
    console.log("Collection count:", count);
  } catch (e) {
    console.error("MONGO ERROR:", e.name, e.message);
    process.exit(4);
  } finally {
    await client.close().catch(() => {});
  }

  console.log("\nAll good ✅");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
