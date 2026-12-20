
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

// Official recruitment sources
const sources = [
  {
    name: "Assam Public Service Commission",
    domain: "apsc.nic.in",
    url: "https://apsc.nic.in/"
  },
  {
    name: "SLPRB Assam",
    domain: "slprbassam.in",
    url: "https://slprbassam.in/"
  },
  {
    name: "Directorate of Medical Education",
    domain: "dme.assam.gov.in",
    url: "https://dme.assam.gov.in/documents-detail/recruitment"
  },
  {
    name: "Directorate of Elementary Education",
    domain: "dee.assam.gov.in",
    url: "https://dee.assam.gov.in/"
  },
  {
    name: "National Health Mission Assam",
    domain: "nhm.assam.gov.in",
    url: "https://nhm.assam.gov.in/"
  },
  {
    name: "Gauhati High Court",
    domain: "ghconline.gov.in",
    url: "https://ghconline.gov.in/"
  },
  {
    name: "SEBA Assam",
    domain: "sebaonline.org",
    url: "https://sebaonline.org/"
  },
  {
    name: "Directorate of Secondary Education",
    domain: "madhyamik.assam.gov.in",
    url: "https://madhyamik.assam.gov.in/"
  },
  {
    name: "Medical and Health Recruitment Board",
    domain: "mhrb.assam.gov.in",
    url: "https://mhrb.assam.gov.in/"
  }
];

const recruitmentWords = [
  "recruitment",
  "advertisement",
  "vacancy",
  "vacancies",
  "career",
  "careers",
  "job",
  "jobs",
  "appointment",
  "engagement",
  "walk-in",
  "walk in",
  "application",
  "apply online",
  "employment",
  "selection",
  "notification",
  "grade-iii",
  "grade-iv",
  "grade iii",
  "grade iv",
  "teacher",
  "constable",
  "sub inspector",
  "staff nurse",
  "assistant",
  "officer",
  "demonstrator",
  "professor",
  "corrigendum"
];

const excludedWords = [
  "result",
  "answer key",
  "admit card",
  "syllabus",
  "merit list",
  "selected candidates"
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
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function domainOf(value) {
  try {
    return new URL(value).hostname
      .toLowerCase()
      .replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isOfficialUrl(value, allowedDomain) {
  const host = domainOf(value);

  return host === allowedDomain ||
    host.endsWith("." + allowedDomain);
}

function isRecruitmentLink(title, url) {
  const text = (title + " " + url).toLowerCase();

  if (excludedWords.some(word => text.includes(word))) {
    return false;
  }

  return recruitmentWords.some(word => text.includes(word));
}

function getLinks(html, baseUrl) {
  const links = [];
  const matches = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) || [];

  for (const tag of matches) {
    const hrefMatch = tag.match(
      /\bhref\s*=\s*["']([^"']+)["']/i
    );

    if (!hrefMatch) continue;

    const rawHref = hrefMatch[1].trim();

    if (
      !rawHref ||
      rawHref.startsWith("#") ||
      rawHref.startsWith("javascript:") ||
      rawHref.startsWith("mailto:") ||
      rawHref.startsWith("tel:")
    ) continue;

    try {
      const url = new URL(rawHref, baseUrl);

      if (url.protocol !== "http:" && url.protocol !== "https:") {
        continue;
      }

      url.hash = "";

      const title = cleanText(tag);

      if (!title) continue;

      links.push({
        title,
        url: url.href
      });

    } catch {
      continue;
    }
  }

  return links;
}

async function fetchPage(url) {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; AxomCareers/1.0)",
        "Accept": "text/html,application/xhtml+xml"
      },
      signal: AbortSignal.timeout(18000)
    });

    if (!response.ok) {
      console.log("Page unavailable:", url, response.status);
      return null;
    }

    const finalUrl = response.url;
    const contentType = response.headers.get("content-type") || "";

    if (!contentType.includes("text/html")) return null;

    return {
      html: await response.text(),
      url: finalUrl
    };

  } catch (error) {
    console.log("Could not fetch:", url, error.message);
    return null;
  }
}

async function discoverJobs() {
  console.log("Starting official website monitoring...");

  const existing = readJobs();

  // Remove old Google News and non-official results.
  const byUrl = new Map(
    existing
      .filter(job =>
        sources.some(source =>
          isOfficialUrl(job.url, source.domain)
        )
      )
      .map(job => [job.url, job])
  );

  let discovered = 0;
  let checked = 0;
  let failed = 0;

  for (const source of sources) {
    console.log("Checking:", source.name);

    const firstPage = await fetchPage(source.url);

    if (!firstPage) {
      failed++;
      continue;
    }

    checked++;

    if (!isOfficialUrl(firstPage.url, source.domain)) {
      console.log("Redirected outside official domain:", source.url);
      continue;
    }

    const firstLinks = getLinks(firstPage.html, firstPage.url);

    // Find recruitment-related pages on the same official website.
    const subPages = firstLinks
      .filter(link =>
        isOfficialUrl(link.url, source.domain) &&
        /recruit|career|vacanc|advertisement|notification|document/i
          .test(link.title + " " + link.url)
      )
      .slice(0, 8);

    const pagesToCheck = [
      {
        url: firstPage.url,
        html: firstPage.html
      }
    ];

    for (const page of subPages) {
      const result = await fetchPage(page.url);

      if (
        result &&
        isOfficialUrl(result.url, source.domain)
      ) {
        checked++;

        pagesToCheck.push({
          url: result.url,
          html: result.html
        });
      }

      await new Promise(resolve => setTimeout(resolve, 300));
    }

    for (const page of pagesToCheck) {
      const links = getLinks(page.html, page.url);

      for (const link of links) {
        if (!isOfficialUrl(link.url, source.domain)) continue;

        if (!isRecruitmentLink(link.title, link.url)) continue;

        if (byUrl.has(link.url)) continue;

        const job = {
          id: Buffer.from(link.url)
            .toString("base64url")
            .slice(0, 18),

          title: link.title,
          organisation: source.name,
          description:
            "Recruitment-related notice discovered on the official website. Open the original notice to check post details, eligibility, salary and application dates.",

          url: link.url,
          sourceDomain: source.domain,
          sourcePage: page.url,
          discoveredAt: new Date().toISOString(),
          status: "discovered",

          verificationNote:
            "Link belongs to an official recruitment authority website. Confirm that this is a current vacancy advertisement before applying."
        };

        byUrl.set(link.url, job);
        discovered++;

        console.log("Found:", link.title);
      }
    }

    await new Promise(resolve => setTimeout(resolve, 700));
  }

  const merged = [...byUrl.values()]
    .sort((a, b) =>
      new Date(b.discoveredAt) - new Date(a.discoveredAt)
    )
    .slice(0, 500);

  writeJobs(merged);

  const result = {
    checked,
    failed,
    added: discovered,
    total: merged.length,
    lastChecked: new Date().toISOString()
  };

  fs.writeFileSync(
    path.join(DATA_DIR, "status.json"),
    JSON.stringify(result, null, 2)
  );

  console.log("Monitoring completed:", result);

  return result;
}

let refreshRunning = false;

async function runDiscovery() {
  if (refreshRunning) {
    throw new Error("A refresh is already running.");
  }

  refreshRunning = true;

  try {
    return await discoverJobs();
  } finally {
    refreshRunning = false;
  }
}

app.get("/api/jobs", (req, res) => {
  const jobs = readJobs().filter(job =>
    job.status !== "hidden"
  );

  let status = {};

  try {
    status = JSON.parse(
      fs.readFileSync(
        path.join(DATA_DIR, "status.json"),
        "utf8"
      )
    );
  } catch {}

  res.json({
    jobs,
    total: jobs.length,
    configured: true,
    searchProvider: "Direct official website monitoring",
    lastChecked: status.lastChecked || null,
    monitoring: status
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    searchConfigured: true,
    searchProvider: "Official website monitoring",
    sources: sources.length,
    schedule: process.env.UPDATE_CRON || "0 */6 * * *",
    refreshRunning
  });
});

app.post("/api/refresh", async (req, res) => {
  if (refreshRunning) {
    return res.status(409).json({
      error: "A refresh is already running."
    });
  }

  try {
    const result = await runDiscovery();

    res.json({
      ok: true,
      message: "Official website monitoring completed.",
      ...result
    });

  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

const schedule = process.env.UPDATE_CRON || "0 */6 * * *";

if (cron.validate(schedule)) {
  cron.schedule(schedule, async () => {
    if (refreshRunning) return;

    try {
      await runDiscovery();
    } catch (error) {
      console.error("Scheduled monitoring failed:", error.message);
    }
  });
} else {
  console.error("Invalid UPDATE_CRON schedule.");
}

app.listen(PORT, async () => {
  console.log("Axom Careers running on port " + PORT);

  try {
    await runDiscovery();
  } catch (error) {
    console.error("Initial monitoring failed:", error.message);
  }
});
