import { useEffect, useMemo, useState } from 'react';
import { Clock, Plus, Trash2 } from 'lucide-react';
import { apiRequest } from './api';
import type { Employee } from './data';

type Rule = { kind: 'dept' | 'employee'; key: string; name?: string; start: string; end: string; grace: number | string };

/**
 * HR's own shift times. Late = first IN after start + grace (counted from the start time);
 * early out = last OUT before the end time. An employee's own time wins over their department's.
 * Anyone without a time here keeps the eSSL report's late / early minutes.
 */
export function ShiftTimings({ auth, employees }: { auth: string; employees: Employee[] }) {
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [saved, setSaved] = useState('');
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const departments = useMemo(() => [...new Set(employees.map((e) => e.department).filter(Boolean))].sort(), [employees]);
  const byId = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);
  const sortedEmployees = useMemo(() => [...employees].sort((a, b) => a.name.localeCompare(b.name)), [employees]);

  const load = async () => {
    try {
      const response = await apiRequest<{ rules: Rule[] }>('/api/shift-rules', auth);
      setRules(response.rules);
      setSaved(JSON.stringify(response.rules));
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'Could not load shift timings.', error: true });
    }
  };
  useEffect(() => { void load(); }, [auth]); // eslint-disable-line react-hooks/exhaustive-deps

  const update = (index: number, change: Partial<Rule>) => setRules((current) => current && current.map((rule, i) => (i === index ? { ...rule, ...change } : rule)));
  const add = (kind: Rule['kind']) => setRules((current) => [...(current ?? []), { kind, key: '', start: kind === 'dept' ? '09:00' : '', end: '', grace: 5 }]);
  const remove = (index: number) => setRules((current) => current && current.filter((_, i) => i !== index));
  const dirty = rules !== null && JSON.stringify(rules) !== saved;

  const save = async () => {
    if (!rules) return;
    setBusy(true);
    setMessage(null);
    try {
      const body = { rules: rules.filter((rule) => rule.key).map((rule) => ({ ...rule, grace: Number(rule.grace) || 0 })) };
      const response = await apiRequest<{ rules: Rule[]; recalculated: number }>('/api/shift-rules', auth, { method: 'PUT', body: JSON.stringify(body) });
      setRules(response.rules);
      setSaved(JSON.stringify(response.rules));
      setMessage({ text: `Shift timings saved. Late and early out recalculated (${response.recalculated} day records changed).` });
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'Save failed.', error: true });
    } finally {
      setBusy(false);
    }
  };

  return <section className="panel workspace-panel wa-panel shift-panel">
    <div className="wa-card">
      <div className="wa-card-head">
        <div>
          <h3><Clock size={16} /> Shift timings <span className="wa-count">{rules?.length ?? 0} set</span></h3>
          <p>Late is counted from the start time once someone comes in after start + grace (8:30 with 5 min grace: 8:34 is on time, 8:40 is 10 min late). Early out is counted from the end time. An employee's own time wins over their department. Anyone not listed keeps the eSSL report's late / early minutes.</p>
        </div>
        <div className="shift-actions">
          <button className="button-secondary" onClick={() => add('dept')}><Plus size={14} /> Department</button>
          <button className="button-secondary" onClick={() => add('employee')}><Plus size={14} /> Employee</button>
          <button className="button-primary" disabled={!dirty || busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
      {rules === null ? <p className="form-hint">Loading shift timings…</p> : <div className="table-scroll"><table className="wa-table shift-table">
        <thead><tr><th>FOR</th><th>START</th><th>END</th><th>GRACE (MIN)</th><th /></tr></thead>
        <tbody>
          {rules.map((rule, index) => {
            const employee = rule.kind === 'employee' ? byId.get(rule.key) : undefined;
            return <tr key={index}>
              <td>
                <span className={`shift-kind ${rule.kind}`}>{rule.kind === 'dept' ? 'Department' : 'Employee'}</span>
                {rule.kind === 'dept'
                  ? <select value={rule.key} onChange={(event) => update(index, { key: event.target.value })}>
                      <option value="">Choose department</option>
                      {[...new Set([...(rule.key ? [rule.key] : []), ...departments])].map((dept) => <option key={dept} value={dept}>{dept}</option>)}
                    </select>
                  : <select value={rule.key} onChange={(event) => update(index, { key: event.target.value })}>
                      <option value="">Choose employee</option>
                      {rule.key && !employee && <option value={rule.key}>{rule.name || rule.key}</option>}
                      {sortedEmployees.map((e) => <option key={e.id} value={e.id}>{e.name} · {e.id} · {e.department}</option>)}
                    </select>}
              </td>
              <td><input type="time" value={rule.start} onChange={(event) => update(index, { start: event.target.value })} /></td>
              <td><input type="time" value={rule.end} onChange={(event) => update(index, { end: event.target.value })} /></td>
              <td><input type="number" min={0} max={120} value={rule.grace} onChange={(event) => update(index, { grace: event.target.value })} /></td>
              <td><button className="icon-button" title="Remove" aria-label="Remove" onClick={() => remove(index)}><Trash2 size={15} /></button></td>
            </tr>;
          })}
          {!rules.length && <tr><td className="empty-table" colSpan={5}>No shift timings. Everyone uses the eSSL report's late / early minutes.</td></tr>}
        </tbody>
      </table></div>}
      {message && <p className={`wa-message ${message.error ? 'form-error' : 'form-success'}`}>{message.text}</p>}
    </div>
  </section>;
}
