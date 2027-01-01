// P-HRMS WhatsApp bot.
// Runs on an always-on office PC. On the 1st of each month it also posts last month's summary for
// every employee (present, absent, late, early out, short of 12h, missing punch, hours). Once a day, at the send time HR sets in the app, it posts the newest
// imported attendance report's present / absent / late / early-departure / missing-punch summary to a
// WhatsApp group, department by department in the order HR sets, tagging each
// department's HOD and the employee. First run: scan the QR code with the WhatsApp account that is a
// member of the group (WhatsApp > Linked devices > Link a device).
//
//   npm install          (once)
//   npm start            (keep running)
//   npm run preview      (print the next message without sending it)

// The WhatsApp encryption library (libsignal) prints harmless session noise straight to the console
// ("Closing session", "Bad MAC", ...) after a restart. Hide it so the bot window stays readable.
const SIGNAL_NOISE = /^(Closing (open |stale open )?session|Opening session|Failed to decrypt message|Session error|Removing old closed session|Migrating session|Decrypted message with closed session|Session already (closed|open))/;
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    if (typeof args[0] === 'string' && SIGNAL_NOISE.test(args[0])) return;
    original(...args);
  };
}

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const CONFIG_FILE = path.join(__dirname, 'config.json');
if (!fs.existsSync(CONFIG_FILE)) {
  console.error('config.json not found. Copy config.example.json to config.json and fill in apiUrl and botToken.');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
const API = String(config.apiUrl || '').replace(/\/+$/, '');
const TOKEN = String(config.botToken || '');
if (!API || !TOKEN) {
  console.error('config.json needs both apiUrl and botToken.');
  process.exit(1);
}

const PREVIEW = process.argv.includes('--preview');
const CHECK_EVERY_MS = 60 * 1000;
const log = (...args) => console.log(new Date().toLocaleString('en-IN'), '-', ...args);

let sock = null;
let state = 'starting';
let groupFound = null;
let lastError = null;
let sending = false;
// WhatsApp answers "rate-overlimit" when the group list is asked for too often, so it is kept for a while.
const GROUPS_KEEP_MS = 30 * 60 * 1000;   // normally ask again after 30 minutes
const GROUPS_RETRY_MS = 5 * 60 * 1000;   // a group is missing: ask again, but not more than every 5 minutes
const SEND_GAP_MS = 3000;                // pause between two messages
let groupCache = null;
let groupCacheAt = 0;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function getGroups(refresh = false) {
  const age = Date.now() - groupCacheAt;
  if (groupCache && age < (refresh ? GROUPS_RETRY_MS : GROUPS_KEEP_MS)) return groupCache;
  try {
    groupCache = Object.values(await sock.groupFetchAllParticipating());
    groupCacheAt = Date.now();
  } catch (error) {
    if (!groupCache) throw error;
    groupCacheAt = Date.now();   // keep using the old list; ask WhatsApp again later
    log('Could not refresh the group list, using the saved one:', error.message);
  }
  return groupCache;
}

async function api(pathname, options = {}) {
  const response = await fetch(`${API}${pathname}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'X-Bot-Token': TOKEN, ...(options.headers || {}) },
    signal: AbortSignal.timeout(90 * 1000), // Render free instances can take ~60 s to wake up
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message || `API ${pathname} failed (${response.status})`);
  return body;
}

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localTime = (d = new Date()) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const jidOf = (phone) => `${phone}@s.whatsapp.net`;

// Dates already posted from this PC, so a failed "sent" call to the server never causes a double post.
const SENT_FILE = path.join(__dirname, 'sent.json');
const readSent = () => { try { return JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')); } catch { return []; } };
const writeSent = (dates) => fs.writeFileSync(SENT_FILE, JSON.stringify(dates.slice(-60)));

const DIVIDER = '━━━━━━━━━━━━━━━━';
const minutesText = (min) => (min >= 60 ? `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m` : `${min} min`);

/**
 * Build the group message text and the list of JIDs to tag. Names come first so they line up; tags go at the end.
 * `only` limits it to some departments (a department's own group); `title` replaces the heading.
 */
function buildMessage(report, only = null, title = '📋 *JPM ATTENDANCE REPORT*') {
  const mentions = new Set();
  const tag = (person) => {
    if (!person.phone) return '';
    mentions.add(jidOf(person.phone));
    return ` @${person.phone}`;
  };
  const day = new Date(`${report.date}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'long' });
  // Departments arrive in the order HR chose in Settings.
  const departments = (only || report.departments).map((d) => ({
    ...d, present: d.present || 0, absent: d.absent || [], early: d.early || [],
  }));
  const total = (pick) => departments.reduce((n, d) => n + pick(d), 0);
  const listFor = (title, people, detail = () => '') => {
    if (!people.length) return;
    lines.push('', `${title} (${people.length})*`);
    people.forEach((p, i) => lines.push(`${i + 1}. ${p.name} (${p.ticket})${detail(p)}${tag(p)}`));
  };

  const lines = [title, `📅 ${report.dateLabel} (${day})`, ''];
  lines.push(
    `✅ Present: *${total((d) => d.present)}*`,
    `❌ Absent: *${total((d) => d.absent.length)}*`,
    `⏰ Late arrivals: *${total((d) => d.late.length)}*`,
    `🏃 Early departures: *${total((d) => d.early.length)}*`,
    `⚠️ Missing punches: *${total((d) => d.missing.length)}*`,
  );

  for (const dept of departments) {
    lines.push('', DIVIDER, `🏢 *${dept.department.toUpperCase()}*`);
    if (dept.hod.name || dept.hod.phone) lines.push(`👤 HOD: ${dept.hod.name || ''}${tag(dept.hod)}`.replace(/HOD: {2}@/, 'HOD: @'));
    lines.push(`✅ Present: ${dept.present} · ❌ Absent: ${dept.absent.length}`);
    listFor('❌ *Absent', dept.absent);
    listFor('⏰ *Late arrivals', dept.late, (p) => ` – ${minutesText(p.lateMinutes)}`);
    listFor('🏃 *Early departures', dept.early, (p) => ` – ${minutesText(p.earlyMinutes)} early`);
    listFor('⚠️ *Missing punches', dept.missing);
    if (!dept.absent.length && !dept.late.length && !dept.early.length && !dept.missing.length) {
      lines.push('👍 All present, on time, punches complete.');
    }
  }
  lines.push('', DIVIDER, '_Auto message · JPM HRMS_');
  // Sent as pictures (overview + one per department); the text above is the fallback.
  return { text: lines.join('\n'), mentions: [...mentions], images: dailyImages(report, departments, title) };
}

/** "01 Dec 2026 – 31 Dec 2026": the first and last report day (or the whole month for an older server). */
function monthRange(monthly) {
  if (monthly.fromLabel && monthly.toLabel) return `${monthly.fromLabel} – ${monthly.toLabel}`;
  const [y, m] = monthly.month.split('-').map(Number);
  const fmt = (d) => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  return `${fmt(new Date(y, m - 1, 1))} – ${fmt(new Date(y, m, 0))}`;
}

/** Last month's summary: one line per employee, the same numbers as the app's Monthly summary screen. */
function buildMonthlyMessage(monthly, only = null, title = '📊 *JPM MONTHLY ATTENDANCE*') {
  const mentions = new Set();
  const departments = only || monthly.departments;
  const lines = [title, `📅 ${monthRange(monthly)} · ${monthly.days} report day${monthly.days === 1 ? '' : 's'}`, '',
    '✅ Present · ❌ Absent · ⏰ Late · 🏃 Early out', '⌛ Short of 12h · ⚠️ Missing punch · 🕒 Hours'];
  for (const dept of departments) {
    lines.push('', DIVIDER, `🏢 *${dept.department.toUpperCase()}* (${dept.employees.length})`);
    if (dept.hod.phone) {
      mentions.add(jidOf(dept.hod.phone));
      lines.push(`👤 HOD: ${dept.hod.name ? `${dept.hod.name} ` : ''}@${dept.hod.phone}`);
    } else if (dept.hod.name) lines.push(`👤 HOD: ${dept.hod.name}`);
    dept.employees.forEach((p, i) => {
      lines.push('', `${i + 1}. *${p.name}* (${p.ticket})`,
        `✅ ${p.present}/${p.attendancePct}% · ❌ ${p.absent} · ⏰ ${p.late} (${p.latePct}%) · 🏃 ${p.early} · ⌛ ${p.short}${p.short > 0 ? ` (${p.shortPct}%${p.shortMin > 0 ? `, ${minutesText(p.shortMin)} less` : ''})` : ''} · ⚠️ ${p.missing} · 🕒 ${p.hours}h`);
    });
  }
  lines.push('', DIVIDER, '_Auto message · JPM HRMS_');
  // Sent as table pictures (one per department, long ones split); the text above is the fallback.
  return { text: lines.join('\n'), mentions: [...mentions], images: monthlyImages(monthly, departments) };
}

// ── Monthly report as a picture ─────────────────────────────────────────────
const ROWS_PER_IMAGE = 35;   // more rows than this and WhatsApp shrinks the picture too much to read
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** One table picture (as SVG) per department, or per 35 employees; each with its caption and HOD tag. */
function monthlyImages(monthly, departments, colours = MONTHLY_COLOURS, periodWord = 'Monthly', captionWord = 'MONTHLY ATTENDANCE', titleSuffix = () => '') {
  const images = [];
  for (const dept of departments) {
    const chunks = [];
    for (let i = 0; i < dept.employees.length; i += ROWS_PER_IMAGE) chunks.push(dept.employees.slice(i, i + ROWS_PER_IMAGE));
    chunks.forEach((rows, part) => {
      const partLabel = chunks.length > 1 ? ` (${part + 1}/${chunks.length})` : '';
      const hod = part === 0 && dept.hod.phone ? dept.hod : null;
      const caption = [`📊 *${dept.department.toUpperCase()} – ${captionWord}*${partLabel}${titleSuffix(dept)}`, `📅 ${monthRange(monthly)}`,
        ...(part === 0 && (dept.hod.name || dept.hod.phone) ? [`👤 HOD: ${dept.hod.name || ''}${hod ? ` @${hod.phone}` : ''}`.replace('HOD:  @', 'HOD: @')] : [])].join('\n');
      images.push({ svg: tableSvg(monthly, dept, rows, part * ROWS_PER_IMAGE, partLabel, colours, periodWord), caption, mentions: hod ? [jidOf(hod.phone)] : [] });
    });
  }
  return images;
}

// The company logo (whatsapp-bot/logo.png), shown small at the top left of every report picture.
const LOGO = (() => {
  try { return `data:image/png;base64,${fs.readFileSync(path.join(__dirname, 'logo.png')).toString('base64')}`; } catch { return null; }
})();
const FONT = 'Segoe UI, Arial, sans-serif';

// Daily pictures are green, monthly pictures are dark blue, weekly pictures are purple — each report easy to tell apart.
const DAILY_COLOURS = { bar: '#1f5f4a', sub: '#cfe6dc' };
const MONTHLY_COLOURS = { bar: '#1e3f6e', sub: '#cddbef' };
const WEEKLY_COLOURS = { bar: '#5b3a8e', sub: '#e2d6f4' };

/** Title bar (104 px high) with the logo in a white circle, a title and a second line. */
function headerSvg(W, title, subtitle, colours = DAILY_COLOURS) {
  const x = LOGO ? 124 : 32;
  return [`<rect width="${W}" height="104" fill="${colours.bar}"/>`,
    ...(LOGO ? ['<circle cx="70" cy="52" r="42" fill="#ffffff"/>',
      '<clipPath id="logo"><circle cx="70" cy="52" r="40"/></clipPath>',
      `<image href="${LOGO}" x="30" y="12" width="80" height="80" clip-path="url(#logo)"/>`] : []),
    `<text x="${x}" y="50" font-size="30" font-weight="700" fill="#ffffff">HDR · ${xml(title)}</text>`,
    `<text x="${x}" y="84" font-size="20" fill="${colours.sub}">${xml(subtitle)}</text>`].join('');
}

// ── Daily report as pictures ────────────────────────────────────────────────
/**
 * The day's report as pictures: with more than one department, first an overview (one line per
 * department), then one picture per department listing who was absent, late, left early or missed a punch.
 * In an overview, departments with nothing to report get no picture of their own.
 */
function dailyImages(report, departments, title) {
  const day = new Date(`${report.date}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'long' });
  const dateText = `${report.dateLabel} (${day})`;
  const images = [];
  const sum = (pick) => departments.reduce((n, d) => n + pick(d), 0);
  const withOverview = departments.length > 1;
  if (withOverview) {
    const totals = { present: sum((d) => d.present), absent: sum((d) => d.absent.length), late: sum((d) => d.late.length),
      early: sum((d) => d.early.length), missing: sum((d) => d.missing.length) };
    images.push({
      svg: overviewSvg(dateText, departments, totals),
      caption: [title, `📅 ${dateText}`, `✅ Present *${totals.present}* · ❌ Absent *${totals.absent}* · ⏰ Late *${totals.late}*`,
        `🏃 Early *${totals.early}* · ⚠️ Missing punch *${totals.missing}*`].join('\n'),
      mentions: [],
    });
  }
  for (const dept of departments) {
    const rows = [
      ...dept.absent.map((p) => ({ p, status: 'ABSENT', colour: '#c0392b', detail: '' })),
      ...dept.late.map((p) => ({ p, status: 'LATE', colour: '#b7791f', detail: `${minutesText(p.lateMinutes)} late` })),
      ...dept.early.map((p) => ({ p, status: 'EARLY OUT', colour: '#b7791f', detail: `${minutesText(p.earlyMinutes)} early` })),
      ...dept.missing.map((p) => ({ p, status: 'MISSING PUNCH', colour: '#c0392b', detail: '' })),
    ];
    if (withOverview && !rows.length) continue;
    const chunks = [];
    for (let i = 0; i < rows.length; i += ROWS_PER_IMAGE) chunks.push(rows.slice(i, i + ROWS_PER_IMAGE));
    if (!chunks.length) chunks.push([]);
    chunks.forEach((part, n) => {
      const partLabel = chunks.length > 1 ? ` (${n + 1}/${chunks.length})` : '';
      const mentions = new Set();
      const tag = (person) => { if (!person.phone) return ''; mentions.add(jidOf(person.phone)); return `@${person.phone}`; };
      const lines = [`📋 *${dept.department.toUpperCase()} – ATTENDANCE*${partLabel}`, `📅 ${dateText}`];
      if (n === 0 && (dept.hod.name || dept.hod.phone)) lines.push(`👤 HOD: ${[dept.hod.name, tag(dept.hod)].filter(Boolean).join(' ')}`);
      const tags = part.map((r) => tag(r.p)).filter(Boolean);
      if (tags.length) lines.push(tags.join(' '));
      images.push({ svg: deptDaySvg(dept, dateText, part, n * ROWS_PER_IMAGE, partLabel), caption: lines.join('\n'), mentions: [...mentions] });
    });
  }
  return images;
}

/** Overview picture: one line per department, totals at the bottom. */
function overviewSvg(dateText, departments, totals) {
  const W = 1240, ROW = 48, TOP = 168;
  const cols = [['DEPARTMENT', 32, 'start'], ['PRESENT', 620, 'middle', 'present', '#1f7a52'], ['ABSENT', 750, 'middle', 'absent', '#c0392b'],
    ['LATE', 870, 'middle', 'late', '#b7791f'], ['EARLY OUT', 1000, 'middle', 'early', '#b7791f'], ['MISSING PUNCH', 1150, 'middle', 'missing', '#c0392b']];
  const lines = [...departments.map((d) => ({ name: d.department.toUpperCase(), present: d.present, absent: d.absent.length,
    late: d.late.length, early: d.early.length, missing: d.missing.length })), { name: 'TOTAL', total: true, ...totals }];
  const H = TOP + lines.length * ROW + 64;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="${FONT}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    headerSvg(W, 'JPM Attendance report', `${dateText} · ${departments.length} departments`),
    `<rect y="104" width="${W}" height="64" fill="#f3f6f5"/>`];
  for (const [head, x, anchor] of cols) out.push(`<text x="${x}" y="142" font-size="15" font-weight="600" fill="#5b6b75" text-anchor="${anchor}">${head}</text>`);
  lines.forEach((l, i) => {
    const y = TOP + i * ROW;
    if (l.total) out.push(`<rect y="${y}" width="${W}" height="${ROW}" fill="#e8f1ed"/>`);
    else if (i % 2) out.push(`<rect y="${y}" width="${W}" height="${ROW}" fill="#f8faf9"/>`);
    out.push(`<line x1="0" x2="${W}" y1="${y + ROW}" y2="${y + ROW}" stroke="#e6ecea"/>`);
    out.push(`<text x="32" y="${y + 31}" font-size="18" font-weight="${l.total ? 700 : 600}" fill="#1d2b36">${xml(l.name)}</text>`);
    for (const [, x, anchor, key, colour] of cols) {
      if (!key) continue;
      const zero = l[key] === 0;
      out.push(`<text x="${x}" y="${y + 31}" font-size="19" text-anchor="${anchor}" font-weight="${zero ? 400 : 700}" fill="${zero ? '#b8c4ca' : colour}">${l[key]}</text>`);
    }
  });
  out.push(`<text x="32" y="${H - 24}" font-size="14" fill="#9aa8b0">Auto report · JPM HRMS</text>`, '</svg>');
  return out.join('');
}

/** One department's day: five counts, then everyone absent, late, early out or with a missing punch. */
function deptDaySvg(dept, dateText, rows, offset, partLabel) {
  const W = 1240, ROW = 52, STATS = 104, TOP = 104 + STATS + 64;
  const stats = [['PRESENT', dept.present, '#1f7a52'], ['ABSENT', dept.absent.length, '#c0392b'], ['LATE', dept.late.length, '#b7791f'],
    ['EARLY OUT', dept.early.length, '#b7791f'], ['MISSING PUNCH', dept.missing.length, '#c0392b']];
  const empty = !rows.length;
  const H = TOP + (empty ? 80 : rows.length * ROW) + 64;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="${FONT}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    headerSvg(W, `${dept.department.toUpperCase()} · Daily attendance${partLabel}`,
      `${dateText}${dept.hod.name ? ` · HOD: ${dept.hod.name}` : ''}`)];
  const boxW = (W - 64 - 4 * 16) / 5;
  stats.forEach(([label, value, colour], i) => {
    const x = 32 + i * (boxW + 16);
    out.push(`<rect x="${x}" y="122" width="${boxW}" height="70" rx="10" fill="#f6f8f7" stroke="#e3e9e6"/>`,
      `<rect x="${x}" y="122" width="6" height="70" rx="3" fill="${colour}"/>`,
      `<text x="${x + 22}" y="150" font-size="14" font-weight="600" fill="#5b6b75">${label}</text>`,
      `<text x="${x + 22}" y="181" font-size="26" font-weight="700" fill="${value ? colour : '#b8c4ca'}">${value}</text>`);
  });
  out.push(`<rect y="${TOP - 64}" width="${W}" height="64" fill="#f3f6f5"/>`);
  for (const [head, x] of [['#', 32], ['EMPLOYEE', 80], ['STATUS', 640], ['DETAIL', 900]]) {
    out.push(`<text x="${x}" y="${TOP - 26}" font-size="15" font-weight="600" fill="#5b6b75">${head}</text>`);
  }
  if (empty) out.push(`<text x="32" y="${TOP + 48}" font-size="20" font-weight="600" fill="#1f7a52">All present, on time, punches complete.</text>`);
  rows.forEach(({ p, status, colour, detail }, i) => {
    const y = TOP + i * ROW;
    if (i % 2) out.push(`<rect y="${y}" width="${W}" height="${ROW}" fill="#f8faf9"/>`);
    out.push(`<line x1="0" x2="${W}" y1="${y + ROW}" y2="${y + ROW}" stroke="#e6ecea"/>`,
      `<text x="32" y="${y + 33}" font-size="17" fill="#7a8a93">${offset + i + 1}</text>`,
      `<text x="80" y="${y + 24}" font-size="18" font-weight="600" fill="#1d2b36">${xml(p.name)}</text>`,
      `<text x="80" y="${y + 44}" font-size="14" fill="#7a8a93">${xml(p.ticket)}</text>`,
      `<rect x="640" y="${y + 13}" width="${status.length * 10.5 + 24}" height="27" rx="13" fill="${colour}" fill-opacity="0.12"/>`,
      `<text x="652" y="${y + 32}" font-size="14" font-weight="700" fill="${colour}">${status}</text>`,
      `<text x="900" y="${y + 33}" font-size="18" fill="#1d2b36">${xml(detail)}</text>`);
  });
  out.push(`<text x="32" y="${H - 24}" font-size="14" fill="#9aa8b0">Auto report · JPM HRMS</text>`, '</svg>');
  return out.join('');
}

const shortDays = (p) => p.short;

function tableSvg(monthly, dept, rows, offset, partLabel, colours = MONTHLY_COLOURS, periodWord = 'Monthly') {
  const W = 1500, ROW = 52, TOP = 168;
  const cols = [ // [heading, x, align, value, colour when above zero, suffix]
    ['#', 32, 'start', (p, i) => offset + i + 1, null],
    ['EMPLOYEE', 80, 'start', null, null],
    // Monthly: working days (25), then days present with the attendance % ("22/88%"); weekly keeps two columns.
    ...(periodWord === 'Monthly'
      ? [['WORKING DAYS', 445, 'middle', () => monthly.days, '#1d2b36'],
        ['PRESENT / %', 568, 'middle', (p) => (p.present ? `${p.present}/${p.attendancePct}%` : 0), '#1f7a52']]
      : [['PRESENT', 460, 'middle', (p) => p.present, '#1f7a52'],
        ['ATTENDANCE %', 575, 'middle', (p) => p.attendancePct, '#1f7a52', '%']]),
    ['ABSENT', 685, 'middle', (p) => p.absent, '#c0392b'],
    ['LATE', 775, 'middle', (p) => p.late, '#b7791f'],
    ['LATE %', 870, 'middle', (p) => p.latePct, '#b7791f', '%'],
    ['EARLY OUT', 975, 'middle', (p) => p.early, '#b7791f'],
    ['SHORT OF 12H', 1110, 'middle', shortDays, '#b7791f'],
    ['MISSING PUNCH', 1260, 'middle', (p) => p.missing, '#c0392b'],
    ['HOURS', 1430, 'middle', (p) => `${p.hours}`, '#1d2b36'],
  ];
  const H = TOP + rows.length * ROW + 64;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="${FONT}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    headerSvg(W, `${dept.department.toUpperCase()} · ${periodWord} attendance${partLabel}`,
      `${monthRange(monthly)} · ${monthly.days} report day${monthly.days === 1 ? '' : 's'} · ${dept.employees.length} employees`, colours),
    `<rect y="104" width="${W}" height="64" fill="#eef2f8"/>`];
  for (const [head, x, anchor] of cols) out.push(`<text x="${x}" y="142" font-size="15" font-weight="600" fill="#5b6b75" text-anchor="${anchor}">${head}</text>`);
  rows.forEach((p, i) => {
    const y = TOP + i * ROW;
    if (i % 2) out.push(`<rect y="${y}" width="${W}" height="${ROW}" fill="#f8faf9"/>`);
    out.push(`<line x1="0" x2="${W}" y1="${y + ROW}" y2="${y + ROW}" stroke="#e6ecea"/>`);
    out.push(`<text x="80" y="${y + 24}" font-size="18" font-weight="600" fill="#1d2b36">${xml(p.name)}</text>`,
      `<text x="80" y="${y + 44}" font-size="14" fill="#7a8a93">${xml(p.ticket)}</text>`);
    for (const [, x, anchor, value, colour, suffix] of cols) {
      if (!value) continue;
      const v = value(p, i);
      const zero = Number(v) === 0;
      const text = `${v}${suffix || ''}`;
      // Short of 12h: the count, and under it its % of present days plus how much time was missing in total.
      const shortSub = value === shortDays && !zero
        ? [`${p.shortPct}%`, p.shortMin > 0 ? `${minutesText(p.shortMin)} less` : ''].filter(Boolean).join(' · ') : '';
      out.push(`<text x="${x}" y="${y + (shortSub ? 25 : 33)}" font-size="19" text-anchor="${anchor}" font-weight="${colour && !zero ? 700 : 400}" fill="${!colour ? '#7a8a93' : zero ? '#b8c4ca' : colour}">${xml(text)}</text>`);
      if (shortSub) out.push(`<text x="${x}" y="${y + 44}" font-size="13" text-anchor="${anchor}" fill="#9a6a1a">${xml(shortSub)}</text>`);
    }
  });
  out.push(`<text x="32" y="${H - 24}" font-size="14" fill="#9aa8b0">Auto report · JPM HRMS</text>`, '</svg>');
  return out.join('');
}

async function svgToPng(svg) {
  const sharp = require('sharp'); // comes with the WhatsApp library
  return sharp(Buffer.from(svg), { density: 144 }).png().toBuffer();
}

// ── Weekly report (Monday to Saturday; Sunday is the weekly off) ───────────
/** How this week's overall attendance compares with last week's, e.g. "▲ 2.3% vs last week". Blank if
 * there's no previous week to compare against. */
function weeklyTrendText(weekly) {
  if (weekly.overallTrend === null || weekly.overallTrend === undefined) return '';
  if (weekly.overallTrend > 0) return `▲ ${weekly.overallTrend}% vs last week`;
  if (weekly.overallTrend < 0) return `▼ ${Math.abs(weekly.overallTrend)}% vs last week`;
  return 'steady, no change vs last week';
}

/** Last week's summary: one line per department with its own attendance %, plus the overall company %.
 * No per-employee breakdown here — that's still on the daily and monthly reports. */
function buildWeeklyMessage(weekly, only = null, title = '📈 *JPM WEEKLY ATTENDANCE*') {
  const mentions = new Set();
  const departments = only || weekly.departments;
  const trend = weeklyTrendText(weekly);
  const lines = [title, `📅 ${monthRange(weekly)} · ${weekly.days} report day${weekly.days === 1 ? '' : 's'}`,
    `📊 Overall attendance: *${weekly.overallPct}%*${trend ? ` (${trend})` : ''}`, ''];
  for (const dept of departments) {
    lines.push(`🏢 *${dept.department.toUpperCase()}* (${dept.employees.length}) · *${dept.attendancePct}%* attendance`);
    if (dept.hod.phone) {
      mentions.add(jidOf(dept.hod.phone));
      lines.push(`👤 HOD: ${dept.hod.name ? `${dept.hod.name} ` : ''}@${dept.hod.phone}`);
    } else if (dept.hod.name) lines.push(`👤 HOD: ${dept.hod.name}`);
  }
  lines.push('', DIVIDER, '_Auto message · JPM HRMS_');
  // Sent as a single overview table picture; the text above is the fallback.
  return { text: lines.join('\n'), mentions: [...mentions], images: weeklyImages(weekly, departments) };
}

/** Overview picture: one row per department with its own attendance %, plus an OVERALL row for the whole company. */
function weeklyOverviewSvg(weekly, departments) {
  const W = 1240, ROW = 52, TOP = 168;
  const cols = [ // [heading, x, align, key, colour, suffix]
    ['EMPLOYEES', 560, 'middle', 'count', null],
    ['ATTENDANCE %', 760, 'middle', 'pct', '#1f7a52', '%'],
    ['LATE (DAYS)', 980, 'middle', 'lateDays', '#b7791f'],
    ['ABSENT (DAYS)', 1150, 'middle', 'absentDays', '#c0392b'],
  ];
  const rows = departments.map((d) => ({
    name: d.department.toUpperCase(), count: d.employees.length, pct: d.attendancePct,
    lateDays: d.employees.reduce((n, p) => n + p.late, 0), absentDays: d.employees.reduce((n, p) => n + p.absent, 0),
  }));
  rows.push({ name: 'OVERALL', total: true, count: rows.reduce((n, r) => n + r.count, 0), pct: weekly.overallPct,
    lateDays: rows.reduce((n, r) => n + r.lateDays, 0), absentDays: rows.reduce((n, r) => n + r.absentDays, 0) });
  const trend = weeklyTrendText(weekly);
  const H = TOP + rows.length * ROW + 64;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="${FONT}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    headerSvg(W, 'Weekly attendance — overview', `${monthRange(weekly)} · ${weekly.days} report day${weekly.days === 1 ? '' : 's'} · ${departments.length} departments${trend ? ` · ${trend}` : ''}`, WEEKLY_COLOURS),
    `<rect y="104" width="${W}" height="64" fill="#f3eefa"/>`];
  out.push(`<text x="32" y="142" font-size="15" font-weight="600" fill="#5b6b75">DEPARTMENT</text>`);
  for (const [head, x, anchor] of cols) out.push(`<text x="${x}" y="142" font-size="15" font-weight="600" fill="#5b6b75" text-anchor="${anchor}">${head}</text>`);
  rows.forEach((r, i) => {
    const y = TOP + i * ROW;
    if (r.total) out.push(`<rect y="${y}" width="${W}" height="${ROW}" fill="#efe4fa"/>`);
    else if (i % 2) out.push(`<rect y="${y}" width="${W}" height="${ROW}" fill="#f8faf9"/>`);
    out.push(`<line x1="0" x2="${W}" y1="${y + ROW}" y2="${y + ROW}" stroke="#e6ecea"/>`);
    out.push(`<text x="32" y="${y + 33}" font-size="18" font-weight="${r.total ? 700 : 600}" fill="#1d2b36">${xml(r.name)}</text>`);
    for (const [, x, anchor, key, colour, suffix] of cols) {
      const v = r[key];
      const zero = Number(v) === 0;
      out.push(`<text x="${x}" y="${y + 33}" font-size="19" text-anchor="${anchor}" font-weight="${r.total || (colour && !zero) ? 700 : 400}" fill="${!colour ? '#1d2b36' : zero ? '#b8c4ca' : colour}">${xml(v)}${suffix || ''}</text>`);
    }
  });
  out.push(`<text x="32" y="${H - 24}" font-size="14" fill="#9aa8b0">Auto report · JPM HRMS</text>`, '</svg>');
  return out.join('');
}

/** Weekly report pictures: first the overview table with each department's own attendance % and the
 * overall company %, then one per-employee table per department (same shape as the monthly report). */
function weeklyImages(weekly, departments) {
  const overview = {
    svg: weeklyOverviewSvg(weekly, departments),
    caption: [`📈 *JPM WEEKLY ATTENDANCE – OVERVIEW*`, `📅 ${monthRange(weekly)}`, `📊 Overall attendance: *${weekly.overallPct}%*`].join('\n'),
    mentions: [],
  };
  return [overview, ...monthlyImages(weekly, departments, WEEKLY_COLOURS, 'Weekly', 'WEEKLY ATTENDANCE')];
}

// ── Weekly executive summary (separate WhatsApp group) ─────────────────────
/** Total workforce, average %, total present/absent, best/worst day, a daily attendance trend
 * chart, and the week-on-week change — a one-picture summary for management. */
function weeklySummarySvg(weekly) {
  const s = weekly.summary;
  const W = 1000;
  const tiles = [
    ['TOTAL WORKFORCE', s.totalWorkforce, ''],
    ['AVERAGE ATTENDANCE %', s.averageAttendancePct, '%'],
    ['TOTAL PRESENT (DAYS)', s.totalPresent, ''],
    ['TOTAL ABSENTEES (DAYS)', s.totalAbsent, ''],
    ['HIGHEST ATTENDANCE DAY', s.highestDay ? `${s.highestDay.attendancePct}%` : '—', s.highestDay ? ` (${s.highestDay.label})` : ''],
    ['LOWEST ATTENDANCE DAY', s.lowestDay ? `${s.lowestDay.attendancePct}%` : '—', s.lowestDay ? ` (${s.lowestDay.label})` : ''],
  ];
  const TILE_W = (W - 32 * 3) / 2, TILE_H = 110, TILE_TOP = 128, TILE_GAP = 20;
  const chartTop = TILE_TOP + Math.ceil(tiles.length / 2) * (TILE_H + TILE_GAP) + 36;
  const CHART_H = 220;
  const trend = s.dailyTrend || [];
  const maxPct = Math.max(100, ...trend.map((d) => d.attendancePct));
  const barW = (W - 64) / Math.max(trend.length, 1);

  const departments = weekly.departments || [];
  const MINI_W = (W - 32 * 3) / 2, MINI_CHART_H = 90, MINI_H = 40 + MINI_CHART_H + 30, MINI_GAP = 20;
  const deptTop = chartTop + CHART_H + 56;
  const deptRows = Math.ceil(departments.length / 2);
  const H = departments.length ? deptTop + deptRows * (MINI_H + MINI_GAP) + 48 : chartTop + CHART_H + 56;

  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="${FONT}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    headerSvg(W, 'Weekly attendance — summary', `${monthRange(weekly)} · ${weekly.days} report day${weekly.days === 1 ? '' : 's'}`, WEEKLY_COLOURS)];
  tiles.forEach(([label, value, suffix], i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const x = 32 + col * (TILE_W + 32), y = TILE_TOP + row * (TILE_H + TILE_GAP);
    out.push(`<rect x="${x}" y="${y}" width="${TILE_W}" height="${TILE_H}" rx="10" fill="#f8f6fc" stroke="#e6ddf2"/>`,
      `<text x="${x + 20}" y="${y + 34}" font-size="14" font-weight="600" fill="#5b6b75">${xml(label)}</text>`,
      `<text x="${x + 20}" y="${y + 78}" font-size="32" font-weight="700" fill="#3a2060">${xml(value)}<tspan font-size="18" font-weight="600" fill="#6b5a86">${xml(suffix)}</tspan></text>`);
  });
  const trendText = weeklyTrendText(weekly);
  const barsTop = chartTop + 30, barsMaxH = CHART_H - 40 - 30;
  out.push(`<text x="32" y="${chartTop - 10}" font-size="18" font-weight="700" fill="#1d2b36">Daily attendance trend${trendText ? ` — ${xml(trendText)}` : ''}</text>`);
  trend.forEach((d, i) => {
    const barH = Math.max(4, Math.round((d.attendancePct / maxPct) * barsMaxH));
    const x = 32 + i * barW, barX = x + barW * 0.2, barWidth = barW * 0.6;
    const y = barsTop + barsMaxH - barH;
    out.push(`<rect x="${barX}" y="${y}" width="${barWidth}" height="${barH}" rx="4" fill="#5b3a8e"/>`,
      `<text x="${x + barW / 2}" y="${y - 8}" font-size="14" font-weight="700" text-anchor="middle" fill="#1d2b36">${d.attendancePct}%</text>`,
      `<text x="${x + barW / 2}" y="${chartTop + CHART_H - 16}" font-size="13" text-anchor="middle" fill="#5b6b75">${xml(d.label)}</text>`);
  });
  out.push(`<line x1="32" x2="${W - 32}" y1="${chartTop + CHART_H - 40}" y2="${chartTop + CHART_H - 40}" stroke="#e6ecea"/>`);

  if (departments.length) {
    out.push(`<text x="32" y="${deptTop - 14}" font-size="18" font-weight="700" fill="#1d2b36">Department-wise attendance trend</text>`);
    departments.forEach((dept, i) => {
      const col = i % 2, row = Math.floor(i / 2);
      const x = 32 + col * (MINI_W + 32), y = deptTop + 16 + row * (MINI_H + MINI_GAP);
      const dTrend = dept.dailyTrend || [];
      const dMax = Math.max(100, ...dTrend.map((d) => d.attendancePct));
      const dBarW = (MINI_W - 16) / Math.max(dTrend.length, 1);
      const barsY = y + 40, barsH = MINI_CHART_H - 24;
      out.push(`<rect x="${x}" y="${y}" width="${MINI_W}" height="${MINI_H}" rx="10" fill="#f8f6fc" stroke="#e6ddf2"/>`,
        `<text x="${x + 16}" y="${y + 24}" font-size="14" font-weight="700" fill="#1d2b36">${xml(dept.department.toUpperCase())}</text>`,
        `<text x="${x + MINI_W - 16}" y="${y + 24}" font-size="13" font-weight="600" text-anchor="end" fill="#5b3a8e">${dept.attendancePct}%</text>`);
      dTrend.forEach((d, j) => {
        const barH = Math.max(3, Math.round((d.attendancePct / dMax) * barsH));
        const bx = x + 8 + j * dBarW, barX = bx + dBarW * 0.2, barWidth = dBarW * 0.6;
        const by = barsY + barsH - barH;
        out.push(`<rect x="${barX}" y="${by}" width="${barWidth}" height="${barH}" rx="3" fill="#8a6bb5"/>`,
          `<text x="${bx + dBarW / 2}" y="${barsY + barsH + 18}" font-size="11" text-anchor="middle" fill="#5b6b75">${xml(d.label.slice(0, 3))}</text>`);
      });
    });
  }
  out.push(`<text x="32" y="${H - 20}" font-size="14" fill="#9aa8b0">Auto report · JPM HRMS</text>`, '</svg>');
  return out.join('');
}

/** Weekly executive summary message: workforce, average %, best/worst day, trend chart and
 * week-on-week change, sent only to the management summary group. */
function buildWeeklySummaryMessage(weekly) {
  const s = weekly.summary;
  const trend = weeklyTrendText(weekly);
  const lines = ['📊 *JPM WEEKLY ATTENDANCE — SUMMARY*', `📅 ${monthRange(weekly)} · ${weekly.days} report day${weekly.days === 1 ? '' : 's'}`, '',
    `👥 Total workforce: *${s.totalWorkforce}*`, `📈 Average attendance: *${s.averageAttendancePct}%*`,
    `✅ Total present (days): *${s.totalPresent}*`, `❌ Total absentees (days): *${s.totalAbsent}*`];
  if (s.highestDay) lines.push(`🔺 Highest attendance day: *${s.highestDay.attendancePct}%* (${s.highestDay.label})`);
  if (s.lowestDay) lines.push(`🔻 Lowest attendance day: *${s.lowestDay.attendancePct}%* (${s.lowestDay.label})`);
  if (trend) lines.push(`📊 Week-on-week: *${trend}*`);
  lines.push('', DIVIDER, '_Auto message · JPM HRMS_');
  return {
    text: lines.join('\n'), mentions: [],
    images: [{ svg: weeklySummarySvg(weekly), caption: `📊 *JPM WEEKLY ATTENDANCE — SUMMARY*\n📅 ${monthRange(weekly)}`, mentions: [] }],
  };
}

const norm = (name) => String(name || '').trim().toLowerCase();

/**
 * Who gets what: the main group gets the full report; a department with its own group also gets its
 * own part there (departments sharing one group get one message together). A department group with
 * the same name as the main group is skipped, since the main group already has everything.
 */
function planDeliveries(settings, report, build = buildMessage, heading = 'ATTENDANCE') {
  const plan = new Map();
  if (settings.groupName) {
    plan.set(norm(settings.groupName), { name: settings.groupName, main: true, message: build(report) });
  }
  const byGroup = new Map();
  for (const dept of report.departments) {
    const key = norm(dept.groupName);
    if (!key || plan.has(key)) continue;
    if (!byGroup.has(key)) byGroup.set(key, { name: dept.groupName.trim(), departments: [] });
    byGroup.get(key).departments.push(dept);
  }
  for (const [key, { name, departments }] of byGroup) {
    const title = `${build === buildMessage ? '📋' : '📊'} *${departments.map((d) => d.department.toUpperCase()).join(' & ')} – ${heading}*`;
    plan.set(key, { name, main: false, message: build(report, departments, title) });
  }
  return [...plan.entries()].map(([key, value]) => ({ key, ...value }));
}

async function heartbeat() {
  try {
    await api('/api/whatsapp/heartbeat', { method: 'POST', body: JSON.stringify({ state, groupFound, lastError }) });
  } catch (error) {
    log('Heartbeat failed:', error.message);
  }
}

/**
 * Post one report to every group it belongs to. Returns the names of groups that were not found
 * (the report is then not marked as sent, so it is tried again next minute).
 */
async function deliver(deliveries, key, findGroup, describe) {
  const missing = [];
  for (const delivery of deliveries) {
    const group = findGroup(delivery.name);
    if (!group) { missing.push(delivery.name); continue; }
    const sentKey = `${key}::${delivery.key}`;
    const sent = readSent();
    // Each group is remembered on its own, so a retry never posts twice to a group that already has it.
    if (sent.includes(sentKey) || (delivery.main && sent.includes(key))) continue;
    const { text, mentions, images } = delivery.message;
    let pictures = null;
    if (images?.length) {
      try {
        // Rendered one at a time: drawing them in parallel can make sharp randomly drop the embedded logo image.
        pictures = [];
        for (const img of images) pictures.push({ ...img, png: await svgToPng(img.svg) });
      } catch (error) {
        log('Could not draw the report picture, sending it as text instead:', error.message);
      }
    }
    if (pictures) {
      for (const [i, pic] of pictures.entries()) {
        const picKey = `${sentKey}#${i}`; // a retry after a half-finished send skips the pictures already posted
        if (readSent().includes(picKey)) continue;
        await sock.sendMessage(group.id, { image: pic.png, caption: pic.caption, mentions: pic.mentions });
        writeSent([...readSent(), picKey]);
        await sleep(SEND_GAP_MS);
      }
    } else {
      await sock.sendMessage(group.id, { text, mentions });
      await sleep(SEND_GAP_MS);
    }
    writeSent([...readSent(), sentKey]);
    log(`${describe(delivery)} to "${group.subject}"${pictures ? ` as ${pictures.length} picture${pictures.length > 1 ? 's' : ''}` : ''} (${mentions.length} tagged).`);
  }
  return missing;
}

async function tick() {
  if (sending) return;
  sending = true;
  try {
    const { settings, report, monthly, weekly } = await api(`/api/whatsapp/pending?today=${localDate()}`);
    if (PREVIEW) {
      // The pictures are saved in the preview folder so they can be opened and checked.
      const folder = path.join(__dirname, 'preview');
      fs.mkdirSync(folder, { recursive: true });
      if (!report) console.log('No unsent daily report in the last few days.');
      const plans = [
        ...(report ? planDeliveries(settings, report).map((d) => ({ ...d, kind: 'daily' })) : []),
        ...(monthly ? planDeliveries(settings, monthly, buildMonthlyMessage, 'MONTHLY ATTENDANCE').map((d) => ({ ...d, kind: 'monthly' })) : []),
        ...(weekly ? planDeliveries(settings, weekly, buildWeeklyMessage, 'WEEKLY ATTENDANCE').map((d) => ({ ...d, kind: 'weekly' })) : []),
        ...(weekly && settings.weeklySummaryGroup ? [{ key: norm(settings.weeklySummaryGroup), name: settings.weeklySummaryGroup, main: true, message: buildWeeklySummaryMessage(weekly), kind: 'weekly-summary' }] : []),
      ];
      {
        for (const d of plans) {
          console.log(`\n===== ${d.kind}, to group "${d.name}" =====`);
          for (const [i, img] of d.message.images.entries()) {
            const file = path.join(folder, `${d.kind}-${d.key.replace(/[^a-z0-9]+/g, '-')}-${i + 1}.png`);
            fs.writeFileSync(file, await svgToPng(img.svg));
            console.log(`${img.caption}\n  picture: ${file}`);
          }
        }
      }
      process.exit(0);
    }
    if (state !== 'connected') return;
    let groups = await getGroups();
    const findIn = (list, name) => list.find((g) => norm(g.subject) === norm(name)) || null;
    const wanted = [settings.groupName, settings.weeklySummaryGroup, ...[report, monthly, weekly].flatMap((r) => (r?.departments || []).map((d) => d.groupName))]
      .filter((name) => name && name.trim());
    if (wanted.some((name) => !findIn(groups, name))) groups = await getGroups(true);   // maybe a new group
    const findGroup = (name) => findIn(groups, name);
    groupFound = settings.groupName ? Boolean(findGroup(settings.groupName)) : null;
    lastError = settings.groupName && !groupFound ? `Group "${settings.groupName}" not found. Is this WhatsApp number a member?` : null;
    if (!settings.enabled) return;
    const missing = new Set();

    if (report && (report.resend || localTime() >= settings.sendTime)) { // "Send again" goes out straight away
      const deliveries = planDeliveries(settings, report);
      if (!deliveries.length) { lastError = 'No WhatsApp group is set (main group or department groups).'; return; }
      const notFound = await deliver(deliveries, report.sendKey || report.date, findGroup,
        (d) => `${report.resend ? 'Re-sent' : 'Sent'} ${report.dateLabel} ${d.main ? 'full report' : 'department report'}`);
      notFound.forEach((n) => missing.add(n));
      // Tell the server (retried on the next tick if the server is asleep; the local file prevents a resend)
      if (!notFound.length) await api('/api/whatsapp/sent', { method: 'POST', body: JSON.stringify({ date: report.date }) });
    }

    // On the 1st of the month (or the next days, if this PC was off), last month's summary.
    if (monthly && (monthly.resend || localTime() >= settings.sendTime)) { // "Send again" goes out straight away
      const deliveries = planDeliveries(settings, monthly, buildMonthlyMessage, 'MONTHLY ATTENDANCE');
      const notFound = await deliver(deliveries, monthly.sendKey || `month:${monthly.month}`, findGroup,
        (d) => `${monthly.resend ? 'Re-sent' : 'Sent'} ${monthly.monthLabel} monthly ${d.main ? 'report' : 'department report'}`);
      notFound.forEach((n) => missing.add(n));
      if (deliveries.length && !notFound.length) await api('/api/whatsapp/sent', { method: 'POST', body: JSON.stringify({ month: monthly.month }) });
    }

    // Once a week, last week's (Mon–Sat) summary with attendance %, department % and an overall company %.
    if (weekly && (weekly.resend || localTime() >= settings.sendTime)) { // "Send again" goes out straight away
      const deliveries = planDeliveries(settings, weekly, buildWeeklyMessage, 'WEEKLY ATTENDANCE');
      const notFound = await deliver(deliveries, weekly.sendKey || `week:${weekly.week}`, findGroup,
        (d) => `${weekly.resend ? 'Re-sent' : 'Sent'} ${weekly.weekLabel} weekly ${d.main ? 'report' : 'department report'}`);
      notFound.forEach((n) => missing.add(n));
      if (deliveries.length && !notFound.length) await api('/api/whatsapp/sent', { method: 'POST', body: JSON.stringify({ week: weekly.week }) });
    }

    // The same week's executive summary (workforce, average %, best/worst day, trend chart), management-only.
    if (weekly && settings.weeklySummaryGroup && (weekly.resend || localTime() >= settings.sendTime)) {
      const summaryDeliveries = [{ key: norm(settings.weeklySummaryGroup), name: settings.weeklySummaryGroup, main: true, message: buildWeeklySummaryMessage(weekly) }];
      const notFound = await deliver(summaryDeliveries, `${weekly.sendKey || `week:${weekly.week}`}#summary`, findGroup,
        () => `${weekly.resend ? 'Re-sent' : 'Sent'} ${weekly.weekLabel} weekly summary`);
      notFound.forEach((n) => missing.add(n));
    }

    if (missing.size) {
      // Not marked as sent: the missing groups are tried again every minute until HR fixes the name.
      lastError = `Group${missing.size > 1 ? 's' : ''} not found: ${[...missing].map((n) => `"${n}"`).join(', ')}. Is this WhatsApp number a member, and is the name exact?`;
    }
  } catch (error) {
    lastError = error.message;
    log('Error:', error.message);
  } finally {
    sending = false;
    if (!PREVIEW) await heartbeat();
  }
}

async function connect() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth'));
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({ version, auth, logger: pino({ level: 'silent' }), browser: ['P-HRMS', 'Chrome', '1.0'] });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      state = 'waiting-for-qr';
      log('Scan this QR code: WhatsApp > Linked devices > Link a device');
      qrcode.generate(qr, { small: true });
      void heartbeat();
    }
    if (connection === 'open') {
      state = 'connected';
      log('WhatsApp connected.');
      void tick();
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        state = 'logged-out';
        lastError = 'WhatsApp logged this bot out. Delete the whatsapp-bot/auth folder and restart to scan again.';
        log(lastError);
        void heartbeat();
        return;
      }
      state = 'reconnecting';
      log('Connection closed, reconnecting in 5 s...');
      setTimeout(() => { void connect(); }, 5000);
    }
  });
}

if (PREVIEW) {
  void tick();
} else {
  log(`P-HRMS WhatsApp bot starting. API: ${API}`);
  void connect();
  setInterval(() => { void tick(); }, CHECK_EVERY_MS);
}
