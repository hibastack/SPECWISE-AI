import api, { route } from '@forge/api';

const MAX_CHARS = 40000;

// Section list, weights and critical flags (same rules as the Python version of the agent).
const SECTIONS = [
  { name: 'Problem Statement', weight: 15, re: /problem/i, critical: true },
  { name: 'Target Personas', weight: 10, re: /persona/i },
  { name: 'User Stories', weight: 15, re: /stor/i },
  { name: 'Functional Scope', weight: 15, re: /functional|feature/i, critical: true },
  { name: 'Out-of-Scope', weight: 10, re: /out[\s-]*of[\s-]*scope|non[\s-]*goal/i },
  { name: 'Success Metrics/KPIs', weight: 15, re: /metric|kpi|success/i, critical: true },
  { name: 'Dependencies', weight: 5, re: /depend/i },
  { name: 'Risks', weight: 10, re: /risk/i },
  { name: 'Rollout Plan', weight: 5, re: /rollout|launch|release/i },
];

export const VERDICT_READY = 'Ready for Engineering Handoff';
export const VERDICT_REFINE = 'Needs Product Refinement';
export const VERDICT_MAJOR = 'Major Gaps / Re-scope Required';

/* ---------- helpers ---------- */

export function htmlToText(html) {
  return String(html || '')
    .replace(/<ac:[^>]*>|<\/ac:[^>]*>|<ri:[^>]*>/gi, ' ')
    .replace(/<h[1-6][^>]*>/gi, '\n# ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|tr|h[1-6]|ul|ol|table)>|<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

function matchSection(label) {
  const outOfScope = SECTIONS.find((s) => s.name === 'Out-of-Scope');
  if (outOfScope.re.test(label)) return outOfScope; // check first, "scope" appears in two names
  return SECTIONS.find((s) => s.re.test(label));
}

export function parseScores(text) {
  const found = {};
  for (const part of String(text || '').split(/[\n,;|]+/)) {
    const m = part.match(/^\s*(.+?)\s*[:=]\s*(-?\d+(?:\.\d+)?)/);
    if (!m) continue;
    const sec = matchSection(m[1]);
    if (sec && !(sec.name in found)) {
      found[sec.name] = Math.max(0, Math.min(10, parseFloat(m[2])));
    }
  }
  return found;
}

export function scoreAndVerdict(scores, highFindings) {
  let overall = 0;
  const missing = [];
  const weakCritical = [];
  for (const s of SECTIONS) {
    const sc = s.name in scores ? scores[s.name] : 0;
    if (!(s.name in scores)) missing.push(s.name);
    overall += (s.weight * sc) / 10;
    if (s.critical && sc <= 3) weakCritical.push(s.name);
  }
  overall = Math.round(overall);
  let verdict = VERDICT_REFINE;
  if (overall < 50 || weakCritical.length >= 2) verdict = VERDICT_MAJOR;
  else if (overall >= 80 && highFindings === 0 && weakCritical.length === 0) verdict = VERDICT_READY;
  return { overall, verdict, missing, weakCritical };
}

/* ---------- action 1: read the PRD from Confluence ---------- */

export async function getPrdPage(payload) {
  try {
    let id = String(payload?.pageId ?? '').trim();
    if (!/^\d+$/.test(id)) id = '';
    const title = String(payload?.pageTitle ?? '').trim();
    if (!id && !title) id = String(payload?.context?.confluence?.contentId ?? '');

    if (!id && title) {
      const search = await api
        .asUser()
        .requestConfluence(route`/wiki/api/v2/pages?limit=5&title=${title}`, {
          headers: { Accept: 'application/json' },
        });
      if (!search.ok) return `Error: could not search for the page (HTTP ${search.status}).`;
      const results = (await search.json()).results || [];
      if (results.length === 0) return `No Confluence page titled "${title}" was found. Ask the user for the page link.`;
      id = String(results[0].id);
    }
    if (!id) return 'No page selected. Ask the user to open the PRD page or give its exact title.';

    const res = await api
      .asUser()
      .requestConfluence(route`/wiki/api/v2/pages/${id}?body-format=storage`, {
        headers: { Accept: 'application/json' },
      });
    if (!res.ok) return `Error: could not read the page (HTTP ${res.status}). The user may not have access.`;
    const data = await res.json();
    let text = htmlToText(data?.body?.storage?.value);
    if (text.length < 30) return `The page "${data.title}" is empty or has no readable text.`;
    let note = '';
    if (text.length > MAX_CHARS) {
      text = text.slice(0, MAX_CHARS);
      note = `\n\n[Note: the page was long, only the first ${MAX_CHARS} characters were read.]`;
    }
    return `PAGE TITLE: ${data.title}\nPAGE ID: ${data.id}\n\nPAGE CONTENT:\n${text}${note}`;
  } catch (e) {
    return `Error while reading the page: ${e.message}`;
  }
}

/* ---------- action 2: deterministic score + verdict ---------- */

export function computePrdVerdict(payload) {
  const scores = parseScores(payload?.scores);
  const high = parseInt(String(payload?.highFindings ?? '0').replace(/\D/g, ''), 10) || 0;
  const r = scoreAndVerdict(scores, high);
  let out = `Overall score: ${r.overall}/100\nVerdict: ${r.verdict}`;
  if (r.weakCritical.length) out += `\nCritical sections scoring 3 or lower: ${r.weakCritical.join(', ')}`;
  if (r.missing.length) out += `\nSections with no score given (counted as 0): ${r.missing.join(', ')}`;
  return out;
}

/* ---------- action 3: create Jira issues for findings ---------- */

function toAdf(text) {
  const paras = String(text || '-').split(/\n{2,}/).filter(Boolean);
  return {
    type: 'doc',
    version: 1,
    content: paras.map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p.slice(0, 5000) }] })),
  };
}

async function postIssue(fields) {
  return api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
}

export async function createPrdJiraIssue(payload) {
  try {
    const projectKey = String(payload?.projectKey ?? '').trim().toUpperCase();
    if (!projectKey) return 'Error: project key is required.';
    const priority = String(payload?.priority ?? 'Medium').trim();
    const fields = {
      project: { key: projectKey },
      summary: `[PRD ${priority}] ${String(payload?.summary ?? 'PRD finding')}`.slice(0, 250),
      issuetype: { name: 'Task' },
      description: toAdf(payload?.description),
      labels: ['prd-review'],
    };
    let res = await postIssue(fields);
    if (res.status === 400) {            // some projects do not allow labels on create
      delete fields.labels;
      res = await postIssue(fields);
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      return `Error: Jira refused the issue (HTTP ${res.status}). ${detail}`;
    }
    const data = await res.json();
    return `Created Jira issue ${data.key}.`;
  } catch (e) {
    return `Error while creating the issue: ${e.message}`;
  }
}
