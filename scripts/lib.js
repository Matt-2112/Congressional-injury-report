// Shared helpers for the data pipeline.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { XMLParser, XMLValidator } from "fast-xml-parser";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = path.join(ROOT, "data");
export const CACHE_DIR = path.join(DATA_DIR, "cache");
export const SITE_DATA_DIR = path.join(ROOT, "site", "data");

// senate.gov and house.gov 403 default fetch user agents.
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

export const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  trimValues: true,
});

// Backoff schedule leans long: clerk.house.gov rate-limits bursts from
// datacenter IPs (GitHub Actions) with 403s whose cool-down can run minutes.
// CI time is cheap; a slow green run beats a fast red one.
const BACKOFF_MS = [2000, 10000, 30000, 90000, 180000];

export async function fetchText(url, { retries = BACKOFF_MS.length, allow404 = false, validate } = {}) {
  // On CI (datacenter IPs) pace requests slightly; residential IPs don't
  // trip the Clerk's limiter, so local runs stay fast.
  if (process.env.CI) await new Promise((r) => setTimeout(r, 150 + Math.random() * 150));
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (res.status === 404 && allow404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const text = await res.text();
      if (validate && !validate(text)) throw new Error(`Malformed or truncated body for ${url}`);
      return text;
    } catch (err) {
      if (attempt >= retries) throw err;
      const base = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
      await new Promise((r) => setTimeout(r, base + Math.random() * 1000));
    }
  }
}

// senate.gov occasionally returns a 200 with a body cut off mid-tag, which
// crashes the XML parser. Check structured bodies before trusting them.
function validatorFor(cacheKey) {
  if (cacheKey.endsWith(".xml")) return (t) => XMLValidator.validate(t) === true;
  if (cacheKey.endsWith(".json")) {
    return (t) => {
      try {
        JSON.parse(t);
        return true;
      } catch {
        return false;
      }
    };
  }
  return null;
}

// Fetch with an on-disk cache. Roll-call XML is immutable once published, so
// cached files are trusted forever; pass maxAgeMs for sources that change.
// A cached file that fails validation (e.g. a truncated body saved by an
// earlier run) is refetched.
export async function fetchCached(url, cacheKey, { maxAgeMs = Infinity, allow404 = false } = {}) {
  const file = path.join(CACHE_DIR, cacheKey);
  const validate = validatorFor(cacheKey);
  if (existsSync(file)) {
    const { mtimeMs } = await import("node:fs").then((fs) => fs.promises.stat(file));
    if (Date.now() - mtimeMs < maxAgeMs) {
      const cached = await readFile(file, "utf8");
      if (!validate || validate(cached)) return cached;
      log("cache", `discarding malformed ${cacheKey}`);
    }
  }
  const text = await fetchText(url, { allow404, validate });
  if (text === null) return null;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return text;
}

export async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value, null, 2) + "\n");
}

export function asArray(x) {
  return x === undefined || x === null ? [] : Array.isArray(x) ? x : [x];
}

// "6-Jan-2026" or "June 24, 2026,  10:30 PM" → "2026-01-06"
export function toIsoDate(s) {
  const d = new Date(String(s).replace(/,\s+/g, ", "));
  if (Number.isNaN(d.getTime())) throw new Error(`Unparseable date: ${s}`);
  return d.toISOString().slice(0, 10);
}

export function todayIso() {
  // Report dates in US Eastern time, where Congress lives.
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

// Congress number and session for a given year: 119th = 2025–26.
export function congressForYear(year) {
  const congress = Math.floor((year - 1789) / 2) + 1;
  const session = year % 2 === 1 ? 1 : 2;
  return { congress, session };
}

export function log(step, msg) {
  console.log(`[${step}] ${msg}`);
}

// Map with bounded concurrency — hundreds of small XML fetches would be slow
// serially and rude in parallel.
export async function pMap(items, fn, concurrency = 8) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}
