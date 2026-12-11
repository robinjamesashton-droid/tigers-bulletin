import type { Context, Config } from "@netlify/functions";

interface Story {
  headline: string;
  source: string;
  date: string;
  iso_date: string;
  summary: string;
  url: string;
}

const UA = "Mozilla/5.0 (compatible; TigersBulletinBot/1.0)";

const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function extractTag(xml: string, tag: string): string {
  const regex = new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)<\\/" + tag + ">", "i");
  const match = xml.match(regex);
  if (!match) return "";
  let content = match[1];
  const cdataMatch = content.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  if (cdataMatch) content = cdataMatch[1];
  return content.trim();
}

const NAMED_ENTITIES: Record<string, number> = {
  amp: 38, apos: 39, quot: 34, lt: 60, gt: 62, nbsp: 32,
  lsquo: 8216, rsquo: 8217, ldquo: 8220, rdquo: 8221,
  ndash: 8211, mdash: 8212, hellip: 8230, pound: 163,
};

function decodeOnce(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code.charAt(0) === "#") {
      const isHex = code.charAt(1).toLowerCase() === "x";
      const num = parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!isNaN(num) && num > 0 && num < 0x110000) return String.fromCodePoint(num);
      return whole;
    }
    const named = NAMED_ENTITIES[code.toLowerCase()];
    return named !== undefined ? String.fromCodePoint(named) : whole;
  });
}

function decodeEntities(text: string): string {
  // Run twice because some feeds double-encode (for example &amp;apos;).
  return decodeOnce(decodeOnce(text));
}

function stripHtml(text: string): string {
  return decodeEntities(text.replace(/<[^>]*>/g, "")).trim();
}

function formatDate(d: Date): string {
  return d.getUTCDate() + " " + SHORT_MONTHS[d.getUTCMonth()] + " " + d.getUTCFullYear();
}

function parseRssItems(xmlText: string) {
  const items: { title: string; link: string; pubDate: string; description: string }[] = [];
  const re = /<item[\s>][\s\S]*?<\/item>/gi;
  const blocks = xmlText.match(re) || [];
  for (const block of blocks) {
    items.push({
      title: extractTag(block, "title"),
      link: extractTag(block, "link"),
      pubDate: extractTag(block, "pubDate"),
      description: extractTag(block, "description"),
    });
  }
  return items;
}

async function fetchFeed(
  url: string,
  sourceName: string,
  sevenDaysAgo: number,
  filterFn?: (title: string, description: string) => boolean
): Promise<Story[]> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const xml = await res.text();
    const stories: Story[] = [];
    for (const item of parseRssItems(xml)) {
      if (!item.title || !item.link) continue;
      if (filterFn && !filterFn(item.title, item.description)) continue;
      const parsed = item.pubDate ? new Date(item.pubDate) : null;
      const valid = parsed && !isNaN(parsed.getTime()) ? parsed : null;
      if (valid && valid.getTime() < sevenDaysAgo) continue;
      stories.push({
        headline: stripHtml(item.title),
        source: sourceName,
        date: valid ? formatDate(valid) : "",
        iso_date: valid ? valid.toISOString() : "",
        summary: stripHtml(item.description).slice(0, 220),
        url: item.link,
      });
    }
    return stories;
  } catch (err) {
    console.warn(sourceName + " feed fetch failed:", err);
    return [];
  }
}

// Official Hull City site has no RSS, so read its sitemap.
// Article URLs look like /news/2026/december/11/Some-headline-here/
function slugToHeadline(slug: string): string {
  let text = decodeURIComponent(slug).replace(/[-_]+/g, " ").trim();
  if (!text) return "";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function parseSitemapNews(xml: string, sevenDaysAgo: number): Story[] {
  const stories: Story[] = [];
  const seen = new Set<string>();
  const blocks = xml.match(/<url[\s>][\s\S]*?<\/url>/gi) || [];
  const urlRe = /\/news\/(\d{4})\/([a-z]+)\/(\d{1,2})\/([^\/?#]+)\/?$/i;

  for (const block of blocks) {
    const loc = extractTag(block, "loc");
    if (!loc) continue;
    const m = loc.match(urlRe);
    if (!m) continue;
    if (seen.has(loc)) continue;
    seen.add(loc);

    const monthIndex = MONTHS.indexOf(m[2].toLowerCase());
    if (monthIndex === -1) continue;
    const date = new Date(Date.UTC(parseInt(m[1], 10), monthIndex, parseInt(m[3], 10), 12, 0, 0));
    if (isNaN(date.getTime())) continue;
    if (date.getTime() < sevenDaysAgo) continue;

    const headline = slugToHeadline(m[4]);
    if (!headline) continue;

    stories.push({
      headline: headline,
      source: "Hull City Official",
      date: formatDate(date),
      iso_date: date.toISOString(),
      summary: "Official news from the Hull City website.",
      url: loc,
    });
  }
  return stories;
}

async function fetchOfficialSite(sevenDaysAgo: number): Promise<Story[]> {
  try {
    const res = await fetch("https://www.wearehullcity.co.uk/sitemap.xml", {
      headers: { "User-Agent": UA },
    });
    if (!res.ok) return [];
    const xml = await res.text();
    return parseSitemapNews(xml, sevenDaysAgo);
  } catch (err) {
    console.warn("Hull City Official sitemap fetch failed:", err);
    return [];
  }
}

export default async (req: Request, context: Context) => {
  try {
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const results = await Promise.allSettled([
      fetchFeed(
        "https://feeds.bbci.co.uk/sport/football/teams/hull-city/rss.xml",
        "BBC Sport",
        sevenDaysAgo
      ),
      fetchFeed(
        "https://www.skysports.com/rss/12040",
        "Sky Sports",
        sevenDaysAgo,
        (title, description) => (title + " " + description).toLowerCase().includes("hull")
      ),
      fetchFeed(
        "https://www.hulldailymail.co.uk/all-about/hull-city?service=rss",
        "Hull Live",
        sevenDaysAgo
      ),
      fetchFeed(
        "https://www.yorkshirepost.co.uk/sport/football/hull-city/rss",
        "Yorkshire Post",
        sevenDaysAgo
      ),
      fetchFeed(
        "https://footballleagueworld.co.uk/feed/tag/hull-city/",
        "Football League World",
        sevenDaysAgo
      ),
      fetchFeed(
        "https://the72.co.uk/category/hull-city/feed/",
        "The72",
        sevenDaysAgo
      ),
      fetchOfficialSite(sevenDaysAgo),
    ]);

    let allStories: Story[] = [];
    for (const result of results) {
      if (result.status === "fulfilled") {
        allStories = allStories.concat(result.value);
      }
    }

    allStories.sort((a, b) => {
      const dateA = a.iso_date ? Date.parse(a.iso_date) : 0;
      const dateB = b.iso_date ? Date.parse(b.iso_date) : 0;
      return dateB - dateA;
    });

    return new Response(JSON.stringify({ stories: allStories.slice(0, 12) }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(
      JSON.stringify({ error: err?.message || "Unknown server error" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
};

export const config: Config = {
  path: "/api/get-news",
};
