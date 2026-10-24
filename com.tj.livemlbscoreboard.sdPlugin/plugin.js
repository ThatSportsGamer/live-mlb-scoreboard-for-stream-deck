/**
 * Live MLB Scoreboard — Stream Deck Plugin
 * Displays the full day's MLB schedule across multiple keys.
 * One game per button, ordered top-to-bottom then left-to-right by start time.
 * Uses Node.js built-in modules only (net, https, crypto).
 * No npm packages required.
 */

'use strict';

const net    = require('net');
const https  = require('https');
const crypto = require('crypto');
const events = require('events');
const path   = require('path');
const fs     = require('fs');

// ── Logging ───────────────────────────────────────────────────────────────────
const LOG_FILE = path.join(__dirname, 'plugin.log');
try { fs.writeFileSync(LOG_FILE, `=== MLB Scoreboard Plugin ${new Date().toISOString()} ===\nNode: ${process.version}\nArgs: ${process.argv.slice(2).join(' ')}\n`); } catch (e) { /* ignore */ }

// plugin.log is only reset when the plugin starts, so on a deck that stays up
// for days it would otherwise grow without limit (every poll logs a few lines).
// Past LOG_MAX_BYTES it is truncated and starts over.
const LOG_MAX_BYTES = 512 * 1024;
let   logBytes      = 0;

function log(...args) {
    const ts   = new Date().toISOString().slice(11, 19);
    const line = `[${ts}] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')}\n`;
    try {
        if (logBytes > LOG_MAX_BYTES) { fs.writeFileSync(LOG_FILE, `=== log trimmed ${new Date().toISOString()} ===\n`); logBytes = 0; }
        fs.appendFileSync(LOG_FILE, line);
        logBytes += line.length;
    } catch (e) { /* ignore */ }
}

process.on('uncaughtException',  err => log('CRASH:', err.stack || err.message));
process.on('unhandledRejection', err => log('UNHANDLED:', String(err)));

// ── Parse Stream Deck launch arguments ───────────────────────────────────────
let sdPort, pluginUUID, registerEvent;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-port')          sdPort        = argv[i + 1];
    if (argv[i] === '-pluginUUID')    pluginUUID    = argv[i + 1];
    if (argv[i] === '-registerEvent') registerEvent = argv[i + 1];
}

log('port=' + sdPort + ' uuid=' + pluginUUID + ' event=' + registerEvent);

if (!sdPort || !pluginUUID || !registerEvent) {
    log('ERROR: Missing required args.');
    process.exit(1);
}

// ── Minimal WebSocket client (no external deps) ───────────────────────────────
class SimpleWS extends events.EventEmitter {
    constructor(port, host) {
        super();
        this.readyState  = 0;
        this._buf        = Buffer.alloc(0);
        this._handshaked = false;

        this._sock = net.createConnection(parseInt(port, 10), host || '127.0.0.1');

        this._sock.on('connect', () => {
            log('TCP connected, sending WS upgrade...');
            const key = crypto.randomBytes(16).toString('base64');
            this._sock.write([
                'GET / HTTP/1.1',
                `Host: 127.0.0.1:${port}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`,
                'Sec-WebSocket-Version: 13',
                '', '',
            ].join('\r\n'));
        });

        this._sock.on('data',  chunk => this._onData(chunk));
        this._sock.on('error', err   => { log('TCP error:', err.message); this.emit('error', err); });
        this._sock.on('close', ()    => { this.readyState = 3; log('TCP closed'); this.emit('close'); });
    }

    _onData(chunk) {
        this._buf = Buffer.concat([this._buf, chunk]);

        if (!this._handshaked) {
            let end = -1;
            for (let i = 0; i <= this._buf.length - 4; i++) {
                if (this._buf[i]===13 && this._buf[i+1]===10 &&
                    this._buf[i+2]===13 && this._buf[i+3]===10) { end = i + 4; break; }
            }
            if (end === -1) return;

            const header = this._buf.slice(0, end).toString('ascii');
            log('HTTP response:', header.split('\r\n')[0]);

            if (!header.includes('101')) {
                log('WS upgrade failed!');
                this.emit('error', new Error('WebSocket upgrade rejected'));
                return;
            }

            this._handshaked = true;
            this.readyState  = 1;
            this._buf        = this._buf.slice(end);
            log('WS handshake OK');
            this.emit('open');
        }

        this._parseFrames();
    }

    _parseFrames() {
        while (this._buf.length >= 2) {
            const b0       = this._buf[0];
            const b1       = this._buf[1];
            const opcode   = b0 & 0x0f;
            const isMasked = !!(b1 & 0x80);
            let   plen     = b1 & 0x7f;
            let   offset   = 2;

            if (plen === 126) {
                if (this._buf.length < 4) return;
                plen = this._buf.readUInt16BE(2); offset = 4;
            } else if (plen === 127) {
                if (this._buf.length < 10) return;
                plen = Number(this._buf.readBigUInt64BE(2)); offset = 10;
            }

            const maskLen = isMasked ? 4 : 0;
            const total   = offset + maskLen + plen;
            if (this._buf.length < total) return;

            let payload = Buffer.from(this._buf.slice(offset + maskLen, total));
            if (isMasked) {
                const mask = this._buf.slice(offset, offset + 4);
                for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
            }
            this._buf = this._buf.slice(total);

            if      (opcode === 0x1) this.emit('message', payload.toString('utf8'));
            else if (opcode === 0x8) { this.readyState = 3; log('WS close frame'); this.emit('close'); return; }
            else if (opcode === 0x9) this._sendFrame(0x8a, payload); // pong — echo ping payload per RFC 6455
        }
    }

    send(str) {
        if (this.readyState !== 1) { log('WARN: send() called but WS not open (state=' + this.readyState + ')'); return; }
        this._sendFrame(0x81, Buffer.from(String(str), 'utf8'));
    }

    _sendFrame(opcode, payload) {
        const len  = payload.length;
        const mask = crypto.randomBytes(4);
        let   hdr;

        if (len < 126) {
            hdr = Buffer.alloc(6);
            hdr[0] = opcode; hdr[1] = 0x80 | len;
            mask.copy(hdr, 2);
        } else if (len < 65536) {
            hdr = Buffer.alloc(8);
            hdr[0] = opcode; hdr[1] = 0x80 | 126;
            hdr.writeUInt16BE(len, 2);
            mask.copy(hdr, 4);
        } else {
            log('WS: payload too large (' + len + ' bytes)'); return;
        }

        const masked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
        this._sock.write(Buffer.concat([hdr, masked]));
    }
}

// ── Plugin state ──────────────────────────────────────────────────────────────
// context -> { coords: { row, column }, settings: {}, device }
const instances  = new Map();
// "<device>|<gamePk>" -> { awayRuns, homeRuns } — tracks score changes for flash (per device)
const prevScores = new Map();
// "<device>|<gamePk>" -> last known game state — tracks live → final transitions (per device)
const prevGameStates = new Map();
// contexts currently mid-flash animation
const flashing   = new Set();
// context -> JSON key of last rendered lines (no-redraw optimisation)
const lastRender = new Map();
// device id -> { name, type } — populated from deviceDidConnect/deviceDidChange, used only for logging
const deviceInfo = new Map();

let allGames         = [];        // today's games sorted by start time
let globalTimer      = null;      // single shared 30s refresh timer
let globalRefreshing = false;     // mutex: prevents overlapping fetches
let globalLinkType   = 'gameday'; // shared across all scoreboard buttons
let globalSortOrder  = 'column';  // 'column' = top→bottom, left→right | 'row' = left→right, top→bottom
let globalFinalsLast = false;     // true = move completed games to the end of the list
// Each physical/virtual Stream Deck gets its own independent slot numbering into
// allGames, so a physical deck and a Virtual Stream Deck each show today's games
// starting from game 1 instead of splitting one combined list between them.
let overflowContexts = new Set(); // contexts currently acting as an overflow button (one per device, when needed)

// Debounce willAppear bursts (user dragging multiple buttons at once)
let refreshDebounce  = null;

// ── Connect to Stream Deck ────────────────────────────────────────────────────
log('Connecting to Stream Deck on port', sdPort);
const ws = new SimpleWS(sdPort);

ws.on('open', () => {
    log('WS open — registering plugin');
    ws.send(JSON.stringify({ event: registerEvent, uuid: pluginUUID }));
});

ws.on('message', raw => {
    let ev;
    try { ev = JSON.parse(raw); } catch (e) { log('Bad JSON:', e.message); return; }
    log('← SD event:', ev.event, ev.context ? ev.context.slice(0, 8) : '');
    try { handleEvent(ev); } catch (e) { log('handleEvent crash:', e.stack || e.message); }
});

ws.on('error', err => log('WS error:', err.message));
ws.on('close', () => {
    log('WS closed — exiting so Stream Deck can restart');
    setTimeout(() => process.exit(0), 2000);
});

// ── Stream Deck event handler ─────────────────────────────────────────────────
function handleEvent({ event, context, payload, device, deviceInfo: devInfo }) {
    switch (event) {

        case 'deviceDidConnect':
        case 'deviceDidChange': {
            if (device && devInfo) {
                deviceInfo.set(device, { name: devInfo.name, type: devInfo.type });
                // Device type 11 = Virtual Stream Deck (added in Stream Deck 7.0)
                log('Device ' + device.slice(0, 8) + ' — ' + devInfo.name + ' (type=' + devInfo.type + (devInfo.type === 11 ? ', Virtual' : '') + ')');
            }
            break;
        }

        case 'willAppear': {
            const settings = (payload && payload.settings) || {};
            const coords   = (payload && payload.coordinates) || { row: 0, column: 0 };
            instances.set(context, { coords, settings, device });
            if (settings.linkType)             globalLinkType  = settings.linkType;
            if (settings.sortOrder)            globalSortOrder = settings.sortOrder;
            if (settings.finalsLast !== undefined) globalFinalsLast = !!settings.finalsLast;

            // Push current globals to any new button that has no saved settings yet,
            // so its property inspector always reflects the shared state.
            if (!settings.linkType || !settings.sortOrder || settings.finalsLast === undefined) {
                ws.send(JSON.stringify({ event: 'setSettings', context, payload: { linkType: globalLinkType, sortOrder: globalSortOrder, finalsLast: globalFinalsLast } }));
            }

            log('willAppear row=' + coords.row + ' col=' + coords.column + ' device=' + (device ? device.slice(0, 8) : '?') + ' total=' + instances.size);

            // Start the shared timer if not already running
            if (!globalTimer) {
                globalTimer = setInterval(refreshAll, 30_000);
                log('Global timer started');
            }

            // Debounce: if several buttons appear in quick succession (e.g. on startup),
            // wait 300ms before refreshing so we fetch once for all of them together.
            if (refreshDebounce) clearTimeout(refreshDebounce);
            refreshDebounce = setTimeout(() => { refreshDebounce = null; refreshAll(); }, 300);
            break;
        }

        case 'willDisappear': {
            const gone = instances.get(context);
            instances.delete(context);
            // Last Scoreboard key on this deck left (page/profile switch): forget
            // its scores and game states, so coming back just shows the current
            // scores — no catch-up flash, runs card or fireworks for what happened
            // while away (same as the single-team plugins).
            const dev = (gone && gone.device) || '__unknown__';
            const stillHere = [...instances.values()].some(i => (i.device || '__unknown__') === dev);
            if (gone && !stillHere) {
                const prefix = dev + '|';
                for (const k of [...prevScores.keys()])     if (k.startsWith(prefix)) prevScores.delete(k);
                for (const k of [...prevGameStates.keys()]) if (k.startsWith(prefix)) prevGameStates.delete(k);
            }
            lastRender.delete(context);
            flashing.delete(context);
            if (instances.size === 0 && globalTimer) {
                clearInterval(globalTimer);
                globalTimer = null;
                log('All buttons gone — timer stopped');
            }
            break;
        }

        case 'didReceiveSettings': {
            const settings = (payload && payload.settings) || {};
            const inst = instances.get(context);
            if (inst) inst.settings = settings;
            if (settings.linkType)   globalLinkType  = settings.linkType;
            if (settings.sortOrder)  globalSortOrder = settings.sortOrder;
            if (settings.finalsLast !== undefined) globalFinalsLast = !!settings.finalsLast;
            break;
        }

        case 'keyUp': {
            // Overflow button — open the full MLB schedule
            if (overflowContexts.has(context)) {
                log('keyUp — overflow button — opening MLB schedule');
                ws.send(JSON.stringify({ event: 'openUrl', payload: { url: 'https://www.mlb.com/scores' } }));
                break;
            }
            // Each device has its own independent slot numbering — look up this
            // button's position only among the other buttons on the same device.
            const inst      = instances.get(context);
            const sorted    = inst ? getSortedContextsForDevice(inst.device) : [];
            const slotIndex = sorted.indexOf(context);
            const game      = slotIndex >= 0 ? (allGames[slotIndex] || null) : null;
            if (game && game.gamePk) {
                const url = buildGameUrl(game, globalLinkType);
                log('keyUp slot=' + slotIndex + ' — opening:', url);
                ws.send(JSON.stringify({ event: 'openUrl', payload: { url } }));
            } else {
                log('keyUp — no game, refreshing');
                refreshAll();
            }
            break;
        }

        case 'sendToPlugin': {
            if (payload && payload.settings) {
                const s = payload.settings;
                if (s.linkType)  globalLinkType  = s.linkType;
                if (s.sortOrder) globalSortOrder = s.sortOrder;
                if (s.finalsLast !== undefined) globalFinalsLast = !!s.finalsLast;
                // Sync the setting to every button so it persists on restart
                for (const [ctx, inst] of instances) {
                    inst.settings = { ...inst.settings, ...s };
                    ws.send(JSON.stringify({ event: 'setSettings', context: ctx, payload: inst.settings }));
                }
                // Re-render immediately so the new sort order takes effect
                if (s.sortOrder || s.finalsLast !== undefined) refreshAll();
            }
            break;
        }
    }
}

// ── Sort contexts by fill order ───────────────────────────────────────────────
// 'column' = column-major: top→bottom, left→right (default)
// 'row'    = row-major:    left→right, top→bottom
function sortByFillOrder(contexts) {
    return contexts.sort((a, b) => {
        const ca = instances.get(a).coords;
        const cb = instances.get(b).coords;
        if (globalSortOrder === 'row') {
            if (ca.row !== cb.row) return ca.row - cb.row;
            return ca.column - cb.column;
        }
        // default: column-major
        if (ca.column !== cb.column) return ca.column - cb.column;
        return ca.row - cb.row;
    });
}

// Keys on the same physical or virtual Stream Deck, sorted by fill order.
// Keys with no known device (shouldn't normally happen) are grouped together
// under a fallback key so they still render rather than being dropped.
function getSortedContextsForDevice(device) {
    const key = device || '__unknown__';
    const contexts = [...instances.keys()].filter(ctx => (instances.get(ctx).device || '__unknown__') === key);
    return sortByFillOrder(contexts);
}

// Every known device id, in first-seen order — used to render each device's
// board independently so a physical deck and a Virtual Stream Deck don't share
// one combined game list.
function getKnownDevices() {
    const seen = new Set();
    const order = [];
    for (const ctx of instances.keys()) {
        const key = instances.get(ctx).device || '__unknown__';
        if (!seen.has(key)) { seen.add(key); order.push(key); }
    }
    return order;
}

// ── Refresh all buttons ───────────────────────────────────────────────────────
async function refreshAll() {
    if (globalRefreshing) { log('Refresh already in progress, skipping'); return; }
    globalRefreshing = true;
    log('Refreshing scoreboard (' + instances.size + ' buttons)...');
    try {
        allGames = await fetchAllGames();
        log('Fetched ' + allGames.length + ' games');

        // Drop cached state for any game no longer on today's schedule (e.g. it
        // rolled off after the 2am cutoff) so these maps don't grow indefinitely
        // across days on a long-running plugin process.
        const liveGamePks = new Set(allGames.map(g => g.gamePk));
        // (keys are "<device>|<gamePk>" — see gameKey)
        const livePkStr = new Set([...liveGamePks].map(String));
        const pkOf = k => String(k).split('|').pop();
        for (const k of prevScores.keys())      if (!livePkStr.has(pkOf(k))) prevScores.delete(k);
        for (const k of prevGameStates.keys())  if (!livePkStr.has(pkOf(k))) prevGameStates.delete(k);

        // Optionally push completed games to the end of the list, keeping
        // each group's internal order (by start time) intact.
        if (globalFinalsLast) {
            allGames = [
                ...allGames.filter(g => g.state !== 'final'),
                ...allGames.filter(g => g.state === 'final'),
            ];
        }

        // Render each device's buttons as its own independent board — a physical
        // deck and a Virtual Stream Deck each get the full game list starting from
        // game 1, rather than splitting one combined list between them.
        overflowContexts = new Set();
        for (const device of getKnownDevices()) {
            const sorted   = getSortedContextsForDevice(device === '__unknown__' ? null : device);
            const overflow = allGames.length > sorted.length;

            // If there are more games than buttons, reserve this device's last button as an overflow indicator
            const gameSlots = overflow ? sorted.length - 1 : sorted.length;

            for (let i = 0; i < gameSlots; i++) {
                renderButton(sorted[i], allGames[i] || null);
            }

            if (overflow) {
                const overflowContext = sorted[sorted.length - 1];
                overflowContexts.add(overflowContext);
                const extra = allGames.length - gameSlots;
                renderOverflow(overflowContext, extra);
            }
        }
    } catch (err) {
        log('refreshAll error:', err.message);
        for (const ctx of instances.keys()) {
            setButton(ctx, ['MLB', 'Err']);
        }
    } finally {
        globalRefreshing = false;
    }
}

function gameKey(context, gamePk) {
    const dev = (instances.get(context) || {}).device || '__unknown__';
    return dev + '|' + gamePk;
}

// ── Render one button ─────────────────────────────────────────────────────────
function renderButton(context, game) {
    if (flashing.has(context)) return;

    const lines   = buildLines(game);
    const spacing = lines.spacing || (lines.some(l => typeof l === 'object') ? 1.2 : 1.4);

    if (game && game.gamePk) {
        // Per-device key: a game shown on both a physical deck and a Virtual
        // Stream Deck is tracked separately for each, so both get the flash,
        // runs card and fireworks (one shared key let the first device's render
        // swallow the change for the second).
        const gk = gameKey(context, game.gamePk);
        const prevGameState = prevGameStates.get(gk);
        prevGameStates.set(gk, game.state);

        // Detect live → final transition and play fireworks
        if (prevGameState === 'live' && game.state === 'final') {
            const winnerIsHome = game.homeRuns >= game.awayRuns;
            const winnerId     = winnerIsHome ? game.homeId : game.awayId;
            log('Game over — fireworks for', teamName(winnerId));
            playFireworks(context, teamName(winnerId), teamColor(winnerId)).catch(e => log('fireworks error:', e.message));
            return;
        }

        // Detect score change on live games and flash in the scoring team's color
        if (game.state === 'live') {
            const prev = prevScores.get(gk);
            prevScores.set(gk, { awayRuns: game.awayRuns, homeRuns: game.homeRuns });
            if (prev) {
                const awayScored = game.awayRuns > prev.awayRuns;
                const homeScored = game.homeRuns > prev.homeRuns;
                if (awayScored || homeScored) {
                    const color = (awayScored && homeScored) ? '#FFFFFF'
                        : awayScored ? teamColor(game.awayId)
                                     : teamColor(game.homeId);
                    // Runs card (one team only — both teams scoring between polls
                    // only happens after missed polls, so that just flashes)
                    const card = (awayScored && homeScored) ? null
                        : awayScored ? runsCardLines(game.awayAbbr, game.awayRuns - prev.awayRuns)
                                     : runsCardLines(game.homeAbbr, game.homeRuns - prev.homeRuns);
                    log('Score change — ' + game.matchup + ' — flashing', color);
                    flashButton(context, color, lines, spacing, card).catch(e => log('flash error:', e.message));
                    return;
                }
            }
        } else {
            prevScores.delete(gk);
        }
    }

    setButton(context, lines, spacing);
}

// ── Render the overflow indicator button ─────────────────────────────────────
function renderOverflow(context, count) {
    const lines = [
        { text: '+' + count,  fs: 22, color: '#FFD700' },
        { text: 'more',       fs: 13, color: '#999999' },
    ];
    setButton(context, lines, 1.3);
}

// ── Live inning row: out dots (SVG circles) + inning indicator ────────────────
function liveInnLine(outs, innText) {
    const n = outs ?? 0;
    return {
        dotFill1: n >= 1 ? '#E74C3C' : '#555555',
        dotFill2: n >= 2 ? '#E74C3C' : '#555555',
        innText,
        innFs: 14,
        fs: 14,
    };
}

// ── Build display lines ───────────────────────────────────────────────────────
function buildLines(game) {
    if (!game) return ['No', 'Game'];

    const gl = game.gameLabel ? ' ' + game.gameLabel : '';

    switch (game.state) {
        // Upcoming games: stacked layout (away / @ home / time), same as the other plugins
        case 'preview':    return baseballPregameLines(game);
        case 'ppd':        return baseballPregameLines(game, { text: (game.canceled ? 'CANC' : 'PPD') + gl, fs: 14, color: '#E74C3C' });
        case 'susp':       return baseballPregameLines(game, { text: 'SUSP' + gl, fs: 14, color: '#E74C3C' });
        case 'delay':      return baseballPregameLines(game, w => [{ text: w.time, fs: PRE_TIME_FS }, { text: 'DELAY' + gl, fs: PRE_TIME_FS, color: '#3498DB' }]);
        case 'warmup':     return baseballPregameLines(game, w => [{ text: w.time, fs: PRE_TIME_FS }, { text: 'WARMUP' + gl, fs: PRE_TIME_FS, color: '#2ECC71' }]);
        case 'delay-live': return [
            { text: game.awayAbbr + ' ' + game.awayRuns, fs: 18 },
            { text: game.homeAbbr + ' ' + game.homeRuns, fs: 18 },
            { text: 'DELAY' + gl,                         fs: gl ? 13 : 14, color: '#3498DB' },
        ];
        case 'live':    return [
            { text: game.awayAbbr + ' ' + game.awayRuns, fs: 18 },
            { text: game.homeAbbr + ' ' + game.homeRuns, fs: 18 },
            liveInnLine(game.outs, game.half + game.inn + gl),
        ];
        case 'final':   return [
            { text: game.awayAbbr + ' ' + game.awayRuns, fs: 18 },
            { text: game.homeAbbr + ' ' + game.homeRuns, fs: 18 },
            { text: 'Final' + gl,                         fs: gl ? 13 : 14, color: '#FFD700' },
        ];
        default: return ['MLB', '---'];
    }
}

// ── Team data (abbr, URL slug, primary color) ─────────────────────────────────
const TEAMS = {
    108: { abbr: 'LAA', slug: 'angels',     color: '#BA0021', name: 'Angels'       },
    109: { abbr: 'ARI', slug: 'd-backs',    color: '#A71930', name: 'D-backs'      },
    110: { abbr: 'BAL', slug: 'orioles',    color: '#DF4601', name: 'Orioles'      },
    111: { abbr: 'BOS', slug: 'red-sox',    color: '#BD3039', name: 'Red Sox'      },
    112: { abbr: 'CHC', slug: 'cubs',       color: '#0E3386', name: 'Cubs'         },
    113: { abbr: 'CIN', slug: 'reds',       color: '#C6011F', name: 'Reds'         },
    114: { abbr: 'CLE', slug: 'guardians',  color: '#E31937', name: 'Guardians'    },
    115: { abbr: 'COL', slug: 'rockies',    color: '#33006F', name: 'Rockies'      },
    116: { abbr: 'DET', slug: 'tigers',     color: '#FA4616', name: 'Tigers'       },
    117: { abbr: 'HOU', slug: 'astros',     color: '#EB6E1F', name: 'Astros'       },
    118: { abbr: 'KC',  slug: 'royals',     color: '#004687', name: 'Royals'       },
    119: { abbr: 'LAD', slug: 'dodgers',    color: '#005A9C', name: 'Dodgers'      },
    120: { abbr: 'WSH', slug: 'nationals',  color: '#AB0003', name: 'Nationals'    },
    121: { abbr: 'NYM', slug: 'mets',       color: '#002D72', name: 'Mets'         },
    133: { abbr: 'ATH', slug: 'athletics',  color: '#006B3F', name: 'Athletics'    },
    134: { abbr: 'PIT', slug: 'pirates',    color: '#FDB827', name: 'Pirates'      },
    135: { abbr: 'SD',  slug: 'padres',     color: '#FFC425', name: 'Padres'       },
    136: { abbr: 'SEA', slug: 'mariners',   color: '#005C5C', name: 'Mariners'     },
    137: { abbr: 'SF',  slug: 'giants',     color: '#FD5A1E', name: 'Giants'       },
    138: { abbr: 'STL', slug: 'cardinals',  color: '#C41E3A', name: 'Cardinals'    },
    139: { abbr: 'TB',  slug: 'rays',       color: '#F5D130', name: 'Rays'         },
    140: { abbr: 'TEX', slug: 'rangers',    color: '#C0111F', name: 'Rangers'      },
    141: { abbr: 'TOR', slug: 'blue-jays',  color: '#134A8E', name: 'Blue Jays'    },
    142: { abbr: 'MIN', slug: 'twins',      color: '#D31145', name: 'Twins'        },
    143: { abbr: 'PHI', slug: 'phillies',   color: '#E81828', name: 'Phillies'     },
    144: { abbr: 'ATL', slug: 'braves',     color: '#CE1141', name: 'Braves'       },
    145: { abbr: 'CWS', slug: 'white-sox',  color: '#C4CED4', name: 'White Sox'    },
    146: { abbr: 'MIA', slug: 'marlins',    color: '#00A3E0', name: 'Marlins'      },
    147: { abbr: 'NYY', slug: 'yankees',    color: '#C4CED4', name: 'Yankees'      },
    158: { abbr: 'MIL', slug: 'brewers',    color: '#FFC52F', name: 'Brewers'      },
    159: { abbr: 'AL',  slug: 'al-all-stars', color: '#D50032', name: 'AL All-Stars' },
    160: { abbr: 'NL',  slug: 'nl-all-stars', color: '#0057B8', name: 'NL All-Stars' },
};

// Unknown ids are the postseason placeholders (e.g. "TB/CLE" for a World Series
// opponent not decided yet) — show that short name instead of a generic "MLB".
const teamAbbr  = (id, name) => TEAMS[id]?.abbr || (name && name.length <= 7 ? name : 'MLB');
const teamSlug  = id => TEAMS[id]?.slug  || '';
const teamColor = id => TEAMS[id]?.color || '#FFFFFF';
const teamName  = id => TEAMS[id]?.name  || teamAbbr(id);

// ── URL builder ───────────────────────────────────────────────────────────────
function buildGameUrl(game, linkType) {
    if (!game || !game.gamePk) return 'https://www.mlb.com';
    const away = teamSlug(game.awayId) || 'away';
    const home = teamSlug(game.homeId) || 'home';
    // The All-Star Game shows up automatically in the day's schedule but isn't
    // carried on MLB.tv — always send it to Gameday instead, regardless of timing.
    const isAllStarGame = game.awayId === 159 || game.awayId === 160 || game.homeId === 159 || game.homeId === 160;
    // Gameday's URL suffix must match the game's actual state — a game that hasn't started
    // yet (preview, ppd, susp, pre-game delay) needs "/preview", not "/live".
    const suffix = game.state === 'final' ? 'final'
                 : (game.state === 'live' || game.state === 'delay-live') ? 'live'
                 : 'preview';
    if (linkType === 'tv' && !isAllStarGame) {
        // Only send to MLB.tv once the game has actually started (or is in Warmup, which MLB.tv
        // already carries as pre-game coverage) — checking elapsed time against the scheduled
        // start breaks down on a rain delay, where the clock passes first pitch but the game
        // (and stream) hasn't begun yet.
        const gameStarted = game.state === 'live' || game.state === 'delay-live' || game.state === 'final' || game.state === 'warmup';
        if (!gameStarted) {
            log('TV requested but game has not started (state=' + game.state + ') — falling back to Gameday');
            return `https://www.mlb.com/gameday/${away}-vs-${home}/${game.gameDate}/${game.gamePk}/${suffix}`;
        }
        return `https://www.mlb.com/tv/g${game.gamePk}`;
    }
    return `https://www.mlb.com/gameday/${away}-vs-${home}/${game.gameDate}/${game.gamePk}/${suffix}`;
}

// ── MLB Stats API ─────────────────────────────────────────────────────────────
// "Today" as YYYY-MM-DD. The schedule's dates are US dates, so "today" is read
// in America/New_York rather than from the host clock — a viewer in London or
// Tokyo would otherwise ask for tomorrow's slate while tonight's games were
// still on. The day rolls over at 5:00 AM Eastern (= 2:00 AM Pacific, the old
// West Coast behavior), so a late-running game or its final stays on the key
// well past midnight everywhere. Built-in Intl only.
const ET_ZONE   = 'America/New_York';
const ET_FORMAT = new Intl.DateTimeFormat('en-US', {
    timeZone: ET_ZONE, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});
const DAY_ROLLOVER_ET_HOUR = 5;

function etParts(ms) {
    const o = {};
    for (const p of ET_FORMAT.formatToParts(new Date(ms))) o[p.type] = p.value;
    return { year: +o.year, month: +o.month, day: +o.day };
}
function scheduleDate() {
    const p = etParts(Date.now() - DAY_ROLLOVER_ET_HOUR * 3600e3);
    return p.year + '-' + String(p.month).padStart(2, '0') + '-' + String(p.day).padStart(2, '0');
}
// YYYY-MM-DD plus n days, by calendar (host timezone and DST can't matter).
function addDays(ymd, n) {
    const d = new Date(ymd + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

// ── Shared fetch cache ────────────────────────────────────────────────────────
// Every schedule read goes through cachedJson(): one request per URL per TTL no
// matter how many keys ask for it, and keys that ask while the request is still
// in flight share its promise — so keys that start together (a page switch, or
// the plugin starting with a full page) cost 1 request, not one each.
//
// If the feed stops answering, the last good response for that same URL keeps
// driving the keys for up to STALE_MAX_MS instead of dropping every key to
// "Err", and a small amber dot marks them as not live (isStale(), drawn by
// setButton). Failures with nothing usable cached still reject, as before.
const FETCH_TTL_MS = 20_000;
const STALE_MAX_MS = 10 * 60_000;
const jsonCache = new Map(); // url -> { at, promise }
const jsonGood  = new Map(); // url -> { at, data }   last good response
const jsonFails = new Map(); // url -> time it started failing (served stale since)

function isStale() {
    const now = Date.now();
    for (const [u, t] of jsonFails) if (now - t > STALE_MAX_MS) jsonFails.delete(u);
    return jsonFails.size > 0;
}

function cachedJson(url, ttlMs = FETCH_TTL_MS) {
    const now = Date.now();
    const hit = jsonCache.get(url);
    if (hit && now - hit.at < ttlMs) return hit.promise;

    // keep the maps bounded: dated URLs pile up over a long session
    for (const [u, v] of jsonCache) if (now - v.at > STALE_MAX_MS) jsonCache.delete(u);
    for (const [u, v] of jsonGood)  if (now - v.at > STALE_MAX_MS) jsonGood.delete(u);

    const promise = httpsGetJson(url).then(data => {
        jsonGood.set(url, { at: Date.now(), data });
        if (jsonFails.delete(url)) log('Feed answering again — data live');
        return data;
    }, err => {
        const good = jsonGood.get(url);
        if (good && Date.now() - good.at < STALE_MAX_MS) {
            if (!jsonFails.has(url)) { jsonFails.set(url, Date.now()); log('Feed failed — showing cached data:', err.message); }
            return good.data;
        }
        if (jsonCache.get(url) && jsonCache.get(url).promise === promise) jsonCache.delete(url); // retry on the next poll
        throw err;
    });
    jsonCache.set(url, { at: now, promise });
    return promise;
}

// GET a URL as parsed JSON. The socket timeout only fires when the connection
// goes quiet, so FETCH_DEADLINE_MS caps the whole request, and the promise
// settles exactly once whichever way it ends.
const FETCH_DEADLINE_MS = 20_000;

function httpsGetJson(url) {
    return new Promise((resolve, reject) => {
        let settled = false, deadline = null;
        const settle = (fn, value) => { if (settled) return; settled = true; clearTimeout(deadline); fn(value); };

        const req = https.get(url, { headers: { 'User-Agent': 'StreamDeckMLBScoreboard/1.0' } }, res => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('error', e => settle(reject, e));
            res.on('end', () => {
                try { settle(resolve, JSON.parse(body)); }
                catch (e) { settle(reject, e); }
            });
        });

        deadline = setTimeout(() => { req.destroy(); settle(reject, new Error('Request timed out')); }, FETCH_DEADLINE_MS);
        req.on('error', e => settle(reject, e));
        req.setTimeout(10_000, () => { req.destroy(); settle(reject, new Error('Request timed out')); });
    });
}

const NEXT_GAME_TTL_MS = 5 * 60_000; // off-day lookups: the schedule rarely changes, so don't ask every 30 s per key

async function fetchAllGames() {
    const url = 'https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=' + scheduleDate() + '&hydrate=linescore';
    log('Fetching:', url);
    return parseAllGames(await cachedJson(url));
}

function parseAllGames(data) {
    try {
        if (!data?.dates?.length) { log('API: no dates (off day)'); return []; }
        const games = data.dates[0].games;
        if (!games?.length) { log('API: no games'); return []; }

        // The schedule bucket's official date — use this for Gameday URLs, not each game's
        // raw UTC timestamp, which rolls to the next calendar day for West Coast/Mountain
        // evening games (e.g. 7:10pm PT = 2:10am UTC the following day).
        const officialDate = data.dates[0].date ? data.dates[0].date.replace(/-/g, '/') : '2000/01/01';

        // Sort by scheduled start time
        games.sort((a, b) => new Date(a.gameDate) - new Date(b.gameDate));

        return games.map(g => {
            const status    = g?.status?.abstractGameState;
            const detailed  = g?.status?.detailedState || '';
            const homeId    = g?.teams?.home?.team?.id;
            const awayId    = g?.teams?.away?.team?.id;
            if (!homeId || !awayId) return null;

            const homeAbr   = teamAbbr(homeId, g?.teams?.home?.team?.name);
            const awayAbr   = teamAbbr(awayId, g?.teams?.away?.team?.name);
            const matchup   = awayAbr + ' @ ' + homeAbr;
            const gamePk    = g.gamePk;
            const gameDate  = officialDate;
            const startISO  = g.gameDate || null;
            const ls        = g.linescore;
            const gameLabel = (g.doubleHeader === 'Y' || g.doubleHeader === 'S') ? 'G' + (g.gameNumber || 1) : null;

            log('Game:', matchup, '|', status, '|', detailed, gameLabel || '');

            // Special states — check detailedState first
            // Rainouts MLB cancels outright arrive as 'Final' + 'Cancelled' — catch them before the Final branch.
            if (detailed.startsWith('Cancel'))  return { state: 'ppd',   canceled: true, matchup, gamePk, gameDate, startISO, homeId, awayId, gameLabel };
            if (detailed === 'Postponed')       return { state: 'ppd',   matchup, gamePk, gameDate, startISO, homeId, awayId, gameLabel };
            if (detailed.includes('Suspended')) return { state: 'susp',  matchup, gamePk, gameDate, startISO, homeId, awayId, gameLabel };
            if (detailed.includes('Delayed')) {
                // Distinguish a pre-game delay (e.g. "Delayed Start", status still "Preview")
                // from a mid-game delay (status "Live"). MLB's linescore pre-populates a "Top 1"
                // shell with a defense/offense lineup before first pitch, so checking for
                // linescore.currentInning is NOT a reliable signal that the game has started —
                // abstractGameState is the authoritative source.
                if (status === 'Live') {
                    const homeRuns = ls?.teams?.home?.runs ?? 0;
                    const awayRuns = ls?.teams?.away?.runs ?? 0;
                    return { state: 'delay-live', matchup, homeAbbr: homeAbr, awayAbbr: awayAbr, homeId, awayId, homeRuns, awayRuns, gamePk, gameDate, startISO, gameLabel };
                }
                return { state: 'delay', matchup, time: fmtTime(startISO), gamePk, gameDate, startISO, homeId, awayId, gameLabel };
            }

            if (status === 'Preview') {
                return { state: 'preview', matchup, time: fmtTime(g.gameDate), gamePk, gameDate, startISO, homeId, awayId, gameLabel };
            }

            // The API flips abstractGameState to "Live" during pre-game warmups before first pitch.
            // Keep showing the start time until play actually begins.
            if (detailed === 'Pre-Game') {
                return { state: 'preview', matchup, time: fmtTime(startISO), gamePk, gameDate, startISO, homeId, awayId, gameLabel };
            }
            // Warmup means the game (possibly just coming out of a rain delay) is about to start —
            // the original scheduled time is stale at this point, so label it explicitly instead
            // of showing a clock that's already passed.
            if (detailed === 'Warmup') {
                return { state: 'warmup', matchup, time: fmtTime(startISO), gamePk, gameDate, startISO, homeId, awayId, gameLabel };
            }

            const homeRuns = ls?.teams?.home?.runs ?? 0;
            const awayRuns = ls?.teams?.away?.runs ?? 0;

            if (status === 'Final') {
                return { state: 'final', matchup, homeAbbr: homeAbr, awayAbbr: awayAbr, homeId, awayId, homeRuns, awayRuns, gamePk, gameDate, startISO, gameLabel };
            }

            // Live
            const inn  = ls?.currentInning || '?';
            const half = ls?.inningHalf === 'Top' ? '\u25b2' : '\u25bc';
            return { state: 'live', matchup, homeAbbr: homeAbr, awayAbbr: awayAbr, homeId, awayId, homeRuns, awayRuns, inn, half, outs: ls?.outs ?? 0, gamePk, gameDate, startISO, gameLabel };

        }).filter(Boolean);

    } catch (e) {
        log('parseAllGames error:', e.message);
        return [];
    }
}

function fmtTime(iso) {
    try { return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
    catch (e) { return '?:??'; }
}

// ── SVG button renderer ───────────────────────────────────────────────────────
function escXml(s) {
    return String(s).replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

// Accepts an array of strings (auto-sized) or { text, fs } objects (explicit size).
// ── Stacked pregame layout ────────────────────────────────────────────────────
// Every pregame / upcoming-game key, on team keys and Scoreboard keys alike:
//   AWAY            (16)
//   @ HOME          (16, with a small "@" — or "vs" at neutral sites — raised
//                    to the middle of the capitals; the whole line centered)
//   Wednesday       (11.5, gray) — the weekday; "Sat 10/24" when 7+ days out
//   12:00 PM        (11.5) — or TBD when the start time isn't set
// On game day the day line goes away and the time is shown larger (14).
// One size for every matchup in every league; settled on real hardware
// (Windows + XL, Mac + Mini) with a separate font-test plugin, 2026-10-17.
const PRE_TEAM_FS = 16, PRE_AT_FS = 10, PRE_DAY_FS = 11.5, PRE_TIME_FS = 11.5, PRE_GAMEDAY_TIME_FS = 14;
const PRE_SPACING = 1.12, PRE_DAY_COLOR = '#BBBBBB', PRE_MAX_W = 66;
// Helvetica-Bold advance widths (per 1000 em) — only used to shrink a team line
// that can't fit at 16 (e.g. G League's RCITY / VALLEY); unknown glyphs count wide.
const PRE_GLYPHS = {
    A: 722, B: 722, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278,
    J: 556, K: 722, L: 611, M: 889, N: 722, O: 778, P: 667, Q: 778, R: 722,
    S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
    0: 556, 1: 556, 2: 556, 3: 556, 4: 556, 5: 556, 6: 556, 7: 556, 8: 556, 9: 556,
    '&': 778, '-': 333, '.': 278, '@': 975, v: 556, s: 556, ' ': 278,
};
function preWidth(str, fs) {
    let u = 0;
    for (const ch of String(str)) u += PRE_GLYPHS[ch] !== undefined ? PRE_GLYPHS[ch] : 800;
    return u * fs / 1000;
}
function preFitFs(extraPx, text) {
    let fs = PRE_TEAM_FS;
    while (fs > 9 && extraPx + preWidth(text, fs) > PRE_MAX_W) fs -= 0.5;
    return fs;
}

// Day/time text for an upcoming game, by calendar days in the viewer's local time:
// game day → { day: null, time }, 1–6 days → { day: 'Thursday', time },
// 7+ days → { day: 'Sat 10/24', time }. tbd → time 'TBD'.
// A TBD game's placeholder time is often midnight Eastern, so its date is read
// in Eastern time (otherwise it would land on the day before out West).
function pregameWhen(iso, now, tbd) {
    try {
        const d = new Date(iso), n = now || new Date();
        const tz = tbd ? { timeZone: 'America/New_York' } : {};
        const ymd = x => Date.parse(x.toLocaleDateString('en-CA', tz) + 'T00:00:00Z'); // YYYY-MM-DD
        const days = Math.round((ymd(d) - ymd(n)) / 86400000);
        const time = tbd ? 'TBD' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        if (days <= 0) return { day: null, time };
        if (days < 7)  return { day: d.toLocaleDateString([], { weekday: 'long', ...tz }), time };
        return { day: d.toLocaleDateString([], { weekday: 'short', ...tz }) + ' ' + d.toLocaleDateString([], { month: 'numeric', day: 'numeric', ...tz }), time };
    } catch (e) { return { day: null, time: tbd ? 'TBD' : '' }; }
}

// Lines for a stacked pregame key. `last` (a line or an array of lines) replaces
// the day/time lines (PPD / DELAY / WARMUP).
function pregameLines(awayAbbr, homeAbbr, neutral, day, time, last) {
    const pre = neutral ? 'vs' : '@';
    const lines = [
        { text: awayAbbr, fs: preFitFs(0, awayAbbr) },
        { home: homeAbbr, pre, afs: PRE_AT_FS, fs: preFitFs(preWidth(pre + ' ', PRE_AT_FS), homeAbbr) },
    ];
    if (Array.isArray(last)) lines.push(...last);
    else if (last) lines.push(last);
    else if (day) lines.push({ text: day, fs: PRE_DAY_FS, color: PRE_DAY_COLOR }, { text: time, fs: PRE_TIME_FS });
    else          lines.push({ text: time, fs: PRE_GAMEDAY_TIME_FS });
    lines.spacing = PRE_SPACING;
    return lines;
}

// SVG for the "@ HOME" line. Stream Deck's renderer ignores dy / baseline
// shifts, so the line is drawn twice in the same centered layout: first with
// the "@" invisible, then with only the "@" visible, lifted so its middle sits
// at the middle of the capitals. Both copies lay out identically on any font.
function preHomeLineSvg(y, fs, item, color) {
    const lift  = 0.344 * fs - 0.276 * item.afs - 0.4;
    const attrs = `x="36" text-anchor="middle" xml:space="preserve" font-family="Helvetica Neue,Arial,sans-serif" font-size="${fs}" font-weight="600" fill="${color || 'white'}"`;
    const pre   = escXml(item.pre + ' '), home = escXml(item.home);
    return `<text y="${y.toFixed(2)}" ${attrs}><tspan font-size="${item.afs}" fill="none">${pre}</tspan><tspan>${home}</tspan></text>` +
           `<text y="${(y - lift).toFixed(2)}" ${attrs}><tspan font-size="${item.afs}">${pre}</tspan><tspan fill="none">${home}</tspan></text>`;
}


// Baseball pregame keys on the stacked layout. Doubleheaders put the game number
// on the day line: "Game 2" on game day, "Sat G2" / "Sat 10/24 G2" on a later day.
function baseballPregameLines(game, last) {
    const [away, home] = String(game.matchup || '').split(' @ ');
    const tbd  = game.time === 'TBD';
    const when = game.startISO ? pregameWhen(game.startISO, new Date(), tbd) : { day: null, time: game.time };
    let day = when.day;
    if (game.gameLabel) {
        const g = game.gameLabel;
        day = !day ? 'Game ' + g.replace(/^G/, '') : (day.includes(' ') ? day : day.slice(0, 3)) + ' ' + g;
    }
    if (typeof last === 'function') return pregameLines(away, home, false, null, null, last(when, day));
    return pregameLines(away, home, false, day, when.time, last);
}

function makeImage(lines, lineSpacing = 1.4, bgColor = 'black', stale = false) {
    const W = 72, H = 72, PAD = 4, MAX_W = W - PAD * 2;

    const items = lines.map(l => {
        if (typeof l === 'string') {
            let fs = 16;
            while (fs > 8 && l.length * fs * 0.60 > MAX_W) fs--;
            return { text: l, fs };
        }
        return l;
    });

    const lineHeights = items.map(({ fs }) => fs * lineSpacing);
    const totalH      = lineHeights.reduce((a, b) => a + b, 0);
    let   y           = (H - totalH) / 2 + items[0].fs * 0.80;

    const rows = items.map((item, i) => {
        const { text, fs, color } = item;
        if (i > 0) y += lineHeights[i - 1] - items[i - 1].fs * 0.80 + fs * 0.80;
        if (item.home !== undefined) return preHomeLineSvg(y, fs, item, color);
        if ('dotFill1' in item) {
            const cy = (y - 5).toFixed(1);
            // Estimate text width so the full group [dot dot text] is centered at x=36.
            // Math: dot1X = 29 - textW/2; textX always resolves to 46.5 regardless of width.
            const estW = Array.from(item.innText.trim()).reduce(
                (w, ch) => w + (ch === ' ' ? item.innFs * 0.3 : item.innFs * 0.55), 0);
            const dot1X = (29 - estW / 2).toFixed(1);
            const dot2X = (29 - estW / 2 + 9).toFixed(1);
            return `<circle cx="${dot1X}" cy="${cy}" r="3.5" fill="${item.dotFill1}"/>` +
                   `<circle cx="${dot2X}" cy="${cy}" r="3.5" fill="${item.dotFill2}"/>` +
                   `<text x="46.5" y="${y.toFixed(1)}" text-anchor="middle" fill="#FFD700" ` +
                   `font-family="Helvetica Neue,Arial,sans-serif" font-size="${item.innFs}" font-weight="600">${escXml(item.innText)}</text>`;
        }
        return `<text x="36" y="${y.toFixed(1)}" text-anchor="middle" fill="${color || 'white'}" ` +
               `font-family="Helvetica Neue,Arial,sans-serif" font-size="${fs}" font-weight="600">${escXml(text)}</text>`;
    }).join('');

    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="144" height="144" overflow="hidden">` +
        `<rect width="${W}" height="${H}" fill="${bgColor}"/>` +
        rows + (stale ? `<circle cx="65" cy="7" r="3.2" fill="#FFB020"/>` : '') + `</svg>`;

    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

function makeFireworks(frame, winnerColor, winnerName) {
    const W = 72, H = 72;
    const cx = 36, cy = 36;
    const COLORS = [winnerColor, '#FFD700', '#FFFFFF'];

    let circles = '';
    [0, 4, 8, 12, 16, 20, 24, 28, 32, 36].forEach((startFrame, burstIdx) => {
        const f = frame - startFrame;
        if (f < 0 || f >= 6) return;
        const progress = f / 5;
        const r        = 5 + progress * 28;
        const pSize    = Math.max(0.5, 3.5 - progress * 2.5);
        const opacity  = (1 - progress * 0.65).toFixed(2);
        for (let i = 0; i < 8; i++) {
            const angle = (i * 45 + burstIdx * 22.5) * Math.PI / 180;
            const px    = (cx + r * Math.cos(angle)).toFixed(1);
            const py    = (cy + r * Math.sin(angle)).toFixed(1);
            const color = COLORS[(i + burstIdx) % COLORS.length];
            circles += `<circle cx="${px}" cy="${py}" r="${pSize.toFixed(1)}" fill="${color}" opacity="${opacity}"/>`;
        }
    });

    const throb   = Math.floor(frame / 2) % 2 === 0;
    const winSize = throb ? 20 : 16;
    let nameSize = 13;
    while (nameSize > 7 && winnerName.length * nameSize * 0.62 > 62) nameSize--;
    const nameY = throb ? 25 : 27;

    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="144" height="144" overflow="hidden">` +
        `<rect width="${W}" height="${H}" fill="black"/>` +
        circles +
        `<text x="36" y="${nameY}" text-anchor="middle" fill="white" ` +
        `font-family="Helvetica Neue,Arial,sans-serif" font-size="${nameSize}" font-weight="700">${escXml(winnerName)}</text>` +
        `<text x="36" y="50" text-anchor="middle" fill="#FFD700" ` +
        `font-family="Helvetica Neue,Arial,sans-serif" font-size="${winSize}" font-weight="800">WIN!</text>` +
        `</svg>`;

    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

async function playFireworks(context, winnerName, winnerColor) {
    if (flashing.has(context)) return;
    flashing.add(context);
    log('→ fireworks for', winnerName, winnerColor);
    try {
        for (let i = 0; i < 42; i++) {
            const img = makeFireworks(i, winnerColor, winnerName);
            ws.send(JSON.stringify({ event: 'setImage', context, payload: { image: img, target: 0 } }));
            await sleep(120);
        }
    } finally {
        flashing.delete(context);
        lastRender.delete(context);
        if (instances.has(context)) refreshAll(); // key left the screen mid-animation → nothing to redraw
    }
}

function setButton(context, lines, lineSpacing, bgColor) {
    const stale = isStale();
    const key = JSON.stringify(lines) + (stale ? '|stale' : '');
    if (!bgColor && lastRender.get(context) === key) return; // skip if unchanged
    if (!bgColor) lastRender.set(context, key);
    ws.send(JSON.stringify({ event: 'setImage', context, payload: { image: makeImage(lines, lineSpacing, bgColor, stale), target: 0 } }));
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Runs card shown after the score flash: scoring team (white) / "+# RUNS"
// (yellow), always on a black key. Fixed sizes so every card looks the same —
// "+1 RUN" through "+9 RUNS" all fit at 14pt; only +10 or more shrinks.
const RUNS_CARD_MS = 3000;

function runsCardLines(abbr, runs) {
    if (!abbr || !(runs > 0)) return null;
    const r   = '+' + runs + (runs === 1 ? ' RUN' : ' RUNS');
    const rfs = r.length <= 7 ? 14 : Math.floor(62 / (r.length * 0.62));
    const tfs = Math.min(24, Math.floor(64 / (abbr.length * 0.62)));
    return [{ text: abbr, fs: tfs }, { text: r, fs: rfs, color: '#FFD700' }];
}

// Score flash: 5 solid blinks of the color with no text (2.0 s), then the
// runs card for 3 s if there is one, then back to the score.
async function flashButton(context, color, lines, spacing, card = null) {
    if (flashing.has(context)) return;
    flashing.add(context);
    log('→ flash', color, card ? JSON.stringify(card) : '');
    try {
        for (let i = 0; i < 5; i++) {
            setButton(context, [''], spacing, color);
            await sleep(200);
            setButton(context, [''], spacing, 'black');
            await sleep(200);
        }
        if (card) {
            setButton(context, card, 1.3, 'black');
            await sleep(RUNS_CARD_MS);
        }
    } finally {
        flashing.delete(context);
        if (instances.has(context)) setButton(context, lines, spacing, 'black');
    }
}
