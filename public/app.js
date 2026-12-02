/* ANTI EIP-7702 - Dashboard Application */
/* Vanilla JS + CSS, no frameworks, works offline except API calls */

const API_BASE = '/api';
const POLL_INTERVAL = 5000;

const feed = document.getElementById('feed');
const emptyState = document.getElementById('emptyState');
const auditForm = document.getElementById('auditForm');
const addressInput = document.getElementById('addressInput');
const auditBtn = document.getElementById('auditBtn');
const spinner = document.getElementById('spinner');
const btnText = document.querySelector('.btn-text');
const formHint = document.getElementById('formHint');
const errorMessage = document.getElementById('errorMessage');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const auditCount = document.getElementById('auditCount');
const template = document.getElementById('auditCardTemplate');

// EIP-7702 elements
const alertsFeed = document.getElementById('alertsFeed');
const alertsEmptyState = document.getElementById('alertsEmptyState');
const alertSummary = document.getElementById('alertSummary');
const criticalBanner = document.getElementById('criticalBanner');
const bannerKind = document.getElementById('bannerKind');
const bannerDelegate = document.getElementById('bannerDelegate');
const bannerTime = document.getElementById('bannerTime');
const countCritical = document.getElementById('countCritical');
const countHigh = document.getElementById('countHigh');
const countMedium = document.getElementById('countMedium');
const countLow = document.getElementById('countLow');
const delegationForm = document.getElementById('delegationForm');
const delegationInput = document.getElementById('delegationInput');
const delegationBtn = document.getElementById('delegationBtn');
const delegationSpinner = document.getElementById('delegationSpinner');
const delegationFormHint = document.getElementById('delegationFormHint');
const delegationError = document.getElementById('delegationError');
const delegationResult = document.getElementById('delegationResult');
const alertTemplate = document.getElementById('alertCardTemplate');

// Agents mode elements
const modeEngineBtn = document.getElementById('modeEngineBtn');
const modeAgentsBtn = document.getElementById('modeAgentsBtn');
const agentsSection = document.getElementById('agentsSection');
const agentsList = document.getElementById('agentsList');
const agentsEmptyState = document.getElementById('agentsEmptyState');
const decisionsList = document.getElementById('agentDecisions');
const decisionsEmptyState = document.getElementById('decisionsEmptyState');
const agentTemplate = document.getElementById('agentCardTemplate');
const decisionTemplate = document.getElementById('decisionCardTemplate');
const tokenInput = document.getElementById('tokenInput');

// Dashboard token: only needed when the server sets DASHBOARD_TOKEN.
// Stored in sessionStorage (this tab only) and sent as the Authorization
// header on the two POST endpoints below. Before this field existed, a
// token on the server broke the dashboard's own forms with a bare 401,
// because the page sent no Authorization header at all.
function dashboardToken() {
  try {
    return sessionStorage.getItem('dashboardToken') ?? '';
  } catch {
    return '';
  }
}

function authHeaders() {
  const token = dashboardToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function setupTokenField() {
  if (!tokenInput) return;
  tokenInput.value = dashboardToken();
  tokenInput.addEventListener('change', () => {
    const value = tokenInput.value.trim();
    try {
      if (value) sessionStorage.setItem('dashboardToken', value);
      else sessionStorage.removeItem('dashboardToken');
    } catch {
      // Storage unavailable; the token just won't persist.
    }
  });
}

let sse = null;
let pollTimer = null;
let mode = 'engine'; // default: engine only, no agent requests at all
let agents = new Map(); // address (lowercase) -> agent object
let agentDecisions = new Map(); // decision key -> decision object
let audits = new Map(); // address -> audit object
let alerts = new Map(); // id -> alert object
let isPolling = false;

// Initialize
document.addEventListener('DOMContentLoaded', () => {
  setupTabs();
  setupTokenField();
  setupCriticalBanner();
  loadInitialAudits();
  loadInitialAlerts();
  loadWatchlist();
  connectSSE();
  setupForm();
  setupDelegationForm();
  setupModeToggle();
});

// The critical banner jumps to the alerts feed when tapped.
function setupCriticalBanner() {
  if (!criticalBanner) return;
  criticalBanner.addEventListener('click', () => {
    alertsFeed.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

// Tabs: switching only toggles visibility, feeds keep their DOM and state
function setupTabs() {
  const tabs = document.querySelectorAll('.tab');
  const panels = document.querySelectorAll('.tab-panel');
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
      });
      panels.forEach(p => { p.hidden = true; });
      tab.classList.add('active');
      tab.setAttribute('aria-selected', 'true');
      const panel = document.getElementById(tab.dataset.tab);
      if (panel) panel.hidden = false;
    });
  });
}

// Load initial audits
async function loadInitialAudits() {
  try {
    const res = await fetch(`${API_BASE}/audits?limit=50`);
    if (!res.ok) throw new Error('Failed to load audits');
    const data = await res.json();
    data.forEach(audit => addAuditToFeed(audit));
    updateAuditCount();
    updateEmptyState();
  } catch (err) {
    console.error('Initial load failed:', err);
    setStatus('error', 'Failed to load');
    startPollingFallback();
  }
}

// Load initial alerts
async function loadInitialAlerts() {
  try {
    const res = await fetch(`${API_BASE}/eip7702-alerts?limit=50`);
    if (!res.ok) throw new Error('Failed to load alerts');
    const data = await res.json();
    data.alerts.forEach(alert => addAlertToFeed(alert));
    updateAlertsEmptyState();
  } catch (err) {
    console.error('Initial alerts load failed:', err);
    showAlertsError('Failed to load delegation alerts');
  }
}

// Locked wallets: findings render as alert cards (same template), in
// their own feed. A finding maps to the alert shape: wallet as EOA,
// spender as delegate, reason already carries the revoke instruction.
const watchlistFeed = document.getElementById('watchlistFeed');
const watchlistEmptyState = document.getElementById('watchlistEmptyState');
const watchlistNote = document.getElementById('watchlistNote');

async function loadWatchlist() {
  if (!watchlistFeed) return;
  try {
    const res = await fetch(`${API_BASE}/watchlist`);
    if (!res.ok) return;
    const data = await res.json();
    watchlistFeed.querySelectorAll('.alert-card').forEach(card => card.remove());
    const findings = data.findings || [];
    findings.forEach(finding => {
      const clone = alertTemplate.content.cloneNode(true);
      const card = clone.querySelector('.alert-card');
      card.dataset.id = finding.id;
      populateAlertCard(card, {
        id: finding.id,
        level: finding.level,
        kind: 'risky-approval',
        eoa: finding.wallet,
        delegate: finding.spender,
        reason: finding.reason,
        txHash: finding.txHash,
        createdAt: finding.createdAt,
      });
      watchlistFeed.insertBefore(clone, watchlistFeed.firstChild);
    });
    if (watchlistEmptyState) {
      watchlistEmptyState.hidden = findings.length > 0;
      if (findings.length === 0 && data.wallets && data.wallets.length > 0) {
        watchlistEmptyState.querySelector('p').textContent =
          `Locked wallet${data.wallets.length > 1 ? 's' : ''} ${data.wallets.map(formatAddress).join(', ')}: approval history scanned, no live risky approvals.`;
      }
    }
    if (watchlistNote && data.wallets && data.wallets.length > 0) {
      watchlistNote.textContent =
        `Locked wallet${data.wallets.length > 1 ? 's' : ''}: ${data.wallets.join(', ')}. Approval history is checked for live risky approvals, and new approvals are watched as they land. Every finding carries a revoke instruction.` +
        (data.updatedAt ? ` Last history scan: ${formatTime(data.updatedAt)}.` : '');
    }
  } catch (err) {
    console.error('Failed to load watchlist:', err);
  }
}

// SSE Connection
function connectSSE() {
  try {
    sse = new EventSource(`${API_BASE}/events`);
    
    sse.onopen = () => {
      setStatus('connected', 'Live');
      stopPollingFallback();
    };
    
    sse.onmessage = (event) => {
      try {
        const audit = JSON.parse(event.data);
        addAuditToFeed(audit);
        updateAuditCount();
        updateEmptyState();
      } catch (err) {
        console.error('SSE parse error:', err);
      }
    };

    // Named EIP-7702 alert events: audits arrive with no event field
    // (onmessage above), alerts arrive as `event: eip7702-alert`.
    sse.addEventListener('eip7702-alert', (event) => {
      try {
        const alert = JSON.parse(event.data);
        addAlertToFeed(alert);
        updateAlertsEmptyState();
      } catch (err) {
        console.error('SSE alert parse error:', err);
      }
    });

    // Named agent decision events (agents mode only): `event: agent-decision`.
    sse.addEventListener('agent-decision', (event) => {
      try {
        const decision = JSON.parse(event.data);
        if (mode !== 'agents') return;
        addDecisionToFeed(decision);
        updateDecisionsEmptyState();
      } catch (err) {
        console.error('SSE agent-decision parse error:', err);
      }
    });
    
    sse.onerror = () => {
      setStatus('error', 'Reconnecting...');
      sse.close();
      startPollingFallback();
      // Try reconnect after 10s
      setTimeout(connectSSE, 10000);
    };
  } catch (err) {
    console.error('SSE failed:', err);
    setStatus('error', 'SSE unavailable');
    startPollingFallback();
  }
}

// Polling fallback
function startPollingFallback() {
  if (isPolling) return;
  isPolling = true;
  pollTimer = setInterval(() => {
    void pollAudits();
    void pollAlerts();
    void pollAgentDecisions();
    void loadWatchlist();
  }, POLL_INTERVAL);
}

function stopPollingFallback() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  isPolling = false;
}

async function pollAudits() {
  try {
    const res = await fetch(`${API_BASE}/audits?limit=50`);
    if (!res.ok) return;
    const data = await res.json();
    data.forEach(audit => addAuditToFeed(audit));
    updateAuditCount();
    updateEmptyState();
  } catch (err) {
    console.error('Polling error:', err);
  }
}

async function pollAlerts() {
  try {
    const res = await fetch(`${API_BASE}/eip7702-alerts?limit=50`);
    if (!res.ok) return;
    const data = await res.json();
    data.alerts.forEach(alert => addAlertToFeed(alert));
    updateAlertsEmptyState();
  } catch (err) {
    console.error('Alerts polling error:', err);
  }
}

// Status indicator
function setStatus(state, text) {
  statusDot.className = 'status-dot';
  if (state === 'connected') statusDot.classList.add('connected');
  else if (state === 'error') statusDot.classList.add('error');
  statusText.textContent = text;
}

// Audit count
function updateAuditCount() {
  const count = audits.size;
  auditCount.textContent = `${count} audit${count !== 1 ? 's' : ''}`;
}

// Empty state
function updateEmptyState() {
  emptyState.hidden = audits.size > 0;
}

// Alerts empty state
function updateAlertsEmptyState() {
  alertsEmptyState.hidden = alerts.size > 0;
  updateAlertSummary();
}

// Alert summary strip + latest critical banner, derived from the alerts
// already in memory. Called from updateAlertsEmptyState so every path
// that refreshes the feed (initial load, SSE, polling, on-demand check)
// keeps the summary in sync.
function updateAlertSummary() {
  if (!alertSummary) return;
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  let latestCritical = null;
  alerts.forEach(alert => {
    if (counts[alert.level] !== undefined) counts[alert.level]++;
    if (alert.level === 'critical' &&
      (!latestCritical || new Date(alert.createdAt) > new Date(latestCritical.createdAt))) {
      latestCritical = alert;
    }
  });
  countCritical.textContent = counts.critical;
  countHigh.textContent = counts.high;
  countMedium.textContent = counts.medium;
  countLow.textContent = counts.low;
  alertSummary.hidden = false;
  if (latestCritical) {
    const kindLabels = {
      'mass-authorization': 'Mass Authorization',
      'mass-delegation': 'Mass Delegation',
      'delegated-eoa': 'Delegated EOA',
      'delegation': 'Delegation'
    };
    bannerKind.textContent = kindLabels[latestCritical.kind] || latestCritical.kind;
    bannerDelegate.textContent = formatAddress(latestCritical.delegate);
    bannerTime.textContent = formatTime(latestCritical.createdAt);
    criticalBanner.hidden = false;
  } else {
    criticalBanner.hidden = true;
  }
}

function showAlertsError(message) {
  alertsEmptyState.textContent = message;
  alertsEmptyState.hidden = false;
}

// Form handling
function setupForm() {
  auditForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const address = addressInput.value.trim();
    
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      showError('Invalid address format. Must be 0x + 40 hex characters.');
      return;
    }
    
    await runOnDemandAudit(address);
  });
}

async function runOnDemandAudit(address) {
  setLoading(true);
  hideError();
  
  try {
    const res = await fetch(`${API_BASE}/audit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ address }),
    });
    
    const data = await res.json();
    
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error('This server requires a dashboard token. Enter it in the "Dashboard token" field at the top, then try again.');
      }
      throw new Error(data.error || `Request failed: ${res.status}`);
    }
    
    // Add to feed (will also come via SSE, but ensure immediate display)
    addAuditToFeed(data);
    updateAuditCount();
    updateEmptyState();
    
    // Open details
    const card = feed.querySelector(`[data-address="${data.address.toLowerCase()}"]`);
    if (card) {
      const details = card.querySelector('.details');
      const toggle = card.querySelector('.details-toggle');
      if (details && toggle) {
        details.hidden = false;
        toggle.setAttribute('aria-expanded', 'true');
        toggle.textContent = 'Hide';
      }
    }
    
    addressInput.value = '';
  } catch (err) {
    showError(err.message);
  } finally {
    setLoading(false);
  }
}

function setLoading(loading) {
  auditBtn.disabled = loading;
  spinner.hidden = !loading;
  btnText.textContent = loading ? 'Auditing...' : 'Audit';
  formHint.hidden = !loading;
  addressInput.disabled = loading;
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.hidden = false;
}

function hideError() {
  errorMessage.hidden = true;
}

// Add audit to feed
function addAuditToFeed(audit) {
  const key = audit.address.toLowerCase();
  
  // Update existing or create new
  if (audits.has(key)) {
    updateAuditCard(key, audit);
  } else {
    createAuditCard(audit);
  }
  
  audits.set(key, audit);
  // Re-sort feed (newest first)
  sortFeed();
}

function createAuditCard(audit) {
  const clone = template.content.cloneNode(true);
  const card = clone.querySelector('.audit-card');
  card.dataset.address = audit.address.toLowerCase();
  
  populateCard(card, audit);
  
  // Details toggle
  const toggle = card.querySelector('.details-toggle');
  const details = card.querySelector('.details');
  toggle.addEventListener('click', () => {
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', !expanded);
    toggle.textContent = expanded ? 'Details' : 'Hide';
    details.hidden = expanded;
  });
  
  // Insert at top (newest first)
  feed.insertBefore(clone, feed.firstChild);
}

function updateAuditCard(key, audit) {
  const card = feed.querySelector(`[data-address="${key}"]`);
  if (card) {
    populateCard(card, audit);
  }
}

function populateCard(card, audit) {
  // Token info
  const nameEl = card.querySelector('.token-name');
  const symbolEl = card.querySelector('.token-symbol');
  const addressEl = card.querySelector('.token-address');
  
  const displayName = audit.name || 'Unknown Token';
  const displaySymbol = audit.symbol ? `(${audit.symbol})` : '';
  
  nameEl.textContent = displayName;
  symbolEl.textContent = displaySymbol;
  addressEl.textContent = formatAddress(audit.address);
  
  // Add sample badge if needed
  let sampleBadge = nameEl.querySelector('.sample-badge');
  if (audit.sample) {
    if (!sampleBadge) {
      sampleBadge = document.createElement('span');
      sampleBadge.className = 'sample-badge';
      sampleBadge.textContent = 'SAMPLE';
      nameEl.appendChild(sampleBadge);
    }
  } else if (sampleBadge) {
    sampleBadge.remove();
  }
  
  // Score
  const scoreEl = card.querySelector('.score');
  scoreEl.textContent = audit.score;
  scoreEl.dataset.score = audit.score;
  
  // Verdict
  const verdictEl = card.querySelector('.verdict-badge');
  verdictEl.textContent = audit.verdict;
  verdictEl.className = `verdict-badge ${audit.verdict.toLowerCase()}`;
  
  // Timestamp
  const timeEl = card.querySelector('.timestamp');
  timeEl.textContent = formatTime(audit.createdAt);
  timeEl.dateTime = audit.createdAt;
  
  // Details
  populateDetails(card, audit);
}

function populateDetails(card, audit) {
  // Checks
  const checksList = card.querySelector('.checks-list');
  checksList.innerHTML = '';
  audit.checks.forEach(check => {
    const dt = document.createElement('dt');
    dt.textContent = check.label;
    const dd = document.createElement('dd');
    dd.innerHTML = `<span class="check-status ${escapeHtml(check.status)}"></span>${escapeHtml(check.detail)}`;
    checksList.appendChild(dt);
    checksList.appendChild(dd);
  });
  
  // Simulation
  const simList = card.querySelector('.simulation-list');
  simList.innerHTML = '';
  if (audit.simulation) {
    const sim = audit.simulation;
    addDetailRow(simList, 'Buy OK', sim.buyOk ? 'Yes' : 'No', sim.buyOk ? 'pass' : 'fail');
    addDetailRow(simList, 'Sell OK', sim.sellOk ? 'Yes' : 'No', sim.sellOk && !sim.sellReverted ? 'pass' : 'fail');
    if (sim.buyTaxPct !== null) addDetailRow(simList, 'Buy Tax', `${sim.buyTaxPct}%`);
    if (sim.sellTaxPct !== null) addDetailRow(simList, 'Sell Tax', `${sim.sellTaxPct}%`);
    addDetailRow(simList, 'Sell Reverted', sim.sellReverted ? 'Yes' : 'No', sim.sellReverted ? 'fail' : 'pass');
    if (sim.buyAmountOut) addDetailRow(simList, 'Buy Amount Out', formatAmount(sim.buyAmountOut));
    if (sim.sellAmountOut) addDetailRow(simList, 'Sell Amount Out', formatAmount(sim.sellAmountOut));
    if (sim.error) addDetailRow(simList, 'Error', sim.error, 'fail');
  } else {
    addDetailRow(simList, 'Simulation', 'Not available', 'unknown');
  }
  
  // GoPlus
  const goplusList = card.querySelector('.goplus-list');
  goplusList.innerHTML = '';
  if (audit.goplus) {
    const gp = audit.goplus;
    addDetailRow(goplusList, 'Honeypot', gp.isHoneypot ? 'Yes' : 'No', gp.isHoneypot ? 'fail' : 'pass');
    addDetailRow(goplusList, 'Cannot Buy', gp.cannotBuy ? 'Yes' : 'No', gp.cannotBuy ? 'fail' : 'pass');
    addDetailRow(goplusList, 'Cannot Sell All', gp.cannotSellAll ? 'Yes' : 'No', gp.cannotSellAll ? 'fail' : 'pass');
    if (gp.buyTax !== null) addDetailRow(goplusList, 'Buy Tax', `${gp.buyTax}%`);
    if (gp.sellTax !== null) addDetailRow(goplusList, 'Sell Tax', `${gp.sellTax}%`);
    if (gp.ownerAddress) addDetailRow(goplusList, 'Owner', formatAddress(gp.ownerAddress));
    if (gp.holderCount !== null) addDetailRow(goplusList, 'Holders', gp.holderCount.toLocaleString());
  } else {
    addDetailRow(goplusList, 'GoPlus', 'No data available', 'unknown');
  }
  
  // Metadata
  const metaList = card.querySelector('.meta-list');
  metaList.innerHTML = '';
  addDetailRow(metaList, 'Address', audit.address);
  addDetailRow(metaList, 'Chain ID', audit.chainId);
  addDetailRow(metaList, 'Pool Address', audit.poolAddress || 'N/A (manual audit)');
  addDetailRow(metaList, 'Pair Type', audit.pairType || 'N/A');
  addDetailRow(metaList, 'Liquidity', audit.liquidityUsd ? `$${audit.liquidityUsd.toLocaleString()}` : 'Unknown');
  addDetailRow(metaList, 'Source', audit.source);
  addDetailRow(metaList, 'Created', new Date(audit.createdAt).toLocaleString());
  addDetailRow(metaList, 'Updated', new Date(audit.updatedAt).toLocaleString());
}

function addDetailRow(list, label, value, status = null) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  if (status) {
    dd.innerHTML = `<span class="check-status ${escapeHtml(status)}"></span>${escapeHtml(value)}`;
  } else {
    dd.textContent = value;
  }
  list.appendChild(dt);
  list.appendChild(dd);
}

function sortFeed() {
  const cards = Array.from(feed.querySelectorAll('.audit-card'));
  cards.sort((a, b) => {
    const auditA = audits.get(a.dataset.address);
    const auditB = audits.get(b.dataset.address);
    if (!auditA || !auditB) return 0;
    return new Date(auditB.createdAt) - new Date(auditA.createdAt);
  });
  cards.forEach(card => feed.appendChild(card));
}

// Delegation form handling
function setupDelegationForm() {
  delegationForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const address = delegationInput.value.trim();
    
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      showDelegationError('Invalid address format. Must be 0x + 40 hex characters.');
      return;
    }
    
    await runDelegationCheck(address);
  });
}

async function runDelegationCheck(address) {
  setDelegationLoading(true);
  hideDelegationError();
  hideDelegationResult();
  
  try {
    const res = await fetch(`${API_BASE}/check-delegation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ address }),
    });
    
    const data = await res.json();
    
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error('This server requires a dashboard token. Enter it in the "Dashboard token" field at the top, then try again.');
      }
      throw new Error(data.error || `Request failed: ${res.status}`);
    }
    
    showDelegationResult(data);
    
    // Refresh alerts list to show newly saved alert
    await refreshAlerts();
  } catch (err) {
    showDelegationError(err.message);
  } finally {
    setDelegationLoading(false);
  }
}

function setDelegationLoading(loading) {
  delegationBtn.disabled = loading;
  delegationSpinner.hidden = !loading;
  delegationBtn.querySelector('.btn-text').textContent = loading ? 'Checking...' : 'Check Delegation';
  delegationFormHint.hidden = !loading;
  delegationInput.disabled = loading;
}

function showDelegationError(message) {
  delegationError.textContent = message;
  delegationError.hidden = false;
}

function hideDelegationError() {
  delegationError.hidden = true;
}

function hideDelegationResult() {
  delegationResult.hidden = true;
  delegationResult.innerHTML = '';
}

function showDelegationResult(data) {
  delegationResult.hidden = false;
  
  const delegated = data.delegated;
  const level = data.level;
  const delegate = data.delegate;
  const reason = data.reason;
  
  let levelClass = '';
  let levelLabel = '';
  
  if (level === 'critical') {
    levelClass = 'critical';
    levelLabel = 'CRITICAL';
  } else if (level === 'high') {
    levelClass = 'high';
    levelLabel = 'HIGH';
  } else if (level === 'medium') {
    levelClass = 'medium';
    levelLabel = 'MEDIUM';
  } else if (level === 'low') {
    levelClass = 'low';
    levelLabel = 'LOW';
  }
  
  let html = '';
  if (delegated) {
    html = `
      <div class="result-row">
        <dt>Delegated</dt>
        <dd><span class="check-status pass"></span>Yes</dd>
      </div>
      <div class="result-row">
        <dt>Delegate Contract</dt>
        <dd><code class="copyable" data-full="${escapeHtml(delegate)}">${escapeHtml(formatAddress(delegate))}</code></dd>
      </div>
      <div class="result-row">
        <dt>Alert Level</dt>
        <dd><span class="level-badge ${escapeHtml(levelClass)}">${escapeHtml(levelLabel)}</span></dd>
      </div>
      <div class="result-row">
        <dt>Reason</dt>
        <dd>${escapeHtml(reason)}</dd>
      </div>
    `;
  } else {
    html = `
      <div class="result-row">
        <dt>Delegated</dt>
        <dd><span class="check-status fail"></span>No</dd>
      </div>
      <div class="result-row">
        <dt>Reason</dt>
        <dd>${escapeHtml(reason)}</dd>
      </div>
    `;
  }
  
  delegationResult.innerHTML = `<dl class="result-list">${html}</dl>`;
  
  // Add click-to-copy for copyable elements
  delegationResult.querySelectorAll('.copyable').forEach(el => {
    el.addEventListener('click', () => {
      const original = el.textContent;
      navigator.clipboard.writeText(el.dataset.full).then(() => {
        el.textContent = 'Copied!';
        setTimeout(() => { el.textContent = original; }, 1500);
      }).catch((err) => {
        console.error('Copy failed:', err);
      });
    });
    el.title = 'Click to copy';
  });
}

async function refreshAlerts() {
  try {
    const res = await fetch(`${API_BASE}/eip7702-alerts?limit=50`);
    if (!res.ok) return;
    const data = await res.json();
    // Remove only the cards: the empty state lives inside the feed and
    // must survive a refresh so it can show again when the list is empty.
    alertsFeed.querySelectorAll('.alert-card').forEach(card => card.remove());
    alerts.clear();
    data.alerts.forEach(alert => addAlertToFeed(alert));
    updateAlertsEmptyState();
  } catch (err) {
    console.error('Failed to refresh alerts:', err);
  }
}

// Add alert to feed
function addAlertToFeed(alert) {
  const key = alert.id;
  
  // Update existing or create new
  if (alerts.has(key)) {
    updateAlertCard(key, alert);
  } else {
    createAlertCard(alert);
  }
  
  alerts.set(key, alert);
  // Re-sort feed (newest first)
  sortAlertsFeed();
}

function createAlertCard(alert) {
  const clone = alertTemplate.content.cloneNode(true);
  const card = clone.querySelector('.alert-card');
  card.dataset.id = alert.id;
  
  populateAlertCard(card, alert);
  
  // Insert at top (newest first)
  alertsFeed.insertBefore(clone, alertsFeed.firstChild);
}

function updateAlertCard(key, alert) {
  const card = alertsFeed.querySelector(`[data-id="${key}"]`);
  if (card) {
    populateAlertCard(card, alert);
  }
}

function populateAlertCard(card, alert) {
  // Level accent on the card itself (left border), kept in sync on update.
  card.classList.remove('level-critical', 'level-high', 'level-medium', 'level-low');
  card.classList.add(`level-${alert.level}`);

  // Kind
  const kindEl = card.querySelector('.alert-kind');
  const kindLabels = {
    'delegation': 'Delegation',
    'mass-delegation': 'Mass Delegation',
    'delegated-eoa': 'On-Demand Check',
    'risky-approval': 'Risky Approval',
    'risky-transfer': 'Risky Transfer',
    'batch-phishing': 'Batch Phishing',
    'mass-authorization': 'Mass Authorization',
    'executor-exposure': 'Executor Exposure'
  };
  kindEl.textContent = kindLabels[alert.kind] || alert.kind;
  
  // Level badge
  const levelEl = card.querySelector('.alert-level-badge');
  levelEl.textContent = alert.level.toUpperCase();
  levelEl.className = `alert-level-badge ${alert.level}`;
  
  // Timestamp
  const timeEl = card.querySelector('.alert-timestamp');
  timeEl.textContent = formatTime(alert.createdAt);
  timeEl.dateTime = alert.createdAt;
  
  // EOA
  const eoaEl = card.querySelector('.alert-eoa');
  if (alert.eoa) {
    eoaEl.innerHTML = `<code class="copyable" data-full="${escapeHtml(alert.eoa)}">${escapeHtml(formatAddress(alert.eoa))}</code>`;
    eoaEl.dataset.full = alert.eoa;
  } else {
    eoaEl.textContent = 'N/A (aggregate)';
  }
  
  // Delegate
  const delegateEl = card.querySelector('.alert-delegate');
  delegateEl.innerHTML = `<code class="copyable" data-full="${escapeHtml(alert.delegate)}">${escapeHtml(formatAddress(alert.delegate))}</code>`;
  delegateEl.dataset.full = alert.delegate;
  
  // Reason
  const reasonEl = card.querySelector('.alert-reason');
  reasonEl.textContent = alert.reason;
  
  // Tx hash (if present)
  const txRow = card.querySelector('.tx-hash');
  const txLink = card.querySelector('.etherscan-link');
  if (alert.txHash) {
    txRow.hidden = false;
    txLink.href = `https://etherscan.io/tx/${alert.txHash}`;
    txLink.textContent = formatAddress(alert.txHash);
  } else {
    txRow.hidden = true;
  }
  
  // Add click-to-copy for copyable elements
  card.querySelectorAll('.copyable').forEach(el => {
    el.addEventListener('click', () => {
      const original = el.textContent;
      navigator.clipboard.writeText(el.dataset.full).then(() => {
        el.textContent = 'Copied!';
        setTimeout(() => { el.textContent = original; }, 1500);
      }).catch((err) => {
        console.error('Copy failed:', err);
      });
    });
    el.title = 'Click to copy';
  });
}

function sortAlertsFeed() {
  const cards = Array.from(alertsFeed.querySelectorAll('.alert-card'));
  cards.sort((a, b) => {
    const alertA = alerts.get(a.dataset.id);
    const alertB = alerts.get(b.dataset.id);
    if (!alertA || !alertB) return 0;
    return new Date(alertB.createdAt) - new Date(alertA.createdAt);
  });
  cards.forEach(card => alertsFeed.appendChild(card));
}

// Agents mode: Engine only is the default. Agents mode only shows the
// "My Agents" panel and starts agent requests; engine mode makes none.
function setupModeToggle() {
  modeEngineBtn.addEventListener('click', () => setMode('engine'));
  modeAgentsBtn.addEventListener('click', () => setMode('agents'));
}

function setMode(next) {
  mode = next;
  const agentsOn = mode === 'agents';
  modeEngineBtn.classList.toggle('btn-primary', !agentsOn);
  modeAgentsBtn.classList.toggle('btn-primary', agentsOn);
  modeEngineBtn.setAttribute('aria-pressed', String(!agentsOn));
  modeAgentsBtn.setAttribute('aria-pressed', String(agentsOn));
  // The agents panel is its own tab now: the tab controls visibility.
  // In engine mode the tab shows the empty state; switching to agents
  // mode loads the demo agents.
  if (agentsOn) {
    void loadAgents();
    void loadAgentDecisions();
  }
}

async function loadAgents() {
  try {
    const res = await fetch(`${API_BASE}/agents`);
    if (!res.ok) throw new Error('Failed to load agents');
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data.agents || []);
    list.forEach(agent => addAgentCard(agent));
    updateAgentsEmptyState();
  } catch (err) {
    console.error('Agents load failed:', err);
    agentsEmptyState.innerHTML = '<p>Agents endpoint not available. Start the server with MODE=agents.</p>';
    agentsEmptyState.hidden = false;
  }
}

async function loadAgentDecisions() {
  try {
    const res = await fetch(`${API_BASE}/agent-decisions?limit=50`);
    if (!res.ok) throw new Error('Failed to load agent decisions');
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data.decisions || []);
    list.forEach(decision => addDecisionToFeed(decision));
    updateDecisionsEmptyState();
  } catch (err) {
    console.error('Agent decisions load failed:', err);
  }
}

async function pollAgentDecisions() {
  if (mode !== 'agents') return;
  await loadAgentDecisions();
}

function updateAgentsEmptyState() {
  agentsEmptyState.hidden = agents.size > 0;
}

function updateDecisionsEmptyState() {
  decisionsEmptyState.hidden = agentDecisions.size > 0;
}

// Agent cards
function addAgentCard(agent) {
  const key = agent.address.toLowerCase();
  if (agents.has(key)) {
    updateAgentCard(key, agent);
  } else {
    createAgentCard(agent);
  }
  agents.set(key, agent);
}

function createAgentCard(agent) {
  const clone = agentTemplate.content.cloneNode(true);
  const card = clone.querySelector('.alert-card');
  card.dataset.address = agent.address.toLowerCase();
  populateAgentCard(card, agent);
  agentsList.insertBefore(clone, agentsList.firstChild);
}

function updateAgentCard(key, agent) {
  const card = agentsList.querySelector(`[data-address="${key}"]`);
  if (card) populateAgentCard(card, agent);
}

function populateAgentCard(card, agent) {
  const ownerEl = card.querySelector('.agent-owner');
  ownerEl.textContent = agent.owner
    ? agent.owner.charAt(0).toUpperCase() + agent.owner.slice(1)
    : 'Agent';

  const defaultEl = card.querySelector('.agent-default');
  const defaultDecision = agent.policy ? agent.policy.defaultDecision : null;
  defaultEl.textContent = defaultDecision ? `Default: ${defaultDecision}` : 'Default: n/a';
  defaultEl.className = `alert-level-badge agent-default ${decisionBadgeClass(defaultDecision)}`;

  const addrEl = card.querySelector('.agent-address');
  addrEl.innerHTML = `<code class="copyable" data-full="${escapeHtml(agent.address)}">${escapeHtml(formatAddress(agent.address))}</code>`;
  addrEl.dataset.full = agent.address;

  const policyEl = card.querySelector('.agent-policy');
  policyEl.textContent = summarizePolicy(agent.policy);

  const lastEl = card.querySelector('.agent-last-decision');
  const last = agent.lastDecision || agent.latestDecision || null;
  if (last) {
    lastEl.textContent = `${last.decision} - ${last.headline || ''} (action: ${last.action || 'n/a'}, source: ${last.source || 'n/a'})`;
  } else {
    lastEl.textContent = 'None yet';
  }

  attachCopyHandlers(card);
}

function summarizePolicy(policy) {
  if (!policy) return 'No policy data';
  const parts = [];
  if (policy.denyAllDelegation) parts.push('blocks all delegation');
  if (policy.allowDelegates && policy.allowDelegates.length > 0) {
    parts.push(`allows ${policy.allowDelegates.length} known delegate${policy.allowDelegates.length === 1 ? '' : 's'}`);
  }
  if (policy.denyChainIdZero) parts.push('blocks chainId 0');
  if (policy.denyUnverified) parts.push('warns on unknown delegates');
  if (policy.maxDelegateAgeBlocks != null) {
    parts.push(`blocks unknown delegates older than ${policy.maxDelegateAgeBlocks} blocks`);
  }
  parts.push(`default ${policy.defaultDecision || 'n/a'}`);
  return parts.join('; ');
}

function decisionBadgeClass(decision) {
  if (decision === 'ALLOW') return 'low';
  if (decision === 'WARN') return 'medium';
  if (decision === 'BLOCK') return 'critical';
  return 'low';
}

// Agent decision feed (newest first)
function decisionKey(decision) {
  return `${(decision.agentAddress || '').toLowerCase()}:${(decision.address || '').toLowerCase()}:${decision.createdAt || ''}`;
}

function addDecisionToFeed(decision) {
  const key = decisionKey(decision);
  if (agentDecisions.has(key)) {
    updateDecisionCard(key, decision);
  } else {
    createDecisionCard(decision, key);
  }
  agentDecisions.set(key, decision);
  sortDecisionsFeed();
}

function createDecisionCard(decision, key) {
  const clone = decisionTemplate.content.cloneNode(true);
  const card = clone.querySelector('.alert-card');
  card.dataset.key = key;
  populateDecisionCard(card, decision);
  decisionsList.insertBefore(clone, decisionsList.firstChild);
}

function updateDecisionCard(key, decision) {
  const card = Array.from(decisionsList.querySelectorAll('.alert-card'))
    .find(c => c.dataset.key === key);
  if (card) populateDecisionCard(card, decision);
}

function populateDecisionCard(card, decision) {
  const valueEl = card.querySelector('.decision-value');
  valueEl.textContent = decision.decision || 'n/a';

  const badgeEl = card.querySelector('.decision-badge');
  badgeEl.textContent = (decision.decision || 'n/a').toUpperCase();
  badgeEl.className = `alert-level-badge decision-badge ${decisionBadgeClass(decision.decision)}`;

  const timeEl = card.querySelector('.decision-time');
  timeEl.textContent = decision.createdAt ? formatTime(decision.createdAt) : '';
  timeEl.dateTime = decision.createdAt || '';

  const agentEl = card.querySelector('.decision-agent');
  agentEl.innerHTML = decision.agentAddress
    ? `<code class="copyable" data-full="${escapeHtml(decision.agentAddress)}">${escapeHtml(formatAddress(decision.agentAddress))}</code>`
    : 'n/a';

  const eoaEl = card.querySelector('.decision-eoa');
  eoaEl.innerHTML = decision.address
    ? `<code class="copyable" data-full="${escapeHtml(decision.address)}">${escapeHtml(formatAddress(decision.address))}</code>`
    : 'n/a';

  card.querySelector('.decision-headline').textContent = decision.headline || 'No headline';
  card.querySelector('.decision-action').textContent = decision.action || 'n/a';
  card.querySelector('.decision-source').textContent = decision.source || 'n/a';

  attachCopyHandlers(card);
}

function sortDecisionsFeed() {
  const cards = Array.from(decisionsList.querySelectorAll('.alert-card'));
  cards.sort((a, b) => {
    const dA = agentDecisions.get(a.dataset.key);
    const dB = agentDecisions.get(b.dataset.key);
    if (!dA || !dB) return 0;
    return new Date(dB.createdAt) - new Date(dA.createdAt);
  });
  cards.forEach(card => decisionsList.appendChild(card));
}

function attachCopyHandlers(card) {
  card.querySelectorAll('.copyable').forEach(el => {
    el.addEventListener('click', () => {
      const original = el.textContent;
      navigator.clipboard.writeText(el.dataset.full).then(() => {
        el.textContent = 'Copied!';
        setTimeout(() => { el.textContent = original; }, 1500);
      }).catch((err) => {
        console.error('Copy failed:', err);
      });
    });
    el.title = 'Click to copy';
  });
}

// Helpers
// Escape text before it goes into innerHTML. Audit data comes from
// on-chain contracts: a token can revert with any string, so a revert
// reason or a token name must never reach the DOM unescaped. Every
// ${...} inside an innerHTML template in this file goes through here.
function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatAddress(addr) {
  if (!addr) return 'N/A';
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function formatAmount(wei) {
  const eth = Number(wei) / 1e18;
  return eth.toFixed(6);
}

function formatTime(iso) {
  const date = new Date(iso);
  const now = new Date();
  const diff = now - date;
  
  if (diff < 60000) return 'Just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// Cleanup on unload
window.addEventListener('beforeunload', () => {
  if (sse) sse.close();
  stopPollingFallback();
});
