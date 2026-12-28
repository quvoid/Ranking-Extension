// Side panel: queries in, rank + URL per tracked domain out, ready for Sheets.
//
// A run is one or more queries, checked one after the other in the same Google
// tab with a random pause in between. A check is one query of a run: it opens the query in a Google tab and loads the following result pages
// onto that same page, so all results can be seen and counted without paging.
// A run halts if Google asks for a CAPTCHA or a sign-in, and can be continued.

const $ = (id) => document.getElementById(id);

const GOOGLE_HOSTS = ['www.google.com', 'www.google.co.in', 'www.google.co.uk'];
const PAGE_TIMEOUT_MS = 20000;

let trackedDomains = [];
let shownRun = null; // the run on screen: what Copy copies and Continue continues
let activeCheck = null; // the check being read right now
let stopRequested = false;
let running = false;

// ---------- Domains ----------

// "https://www.Brand.com/page" -> "brand.com"; null if it is not a domain.
function normalizeDomain(raw) {
  try {
    const host = new URL(`https://${raw.trim().replace(/^[a-z]+:\/\//i, '')}`).hostname;
    return host.includes('.') ? host.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

// The domain itself or any subdomain of it: never a mention in a title or path.
function hostMatches(host, domain) {
  const normalized = host && normalizeDomain(host);
  return Boolean(normalized) && (normalized === domain || normalized.endsWith(`.${domain}`));
}

function showDomainError(message) {
  $('domain-error').textContent = message;
  $('domain-error').classList.toggle('hidden', !message);
}

async function setDomains(domains) {
  trackedDomains = domains;
  await chrome.storage.local.set({ trackedDomains });
  renderDomains();
}

function renderDomains() {
  const count = trackedDomains.length;
  $('brands-link').textContent = count ? plural(count, 'brand') : 'Add brands';
  $('domain-list').replaceChildren(
    ...trackedDomains.map((domain) => {
      const item = element('li', 'row brand');
      const remove = element('button', '');
      remove.type = 'button';
      remove.append(icon('close'));
      remove.title = `Remove ${domain}`;
      remove.ariaLabel = remove.title;
      remove.addEventListener('click', () => setDomains(trackedDomains.filter((d) => d !== domain)));
      item.append(element('span', '', domain), remove);
      return item;
    })
  );
}

// ---------- Reading Google ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Resolves when the tab finishes the load that `navigate` starts.
async function loadInTab(tabId, navigate) {
  let onUpdated;
  let timer;
  const loaded = new Promise((resolve, reject) => {
    onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') resolve();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    timer = setTimeout(() => reject(new Error('Google took too long to load.')), PAGE_TIMEOUT_MS);
  });
  try {
    await Promise.all([loaded, navigate()]);
  } finally {
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}

// Runs one of the window.__serp functions from serp-parser.js in the tab.
async function inPage(tabId, name, ...args) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['serp-parser.js'] });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (fn, fnArgs) => window.__serp[fn](...fnArgs),
    args: [name, args],
  });
  return result;
}

// Follows one encrypted google.com/goto link as a click would, and reads the
// address it redirects to without loading that site. Null if Google refuses.
async function resolveLink(link) {
  let location = null;
  const onHeaders = (details) => {
    if (details.url !== link) return;
    location = details.responseHeaders.find((h) => h.name.toLowerCase() === 'location')?.value || null;
  };
  chrome.webRequest.onHeadersReceived.addListener(
    onHeaders,
    { urls: GOOGLE_HOSTS.map((h) => `https://${h}/*`), types: ['xmlhttprequest'] },
    ['responseHeaders']
  );
  try {
    await fetch(link, { redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(10000) });
    await sleep(50); // the header event can arrive just after fetch settles
  } catch {
    // Reported as unresolved below.
  } finally {
    chrome.webRequest.onHeadersReceived.removeListener(onHeaders);
  }
  return /^https?:\/\//.test(location || '') && !GOOGLE_HOSTS.includes(new URL(location).hostname)
    ? location
    : null;
}

// Drop what Google appends, so the same page always gives the same URL.
function cleanUrl(raw) {
  const url = new URL(raw);
  if (!url.searchParams.has('srsltid') && !url.hash.startsWith('#:~:')) return raw;
  url.searchParams.delete('srsltid');
  if (url.hash.startsWith('#:~:')) url.hash = '';
  return url.href;
}

// ---------- The check ----------

async function matchPage(check, page) {
  for (const [index, result] of page.results.entries()) {
    const wanted = (host) => check.rows.filter((r) => r.rank === null && hostMatches(host, r.domain));

    // Resolve only links that look like ours, or whose site is not shown.
    if (!result.url && (!result.host || wanted(result.host).length)) {
      result.url = await resolveLink(result.link);
      if (result.url) result.host = new URL(result.url).hostname;
    }
    if (!result.host) check.unreadable += 1;

    for (const row of wanted(result.host)) {
      row.rank = check.resultsSeen + index + 1;
      row.page = check.pagesRead + 1;
      row.url = result.url ? cleanUrl(result.url) : result.link;
      row.title = result.title;
    }
  }
  check.resultsSeen += page.results.length;
  check.pagesRead += 1;
}

// Returns null when finished, { text } if this query cannot be checked, or
// { text, halt } if the whole run has to stop here for now.
async function loadPages(run, check) {
  while (check.pagesRead < check.maxPages) {
    if (stopRequested) return { halt: true, text: 'Stopped.' };
    const number = check.pagesRead + 1;
    showProgress(run, check, `loading page ${number} of up to ${check.maxPages}…`);

    const page =
      number === 1
        ? await inPage(run.tabId, 'readFirst', check.id)
        : await inPage(run.tabId, 'addPage', check.id, check.nextUrl, number, check.resultsSeen + 1);

    if (page?.blocked) {
      run.blocked = true;
      return {
        halt: true,
        text: `Google blocked page ${number} of "${check.query}". Click Open blocked page, finish the CAPTCHA or sign-in, then click Continue.`,
      };
    }
    if (!page || page.query.trim() !== check.query || (number === 1 && page.start !== 0)) {
      return { text: 'The Google tab moved to a different page.' };
    }
    if (!page.results.length) {
      // Past page 1 this is simply the end of Google's results.
      if (number > 1) return null;
      return { text: 'No results could be read. Either Google has none for this query, or its page layout changed.' };
    }

    await matchPage(check, page);
    renderProgress(run, check);
    check.nextUrl = page.nextUrl;
    if (!check.nextUrl) return null;
    await sleep(isBulk(run) ? randomBetween(1000, 3000) : 500);
  }
  return null;
}

// Opens the query in the run's own tab, or picks a tab if it has none yet.
async function openQuery(run, query) {
  const own = run.tabId && (await chrome.tabs.get(run.tabId).catch(() => null));
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = own || active;
  const search = googleSearch(tab);

  // Reuse the page only if it is page 1 of the normal "All" results.
  const onFirstPage =
    search?.query === query && !['start', 'udm', 'tbm', 'tbs'].some((p) => search.params.has(p));
  if (onFirstPage && tab.status === 'complete' && !(await checkInTab(tab.id))) return tab.id;

  const url = `https://${search?.host || 'www.google.com'}/search?q=${encodeURIComponent(query)}`;
  if (search || /^(chrome:\/\/newtab|about:blank|https:\/\/www\.google\.[a-z.]+\/sorry)/.test(tab?.url || '')) {
    await loadInTab(tab.id, () => chrome.tabs.update(tab.id, { url }));
    return tab.id;
  }
  // Do not navigate away from the user's sheet: search in a new tab.
  const created = await chrome.tabs.create({ url: 'about:blank', active: !run.tabId });
  await loadInTab(created.id, () => chrome.tabs.update(created.id, { url }));
  return created.id;
}

// The id of the check whose results the tab holds, if any.
async function checkInTab(tabId) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.querySelector('[data-serp-check]')?.dataset.serpCheck,
    });
    return result;
  } catch {
    return null;
  }
}

async function runCheck(run, check) {
  try {
    const canContinue = check.pagesRead > 0 && (await checkInTab(run.tabId)) === check.id;
    if (!canContinue) {
      Object.assign(check, emptyCheck(check.query, check.maxPages, check.rows.map((r) => r.domain)));
      showProgress(run, check, 'opening Google…');
      run.tabId = await openQuery(run, check.query);
    }
    return await loadPages(run, check);
  } catch (err) {
    return { text: err.message };
  }
}

// ---------- The run ----------

const isBulk = (run) => run.checks.length > 1;
const isSettled = (check) => check.complete || Boolean(check.problem);
const isFinished = (run) => run.checks.every(isSettled);
const randomBetween = (min, max) => min + Math.random() * (max - min);

function emptyCheck(query, maxPages, domains) {
  return {
    id: crypto.randomUUID(),
    query,
    maxPages,
    rows: domains.map((domain) => ({ domain, rank: null, page: null, url: '', title: '' })),
    nextUrl: null,
    pagesRead: 0,
    resultsSeen: 0,
    unreadable: 0,
    complete: false,
    problem: null,
  };
}

// One query per line; blank lines and repeats are dropped.
function typedQueries() {
  const lines = $('query-input').value.split('\n').map((line) => line.replace(/\s+/g, ' ').trim());
  return [...new Set(lines.filter(Boolean))];
}

function startRun() {
  if (!trackedDomains.length) return showScreen('brands');
  const queries = typedQueries();
  if (!queries.length) return setStatus('Type a query first.', true);
  const maxPages = parseInt($('max-pages').value, 10);
  return continueRun({
    id: crypto.randomUUID(),
    checks: queries.map((query) => emptyCheck(query, maxPages, trackedDomains)),
    pause: $('pause').value.split('-').map(Number), // seconds, [min, max]
    tabId: null,
    blocked: false,
  });
}

// Counts down a random pause; ends early if Stop is clicked.
async function pauseBetween(run) {
  const until = Date.now() + randomBetween(...run.pause) * 1000;
  while (!stopRequested && Date.now() < until) {
    const left = Math.ceil((until - Date.now()) / 1000);
    showProgress(run, null, `next query in ${left >= 60 ? `${Math.floor(left / 60)}m ` : ''}${left % 60}s`);
    await sleep(250);
  }
}

// Checks every query of the run that has not been checked yet.
async function continueRun(run) {
  if (running) return;
  running = true;
  stopRequested = false;
  run.blocked = false;
  renderRun(run);
  showScreen('results');
  showControls();

  let halted = null;
  let failedInARow = 0;
  let first = true;
  for (const check of run.checks.filter((c) => !isSettled(c))) {
    if (!first) await pauseBetween(run);
    first = false;
    if (stopRequested) {
      halted = 'Stopped.';
      break;
    }

    activeCheck = check;
    renderProgress(run, check);
    const problem = await runCheck(run, check);
    activeCheck = null;

    if (!problem) check.complete = true;
    else if (!problem.halt) check.problem = problem.text;
    renderProgress(run, check);
    await saveRun(run);

    if (problem?.halt) {
      halted = problem.text;
      break;
    }
    // One odd query is skipped; two in a row means something is wrong.
    failedInARow = problem ? failedInARow + 1 : 0;
    if (failedInARow === 2 && !isFinished(run)) {
      halted = `Two queries in a row failed: ${problem.text}`;
      break;
    }
  }

  running = false;
  renderRun(run);
  setStatus(...summary(run, halted));
  showControls();
}

function summary(run, halted) {
  if (!isBulk(run)) {
    const [check] = run.checks;
    if (halted || check.problem) return [halted || check.problem, true];
    const found = check.rows.filter((r) => r.rank !== null).length;
    const text = `Done: ${found} of ${check.rows.length} found in the first ${check.resultsSeen} results.`;
    return check.unreadable
      ? [`${text} ${check.unreadable} result(s) did not show their site, so a "Not found" may be wrong.`, true]
      : [text];
  }
  const total = run.checks.length;
  if (halted) return [`${halted} ${run.checks.filter(isSettled).length} of ${total} queries checked.`, true];
  const failed = run.checks.filter((c) => c.problem).length;
  return failed
    ? [`Done, but ${failed} of ${total} queries could not be checked. Open the ones marked Failed to see why.`, true]
    : [`Done: all ${total} queries checked.`];
}

// ---------- Output ----------

function rankText(check, row) {
  if (row.rank !== null) return String(row.rank);
  return check.complete ? 'Not found' : 'Not checked';
}

// Tab-separated text, which Sheets splits into cells on paste.
//   one query:          rank, URL          (a row per domain)
//   many queries:       query, then rank and URL of each domain (a row per query)
//   full, either way:   query, domain, rank, URL
function toSheet(run, full) {
  const line = (cells) =>
    cells
      .map((value) => {
        const text = String(value).replace(/\s+/g, ' ').trim();
        return /^[=+@-]/.test(text) ? `'${text}` : text; // keep Sheets from reading a formula
      })
      .join('\t');
  const result = (check, row) => [rankText(check, row), row.url];

  if (full) {
    return run.checks
      .flatMap((check) => check.rows.map((row) => line([check.query, row.domain, ...result(check, row)])))
      .join('\n');
  }
  if (!isBulk(run)) return run.checks[0].rows.map((row) => line(result(run.checks[0], row))).join('\n');
  const header = ['Query', ...run.checks[0].rows.flatMap((row) => [`${row.domain} rank`, `${row.domain} URL`])];
  return [
    line(header),
    ...run.checks.map((check) => line([check.query, ...check.rows.flatMap((row) => result(check, row))])),
  ].join('\n');
}

async function copy(button, full) {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(toSheet(shownRun, full));
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Copy failed';
  }
  button.disabled = true;
  setTimeout(() => {
    button.textContent = label;
    button.disabled = false;
  }, 1200);
}

function setStatus(message, isWarn = false) {
  $('status-banner').textContent = message;
  $('status-banner').classList.toggle('warn', isWarn);
}

const TITLES = { home: 'Queries', brands: 'Brands', history: 'History' };

// The stylesheet decides what each screen and run state shows.
function showScreen(name) {
  document.body.dataset.screen = name;
  $('title').textContent = TITLES[name] || runTitle(shownRun);
  if (name === 'home') showQueryCount();
}

function runTitle(run) {
  return isBulk(run) ? `${run.checks.length} queries` : run.checks[0].query;
}

function element(tag, className, text = '') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

// Picks the buttons that fit what the run on screen is doing.
function showControls() {
  document.body.dataset.run = running ? 'running' : isFinished(shownRun) ? 'done' : 'halted';
  $('open-btn').classList.toggle('hidden', !shownRun.blocked);
}

function showProgress(run, check, message) {
  const settled = run.checks.filter(isSettled).length;
  const text = isBulk(run) ? `${settled + (check ? 1 : 0)} of ${run.checks.length}: ${message}` : message;
  setStatus(text[0].toUpperCase() + text.slice(1));
  $('progress').max = run.checks.length;
  $('progress').value = settled + (check ? check.pagesRead / check.maxPages : 0);
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// The one value at the end of a row: a rank, or a few quiet words.
function rankValue(check, row) {
  if (row.rank !== null) return element('span', `value${row.page === 1 ? ' page-one' : ''}`, row.rank);
  if (check === activeCheck) return element('span', 'pulse');
  return element('span', 'value quiet', check.problem ? 'Failed' : isStarted(check) ? rankText(check, row) : '');
}

const isStarted = (check) => isSettled(check) || check.pagesRead > 0;

function brandRow(check, row) {
  const item = element('li', 'row');
  const site = element('div', '');
  site.append(element('div', '', row.domain));
  if (row.url) {
    const link = element('a', 'url', row.url.replace(/^https?:\/\/(www\.)?/, ''));
    link.href = row.url;
    link.target = '_blank';
    link.title = row.url;
    site.append(link);
  }
  item.append(site, rankValue(check, row));
  return item;
}

function brandList(check) {
  const list = element('ol', '');
  list.append(...check.rows.map((row) => brandRow(check, row)));
  return list;
}

// One query of a list: the picked brand's rank, and every brand when opened.
function queryItem(check) {
  const item = element('details', `query${check === activeCheck || isStarted(check) ? '' : ' waiting'}`);
  item.dataset.check = check.query;
  const line = element('summary', 'row');
  line.append(element('span', '', check.query), rankValue(check, check.rows[$('brand').selectedIndex]));
  item.append(line);
  if (check.problem) item.append(element('p', 'problem', check.problem));
  else item.append(brandList(check));
  return item;
}

function renderBrandPicker(run) {
  const domains = run.checks[0].rows.map((row) => row.domain);
  const picked = domains.indexOf($('brand').value);
  const face = document.createElement('button');
  face.append(document.createElement('selectedcontent'));
  $('brand').replaceChildren(face, ...domains.map((domain) => new Option(domain, domain)));
  $('brand').selectedIndex = Math.max(picked, 0);
}

function renderRun(run) {
  shownRun = run;
  const bulk = isBulk(run);
  $('brand').classList.toggle('hidden', !bulk);
  $('copy-full-btn').textContent = bulk ? 'Copy one row per brand' : 'Copy with query and domain';
  if (bulk) renderBrandPicker(run);
  $('results-scroll').replaceChildren(...(bulk ? run.checks.map(queryItem) : [brandList(run.checks[0])]));
}

// Redraws only the query that changed, so opened rows stay open.
function renderProgress(run, check) {
  if (!isBulk(run)) return renderRun(run);
  const old = $('results-scroll').children[run.checks.indexOf(check)];
  const item = queryItem(check);
  item.open = old.open;
  old.replaceWith(item);
  // Follow the run, unless the list is being read.
  if (check === activeCheck && !check.pagesRead && !$('results-scroll').matches(':hover')) {
    item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

async function saveRun(run) {
  const { runs = [] } = await chrome.storage.local.get('runs');
  const isSame = (other) =>
    other.id === run.id || (!isBulk(run) && !isBulk(other) && other.checks[0].query === run.checks[0].query);
  const keep = isBulk(run) || run.checks[0].pagesRead ? [run] : [];
  const updated = [...keep, ...runs.filter((other) => !isSame(other))].slice(0, 20);
  await chrome.storage.local.set({ runs: updated });
  renderHistory(updated);
}

function renderHistory(runs) {
  $('clear-history-btn').classList.toggle('hidden', !runs.length);
  $('history-list').replaceChildren(
    ...runs.map((run) => {
      const [check] = run.checks;
      const others = run.checks.length - 1;
      const button = element('button', 'row');
      button.type = 'button';
      button.append(
        element('span', '', others ? `${check.query} + ${others} more` : check.query),
        element('span', 'value quiet', isFinished(run) ? '' : 'Unfinished')
      );
      button.addEventListener('click', () => openRun(run));
      return button;
    })
  );
}

function openRun(run) {
  renderRun(run);
  showScreen('results');
  showControls();
  setStatus(...summary(run, isFinished(run) ? null : 'Not finished.'));
}

// ---------- Startup and events ----------

function googleSearch(tab) {
  if (!tab?.url) return null;
  const url = new URL(tab.url);
  if (!GOOGLE_HOSTS.includes(url.hostname) || url.pathname !== '/search') return null;
  return { host: url.hostname, query: (url.searchParams.get('q') || '').trim(), params: url.searchParams };
}

// Says how many queries were pasted and roughly how long they will take.
function showQueryCount() {
  const count = typedQueries().length;
  const bulk = count > 1;
  $('pause').classList.toggle('hidden', !bulk);
  $('check-btn').textContent = !trackedDomains.length ? 'Add your brands' : bulk ? `Check ${count} queries` : 'Check';
  if (!bulk) return setStatus('');
  const [min, max] = $('pause').value.split('-').map(Number);
  // About 3 seconds a page, with the pause after it.
  const seconds = count * $('max-pages').value * 3 + (count - 1) * ((min + max) / 2);
  setStatus(`Takes about ${plural(Math.max(1, Math.round(seconds / 60)), 'minute')}. Keep this panel open.`);
}

// A search made directly in Google fills the query box, unless it holds a list.
async function syncQuery() {
  const busy = running || document.body.dataset.screen !== 'home' || document.activeElement === $('query-input');
  if (busy || typedQueries().length > 1) return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const search = googleSearch(tab);
  if (!search?.query || search.query === $('query-input').value) return;
  $('query-input').value = search.query;
  showQueryCount();
}

$('query-form').addEventListener('submit', (e) => {
  e.preventDefault();
  startRun();
});
$('query-input').addEventListener('input', showQueryCount);
$('options').addEventListener('change', showQueryCount);
$('brand').addEventListener('change', () => renderRun(shownRun));
$('back-btn').addEventListener('click', () => showScreen('home'));
$('brands-link').addEventListener('click', () => {
  showScreen('brands');
  $('domain-input').focus();
});
$('history-link').addEventListener('click', () => showScreen('history'));
$('query-input').addEventListener('keydown', (e) => {
  // Enter runs a single query; in a list it adds a line.
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.target.value.includes('\n')) return;
  e.preventDefault();
  if (!running) startRun();
});
$('resume-btn').addEventListener('click', () => continueRun(shownRun));
$('open-btn').addEventListener('click', () => {
  const blocked = shownRun.checks.find((c) => !isSettled(c));
  if (blocked.nextUrl) chrome.tabs.create({ url: blocked.nextUrl });
  else chrome.tabs.update(shownRun.tabId, { active: true });
});
$('stop-btn').addEventListener('click', () => {
  stopRequested = true;
  setStatus('Stopping…');
});
$('copy-btn').addEventListener('click', (e) => copy(e.currentTarget, false));
$('copy-full-btn').addEventListener('click', (e) => copy(e.currentTarget, true));
$('clear-history-btn').addEventListener('click', async () => {
  await chrome.storage.local.remove('runs');
  renderHistory([]);
});
$('domain-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const domain = normalizeDomain($('domain-input').value);
  if (!domain) return showDomainError('Enter the full domain, like brand.com.');
  showDomainError('');
  $('domain-input').value = '';
  if (!trackedDomains.includes(domain)) await setDomains([...trackedDomains, domain]);
});

chrome.tabs.onActivated.addListener(syncQuery);
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.url || info.status === 'complete') syncQuery();
});

(async () => {
  const saved = await chrome.storage.local.get(['trackedDomains', 'runs', 'checks']);
  const stored = saved.trackedDomains || [];
  trackedDomains = stored.filter((d) => normalizeDomain(d) === d);
  const names = stored.filter((d) => !trackedDomains.includes(d));
  if (names.length) {
    showScreen('brands');
    showDomainError(`Add the full domain for: ${names.join(', ')}. A bare name matches other sites too.`);
  }
  renderDomains();

  // Up to version 2.3 each check was saved on its own.
  const runs = saved.runs || (saved.checks || []).map((c) => ({ id: c.id, checks: [{ ...c, complete: true }], pause: [30, 90] }));
  if (saved.checks) {
    await chrome.storage.local.set({ runs });
    await chrome.storage.local.remove('checks');
  }
  renderHistory(runs);

  // The panel was closed during a bulk run: offer to pick it up again.
  const [latest] = runs;
  if (latest && isBulk(latest) && !isFinished(latest)) {
    openRun(latest);
  }
  if (document.body.dataset.screen === 'home') showQueryCount();
  await syncQuery();
})();
