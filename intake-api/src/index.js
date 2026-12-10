import { readFileSync } from "node:fs";
import { createApp } from "./server.js";
import { createDb } from "./db.js";

function databaseUrl() {
  if (process.env.DATABASE_URL_FILE) return readFileSync(process.env.DATABASE_URL_FILE, "utf8").trim();
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  throw new Error("DATABASE_URL_FILE or DATABASE_URL is required");
}

const db = createDb({ connectionString: databaseUrl() });
const app = createApp({ submit: db.submit });
const port = parseInt(process.env.PORT || "3040", 10);

app.listen(port, process.env.HOST || "0.0.0.0", () => {
  console.log(JSON.stringify({ t: new Date().toISOString(), event: "listening", port }));
});

function shutdown() {
  app.close(() => {
    db.close().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
