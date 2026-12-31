/**
 * Teacher days: punches matched to the teacher's shifts, leave/holidays, and
 * the shift alerts ("not punched in yet", "forgot to punch out", "came late").
 *
 * Teachers without shifts: the first punch of the day is "in", the last one
 * (at least MIN_GAP minutes later) is "out".
 *
 * Teachers with shifts: each punch goes to the nearest shift (punches more than
 * MAX_DISTANCE minutes from every shift are "extra"). In a shift the first
 * punch is In and the last one is Out; a single punch is In if it is in the
 * first half of the shift, else Out. A punch less than MIN_GAP minutes after
 * the previous one is a double punch and ignored.
 */
const db = require('../db');
const { notify } = require('./push');
const { accessOf } = require('./access');

const MIN_GAP = 15;
const MAX_DISTANCE = 180;
/** Alerts only while the machine called in this many minutes (else the internet is down). */
const ONLINE_MINUTES = 10;
/** "Came late" is told only for punches this recent (not for old uploads). */
const LATE_NOTICE_MINUTES = 120;

const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** 1 = Monday … 7 = Sunday. */
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** Sorted HH:MM punches without double punches. */
function dedupe(times) {
  const out = [];
  for (const t of [...times].sort()) {
    if (!out.length || toMin(t) - toMin(out[out.length - 1]) >= MIN_GAP) out.push(t);
  }
  return out;
}

const distance = (t, s) => {
  const m = toMin(t);
  if (m < toMin(s.start)) return toMin(s.start) - m;
  if (m > toMin(s.end)) return m - toMin(s.end);
  return 0;
};

/** Puts each punch in its nearest shift → { slots: Map(shiftId → { in, out }), extra: [] }. */
function matchShifts(shifts, times) {
  const groups = new Map(shifts.map((s) => [s.id, []]));
  const extra = [];
  for (const t of dedupe(times)) {
    let best = null;
    for (const s of shifts) {
      const d = distance(t, s);
      if (d <= MAX_DISTANCE && (!best || d < best.d)) best = { s, d };
    }
    if (best) groups.get(best.s.id).push(t);
    else extra.push(t);
  }
  const slots = new Map();
  for (const s of shifts) {
    const g = groups.get(s.id);
    if (g.length >= 2) slots.set(s.id, { in: g[0], out: g[g.length - 1] });
    else if (g.length === 1) {
      const mid = (toMin(s.start) + toMin(s.end)) / 2;
      slots.set(s.id, toMin(g[0]) <= mid ? { in: g[0], out: null } : { in: null, out: g[0] });
    } else slots.set(s.id, { in: null, out: null });
  }
  return { slots, extra };
}

/**
 * Status of one shift on [date]:
 * upcoming · missing (past check-in time, no In yet) · inside · no_out · no_in ·
 * done · absent · leave · holiday.
 */
function shiftResult(s, slot, { date, today, now, leave }) {
  const t = date < today ? '99:99' : date > today ? '00:00' : now;
  let status;
  if (!slot.in && !slot.out) {
    if (leave) status = leave;
    else if (t >= s.end) status = 'absent';
    else if (t >= s.inUntil) status = 'missing';
    else status = 'upcoming';
  } else if (slot.in && !slot.out) status = t >= s.outAfter ? 'no_out' : 'inside';
  else if (!slot.in) status = 'no_in';
  else status = 'done';
  return {
    shiftId: s.id,
    name: s.name,
    start: s.start,
    end: s.end,
    in: slot.in,
    out: slot.out,
    status,
    lateMinutes: slot.in && slot.in > s.inUntil ? toMin(slot.in) - toMin(s.start) : 0,
    earlyMinutes: slot.out && slot.out < s.end ? toMin(s.end) - toMin(slot.out) : 0,
    minutes: slot.in && slot.out ? toMin(slot.out) - toMin(slot.in) : 0,
  };
}

const shiftJson = (r) => ({
  id: r.id,
  personId: r.person_id,
  name: r.name,
  start: r.start_time,
  end: r.end_time,
  inUntil: r.in_until,
  outAfter: r.out_after,
  days: r.days.map(Number),
  since: r.since,
});

/** Shifts of the institute's people → Map(personId → [shift]). */
async function shiftsOf(instituteId, personIds = null) {
  const rows = await db.query(
    `select *, to_char(created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as since from staff_shifts
     where institute_id = $1 ${personIds ? 'and person_id = any($2::uuid[])' : ''}
     order by start_time`,
    personIds ? [instituteId, personIds] : [instituteId],
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.person_id)) map.set(r.person_id, []);
    map.get(r.person_id).push(shiftJson(r));
  }
  return map;
}

/** Leave and holidays in [from, to] → { holidays: Set(date), leave: Set(`${personId}|${date}`) }. */
async function leavesOf(instituteId, from, to) {
  const rows = await db.query('select person_id, date from staff_leaves where institute_id = $1 and date between $2 and $3', [
    instituteId,
    from,
    to,
  ]);
  return {
    holidays: new Set(rows.filter((r) => !r.person_id).map((r) => r.date)),
    leave: new Set(rows.filter((r) => r.person_id).map((r) => `${r.person_id}|${r.date}`)),
  };
}

const leaveOf = (leaves, personId, date) =>
  leaves.holidays.has(date) ? 'holiday' : leaves.leave.has(`${personId}|${date}`) ? 'leave' : null;

/** One teacher's day from their punches and shifts. */
function dayOf(personId, date, times, shifts, leaves, today, now) {
  const leave = leaveOf(leaves, personId, date);
  const todays = shifts.filter((s) => s.days.includes(weekday(date)) && s.since <= date);
  if (!todays.length) {
    const kept = dedupe(times);
    const first = kept[0] ?? null;
    const last = kept.length > 1 ? kept[kept.length - 1] : null;
    return {
      date,
      in: first,
      out: last,
      minutes: last ? toMin(last) - toMin(first) : 0,
      leave,
      shifts: null,
      extra: [],
    };
  }
  const { slots, extra } = matchShifts(todays, times);
  const results = todays.map((s) => shiftResult(s, slots.get(s.id), { date, today, now, leave }));
  const ins = results.map((r) => r.in).filter(Boolean);
  const outs = results.map((r) => r.out).filter(Boolean);
  return {
    date,
    in: ins[0] ?? null,
    out: outs[outs.length - 1] ?? null,
    minutes: results.reduce((n, r) => n + r.minutes, 0),
    leave,
    shifts: results,
    extra,
  };
}

/**
 * Days of [people] ({ id, machine_id }) in [from, to] (not after today) →
 * Map(personId → [day]). Days with shifts are listed even without punches
 * (absent / leave); days without shifts only when there are punches.
 */
async function daysOf(instituteId, people, from, to, { today, now }) {
  const out = new Map(people.map((p) => [p.id, []]));
  if (!people.length) return out;
  const last = to < today ? to : today;
  const byPin = new Map(people.filter((p) => p.machine_id).map((p) => [String(p.machine_id), p.id]));
  const punches = new Map(); // `${personId}|${date}` → [HH:MM]
  if (byPin.size) {
    const rows = await db.query(
      `select pin, date, array_agg(left(time, 5) order by time) as times from punches
       where institute_id = $1 and date between $2 and $3 and pin = any($4::text[])
       group by pin, date`,
      [instituteId, from, last, [...byPin.keys()]],
    );
    for (const r of rows) punches.set(`${byPin.get(r.pin)}|${r.date}`, r.times);
  }
  const shifts = await shiftsOf(
    instituteId,
    people.map((p) => p.id),
  );
  const leaves = await leavesOf(instituteId, from, last);
  for (const p of people) {
    const mine = shifts.get(p.id) || [];
    for (let d = from; d <= last; d = addDays(d, 1)) {
      const times = punches.get(`${p.id}|${d}`) || [];
      const scheduled = mine.some((s) => s.days.includes(weekday(d)) && s.since <= d);
      if (!times.length && !scheduled && !leaveOf(leaves, p.id, d)) continue;
      if (!times.length && !scheduled) {
        out.get(p.id).push({ date: d, in: null, out: null, minutes: 0, leave: leaveOf(leaves, p.id, d), shifts: null, extra: [] });
        continue;
      }
      out.get(p.id).push(dayOf(p.id, d, times, mine, leaves, today, now));
    }
  }
  return out;
}

/** Month totals of a teacher's days. */
function summary(days) {
  const shifts = days.flatMap((d) => d.shifts || []);
  return {
    daysPresent: days.filter((d) => d.in || d.out).length,
    totalMinutes: days.reduce((n, d) => n + d.minutes, 0),
    lateCount: shifts.filter((s) => s.lateMinutes > 0).length,
    absentCount: shifts.filter((s) => s.status === 'absent').length,
    earlyCount: shifts.filter((s) => s.earlyMinutes > 0).length,
    noOutCount: shifts.filter((s) => s.status === 'no_out').length,
    leaveDays: days.filter((d) => d.leave).length,
  };
}

// ---- Alerts -----------------------------------------------------------------

const ampm = (hhmm) => {
  const m = toMin(hhmm);
  const h = Math.floor(m / 60) % 12 || 12;
  return `${h}:${String(m % 60).padStart(2, '0')} ${m < 720 ? 'AM' : 'PM'}`;
};

/** Sends today's due shift alerts (runs every minute). Returns how many alerts were sent. */
async function runStaffAlerts({ date, time }) {
  const insts = await db.query(
    `select i.* from institutes i
     where exists (select 1 from staff_shifts s where s.institute_id = i.id and $1 = any(s.days))
       and exists (select 1 from devices d where d.institute_id = i.id
                   and d.last_seen_at > now() - make_interval(mins => $2))`,
    [weekday(date), ONLINE_MINUTES],
  );
  let sent = 0;
  for (const inst of insts) {
    if (!accessOf(inst).allowed) continue;
    try {
      sent += await alertsFor(inst, date, time);
    } catch (e) {
      console.error('[staff alerts]', inst.id, e.message);
    }
  }
  return sent;
}

async function alertsFor(inst, date, time) {
  const people = await db.query(
    `select id, name, machine_id, true as has_login from users where institute_id = $1 and active
     union all select id, name, machine_id, false from machine_staff where institute_id = $1 and active`,
    [inst.id],
  );
  const owners = (await db.query("select id from users where institute_id = $1 and role = 'owner' and active", [inst.id])).map(
    (u) => u.id,
  );
  const days = await daysOf(inst.id, people, date, date, { today: date, now: time });
  let sent = 0;
  for (const p of people) {
    const day = days.get(p.id)[0];
    if (!day?.shifts || day.leave) continue;
    for (const r of day.shifts) {
      const send = async (kind, teacherText, ownerText, toOwner) => {
        const row = await db.one(
          'insert into staff_alerts (shift_id, date, kind) values ($1, $2, $3) on conflict do nothing returning kind',
          [r.shiftId, date, kind],
        );
        if (!row) return;
        sent += 1;
        const teacher = p.has_login && inst.notify_teacher ? p.id : null;
        if (teacher && teacherText) await notify([teacher], { kind, ...teacherText });
        if (toOwner && ownerText) await notify(owners.filter((o) => o !== teacher), { kind, ...ownerText });
      };
      const shift = `${r.name} shift (${ampm(r.start)})`;
      if (r.status === 'missing') {
        await send(
          'no_in',
          { title: 'You have not punched in', body: `Please punch in on the fingerprint machine for your ${shift}.` },
          { title: `${p.name} has not punched in yet`, body: `${p.name} has not punched in for ${shift}. Please check.` },
          inst.notify_owner,
        );
      } else if (r.status === 'no_out' && toMin(time) < toMin(r.end) + MAX_DISTANCE) {
        await send(
          'no_out',
          { title: 'You forgot to punch out', body: `Please punch out on the fingerprint machine for your ${shift}.` },
          { title: `${p.name} has not punched out`, body: `${p.name} came at ${ampm(r.in)} but has not punched out of ${shift}.` },
          inst.notify_owner,
        );
      }
      if (r.lateMinutes > 0 && toMin(time) - toMin(r.in) <= LATE_NOTICE_MINUTES) {
        await send(
          'late',
          null,
          {
            title: `${p.name} came late`,
            body: `${p.name} punched in at ${ampm(r.in)} for ${shift} (${r.lateMinutes} min late).`,
          },
          inst.notify_late,
        );
      }
    }
  }
  return sent;
}

module.exports = {
  MIN_GAP,
  toMin,
  hm,
  weekday,
  dedupe,
  matchShifts,
  shiftsOf,
  daysOf,
  summary,
  runStaffAlerts,
};
