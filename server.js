/**
 * HTTP API for scraper.js
 *
 * Each /scrape request must include only:
 *   - Upwork search/listing URL to scrape
 *   - Password (must match SCRAPE_PASSWORD below)
 *
 * Scraping always runs with a visible browser (headless: false) for reliability.
 * Response contains at most the first 5 jobs from the results page.
 *
 * Scraping runs synchronously per request until scrapeJobs() finishes.
 */

const http = require("http");
const { URL } = require("url");
const { scrapeJobs } = require("./scraper");

const PORT = Number(process.env.PORT || 3000);

/** Change this string to your private password (keep the repo private or use env in production). */
const SCRAPE_PASSWORD = "MJK";

const MAX_JOBS_RETURNED = 5;

function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 2_000_000) {
        reject(new Error("Body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

/**
 * @param {http.IncomingMessage} req
 * @returns {Promise<{ url: string }|null>}
 */
async function parseScrapeRequest(req) {
  if (req.method === "GET") {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname !== "/scrape") return null;

    const target = u.searchParams.get("url");
    const password = u.searchParams.get("password");

    if (!target || typeof target !== "string") {
      const err = new Error("Missing or invalid query param `url`");
      err.statusCode = 400;
      throw err;
    }
    if (password !== SCRAPE_PASSWORD) {
      const err = new Error("Unauthorized");
      err.statusCode = 401;
      throw err;
    }

    return { url: target.trim() };
  }

  if (req.method === "POST") {
    const raw = await readBody(req);
    let body;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      const err = new Error("Invalid JSON body");
      err.statusCode = 400;
      throw err;
    }

    const target = body.url;
    const password = body.password;

    if (!target || typeof target !== "string") {
      const err = new Error('JSON body must include string fields "url" and "password"');
      err.statusCode = 400;
      throw err;
    }
    if (password !== SCRAPE_PASSWORD) {
      const err = new Error("Unauthorized");
      err.statusCode = 401;
      throw err;
    }

    return { url: target.trim() };
  }

  return null;
}

async function handleScrape(req, res) {
  let parsed;
  try {
    parsed = await parseScrapeRequest(req);
  } catch (e) {
    const code = e.statusCode || (e instanceof SyntaxError ? 400 : 500);
    const msg =
      code === 401 ? "Unauthorized" : String(e.message || e);
    json(res, code, code === 401 ? { error: "Unauthorized" } : { error: msg });
    return;
  }

  if (!parsed) {
    json(res, 405, { error: "Use GET or POST on /scrape" });
    return;
  }

  console.log(`[scrape] start  ${req.method}  ${parsed.url}`);

  try {
    const jobs = await scrapeJobs(parsed.url, {
      headless: false,
      turnstile: true,
    });
    const top = jobs.slice(0, MAX_JOBS_RETURNED);
    console.log(`[scrape] done   scraped=${jobs.length} returned=${top.length}`);
    json(res, 200, { count: top.length, jobs: top });
  } catch (err) {
    console.error(`[scrape] error`, err);
    json(res, 500, { error: String(err && err.message ? err.message : err) });
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  const pathOnly = new URL(req.url || "/", "http://127.0.0.1").pathname;

  if (pathOnly === "/" || pathOnly === "/health") {
    json(res, 200, {
      ok: true,
      scrape: "GET or POST /scrape with query/body: url + password only",
      maxJobs: MAX_JOBS_RETURNED,
      headless: false,
    });
    return;
  }

  if (pathOnly === "/scrape" && (req.method === "GET" || req.method === "POST")) {
    await handleScrape(req, res);
    return;
  }

  res.statusCode = 404;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end("Not found");
});

server.listen(PORT, () => {
  const base = `http://localhost:${PORT}`;
  const sampleUrl = encodeURIComponent(
    "https://www.upwork.com/nx/search/jobs/?q=saas&sort=recency&page=1&per_page=50"
  );
  console.log(`Upwork scraper API listening on ${base}`);
  console.log(`  Password: set SCRAPE_PASSWORD in server.js (first request will need it)`);
  console.log(
    `  GET  ${base}/scrape?password=YOUR_PASSWORD&url=${sampleUrl}`
  );
  console.log(`  POST ${base}/scrape  body: {"url":"https://...","password":"YOUR_PASSWORD"}`);
});
