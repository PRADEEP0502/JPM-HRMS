import { useEffect, useMemo, useState } from 'react';
import { CalendarDays, ChevronDown, ChevronUp, Clock, MessageCircle, RefreshCw, Search, Send, Users } from 'lucide-react';
import { apiRequest } from './api';
import type { Employee } from './data';

type WaSettings = { enabled: boolean; groupName: string; sendTime: string; departmentOrder: string[]; weeklySummaryGroup: string };
type WaBot = { online: boolean; state: string; groupFound: boolean | null; lastSentDate: string | null; lastError: string | null; seenAt: string | null };
type WaResponse = {
  settings: WaSettings;
  hods: Record<string, { name: string; phone: string; groupName?: string }>;
  phones: Record<string, string>;
  departments: string[];
  tokenConfigured: boolean;
  bot: WaBot;
};

const botLabel: Record<string, string> = {
  connected: 'Bot online · WhatsApp connected',
  'waiting-for-qr': 'Bot online · scan the QR code on the office PC',
  reconnecting: 'Bot online · reconnecting to WhatsApp',
  'logged-out': 'Bot logged out of WhatsApp · scan again on the office PC',
  starting: 'Bot starting',
  offline: 'Bot offline · start it on the office PC',
};

/** Shows a phone number like 98765 43210 (without the 91 country code) for editing. */
const displayPhone = (phone: string) => {
  const local = phone.startsWith('91') && phone.length === 12 ? phone.slice(2) : phone;
  return local.length === 10 ? `${local.slice(0, 5)} ${local.slice(5)}` : local;
};

export function WhatsAppSettings({ auth, employees }: { auth: string; employees: Employee[] }) {
  const [data, setData] = useState<WaResponse | null>(null);
  const [loadError, setLoadError] = useState('');
  const [form, setForm] = useState<WaSettings>({ enabled: false, groupName: '', sendTime: '10:00', departmentOrder: [], weeklySummaryGroup: '' });
  const [hodDrafts, setHodDrafts] = useState<Record<string, { name: string; phone: string; groupName: string }>>({});
  const [phoneDrafts, setPhoneDrafts] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [saving, setSaving] = useState('');
  const [resendMonth, setResendMonth] = useState(() => {
    const d = new Date(); d.setDate(0); // last day of last month
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const [resendWeek, setResendWeek] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - 7); // Monday of last week
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });
  const [query, setQuery] = useState('');
  const [orderChanged, setOrderChanged] = useState(false);

  const load = async () => {
    setLoadError('');
    try {
      const response = await apiRequest<WaResponse>('/api/whatsapp/settings', auth);
      setData(response);
      setForm({ ...response.settings, departmentOrder: response.settings.departmentOrder ?? [] });
      setOrderChanged(false);
      setHodDrafts(Object.fromEntries(response.departments.map((dept) => [dept, {
        name: response.hods[dept]?.name ?? '',
        phone: response.hods[dept]?.phone ? displayPhone(response.hods[dept].phone) : '',
        groupName: response.hods[dept]?.groupName ?? '',
      }])));
      setPhoneDrafts(Object.fromEntries(Object.entries(response.phones).map(([ticket, phone]) => [ticket, displayPhone(phone)])));
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not load WhatsApp settings.');
    }
  };
  useEffect(() => { void load(); }, [auth]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (key: string, action: () => Promise<unknown>, success: string) => {
    setSaving(key);
    setMessage(null);
    try {
      await action();
      setMessage({ text: success });
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'Save failed.', error: true });
    } finally {
      setSaving('');
    }
  };

  // Departments in message order: HR's saved order first, any others after it (Office first, then A–Z).
  const orderedDepartments = useMemo(() => {
    const all = data?.departments ?? [];
    const chosen = form.departmentOrder.filter((dept) => all.includes(dept));
    const isOffice = (dept: string) => dept.trim().toLowerCase() === 'office';
    const rest = all.filter((dept) => !chosen.includes(dept))
      .sort((a, b) => Number(isOffice(b)) - Number(isOffice(a)) || a.localeCompare(b));
    return [...chosen, ...rest];
  }, [data, form.departmentOrder]);
  const moveDepartment = (index: number, step: -1 | 1) => {
    const next = [...orderedDepartments];
    const target = index + step;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setForm({ ...form, departmentOrder: next });
    setOrderChanged(true);
  };

  const saveSettings = (key = 'settings', success = 'WhatsApp alert settings saved.') => run(key, async () => {
    await apiRequest('/api/whatsapp/settings', auth, { method: 'PUT', body: JSON.stringify({ ...form, departmentOrder: orderedDepartments }) });
    setOrderChanged(false);
  }, success);
  const sendAgain = () => run('resend', async () => {
    await apiRequest('/api/whatsapp/resend', auth, { method: 'POST', body: '{}' });
  }, 'Sending again. The bot posts it to the group within a minute.');
  const sendMonthAgain = () => run('month-resend', async () => {
    await apiRequest('/api/whatsapp/monthly-resend', auth, { method: 'POST', body: JSON.stringify({ month: resendMonth }) });
  }, 'Monthly report queued. The bot posts the pictures to the groups within a minute.');
  const sendWeekAgain = () => run('week-resend', async () => {
    await apiRequest('/api/whatsapp/weekly-resend', auth, { method: 'POST', body: JSON.stringify({ week: resendWeek }) });
  }, 'Weekly report queued. The bot posts the pictures and summary within a minute.');
  const saveHod = (department: string) => run(`hod-${department}`, async () => {
    const saved = await apiRequest<{ name: string; phone: string; groupName: string }>('/api/whatsapp/hods', auth, { method: 'PUT', body: JSON.stringify({ department, ...hodDrafts[department] }) });
    setHodDrafts((current) => ({ ...current, [department]: { name: saved.name, phone: saved.phone ? displayPhone(saved.phone) : '', groupName: saved.groupName ?? '' } }));
    setData((current) => current && { ...current, hods: { ...current.hods, [department]: { name: saved.name, phone: saved.phone, groupName: saved.groupName ?? '' } } });
  }, `Saved for ${department}.`);
  const savePhone = (employee: Employee) => run(`phone-${employee.id}`, async () => {
    const saved = await apiRequest<{ phone: string }>(`/api/employees/${encodeURIComponent(employee.id)}/phone`, auth, { method: 'PUT', body: JSON.stringify({ phone: phoneDrafts[employee.id] ?? '' }) });
    setPhoneDrafts((current) => ({ ...current, [employee.id]: saved.phone ? displayPhone(saved.phone) : '' }));
    setData((current) => current && { ...current, phones: { ...current.phones, [employee.id]: saved.phone } });
  }, `Phone saved for ${employee.name}.`);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return employees
      .filter((employee) => !q || [employee.name, employee.id, employee.department].some((value) => value.toLowerCase().includes(q)))
      .sort((a, b) => a.department.localeCompare(b.department) || a.name.localeCompare(b.name));
  }, [employees, query]);

  const withPhone = data ? employees.filter((employee) => data.phones[employee.id]).length : 0;
  const bot = data?.bot;

  const connected = Boolean(bot?.online && bot.state === 'connected');
  const lastSent = bot?.lastSentDate ? new Date(`${bot.lastSentDate}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : null;
  const hodCount = orderedDepartments.filter((dept) => data?.hods[dept]?.phone).length;

  return <section className="panel workspace-panel wa-panel">
    <header className="wa-hero">
      <div className="wa-hero-icon"><MessageCircle size={22} /></div>
      <div className="wa-hero-copy">
        <h2>WhatsApp alerts</h2>
        <p>A daily attendance summary posted to your WhatsApp group, department by department, tagging each HOD and employee.</p>
        <div className="wa-hero-tags">
          <span className="t-present">Present</span><span className="t-absent">Absent</span><span className="t-late">Late arrivals</span><span className="t-early">Early departures</span><span className="t-missing">Missing punches</span>
        </div>
      </div>
      <button className="button-tertiary wa-refresh" onClick={() => void load()}><RefreshCw size={14} /> Refresh</button>
    </header>

    {loadError ? <p className="form-error">{loadError}</p> : !data ? <p className="form-hint">Loading WhatsApp settings…</p> : <>
      <div className={`wa-status ${connected ? 'ok' : 'warn'}`}>
        <div className="wa-status-item wa-status-main">
          <i className="wa-pulse" />
          <div><small>Bot status</small><strong>{botLabel[bot?.state ?? 'offline'] ?? `Bot: ${bot?.state}`}</strong></div>
        </div>
        <div className="wa-status-item"><div><small>Last sent</small><strong>{lastSent ? `Report of ${lastSent}` : 'Nothing sent yet'}</strong></div></div>
        <div className="wa-status-item"><div><small>Group</small><strong>{form.groupName || 'Not set'}{bot?.groupFound === false ? ' · not found' : ''}</strong></div></div>
        {bot?.lastSentDate && <button className="button-secondary wa-resend" disabled={saving === 'resend' || !form.enabled} title={form.enabled ? 'Post the last report to the group again, with the current tags' : 'Turn on Send daily alerts first'} onClick={() => void sendAgain()}><Send size={14} /> {saving === 'resend' ? 'Sending…' : 'Send again'}</button>}
        {(bot?.lastError || !data.tokenConfigured) && <p className="wa-status-error">{bot?.lastError || 'WA_BOT_TOKEN is not set on the server.'}</p>}
      </div>

      <div className="wa-card">
        <div className="wa-card-head"><div><h3>Delivery</h3><p>Where and when the daily summary is posted.</p></div></div>
        <div className="wa-delivery">
          <label className={`wa-toggle ${form.enabled ? 'on' : ''}`}>
            <input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />
            <span className="wa-toggle-track"><span /></span>
            <span className="wa-toggle-text"><strong>Daily alerts</strong><small>{form.enabled ? 'On' : 'Off'}</small></span>
          </label>
          <label className="wa-field wa-field-wide">WhatsApp group name<span className="wa-input-icon"><Users size={15} /><input value={form.groupName} maxLength={100} placeholder="Exact group name, e.g. P-HRMS Attendance" onChange={(event) => setForm({ ...form, groupName: event.target.value })} /></span></label>
          <label className="wa-field">Send time<span className="wa-input-icon"><Clock size={15} /><input type="time" value={form.sendTime} onChange={(event) => setForm({ ...form, sendTime: event.target.value })} /></span></label>
          <button className="button-primary wa-save" disabled={saving === 'settings'} onClick={() => void saveSettings()}>{saving === 'settings' ? 'Saving…' : 'Save'}</button>
        </div>
        <div className="wa-monthly">
          <div className="wa-monthly-text"><CalendarDays size={16} /><div><strong>Monthly report</strong><small>Table pictures for every employee, sent to each department group on the 1st of every month.</small></div></div>
          <label className="wa-field">Month<input type="month" value={resendMonth} onChange={(event) => setResendMonth(event.target.value)} /></label>
          <button className="button-secondary" disabled={saving === 'month-resend' || !form.enabled || !resendMonth} title={form.enabled ? 'Post the summary pictures for this month to the groups now' : 'Turn on alerts first'} onClick={() => void sendMonthAgain()}><Send size={14} /> {saving === 'month-resend' ? 'Sending…' : 'Send now'}</button>
        </div>
        <div className="wa-monthly">
          <div className="wa-monthly-text"><CalendarDays size={16} /><div><strong>Weekly report</strong><small>Dept-%/overall overview plus per-employee tables, sent to each department group every Monday morning.</small></div></div>
          <label className="wa-field">Week<input type="date" value={resendWeek} onChange={(event) => setResendWeek(event.target.value)} /></label>
          <button className="button-secondary" disabled={saving === 'week-resend' || !form.enabled || !resendWeek} title={form.enabled ? 'Post the pictures for this week to the groups now' : 'Turn on alerts first'} onClick={() => void sendWeekAgain()}><Send size={14} /> {saving === 'week-resend' ? 'Sending…' : 'Send now'}</button>
        </div>
        <div className="wa-monthly">
          <div className="wa-monthly-text"><CalendarDays size={16} /><div><strong>Weekly summary report</strong><small>Workforce, average %, best/worst day and a trend chart, sent to a separate group every Monday morning.</small></div></div>
          <label className="wa-field wa-field-wide">Summary WhatsApp group<span className="wa-input-icon"><Users size={15} /><input value={form.weeklySummaryGroup} maxLength={100} placeholder="Exact group name, e.g. MDs Attendance" onChange={(event) => setForm({ ...form, weeklySummaryGroup: event.target.value })} /></span></label>
        </div>
        {message && <p className={`wa-message ${message.error ? 'form-error' : 'form-success'}`}>{message.text}</p>}
      </div>

      <div className="wa-card">
        <div className="wa-card-head">
          <div>
            <h3>Department order &amp; HODs <span className="wa-count">{orderedDepartments.length} departments · {hodCount} HODs</span></h3>
            <p>Use the arrows to set which department comes first in the message. The HOD is tagged under their department. Give a department its own WhatsApp group to also send its part there; the main group still gets the full report.</p>
          </div>
          {orderChanged && <div className="wa-unsaved"><span>Order changed</span><button className="button-primary" disabled={saving === 'order'} onClick={() => void saveSettings('order', 'Department order saved.')}>{saving === 'order' ? 'Saving…' : 'Save order'}</button></div>}
        </div>

        <div className="wa-order-strip" aria-label="Message order">
          <span className="wa-order-strip-label">Message order</span>
          <div className="wa-order-chips">
            {orderedDepartments.map((dept, index) => <span key={dept} className={`wa-order-chip ${index === 0 ? 'first' : ''}`}><b>{index + 1}</b>{dept}</span>)}
          </div>
        </div>

        <ol className="wa-dept-list">
          {orderedDepartments.map((dept, index) => {
            const saved = data.hods[dept];
            const draft = hodDrafts[dept] ?? { name: '', phone: '', groupName: '' };
            const dirty = draft.name !== (saved?.name ?? '') || draft.phone.replace(/\s/g, '') !== (saved?.phone ? displayPhone(saved.phone) : '').replace(/\s/g, '')
              || draft.groupName.trim() !== (saved?.groupName ?? '');
            return <li key={dept} className="wa-dept-card">
              <div className="wa-dept-rank">
                <button type="button" title="Move up" aria-label={`Move ${dept} up`} disabled={index === 0} onClick={() => moveDepartment(index, -1)}><ChevronUp size={16} /></button>
                <span>{index + 1}</span>
                <button type="button" title="Move down" aria-label={`Move ${dept} down`} disabled={index === orderedDepartments.length - 1} onClick={() => moveDepartment(index, 1)}><ChevronDown size={16} /></button>
              </div>
              <div className="wa-dept-name">
                <strong>{dept}</strong>
                <small className={saved?.phone ? 'ok' : ''}>{saved?.phone ? `HOD · ${saved.name || displayPhone(saved.phone)}` : 'No HOD yet'}</small>
                <small className={`wa-dept-group ${saved?.groupName ? 'own' : ''}`}>{saved?.groupName ? `Own group · ${saved.groupName}` : 'Main group only'}</small>
              </div>
              <label className="wa-field">HOD name<input value={draft.name} placeholder="HOD name" onChange={(event) => setHodDrafts({ ...hodDrafts, [dept]: { ...draft, name: event.target.value } })} /></label>
              <label className="wa-field">Mobile<input inputMode="tel" value={draft.phone} placeholder="98765 43210" onChange={(event) => setHodDrafts({ ...hodDrafts, [dept]: { ...draft, phone: event.target.value } })} /></label>
              <label className="wa-field">Department WhatsApp group<input value={draft.groupName} maxLength={100} placeholder="Optional, exact group name" onChange={(event) => setHodDrafts({ ...hodDrafts, [dept]: { ...draft, groupName: event.target.value } })} /></label>
              <button className="button-secondary wa-dept-save" disabled={!dirty || saving === `hod-${dept}`} onClick={() => void saveHod(dept)}>{saving === `hod-${dept}` ? 'Saving…' : 'Save'}</button>
            </li>;
          })}
        </ol>
      </div>

      <div className="wa-card">
      <div className="wa-card-head"><div><h3>Employee mobile numbers <span className="wa-count">{withPhone} of {employees.length} added</span></h3><p>Employees without a number are listed by name only.</p></div></div>
      <label className="table-search wa-search"><Search size={15} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search name, ID or department" /></label>
      <div className="table-scroll wa-phone-list"><table className="wa-table"><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>MOBILE</th><th /></tr></thead><tbody>
        {filtered.map((employee) => {
          const saved = data.phones[employee.id] ? displayPhone(data.phones[employee.id]) : '';
          const draft = phoneDrafts[employee.id] ?? '';
          return <tr key={employee.id}>
            <td>{employee.name}<small className="wa-id">{employee.id}</small></td>
            <td>{employee.department}</td>
            <td><input inputMode="tel" value={draft} placeholder="98765 43210" onChange={(event) => setPhoneDrafts({ ...phoneDrafts, [employee.id]: event.target.value })} onKeyDown={(event) => { if (event.key === 'Enter') void savePhone(employee); }} /></td>
            <td><button className="button-secondary" disabled={draft === saved || saving === `phone-${employee.id}`} onClick={() => void savePhone(employee)}>{saving === `phone-${employee.id}` ? '…' : 'Save'}</button></td>
          </tr>;
        })}
        {!filtered.length && <tr><td className="empty-table" colSpan={4}>No employees match this search.</td></tr>}
      </tbody></table></div>
      </div>
    </>}
  </section>;
}
