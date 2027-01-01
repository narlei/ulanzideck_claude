import UlanziApi from './plugin-common-node/index.js';
import { getUsage, findLimit, formatReset, ErrorKind, METRICS } from './usage-fetcher.js';
import {
  renderUsage,
  renderStopped,
  renderNoToken,
  renderReauth,
  renderKeychainBlocked,
  renderLoading,
  renderError,
  renderNotAvailable,
} from './renderer.js';

const PLUGIN_UUID = 'com.narlei.claudeusage.plugin';
const ACTION_5H = 'com.narlei.claudeusage.plugin.fivehour';
const ACTION_7D = 'com.narlei.claudeusage.plugin.weekly';
const ACTION_FABLE = 'com.narlei.claudeusage.plugin.fable';
const ACTION_CODE = 'com.narlei.claudeusage.plugin.code';
const ACTION_CHAT = 'com.narlei.claudeusage.plugin.chat';
const ACTION_COWORK = 'com.narlei.claudeusage.plugin.cowork';
const POLL_INTERVAL_MS = 5 * 60 * 1000;
const STALE_THRESHOLD_SEC = 90;

const $UD = new UlanziApi();
const INSTANCES = new Map();

function log(...args) {
  console.log('[claude-usage]', ...args);
}

function actionFromContext(context) {
  return ($UD.decodeContext(context) || {}).uuid || '';
}

// Settings keys this plugin owns. The deck sometimes re-sends an empty {} on
// add/param events; only settings carrying at least one of these are adopted.
const SETTING_KEYS = ['configDir', 'color', 'metric'];
function hasOurKeys(settings) {
  return !!settings && SETTING_KEYS.some((k) => k in settings);
}

// The button's action picks a default limit; the Property Inspector's "Limit"
// dropdown can override it with any entry of METRICS.
function metricFromContext(context, settings) {
  if (settings?.metric && METRICS[settings.metric]) return settings.metric;
  const action = actionFromContext(context);
  if (action === ACTION_7D) return '7d';
  if (action === ACTION_FABLE) return 'fable';
  if (action === ACTION_CODE) return 'code';
  if (action === ACTION_CHAT) return 'chat';
  if (action === ACTION_COWORK) return 'cowork';
  return '5h';
}

function labelFor(inst) {
  return METRICS[inst.metric]?.label || inst.metric;
}

function colorFor(inst) {
  return inst.settings?.color || '';
}

function pushIcon(context, dataUrl) {
  $UD.setBaseDataIcon(context, dataUrl);
}

function applyResult(inst, result) {
  // Removed or moved while the request was running: its key may show another button now.
  if (INSTANCES.get(inst.context) !== inst) return;
  inst.lastResult = result;
  renderForInstance(inst);
}

// Draw one limit from a data payload: usage bar, "stopped" at 100%, or
// "n/a" when the account has no such limit (e.g. Fable on a plan without it).
function renderLimit(inst, data, { stale } = {}) {
  const label = labelFor(inst);
  const color = colorFor(inst);
  const limit = findLimit(data, inst.metric);
  if (limit?.readAt) stale = Math.floor(Date.now() / 1000) - limit.readAt;
  if (!limit || limit.util === null || limit.util === undefined) {
    // The fallback can't see this limit, so we don't know whether the plan has it.
    if (data?.source === 'headers') return renderError({ label, msg: 'no data', color });
    return renderNotAvailable({ label, color });
  }
  const reset = formatReset(limit.reset);
  if (limit.status === 'rejected' || limit.util >= 1) {
    return renderStopped({ label, reset, color });
  }
  if (limit.breakdown) {
    return renderUsage({
      label,
      util: limit.util,
      colorUtil: limit.total,
      caption: `Total ${Math.round(limit.total * 100)}%`,
      stale,
      color,
    });
  }
  return renderUsage({ label, util: limit.util, reset, stale, color });
}

function renderForInstance(inst) {
  const { context, lastResult } = inst;
  const label = labelFor(inst);
  const color = colorFor(inst);

  if (!lastResult) {
    pushIcon(context, renderLoading({ label, color }));
    return;
  }

  if (lastResult.ok) {
    pushIcon(context, renderLimit(inst, lastResult.data));
    return;
  }

  if (lastResult.kind === ErrorKind.NO_TOKEN) {
    pushIcon(context, renderNoToken({ label, color }));
    return;
  }
  if (lastResult.kind === ErrorKind.KEYCHAIN) {
    pushIcon(context, renderKeychainBlocked({ label, color }));
    return;
  }
  if (lastResult.kind === ErrorKind.AUTH) {
    pushIcon(context, renderReauth({ label, color }));
    return;
  }
  if (lastResult.kind === ErrorKind.RATE_LIMITED && lastResult.data) {
    // A 429 still carries per-window headers: only the rejected limit shows
    // "stopped", the others keep showing their real utilization.
    pushIcon(context, renderLimit(inst, lastResult.data));
    return;
  }

  const lastGood = inst.lastGood;
  if (lastGood) {
    const stale = Math.floor(Date.now() / 1000) - lastGood.data.fetchedAt;
    pushIcon(context, renderLimit(inst, lastGood.data, { stale }));
    return;
  }

  pushIcon(context, renderError({ label, msg: 'no data', color }));
}

async function refresh(inst, { force = false } = {}) {
  if (inst.inflight) return;
  inst.inflight = true;
  try {
    const result = await getUsage({ force, configDir: inst.settings?.configDir });
    if (result.ok) inst.lastGood = result;
    applyResult(inst, result);
  } catch (e) {
    log('refresh threw', e?.message);
    applyResult(inst, { ok: false, kind: ErrorKind.UNKNOWN, message: e?.message || 'unknown' });
  } finally {
    inst.inflight = false;
  }
}

function startPolling(inst) {
  stopPolling(inst);
  const jitter = Math.floor(Math.random() * 10_000);
  inst.startTimer = setTimeout(() => {
    refresh(inst);
    inst.timer = setInterval(() => refresh(inst), POLL_INTERVAL_MS);
  }, jitter);
}

function stopPolling(inst) {
  if (inst.startTimer) { clearTimeout(inst.startTimer); inst.startTimer = null; }
  if (inst.timer) { clearInterval(inst.timer); inst.timer = null; }
}

function removeInstance(inst) {
  stopPolling(inst);
  INSTANCES.delete(inst.context);
}

// The context contains the key position, so a moved button arrives as a new context with
// the same action id, and the deck sends no clear for the old one. Without this, the old
// instance keeps drawing its limit on a key that now belongs to another button.
function takeOverMoved(context) {
  const { uuid, actionid } = $UD.decodeContext(context) || {};
  if (!actionid || actionid === 'undefined') return null;
  for (const inst of INSTANCES.values()) {
    const other = $UD.decodeContext(inst.context) || {};
    if (other.actionid === actionid && other.uuid === uuid) {
      removeInstance(inst);
      log('moved', inst.context, '→', context);
      return inst;
    }
  }
  return null;
}

function ensureInstance(context, settings) {
  let inst = INSTANCES.get(context);
  if (!inst) {
    const moved = takeOverMoved(context);
    if (moved && !hasOurKeys(settings)) settings = moved.settings;
    const metric = metricFromContext(context, settings);
    inst = {
      context,
      metric,
      settings: settings || {},
      lastResult: null,
      lastGood: null,
      inflight: false,
      timer: null,
      startTimer: null,
      active: true,
    };
    // Keep showing the last reading after a move, unless it is from another account.
    if (moved && (moved.settings?.configDir || '') === (inst.settings.configDir || '')) {
      inst.lastResult = moved.lastResult;
      inst.lastGood = moved.lastGood;
    }
    INSTANCES.set(context, inst);
    renderForInstance(inst);
    startPolling(inst);
  } else {
    const prevMetric = inst.metric;
    const prevConfigDir = inst.settings?.configDir || '';
    const prevColor = inst.settings?.color || '';
    // The deck re-issues add/param events (e.g. on click) sometimes with an
    // empty param. Only adopt incoming settings when they actually carry our
    // keys, otherwise keep what we already have — else a stray {} wipes config.
    if (hasOurKeys(settings)) {
      inst.settings = settings;
    }
    inst.metric = metricFromContext(context, inst.settings);
    const nextConfigDir = inst.settings?.configDir || '';
    const nextColor = inst.settings?.color || '';
    if (prevConfigDir !== nextConfigDir) {
      // Switched to a different Claude account — the cached usage belongs to the
      // old one, so drop it and refetch against the new keychain entry.
      inst.lastGood = null;
      inst.lastResult = null;
      renderForInstance(inst);
      refresh(inst, { force: true });
    } else if (prevMetric !== inst.metric || prevColor !== nextColor) {
      renderForInstance(inst);
    }
  }
  return inst;
}

$UD.connect(PLUGIN_UUID);

$UD.onConnected(() => log('connected'));

$UD.onAdd((msg) => {
  log('add', msg.context, msg.param);
  ensureInstance(msg.context, msg.param || {});
});

$UD.onParamFromApp((msg) => {
  const inst = ensureInstance(msg.context, msg.param || {});
  renderForInstance(inst);
});

$UD.onParamFromPlugin((msg) => {
  const inst = ensureInstance(msg.context, msg.param || {});
  renderForInstance(inst);
});

// The Property Inspector's setSettings() call is delivered here, not through
// paramFromApp/paramFromPlugin — without this listener, edits made in the PI
// (config dir, accent color) never reach the running instance on this side.
$UD.onDidReceiveSettings((msg) => {
  log('didReceiveSettings', msg.context, msg.settings || msg.param);
  const settings = msg.settings || msg.param || {};
  ensureInstance(msg.context, settings);
});

$UD.onRun((msg) => {
  const inst = INSTANCES.get(msg.context);
  if (!inst) {
    ensureInstance(msg.context, msg.param || {});
    return;
  }
  log('click → force refresh', msg.context);
  pushIcon(msg.context, renderLoading({ label: labelFor(inst), color: colorFor(inst) }));
  refresh(inst, { force: true });
});

$UD.onSetActive((msg) => {
  const inst = INSTANCES.get(msg.context);
  if (!inst) return;
  inst.active = !!msg.active;
  if (inst.active) {
    renderForInstance(inst);
    if (!inst.timer && !inst.startTimer) startPolling(inst);
  } else {
    stopPolling(inst);
  }
});

$UD.onClear((msg) => {
  if (!msg.param) return;
  for (const item of msg.param) {
    const ctx = item.context;
    const inst = INSTANCES.get(ctx);
    if (inst) {
      removeInstance(inst);
      log('clear', ctx);
    }
  }
});

$UD.onError((err) => log('socket error', err));
$UD.onClose(() => log('socket closed'));
