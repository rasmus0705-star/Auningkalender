// Fælles tilstand og dataindlæsning (med offline-reserve).
import { decorate, dayKey, addDays } from './util.js';

export const S = {
  api: null,
  demo: false,
  stam: { kategorier: [], maalgrupper: [], omraader: [], steder: [] },
  user: null,        // { id, email, anonym }
  rolle: null,       // 'moderator' | 'admin' | null
  events: [],
  offline: false,
  filter: { periode: 'alle', kat: new Set(), maalgruppe: '', omraade: '', gratis: false, mine: false, q: '' },
  favs: new Set(læs('kk_favs', [])),
};

function læs(nøgle, standard) { try { return JSON.parse(localStorage.getItem(nøgle)) ?? standard; } catch { return standard; } }
function gem(nøgle, v) { try { localStorage.setItem(nøgle, JSON.stringify(v)); } catch { /* fuld lagring el. privat tilstand */ } }

// Rettelinks til arrangementer, man selv har sendt ind fra denne enhed
export const hentRet = (id) => (læs('kk_ret', {}) || {})[id] || null;
export function gemRet(id, token) { const m = læs('kk_ret', {}) || {}; m[id] = token; gem('kk_ret', m); }
export const rettelinkUrl = (token) => `${location.origin}${location.pathname}#/rettelse/${token}`;

export function toggleFav(id) {
  if (S.favs.has(id)) S.favs.delete(id); else S.favs.add(id);
  gem('kk_favs', [...S.favs]);
  try { S.onFav?.(); } catch { /* push er valgfri */ }
  return S.favs.has(id);
}

export async function opdaterRolle() {
  try { S.rolle = S.user && !S.user.anonym ? await S.api.minRolle() : null; } catch { S.rolle = null; }
  return S.rolle;
}

export const kat = (slug) => S.stam.kategorier.find((k) => k.slug === slug) || { slug, navn: slug || 'Andet', farve: '#6b7280', ikon: '📅' };
export const maalgruppeNavn = (slug) => S.stam.maalgrupper.find((m) => m.slug === slug)?.navn || slug;
export const omraadeNavn = (slug) => S.stam.omraader.find((o) => o.slug === slug)?.navn || '';
export const stedById = (id) => S.stam.steder.find((s) => s.id === id);

async function hentBorgerforeningen() {
  if (S.demo) return [];
  // GitHub Pages kan springe publiceringen over ved commits fra GITHUB_TOKEN.
  const live = 'https://raw.githubusercontent.com/rasmus0705-star/Auningkalender/main/borgerforeningen.json';
  for (const url of [live, './borgerforeningen.json']) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) continue;
      const rows = await r.json();
      if (!Array.isArray(rows) || !rows.length) continue;
      if (url === live) gem('kk_borgerforeningen', rows);
      return url === live ? rows : læs('kk_borgerforeningen', rows);
    } catch { /* prøv seneste hentede kopi */ }
  }
  return læs('kk_borgerforeningen', []);
}

function medBorgerforeningen(lokale, eksterne) {
  const nøgle = (e) => {
    const titel = e.titel.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return `${titel}|${new Date(e.start_ts).getTime()}`;
  };
  const kilde = new Map(eksterne.map((e) => [nøgle(e), e]));
  const rækker = lokale.map((e) => {
    const match = kilde.get(nøgle(e));
    if (!match) return e;
    kilde.delete(nøgle(e));
    return {
      ...e, kilde_url: match.kilde_url,
      beskrivelse: match.beskrivelse || e.beskrivelse,
      billede_url: match.billede_url || e.billede_url,
      pris_tekst: match.pris_tekst || e.pris_tekst,
      status: match.status === 'aflyst' ? 'aflyst' : e.status,
    };
  });
  return [...rækker, ...kilde.values()].sort((a, b) => new Date(a.start_ts) - new Date(b.start_ts));
}

export async function indlaesStamdata() {
  try {
    S.stam = await S.api.hentStamdata();
    gem('kk_stam', S.stam);
  } catch (e) {
    const c = læs('kk_stam', null);
    if (!c) throw e;
    S.stam = c;
  }
}

export async function indlaesEvents() {
  const eksterne = hentBorgerforeningen();
  let rows;
  try {
    rows = await S.api.hentEvents();
    S.offline = false;
    gem('kk_events', rows);
  } catch (e) {
    rows = læs('kk_events', null);
    if (!rows && !(await eksterne).length) throw e;
    S.offline = true;
  }
  S.events = medBorgerforeningen(rows || [], await eksterne).map(decorate);
  return S.events;
}

// ---------- Filtrering ----------
export function periodeInterval(periode, nu = new Date()) {
  const idag = dayKey(nu);
  const dow = ((new Date(`${idag}T12:00:00Z`).getUTCDay()) + 6) % 7; // 0 = man
  switch (periode) {
    case 'idag': return [idag, idag];
    case 'weekend': {
      if (dow === 6) return [idag, idag];
      const lør = addDays(idag, 5 - dow);
      return [lør, addDays(lør, 1)];
    }
    case 'uge': return [idag, addDays(idag, 6)];
    case 'maaned': { const [y, m] = idag.split('-').map(Number); return [idag, new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)]; }
    default: return [idag, '9999-12-31'];
  }
}

export async function sikrData(force = false) {
  if (force || !S.hentetTid || Date.now() - S.hentetTid > 60000) {
    await indlaesEvents();
    S.hentetTid = Date.now();
  }
}

// historik = true: ingen periode- og "er det slut"-filtre (bruges af kalenderen)
export function filtrer(events, f = S.filter, nu = new Date(), historik = false) {
  const [fra, til] = periodeInterval(f.periode, nu);
  const q = f.q.trim().toLowerCase();
  return events.filter((e) => {
    if (!historik) {
      if (e._slutDag < fra || e._startDag > til) return false;
      if (e._slutEff < nu) return false;
    }
    if (f.kat.size && ![e.kategori, ...(e.kategorier || [])].some((k) => f.kat.has(k))) return false;
    if (f.maalgruppe && e.maalgruppe !== f.maalgruppe && e.maalgruppe !== 'alle') return false;
    if (f.omraade && e.omraade !== f.omraade) return false;
    if (f.gratis && !/^(gratis|fri|0)/i.test(e.pris_tekst || 'gratis')) return false;
    if (f.mine && !S.favs.has(e.id)) return false;
    if (q && !`${e.titel} ${e.beskrivelse || ''} ${e.sted_navn || ''} ${e.arrangoer}`.toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => a._start - b._start);
}
