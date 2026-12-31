from flask import Flask, request, jsonify
from pymongo import MongoClient, ASCENDING, UpdateOne
import os, re, uuid, json
from datetime import datetime, timedelta
from collections import defaultdict
import xlrd

app = Flask(__name__)

# ── LAZY MONGODB CONNECTION ───────────────────────────────────────────────
# Connect only when first request comes — avoids crash at startup
_client      = None
_db          = None
_records     = None
_metadata    = None

def get_db():
    global _client, _db, _records, _metadata
    if _client is None:
        MONGO_URI = os.environ.get('MONGO_URI', '')
        if not MONGO_URI:
            raise RuntimeError("MONGO_URI environment variable not set")
        _client   = MongoClient(MONGO_URI, serverSelectionTimeoutMS=10000)
        _db       = _client['jpm_hrms']
        _records  = _db['attendance_records']
        _metadata = _db['metadata']
        # Indexes
        _records.create_index([('date',   ASCENDING)])
        _records.create_index([('dept',   ASCENDING)])
        _records.create_index([('ticket', ASCENDING)])
        _records.create_index([('date',   ASCENDING), ('dept', ASCENDING)])
        _seed_employee_master()
        _apply_department_renames()
        _apply_shift_rules_once()
    return _records, _metadata

# ── DEPARTMENT RENAMES ───────────────────────────────────────────────────
# Old department name (as the eSSL report prints it) -> the name HR wants everywhere.
DEPARTMENT_RENAMES = {'production': 'Dying'}

def canonical_dept(name):
    """The department name to store: renamed if HR renamed it, otherwise unchanged."""
    name = str(name or '').strip()
    return DEPARTMENT_RENAMES.get(name.lower(), name)

def _apply_department_renames():
    """Rename departments already saved (runs at start; does nothing once everything is renamed)."""
    for old_lower, new in DEPARTMENT_RENAMES.items():
        old = re.compile(f'^{re.escape(old_lower)}$', re.I)
        _db['attendance_records'].update_many({'dept': old}, {'$set': {'dept': new}})
        _db['employee_master'].update_many({'dept': old}, {'$set': {'dept': new}})
        for doc in list(_db['pending_imports'].find({'records.dept': old}, {'records': 1})):   # imports not yet confirmed
            records = [{**r, 'dept': new} if old.match(str(r.get('dept', ''))) else r for r in doc['records']]
            _db['pending_imports'].update_one({'_id': doc['_id']}, {'$set': {'records': records}})
        # HOD / department WhatsApp group: move to the new name unless the new name already has its own
        hods = _db['wa_hods']
        for doc in list(hods.find({'department': old})):
            if hods.find_one({'department': new}):
                continue
            hods.update_one({'_id': doc['_id']}, {'$set': {'department': new}})
        settings = _db['wa_settings'].find_one({'_id': 'settings'}) or {}
        order = settings.get('departmentOrder') or []
        renamed = [new if str(d).strip().lower() == old_lower else d for d in order]
        renamed = [d for i, d in enumerate(renamed) if d not in renamed[:i]]
        if renamed != order:
            _db['wa_settings'].update_one({'_id': 'settings'}, {'$set': {'departmentOrder': renamed}})

# ── EMPLOYEE MASTER (used to work out who is absent) ─────────────────────
MASTER_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'employee_master.json')

def _seed_employee_master():
    """Sync employee_master.json into Mongo on startup.
    For every employee listed in the file, the file's name, department and active flag win
    (so a department change or "active": false in the file reaches the live DB).
    An employee marked as left in the app stays left, unless the file itself says "active".
    Employees added from the app that are not in the file are left untouched."""
    col = _db['employee_master']
    col.create_index([('ticket', ASCENDING)], unique=True)
    if not os.path.exists(MASTER_FILE):
        return
    with open(MASTER_FILE, encoding='utf-8') as fh:
        rows = json.load(fh)
    ops = []
    for r in rows:
        ticket = str(r['ticket']).strip()
        fields = {'ticket': ticket, 'name': r['name'].strip(), 'dept': canonical_dept(r['dept'])}
        update = {'$set': fields}
        if 'active' in r:
            fields['active'] = r['active'] is not False
        else:
            update['$setOnInsert'] = {'active': True}
        ops.append(UpdateOne({'ticket': ticket}, update, upsert=True))
    if ops:
        col.bulk_write(ops, ordered=False)

def get_master():
    """Active employees from the master list, keyed by ticket number."""
    get_db()
    return {e['ticket']: e for e in _db['employee_master'].find({'active': {'$ne': False}}, {'_id': 0})}

def report_dates():
    """Dates for which an attendance report has been imported."""
    _, metadata_col = get_db()
    return set(metadata_col.distinct('date'))

def is_week_off(date):
    """Sunday is the weekly off: nobody is counted absent on a Sunday (people who work it still count present)."""
    try:
        return datetime.strptime(str(date)[:10], '%Y-%m-%d').weekday() == 6
    except ValueError:
        return False

def absent_records(dates, dept=None, search=None):
    """Synthetic ABSENT rows: master employees with no punch record on an imported date (Sundays skipped)."""
    records_col, _ = get_db()
    master = get_master()
    if dept:
        master = {t: e for t, e in master.items() if e['dept'] == dept}
    if search:
        s = search.lower()
        master = {t: e for t, e in master.items() if s in e['name'].lower() or s in t.lower()}
    if not master:
        return []
    rows = []
    for d in sorted(dates):
        if is_week_off(d):
            continue
        present = set(records_col.distinct('ticket', {'date': d}))
        for t, e in master.items():
            if t not in present:
                rows.append({'date': d, 'ticket': t, 'name': e['name'], 'dept': e['dept'],
                             'status': 'ABSENT', 'late_min': 0, 'early_min': 0,
                             'hrs_decimal': 0, 'worked_hrs': ''})
    return rows

# ── EXCEL PARSER (eSSL "Daily Movement Register") ───────────────────────
# Works for both layouts seen so far:
#  * original export: ~34 columns, title "DAILY MOVEMENT REGISTER dd-mm-yyyy", merged cells
#  * re-saved "DM TODAY" style: ~19 columns, header on row 0, headers shifted by one
# Columns are found by content, not fixed positions:
#  "HH:MM Hrs" cell = worked hours; the next three numbers after it are late-in,
#  lunch-late and early-going minutes; cells like "7:56 AM-I" are punches.
WORKED_RE     = re.compile(r'^\s*(\d+):(\d+)\s*Hrs\s*$', re.I)
PUNCH_RE      = re.compile(r'^\s*(\d{1,2}):(\d{2})\s*(AM|PM)?\s*-\s*(I|O)\s*$', re.I)
TITLE_DATE_RE = re.compile(r'(\d{2}-\d{2}-\d{4})')
DAY_NAMES     = {'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'}
NOT_DEPARTMENTS = {'in', 'lunch', 'late', 'earler', 'workedhrs', 'dailymovementregister', 'juniorprocessingmill'}

def _norm(v):
    return re.sub(r'[^a-z0-9]', '', str(v).lower())

def _punch_24h(cell):
    m = PUNCH_RE.match(str(cell))
    if not m:
        return None
    h, mi, ampm, kind = int(m.group(1)), int(m.group(2)), m.group(3), m.group(4).upper()
    if ampm:
        h = h % 12 + (12 if ampm.upper() == 'PM' else 0)
    return f'{h:02d}:{mi:02d}', ('IN' if kind == 'I' else 'OUT'), str(cell).strip()

def _cell_date(v, datemode):
    if isinstance(v, float) and 20000 < v < 80000:
        return xlrd.xldate_as_datetime(v, datemode).strftime('%Y-%m-%d')
    m = re.match(r'^\s*(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\s*$', str(v))
    if m:
        try:
            return datetime(int(m.group(3)), int(m.group(2)), int(m.group(1))).strftime('%Y-%m-%d')
        except ValueError:
            return None
    return None

DUPLICATE_PUNCH_MINUTES = 30

def _minute_of(p):
    return int(p['time'][11:13]) * 60 + int(p['time'][14:16])

def clean_punches(punches):
    """Drop double-taps: the same punch type again within 30 minutes (e.g. 8:32 AM-I, 8:33 AM-I)."""
    out = []
    for p in punches or []:
        if out and out[-1]['type'] == p['type'] and (_minute_of(p) - _minute_of(out[-1])) % 1440 <= DUPLICATE_PUNCH_MINUTES:
            continue
        out.append(p)
    return out

NIGHT_SHIFT_START   = 17 * 60   # first IN at/after 5 PM = night shift
OFFICE_DEPARTMENTS  = {'office'}  # general shift with a lunch punch; every other department works 12 h shifts
SHIFT_HOURS_12H     = 12
SHORT_HOURS_GRACE_MIN = 15      # 12 h shift counts as short below 11 h 45 m

def is_office(dept):
    return str(dept or '').strip().lower() in OFFICE_DEPARTMENTS

def punch_status(punches, dept=None):
    """'INCOMPLETE' (missing punch) unless the day's punches are a clean IN→OUT sequence:
      * Office day shift: IN, OUT, IN, OUT (lunch out/in); 6 punches is also fine
      * Office night shift (first IN at/after 5 PM): IN, OUT is enough
      * every other department (12 h shifts): IN, OUT is enough (4 or 6 punches also fine)
    Double-taps are ignored first (see clean_punches)."""
    punches = clean_punches(punches)
    if not punches:
        return None
    types = [p['type'] for p in punches]
    alternating = (types[0] == 'IN' and types[-1] == 'OUT'
                   and all(types[i] != types[i + 1] for i in range(len(types) - 1)))
    night_shift = types[0] == 'IN' and _minute_of(punches[0]) >= NIGHT_SHIFT_START
    needed = 4 if (dept is None or is_office(dept)) and not night_shift else 2
    return None if alternating and len(types) >= needed else 'INCOMPLETE'

def short_minutes(record, dept):
    """Minutes short of a 12 h shift for non-Office staff (0 when not short / not applicable)."""
    # People with their own end time (e.g. 8:00 to 5:30) are checked by "early out", not by 12 hours.
    if is_office(dept) or record.get('shift_end') or not record.get('punches') or record.get('status') in ('ABSENT', 'INCOMPLETE'):
        return 0
    worked = round((record.get('hrs_decimal') or 0) * 60)
    missing = SHIFT_HOURS_12H * 60 - worked
    return missing if missing > SHORT_HOURS_GRACE_MIN else 0

# ── SHIFT TIMINGS (late / early out from HR's own times instead of the eSSL report) ──
# A department rule covers everyone in it; an employee rule wins over it for the times it sets.
# Late: first IN after start + grace counts, from the start time (8:30 start, 5 min grace: 8:34 is
# on time, 8:40 is 10 min late). Early out: last OUT before the end time. With no rule the eSSL
# report's own late / early minutes are used. The eSSL values are kept in essl_late_min / essl_early_min.
SHIFT_RULES_DEFAULT = [
    {'kind': 'dept', 'key': 'Office', 'start': '09:00', 'end': '18:00', 'grace': 5},
    {'kind': 'dept', 'key': 'Sweeper', 'start': '08:00', 'end': '17:30', 'grace': 5},
    {'kind': 'employee', 'key': '1318', 'name': 'M.MOHAN', 'start': '08:30', 'end': '', 'grace': 5},
    {'kind': 'employee', 'key': '8', 'name': 'RAJESWARI', 'start': '09:30', 'end': '', 'grace': 5},
    {'kind': 'employee', 'key': '5105', 'name': 'DURAI K', 'start': '08:00', 'end': '17:30', 'grace': 5},
    {'kind': 'employee', 'key': '28', 'name': 'GANESAN', 'start': '08:00', 'end': '17:30', 'grace': 5},
]

def _hhmm(value):
    m = re.match(r'^(\d{1,2}):(\d{2})', str(value or ''))
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None

def get_shift_rules():
    get_db()
    doc = _db['wa_settings'].find_one({'_id': 'shift_rules'})
    return doc['rules'] if doc and isinstance(doc.get('rules'), list) else SHIFT_RULES_DEFAULT

def shift_for(ticket, dept, rules):
    """The start / end / grace that apply to this employee, or None when HR set no times for them."""
    dept_rule = next((r for r in rules if r.get('kind') == 'dept'
                      and str(r.get('key', '')).strip().lower() == str(dept or '').strip().lower()), None)
    emp_rule = next((r for r in rules if r.get('kind') == 'employee' and str(r.get('key', '')).strip() == str(ticket)), None)
    if not dept_rule and not emp_rule:
        return None
    pick = lambda field: (emp_rule or {}).get(field) or (dept_rule or {}).get(field) or ''
    grace = (emp_rule or {}).get('grace')
    if grace in (None, ''):
        grace = (dept_rule or {}).get('grace', 0)
    return {'start': pick('start'), 'end': pick('end'), 'grace': int(grace or 0)}

DEFAULT_LATE_GRACE_MIN = 5   # everyone gets this grace on lateness, even with no shift-time rule set

def apply_shift(record, shift):
    """Set late_min / early_min (and shift_end) on a stored record from HR's shift times.
    Anyone without their own department/employee rule still gets DEFAULT_LATE_GRACE_MIN off the
    eSSL report's own late minutes (the eSSL figure has no grace built in)."""
    if 'essl_late_min' not in record:
        record['essl_late_min'] = record.get('late_min', 0) or 0
        record['essl_early_min'] = record.get('early_min', 0) or 0
    late, early, end_text = record['essl_late_min'], record['essl_early_min'], ''
    first_in, last_out = _hhmm(record.get('in')), _hhmm(record.get('out'))
    night = first_in is not None and first_in >= NIGHT_SHIFT_START
    if night:
        late, early = record['essl_late_min'], record['essl_early_min']
    elif shift:
        start, end = _hhmm(shift['start']), _hhmm(shift['end'])
        if start is not None:
            late = first_in - start if first_in is not None and first_in > start + shift['grace'] else 0
        if end is not None:
            end_text = shift['end']
            early = end - last_out if last_out is not None and last_out < end else 0
    else:
        late = max(0, record['essl_late_min'] - DEFAULT_LATE_GRACE_MIN)
    record['late_min'], record['early_min'], record['shift_end'] = late, early, end_text
    return record

def reapply_shift_rules():
    """Recalculate late / early out for every stored record (after HR changes the shift times)."""
    records_col, _ = get_db()
    rules = get_shift_rules()
    ops = []
    fields = {'ticket': 1, 'dept': 1, 'in': 1, 'out': 1, 'late_min': 1, 'early_min': 1,
              'essl_late_min': 1, 'essl_early_min': 1, 'shift_end': 1}
    for r in records_col.find({}, fields):
        before = (r.get('late_min'), r.get('early_min'), r.get('shift_end'), 'essl_late_min' in r)
        apply_shift(r, shift_for(r.get('ticket'), r.get('dept'), rules))
        if (r['late_min'], r['early_min'], r['shift_end'], True) != before:
            ops.append(UpdateOne({'_id': r['_id']}, {'$set': {k: r[k] for k in
                       ('late_min', 'early_min', 'shift_end', 'essl_late_min', 'essl_early_min')}}))
    for i in range(0, len(ops), 1000):
        records_col.bulk_write(ops[i:i + 1000], ordered=False)
    return len(ops)

SHIFT_LOGIC_VERSION = 2   # bump this whenever the late/early calculation itself changes (not just the rules)

def _apply_shift_rules_once():
    """At start: apply the shift times to records saved before they existed (only when the rules
    or the calculation logic changed)."""
    rules = get_shift_rules()
    stamp = json.dumps({'v': SHIFT_LOGIC_VERSION, 'rules': rules}, sort_keys=True)
    if (_db['wa_settings'].find_one({'_id': 'shift_rules_applied'}) or {}).get('stamp') != stamp:
        reapply_shift_rules()
        _db['wa_settings'].update_one({'_id': 'shift_rules_applied'}, {'$set': {'stamp': stamp}}, upsert=True)

def apply_rules(record, dept):
    """Recompute missing-punch status and short hours for a record using the master department."""
    # Reports sometimes print no "Worked Hrs"; fall back to the complete IN→OUT pairs
    if not record.get('hrs_decimal') and record.get('punches'):
        record['hrs_decimal'] = round(paired_minutes(record['punches']) / 60.0, 2)
    if record.get('status') in (None, '', 'INCOMPLETE', 'SHORT_HOURS'):
        record.pop('status', None)
        if punch_status(record.get('punches'), dept):
            record['status'] = 'INCOMPLETE'
    record['short_min'] = short_minutes(record, dept)
    return record

def paired_minutes(punches):
    """Minutes worked across complete IN→OUT pairs (handles night shifts crossing midnight)."""
    total, pending = 0, None
    for p in clean_punches(punches):
        t = _minute_of(p)
        if p['type'] == 'IN':
            pending = t
        elif pending is not None:
            total += (t - pending) % 1440
            pending = None
    return total

def parse_excel(file_bytes):
    """Return (first_date_iso, first_date_label, records). Raises ValueError with a clear message."""
    try:
        wb = xlrd.open_workbook(file_contents=file_bytes)
    except Exception:
        raise ValueError('This is not a readable Excel (.xls) file. Export the Daily Movement Register from eSSL as .xls and try again.')
    ws = wb.sheet_by_index(0)

    # 1. Header row must contain TicketNo + EmpName (salary statements use "Emp ID", so they are rejected)
    header_idx = ticket_col = name_col = date_col = None
    for r in range(min(ws.nrows, 25)):
        cells = [_norm(v) for v in ws.row_values(r)]
        if 'ticketno' in cells and 'empname' in cells:
            header_idx, ticket_col, name_col = r, cells.index('ticketno'), cells.index('empname')
            date_col = cells.index('date') if 'date' in cells else None
            break
    if header_idx is None:
        raise ValueError('This file is not a Daily Movement Register. Upload the eSSL attendance report '
                         '(TicketNo, EmpName, Date, Time1... and Worked Hrs columns). Salary statements cannot be imported here.')

    # 2. Fallback date from a title like "DAILY MOVEMENT REGISTER 02-11-2026 To 02-11-2026"
    title_date = None
    for r in range(min(ws.nrows, 12)):
        m = TITLE_DATE_RE.search(' '.join(str(v) for v in ws.row_values(r)))
        if m:
            title_date = datetime.strptime(m.group(1), '%d-%m-%Y').strftime('%Y-%m-%d')
            break

    records, current_dept, seen = [], None, set()
    for r in range(header_idx + 1, ws.nrows):
        row = ws.row_values(r)
        non_empty = [v for v in row if v != '' and v is not None]
        if not non_empty:
            continue
        # Department heading = a row with a single text cell (skip sub-headers and "Page 1 of 5")
        if len(non_empty) == 1 and isinstance(non_empty[0], str):
            val = non_empty[0].strip()
            if val and not re.match(r'^page\b', val, re.I) and _norm(val) not in NOT_DEPARTMENTS:
                current_dept = val
            continue

        ticket = row[ticket_col] if ticket_col < len(row) else ''
        name   = row[name_col]   if name_col   < len(row) else ''
        if isinstance(ticket, float) and ticket.is_integer():
            ticket = str(int(ticket))
        ticket, name = str(ticket).strip(), str(name).strip()
        # Employee rows have a ticket and a real name (the second sub-row only holds numbers)
        if not ticket or not re.search(r'[A-Za-z]', name):
            continue

        # Date: per-row value near the Date column, else the title date
        date_iso = None
        if date_col is not None:
            for c in (date_col, date_col - 1, date_col + 1, date_col - 2, date_col + 2):
                if 0 <= c < len(row):
                    date_iso = _cell_date(row[c], wb.datemode)
                    if date_iso:
                        break
        date_iso = date_iso or title_date
        if not date_iso or (ticket, date_iso) in seen:
            continue
        seen.add((ticket, date_iso))

        worked_idx = next((i for i, v in enumerate(row) if WORKED_RE.match(str(v))), None)
        worked_hrs, hrs_decimal, late_in, lunch_late, early_out = '', 0.0, 0, 0, 0
        if worked_idx is not None:
            worked_hrs = str(row[worked_idx]).strip()
            m = WORKED_RE.match(worked_hrs)
            hrs_decimal = int(m.group(1)) + int(m.group(2)) / 60.0
            nums = [v for v in row[worked_idx + 1:] if isinstance(v, float)]
            late_in    = int(nums[0]) if len(nums) > 0 else 0
            lunch_late = int(nums[1]) if len(nums) > 1 else 0
            early_out  = int(nums[2]) if len(nums) > 2 else 0

        punches = []
        for v in row[:worked_idx if worked_idx is not None else len(row)]:
            p = _punch_24h(v)
            if p:
                punches.append({'sequence': len(punches) + 1, 'time': f'{date_iso}T{p[0]}:00',
                                'type': p[1], 'rawValue': p[2]})
        # Report shows 0 hours when a punch is missing; use the complete pairs instead
        if not hrs_decimal and punches:
            hrs_decimal = paired_minutes(punches) / 60.0
        first_in = next((p['time'][11:16] for p in punches if p['type'] == 'IN'), '')
        last_out = next((p['time'][11:16] for p in reversed(punches) if p['type'] == 'OUT'), '')
        day_name = next((str(v).strip() for v in row if str(v).strip() in DAY_NAMES), '')

        records.append({
            'date':           date_iso,
            'date_label':     datetime.strptime(date_iso, '%Y-%m-%d').strftime('%d-%m-%Y'),
            'day':            day_name,
            'dept':           canonical_dept(current_dept) or 'Unknown',
            'ticket':         ticket,
            'name':           name,
            'worked_hrs':     worked_hrs,
            'hrs_decimal':    round(hrs_decimal, 2),
            'late_min':       late_in,
            'lunch_late_min': lunch_late,
            'early_min':      early_out,
            'in':             first_in,
            'out':            last_out,
            'punches':        punches,
            'created_at':     datetime.utcnow(),
        })

    if not records:
        raise ValueError('No employee rows were found in this report. Check that it is the eSSL Daily Movement Register.')
    first = min(r['date'] for r in records)
    return first, datetime.strptime(first, '%Y-%m-%d').strftime('%d-%m-%Y'), records

# ── CORS HEADERS ─────────────────────────────────────────────────────────
@app.after_request
def add_cors(response):
    response.headers['Access-Control-Allow-Origin']  = '*'
    response.headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization'
    response.headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS'
    return response

@app.route('/', defaults={'path': ''}, methods=['OPTIONS'])
@app.route('/<path:path>', methods=['OPTIONS'])
def options_handler(path=''):
    return jsonify({}), 200

# ── ROUTES ────────────────────────────────────────────────────────────────

@app.route('/auth/me', methods=['GET', 'POST', 'OPTIONS'])
@app.route('/api/auth/me', methods=['GET', 'POST', 'OPTIONS'])
def auth_me():
    return jsonify({
        "username": "hradmin",
        "roles": ["ROLE_HR", "ROLE_MD"],
        "employeeId": "EMP001"
    })

@app.route('/')
@app.route('/api/')
def index():
    try:
        records_col, metadata_col = get_db()
        total  = records_col.count_documents({})
        dates  = sorted(metadata_col.distinct('date'))
        db_ok  = "connected"
    except Exception as e:
        total, dates, db_ok = 0, [], f"error: {str(e)}"

    return jsonify({
        "status":          "P-HRMS API ✅",
        "database":        "MongoDB Atlas",
        "db_status":       db_ok,
        "total_records":   total,
        "dates_processed": len(dates),
        "dates":           dates,
        "endpoints": {
            "POST   /upload":      "Upload daily Excel file",
            "GET    /records":     "?date=&dept=&status=late|early|ok&search=",
            "GET    /summary":     "Monthly summary",
            "GET    /departments": "Department stats",
            "GET    /employees":   "Employee stats (?dept=)",
            "GET    /health":      "DB health check",
            "DELETE /reset":       "Clear all data",
        }
    })

@app.route('/health')
@app.route('/api/health')
def health():
    try:
        records_col, _ = get_db()
        _client.admin.command('ping')
        count = records_col.count_documents({})
        return jsonify({"status": "ok", "mongodb": "connected", "records": count})
    except Exception as e:
        return jsonify({"status": "error", "mongodb": str(e)}), 500

@app.route('/upload', methods=['POST'])
@app.route('/api/upload', methods=['POST'])
def upload():
    if 'file' not in request.files:
        return jsonify({"error": "Send Excel as multipart key 'file'"}), 400
    f = request.files['file']
    if not f.filename:
        return jsonify({"error": "No file selected"}), 400

    try:
        date_iso, date_str, new_records = parse_excel(f.read())
    except ValueError as e:
        return jsonify({"error": str(e)}), 422
    except Exception as e:
        return jsonify({"error": f"Parse failed: {str(e)}"}), 422

    try:
        records_col, _ = get_db()
        save_report_records(new_records)
    except Exception as e:
        return jsonify({"error": f"DB error: {str(e)}"}), 500

    return jsonify({
        "status":        "success",
        "date":          date_str,
        "records_added": len(new_records),
        "departments":   list({r['dept'] for r in new_records}),
        "total_records": records_col.count_documents({}),
    })

def save_report_records(records):
    """Replace stored records for every date in this report and mark those dates as imported."""
    records_col, metadata_col = get_db()
    master = get_master()
    rules = get_shift_rules()
    by_date = defaultdict(list)
    for r in records:
        row = {k: v for k, v in r.items() if k != '_id'}
        if row['ticket'] in master:              # master department wins
            row['report_dept'] = row['dept']
            row['dept'] = master[row['ticket']]['dept']
        row.pop('essl_late_min', None); row.pop('essl_early_min', None)   # fresh from the report
        apply_shift(row, shift_for(row['ticket'], row['dept'], rules))
        by_date[r['date']].append(row)
    for d, rows in by_date.items():
        records_col.delete_many({'date': d})
        records_col.insert_many(rows)
        metadata_col.update_one(
            {'date': d},
            {'$set': {'date': d, 'date_label': rows[0]['date_label'],
                      'record_count': len(rows), 'uploaded_at': datetime.utcnow()}},
            upsert=True
        )

# ── IMPORT PREVIEW / COMMIT (used by the React frontend) ─────────────────
def _pending_col():
    get_db()
    return _db['pending_imports']

def _preview_payload(doc, status):
    rows = []
    for i, r in enumerate(doc['records'], start=1):
        worked = int(round(r.get('hrs_decimal', 0) * 60))
        punches = r.get('punches', [])
        rows.append({
            "sourceRow": i,
            "employeeId": r.get('ticket', ''),
            "employeeName": r.get('name', ''),
            "date": r.get('date'),
            "punches": punches,
            "firstIn": next((p['time'] for p in punches if p['type'] == 'IN'), None),
            "lastOut": next((p['time'] for p in reversed(punches) if p['type'] == 'OUT'), None),
            "workedMinutes": worked,
            "lateMinutes": r.get('late_min', 0),
            "earlyMinutes": r.get('early_min', 0),
            "status": "PRESENT" if worked > 0 else "ABSENT",
            "validationStatus": "VALID",
            "messages": [],
            "originalData": {"dept": r.get('dept', ''), "worked_hrs": r.get('worked_hrs', '')},
        })
    return {
        "importId": doc['_id'],
        "filename": doc['filename'],
        "fileType": "EXCEL",
        "status": status,
        "totalRows": len(rows),
        "validRows": len(rows),
        "rejectedRows": 0,
        "duplicateRows": 0,
        "reportDates": sorted({r['date'] for r in doc['records']}),
        "rows": rows,
        "messages": [],
    }

@app.route('/import/excel', methods=['POST'])
@app.route('/api/import/excel', methods=['POST'])
def import_excel_preview():
    f = request.files.get('file')
    if f is None or not f.filename:
        return jsonify({"message": "Send the Excel file as multipart field 'file'."}), 400
    try:
        date_iso, date_str, records = parse_excel(f.read())
    except ValueError as e:
        return jsonify({"message": str(e)}), 422
    except Exception as e:
        return jsonify({"message": f"Could not read the Excel report: {e}"}), 422
    try:
        doc = {
            '_id': uuid.uuid4().hex,
            'filename': f.filename,
            'date_iso': date_iso,
            'date_label': date_str,
            'records': records,
            'created_at': datetime.utcnow(),
        }
        _pending_col().insert_one(doc)
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify(_preview_payload(doc, "PREVIEW"))

@app.route('/import/pdf', methods=['POST'])
@app.route('/api/import/pdf', methods=['POST'])
def import_pdf_preview():
    return jsonify({"message": "PDF import is not supported on this server. Upload the Excel (.xls) report."}), 415

@app.route('/import/<import_id>/commit', methods=['POST'])
@app.route('/api/import/<import_id>/commit', methods=['POST'])
def import_commit(import_id):
    try:
        pending = _pending_col()
        doc = pending.find_one({'_id': import_id})
        if doc is None:
            return jsonify({"message": "Import preview not found or already committed. Upload the file again."}), 404
        save_report_records(doc['records'])
        pending.delete_one({'_id': import_id})
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify(_preview_payload(doc, "COMMITTED"))

@app.route('/records')
@app.route('/api/records')
@app.route('/attendance/records')
@app.route('/api/attendance/records')
def get_records():
    try:
        records_col, _ = get_db()
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    query    = {}
    date_f   = request.args.get('date', '')
    from_f   = request.args.get('from', '')
    to_f     = request.args.get('to', '')
    dept_f   = request.args.get('dept', '')
    status_f = request.args.get('status', '')
    search_f = request.args.get('search', '')
    limit    = int(request.args.get('limit', 50000))

    if date_f:
        query['date'] = date_f
    elif from_f or to_f:
        query['date'] = {**({'$gte': from_f} if from_f else {}), **({'$lte': to_f} if to_f else {})}
    if dept_f:   query['dept'] = dept_f
    if search_f:
        query['$or'] = [
            {'name':   {'$regex': search_f, '$options': 'i'}},
            {'ticket': {'$regex': search_f, '$options': 'i'}},
        ]
    if status_f == 'late':  query['late_min']  = {'$gt': 0}
    if status_f == 'early': query['early_min'] = {'$gt': 0}
    if status_f == 'ok':    query.update({'late_min': 0, 'early_min': 0})

    recs  = list(records_col.find(query, {'_id': 0, 'created_at': 0})
                             .sort('date', ASCENDING).limit(limit))

    # Add ABSENT rows for master employees missing from each imported report date
    if status_f in ('', 'absent'):
        dates = report_dates()
        if date_f:
            dates = {d for d in dates if d == date_f}
        else:
            dates = {d for d in dates if (not from_f or d >= from_f) and (not to_f or d <= to_f)}
        absents = absent_records(dates, dept=dept_f or None, search=search_f or None)
        recs = absents if status_f == 'absent' else recs + absents
        recs.sort(key=lambda r: r['date'])

    # Show the master department (not the report's) and apply the missing-punch / short-hours
    # rules for that department — works for reports imported before these rules existed too.
    master = get_master()
    left = set(_db['employee_master'].distinct('ticket', {'active': False}))
    if left:   # people who left are not shown at all (their records stay in the database)
        recs = [r for r in recs if r.get('ticket') not in left]
    for r in recs:
        if r.get('ticket') in master:
            r['dept'] = master[r['ticket']]['dept']
        apply_rules(r, r.get('dept'))
    return jsonify({"count": len(recs), "records": recs})

@app.route('/summary')
@app.route('/api/summary')
@app.route('/dashboard/summary')
@app.route('/api/dashboard/summary')
def get_summary():
    try:
        records_col, _ = get_db()
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    match = {}
    if request.args.get('date'): match['date'] = request.args.get('date')
    if request.args.get('dept'): match['dept'] = request.args.get('dept')

    pipeline_date = [
        {'$match': match},
        {'$group': {
            '_id': '$date',
            'date_label': {'$first': '$date_label'},
            'day':        {'$first': '$day'},
            'total':      {'$sum': 1},
            'late':       {'$sum': {'$cond': [{'$gt': ['$late_min', 0]}, 1, 0]}},
            'early':      {'$sum': {'$cond': [{'$gt': ['$early_min', 0]}, 1, 0]}},
            'avg_hrs':    {'$avg': '$hrs_decimal'},
        }},
        {'$sort': {'_id': 1}},
    ]
    pipeline_dept = [
        {'$match': match},
        {'$group': {
            '_id':        '$dept',
            'total':      {'$sum': 1},
            'late':       {'$sum': {'$cond': [{'$gt': ['$late_min', 0]}, 1, 0]}},
            'early':      {'$sum': {'$cond': [{'$gt': ['$early_min', 0]}, 1, 0]}},
            'avg_hrs':    {'$avg': '$hrs_decimal'},
            'unique_emps':{'$addToSet': '$ticket'},
        }},
        {'$sort': {'_id': 1}},
    ]

    by_date, by_dept = {}, {}
    for d in records_col.aggregate(pipeline_date):
        pct = round(d['late'] / d['total'] * 100) if d['total'] else 0
        by_date[d['_id']] = {
            'date_label': d.get('date_label', d['_id']),
            'day': d.get('day', ''),
            'total': d['total'], 'late': d['late'], 'early': d['early'],
            'on_time': d['total'] - d['late'] - d['early'],
            'late_pct': pct, 'avg_hrs': round(d.get('avg_hrs') or 0, 2),
        }
    for d in records_col.aggregate(pipeline_dept):
        pct = round(d['late'] / d['total'] * 100) if d['total'] else 0
        by_dept[d['_id']] = {
            'total': d['total'], 'late': d['late'], 'early': d['early'],
            'late_pct': pct, 'unique_emps': len(d.get('unique_emps', [])),
            'avg_hrs': round(d.get('avg_hrs') or 0, 2),
        }

    # Totals come from the per-date aggregation above (same match) — saves 3 DB round trips
    total_recs = sum(d['total'] for d in by_date.values())
    late_recs  = sum(d['late']  for d in by_date.values())
    early_recs = sum(d['early'] for d in by_date.values())
    present_tickets = set(records_col.distinct('ticket', match)) if total_recs > 0 else set()
    unique_emps = len(present_tickets)

    # Absent = employees in the master list with no record on this (imported) date
    all_master = get_master()
    master = dict(all_master)
    if match.get('dept'):
        master = {t: e for t, e in master.items() if e['dept'] == match['dept']}
    date_q = match.get('date')
    absent = None
    if master and date_q and date_q in report_dates():
        absent = 0 if is_week_off(date_q) else len(set(master) - present_tickets)
    total_emps = len(set(master) | present_tickets) if master else unique_emps

    return jsonify({
        "date":                    request.args.get('date', datetime.today().strftime('%Y-%m-%d')),
        "totalEmployees":          total_emps,
        "presentEmployees":        unique_emps,
        "absentEmployees":         absent,
        "lateComing":              late_recs,
        "earlyGoing":              early_recs,
        "onDuty":                  0,
        "missingPunches":          sum(1 for r in records_col.find(match, {'punches': 1, 'ticket': 1, 'dept': 1, '_id': 0})
                                       if punch_status(r.get('punches'), all_master.get(r.get('ticket'), {}).get('dept') or r.get('dept'))),
        "averageWorkingHours":     (round(sum(d['avg_hrs'] * d['total'] for d in by_date.values()) / total_recs, 2)
                                    if total_recs else None),
        "employeeMasterAvailable": True,
        "importedReportAvailable": total_recs > 0,
        "total_records":           total_recs,
        "total_days":              len(by_date),
        "by_date":                 by_date,
        "by_dept":                 by_dept,
    })

@app.route('/departments')
@app.route('/api/departments')
@app.route('/analytics/department')
@app.route('/api/analytics/department')
def get_departments():
    try:
        records_col, _ = get_db()
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    pipeline = [
        {'$group': {
            '_id':       '$dept',
            'total':     {'$sum': 1},
            'late':      {'$sum': {'$cond': [{'$gt': ['$late_min', 0]}, 1, 0]}},
            'early':     {'$sum': {'$cond': [{'$gt': ['$early_min', 0]}, 1, 0]}},
            'unique_emp':{'$addToSet': '$ticket'},
            'avg_hrs':   {'$avg': '$hrs_decimal'},
            'total_late_min':  {'$sum': '$late_min'},
            'total_early_min': {'$sum': '$early_min'},
        }},
        {'$sort': {'total': -1}},
    ]
    result = []
    for d in records_col.aggregate(pipeline):
        result.append({
            'dept':            d['_id'],
            'total_records':   d['total'],
            'unique_emp':      len(d.get('unique_emp', [])),
            'late':            d['late'],
            'early':           d['early'],
            'late_pct':        round(d['late'] / d['total'] * 100) if d['total'] else 0,
            'avg_hrs':         round(d.get('avg_hrs') or 0, 2),
            'total_late_min':  d.get('total_late_min', 0),
            'total_early_min': d.get('total_early_min', 0),
        })
    return jsonify({"count": len(result), "departments": result})

@app.route('/alerts')
@app.route('/api/alerts')
def get_alerts():
    return jsonify([])

@app.route('/import/history')
@app.route('/api/import/history')
def get_import_history():
    return jsonify([])

@app.route('/employees')
@app.route('/api/employees')
def get_employees():
    try:
        records_col, _ = get_db()
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    master = get_master()   # master department wins over the report's department
    left = set(_db['employee_master'].distinct('ticket', {'active': False}))   # people who left are not listed
    match = {}
    if request.args.get('dept'): match['dept'] = request.args.get('dept')

    pipeline = [
        {'$match': match},
        {'$group': {
            '_id':             '$ticket',
            'name':            {'$first': '$name'},
            'dept':            {'$first': '$dept'},
            'days':            {'$sum': 1},
            'late_days':       {'$sum': {'$cond': [{'$gt': ['$late_min', 0]}, 1, 0]}},
            'early_days':      {'$sum': {'$cond': [{'$gt': ['$early_min', 0]}, 1, 0]}},
            'total_hrs':       {'$sum': '$hrs_decimal'},
            'total_late_min':  {'$sum': '$late_min'},
            'total_early_min': {'$sum': '$early_min'},
        }},
        {'$sort': {'late_days': -1}},
    ]
    result = []
    for e in records_col.aggregate(pipeline):
        if e['_id'] in left:
            continue
        days     = e['days'] or 1
        late_pct = round(e['late_days'] / days * 100)
        status   = ('Chronic Late' if late_pct >= 75 else
                    'Often Late'   if late_pct >= 50 else
                    'Late'         if late_pct >= 25 else 'Good')
        result.append({
            'ticket':          e['_id'],
            'name':            e['name'],
            'dept':            master.get(e['_id'], {}).get('dept') or e['dept'],
            'days':            e['days'],
            'late_days':       e['late_days'],
            'early_days':      e['early_days'],
            'late_pct':        late_pct,
            'avg_hrs':         round(e['total_hrs'] / days, 2),
            'total_late_min':  e['total_late_min'],
            'total_early_min': e['total_early_min'],
            'status':          status,
        })

    # Include master employees who have no attendance records yet
    seen = {r['ticket'] for r in result}
    for t, m in master.items():
        if t in seen or (match.get('dept') and m['dept'] != match['dept']):
            continue
        result.append({'ticket': t, 'name': m['name'], 'dept': m['dept'], 'days': 0,
                       'late_days': 0, 'early_days': 0, 'late_pct': 0, 'avg_hrs': 0,
                       'total_late_min': 0, 'total_early_min': 0, 'status': 'No records'})
    return jsonify({"count": len(result), "employees": result})

@app.route('/employees', methods=['POST'])
@app.route('/api/employees', methods=['POST'])
def add_employee():
    """Add (or update) one employee in the master list."""
    body = request.get_json(silent=True) or {}
    ticket = str(body.get('employeeId') or body.get('ticket') or '').strip()
    name   = str(body.get('employeeName') or body.get('name') or '').strip()
    dept   = canonical_dept(body.get('department') or body.get('dept')) or 'Unassigned'
    if not ticket or not name:
        return jsonify({"message": "Employee ID and name are required."}), 400
    active = str(body.get('employmentStatus') or 'ACTIVE').upper() != 'INACTIVE'
    try:
        get_db()
        _db['employee_master'].update_one({'ticket': ticket},
            {'$set': {'ticket': ticket, 'name': name, 'dept': dept, 'active': active}}, upsert=True)
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify({"employeeId": ticket, "employeeName": name, "department": dept,
                    "designation": None, "shift": None, "joiningDate": None,
                    "employmentStatus": "ACTIVE" if active else "INACTIVE"})

@app.route('/api/employees/<ticket>/status', methods=['PUT'])
def put_employee_status(ticket):
    """Mark an employee as left (active: false) or back at work. Someone who left is no longer
    counted absent, listed, or put in the WhatsApp reports; their old punches are kept."""
    active = (request.get_json(silent=True) or {}).get('active') is not False
    try:
        get_db()
        result = _db['employee_master'].update_one({'ticket': str(ticket).strip()}, {'$set': {'active': active}})
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    if not result.matched_count:
        return jsonify({"message": "Employee not found in the master list."}), 404
    return jsonify({'ticket': ticket, 'active': active})

@app.route('/reset', methods=['DELETE'])
@app.route('/api/reset', methods=['DELETE'])
def reset():
    try:
        records_col, metadata_col = get_db()
        r = records_col.delete_many({})
        metadata_col.delete_many({})
        return jsonify({"status": "cleared", "deleted": r.deleted_count})
    except Exception as e:
        return jsonify({"error": str(e)}), 500

# ── WHATSAPP ALERTS ──────────────────────────────────────────────────────
# A small bot on an office PC (see whatsapp-bot/) posts the latest report's present / absent / late /
# early-departure / missing-punch summary to a WhatsApp group once a day, department by department in
# the order HR sets, tagging each department's HOD and the employee.
# HR keeps phone numbers, HODs, the group name and the send time here from the Settings page.
# The bot's feed contains phone numbers, so it requires the WA_BOT_TOKEN shared secret.
WA_DEFAULTS = {'enabled': False, 'groupName': '', 'sendTime': '10:00', 'departmentOrder': [], 'weeklySummaryGroup': ''}
WA_LOOKBACK_DAYS = 3          # never send reports older than this (avoids a backlog after downtime)
WA_ONLINE_SECONDS = 180       # bot counts as online if it checked in within this window
TIME_RE = re.compile(r'^([01]\d|2[0-3]):[0-5]\d$')

def _wa(name):
    get_db()
    return _db[name]

def normalise_phone(value):
    """Digits only, with India's 91 added to 10-digit numbers. '' clears the number."""
    digits = re.sub(r'\D', '', str(value or ''))
    if not digits:
        return ''
    if len(digits) == 10:
        digits = '91' + digits
    if not 11 <= len(digits) <= 15:
        raise ValueError('Enter a valid mobile number, e.g. 98765 43210.')
    return digits

def _wa_settings():
    doc = _wa('wa_settings').find_one({'_id': 'settings'}, {'_id': 0}) or {}
    return {**WA_DEFAULTS, **doc}

def _bot_authorised():
    token = os.environ.get('WA_BOT_TOKEN', '')
    return bool(token) and request.headers.get('X-Bot-Token', '') == token

@app.route('/api/whatsapp/settings', methods=['GET'])
def wa_get_settings():
    try:
        settings = _wa_settings()
        hods = {h['department']: {'name': h.get('name', ''), 'phone': h.get('phone', ''), 'groupName': h.get('groupName', '')}
                for h in _wa('wa_hods').find({}, {'_id': 0})}
        phones = {e['ticket']: e['phone'] for e in _db['employee_master'].find({'phone': {'$nin': [None, '']}}, {'_id': 0, 'ticket': 1, 'phone': 1})}
        status = _wa('wa_settings').find_one({'_id': 'bot_status'}, {'_id': 0}) or {}
        seen = status.get('seenAt')
        online = bool(seen) and (datetime.utcnow() - seen).total_seconds() < WA_ONLINE_SECONDS
        departments = sorted({e['dept'] for e in get_master().values()})
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify({
        'settings': settings, 'hods': hods, 'phones': phones, 'departments': departments,
        'tokenConfigured': bool(os.environ.get('WA_BOT_TOKEN')),
        'bot': {'online': online, 'state': status.get('state', 'never-connected') if online else 'offline',
                'groupFound': status.get('groupFound'), 'lastSentDate': status.get('lastSentDate'),
                'lastError': status.get('lastError'), 'seenAt': seen.isoformat() + 'Z' if seen else None},
    })

@app.route('/api/whatsapp/settings', methods=['PUT'])
def wa_put_settings():
    body = request.get_json(silent=True) or {}
    send_time = str(body.get('sendTime', '10:00')).strip()
    if not TIME_RE.match(send_time):
        return jsonify({"message": "Send time must be HH:MM (24-hour), e.g. 10:00."}), 400
    order = []
    for dept in body.get('departmentOrder') or []:
        dept = str(dept).strip()[:100]
        if dept and dept not in order:
            order.append(dept)
    settings = {'enabled': bool(body.get('enabled')), 'groupName': str(body.get('groupName', '')).strip()[:100],
                'sendTime': send_time, 'departmentOrder': order[:300],
                'weeklySummaryGroup': str(body.get('weeklySummaryGroup', '')).strip()[:100]}
    try:
        if settings['enabled'] and not settings['groupName'] and not _wa('wa_hods').count_documents({'groupName': {'$nin': [None, '']}}):
            return jsonify({"message": "Enter the main WhatsApp group name (or a department group) before turning alerts on."}), 400
        _wa('wa_settings').update_one({'_id': 'settings'}, {'$set': settings}, upsert=True)
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify(settings)

@app.route('/api/whatsapp/hods', methods=['PUT'])
def wa_put_hod():
    body = request.get_json(silent=True) or {}
    dept = str(body.get('department', '')).strip()
    name = str(body.get('name', '')).strip()[:120]
    group = str(body.get('groupName', '')).strip()[:100]   # this department's own WhatsApp group (optional)
    if not dept:
        return jsonify({"message": "Department is required."}), 400
    try:
        phone = normalise_phone(body.get('phone'))
    except ValueError as e:
        return jsonify({"message": str(e)}), 400
    try:
        if not name and not phone and not group:
            _wa('wa_hods').delete_one({'department': dept})
        else:
            _wa('wa_hods').update_one({'department': dept}, {'$set': {'department': dept, 'name': name, 'phone': phone, 'groupName': group}}, upsert=True)
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify({'department': dept, 'name': name, 'phone': phone, 'groupName': group})

@app.route('/api/shift-rules', methods=['GET'])
def get_shift_rules_api():
    try:
        return jsonify({'rules': get_shift_rules()})
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500

@app.route('/api/shift-rules', methods=['PUT'])
def put_shift_rules_api():
    """Save HR's shift times and recalculate late / early out for all stored days."""
    body = request.get_json(silent=True) or {}
    rules, seen = [], set()
    try:
        master = {t: e for t, e in ((e['ticket'], e) for e in _wa('employee_master').find({}, {'_id': 0, 'ticket': 1, 'name': 1}))}
        for r in body.get('rules') or []:
            kind = r.get('kind')
            key = str(r.get('key', '')).strip()[:100]
            start, end = str(r.get('start') or '').strip(), str(r.get('end') or '').strip()
            if kind not in ('dept', 'employee') or not key:
                continue
            if kind == 'employee' and key not in master:
                return jsonify({"message": f"No employee with ID {key}."}), 400
            for t in (start, end):
                if t and not TIME_RE.match(t):
                    return jsonify({"message": f"Times must be HH:MM (24-hour), e.g. 08:30 or 17:30 ({key})."}), 400
            if not start and not end:
                return jsonify({"message": f"Give a start or an end time for {key}."}), 400
            try:
                grace = max(0, min(120, int(r.get('grace') or 0)))
            except (TypeError, ValueError):
                return jsonify({"message": f"Grace must be minutes, e.g. 5 ({key})."}), 400
            if (kind, key.lower()) in seen:
                continue
            seen.add((kind, key.lower()))
            rule = {'kind': kind, 'key': key, 'start': start, 'end': end, 'grace': grace}
            if kind == 'employee':
                rule['name'] = master[key].get('name', '')
            rules.append(rule)
        _wa('wa_settings').update_one({'_id': 'shift_rules'}, {'$set': {'rules': rules}}, upsert=True)
        changed = reapply_shift_rules()
        _db['wa_settings'].update_one({'_id': 'shift_rules_applied'},
                                      {'$set': {'stamp': json.dumps({'v': SHIFT_LOGIC_VERSION, 'rules': rules}, sort_keys=True)}}, upsert=True)
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify({'rules': rules, 'recalculated': changed})

@app.route('/api/employees/<ticket>/phone', methods=['PUT'])
def put_employee_phone(ticket):
    body = request.get_json(silent=True) or {}
    try:
        phone = normalise_phone(body.get('phone'))
    except ValueError as e:
        return jsonify({"message": str(e)}), 400
    try:
        get_db()
        result = _db['employee_master'].update_one({'ticket': str(ticket).strip()}, {'$set': {'phone': phone}})
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    if not result.matched_count:
        return jsonify({"message": "Employee not found in the master list."}), 404
    return jsonify({'ticket': ticket, 'phone': phone})

def wa_daily_payload(date):
    """Present count plus absent, late, early-departure and missing-punch lists for one report date,
    grouped by department (in the order HR chose in Settings) with HOD + phones."""
    records_col, _ = get_db()
    master = get_master()
    hods = {h['department']: h for h in _wa('wa_hods').find({}, {'_id': 0})}
    phones = {e['ticket']: e.get('phone', '') for e in _db['employee_master'].find({}, {'_id': 0, 'ticket': 1, 'phone': 1})}
    by_dept = defaultdict(lambda: {'present': set(), 'absent': [], 'late': [], 'early': [], 'missing': []})
    for r in records_col.find({'date': date}, {'_id': 0}):
        dept = master.get(r.get('ticket'), {}).get('dept') or r.get('dept') or 'Unassigned'
        apply_rules(r, dept)
        person = {'ticket': r.get('ticket'), 'name': master.get(r.get('ticket'), {}).get('name') or r.get('name', ''),
                  'phone': phones.get(r.get('ticket'), '')}
        by_dept[dept]['present'].add(r.get('ticket'))
        if (r.get('late_min') or 0) > 0:
            by_dept[dept]['late'].append({**person, 'lateMinutes': r['late_min']})
        if (r.get('early_min') or 0) > 0:
            by_dept[dept]['early'].append({**person, 'earlyMinutes': r['early_min']})
        if r.get('status') == 'INCOMPLETE':
            by_dept[dept]['missing'].append(person)
    for a in absent_records([date]):
        by_dept[a['dept']]['absent'].append({'ticket': a['ticket'], 'name': a['name'], 'phone': phones.get(a['ticket'], '')})
    order = {d: i for i, d in enumerate(_wa_settings().get('departmentOrder') or [])}
    departments = []
    # HR's saved order first; departments not in it follow with Office first, then A–Z
    for dept in sorted(by_dept, key=lambda d: (order.get(d, len(order)), not is_office(d), d.lower())):
        hod = hods.get(dept, {})
        d = by_dept[dept]
        departments.append({'department': dept, 'groupName': hod.get('groupName', ''),
                            'hod': {'name': hod.get('name', ''), 'phone': hod.get('phone', '')},
                            'present': len(d['present']),
                            'absent': sorted(d['absent'], key=lambda p: p['name']),
                            'late': sorted(d['late'], key=lambda p: -p['lateMinutes']),
                            'early': sorted(d['early'], key=lambda p: -p['earlyMinutes']),
                            'missing': sorted(d['missing'], key=lambda p: p['name'])})
    label = datetime.strptime(date, '%Y-%m-%d').strftime('%d %b %Y')
    return {'date': date, 'dateLabel': label, 'departments': departments}

def wa_monthly_payload(month):
    """Last month's summary for every employee (same numbers as the Monthly summary screen),
    grouped by department in HR's order, for the 1st-of-the-month WhatsApp report."""
    records_col, _ = get_db()
    master = get_master()
    hods = {h['department']: h for h in _wa('wa_hods').find({}, {'_id': 0})}
    blank = lambda: {'present': 0, 'absent': 0, 'late': 0, 'early': 0, 'short': 0, 'shortMin': 0, 'missing': 0, 'hours': 0.0}
    stats = defaultdict(blank)
    for r in records_col.find({'date': {'$regex': f'^{month}-'}}, {'_id': 0}):
        ticket = r.get('ticket')
        if ticket not in master:
            continue
        apply_rules(r, master[ticket]['dept'])
        s = stats[ticket]
        if r.get('status') in ('ABSENT', 'NO_PUNCHES'):
            s['absent'] += 1
        else:
            s['present'] += 1
        s['late'] += (r.get('late_min') or 0) > 0
        s['early'] += (r.get('early_min') or 0) > 0
        s['short'] += (r.get('short_min') or 0) > 0
        s['shortMin'] += int(r.get('short_min') or 0)   # how much was missing from 12 hours, in total
        s['missing'] += r.get('status') == 'INCOMPLETE'
        s['hours'] += float(r.get('hrs_decimal') or 0)
    dates = {d for d in report_dates() if d.startswith(month + '-')}
    for a in absent_records(dates):
        stats[a['ticket']]['absent'] += 1
    total_days = len(dates)
    by_dept = defaultdict(list)
    for ticket, e in master.items():
        s = stats.get(ticket) or blank()
        # Attendance %: present days out of the month's report days.
        # Late %: of the days the employee was present, how many were late.
        attendance_pct = round(100 * s['present'] / total_days, 1) if total_days else 0.0
        late_pct = round(100 * s['late'] / s['present'], 1) if s['present'] else 0.0
        short_pct = round(100 * s['short'] / s['present'], 1) if s['present'] else 0.0
        by_dept[e['dept']].append({'ticket': ticket, 'name': e['name'], **s, 'hours': round(s['hours'], 1),
                                   'attendancePct': attendance_pct, 'latePct': late_pct, 'shortPct': short_pct})
    order = {d: i for i, d in enumerate(_wa_settings().get('departmentOrder') or [])}
    departments = []
    for dept in sorted(by_dept, key=lambda d: (order.get(d, len(order)), not is_office(d), d.lower())):
        hod = hods.get(dept, {})
        departments.append({'department': dept, 'groupName': hod.get('groupName', ''),
                            'hod': {'name': hod.get('name', ''), 'phone': hod.get('phone', '')},
                            'employees': sorted(by_dept[dept], key=lambda p: p['name'])})
    label = datetime.strptime(month, '%Y-%m').strftime('%B %Y')
    day_label = lambda d: datetime.strptime(d, '%Y-%m-%d').strftime('%d %b %Y')
    return {'month': month, 'monthLabel': label, 'days': total_days,
            'fromLabel': day_label(min(dates)) if dates else '', 'toLabel': day_label(max(dates)) if dates else '',
            'departments': departments}

def wa_weekly_payload(week_monday, include_trend=True):
    """Last week's (Monday-Saturday; Sunday is the weekly off) summary for every employee, department
    and the whole company, for the once-a-week WhatsApp report. Same shape as wa_monthly_payload so the
    bot's monthly table-picture code can be reused, plus each department's own % and one overall %."""
    records_col, _ = get_db()
    master = get_master()
    hods = {h['department']: h for h in _wa('wa_hods').find({}, {'_id': 0})}
    week_dates = [(datetime.strptime(week_monday, '%Y-%m-%d') + timedelta(days=i)).strftime('%Y-%m-%d') for i in range(6)]
    blank = lambda: {'present': 0, 'absent': 0, 'late': 0, 'early': 0, 'short': 0, 'shortMin': 0, 'missing': 0, 'hours': 0.0}
    stats = defaultdict(blank)
    daily_absent = defaultdict(int)
    daily_absent_by_dept = defaultdict(lambda: defaultdict(int))
    for r in records_col.find({'date': {'$in': week_dates}}, {'_id': 0}):
        ticket = r.get('ticket')
        if ticket not in master:
            continue
        apply_rules(r, master[ticket]['dept'])
        s = stats[ticket]
        if r.get('status') in ('ABSENT', 'NO_PUNCHES'):
            s['absent'] += 1
            daily_absent[r['date']] += 1
            daily_absent_by_dept[master[ticket]['dept']][r['date']] += 1
        else:
            s['present'] += 1
        s['late'] += (r.get('late_min') or 0) > 0
        s['early'] += (r.get('early_min') or 0) > 0
        s['short'] += (r.get('short_min') or 0) > 0
        s['shortMin'] += int(r.get('short_min') or 0)
        s['missing'] += r.get('status') == 'INCOMPLETE'
        s['hours'] += float(r.get('hrs_decimal') or 0)
    dates = {d for d in report_dates() if d in week_dates}
    for a in absent_records(dates):
        stats[a['ticket']]['absent'] += 1
        daily_absent[a['date']] += 1
        daily_absent_by_dept[a['dept']][a['date']] += 1
    total_days = len(dates)
    by_dept = defaultdict(list)
    for ticket, e in master.items():
        s = stats.get(ticket) or blank()
        attendance_pct = round(100 * s['present'] / total_days, 1) if total_days else 0.0
        late_pct = round(100 * s['late'] / s['present'], 1) if s['present'] else 0.0
        short_pct = round(100 * s['short'] / s['present'], 1) if s['present'] else 0.0
        by_dept[e['dept']].append({'ticket': ticket, 'name': e['name'], **s, 'hours': round(s['hours'], 1),
                                   'attendancePct': attendance_pct, 'latePct': late_pct, 'shortPct': short_pct})
    order = {d: i for i, d in enumerate(_wa_settings().get('departmentOrder') or [])}
    departments = []
    overall_present = overall_possible = 0
    for dept in sorted(by_dept, key=lambda d: (order.get(d, len(order)), not is_office(d), d.lower())):
        hod = hods.get(dept, {})
        emps = sorted(by_dept[dept], key=lambda p: p['name'])
        dept_present = sum(p['present'] for p in emps)
        dept_possible = len(emps) * total_days
        dept_pct = round(100 * dept_present / dept_possible, 1) if dept_possible else 0.0
        overall_present += dept_present
        overall_possible += dept_possible
        dept_daily_trend = []
        for d in sorted(dates):
            dept_present_count = max(len(emps) - daily_absent_by_dept[dept].get(d, 0), 0)
            dept_pct_day = round(100 * dept_present_count / len(emps), 1) if emps else 0.0
            dept_daily_trend.append({'date': d, 'label': datetime.strptime(d, '%Y-%m-%d').strftime('%a %d'),
                                      'present': dept_present_count, 'attendancePct': dept_pct_day})
        departments.append({'department': dept, 'groupName': hod.get('groupName', ''),
                            'hod': {'name': hod.get('name', ''), 'phone': hod.get('phone', '')},
                            'employees': emps, 'attendancePct': dept_pct, 'dailyTrend': dept_daily_trend})
    overall_pct = round(100 * overall_present / overall_possible, 1) if overall_possible else 0.0
    overall_pct_prev = overall_trend = None
    if include_trend:
        prev_monday = (datetime.strptime(week_monday, '%Y-%m-%d') - timedelta(days=7)).strftime('%Y-%m-%d')
        prev_week_dates = {(datetime.strptime(prev_monday, '%Y-%m-%d') + timedelta(days=i)).strftime('%Y-%m-%d') for i in range(6)}
        if prev_week_dates & report_dates():
            overall_pct_prev = wa_weekly_payload(prev_monday, include_trend=False)['overallPct']
            overall_trend = round(overall_pct - overall_pct_prev, 1)
    day_label = lambda d: datetime.strptime(d, '%Y-%m-%d').strftime('%d %b %Y')
    week_label = f"Week of {day_label(week_monday)}"
    total_workforce = len(master)
    daily_trend = []
    for d in sorted(dates):
        present_count = max(total_workforce - daily_absent.get(d, 0), 0)
        pct = round(100 * present_count / total_workforce, 1) if total_workforce else 0.0
        daily_trend.append({'date': d, 'label': datetime.strptime(d, '%Y-%m-%d').strftime('%a %d'),
                             'present': present_count, 'attendancePct': pct})
    highest_day = max(daily_trend, key=lambda x: x['attendancePct']) if daily_trend else None
    lowest_day = min(daily_trend, key=lambda x: x['attendancePct']) if daily_trend else None
    summary = {'totalWorkforce': total_workforce, 'averageAttendancePct': overall_pct,
               'totalPresent': overall_present, 'totalAbsent': overall_possible - overall_present,
               'highestDay': highest_day, 'lowestDay': lowest_day, 'dailyTrend': daily_trend,
               'weekOnWeekGrowth': overall_trend}
    return {'week': week_monday, 'weekLabel': week_label, 'days': total_days,
            'fromLabel': day_label(min(dates)) if dates else '', 'toLabel': day_label(max(dates)) if dates else '',
            'overallPct': overall_pct, 'overallPctPrev': overall_pct_prev, 'overallTrend': overall_trend,
            'departments': departments, 'summary': summary}

def _wa_weekly_due(today):
    """Last week's (Mon-Sat) report, sent once a week from Monday to Wednesday, until the bot has sent
    it. A 'Send weekly report again' request from Settings goes first, on any day."""
    again = _wa('wa_settings').find_one({'_id': 'weekly_resend'}) or {}
    if again.get('week'):
        return {**wa_weekly_payload(again['week']), 'sendKey': again.get('key'), 'resend': True}
    day = datetime.strptime(today, '%Y-%m-%d')
    if day.weekday() >= WA_LOOKBACK_DAYS:   # Mon=0, Tue=1, Wed=2 only (same lookback window as the monthly report)
        return None
    this_monday = day - timedelta(days=day.weekday())
    week_monday = (this_monday - timedelta(days=7)).strftime('%Y-%m-%d')
    if _wa('wa_sent').find_one({'week': week_monday}):
        return None
    week_dates = {(datetime.strptime(week_monday, '%Y-%m-%d') + timedelta(days=i)).strftime('%Y-%m-%d') for i in range(6)}
    if not week_dates & report_dates():
        return None
    return {**wa_weekly_payload(week_monday), 'sendKey': f'week:{week_monday}'}

def _wa_monthly_due(today):
    """Last month's report, from the 1st to the 3rd of the month, until the bot has sent it.
    A 'Send monthly report again' request from Settings goes first, on any day."""
    again = _wa('wa_settings').find_one({'_id': 'monthly_resend'}) or {}
    if again.get('month'):
        return {**wa_monthly_payload(again['month']), 'sendKey': again.get('key'), 'resend': True}
    day = datetime.strptime(today, '%Y-%m-%d')
    if day.day > WA_LOOKBACK_DAYS:
        return None
    month = (day.replace(day=1) - timedelta(days=1)).strftime('%Y-%m')
    if _wa('wa_sent').find_one({'month': month}):
        return None
    if not any(d.startswith(month + '-') for d in report_dates()):
        return None
    return {**wa_monthly_payload(month), 'sendKey': f'month:{month}'}

@app.route('/api/whatsapp/pending', methods=['GET'])
def wa_pending():
    """For the bot: settings plus the newest imported report not yet sent (within the lookback window),
    and on the first days of a month, last month's summary until it is sent."""
    if not _bot_authorised():
        return jsonify({"message": "Bot token missing or wrong."}), 401
    try:
        settings = _wa_settings()
        sent = set(_wa('wa_sent').distinct('date'))
        today = request.args.get('today') or datetime.utcnow().strftime('%Y-%m-%d')
        monthly = _wa_monthly_due(today)
        weekly = _wa_weekly_due(today)
        oldest = (datetime.strptime(today, '%Y-%m-%d') - timedelta(days=WA_LOOKBACK_DAYS)).strftime('%Y-%m-%d')
        # A "Send again" request from Settings goes first and ignores the send time.
        resend = _wa('wa_settings').find_one({'_id': 'resend'}) or {}
        if resend.get('date') and resend['date'] not in sent:
            report = {**wa_daily_payload(resend['date']), 'sendKey': resend.get('key') or resend['date'], 'resend': True}
        else:
            candidates = sorted(d for d in report_dates() if oldest <= d <= today and d not in sent)
            report = {**wa_daily_payload(candidates[-1]), 'sendKey': candidates[-1]} if candidates else None
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify({'settings': settings, 'report': report, 'monthly': monthly, 'weekly': weekly})

@app.route('/api/whatsapp/sent', methods=['POST'])
def wa_mark_sent():
    if not _bot_authorised():
        return jsonify({"message": "Bot token missing or wrong."}), 401
    body = request.get_json(silent=True) or {}
    if 'month' in body:
        month = str(body['month'])
        if not re.match(r'^\d{4}-\d{2}$', month):
            return jsonify({"message": "month must be YYYY-MM"}), 400
        _wa('wa_sent').update_one({'month': month}, {'$set': {'month': month, 'sentAt': datetime.utcnow()}}, upsert=True)
        _wa('wa_settings').delete_one({'_id': 'monthly_resend', 'month': month})
        return jsonify({'month': month})
    if 'week' in body:
        week = str(body['week'])
        if not re.match(r'^\d{4}-\d{2}-\d{2}$', week):
            return jsonify({"message": "week must be YYYY-MM-DD (the Monday)"}), 400
        _wa('wa_sent').update_one({'week': week}, {'$set': {'week': week, 'sentAt': datetime.utcnow()}}, upsert=True)
        _wa('wa_settings').delete_one({'_id': 'weekly_resend', 'week': week})
        return jsonify({'week': week})
    date = str(body.get('date', ''))
    if not re.match(r'^\d{4}-\d{2}-\d{2}$', date):
        return jsonify({"message": "date must be YYYY-MM-DD"}), 400
    _wa('wa_sent').update_one({'date': date}, {'$set': {'date': date, 'sentAt': datetime.utcnow()}}, upsert=True)
    _wa('wa_settings').update_one({'_id': 'bot_status'}, {'$set': {'lastSentDate': date}}, upsert=True)
    _wa('wa_settings').delete_one({'_id': 'resend', 'date': date})
    return jsonify({'date': date})

@app.route('/api/whatsapp/resend', methods=['POST'])
def wa_resend():
    """Settings 'Send again': post a report to the group once more (default: the last one sent)."""
    try:
        status = _wa('wa_settings').find_one({'_id': 'bot_status'}) or {}
        date = str((request.get_json(silent=True) or {}).get('date') or status.get('lastSentDate') or '')
        if not re.match(r'^\d{4}-\d{2}-\d{2}$', date):
            return jsonify({"message": "No report has been sent yet, so there is nothing to send again."}), 400
        if date not in report_dates():
            return jsonify({"message": f"No imported report for {date}."}), 404
        key = f"{date}#resend-{datetime.utcnow().strftime('%Y%m%d%H%M%S')}"
        _wa('wa_sent').delete_one({'date': date})
        _wa('wa_settings').update_one({'_id': 'resend'}, {'$set': {'date': date, 'key': key}}, upsert=True)
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify({'date': date})

@app.route('/api/whatsapp/monthly-resend', methods=['POST'])
def wa_monthly_resend():
    """Settings 'Send monthly report again': post a month's summary pictures once more (default: last month)."""
    month = str((request.get_json(silent=True) or {}).get('month') or
                (datetime.utcnow().replace(day=1) - timedelta(days=1)).strftime('%Y-%m'))
    if not re.match(r'^\d{4}-\d{2}$', month):
        return jsonify({"message": "Month must be YYYY-MM."}), 400
    try:
        if not any(d.startswith(month + '-') for d in report_dates()):
            return jsonify({"message": f"No imported reports for {month}."}), 404
        key = f"month:{month}#resend-{datetime.utcnow().strftime('%Y%m%d%H%M%S')}"
        _wa('wa_settings').update_one({'_id': 'monthly_resend'}, {'$set': {'month': month, 'key': key}}, upsert=True)
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify({'month': month})

@app.route('/api/whatsapp/weekly-resend', methods=['POST'])
def wa_weekly_resend():
    """Settings 'Send weekly report again': post last week's (or a chosen week's) pictures once more.
    `week` is any date in YYYY-MM-DD; it is rounded back to that week's Monday."""
    body = request.get_json(silent=True) or {}
    today = datetime.utcnow()
    default_monday = (today - timedelta(days=today.weekday() + 7)).strftime('%Y-%m-%d')
    raw = str(body.get('week') or default_monday)
    if not re.match(r'^\d{4}-\d{2}-\d{2}$', raw):
        return jsonify({"message": "week must be YYYY-MM-DD."}), 400
    try:
        d = datetime.strptime(raw, '%Y-%m-%d')
    except ValueError:
        return jsonify({"message": "week must be a real date, YYYY-MM-DD."}), 400
    week_monday = (d - timedelta(days=d.weekday())).strftime('%Y-%m-%d')
    try:
        week_dates = {(datetime.strptime(week_monday, '%Y-%m-%d') + timedelta(days=i)).strftime('%Y-%m-%d') for i in range(6)}
        if not week_dates & report_dates():
            return jsonify({"message": f"No imported reports for the week of {week_monday}."}), 404
        key = f"week:{week_monday}#resend-{datetime.utcnow().strftime('%Y%m%d%H%M%S')}"
        _wa('wa_settings').update_one({'_id': 'weekly_resend'}, {'$set': {'week': week_monday, 'key': key}}, upsert=True)
    except Exception as e:
        return jsonify({"message": f"DB error: {e}"}), 500
    return jsonify({'week': week_monday})

@app.route('/api/whatsapp/heartbeat', methods=['POST'])
def wa_heartbeat():
    if not _bot_authorised():
        return jsonify({"message": "Bot token missing or wrong."}), 401
    body = request.get_json(silent=True) or {}
    status = {'seenAt': datetime.utcnow(), 'state': str(body.get('state', ''))[:40],
              'groupFound': body.get('groupFound'), 'lastError': (str(body['lastError'])[:300] if body.get('lastError') else None)}
    _wa('wa_settings').update_one({'_id': 'bot_status'}, {'$set': status}, upsert=True)
    return jsonify({'ok': True})

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    app.run(host='0.0.0.0', port=port, debug=False)
