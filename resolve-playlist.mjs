// resolve-playlist.mjs
// Run with: node resolve-playlist.mjs (Node 18+ / 20+ / 22+)

import fs from "node:fs/promises";

const CONFIG = {
  playlistUrl: process.env.PLAYLIST_URL || "https://premiumplugx.net/playlist.m3u",
  outputM3uPath: process.env.OUTPUT_M3U || "./resolved-playlist.m3u",
  reportJsonPath: process.env.OUTPUT_REPORT || "./resolved-report.json",
  concurrency: Number(process.env.CONCURRENCY || 3),
  timeoutMs: Number(process.env.TIMEOUT_MS || 10000),
  maxRetries: Number(process.env.MAX_RETRIES || 2),
  delayBetweenRequestsMs: Number(process.env.DELAY_MS || 150),
  headers: {
    accept: "*/*",
    "accept-language": "en-GB",
    priority: "u=1, i",
    "sec-ch-ua": '"Not A(Brand";v="8", "Chromium";v="132"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "cross-site",
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
  },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCloudflareChallenge(res, bodySnippet = "") {
  const mitigated = res.headers.get("cf-mitigated");
  if (mitigated && mitigated.toLowerCase().includes("challenge")) return true;
  if (bodySnippet.includes("Just a moment...") || bodySnippet.includes("challenges.cloudflare.com")) {
    return true;
  }
  return false;
}

function parseKodipropHeaders(metaLines) {
  const extra = {};
  for (const line of metaLines) {
    const match = line.match(/^#KODIPROP:([^=]+)=(.+)$/i);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const val = match[2].trim();
    if (!key.startsWith("inputstream.adaptive.")) {
      extra[key] = val;
    }
  }
  return extra;
}

function parseM3uEntries(m3uText) {
  const lines = m3uText.split(/\r?\n/);
  const entries = [];
  let pendingMeta = [];

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      entries.push({ type: "raw", line });
      continue;
    }

    if (trimmed.startsWith("#")) {
      if (trimmed === "#EXTM3U" && pendingMeta.length === 0 && entries.length === 0) {
        entries.push({ type: "raw", line });
      } else {
        pendingMeta.push(line);
      }
      continue;
    }

    entries.push({
      type: "stream",
      meta: pendingMeta,
      originalUrl: trimmed,
      resolvedUrl: trimmed,
      status: null,
      cfRay: null,
      cfMitigated: null,
      changed: false,
      error: null,
    });
    pendingMeta = [];
  }

  if (pendingMeta.length > 0) {
    entries.push({ type: "raw", line: pendingMeta.join("\n") });
  }

  return entries;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveStreamUrl(url, extraHeaders = {}) {
  const requestHeaders = { ...CONFIG.headers, ...extraHeaders };

  for (let attempt = 0; attempt <= CONFIG.maxRetries; attempt++) {
    try {
      let res = await fetchWithTimeout(
        url,
        { method: "HEAD", redirect: "manual", headers: requestHeaders },
        CONFIG.timeoutMs
      );

      let location = res.headers.get("location");

      // Some endpoints ignore HEAD or return 403/405 without Location; fall back to GET headers
      if (!location && (res.status === 405 || res.status === 403 || res.status === 200)) {
        res.body?.cancel?.();
        res = await fetchWithTimeout(
          url,
          { method: "GET", redirect: "manual", headers: requestHeaders },
          CONFIG.timeoutMs
        );
        location = res.headers.get("location");
      }

      const cfRay = res.headers.get("cf-ray");
      const cfMitigated = res.headers.get("cf-mitigated");

      if (location) {
        res.body?.cancel?.();
        return {
          resolvedUrl: new URL(location, url).toString(),
          status: res.status,
          cfRay,
          cfMitigated,
          changed: true,
          error: null,
        };
      }

      const contentType = res.headers.get("content-type") || "";
      let snippet = "";
      if (contentType.includes("text/html")) {
        const text = await res.text().catch(() => "");
        snippet = text.slice(0, 400);
      } else {
        res.body?.cancel?.();
      }

      if (isCloudflareChallenge(res, snippet)) {
        return {
          resolvedUrl: url,
          status: res.status,
          cfRay,
          cfMitigated: cfMitigated || "challenge",
          changed: false,
          error: "cloudflare_challenge",
        };
      }

      if ((res.status === 429 || res.status >= 500) && attempt < CONFIG.maxRetries) {
        await sleep(500 * (attempt + 1));
        continue;
      }

      return {
        resolvedUrl: url,
        status: res.status,
        cfRay,
        cfMitigated,
        changed: false,
        error: res.ok ? null : `http_${res.status}`,
      };
    } catch (err) {
      if (attempt < CONFIG.maxRetries) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      return {
        resolvedUrl: url,
        status: "ERR",
        cfRay: null,
        cfMitigated: null,
        changed: false,
        error: err?.name === "AbortError" ? "timeout" : err?.message || "fetch_failed",
      };
    }
  }
}

async function runPool(items, workerFn, concurrency) {
  let index = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(items.length, 1)) },
    async () => {
      while (index < items.length) {
        const current = index++;
        await workerFn(items[current], current);
        if (CONFIG.delayBetweenRequestsMs > 0) {
          await sleep(CONFIG.delayBetweenRequestsMs);
        }
      }
    }
  );
  await Promise.all(workers);
}

async function main() {
  const playlistRes = await fetchWithTimeout(
    CONFIG.playlistUrl,
    { method: "GET", headers: CONFIG.headers },
    CONFIG.timeoutMs
  );

  const playlistText = await playlistRes.text();
  if (!playlistRes.ok || !playlistText.includes("#EXTM3U")) {
    const ray = playlistRes.headers.get("cf-ray");
    const mitigated = playlistRes.headers.get("cf-mitigated");
    throw new Error(
      `Playlist fetch failed (status=${playlistRes.status}, cf-ray=${ray}, cf-mitigated=${mitigated})`
    );
  }

  const entries = parseM3uEntries(playlistText);
  const streamEntries = entries.filter((e) => e.type === "stream");

  console.log(`Loaded ${streamEntries.length} stream entries from ${CONFIG.playlistUrl}`);

  await runPool(
    streamEntries,
    async (entry, idx) => {
      const extraHeaders = parseKodipropHeaders(entry.meta);
      const result = await resolveStreamUrl(entry.originalUrl, extraHeaders);
      Object.assign(entry, result);
      console.log(
        `[${idx + 1}/${streamEntries.length}] ${entry.status} ${entry.originalUrl}` +
          (entry.changed ? ` -> ${entry.resolvedUrl}` : ` (${entry.error || "no_redirect"})`)
      );
    },
    CONFIG.concurrency
  );

  const outputLines = [];
  for (const item of entries) {
    if (item.type === "raw") {
      outputLines.push(item.line);
    } else {
      outputLines.push(...item.meta);
      outputLines.push(item.resolvedUrl);
    }
  }

  await fs.writeFile(CONFIG.outputM3uPath, outputLines.join("\n") + "\n", "utf8");

  const summary = {
    generatedAt: new Date().toISOString(),
    playlistUrl: CONFIG.playlistUrl,
    totalStreams: streamEntries.length,
    resolvedCount: streamEntries.filter((e) => e.changed).length,
    challengedCount: streamEntries.filter((e) => e.error === "cloudflare_challenge").length,
    failedCount: streamEntries.filter((e) => !e.changed && e.error !== "cloudflare_challenge").length,
    items: streamEntries.map(({ originalUrl, resolvedUrl, status, cfRay, cfMitigated, changed, error }) => ({
      originalUrl,
      resolvedUrl,
      status,
      cfRay,
      cfMitigated,
      changed,
      error,
    })),
  };

  await fs.writeFile(CONFIG.reportJsonPath, JSON.stringify(summary, null, 2), "utf8");

  console.log(
    `Done. Resolved: ${summary.resolvedCount}/${summary.totalStreams}, ` +
      `Challenged: ${summary.challengedCount}, Failed: ${summary.failedCount}`
  );
  console.log(`Playlist written to ${CONFIG.outputM3uPath}`);
  console.log(`Report written to ${CONFIG.reportJsonPath}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
