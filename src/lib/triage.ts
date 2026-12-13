import type { CollectionItem, TriageBucket } from "./types";

export const TRIAGE_BUCKETS: readonly TriageBucket[] = [
  "actionable",
  "deep_read",
  "quick_watch",
  "low_context",
];

export const TRIAGE_BUCKET_LABELS: Record<TriageBucket, string> = {
  actionable: "Actionable",
  deep_read: "Deep reads",
  quick_watch: "Quick watch",
  low_context: "Quick prune",
};

const LOW_CONTEXT_TITLE = /requiring (?:a )?visual review|requiring more context|without caption|incomplete reply reference|unavailable quoted post|unspecified subject|awaiting inspection|funny video recommended/i;
const CASUAL_CONTENT = /humor|joke|meme|shitpost|dating|outfits?|wardrobe|haircut|casteism|yearning|wasted years|t-shirt collar|stretched|\bufc\b|adesanya|pereira|pantoja|\bddp\b|strickland|\bnba\b|kings playoff|club 520|pok[eé]mon|akali|caitlyn|thresh|league of legends|invictus gaming|\buzi\b/i;
const ACTIONABLE = /\bprompts?\b|\bprompting\b|\bagents\.md\b|\bhandoff\.md\b|\bclaude\.md\b|\bskills?\b|skills\.sh|skills\.wheresryan|\bgithub\b|vercel-labs\/|\bmcp\b|\bcli\b|\bagy\b|antigravity|google cloud credits|api credits|api key|compute units|colab|\bpokayoke\b|\bevals?\b|ablation|harness|\bwi-fi\b|diagnose my|benchmark|copybook\.page|cloakbrowser|jobs-api|security-audit-skill|\bworkflow\b|\bsetup\b|\bobsidian\b|\bkanban\b|\btmux\b|\bsandbox\b|code mode|managed agents|always-on agents|\bdocker\b|\bkubernetes\b|\bsqlite\b|\bpostgres|\btypescript\b|\bnext\.js\b|css view transitions|how to (?:use|build|test|debug|fix|scale)|step-by-step|crash course|cheat sheet|guide to|script launches|bug bounty|student (?:pack|discounts)/i;
const DEEP_READ_URL = /claude\.(?:com|dev)\/blog|newsletter\.|substack\.com|langchain\.com\/blog|developers\.openai\.com|blog\.cloudflare\.com|lethain\.com|sunilpai\.dev|felixrieseberg\.com|anthropic\.com/i;

function parseSnapshot(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function classifyTriageBucket(input: {
  source: CollectionItem["source"];
  title: string;
  savedText: string;
  gist: string | null;
  originalUrl: string;
  enrichmentSnapshot?: string | null;
}): TriageBucket {
  const snapshot = parseSnapshot(input.enrichmentSnapshot);
  const stored = snapshot?.triage_bucket;
  if (stored === "actionable" || stored === "deep_read" || stored === "quick_watch" || stored === "low_context") {
    return stored;
  }

  const primaryType = typeof snapshot?.primary_type === "string" ? snapshot.primary_type : "";
  const title = input.title.trim();
  const savedText = input.savedText.trim();
  const gist = (input.gist ?? "").trim();
  const combined = `${title}\n${savedText}\n${gist}\n${input.originalUrl}`;

  if (
    primaryType === "unknown" ||
    LOW_CONTEXT_TITLE.test(title) ||
    (!savedText && primaryType !== "x_article" && input.source === "x" && !ACTIONABLE.test(combined))
  ) {
    return "low_context";
  }

  if (primaryType === "x_article") {
    return /colab|master prompt|quota|setup|eval/i.test(combined) ? "actionable" : "deep_read";
  }
  if (input.source === "website") {
    return /copybook|prompt|tool|skill/i.test(combined) ? "actionable" : "deep_read";
  }
  if (CASUAL_CONTENT.test(`${title}\n${gist}`)) return "quick_watch";
  if (ACTIONABLE.test(combined)) return "actionable";
  if (input.source === "youtube" || DEEP_READ_URL.test(combined) || savedText.length >= 420) return "deep_read";

  const bareText = savedText.replace(/https?:\/\/\S+/g, "").trim();
  if (bareText.length > 0 && bareText.length < 35 && !/github|http/i.test(savedText)) return "low_context";

  return "quick_watch";
}

// shortcut: rotates by offset over queue order; add date-seeded shuffle if multi-day persistence is needed.
export function pickDailySprint(items: readonly CollectionItem[], offset = 0, limit = 5): CollectionItem[] {
  const pool = items.filter((item) => item.status === "to_explore");
  if (pool.length <= limit) return [...pool];

  const byBucket: Record<TriageBucket, CollectionItem[]> = {
    actionable: [],
    deep_read: [],
    quick_watch: [],
    low_context: [],
  };
  for (const item of pool) byBucket[item.triageBucket].push(item);

  const chosen: CollectionItem[] = [];
  const seen = new Set<string>();
  const take = (list: CollectionItem[], count: number) => {
    if (list.length === 0) return;
    const start = (offset * count) % list.length;
    for (let i = 0; i < list.length && count > 0 && chosen.length < limit; i += 1) {
      const candidate = list[(start + i) % list.length];
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      chosen.push(candidate);
      count -= 1;
    }
  };

  take(byBucket.actionable, 1);
  take(byBucket.deep_read, 1);
  take(byBucket.quick_watch, 2);
  take(byBucket.low_context, 1);
  if (chosen.length < limit) take(pool, limit - chosen.length);
  return chosen;
}
