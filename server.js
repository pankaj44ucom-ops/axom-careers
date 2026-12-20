require("dotenv").config();
const express = require("express");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.BRAVE_SEARCH_API_KEY;
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "jobs.json");
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const officialDomains = [
  // Assam state government and recruitment bodies
  "apsc.nic.in", "slprbassam.in", "assam.gov.in", "sebaonline.org",
  "nhm.assam.gov.in", "dme.assam.gov.in", "dhss.assam.gov.in",
  "skill.assam.gov.in",
  // Central government and national recruitment bodies
  "upsc.gov.in", "ssc.gov.in", "ibps.in", "rbi.org.in",
  "indiapost.gov.in", "indianrailways.gov.in", "ncs.gov.in",
  "employmentnews.gov.in", "nielit.gov.in",
  // Employer-owned career sites (private-sector discovery)
  "amazon.jobs", "careers.tcs.com", "careers.infosys.com",
  "careers.wipro.com", "careers.hcltech.com", "careers.accenture.com",
  "careers.ibm.com", "jobs.cisco.com", "careers.microsoft.com"
];

function readJobs() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); }
  catch { return []; }
}
function writeJobs(jobs) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(jobs, null, 2));
}
function cleanText(value = "") {
  return String(value).replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}
function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); }
  catch { return ""; }
}

async function discoverJobs() {
  if (!API_KEY) {
    console.warn("Job discovery skipped: BRAVE_SEARCH_API_KEY is not configured.");
    return;
  }
  const existing = readJobs();
  const byUrl = new Map(existing.map(j => [j.url, j]));
  let discovered = 0;

  for (const domain of officialDomains) {
    const query = `Assam OR Guwahati OR Northeast India jobs recruitment vacancy careers application ${new Date().getFullYear()} site:${domain}`;
    try {
      const response = await fetch(
        "https://api.search.brave.com/res/v1/web/search?q=" +
        encodeURIComponent(query) + "&count=10&freshness=pw",
        { headers: { "Accept": "application/json", "X-Subscription-Token": API_KEY } }
      );
      if (!response.ok) {
        console.error(`Search provider returned ${response.status} for ${domain}`);
        continue;
      }
      const data = await response.json();
      const results = (data.web && data.web.results) || [];
      for (const result of results) {
        const url = result.url;
        if (!url || !domainOf(url).endsWith(domain)) continue;
        if (byUrl.has(url)) continue;
        const title = cleanText(result.title);
        const description = cleanText(result.description);
        if (!title) continue;
        byUrl.set(url, {
          id: Buffer.from(url).toString("base64url").slice(0, 18),
          title,
          organisation: domain,
          description: description || "Open the official source to read the recruitment notice.",
          url,
          sourceDomain: domainOf(url),
          discoveredAt: new Date().toISOString(),
          status: "discovered",
          verificationNote: "Search result found on an allow-listed domain. Confirm the original notice, eligibility and dates before relying on it."
        });
        discovered++;
      }
    } catch (error) {
      console.error(`Could not search ${domain}:`, error.message);
    }
  }

  // Broad private-sector discovery query. Results are marked as leads and must
  // be checked against the employer's own careers page before publication.
  try {
    const query = `private company jobs Assam Guwahati careers hiring ${new Date().getFullYear()}`;
    const response = await fetch(
      "https://api.search.brave.com/res/v1/web/search?q=" +
      encodeURIComponent(query) + "&count=20&freshness=pw",
      { headers: { "Accept": "application/json", "X-Subscription-Token": API_KEY } }
    );
    if (response.ok) {
      const data = await response.json();
      for (const result of ((data.web && data.web.results) || [])) {
        const url = result.url;
        const domain = domainOf(url);
        if (!url || !domain || byUrl.has(url)) continue;
        const title = cleanText(result.title);
        const description = cleanText(result.description);
        if (!title) continue;
        byUrl.set(url, {
          id: Buffer.from(url).toString("base64url").slice(0, 18),
          title,
          organisation: domain,
          description: description || "Search lead: open the employer's own careers page to verify this opportunity.",
          url,
          sourceDomain: domain,
          discoveredAt: new Date().toISOString(),
          status: "discovered",
          verificationNote: "Broad private-sector search lead. Confirm the employer identity and locate the same vacancy on the employer's official careers website before relying on it."
        });
        discovered++;
      }
    }
  } catch (error) {
    console.error("Could not run broad private-sector search:", error.message);
  }

  const merged = [...byUrl.values()]
    .sort((a, b) => new Date(b.discoveredAt) - new Date(a.discoveredAt))
    .slice(0, 500);
  writeJobs(merged);
  console.log(`Discovery finished. Added ${discovered} new result(s).`);
}

app.get("/api/jobs", (req, res) => {
  const jobs = readJobs().filter(j => j.status !== "hidden");
  res.json({
    jobs,
    lastChecked: jobs.reduce((latest, j) => !latest || j.discoveredAt > latest ? j.discoveredAt : latest, null),
    configured: Boolean(API_KEY)
  });
});

app.get("/api/health", (req, res) => res.json({
  ok: true,
  searchConfigured: Boolean(API_KEY),
  schedule: process.env.UPDATE_CRON || "0 */6 * * *"
}));

app.post("/api/refresh", async (req, res) => {
  if (!API_KEY) return res.status(503).json({ error: "Add BRAVE_SEARCH_API_KEY to the server environment first." });
  await discoverJobs();
  res.json({ ok: true, message: "Search completed." });
});

const schedule = process.env.UPDATE_CRON || "0 */6 * * *";
if (cron.validate(schedule)) cron.schedule(schedule, discoverJobs);
else console.error("Invalid UPDATE_CRON; scheduled search disabled.");

app.listen(PORT, async () => {
  console.log(`Axom Careers running on http://localhost:${PORT}`);
  if (API_KEY) await discoverJobs();
});
