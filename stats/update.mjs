// Downloads finished PCAHA A and PCEHL games from Spordle (the data the game
// sheet PDFs are printed from) and saves scores, starting goalies, goals,
// penalties and lineups to stats/data.json, plus player and goalie stats for
// the web app to stats/stats.json. Besides the leagues' own schedules it picks
// up every other game the league's teams play (tournaments, exhibitions hosted
// by associations, other leagues), found by team. Run hourly by .github/workflows/stats.yml; the Google Sheet
// reads the file from GitHub.
import fs from 'node:fs';

const API = 'https://pub-api.play.spordle.com/api/sp';
const API_KEY = 'f08ed9064e3cdc382e6abb305ff543d0150fb52f'; // public, read-only key published by page.spordle.com
// Each league gets its own pair of files in stats/: data-<key>.json (raw games, for the
// Google Sheet) and stats-<key>.json (player and goalie stats, for the web app).
const LEAGUES = [
  { key: 'pcaha', name: 'PCAHA A', officeId: 786 },
  { key: 'pcehl', name: 'PCEHL', officeId: 8585 },
  { key: 'fvw', name: 'FVW C', officeId: 780 },
];
const DIR = process.env.STATS_DIR || 'stats';
const PARALLEL = 6;
// A game is only saved once it's over: not flagged live, and at least this long past its
// scheduled end (Spordle fills in scores live during a game).
const FINISHED_AFTER_MS = 30 * 60 * 1000;
// Games from the last few days are downloaded again on every run, to pick up corrections
// scorekeepers make after the game (a changed assist, a fixed goalie...).
const RECHECK_DAYS = 3;
const DATA_VERSION = 4; // bump when the saved fields change, to re-download everything once

// Penalty minutes charged to the player, matching Spordle's own PIM totals.
const PENALTY_MINUTES = { 'Minor': 2, 'Double Minor': 4, 'Major': 5, 'Misconduct': 10, 'Game Misconduct': 10,
  'Gross Misconduct': 10, 'Match': 5, 'Penalty Shot': 0 };

// Row layouts (the Google Sheet uses the same columns):
// game: [Game ID, Date, Division, Schedule, Stage, Home Team, Home Score, Home Starting Goalie,
//        Away Team, Away Score, Away Starting Goalie, Notes]
// goal: [Game ID, Date, Division, Schedule, Stage, Team, Goal Scorer, Primary Assist,
//        Secondary Assist, Period, Time, Type]
// penalty: [Game ID, Date, Division, Schedule, Stage, Team, Player, Infraction, Penalty, Minutes, Period, Time]
// lineups: { "<Game ID>": [[Team, Player, Position], ...] } – everyone who dressed
// teams: names of the league's own teams (stats are only kept for these)
//
// Stage, used to filter stats: Regular season, Placement, Exhibition, Playoffs,
// Tournament (league or outside tournaments), Other (any other outside game).
function stageOf(schedule, outside) {
  const type = (schedule && schedule.type) || '';
  if (type === 'Tournament' || (outside && /tournament|classic|cup|showdown|jamboree/i.test(schedule && schedule.name || ''))) return 'Tournament';
  if (outside) return 'Other';
  if (type === 'League') return 'Regular season';
  if (/playoff/i.test(type)) return 'Playoffs';
  return type || 'Other';
}
// Lineups also list team staff (Head Coach, Assistant Coach, Manager, Safety Person...);
// only these positions are players.
const PLAYER_POSITIONS = ['F', 'D', 'G', 'C', 'LW', 'RW', 'W'];
const isPlayer = pos => String(pos || '').split('/').some(x => PLAYER_POSITIONS.includes(x.trim()));
const titleCase = s => String(s || '').toLowerCase().replace(/(^|[\s\-'&(])([a-z])/g, (m, p, c) => p + c.toUpperCase())
  .replace(/\b(Mha|Aa|Viaha|Omaha|U\d+)\b/gi, m => m.toUpperCase());

async function api(path, filter) {
  let url = API + path;
  if (filter) url += (path.includes('?') ? '&' : '?') + 'filter=' + encodeURIComponent(JSON.stringify(filter));
  let last = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { Authorization: 'API-Key ' + API_KEY, Accept: 'application/json' } });
      if (res.ok) return await res.json();
      last = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
    } catch (e) { last = String(e); }
    await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
  }
  throw new Error(`Spordle request failed: ${path} (${last})`);
}

async function inPool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

const teamLabel = t => t ? (t.shortName || t.name) : 'TBA';
const elapsed = t => t ? (parseInt(t.period, 10) || 9) * 10000 + (t.elapsedMinutes || 0) * 60 + (t.elapsedSeconds || 0) : 0;
const clock = t => `${t.minutes}:${String(t.seconds || 0).padStart(2, '0')}`;
function person(name) {
  if (!name || /^\s*unknown\s*$/i.test(name)) return ''; // out-of-district teams sometimes list players as "Unknown"
  return String(name).trim().replace(/\s+/g, ' ').toLowerCase()
    .replace(/(^|[\s\-'’])([a-z])/g, (m, p, c) => p + c.toUpperCase())
    .replace(/\bMc([a-z])/g, (m, c) => 'Mc' + c.toUpperCase());
}

function buildGame(g, box, lineups) {
  const teamName = id => id === g.homeTeamId ? teamLabel(g.homeTeam) : id === g.awayTeamId ? teamLabel(g.awayTeam) : String(id);
  const notes = [];
  // Starting goalie: the one marked "S"; if none is marked and only one goalie dressed, assume it's that one.
  const starter = teamId => {
    const goalies = (lineups[teamId] || []).filter(p => (p.positions || []).includes('G'));
    const s = goalies.find(p => p.isStarter) || (goalies.length === 1 ? goalies[0] : null);
    if (!s) notes.push(goalies.length ? `${teamName(teamId)}: ${goalies.length} goalies, none marked as starter`
      : `${teamName(teamId)}: no goalie listed`);
    return s ? person(s.participant && s.participant.fullName) : '';
  };
  const homeGoalie = starter(g.homeTeamId);
  const awayGoalie = starter(g.awayTeamId);
  const homeScore = g.score[g.homeTeamId], awayScore = g.score[g.awayTeamId];

  const counted = {};
  const goalRows = (box.goals || []).slice().sort((a, b) => elapsed(a.gameTime) - elapsed(b.gameTime)).map(x => {
    counted[x.teamId] = (counted[x.teamId] || 0) + 1;
    const a = x.assists || [];
    const type = [x.isPowerplay && 'PP', x.isShorthanded && 'SH', x.isEmptyNet && 'EN', x.isPenaltyShot && 'PS', x.isOwnGoal && 'Own goal']
      .filter(Boolean).join(' ');
    return [g.id, g.date, g._division, g._schedule, g._stage, teamName(x.teamId),
      person(x.participant && x.participant.fullName), person(a[0] && a[0].fullName), person(a[1] && a[1].fullName),
      x.gameTime ? String(x.gameTime.period) : '', x.gameTime ? clock(x.gameTime) : '', type];
  });
  if ((counted[g.homeTeamId] || 0) !== homeScore || (counted[g.awayTeamId] || 0) !== awayScore)
    notes.push(`Goal list (${counted[g.awayTeamId] || 0}-${counted[g.homeTeamId] || 0}) doesn't match final score (${awayScore}-${homeScore})`);
  if ((box.shootout || []).length) notes.push('Decided by shootout');

  const penaltyRows = (box.penalties || []).slice().sort((a, b) => elapsed(a.gameTime) - elapsed(b.gameTime)).map(x => {
    const kind = (x.duration && x.duration.name) || '';
    let minutes = x.isBenchPenalty ? 0 : PENALTY_MINUTES[kind];
    if (minutes === undefined) { minutes = 0; notes.push(`Unknown penalty type "${kind}" counted as 0 minutes`); }
    return [g.id, g.date, g._division, g._schedule, g._stage, teamName(x.teamId),
      person(x.participant && x.participant.fullName), x.infraction || '',
      kind + (x.isBenchPenalty ? ' (bench, served)' : ''), minutes,
      x.gameTime ? String(x.gameTime.period) : '', x.gameTime ? clock(x.gameTime) : ''];
  });

  const lineupRows = [];
  for (const teamId of [g.homeTeamId, g.awayTeamId]) {
    for (const p of lineups[teamId] || []) {
      if (p.isReleased || p.suspension) continue; // not playing this game
      if (!isPlayer((p.positions || []).join('/'))) continue; // team staff
      const name = person(p.participant && p.participant.fullName);
      if (name) lineupRows.push([teamName(teamId), name, (p.positions || []).join('/')]);
    }
  }

  return {
    gameRow: [g.id, g.date, g._division, g._schedule, g._stage, teamLabel(g.homeTeam), homeScore, homeGoalie,
      teamLabel(g.awayTeam), awayScore, awayGoalie, notes.join('; ')],
    goalRows,
    penaltyRows,
    lineupRows,
  };
}

async function updateLeague(lg, prev) {
  const seasons = await api(`/seasons?officeId=${lg.officeId}`);
  const season = (seasons.find(s => s.isCurrent) || seasons[0]).seasonId;
  if (!prev || prev.season !== season || prev.version !== DATA_VERSION)
    prev = { games: [], goals: [], penalties: [], lineups: {} }; // new season or new fields: start fresh

  const divisions = {};
  (await api(`/categories?officeId=${lg.officeId}&seasonId=${season}`)).forEach(c => divisions[c.id] = c.name);
  const schedules = await api(`/schedules?officeId=${lg.officeId}&seasonId=${season}`);
  let games = [];
  for (const s of schedules) {
    const list = await api('/games', { where: { scheduleId: { inq: [s.id] } }, include: ['homeTeam', 'awayTeam'], order: ['startTime ASC'] });
    list.forEach(g => { g._schedule = s.name; g._stage = stageOf(s, false); g._type = s.type; g._division = divisions[g.categoryId] || g.division || ''; });
    games = games.concat(list);
  }

  // The league's own teams: everyone in its League/Placement schedules (its tournament
  // schedules include visiting teams). Early in the season, fall back to non-tournament schedules.
  const memberIds = new Map();
  const collect = list => list.forEach(g => [g.homeTeam, g.awayTeam].forEach(t => {
    if (t && t.id && !/^tba$|non-district/i.test(t.name || '')) memberIds.set(t.id, t);
  }));
  collect(games.filter(g => g._type === 'League' || g._type === 'Placement'));
  if (!memberIds.size) collect(games.filter(g => g._type !== 'Tournament'));

  // Every other game those teams play this season, wherever it was scheduled.
  const leagueSchedules = new Set(schedules.map(s => s.id));
  const ids = [...memberIds.keys()];
  const outside = new Map();
  for (let i = 0; i < ids.length; i += 40) {
    const part = ids.slice(i, i + 40);
    const list = await api('/games', { where: { and: [{ seasonId: season }, { or: [{ homeTeamId: { inq: part } }, { awayTeamId: { inq: part } }] }] }, include: ['homeTeam', 'awayTeam'] });
    list.forEach(g => { if (!leagueSchedules.has(g.scheduleId)) outside.set(g.id, g); });
  }
  if (outside.size) {
    const hostIds = [...new Set([...outside.values()].map(g => g.officeId))];
    const hosts = {};
    (await api('/offices', { where: { id: { inq: hostIds } } })).forEach(o => hosts[o.id] = o);
    const hostSchedules = {};
    await inPool(hostIds, PARALLEL, async id => {
      try { (await api(`/schedules?officeId=${id}&seasonId=${season}`)).forEach(s => hostSchedules[s.id] = s); } catch (e) { /* name unknown */ }
    });
    for (const g of outside.values()) {
      const s = hostSchedules[g.scheduleId];
      const host = hosts[g.officeId] ? titleCase(hosts[g.officeId].name) : 'Other';
      const ours = memberIds.has(g.homeTeamId) ? g.homeTeam : g.awayTeam; // the division is our team's
      g._schedule = s ? `${s.name.trim()} (${host})` : host;
      g._stage = stageOf(s || { name: host, type: hosts[g.officeId] && hosts[g.officeId].type }, true);
      g._division = divisions[ours && ours.categoryId] || divisions[g.categoryId] || (ours && ours.division) || g.division || '';
      games.push(g);
    }
  }

  const now = Date.now();
  const hasScore = g => g.score && Object.keys(g.score).length === 2;
  const endOf = g => new Date(g.endTime || new Date(g.startTime).getTime() + 2 * 3600e3).getTime();
  const played = games.filter(g => g.status === 'Active' && hasScore(g) && !g.isLive && endOf(g) + FINISHED_AFTER_MS < now);
  const pending = games // league games only; outside hosts don't always enter scores
    .filter(g => g._type && g.status === 'Active' && !hasScore(g) && new Date(g.startTime).getTime() < now - 2 * 864e5)
    .map(g => [g.id, g.date, g._division, `${teamLabel(g.awayTeam)} @ ${teamLabel(g.homeTeam)}`]);

  const saved = new Map(prev.games.map(r => [r[0], r]));
  const todo = played.filter(g => {
    const r = saved.get(g.id);
    if (!r) return true;                                                                 // new game
    if (r[6] !== g.score[g.homeTeamId] || r[9] !== g.score[g.awayTeamId]) return true;   // score changed, e.g. saved mid-game
    return new Date(g.startTime).getTime() > now - RECHECK_DAYS * 864e5;                 // recent: check for corrections
  });
  const built = await inPool(todo, PARALLEL, async g => {
    try {
      const [box, lineups] = await Promise.all([api(`/games/${g.id}/boxScore`), api(`/games/${g.id}/lineups`)]);
      return buildGame(g, box, lineups);
    } catch (e) { console.warn(`  skipped game ${g.id}: ${e.message}`); return null; } // retried next run
  });

  const order = (a, b) => String(a[1]).localeCompare(String(b[1])) || a[0] - b[0];
  const added = built.filter(Boolean);
  const redone = new Set(added.map(x => x.gameRow[0])); // replaces whatever was saved for these games
  const keep = r => !redone.has(r[0]);
  const lineups = {};
  for (const id in prev.lineups) lineups[id] = prev.lineups[id].filter(r => isPlayer(r[2])); // drops staff saved by older versions
  added.forEach(x => { lineups[x.gameRow[0]] = x.lineupRows; });
  const out = {
    version: DATA_VERSION,
    season,
    games: prev.games.filter(keep).concat(added.map(x => x.gameRow)).sort(order),
    goals: prev.goals.filter(keep).concat(added.flatMap(x => x.goalRows)).sort(order), // stable sort keeps goals in game order
    penalties: prev.penalties.filter(keep).concat(added.flatMap(x => x.penaltyRows)).sort(order),
    lineups,
    pending,
    teams: [...memberIds.values()].map(teamLabel).sort(),
  };
  console.log(`${lg.name} ${season}: ${memberIds.size} teams, ${outside.size} games outside the league's schedules, ` +
    `${played.length} finished games, ${added.filter(x => !saved.has(x.gameRow[0])).length} new, ` +
    `${added.filter(x => saved.has(x.gameRow[0])).length} re-checked, ${out.games.length} saved, ${pending.length} waiting for a score`);
  out.revs = gameRevisions(out);
  return out;
}

/**
 * A short fingerprint of everything saved for each game. The Google Sheet compares
 * these to spot games whose data changed, and replaces just those games' rows.
 */
function gameRevisions(lg) {
  const parts = {};
  const add = (id, x) => (parts[id] = parts[id] || []).push(x);
  lg.games.forEach(r => add(r[0], r));
  lg.goals.forEach(r => add(r[0], r));
  lg.penalties.forEach(r => add(r[0], r));
  for (const id in lg.lineups) add(id, lg.lineups[id]);
  const revs = {};
  for (const r of lg.games) {
    const s = JSON.stringify(parts[r[0]]);
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    revs[r[0]] = h.toString(36);
  }
  return revs;
}

// ---------- stats for the web app (same rules as the Google Sheet) ----------
// Rows are per stage so the app can filter by stage and add them up:
//   players: [Player, Team, Division, Stage, GP, G, A, PTS, PIM]
//   goalies: [Goalie, Team, Division, Stage, GP, W, L, T, GA, SO]   (GAA = GA / GP, worked out in the app)
const STATS_VERSION = 3;
//   players (v3): [Player, Team, Division, Stage, GP, G, A, PTS, PIM, PPG, PPA, SHG, SHA]
//   teams:        [Team, Division, Stage, GP, PPG, PPO, PPGA, TSH]
//     PPO = power-play opportunities, TSH = times shorthanded, PPGA = power-play goals against.
const key = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

// Empty-net goals scored against each team, by game: "<game>|<scoring team>" -> count.
function emptyNetGoals(goals) {
  const en = {};
  for (const r of goals) if (/\bEN\b/.test(String(r[11]))) { const k = r[0] + '|' + r[5]; en[k] = (en[k] || 0) + 1; }
  return en;
}

// W/L/T come from the final score. Goals against (and so GAA and shutouts) leave out
// empty-net goals, since the goalie wasn't in net for them.
function goalieStats(lg, members) {
  const en = emptyNetGoals(lg.goals);
  const by = {};
  const add = (id, name, team, div, stage, gf, ga, opponent) => {
    if (!name || !members.has(team)) return;
    const k = key(name) + '|' + team + '|' + stage;
    const s = by[k] || (by[k] = [name, team, div, stage, 0, 0, 0, 0, 0, 0]);
    const charged = Math.max(0, ga - (en[id + '|' + opponent] || 0));
    s[4]++; s[8] += charged;
    if (gf > ga) s[5]++; else if (gf < ga) s[6]++; else s[7]++;
    if (charged === 0) s[9]++;
  };
  for (const r of lg.games) {
    add(r[0], r[7], r[5], r[2], r[4], r[6], r[9], r[8]);
    add(r[0], r[10], r[8], r[2], r[4], r[9], r[6], r[5]);
  }
  return Object.values(by);
}

function playerStats(lg, members) {
  const info = {};
  lg.games.forEach(r => info[r[0]] = r);
  const isGoalie = pos => String(pos || '').split('/').some(x => x.trim() === 'G');
  const by = {};
  const get = (name, team, div, stage) => {
    const k = key(name) + '|' + team + '|' + stage;
    return by[k] || (by[k] = { row: [name, team, div, stage, 0, 0, 0, 0, 0, 0, 0, 0, 0], skated: false });
  };
  // A game where someone is listed as a goalie (starter or backup) is a goalie game:
  // it doesn't count toward their player stats. Goalie stats come from starts only.
  const inNet = new Set();   // "<game>|<name>|<team>"
  const dressed = new Set(); // "<name>|<team>": dressed as a skater at least once
  for (const id in lg.lineups) {
    const g = info[id];
    if (!g) continue;
    for (const [team, name, pos] of lg.lineups[id]) {
      if (!isPlayer(pos)) continue; // team staff
      if (isGoalie(pos)) { inNet.add(id + '|' + key(name) + '|' + team); continue; }
      const s = get(name, team, g[2], g[4]);
      s.row[4]++;
      s.skated = true;
      dressed.add(key(name) + '|' + team);
    }
  }
  const credit = (r, name) => name && !inNet.has(r[0] + '|' + key(name) + '|' + r[5]);
  for (const r of lg.goals) {
    if (String(r[11]).includes('Own goal')) continue;
    const pp = /\bPP\b/.test(String(r[11])), sh = /\bSH\b/.test(String(r[11]));
    if (credit(r, r[6])) { const s = get(r[6], r[5], r[2], r[4]).row; s[5]++; if (pp) s[9]++; if (sh) s[11]++; }
    for (const a of [r[7], r[8]]) if (credit(r, a)) { const s = get(a, r[5], r[2], r[4]).row; s[6]++; if (pp) s[10]++; if (sh) s[12]++; }
  }
  for (const r of lg.penalties) if (credit(r, r[6])) get(r[6], r[5], r[2], r[4]).row[8] += Number(r[9]) || 0;
  // A penalty alone only counts for someone who dressed as a skater (not a coach's bench penalty).
  return Object.values(by)
    .filter(s => members.has(s.row[1]) && (s.skated || s.row[5] || s.row[6] || (s.row[8] && dressed.has(key(s.row[0]) + '|' + s.row[1]))))
    .map(s => { s.row[7] = s.row[5] + s.row[6]; return s.row; });
}

/**
 * Power play / penalty kill by team. A power-play opportunity is a minor, double minor,
 * major or match penalty (including bench minors) that isn't cancelled out by a
 * penalty to the other team at the same moment (coincidental penalties).
 * Misconducts and penalty shots don't give a power play.
 */
const PP_PENALTIES = ['Minor', 'Double Minor', 'Major', 'Match'];
function powerPlayChances(penalties, games) {
  const teamsOf = {};
  games.forEach(g => teamsOf[g[0]] = [g[5], g[8]]);
  const at = {}; // "<game>|<period>|<time>" -> { team: count }
  for (const r of penalties) {
    const kind = String(r[8]).replace(/\s*\(bench.*$/, '');
    if (!PP_PENALTIES.includes(kind) || !teamsOf[r[0]]) continue;
    const k = r[0] + '|' + r[10] + '|' + r[11];
    const t = at[k] || (at[k] = { game: r[0], n: {} });
    t.n[r[5]] = (t.n[r[5]] || 0) + 1;
  }
  const chances = {}; // "<game>|<team on the power play>" -> count
  for (const k in at) {
    const { game, n } = at[k];
    const [home, away] = teamsOf[game];
    const net = (n[home] || 0) - (n[away] || 0); // >0: away team on the power play
    const team = net > 0 ? away : home;
    if (net) chances[game + '|' + team] = (chances[game + '|' + team] || 0) + Math.abs(net);
  }
  return chances;
}

function teamStats(lg, members) {
  const chances = powerPlayChances(lg.penalties || [], lg.games);
  const ppGoals = {};
  for (const r of lg.goals) if (/\bPP\b/.test(String(r[11]))) ppGoals[r[0] + '|' + r[5]] = (ppGoals[r[0] + '|' + r[5]] || 0) + 1;
  const by = {};
  const add = (g, team, opp) => {
    if (!members.has(team)) return;
    const k = team + '|' + g[4];
    const s = by[k] || (by[k] = [team, g[2], g[4], 0, 0, 0, 0, 0]);
    s[3]++;
    s[4] += ppGoals[g[0] + '|' + team] || 0;
    s[5] += chances[g[0] + '|' + team] || 0;
    s[6] += ppGoals[g[0] + '|' + opp] || 0;
    s[7] += chances[g[0] + '|' + opp] || 0;
  };
  for (const g of lg.games) { add(g, g[5], g[8]); add(g, g[8], g[5]); }
  return Object.values(by);
}

// ---------- main ----------
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const legacy = readJson(`${DIR}/data.json`); // single file used by earlier versions
let failed = false;
for (const lg of LEAGUES) {
  const dataFile = `${DIR}/data-${lg.key}.json`, statsFile = `${DIR}/stats-${lg.key}.json`;
  const saved = readJson(dataFile);
  const prev = saved ? saved.league : legacy && legacy.leagues && legacy.leagues[lg.name];
  let league;
  try {
    league = await updateLeague(lg, prev);
  } catch (e) {
    console.error(`${lg.name}: update failed, keeping the saved data (${e.message})`);
    failed = true;
    continue;
  }
  const updated = new Date().toISOString();
  // Only rewrite files when something changed, so the workflow doesn't commit every hour.
  const changed = !saved || JSON.stringify(league) !== JSON.stringify(saved.league);
  if (changed) {
    fs.writeFileSync(dataFile, JSON.stringify({ updated, name: lg.name, league }));
    console.log('  saved ' + dataFile);
  }
  const oldStats = readJson(statsFile);
  if (changed || !oldStats || oldStats.version !== STATS_VERSION) {
    const members = new Set(league.teams || []);
    const stats = { version: STATS_VERSION, updated, leagues: {
      [lg.name]: { players: playerStats(league, members), goalies: goalieStats(league, members), teams: teamStats(league, members) } } };
    fs.writeFileSync(statsFile, JSON.stringify(stats));
    console.log('  saved ' + statsFile);
  }
}
// The old combined files are replaced by the per-league ones.
if (!failed) for (const f of ['data.json', 'stats.json']) if (fs.existsSync(`${DIR}/${f}`)) { fs.unlinkSync(`${DIR}/${f}`); console.log(`removed ${DIR}/${f}`); }
