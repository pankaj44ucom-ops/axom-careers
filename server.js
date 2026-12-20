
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

const officialDomains = [
  "apsc.nic.in",
  "apsc.gov.in",
  "slprbassam.in",
  "assam.gov.in",
  "sebaonline.org",
  "nhm.assam.gov.in",
  "dme.assam.gov.in",
  "dhss.assam.gov.in",
  "skill.assam.gov.in",
  "upsc.gov.in",
  "ssc.gov.in",
  "ibps.in",
  "rbi.org.in",
  "indiapost.gov.in",
  "ncs.gov.in",
  "nielit.gov.in"
];

const searchTerms = [
  "Assam recruitment vacancy notification",
  "Assam government jobs application",
  "Assam direct recruitment advertisement",
  "Assam police recruitment",
  "Assam teacher recruitment",
  "Assam grade 3 grade 4 recruitment",
  "Assam health department recruitment",
  "Assam public service commission recruitment",
  "Assam government job application form"
];

const jobWords = [
  "recruitment", "vacancy", "vacancies",
  "job", "jobs", "career", "careers",
  "advertisement", "notification",
  "application", "appointment",
  "engagement", "selection", "posts",
  "hiring", "apprentice", "walk-in"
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

function domainOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isOfficialDomain(host) {
  return officialDomains.some(domain =>
    host === domain || host.endsWith("." + domain)
  );
}

function isJobTitle(title) {
  const text = title.toLowerCase();
  return jobWords.some(word => text.includes(word));
}

async function resolveOfficialLink(url) {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 AxomCareers/1.0"
      },
      signal: AbortSignal.timeout(12000)
    });

    const finalUrl = response.url;
    const host = domainOf(finalUrl);

    if (!isOfficialDomain(host)) return null;

    return finalUrl;
  } catch (error) {
    console.log("Could not resolve link:", error.message);
    return null;
  }
}

async function discoverJobs() {
  console.log("Starting official recruitment search...");

  const existing = readJobs();
  const byUrl = new Map(existing.map(job => [job.url, job]));

  let discovered = 0;

  for (const domain of officialDomains) {
    for (const term of searchTerms) {
      const query = `${term} site:${domain} when:7d`;

      const rssUrl =
        "https://news.google.com/rss/search?q=" +
        encodeURIComponent(query) +
        "&hl=en-IN&gl=IN&ceid=IN:en";

      try {
        const response = await fetch(rssUrl, {
          headers: { "User-Agent": "Mozilla/5.0 AxomCareers/1.0" },
          signal: AbortSignal.timeout(15000)
        });

        if (!response.ok) continue;

        const xml = await response.text();
        const items = xml.match(/<item[\s\S]*?<\/item>/gi) || [];

        for (const item of items) {
          const title = getTag(item, "title");
          const newsUrl = getTag(item, "link");
          const description = getTag(item, "description");
          const pubDate = getTag(item, "pubDate");

          if (!title || !newsUrl || !isJobTitle(title)) continue;

          const officialUrl = await resolveOfficialLink(newsUrl);

          if (!officialUrl || byUrl.has(officialUrl)) continue;

          const sourceDomain = domainOf(officialUrl);

          byUrl.set(officialUrl, {
            id: Buffer.from(officialUrl).toString("base64url").slice(0, 18),
            title,
            organisation: sourceDomain,
            description: description ||
              "Open the original official recruitment website for details.",
            url: officialUrl,
            sourceDomain,
            publishedAt: pubDate || null,
            discoveredAt: new Date().toISOString(),
            status: "discovered",
            verificationNote:
              "Official-domain link discovered automatically. Confirm the original advertisement, eligibility and application dates before applying."
          });

          discovered++;
          console.log("New recruitment lead:", title);
        }

        await new Promise(resolve => setTimeout(resolve, 500));

      } catch (error) {
        console.error("Search error:", domain, error.message);
      }
    }
  }

  const merged = [...byUrl.values()]
    .sort((a, b) =>
      new Date(b.discoveredAt) - new Date(a.discoveredAt)
    )
    .slice(0, 500);

  writeJobs(merged);

  console.log(`Search completed. Added ${discovered} result(s).`);

  return discovered;
}

let refreshRunning = false;

app.get("/api/jobs", (req, res) => {
  const jobs = readJobs().filter(job => job.status !== "hidden");

  res.json({
    jobs,
    configured: true,
    searchProvider: "Free RSS with official-domain filtering",
    total: jobs.length
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    searchConfigured: true,
    searchProvider: "Free RSS",
    officialDomains: officialDomains.length,
    schedule: process.env.UPDATE_CRON || "0 */6 * * *"
  });
});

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
      added,
      message: "Official-domain search completed."
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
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
      console.error("Scheduled search failed:", error.message);
    } finally {
      refreshRunning = false;
    }
  });
}

app.listen(PORT, async () => {
  console.log("Axom Careers running on port " + PORT);

  if (!readJobs().length) {
    refreshRunning = true;

    try {
      await discoverJobs();
    } catch (error) {
      console.error(error.message);
    } finally {
      refreshRunning = false;
    }
  }
});
