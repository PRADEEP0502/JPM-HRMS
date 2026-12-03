// JPM HRMS WhatsApp bot.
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
  return { text: lines.join('\n'), mentions: [...mentions] };
}

/** Last month's summary: one line per employee, the same numbers as the app's Monthly summary screen. */
function buildMonthlyMessage(monthly, only = null, title = '📊 *JPM MONTHLY ATTENDANCE*') {
  const mentions = new Set();
  const departments = only || monthly.departments;
  const lines = [title, `📅 ${monthly.monthLabel} · ${monthly.days} report day${monthly.days === 1 ? '' : 's'}`, '',
    '✅ Present · ❌ Absent · ⏰ Late · 🏃 Early out', '⌛ Short of 12h · ⚠️ Missing punch · 🕒 Hours'];
  for (const dept of departments) {
    lines.push('', DIVIDER, `🏢 *${dept.department.toUpperCase()}* (${dept.employees.length})`);
    if (dept.hod.phone) {
      mentions.add(jidOf(dept.hod.phone));
      lines.push(`👤 HOD: ${dept.hod.name ? `${dept.hod.name} ` : ''}@${dept.hod.phone}`);
    } else if (dept.hod.name) lines.push(`👤 HOD: ${dept.hod.name}`);
    dept.employees.forEach((p, i) => {
      lines.push('', `${i + 1}. *${p.name}* (${p.ticket})`,
        `✅ ${p.present} · ❌ ${p.absent} · ⏰ ${p.late} · 🏃 ${p.early} · ⌛ ${p.short} · ⚠️ ${p.missing} · 🕒 ${p.hours}h`);
    });
  }
  lines.push('', DIVIDER, '_Auto message · JPM HRMS_');
  return { text: lines.join('\n'), mentions: [...mentions] };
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
    const { text, mentions } = delivery.message;
    await sock.sendMessage(group.id, { text, mentions });
    writeSent([...sent, sentKey]);
    log(`${describe(delivery)} to "${group.subject}" (${mentions.length} tagged).`);
  }
  return missing;
}

async function tick() {
  if (sending) return;
  sending = true;
  try {
    const { settings, report, monthly } = await api(`/api/whatsapp/pending?today=${localDate()}`);
    if (PREVIEW) {
      if (!report) console.log('No unsent daily report in the last few days.');
      else for (const d of planDeliveries(settings, report)) console.log(`\n===== to group "${d.name}" =====\n${d.message.text}`);
      if (monthly) {
        for (const d of planDeliveries(settings, monthly, buildMonthlyMessage, 'MONTHLY ATTENDANCE')) console.log(`\n===== monthly, to group "${d.name}" =====\n${d.message.text}`);
      }
      process.exit(0);
    }
    if (state !== 'connected') return;
    const groups = Object.values(await sock.groupFetchAllParticipating());
    const findGroup = (name) => groups.find((g) => norm(g.subject) === norm(name)) || null;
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
    if (monthly && localTime() >= settings.sendTime) {
      const deliveries = planDeliveries(settings, monthly, buildMonthlyMessage, 'MONTHLY ATTENDANCE');
      const notFound = await deliver(deliveries, `month:${monthly.month}`, findGroup,
        (d) => `Sent ${monthly.monthLabel} monthly ${d.main ? 'report' : 'department report'}`);
      notFound.forEach((n) => missing.add(n));
      if (deliveries.length && !notFound.length) await api('/api/whatsapp/sent', { method: 'POST', body: JSON.stringify({ month: monthly.month }) });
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
  sock = makeWASocket({ version, auth, logger: pino({ level: 'silent' }), browser: ['JPM HRMS', 'Chrome', '1.0'] });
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
  log(`JPM WhatsApp bot starting. API: ${API}`);
  void connect();
  setInterval(() => { void tick(); }, CHECK_EVERY_MS);
}
