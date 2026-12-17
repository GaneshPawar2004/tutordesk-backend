// Kaksha admin: manage institute subscriptions and individual logins.
(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = 'kaksha_admin_key';
  let key = sessionStorage.getItem(KEY) || '';
  let view = 'institutes';
  let searchTimer;

  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const date = (value) => (value ? new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');

  function toast(message) {
    const element = $('msg');
    element.textContent = message;
    element.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => element.classList.add('hidden'), 2800);
  }

  async function api(path, options = {}) {
    const response = await fetch(`/api/v1/admin${path}`, {
      ...options,
      headers: { ...(options.headers || {}), 'content-type': 'application/json', 'x-admin-key': key },
    });
    const data = response.status === 204 ? null : await response.json().catch(() => null);
    if (response.status === 401) {
      signOut();
      throw new Error('Admin key rejected. Please sign in again.');
    }
    if (!response.ok) throw new Error(data?.error?.message || `Request failed (${response.status})`);
    return data;
  }

  function show(signedIn) {
    $('login').classList.toggle('hidden', signedIn);
    $('panel').classList.toggle('hidden', !signedIn);
    $('logout').classList.toggle('hidden', !signedIn);
  }

  function signOut() {
    key = '';
    sessionStorage.removeItem(KEY);
    show(false);
  }

  function statusBadge(item) {
    if (item.status === 'blocked') return '<span class="badge b-blocked">Blocked</span>';
    if (item.status === 'active') {
      return item.allowed
        ? `<span class="badge b-active">Active plan</span><div class="muted">${item.accessUntil ? `until ${date(item.accessUntil)}` : 'No end date'}</div>`
        : `<span class="badge b-ended">Plan ended</span><div class="muted">${date(item.accessUntil)}</div>`;
    }
    return item.allowed
      ? `<span class="badge b-trial">Free trial</span><div class="muted">${item.trialDaysRemaining} day(s) left</div>`
      : `<span class="badge b-ended">Trial ended</span><div class="muted">${date(item.trialEndsAt)}</div>`;
  }

  function instituteRow(item) {
    const owner = item.owner || {};
    return `<tr data-id="${esc(item.id)}">
      <td><div class="cell-stack"><strong>${esc(item.name)}</strong><span class="muted">Joined ${date(item.createdAt)}</span></div></td>
      <td><div class="cell-stack"><strong>${esc(owner.name || '—')}</strong><span class="muted">${esc(owner.email || '')}<br>${esc(owner.mobile || '')}${item.ownerVerified === false ? '<br>Unverified email' : ''}</span></div></td>
      <td class="muted">${item.studentCount ?? 0} students<br>${item.staffCount ?? 0} staff</td>
      <td>${statusBadge(item)}</td>
      <td><div class="action-stack">
        <div class="action-row"><select data-until aria-label="Plan duration">
          <option value="">No end date</option><option value="30">1 month</option><option value="90">3 months</option><option value="180">6 months</option><option value="365">1 year</option>
        </select><button class="green" data-act="allow" type="button">Allow</button></div>
        <div class="action-row">${item.status === 'trial' ? '<button class="ghost" data-act="trial7" type="button">Add 7 trial days</button>' : ''}<button class="red" data-act="block" type="button" ${item.status === 'blocked' ? 'disabled' : ''}>Block institution</button></div>
      </div></td>
    </tr>`;
  }

  function userRow(user) {
    const sub = user.subscription;
    const isOwner = user.role === 'owner';
    return `<tr data-id="${esc(user.id)}" data-active="${user.active}">
      <td><div class="cell-stack"><strong>${esc(user.name)}</strong><span class="muted">${esc(user.email)}${user.emailVerified ? '' : ' · email unverified'}</span></div></td>
      <td><div class="cell-stack"><strong>${esc(user.instituteName)}</strong><span class="muted">${esc(user.mobile || 'No mobile')}</span></div></td>
      <td><div class="cell-stack"><span class="badge ${isOwner ? 'b-owner' : 'b-staff'}">${isOwner ? 'Owner' : 'Staff'}</span><span class="badge ${user.active ? 'b-active' : 'b-disabled'}">${user.active ? 'Login enabled' : 'Login disabled'}</span></div></td>
      <td>${statusBadge(sub)}</td>
      <td><button class="${user.active ? 'red' : 'green'}" data-user-toggle type="button">${user.active ? 'Disable login' : 'Enable login'}</button></td>
    </tr>`;
  }

  async function loadInstitutes(query) {
    const { institutes } = await api(`/institutes${query ? `?q=${encodeURIComponent(query)}` : ''}`);
    const allowed = institutes.filter((item) => item.allowed).length;
    $('counts').textContent = `${institutes.length} institution(s) · ${allowed} with access · ${institutes.length - allowed} without access`;
    $('rows').innerHTML = institutes.length
      ? institutes.map(instituteRow).join('')
      : '<tr><td colspan="5" class="empty">No institutions found.</td></tr>';
  }

  async function loadUsers(query) {
    const { users } = await api(`/users${query ? `?q=${encodeURIComponent(query)}` : ''}`);
    const enabled = users.filter((user) => user.active).length;
    $('counts').textContent = `${users.length} user account(s) · ${enabled} enabled · ${users.length - enabled} disabled`;
    $('user-rows').innerHTML = users.length
      ? users.map(userRow).join('')
      : '<tr><td colspan="5" class="empty">No users found.</td></tr>';
  }

  async function load() {
    const query = $('q').value.trim();
    if (view === 'users') return loadUsers(query);
    return loadInstitutes(query);
  }

  async function changeInstitute(id, action, row) {
    let body;
    if (action === 'allow') {
      const days = row.querySelector('[data-until]').value;
      body = days ? { action: 'allow', days: Number(days) } : { action: 'allow', accessUntil: null };
    } else if (action === 'block') {
      if (!confirm('Block this institution? Its owner and staff will lose access to the app.')) return;
      body = { action: 'block' };
    } else {
      body = { extendTrialDays: 7 };
    }
    await api(`/institutes/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
    toast(action === 'allow' ? 'Institution access updated' : action === 'block' ? 'Institution blocked' : 'Trial extended by 7 days');
    await load();
  }

  async function changeUser(userId, row) {
    const willEnable = row.dataset.active !== 'true';
    if (!willEnable && !confirm('Disable this login? Their current sessions will be signed out.')) return;
    await api(`/users/${userId}`, { method: 'PATCH', body: JSON.stringify({ active: willEnable }) });
    toast(willEnable ? 'Login enabled' : 'Login disabled and sessions signed out');
    await load();
  }

  $('rows').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-act]');
    if (!button) return;
    const row = button.closest('tr');
    button.disabled = true;
    changeInstitute(row.dataset.id, button.dataset.act, row)
      .catch((error) => toast(error.message))
      .finally(() => { if (button.isConnected) button.disabled = false; });
  });

  $('user-rows').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-user-toggle]');
    if (!button) return;
    const row = button.closest('tr');
    button.disabled = true;
    changeUser(row.dataset.id, row)
      .catch((error) => toast(error.message))
      .finally(() => { if (button.isConnected) button.disabled = false; });
  });

  $('signin').addEventListener('click', async () => {
    key = $('key').value.trim();
    if (!key) return;
    try {
      await load();
      sessionStorage.setItem(KEY, key);
      show(true);
    } catch (error) {
      toast(error.message);
    }
  });
  $('key').addEventListener('keydown', (event) => event.key === 'Enter' && $('signin').click());
  $('logout').addEventListener('click', signOut);
  $('refresh').addEventListener('click', () => load().catch((error) => toast(error.message)));
  $('q').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => load().catch((error) => toast(error.message)), 300);
  });
  document.querySelectorAll('[data-view]').forEach((button) => {
    button.addEventListener('click', () => {
      view = button.dataset.view;
      document.querySelectorAll('[data-view]').forEach((tab) => tab.setAttribute('aria-selected', String(tab === button)));
      $('institutes-table').classList.toggle('hidden', view !== 'institutes');
      $('users-table').classList.toggle('hidden', view !== 'users');
      $('q').placeholder = view === 'users'
        ? 'Search user, email, mobile or institution'
        : 'Search institution, owner, email or mobile';
      load().catch((error) => toast(error.message));
    });
  });

  if (key) load().then(() => show(true)).catch(() => show(false));
})();
