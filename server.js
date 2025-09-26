// server.js
require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { Hand } = require('pokersolver');
const { stringify } = require('csv-stringify/sync');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

/* Utilities */
function allCards() {
  const ranks = ['2','3','4','5','6','7','8','9','T','J','Q','K','A'];
  const suits = ['s','h','d','c'];
  const arr = [];
  for (const r of ranks) for (const s of suits) arr.push(r+s);
  return arr;
}
function deckMinus(used) {
  const full = allCards();
  return full.filter(c => !used.includes(c));
}

/* Monte Carlo */
function runMonteCarlo(players, community, trials=1500) {
  const used = [];
  players.forEach(p => (p.hole || []).forEach(c => used.push(c)));
  (community || []).forEach(c => used.push(c));
  const deck = deckMinus(used);
  const alive = players.filter(p => !p.folded);
  const stats = {};
  players.forEach(p => stats[p.id] = {wins:0, ties:0, trials:0});
  for (let t=0; t<trials; t++) {
    const missing = 5 - (community || []).length;
    const deckCopy = deck.slice();
    const drawn = [];
    for (let i=0;i<missing;i++){
      const idx = Math.floor(Math.random()*deckCopy.length);
      drawn.push(deckCopy.splice(idx,1)[0]);
    }
    const fullCommunity = (community || []).concat(drawn);
    const solutions = alive.map(p => ({id: p.id, hand: Hand.solve([...(p.hole||[]), ...fullCommunity])}));
    const winnerHands = Hand.winners(solutions.map(s => s.hand));
    const winnerIds = solutions.filter(s => winnerHands.includes(s.hand)).map(s => s.id);
    if (winnerIds.length === 1) {
      stats[winnerIds[0]].wins += 1;
    } else {
      winnerIds.forEach(id => stats[id].ties += 1);
    }
    alive.forEach(p => stats[p.id].trials += 1);
  }
  const equities = {};
  players.forEach(p => {
    const s = stats[p.id] || {wins:0,ties:0,trials:0};
    const winPct = s.trials ? +( (s.wins / s.trials) * 100 ).toFixed(2) : 0;
    const tiePct = s.trials ? +( (s.ties / s.trials) * 100 ).toFixed(2) : 0;
    equities[p.id] = { winPct, tiePct, trials: s.trials };
  });
  return equities;
}

/* CSV builder with WinPctAsDealer */
function buildCsvForMatch(g) {
  const header = [
    'Player','Games','WinPct','WinPctAsDealer','FoldPct',
    'Fold_Preflop','Fold_Flop','Fold_Turn','Fold_River',
    'Percent_Best_Hole','Percent_Worst_Hole'
  ];
  const rows = g.players.map((p, idx) => {
    const pid = p.id;
    const stats = g.matchStats?.[pid] || {
      gamesPlayed:0, wins:0, ties:0, foldCounts:{preflop:0,flop:0,turn:0,river:0},
      timesBestHole:0, timesWorstHole:0, winsAsDealer:0
    };
    const games = stats.gamesPlayed || 0;
    const winPct = games ? +((stats.wins / games) * 100).toFixed(2) : 0;
    const winsAsDealer = stats.winsAsDealer || 0;
    const winPctAsDealer = games ? +((winsAsDealer / games) * 100).toFixed(2) : 0;
    const totalFolds = (stats.foldCounts?.preflop||0) + (stats.foldCounts?.flop||0) + (stats.foldCounts?.turn||0) + (stats.foldCounts?.river||0);
    const foldPct = games ? +((totalFolds / (games*1)) * 100).toFixed(2) : 0;
    const pctBest = games ? +((stats.timesBestHole / games) * 100).toFixed(2) : 0;
    const pctWorst = games ? +((stats.timesWorstHole / games) * 100).toFixed(2) : 0;
    return [
      p.name || pid,
      games,
      winPct,
      winPctAsDealer,
      foldPct,
      stats.foldCounts?.preflop||0,
      stats.foldCounts?.flop||0,
      stats.foldCounts?.turn||0,
      stats.foldCounts?.river||0,
      pctBest,
      pctWorst
    ];
  });
  return stringify([header, ...rows]);
}

/* In-memory games */
const games = {};

/* helpers */
function buttonInfo(g) {
  if (!g || !g.players || g.players.length === 0) return { index: -1, playerId: null, name: null };
  const idx = ((g.currentButton || 0) % g.players.length + g.players.length) % g.players.length;
  return { index: idx, playerId: g.players[idx].id, name: g.players[idx].name };
}
function publicGameView(g, requesterId) {
  return {
    id: g.id,
    players: g.players.map((p, idx) => ({
      id: p.id, name: p.name, folded: p.folded, isYou: p.id === requesterId, joinOrder: idx
    })),
    // community is public now for everyone
    community: g.community || [],
    round: g.round || 0,
    equities: g.revealed ? g.equities : {},
    equitiesHistory: g.revealed ? g.equitiesHistory : [],
    revealed: !!g.revealed,
    button: buttonInfo(g)
  };
}

/* API */

// create game
app.post('/games', (req, res) => {
  const id = Math.random().toString(36).slice(2,8);
  games[id] = {
    id,
    players: [],
    community: [],
    revealed: false,
    equities: {},
    equitiesHistory: [],
    roundHistory: [],
    matchStats: {},
    round: 0,
    currentButton: 0
  };
  res.json(games[id]);
});

// join
app.post('/games/:id/join', (req, res) => {
  const g = games[req.params.id];
  if (!g) return res.status(404).send('Not found');
  const name = (req.body.name || '').trim() || 'Player';
  const playerId = Math.random().toString(36).slice(2,8);
  const p = { id: playerId, name, hole: [], folded:false };
  g.players.push(p);
  g.matchStats[playerId] = g.matchStats[playerId] || {
    gamesPlayed:0, wins:0, ties:0, foldCounts:{preflop:0,flop:0,turn:0,river:0},
    timesBestHole:0, timesWorstHole:0, winsByPosition:{}, winsAsDealer:0
  };
  res.json({ id: p.id, name: p.name });
});

// submit hole
app.post('/games/:id/hole', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const { playerId, hole } = req.body;
  const p = g.players.find(x => x.id === playerId);
  if (!p) return res.status(404).send('player not found');
  p.hole = Array.isArray(hole) ? hole.slice(0,2) : [];
  io.to(req.params.id).emit('playerHoleSaved', { playerId });
  res.json({ok:true});
});

// set community - only current button holder may do this; include requesterId in body
app.post('/games/:id/community', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const { cards, requesterId } = req.body;
  if (!requesterId) return res.status(400).json({ error: 'requesterId required' });
  const btn = buttonInfo(g);
  if (btn.playerId !== requesterId) return res.status(403).json({ error: 'only current button holder may set community' });
  g.community = cards || [];
  // community is public immediately
  const equities = runMonteCarlo(g.players, g.community, 1500);
  g.equities = equities;
  const n = (g.community || []).length;
  const street = n === 0 ? 'preflop' : (n === 3 ? 'flop' : (n === 4 ? 'turn' : (n === 5 ? 'river' : 'unknown')));
  g.equitiesHistory = g.equitiesHistory || [];
  g.equitiesHistory.push({ street, equities });
  io.to(req.params.id).emit('communityUpdated', { community: g.community, street });
  res.json({communityLen: g.community.length, street});
});

// fold/unfold
app.post('/games/:id/fold', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const { playerId, folded, street } = req.body;
  const p = g.players.find(x => x.id === playerId);
  if (!p) return res.status(404).send('player not found');
  p.folded = !!folded;
  if (folded && street) {
    g.matchStats[playerId] = g.matchStats[playerId] || { gamesPlayed:0, wins:0, ties:0, foldCounts:{preflop:0,flop:0,turn:0,river:0}, timesBestHole:0, timesWorstHole:0, winsAsDealer:0 };
    g.matchStats[playerId].foldCounts[street] = (g.matchStats[playerId].foldCounts[street] || 0) + 1;
  }
  io.to(req.params.id).emit('playerFolded', { playerId, folded, street });
  res.json({ok:true});
});

// status
app.get('/games/:id/status', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const requesterId = req.query.playerId || null;
  res.json(publicGameView(g, requesterId));
});

// reveal round: only dealer should normally do this; when reveal occurs, record winners and record whether winner == dealer for winsAsDealer
app.post('/games/:id/reveal', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const { requesterId } = req.body || {};
  // optional check: only button holder can reveal round
  const btn = buttonInfo(g);
  if (requesterId && btn.playerId !== requesterId) return res.status(403).json({ error: 'only current button holder may reveal round' });

  g.revealed = true;
  if ((g.community || []).length === 5) {
    const alive = g.players.filter(p => !p.folded);
    const solutions = alive.map(p => ({ id: p.id, hand: Hand.solve([...(p.hole||[]), ...g.community]) }));
    const winners = Hand.winners(solutions.map(s => s.hand));
    const winnerIds = solutions.filter(s => winners.includes(s.hand)).map(s => s.id);

    // increment gamesPlayed for players present in this round (we treat all players as present)
    g.players.forEach(p => {
      g.matchStats[p.id] = g.matchStats[p.id] || { gamesPlayed:0, wins:0, ties:0, foldCounts:{preflop:0,flop:0,turn:0,river:0}, timesBestHole:0, timesWorstHole:0, winsAsDealer:0 };
      g.matchStats[p.id].gamesPlayed = (g.matchStats[p.id].gamesPlayed || 0) + 1;
    });

    // update winners and winsAsDealer
    winnerIds.forEach(pid => {
      if (winnerIds.length === 1) g.matchStats[pid].wins = (g.matchStats[pid].wins || 0) + 1;
      else g.matchStats[pid].ties = (g.matchStats[pid].ties || 0) + 1;
      g.matchStats[pid].timesBestHole = (g.matchStats[pid].timesBestHole || 0) + 1;
      // if the winner was the dealer/button for this round, increment winsAsDealer
      const btnIdx = g.currentButton || 0;
      const dealerId = (g.players[btnIdx] && g.players[btnIdx].id) || null;
      if (dealerId === pid) {
        g.matchStats[pid].winsAsDealer = (g.matchStats[pid].winsAsDealer || 0) + 1;
      }
    });

    // timesWorstHole heuristic: mark one non-winning player as worst if possible
    const nonWinners = alive.filter(p => !winnerIds.includes(p.id));
    if (nonWinners.length > 0) {
      const worstId = nonWinners[0].id;
      g.matchStats[worstId].timesWorstHole = (g.matchStats[worstId].timesWorstHole || 0) + 1;
    }
  } else {
    // no river showdown: still note this revealed snapshot (no winners increment)
  }

  // save round snapshot with button index (so we know which button was active that round)
  g.round = (g.round || 0) + 1;
  g.roundHistory = g.roundHistory || [];
  g.roundHistory.push({
    roundIndex: g.round,
    community: g.community.slice(),
    equitiesHistory: JSON.parse(JSON.stringify(g.equitiesHistory || [])),
    buttonIndex: g.currentButton || 0
  });

  io.to(req.params.id).emit('roundRevealed', { roundIndex: g.round, community: g.community, equitiesHistory: g.equitiesHistory, matchStats: g.matchStats, button: buttonInfo(g) });
  res.json({ ok:true, round: g.round, equitiesHistory: g.equitiesHistory });
});

// end match
app.post('/games/:id/endMatch', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  g.revealed = true;
  io.to(req.params.id).emit('matchRevealed', { matchStats: g.matchStats, roundHistory: g.roundHistory, button: buttonInfo(g) });
  res.json({ ok:true });
});

// next round (clears per-round state)
app.post('/games/:id/nextRound', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  g.community = [];
  g.revealed = false;
  g.equities = {};
  g.equitiesHistory = [];
  g.players.forEach(p => { p.folded = false; p.hole = []; });
  io.to(req.params.id).emit('newRound', {});
  res.json({ ok:true });
});

// export CSV
app.get('/games/:id/export', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const csv = buildCsvForMatch(g);
  const filename = `poker_${g.id}_match_summary.csv`;
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
});

// button endpoints - require requesterId and only current button holder may advance
app.post('/games/:id/advanceButton', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const { requesterId } = req.body || {};
  if (!requesterId) return res.status(400).json({ error: 'requesterId required' });
  if (!g.players || g.players.length === 0) return res.status(400).send('no players');
  const btn = buttonInfo(g);
  if (btn.playerId !== requesterId) return res.status(403).json({ error: 'only current button holder may advance button' });
  g.currentButton = ((g.currentButton || 0) + 1) % g.players.length;
  io.to(req.params.id).emit('buttonUpdated', buttonInfo(g));
  res.json(buttonInfo(g));
});
app.post('/games/:id/setButton', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const { index, requesterId } = req.body || {};
  if (!requesterId) return res.status(400).json({ error: 'requesterId required' });
  const btn = buttonInfo(g);
  if (btn.playerId !== requesterId) return res.status(403).json({ error: 'only current button holder may set button' });
  if (typeof index !== 'number' || index < 0 || index >= g.players.length) return res.status(400).send('invalid index');
  g.currentButton = index;
  io.to(req.params.id).emit('buttonUpdated', buttonInfo(g));
  res.json(buttonInfo(g));
});
app.get('/games/:id/button', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  res.json(buttonInfo(g));
});

// status and socket
app.get('/games/:id/status', (req, res) => {
  const g = games[req.params.id]; if (!g) return res.status(404).send('Not found');
  const requesterId = req.query.playerId || null;
  res.json(publicGameView(g, requesterId));
});
io.on('connection', socket => { socket.on('joinRoom', gameId => socket.join(gameId)); });

server.listen(PORT, () => console.log('listening', PORT));