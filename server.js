
const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "jobs.json");

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const searchTerms = [
  "Assam government recruitment vacancy",
  "Assam latest job notification",
  "APSC recruitment Assam",
  "SLPRB Assam recruitment",
  "Assam direct recruitment",
  "Guwahati private jobs vacancy",
  "NHM Assam recruitment",
  "Assam teacher recruitment",
  "Assam police recruitment",
  "Northeast India government jobs"
];

function readJobs() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch {
    return [];
  }
}

function writeJobs(jobs) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(jobs, null, 2));
}

function cleanText(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function getTag(item, tag) {
  const match = item.match(
    new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i")
  );
  return match ? cleanText(match[1]) : "";
}

async function discoverJobs() {
  console.log("Starting free job discovery...");

  const existing = readJobs();
  const byUrl = new Map(existing.map(job => [job.url, job]));

  let discovered = 0;

  for (const term of searchTerms) {
    try {
      const rssUrl =
        "https://news.google.com/rss/search?q=" +
        encodeURIComponent(term + " when:7d") +
        "&hl=en-IN&gl=IN&ceid=IN:en";

      const response = await fetch(rssUrl, {
        headers: {
          "User-Agent": "AxomCareers/1.0"
        },
        signal: AbortSignal.timeout(20000)
      });

      if (!response.ok) {
        console.error("RSS error:", response.status, term);
        continue;
      }

      const xml = await response.text();
      const items = xml.match(/<item[\s\S]*?<\/item>/gi) || [];

      for (const item of items) {
        const title = getTag(item, "title");
        const url = getTag(item, "link");
        const description = getTag(item, "description");
        const pubDate = getTag(item, "pubDate");

        if (!title || !url || byUrl.has(url)) continue;

        const job = {
          id: Buffer.from(url).toString("base64url").slice(0, 18),
          title,
          organisation: "See original recruitment notice",
          description: description ||
            "Open the search result and verify the original recruitment notification.",
          url,
          sourceDomain: "Google News RSS",
          discoveredAt: new Date().toISOString(),
          publishedAt: pubDate || null,
          status: "discovered",
          verificationNote:
            "Automatically discovered through free news search. This is an unverified lead, not an official recruitment confirmation. Check the employer's official website for eligibility, dates and application details."
        };

        byUrl.set(url, job);
        discovered++;
      }

      // Small delay between searches
      await new Promise(resolve => setTimeout(resolve, 1000));

    } catch (error) {
      console.error("Discovery error:", term, error.message);
    }
  }

  const merged = [...byUrl.values()]
    .sort((a, b) =>
      new Date(b.discoveredAt) - new Date(a.discoveredAt)
    )
    .slice(0, 500);

  writeJobs(merged);

  console.log(`Discovery finished. Added ${discovered} new results.`);
  return discovered;
}

app.get("/api/jobs", (req, res) => {
  const jobs = readJobs().filter(job => job.status !== "hidden");

  res.json({
    jobs,
    lastChecked: jobs.reduce(
      (latest, job) =>
        !latest || job.discoveredAt > latest
          ? job.discoveredAt
          : latest,
      null
    ),
    configured: true,
    searchProvider: "Free Google News RSS"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    searchConfigured: true,
    searchProvider: "Free Google News RSS",
    schedule: process.env.UPDATE_CRON || "0 */6 * * *"
  });
});

let refreshRunning = false;

app.post("/api/refresh", async (req, res) => {
  if (refreshRunning) {
    return res.status(409).json({
      error: "A refresh is already running."
    });
  }

  refreshRunning = true;

  try {
    const added = await discoverJobs();

    res.json({
      ok: true,
      message: "Free job search completed.",
      added
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  } finally {
    refreshRunning = false;
  }
});

const schedule = process.env.UPDATE_CRON || "0 */6 * * *";

if (cron.validate(schedule)) {
  cron.schedule(schedule, async () => {
    if (refreshRunning) return;

    refreshRunning = true;
    try {
      await discoverJobs();
    } catch (error) {
      console.error("Scheduled refresh failed:", error.message);
    } finally {
      refreshRunning = false;
    }
  });
}

app.listen(PORT, async () => {
  console.log(`Axom Careers running on port ${PORT}`);

  if (!readJobs().length) {
    refreshRunning = true;
    try {
      await discoverJobs();
    } catch (error) {
      console.error("Initial discovery failed:", error.message);
    } finally {
      refreshRunning = false;
    }
  }
});
