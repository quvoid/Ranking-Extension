// Injected into a Google results page. Adds window.__serp with:
//   readFirst()  reads the results on the page itself
//   addPage()    loads the next results page, appends it below, and reads it
// so that every result ends up on one long page, numbered with its rank.
//
// Both return { blocked, query, start, nextUrl, results: [{ title, link, url, host }] }
//
// `url` is null when Google hides the destination behind an encrypted
// google.com/goto link (`link` always holds the raw href). `host` then comes
// from the address printed above the result title.

(() => {
  const isGoogle = (host) => /(^|\.)google\.(com|co\.[a-z]{2}|[a-z]{2})$/.test(host);

  // Real destination of a link, or null if Google has encrypted it.
  function destination(href) {
    let url;
    try {
      url = new URL(href);
    } catch {
      return null;
    }
    if (isGoogle(url.hostname) && ['/goto', '/url'].includes(url.pathname)) {
      const target = url.searchParams.get('q') || url.searchParams.get('url') || '';
      return /^https?:\/\//.test(target) ? target : null;
    }
    return /^https?:$/.test(url.protocol) ? url.href : null;
  }

  // "https://www.example.com › blog › post" -> "www.example.com"
  // Some sites print "6.2K views · 1 year ago" there instead: null.
  function printedHost(anchor) {
    const cite = (anchor.closest('.yuRUbf') || anchor).querySelector('cite');
    const first = (cite?.textContent || '').split('›')[0].trim();
    const match = first.match(/^(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]+)(?:[/:\s]|$)/u);
    return match ? match[1].toLowerCase() : null;
  }

  // Ads, "People also ask", carousels and AI Overview are not organic ranks.
  const NOT_ORGANIC = [
    '#tads',
    '#tadsb',
    '[data-text-ad]',
    '.uEierd',
    '.commercial-unit-desktop-top',
    '.pla-unit',
    'g-scrolling-carousel',
    '[data-initq]',
    '.related-question-pair',
    'video-voyager',
    '.M8OgIe',
  ].join(',');

  // .LC20lb is the title of every organic result. A standalone video result has
  // no .yuRUbf wrapper but still takes up a position.
  // Reads the organic results of a results page in the order they are shown,
  // and marks each title with its rank for the numbers drawn by showRanks().
  function parse(doc, pageUrl, firstRank) {
    const params = new URL(pageUrl).searchParams;
    const root = doc.querySelector('#rso') || doc.querySelector('#search');
    const page = {
      // A CAPTCHA page or "Sign in to continue" has no results area.
      blocked: !root || Boolean(doc.querySelector('#captcha-form')),
      query: params.get('q') || '',
      start: parseInt(params.get('start') || '0', 10),
      nextUrl: doc.querySelector('a#pnnext')?.href || null,
      results: [],
    };
    if (page.blocked) return page;

    // .LC20lb is the title of every organic result. A standalone video result
    // has no .yuRUbf wrapper but still takes up a position.
    let headings = root.querySelectorAll('a h3.LC20lb, .yuRUbf a h3');
    if (!headings.length) headings = root.querySelectorAll('.g a h3');

    const seen = new Set();
    for (const h3 of headings) {
      const anchor = h3.closest('a');
      const link = anchor.href;
      if (!link || seen.has(link) || anchor.closest(NOT_ORGANIC) || link.includes('/aclk?')) continue;
      seen.add(link);
      h3.dataset.serpRank = firstRank + page.results.length;

      const url = destination(link);
      page.results.push({
        title: h3.textContent.trim(),
        link,
        url,
        host: url ? new URL(url).hostname.toLowerCase() : printedHost(anchor),
      });
    }
    return page;
  }

  // Drawn with CSS so the numbers never become part of the title text.
  function showRanks() {
    if (document.querySelector('#serp-rank-style')) return;
    const style = document.createElement('style');
    style.id = 'serp-rank-style';
    style.textContent = `h3[data-serp-rank]::before {
      content: attr(data-serp-rank);
      display: inline-block;
      min-width: 28px;
      margin-right: 8px;
      padding: 0 6px;
      border-radius: 6px;
      border: 1px solid #6b6b6b;
      background: #000;
      color: #fff;
      font: 700 14px/22px sans-serif;
      text-align: center;
      vertical-align: middle;
    }`;
    document.head.append(style);
  }

  function divider(text) {
    const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText =
      'margin:24px 0 16px;padding:8px 0;border-top:1px solid #7d7d7d;color:#7d7d7d;font:600 13px sans-serif';
    return el;
  }

  window.__serp = {
    // Google can render results slightly after the load event, so retry briefly.
    async readFirst(checkId) {
      let page;
      for (let attempt = 0; attempt < 10; attempt++) {
        page = parse(document, location.href, 1);
        if (page.results.length || document.querySelector('#captcha-form')) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      const root = document.querySelector('#rso');
      if (root) root.dataset.serpCheck = checkId;
      showRanks();
      return page;
    },

    // Null if this tab no longer shows the page the check started on.
    async addPage(checkId, url, pageNumber, firstRank) {
      const root = document.querySelector('#rso');
      if (root?.dataset.serpCheck !== checkId) return null;

      let page;
      let doc;
      try {
        const response = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(20000) });
        doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        page = parse(doc, url, firstRank);
        page.blocked ||= !response.ok;
      } catch {
        return { blocked: true, results: [] };
      }
      if (page.blocked || !page.results.length) return page;

      const lastRank = firstRank + page.results.length - 1;
      root.append(
        divider(`Google page ${pageNumber}: ranks ${firstRank} to ${lastRank}`),
        ...(doc.querySelector('#rso') || doc.querySelector('#search')).childNodes
      );
      return page;
    },
  };
})();
