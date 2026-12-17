const { todayIST } = require('../utils/scope');

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Months billed so far for a monthly fee starting on [feeStart] (India time).
 * "YYYY-MM-DD" (fees start date, like the old Teachers App): one month is
 * billed on the start date and again on the same day of every later month
 * (the 31st counts as the month's last day in shorter months).
 * Older "YYYY-MM" values: the start month and every month up to this one.
 */
function monthsBilled(feeStart, today = todayIST()) {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(feeStart || '');
  if (!m) return 0;
  const [ty, tm, td] = today.split('-').map(Number);
  const months = (ty - Number(m[1])) * 12 + (tm - Number(m[2]));
  if (!m[3]) return Math.max(0, months + 1);
  const lastDay = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
  const reached = td >= Math.min(Number(m[3]), lastDay);
  return Math.max(0, months + (reached ? 1 : 0));
}

/**
 * What the student owes in total so far: one-time fees (total_fees) plus the
 * monthly fee for every month billed. Students without a monthly fee: total_fees.
 */
const totalDue = (st, today) =>
  round2(st.total_fees + (st.monthly_fee > 0 ? st.monthly_fee * monthsBilled(st.fee_start, today) : 0));

const feesDue = (st, today) => Math.max(0, round2(totalDue(st, today) - st.fees_paid));

/** `students` row -> API object; fee fields only when [withFees]. */
function toPublic(st, withFees = true) {
  const out = {
    id: st.id,
    class: st.class_id,
    name: st.name,
    fatherName: st.father_name,
    contact: st.contact,
    parentMobile: st.parent_mobile,
    rollNo: st.roll_no,
    email: st.email,
    dateOfBirth: st.date_of_birth,
    disabled: st.disabled,
    // User ID on the fingerprint machine (null = none).
    machineId: st.machine_id ?? null,
    // Changes whenever the photo changes (null = no photo); fetch GET /students/:id/photo.
    photoUpdatedAt: st.photo_updated_at ?? null,
    createdAt: st.created_at,
  };
  if (withFees) {
    Object.assign(out, {
      // Everything billed so far (one-time + months); `oneTimeFees` is the stored part.
      totalFees: totalDue(st),
      oneTimeFees: st.total_fees,
      monthlyFee: st.monthly_fee ?? 0,
      feeStart: st.fee_start ?? null,
      monthsBilled: st.monthly_fee > 0 ? monthsBilled(st.fee_start) : 0,
      feesPaid: st.fees_paid,
      feesDue: feesDue(st),
      feesDueDate: st.fees_due_date,
    });
  }
  return out;
}

/**
 * API field -> column. `totalFees` sets the one-time part (for students without
 * a monthly fee it is simply the total).
 */
const COLUMNS = {
  name: 'name',
  fatherName: 'father_name',
  contact: 'contact',
  parentMobile: 'parent_mobile',
  rollNo: 'roll_no',
  email: 'email',
  dateOfBirth: 'date_of_birth',
  totalFees: 'total_fees',
  monthlyFee: 'monthly_fee',
  feeStart: 'fee_start',
  feesDueDate: 'fees_due_date',
  disabled: 'disabled',
  machineId: 'machine_id',
};

module.exports = { toPublic, feesDue, totalDue, monthsBilled, round2, COLUMNS };
