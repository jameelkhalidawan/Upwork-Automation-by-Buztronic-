/**
 * Upwork job search scraper — mirrors the common “puppeteer-real-browser” tutorial flow:
 * connect (anti-detection) → open URL → wait for Cloudflare → collect visible job tiles → JSON.
 *
 * Upwork changes markup often; if fields come back empty, update selectors using DevTools or
 * `npx puppeteer-real-browser` tests. Review Upwork’s Terms before automating.
 */

const { connect } = require("puppeteer-real-browser");

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** While Cloudflare/Upwork navigates, title()/content() can throw this — retry instead of failing. */
function isTransientPuppeteerError(err) {
  const msg = String(err && err.message ? err.message : err);
  return /Execution context was destroyed|Cannot find context|Target closed|because of a navigation/i.test(
    msg
  );
}

async function withNavigationRetry(fn, { attempts = 8, pauseMs = 1000 } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (!isTransientPuppeteerError(err) || i === attempts - 1) throw err;
      await delay(pauseMs);
    }
  }
  throw last;
}

async function isCloudflareChallenge(page) {
  try {
    const [title, html] = await Promise.all([page.title(), page.content()]);
    const blob = `${title}\n${html}`;
    return [
      /just a moment/i,
      /checking your browser/i,
      /cf-browser-verification/i,
      /challenges\.cloudflare\.com/i,
      /attention required/i,
    ].some((re) => re.test(blob));
  } catch (err) {
    if (isTransientPuppeteerError(err)) return true;
    throw err;
  }
}

async function waitForCloudflareClear(page, { timeoutMs = 180000, pollMs = 1500 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!(await isCloudflareChallenge(page))) {
      await delay(800);
      if (!(await isCloudflareChallenge(page))) return;
    }
    await delay(pollMs);
  }
  throw new Error("Timed out waiting for Cloudflare / bot check to finish");
}

async function autoScroll(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let y = 0;
      const step = 600;
      const id = setInterval(() => {
        window.scrollBy(0, step);
        y += step;
        if (y >= Math.min(document.body.scrollHeight, 12000)) {
          clearInterval(id);
          resolve();
        }
      }, 80);
    });
  });
}

async function collectPageDebug(page) {
  return page.evaluate(() => {
    const hrefs = [...document.querySelectorAll("a[href]")]
      .map((a) => a.getAttribute("href"))
      .filter(Boolean);
    const jobish = hrefs.filter(
      (h) =>
        h.includes("/jobs/") ||
        h.includes("search/jobs") ||
        h.includes("freelance-jobs")
    );
    return {
      title: document.title,
      url: location.href,
      totalAnchors: hrefs.length,
      jobishCount: jobish.length,
      jobishSample: jobish.slice(0, 25),
    };
  });
}

async function waitForJobList(page, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const remaining = Math.max(5000, deadline - Date.now());
      await page.waitForFunction(
        () => {
          for (const a of document.querySelectorAll("a[href]")) {
            const h = a.getAttribute("href") || "";
            if (!h || h.startsWith("#")) continue;
            if (/saved|collections/i.test(h)) continue;
            try {
              const path = new URL(h, "https://www.upwork.com").pathname.replace(/\/$/, "");
              if (path.includes("/nx/search/jobs") && (path.includes("/details/") || /~\d|~01/i.test(h)))
                return true;
              if (path.startsWith("/jobs/") && path.length > "/jobs/xxxx".length) return true;
              if (path.includes("/freelance-jobs/") && /~\d|~01/i.test(h)) return true;
            } catch {
              /* ignore */
            }
          }
          return false;
        },
        { timeout: Math.min(30_000, remaining) }
      );
      return;
    } catch (err) {
      if (Date.now() >= deadline) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      await delay(1200);
    }
  }
  throw new Error("Timed out waiting for job list links to appear");
}

/**
 * Returns plain job objects from whatever tiles are currently in the DOM.
 */
async function extractJobsStructured(page) {
  return page.evaluate(() => {
    function clean(s) {
      return String(s || "")
        .replace(/\u00a0/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    }

    function absUrl(href) {
      if (!href) return "";
      try {
        return new URL(href, "https://www.upwork.com").href.split("#")[0];
      } catch {
        return href;
      }
    }

    function jobIdFromUrl(url) {
      const s = String(url);
      const m = s.match(/~([0-9a-z]{10,})/i);
      if (m) return "~" + m[1];
      const m2 = s.match(/\/details\/([^/?#]+)/i);
      if (m2) return m2[1];
      return "";
    }

    function canonicalJobLink(href) {
      try {
        const u = new URL(absUrl(href));
        u.search = "";
        u.hash = "";
        return u.href.replace(/\/$/, "");
      } catch {
        return String(href || "")
          .split("?")[0]
          .split("#")[0]
          .replace(/\/$/, "");
      }
    }

    /** Job listing snippet — Upwork often uses line-clamp + few reliable data-test attrs. */
    function pickDescription(root, titleText) {
      const titleNorm = clean(titleText);
      const titlePrefix = titleNorm.slice(0, Math.min(48, titleNorm.length));

      const prefer = [
        '[data-test="job-description-text"]',
        '[data-test="JobDescription"]',
        '[data-test="jobDescription"]',
        '[data-test="Description"]',
        '[data-qa="job-description"]',
        '[data-ev-sublocation="job_description"]',
        '[class*="job-description"]',
        '[class*="JobDescription"]',
        '[class*="snippet-body"]',
        '[class*="snippet_body"]',
        ".air3-line-clamp",
        '[class*="air3-line-clamp"]',
        '[class*="line-clamp"]',
        '[class*="text-body"]',
      ];
      for (const sel of prefer) {
        const found = root.querySelectorAll(sel);
        for (const el of found) {
          const t = clean(el.innerText);
          if (t.length < 50) continue;
          if (titlePrefix && t.startsWith(titlePrefix)) continue;
          if (t === titleNorm) continue;
          if (/^\d+\s*(second|minute|hour|day|week|month)s?\s+ago$/i.test(t)) continue;
          if (/^(Hourly|Fixed\s+price|Est\.)/i.test(t) && t.length < 120) continue;
          return t;
        }
      }

      let best = { t: "", score: -1 };
      const nodeLists = [
        root.querySelectorAll(
          'p, [class*="line-clamp"], [class*="LineClamp"], [class*="snippet"], [class*="clamp"]'
        ),
        root.querySelectorAll("div, span"),
      ];
      for (const nodes of nodeLists) {
        if (!nodes.length) continue;
        for (const el of nodes) {
          const t = clean(el.innerText);
          if (t.length < 80 || t.length > 12_000) continue;
          if (titlePrefix && t.startsWith(titlePrefix)) continue;
          if (t === titleNorm) continue;
          if (/^(Hourly|Fixed\s+price|Est\.|Posted\b|\d+\s+\w+\s+ago)/i.test(t) && t.length < 160)
            continue;
          if (/^\$/.test(t) && t.length < 100) continue;
          if (/\bago\b$/i.test(t) && t.length < 40) continue;
          const words = t.split(/\s+/).length;
          if (words < 18) continue;
          const inClamp =
            !!el.closest(
              '[class*="line-clamp"], [class*="LineClamp"], [class*="snippet"], .air3-line-clamp'
            ) || el.matches?.('[class*="line-clamp"], [class*="LineClamp"], [class*="snippet"]');
          const score = t.length + (inClamp ? 400_000 : 0);
          if (score > best.score) best = { t, score };
        }
        if (best.t.length) break;
      }
      return best.t;
    }

    function collectShortLines(root, maxLen) {
      const lines = [];
      const nodes = root.querySelectorAll(
        '[data-test="job-type"], [data-test="budget"], [data-test="posted-on"], [data-test="published-on"], [data-test="JobPostedOn"], li, span, strong, p, time'
      );
      for (const n of nodes) {
        const t = clean(n.innerText);
        if (!t || t.length < 3 || t.length > maxLen) continue;
        lines.push(t);
      }
      return lines;
    }

    function pickPosted(root) {
      const el = root.querySelector(
        '[data-test="posted-on"], [data-test="published-on"], [data-test="JobPostedOn"], time[datetime]'
      );
      if (el) {
        const t = clean(el.getAttribute("datetime") || el.textContent || el.innerText);
        if (t.length < 80) return t.replace(/^Posted\s+/i, "").trim() || t;
      }
      for (const t of collectShortLines(root, 100)) {
        if (/^\d{1,4}\s*(second|minute|hour|day|week|month)s?\s+ago$/i.test(t)) return t;
        if (/^Posted\s+.+\s+ago$/i.test(t)) return t.replace(/^Posted\s+/i, "").trim();
        if (/^Yesterday\b/i.test(t)) return t;
      }
      return "";
    }

    function pickDuration(root) {
      for (const t of collectShortLines(root, 220)) {
        if (t.split(/\s+/).length > 22) continue;
        if (
          /Est\.\s*time|hrs?\s*\/\s*week|hours?\s+per\s+week|\b\d+\s*\+\s*hrs\b|Not sure|Less than|More than|\d+\s*to\s*\d+\s+month/i.test(
            t
          )
        ) {
          if (/^We['’]re|^We are|^I['’]m|^About the\b/i.test(t)) continue;
          return t;
        }
      }
      const el = root.querySelector('[data-test="duration"], [data-test="engagement"]');
      return el ? clean(el.innerText) : "";
    }

    function pickBudget(root) {
      const parts = [];
      const seenNorm = new Set();
      const add = (s) => {
        const x = clean(s);
        if (!x || x.length > 180 || x.split(/\s+/).length > 22) return;
        if (/^We['’]re|^We are|^About the\b|^What you/i.test(x)) return;
        if (/^Est\.\s*budget:\s*[·\s\-–—]*$/i.test(x)) return;
        const norm = x.toLowerCase().replace(/\s*·\s*/g, " ").replace(/\s+/g, " ").trim();
        if (seenNorm.has(norm)) return;
        seenNorm.add(norm);
        parts.push(x);
      };

      const bud = root.querySelector('[data-test="budget"]');
      if (bud) add(bud.innerText);

      const jobType = root.querySelector('[data-test="job-type"]');
      if (jobType) add(jobType.innerText);

      for (const t of collectShortLines(root, 200)) {
        if (/ago\b|Proposal|Applicants|Interview|^Visit\s/i.test(t)) continue;
        if (/Est\.\s*time|hrs?\/week|hours?\s+per\s+week|\+\s*hrs/i.test(t) && !/Est\.\s*budget/i.test(t))
          continue;
        if (
          /\$\d|Hourly:|Fixed\s+price|Est\.\s*budget|\/hr\b|\/week\b|\bExpert\b|\bIntermediate\b|\bEntry\b/i.test(
            t
          )
        ) {
          add(t);
        }
      }
      return parts.join(" · ");
    }

    function isLikelyJobHref(href) {
      if (!href || href.startsWith("#")) return false;
      let path;
      try {
        path = new URL(href, "https://www.upwork.com").pathname;
      } catch {
        return false;
      }
      const p = path.replace(/\/$/, "");
      if (/\/jobs\/(saved|collections)(\/|$)/i.test(p)) return false;
      if (p.includes("/nx/search/jobs")) {
        return p.includes("/details/") || /~\d|~01/i.test(href);
      }
      if (p.startsWith("/jobs/")) {
        const rest = p.slice("/jobs/".length);
        if (!rest || rest.length < 4 || /^(saved|collections|search)$/i.test(rest)) return false;
        return true;
      }
      if (p.includes("/freelance-jobs/")) {
        return /~\d|~01/i.test(href);
      }
      return false;
    }

    function jobKeyFromAbs(abs) {
      try {
        const u = new URL(abs);
        return (u.origin + u.pathname).replace(/\/$/, "");
      } catch {
        return abs;
      }
    }

    function jobKeyFromUrl(abs) {
      return jobKeyFromAbs(abs);
    }

    function findRootForLink(a) {
      return (
        a.closest('[data-test="job-tile"]') ||
        a.closest('[data-test="JobTile"]') ||
        a.closest('[data-ev-job_posting]') ||
        a.closest("article") ||
        a.closest('[class*="job-tile"]') ||
        a.closest('[class*="JobTile"]') ||
        a.closest("li") ||
        a.closest('[data-test*="job"]') ||
        a.closest("section") ||
        a.parentElement ||
        a
      );
    }

    /** Primary: any job-like anchor on the page (handles SPA /nx/search/jobs/details/ links). */
    const seenKeys = new Set();
    const anchors = Array.from(document.querySelectorAll("a[href]")).filter((a) =>
      isLikelyJobHref(a.getAttribute("href") || "")
    );

    const out = [];
    for (const linkEl of anchors) {
      const hrefRaw = linkEl.getAttribute("href") || "";
      const linkAbs = absUrl(hrefRaw);
      const link = canonicalJobLink(hrefRaw);
      if (!link || !isLikelyJobHref(linkAbs)) continue;
      const key = jobKeyFromUrl(link);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);

      const root = findRootForLink(linkEl);
      const titleEl = root.querySelector?.(
        '[data-test="job-title"], [data-test="title"], h2, h3, h4, [class*="job-title"]'
      );
      const title = clean(titleEl?.innerText || linkEl.innerText);

      const description = pickDescription(root, title);
      const budget = pickBudget(root);
      const duration = pickDuration(root);
      const posted = pickPosted(root);

      const skills = Array.from(
        root.querySelectorAll(
          '[data-test="skill"], [data-test="SkillBadge"], [class*="skill"] span, .air3-token'
        )
      )
        .map((n) => clean(n.innerText))
        .filter((s) => s && s.length < 60 && !/^\+\d+$/.test(s));

      out.push({
        jobId: jobIdFromUrl(linkAbs) || key,
        title,
        description,
        budget,
        duration,
        posted,
        skills,
        link,
      });
    }

    if (!out.length) {
      const loose = [];
      const seenLoose = new Set();
      for (const a of document.querySelectorAll('a[href*="/jobs/"]')) {
        const link = absUrl(a.getAttribute("href"));
        if (!link) continue;
        let path;
        try {
          path = new URL(link).pathname.replace(/\/$/, "");
        } catch {
          continue;
        }
        if (!path.startsWith("/jobs/")) continue;
        const rest = path.slice("/jobs/".length);
        if (!rest || rest.length < 4) continue;
        if (/^(saved|collections|search)$/i.test(rest)) continue;
        const stableKey = jobKeyFromUrl(link);
        if (!stableKey || seenLoose.has(stableKey)) continue;
        seenLoose.add(stableKey);
        const root = findRootForLink(a);
        const titleEl =
          root.querySelector?.(
            '[data-test="job-title"], [data-test="title"], h2, h3, h4, [class*="job-title"]'
          ) || a;
        const linkCanon = canonicalJobLink(a.getAttribute("href") || "");
        loose.push({
          jobId: jobIdFromUrl(link) || stableKey,
          title: clean(titleEl.innerText || a.innerText),
          description: pickDescription(root, clean(titleEl.innerText || a.innerText)),
          budget: pickBudget(root),
          duration: pickDuration(root),
          posted: pickPosted(root),
          skills: [],
          link: linkCanon,
        });
      }
      return loose;
    }

    return out;
  });
}

/**
 * @param {string} searchUrl - Upwork job search URL (nx/search/jobs/...)
 * @param {object} [options]
 * @param {boolean} [options.headless=false]
 * @param {boolean} [options.turnstile=true] - auto-click Cloudflare Turnstile when present
 * @param {boolean} [options.debug=false] - print DOM hints when zero jobs are scraped
 * @param {import('rebrowser-puppeteer-core').CookieParam[]} [options.cookies] - optional; logged-in enrichment like in the video
 */
async function scrapeJobs(searchUrl, options = {}) {
  const headless = options.headless === true ? true : false;
  const turnstile = options.turnstile !== false;

  const { browser, page } = await connect({
    headless,
    turnstile,
    args: [],
  });

  try {
    if (Array.isArray(options.cookies) && options.cookies.length) {
      await page.setCookie(...options.cookies);
    }

    await page.goto(searchUrl, { waitUntil: "load", timeout: 180000 });
    await waitForCloudflareClear(page);
    await waitForJobList(page);
    await delay(3500);
    await withNavigationRetry(() => autoScroll(page));

    let jobs = await withNavigationRetry(() => extractJobsStructured(page));

    const seen = new Set();
    jobs = jobs.filter((j) => {
      if (!j.link || seen.has(j.link)) return false;
      seen.add(j.link);
      return true;
    });

    if (jobs.length === 0 && options.debug) {
      const dbg = await withNavigationRetry(() => collectPageDebug(page));
      console.error("[upwork scraper] Zero jobs extracted. Debug:", JSON.stringify(dbg, null, 2));
    }

    return jobs;
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = {
  scrapeJobs,
  collectPageDebug,
  delay,
  waitForCloudflareClear,
  isCloudflareChallenge,
};
