import { spawn } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const IS_WINDOWS = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const KEYCHAIN_SERVICE_BASE = 'Claude Code-credentials';
const CREDENTIALS_FILE = '.credentials.json';
const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.claude');
// Primary source: the same endpoint Claude Code's /usage screen reads. It returns
// every limit on the account (5-hour, weekly all-models, and per-model weekly
// limits such as Fable/Sonnet/Opus) without spending a single token.
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
// Fallback source: a 1-token message whose response carries the unified
// rate-limit headers. Only used when the usage endpoint is unavailable.
const API_URL = 'https://api.anthropic.com/v1/messages';
const FETCH_TIMEOUT_MS = 15_000;
// Several buttons usually point at the same account. Share one request per
// config dir and reuse its result for this long, so N buttons ≠ N requests.
const SHARED_CACHE_MS = 60_000;
const USAGE_HEADERS = {
  'anthropic-beta': 'oauth-2025-04-20',
  'User-Agent': 'claude-code/2.1.5',
};
const API_HEADERS = {
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'oauth-2025-04-20',
  'Content-Type': 'application/json',
  'User-Agent': 'claude-code/2.1.5',
};
const API_BODY = JSON.stringify({
  model: 'claude-haiku-4-5-20251001',
  max_tokens: 1,
  messages: [{ role: 'user', content: 'hi' }],
});

export const ErrorKind = Object.freeze({
  NO_TOKEN: 'NO_TOKEN',
  KEYCHAIN: 'KEYCHAIN',
  AUTH: 'AUTH',
  NETWORK: 'NETWORK',
  RATE_LIMITED: 'RATE_LIMITED',
  UNKNOWN: 'UNKNOWN',
});

// Resolve a user-provided config-dir setting to an absolute path.
// Empty/undefined → the default ~/.claude. Supports a leading "~" everywhere and
// %VAR% expansion on Windows, since that's how paths are usually written there.
function resolveConfigDir(dir) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) return DEFAULT_CONFIG_DIR;
  let d = dir.trim();
  if (IS_WINDOWS) {
    d = d.replace(/%([^%]+)%/g, (m, name) => process.env[name] ?? process.env[name.toUpperCase()] ?? m);
  }
  if (d === '~') d = os.homedir();
  else if (d.startsWith('~/') || (IS_WINDOWS && d.startsWith('~\\'))) d = path.join(os.homedir(), d.slice(2));
  return path.resolve(d);
}

// macOS Claude Code stores its OAuth token in the Keychain under
// "Claude Code-credentials" for the default config dir, and appends a
// "-<first 8 hex of sha256(absoluteConfigDirPath)>" suffix for any custom
// CLAUDE_CONFIG_DIR. Mirror that so each instance reads its own token.
export function keychainServiceForConfigDir(dir) {
  const abs = resolveConfigDir(dir);
  if (abs === DEFAULT_CONFIG_DIR) return KEYCHAIN_SERVICE_BASE;
  const suffix = createHash('sha256').update(abs).digest('hex').slice(0, 8);
  return `${KEYCHAIN_SERVICE_BASE}-${suffix}`;
}

function runSecurity(service) {
  return new Promise((resolve) => {
    const args = [
      'find-generic-password',
      '-s', service,
      '-a', os.userInfo().username,
      '-w',
    ];
    const p = spawn('security', args);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('close', (code) => resolve({ code, out, err }));
    p.on('error', (e) => resolve({ code: -1, out: '', err: e.message }));
  });
}

function extractAccessToken(raw) {
  try {
    const j = JSON.parse(raw.trim());
    const t = j?.claudeAiOauth?.accessToken;
    return typeof t === 'string' && t.length > 0 ? t : null;
  } catch {
    return null;
  }
}

// Windows and Linux Claude Code keep the OAuth token in a plain file inside the
// config dir — same JSON shape as the macOS Keychain entry. Because the file
// lives *inside* CLAUDE_CONFIG_DIR, multi-account support falls out for free.
export function credentialsPathForConfigDir(dir) {
  return path.join(resolveConfigDir(dir), CREDENTIALS_FILE);
}

function readTokenFromFile(configDir) {
  try {
    return extractAccessToken(fs.readFileSync(credentialsPathForConfigDir(configDir), 'utf8'));
  } catch {
    return null;
  }
}

// `security` exits 44 when the item doesn't exist. Any other failure (128 =
// user clicked Deny, 51 / "interaction is not allowed" = locked keychain or no
// GUI to prompt) means the entry is there but we weren't allowed to read it.
function keychainWasBlocked(r) {
  if (r.code === 0 || r.code === 44 || r.code === -1) return false;
  return r.code === 128 || r.code === 51 || /interaction is not allowed|user canceled/i.test(r.err);
}

async function readToken(configDir) {
  if (IS_MAC) {
    const r = await runSecurity(keychainServiceForConfigDir(configDir));
    const fromKeychain = r.code === 0 ? extractAccessToken(r.out) : null;
    // Fall back to the on-disk file: some macOS setups (headless/CI, or a CLI
    // configured for file storage) never populate the Keychain entry.
    const token = fromKeychain || readTokenFromFile(configDir);
    return { token, keychainBlocked: !token && keychainWasBlocked(r) };
  }
  return { token: readTokenFromFile(configDir), keychainBlocked: false };
}

function noTokenMessage(configDir) {
  if (IS_MAC) return 'No Claude Code credentials in keychain';
  return `No Claude Code credentials at ${credentialsPathForConfigDir(configDir)}`;
}

function pct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

function epoch(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Trigger a CLI-side token refresh by invoking `claude -p`, which renews an expired
// OAuth token before it sends its message. The message itself is NOT free:
// --max-budget-usd only stops a run once the spend has reached the cap, so the first
// request always goes out. (`claude auth status` is free but doesn't renew.)
// Keep that one request as small as possible: cheapest model, no tools, no
// customizations (hooks, MCP servers, CLAUDE.md) and a one-word system prompt.
const REFRESH_BASE_ARGS = ['-p', 'hi', '--model', 'haiku', '--max-budget-usd', '0.01'];
const REFRESH_SLIM_ARGS = [...REFRESH_BASE_ARGS, '--safe-mode', '--tools', '', '--system-prompt', 'Reply-OK'];
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
// Track the last refresh attempt per resolved config dir, so a refresh for one
// instance doesn't reset another instance's cooldown.
const _lastRefreshAttempt = new Map();

// The Ulanzi deck launches this plugin from the GUI, so it inherits a minimal
// PATH that usually lacks the shell-profile additions where `claude` lives.
// Probe the known absolute install locations explicitly before falling back to
// a bare `claude` (which only resolves if it happens to be on the process PATH).
function claudeCandidates() {
  const home = os.homedir();

  if (!IS_WINDOWS) {
    return [
      path.join(home, '.local/bin/claude'), // native installer (current default)
      path.join(home, '.claude/local/claude'), // legacy local install / migrate-installer
      '/opt/homebrew/bin/claude', // Homebrew (Apple Silicon)
      '/usr/local/bin/claude', // Homebrew (Intel) / npm global prefix
      'claude', // last resort: rely on inherited PATH
    ];
  }

  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const list = [];

  const push = (p) => { if (fs.existsSync(p)) list.push(p); };

  push(path.join(home, '.local', 'bin', 'claude.exe')); // native installer
  push(path.join(appData, 'npm', 'claude.cmd')); // npm -g shim
  push(path.join(localAppData, 'Programs', 'claude', 'claude.exe'));

  // Bundled CLI ships under a per-version directory, so pick the newest one
  // instead of hard-coding a version that goes stale on every update.
  const bundledRoot = path.join(appData, 'Claude', 'claude-code');
  try {
    const versions = fs.readdirSync(bundledRoot)
      .map((name) => ({ name, parts: name.split('.').map((n) => parseInt(n, 10) || 0) }))
      .sort((a, b) => (b.parts[0] - a.parts[0]) || (b.parts[1] - a.parts[1]) || (b.parts[2] - a.parts[2]));
    for (const v of versions) push(path.join(bundledRoot, v.name, 'claude.exe'));
  } catch {
    /* directory may not exist */
  }

  push(path.join(localAppData, 'Claude', 'claude.exe'));
  list.push('claude'); // last resort: rely on inherited PATH
  return list;
}

// Resolves to 'done', 'missing' (couldn't start) or 'bad-option' (CLI too old for
// one of the flags; it exits before renewing anything).
function spawnClaude(bin, configDir, args) {
  return new Promise((resolve) => {
    // Claude Code keys its credentials entry off whether CLAUDE_CONFIG_DIR is *set*,
    // not off its value: setting it (even to the default ~/.claude) makes the macOS
    // CLI look for a hash-suffixed "Claude Code-credentials-<hash>" entry and report
    // "Not logged in", so the OAuth refresh never runs. Only export it for a
    // genuinely custom dir; for the default, leave it unset like a normal shell.
    const resolved = resolveConfigDir(configDir);
    const env = { ...process.env };
    if (resolved === DEFAULT_CONFIG_DIR) delete env.CLAUDE_CONFIG_DIR;
    else env.CLAUDE_CONFIG_DIR = resolved;

    // On Windows only .exe entries can be spawned directly; the npm shim
    // (claude.cmd) and the bare PATH lookup need cmd.exe to resolve them.
    // With shell:true the args must be pre-joined into the command line — they
    // are hard-coded constants, so there is no injection surface, but the
    // install path can contain spaces, hence the explicit quoting.
    const useShell = IS_WINDOWS && !/\.exe$/i.test(bin);
    const command = useShell
      ? `${bin.includes(' ') ? `"${bin}"` : bin} ${args.map((a) => a || '""').join(' ')}`
      : bin;

    const p = spawn(command, useShell ? [] : args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 20_000,
      windowsHide: true,
      shell: useShell,
      env,
    });
    let stderr = '';
    p.stderr?.on('data', (d) => { if (stderr.length < 4096) stderr += d; });
    p.on('close', (code) => resolve(code && /unknown option/i.test(stderr) ? 'bad-option' : 'done'));
    p.on('error', () => resolve('missing'));
  });
}

async function attemptCliRefresh(configDir, force = false) {
  const key = resolveConfigDir(configDir);
  const now = Date.now();
  if (!force && now - (_lastRefreshAttempt.get(key) || 0) < REFRESH_COOLDOWN_MS) {
    return false;
  }
  _lastRefreshAttempt.set(key, now);
  for (const bin of claudeCandidates()) {
    let outcome = await spawnClaude(bin, configDir, REFRESH_SLIM_ARGS);
    if (outcome === 'bad-option') outcome = await spawnClaude(bin, configDir, REFRESH_BASE_ARGS);
    if (outcome !== 'missing') return true;
  }
  return false;
}


// ---------------------------------------------------------------------------
// Limits model
//
// Every source is normalized into `data.limits`, a map of limit id → entry:
//   { util: 0..1, reset: epoch seconds | null, status: 'allowed' | 'rejected' | … }
// Ids follow the usage endpoint's own names (five_hour, seven_day,
// seven_day_sonnet, seven_day_opus, and whatever key it uses for Fable), so new
// limits Anthropic adds show up without a code change.
// ---------------------------------------------------------------------------

// Metrics a button can show. `keys` are exact ids; `match` finds per-model
// limits by name, preferring the weekly (seven_day*) window when a model has
// more than one.
export const METRICS = Object.freeze({
  '5h':     { label: '5h',     keys: ['five_hour'] },
  '7d':     { label: 'Weekly', keys: ['seven_day'] },
  'fable':  { label: 'Fable',  match: /fable/i },
  'sonnet': { label: 'Sonnet', match: /sonnet/i },
  'opus':   { label: 'Opus',   match: /opus/i },
  // Share of the weekly (all models) limit used by each product, from the
  // usage endpoint's seven_day_breakdown. Weekly only: there's no 5-hour split.
  'code':   { label: 'Code',   keys: ['seven_day_by_claude_code'] },
  'chat':   { label: 'Chat',   keys: ['seven_day_by_chat'] },
  'cowork': { label: 'Cowork', keys: ['seven_day_by_cowork'] },
});

export function findLimit(data, metric) {
  const limits = data?.limits;
  if (!limits) return null;
  const def = METRICS[metric];
  if (!def) return limits[metric] || null; // raw id, e.g. "seven_day_cowork"
  if (def.keys) {
    for (const k of def.keys) if (limits[k]) return { id: k, ...limits[k] };
    return null;
  }
  const ids = Object.keys(limits).filter((k) => def.match.test(k));
  const id = ids.find((k) => k.startsWith('seven_day')) || ids[0];
  return id ? { id, ...limits[id] } : null;
}

function isoToEpoch(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.floor(v) : null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

// Map one entry of the `limits` array onto a limit id.
//   { kind: 'session' }                                   → five_hour
//   { kind: 'weekly_all' }                                → seven_day
//   { kind: 'weekly_scoped', scope: { model: { display_name: 'Fable' } } }
//                                                         → seven_day_fable
// Unknown kinds keep their own name so they're still selectable.
function limitEntryId(e) {
  const kind = String(e?.kind || '');
  if (kind === 'session') return 'five_hour';
  if (kind === 'weekly_all') return 'seven_day';
  const scope = e?.scope || {};
  const scopeName = scope.model?.display_name || scope.model?.id
    || scope.surface?.display_name || scope.surface?.id || scope.surface;
  const base = kind === 'weekly_scoped' ? 'seven_day'
    : kind === 'session_scoped' ? 'five_hour'
      : slug(kind || e?.group || 'limit');
  return scopeName && typeof scopeName === 'string' ? `${base}_${slug(scopeName)}` : base;
}

// /api/oauth/usage carries the limits twice:
//  - `limits`: a list of { kind, percent, resets_at, severity, scope } — this is
//    what Claude Code's /usage screen renders, and the only place per-model
//    limits such as "Weekly · Fable" appear (as kind "weekly_scoped").
//  - legacy top-level keys (five_hour, seven_day, seven_day_sonnet, …) with
//    { utilization, resets_at }; null for limits the plan doesn't have.
// Utilization is a percentage (e.g. 75.0) in both shapes. The list wins when
// both describe the same limit.
export function parseUsageJson(json) {
  const limits = {};
  if (!json || typeof json !== 'object') return limits;

  for (const [id, v] of Object.entries(json)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    if (v.utilization === null || v.utilization === undefined) continue;
    const raw = Number(v.utilization);
    if (!Number.isFinite(raw)) continue;
    const util = Math.max(0, Math.min(1, raw / 100));
    limits[id] = {
      util,
      reset: isoToEpoch(v.resets_at),
      status: v.locked_reason || util >= 1 ? 'rejected' : 'allowed',
    };
  }

  if (Array.isArray(json.limits)) {
    for (const e of json.limits) {
      if (!e || typeof e !== 'object') continue;
      if (e.percent === null || e.percent === undefined) continue;
      const raw = Number(e.percent);
      if (!Number.isFinite(raw)) continue;
      const util = Math.max(0, Math.min(1, raw / 100));
      const id = limitEntryId(e);
      limits[id] = {
        util,
        reset: isoToEpoch(e.resets_at) ?? limits[id]?.reset ?? null,
        status: util >= 1 ? 'rejected' : 'allowed',
        severity: e.severity || null,
        name: e.scope?.model?.display_name || null,
      };
    }
  }

  // The *_precise fields (Dec 2026) are ignored on purpose: Claude Code's
  // /usage and claude.ai show the rounded-up integers, and the buttons should
  // match what the user sees there.

  // seven_day_breakdown.rows: { key: 'claude_code' | 'chat' | 'cowork' | …,
  // percent (share of this week's usage), percent_of_limit (share of the
  // weekly limit) }. percent_of_limit only appeared in Dec 2026; older
  // responses get it estimated from percent × weekly utilization.
  const weekly = limits.seven_day;
  const rows = json.seven_day_breakdown?.rows;
  if (weekly && Array.isArray(rows)) {
    for (const r of rows) {
      if (!r || !r.key) continue;
      const share = Number(r.percent);
      const ofLimit = r.percent_of_limit !== null && r.percent_of_limit !== undefined
        ? Number(r.percent_of_limit) / 100
        : Number.isFinite(share) ? (share / 100) * weekly.util : NaN;
      if (!Number.isFinite(ofLimit)) continue;
      limits[`seven_day_by_${slug(r.key)}`] = {
        util: Math.max(0, Math.min(1, ofLimit)),
        reset: weekly.reset,
        status: weekly.status,
        share: Number.isFinite(share) ? share / 100 : null,
        total: weekly.util,
        name: r.display_name || null,
        breakdown: true,
      };
    }
  }
  // Right after a weekly reset the split has no rows yet, and a product you
  // haven't used this week has no row at all. Both mean 0%, not "n/a".
  if (weekly && (weekly.util === 0 || (Array.isArray(rows) && rows.length))) {
    for (const key of ['claude_code', 'chat', 'cowork']) {
      limits[`seven_day_by_${key}`] ??= {
        util: 0,
        reset: weekly.reset,
        status: weekly.status,
        share: 0,
        total: weekly.util,
        name: null,
        breakdown: true,
      };
    }
  }
  return limits;
}

// The header fallback only knows the 5-hour and weekly limits. Fill in the others
// from the last full reading, as long as their window hasn't reset since.
export function carryOverLimits(data, previous, now = Math.floor(Date.now() / 1000)) {
  if (!data?.limits || !previous?.limits) return data;
  for (const [id, entry] of Object.entries(previous.limits)) {
    if (data.limits[id] || !entry.reset || entry.reset <= now) continue;
    data.limits[id] = { ...entry, readAt: previous.fetchedAt };
  }
  return data;
}

// Last full reading from the usage endpoint, per resolved config dir.
const _lastFull = new Map();

// The unified headers are named per window: "5h", "7d", and possibly
// model-specific variants. Map them onto the usage endpoint's ids.
function headerWindowToId(w) {
  if (w === '5h') return 'five_hour';
  if (w === '7d') return 'seven_day';
  const m = /^7d[_-](.+)$/.exec(w);
  if (m) return `seven_day_${m[1]}`;
  const f = /^5h[_-](.+)$/.exec(w);
  if (f) return `five_hour_${f[1]}`;
  return `unified_${w}`;
}

export function parseRateLimitHeaders(headers) {
  const limits = {};
  const re = /^anthropic-ratelimit-unified-(.+)-utilization$/i;
  for (const [name, value] of headers) {
    const m = re.exec(name);
    if (!m) continue;
    const w = m[1].toLowerCase();
    const util = pct(value);
    if (util === null) continue;
    limits[headerWindowToId(w)] = {
      util,
      reset: epoch(headers.get(`anthropic-ratelimit-unified-${w}-reset`)),
      status: headers.get(`anthropic-ratelimit-unified-${w}-status`) || 'unknown',
    };
  }
  return limits;
}

// Older callers (and the 429 path) read these flat fields; keep them populated.
function withLegacyFields(limits, extra) {
  const f = limits.five_hour || {};
  const s = limits.seven_day || {};
  return {
    limits,
    util5h: f.util ?? null,
    reset5h: f.reset ?? null,
    status5h: f.status || 'unknown',
    util7d: s.util ?? null,
    reset7d: s.reset ?? null,
    status7d: s.status || 'unknown',
    fetchedAt: Math.floor(Date.now() / 1000),
    ...extra,
  };
}

async function timedFetch(url, init, signal) {
  // Bound the request so a stalled connection can't leave the caller's inflight
  // lock stuck forever (app.js only clears it once this promise settles).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  try {
    return { resp: await fetch(url, { ...init, signal: controller.signal }) };
  } catch (e) {
    const message = controller.signal.aborted ? `timeout after ${FETCH_TIMEOUT_MS}ms` : (e?.message || 'fetch failed');
    return { error: { ok: false, kind: ErrorKind.NETWORK, message } };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFromUsageEndpoint(token, signal) {
  const { resp, error } = await timedFetch(USAGE_URL, {
    method: 'GET',
    headers: { ...USAGE_HEADERS, Authorization: `Bearer ${token}` },
  }, signal);
  if (error) return error;
  if (resp.status === 401 || resp.status === 403) {
    return { ok: false, kind: ErrorKind.AUTH, message: `HTTP ${resp.status}` };
  }
  if (!resp.ok) return { ok: false, kind: ErrorKind.UNKNOWN, message: `usage HTTP ${resp.status}` };
  let json;
  try {
    json = await resp.json();
  } catch {
    return { ok: false, kind: ErrorKind.UNKNOWN, message: 'usage: bad JSON' };
  }
  const limits = parseUsageJson(json);
  // Plans without subscription limits (e.g. Enterprise spend limits) return all
  // nulls here; let the header fallback have a go before giving up.
  if (!limits.five_hour && !limits.seven_day) {
    return { ok: false, kind: ErrorKind.UNKNOWN, message: 'usage: no limits in response' };
  }
  return { ok: true, data: withLegacyFields(limits, { source: 'usage' }) };
}

async function fetchFromMessageHeaders(token, signal) {
  const { resp, error } = await timedFetch(API_URL, {
    method: 'POST',
    headers: { ...API_HEADERS, Authorization: `Bearer ${token}` },
    body: API_BODY,
  }, signal);
  if (error) return error;
  if (resp.status === 401 || resp.status === 403) {
    return { ok: false, kind: ErrorKind.AUTH, message: `HTTP ${resp.status}` };
  }
  const data = withLegacyFields(parseRateLimitHeaders(resp.headers), {
    source: 'headers',
    unifiedStatus: resp.headers.get('anthropic-ratelimit-unified-status') || 'unknown',
  });
  if (resp.status === 429) {
    return { ok: false, kind: ErrorKind.RATE_LIMITED, message: 'HTTP 429', data };
  }
  if (!resp.ok) {
    return { ok: false, kind: ErrorKind.UNKNOWN, message: `HTTP ${resp.status}`, data };
  }
  if (data.util5h === null && data.util7d === null) {
    return { ok: false, kind: ErrorKind.UNKNOWN, message: 'rate-limit headers missing' };
  }
  return { ok: true, data };
}

export async function fetchUsage({ signal, _retried, force, configDir } = {}) {
  const { token, keychainBlocked } = await readToken(configDir);
  if (!token) {
    if (keychainBlocked) {
      return { ok: false, kind: ErrorKind.KEYCHAIN, message: 'Keychain access denied' };
    }
    return { ok: false, kind: ErrorKind.NO_TOKEN, message: noTokenMessage(configDir) };
  }

  let result = await fetchFromUsageEndpoint(token, signal);
  // Anything other than success/auth/network (404, 429, 5xx, empty payload):
  // fall back to the header method, which still yields 5h + weekly.
  const key = resolveConfigDir(configDir);
  if (result.ok) {
    _lastFull.set(key, result.data);
  } else if (result.kind === ErrorKind.UNKNOWN) {
    console.log('[claude-usage]', 'usage endpoint unavailable, using fallback:', result.message);
    result = await fetchFromMessageHeaders(token, signal);
    carryOverLimits(result.data, _lastFull.get(key));
  }

  if (!result.ok && result.kind === ErrorKind.AUTH && !_retried) {
    const refreshed = await attemptCliRefresh(configDir, force);
    if (refreshed) return fetchUsage({ signal, _retried: true, configDir });
  }
  return result;
}

// TokenDrawer (Windows) shows the same limits. When it is on this computer, give it
// the percentages, so it needs no login and no request of its own.
export function shareLimits(data, dir = path.join(process.env.LOCALAPPDATA || '', 'TokenDrawer')) {
  if (!IS_WINDOWS && arguments.length < 2) return;
  if (!data?.limits?.five_hour && !data?.limits?.seven_day) return;
  const limits = {};
  for (const [id, l] of Object.entries(data.limits)) {
    limits[id] = { percent: l.util * 100, reset: l.reset ?? null, name: l.name || null };
  }
  const file = path.join(dir, 'limits.json');
  const temp = `${file}.${process.pid}.tmp`;
  try {
    if (!fs.existsSync(dir)) return;
    fs.writeFileSync(temp, JSON.stringify({ version: 1, checked: data.fetchedAt, limits }));
    fs.renameSync(temp, file);
  } catch (e) {
    console.log('[claude-usage]', 'limits not shared:', e?.message);
    try { fs.unlinkSync(temp); } catch { /* never written */ }
  }
}

// One in-flight request and one cached result per account (resolved config
// dir), shared by every button that targets it.
const _shared = new Map();

export function getUsage({ configDir, force = false } = {}) {
  const key = resolveConfigDir(configDir);
  let entry = _shared.get(key);
  if (!entry) {
    entry = { promise: null, result: null, at: 0 };
    _shared.set(key, entry);
  }
  if (entry.promise) return entry.promise;
  if (!force && entry.result && Date.now() - entry.at < SHARED_CACHE_MS) {
    return Promise.resolve(entry.result);
  }
  entry.promise = fetchUsage({ configDir, force })
    .then((result) => {
      entry.result = result;
      entry.at = Date.now();
      if (key === DEFAULT_CONFIG_DIR) shareLimits(result.data);
      return result;
    })
    .finally(() => { entry.promise = null; });
  return entry.promise;
}

export function formatReset(epochSec) {
  if (!epochSec) return '';
  const diff = epochSec - Math.floor(Date.now() / 1000);
  if (diff <= 0) return 'now';
  const totalMin = Math.round(diff / 60);
  if (totalMin < 60) return `${totalMin}m`;
  // Under 10 hours, show minutes too: "1h40m" instead of rounding up to "2h",
  // which matters most for the 5-hour window.
  if (totalMin < 600) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m ? `${h}h${String(m).padStart(2, '0')}m` : `${h}h`;
  }
  const h = Math.round(diff / 3600);
  if (h < 48) return `${h}h`;
  const d = Math.round(diff / 86400);
  return `${d}d`;
}
