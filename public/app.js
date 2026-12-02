/* ANTI EIP-7702 - Dashboard Application */
/* Vanilla JS + CSS, no frameworks, works offline except API calls */

const API_BASE = '/api';
const POLL_INTERVAL = 5000;

const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');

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
let alerts = new Map(); // id -> alert object

// Chain explorers: loaded once from /api/chains (the server's chain
// registry is the single source of truth). Every alert card links
// the wallet, the delegate and the tx hash to the right explorer, so
// a user can track from the dashboard instead of copying an address.
// Old mainnet-only alerts carry no chain field and fall back to
// Etherscan.
let chainExplorers = new Map(); // slug -> { name, explorer }
async function loadChains() {
  try {
    const res = await fetch(`${API_BASE}/chains`);
    if (!res.ok) return;
    const data = await res.json();
    for (const c of data.chains ?? []) {
      chainExplorers.set(c.slug, { name: c.name, explorer: c.explorer });
    }
  } catch (err) {
    console.error('Failed to load chains:', err);
  }
}

function explorerFor(alert) {
  const entry = alert.chain ? chainExplorers.get(alert.chain) : undefined;
  return entry ?? { name: 'Ethereum', explorer: 'https://etherscan.io' };
}
let isPolling = false;

// Initialize
document.addEventListener('DOMContentLoaded', async () => {
  setupTabs();
  setupTokenField();
  setupCriticalBanner();
  // The watchlist loads first: the alerts feed only shows alerts for a
  // locked wallet, so its address set must exist before alerts load.
  await loadWatchlist();
  // The chain directory loads before the alerts: every card needs the
  // right explorer for its chain before it renders its links.
  await loadChains();
  loadInitialAlerts();
  connectSSE();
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
    lockedWalletSet = new Set((data.wallets || []).map(w => w.toLowerCase()));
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
    
    // Named EIP-7702 alert events arrive as `event: eip7702-alert`.
    // (The engine still broadcasts audits over SSE, but the dashboard no
    // longer shows the token scanner, so those messages are ignored.)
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
        <dd><a class="explorer-link" href="https://etherscan.io/address/${escapeHtml(delegate)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(delegate)}"><code>${escapeHtml(formatAddress(delegate))}</code></a></dd>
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

// Locked wallets: the feed is about the user's own wallets, not the
// whole chain. Only alerts whose EOA is a locked wallet reach it.
// Before the watchlist loads (or when nothing is locked) the feed
// stays empty and the empty state explains why.
let lockedWalletSet = new Set();

// Add alert to feed
function addAlertToFeed(alert) {
  if (lockedWalletSet.size === 0) return;
  if (!alert.eoa || !lockedWalletSet.has(alert.eoa.toLowerCase())) return;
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
    'executor-exposure': 'Executor Exposure',
    'tx-alert': 'Transfer',
    'nft-transfer': 'NFT Transfer',
    'swap': 'Swap',
    'token-risk': 'Token Risk'
  };
  kindEl.textContent = kindLabels[alert.kind] || alert.kind;

  // Chain badge (chain-tagged alerts; old mainnet-only alerts show nothing)
  const chainEl = card.querySelector('.alert-chain');
  if (chainEl) {
    chainEl.textContent = alert.chain ? alert.chain : '';
    chainEl.hidden = !alert.chain;
  }

  // Level badge
  const levelEl = card.querySelector('.alert-level-badge');
  levelEl.textContent = alert.level.toUpperCase();
  levelEl.className = `alert-level-badge ${alert.level}`;
  
  // Timestamp
  const timeEl = card.querySelector('.alert-timestamp');
  timeEl.textContent = formatTime(alert.createdAt);
  timeEl.dateTime = alert.createdAt;
  
  // Explorer links: every address on the card is a link to the
  // chain explorer, so the user can track from the dashboard. The
  // tx hash used to link to Etherscan for every chain (wrong outside
  // mainnet) and the row rendered empty whenever an alert had no tx
  // hash. Delegation alerts never have one: they are detected from
  // the wallet's on-chain code, not from watching a transaction, so
  // the row now links the wallet's transaction list instead.
  const { name: chainName, explorer } = explorerFor(alert);
  const addressLink = (address) =>
    `<a class="explorer-link" href="${escapeHtml(explorer)}/address/${escapeHtml(address)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(address)}"><code>${escapeHtml(formatAddress(address))}</code></a>`;

  // EOA
  const eoaEl = card.querySelector('.alert-eoa');
  if (alert.eoa) {
    eoaEl.innerHTML = addressLink(alert.eoa);
    eoaEl.dataset.full = alert.eoa;
  } else {
    eoaEl.textContent = 'N/A (aggregate)';
  }

  // Delegate
  const delegateEl = card.querySelector('.alert-delegate');
  delegateEl.innerHTML = addressLink(alert.delegate);
  delegateEl.dataset.full = alert.delegate;

  // Reason
  const reasonEl = card.querySelector('.alert-reason');
  reasonEl.textContent = alert.reason;

  // Tx hash, or a track link when the alert has none
  const txRow = card.querySelector('.tx-hash');
  const txLabel = txRow.querySelector('dt');
  const txLink = card.querySelector('.alert-tx-hash .explorer-link');
  if (alert.txHash) {
    txRow.hidden = false;
    txLabel.textContent = 'Tx Hash';
    txLink.href = `${explorer}/tx/${alert.txHash}`;
    txLink.textContent = formatAddress(alert.txHash);
    txLink.title = alert.txHash;
  } else if (alert.eoa) {
    txRow.hidden = false;
    txLabel.textContent = 'Track';
    txLink.href = `${explorer}/address/${escapeHtml(alert.eoa)}`;
    txLink.textContent = `Wallet transactions on ${chainName}`;
    txLink.title = `All transactions for ${escapeHtml(alert.eoa)} on ${chainName} (no single transaction was observed: this delegation was detected from the wallet's on-chain code)`;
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
// Escape text before it goes into innerHTML. Alert data comes from
// on-chain reads and user input: an address, a reason string, or a
// token name must never reach the DOM unescaped. Every ${...} inside
// an innerHTML template in this file goes through here.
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
