/**
 * cohort.js - module/cohort context shared by the admin and supervisor dashboards.
 *
 * Load it BEFORE admin.js / supervisor.js:   <script src="/js/cohort.js"></script>
 *
 *  - keeps the selected cohort (per user) and sends it as the X-Cohort-Id header on every /api call
 *    (jQuery ajax and fetch), so existing code in admin.js / supervisor.js needs no URL changes
 *  - renders the "Module / cohort" bar above the dashboard content
 *  - gives the system administrator the module & cohort management screen
 *
 * Students are never given a header: the server always uses their own cohort.
 */
(function () {
    const KEY = 'titleAlloc.cohortId';

    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));
    const authHeader = () => ({ Authorization: 'Bearer ' + localStorage.getItem('token') });
    const getUser = () => { try { return JSON.parse(localStorage.getItem('user') || 'null'); } catch (e) { return null; } };
    // These endpoints never need (and must not be confused by) a cohort header
    const EXCLUDED = /^\/api\/(auth|modules|cohorts)(\/|\?|$)/;

    const CohortContext = {
        cohorts: [],
        currentId: null,
        _listeners: [],
        _readyPromise: null,
        _observer: null,

        user: getUser,
        role() { const u = getUser(); return u ? u.role : null; },
        isSysAdmin() { return this.role() === 'admin'; },
        isStudent() { return this.role() === 'student'; },
        current() { return this.cohorts.find((c) => c._id === this.currentId) || null; },

        _storageKey() {
            const u = getUser();
            return KEY + ':' + (u ? (u._id || u.id || u.username) : 'anon');
        },

        /** Resolves once the cohort list is loaded and a cohort is selected (if one can be chosen). */
        ready() {
            this._sync();
            return this._readyPromise || Promise.resolve();
        },

        // The page loads BEFORE the user logs in (and the user can log out / in as someone else without a
        // reload), so the cohort list is re-read whenever the stored token changes.
        _sync() {
            const t = localStorage.getItem('token') || null;
            if (t === this._token) return;
            this._token = t;
            this._readyPromise = null;
            if (!t) {
                this.cohorts = [];
                this.currentId = null;
                $('#cohort-bar, #select-cohort-card, #cohort-management-card').remove();
                return;
            }
            this._readyPromise = this.load().then(() => this._notify());
        },

        /** Resolves when an element exists in the page (the dashboard is built a moment after login). */
        whenElement(selector, timeoutMs = 10000) {
            return new Promise((resolve) => {
                const start = Date.now();
                const tick = () => {
                    if ($(selector).length || Date.now() - start > timeoutMs) resolve($(selector));
                    else setTimeout(tick, 100);
                };
                tick();
            });
        },

        async load() {
            if (this.isStudent() || !localStorage.getItem('token')) { this.cohorts = []; this.currentId = null; return; }
            try {
                this.cohorts = await $.ajax({ url: '/api/cohorts', method: 'GET', headers: authHeader() });
            } catch (e) {
                console.error('Could not load cohorts', e);
                this.cohorts = [];
            }
            const stored = localStorage.getItem(this._storageKey());
            const usable = (id) => this.cohorts.some((c) => c._id === id);
            if (stored && usable(stored)) this.currentId = stored;
            else if (this.cohorts.length === 1) this.currentId = this.cohorts[0]._id;
            else {
                // one running cohort plus archived records: open the running one
                const running = this.cohorts.filter((c) => c.status !== 'archived');
                this.currentId = running.length === 1 ? running[0]._id : null;
            }
            if (this.currentId) localStorage.setItem(this._storageKey(), this.currentId);
            else localStorage.removeItem(this._storageKey());
            this._renderBar();
        },

        /** Re-read the list (after the sysadmin adds/changes cohorts) without losing the selection. */
        async refresh() {
            const before = this.currentId;
            await this.load();
            if (before !== this.currentId) this._notify();
        },

        select(id) {
            if (id === this.currentId) return;
            this.currentId = id || null;
            if (this.currentId) localStorage.setItem(this._storageKey(), this.currentId);
            else localStorage.removeItem(this._storageKey());
            // Anything cached for the previous cohort must not be shown for the new one
            try { if (window.cacheManager && window.cacheManager.clearAll) window.cacheManager.clearAll(); } catch (e) { /* ignore */ }
            try { if (window.apiCache && window.apiCache.clearAll) window.apiCache.clearAll(); } catch (e) { /* ignore */ }
            this._renderBar();
            this._notify();
        },

        // A key makes registration idempotent (dashboards are re-created on every login)
        onChange(fn, key) {
            if (key) this._listeners = this._listeners.filter((l) => l.key !== key);
            this._listeners.push({ key, fn });
        },
        _notify() { this._listeners.slice().forEach((l) => { try { l.fn(this.currentId); } catch (e) { console.error(e); } }); },

        label(c) { return (c.module ? c.module.code + ' · ' : '') + c.name + (c.academicYear ? ' (' + c.academicYear + ')' : '') + (c.status === 'archived' ? ' [archived]' : ''); },

        /** Fill any <select> with the cohorts the user can reach, grouped by module. */
        fillSelect(selector, selectedId) {
            const byModule = new Map();
            this.cohorts.forEach((c) => {
                const k = c.module ? c.module.code + ' - ' + c.module.name : 'Other';
                if (!byModule.has(k)) byModule.set(k, []);
                byModule.get(k).push(c);
            });
            let html = '<option value="">Select a cohort…</option>';
            byModule.forEach((list, k) => {
                html += `<optgroup label="${esc(k)}">` + list.map((c) =>
                    `<option value="${esc(c._id)}" ${c._id === selectedId ? 'selected' : ''}>${esc(c.name)}${c.academicYear ? ' (' + esc(c.academicYear) + ')' : ''}${c.status === 'archived' ? ' [archived]' : ''}</option>`
                ).join('') + '</optgroup>';
            });
            $(selector).html(html);
        },

        // ---------------------------------------------------------------- the bar
        mount() {
            if (this._observer) return;
            const ensure = () => { this._sync(); this._ensureBar(); };
            setInterval(ensure, 500);
            this._observer = new MutationObserver(() => requestAnimationFrame(ensure));
            this._observer.observe(document.body, { childList: true, subtree: true });
            ensure();
        },

        _anchor() {
            // Show the bar ABOVE the dashboard tiles so it is always visible
            const grid = $('#manage-titles-card, #view-titles-card').first().parent();
            if (grid.length) return { el: grid, how: 'before' };
            if ($('#admin-content').length) return { el: $('#admin-content'), how: 'before' };
            if ($('#content').length) return { el: $('#content'), how: 'prepend' };
            return null;
        },

        // Two tiles on the admin dashboard: the active cohort (switch) and, for the system admin, module/cohort management
        _ensureTiles() {
            // Normally auth.js draws these tiles itself; this only adds whichever is missing (older auth.js).
            const first = $('#manage-titles-card');
            if (!first.length) return;
            const cls = first.attr('class');
            const self = this;
            if (!$('#select-cohort-card').length) {
                const t = $(`<div class="${cls}" id="select-cohort-card"><h3 class="text-lg font-semibold mb-2">Module / Cohort</h3><p class="text-gray-600 text-sm cohort-tile-current"></p></div>`);
                t.on('click', () => self.openPicker());
                first.before(t);
            }
            if (this.isSysAdmin() && !$('#cohort-management-card').length) {
                const t = $(`<div class="${cls}" id="cohort-management-card"><h3 class="text-lg font-semibold mb-2">Modules &amp; Cohorts</h3><p class="text-gray-600 text-sm">Create modules and cohorts, give module admins access</p></div>`);
                t.on('click', () => {
                    if (window.adminDashboard && window.adminDashboard.loadModuleManagement) window.adminDashboard.loadModuleManagement();
                    else self.renderManagement('#admin-content');
                });
                first.before(t);
            }
            this._renderTile();
        },

        _renderTile() {
            const cur = this.current();
            const text = cur ? this.label(cur) + ' - click to switch' : (this.cohorts.length ? 'No cohort selected - click to choose' : 'No cohorts available yet');
            $('#select-cohort-card .cohort-tile-current').text(text);
        },

        async openPicker() {
            if (this.cohorts.length === 0) {
                await Swal.fire({ icon: 'info', title: 'No cohorts', text: this.isSysAdmin() ? 'Create a module and a cohort first (Modules & Cohorts tile).' : 'You have not been given access to a cohort yet.' });
                return;
            }
            const options = {};
            this.cohorts.forEach((c) => {
                const g = c.module ? c.module.code + ' - ' + c.module.name : 'Other';
                (options[g] = options[g] || {})[c._id] = c.name + (c.academicYear ? ' (' + c.academicYear + ')' : '') + (c.status === 'archived' ? ' [archived - view only]' : '');
            });
            const r = await Swal.fire({ title: 'Choose module / cohort', input: 'select', inputOptions: options, inputValue: this.currentId || undefined, inputPlaceholder: 'Select a cohort…', showCancelButton: true, confirmButtonText: 'Switch' });
            if (r.isConfirmed && r.value) this.select(r.value);
        },

        _ensureBar() {
            this._ensureTiles();
            this._renderTile();
            if (!localStorage.getItem('token') || this.isStudent() || $('#cohort-bar').length) return;
            const a = this._anchor();
            if (!a) return;
            const bar = $('<div id="cohort-bar" class="bg-white rounded-lg shadow px-4 py-3 mb-4 flex flex-wrap items-center gap-3"></div>');
            a.how === 'before' ? a.el.before(bar) : a.el.prepend(bar);
            this._renderBar();
        },

        _renderBar() {
            const bar = $('#cohort-bar');
            if (!bar.length) return;
            const cur = this.current();
            let html = '<span class="text-sm font-semibold text-gray-600">Module / cohort:</span>';
            if (this.cohorts.length === 0) {
                html += `<span class="text-sm text-gray-500">${this.isSysAdmin() ? 'No cohorts yet - create a module and a cohort.' : 'You have not been given access to any cohort yet. Please contact the system administrator.'}</span>`;
            } else if (this.cohorts.length === 1) {
                html += `<span class="px-3 py-1 rounded bg-blue-50 text-blue-800 text-sm font-medium">${esc(this.label(this.cohorts[0]))}</span>`;
            } else {
                html += '<select id="cohort-select" class="border rounded px-3 py-2 text-sm min-w-64"></select>';
            }
            if (cur && cur.status === 'archived') html += '<span class="text-xs px-2 py-1 rounded bg-gray-200 text-gray-700">Archived record - view and download reports only</span>';
            if (this.isSysAdmin()) html += '<button id="manage-modules-btn" class="ml-2 px-4 py-2 rounded text-sm" style="background:#9333ea;color:#fff;border:none;cursor:pointer;font-weight:600">Modules &amp; cohorts</button>';
            // Supervisors: title submission deadline of the selected cohort, red, at the far right
            if (this.role() === 'supervisor') html += '<span id="cohort-title-deadline" style="margin-left:auto;color:#dc2626;font-weight:600;font-size:14px"></span>';
            bar.html(html);
            if (this.cohorts.length > 1) this.fillSelect('#cohort-select', this.currentId);
            this._renderTile();
            this._renderTitleDeadline();
        },

        async _renderTitleDeadline() {
            const el = $('#cohort-title-deadline');
            if (!el.length) return;
            const cohortId = this.currentId;
            if (!cohortId) { el.text(''); return; }
            try {
                const s = await $.ajax({ url: '/api/system-settings', method: 'GET', headers: authHeader() });
                if (cohortId !== this.currentId) return; // cohort changed while loading
                const d = s && s.titleSubmissionDeadline ? new Date(s.titleSubmissionDeadline) : null;
                if (!d || isNaN(d)) { $('#cohort-title-deadline').text('Title submission deadline: not set'); return; }
                const when = d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
                $('#cohort-title-deadline').text(d < new Date() ? 'Title submission closed: ' + when : 'Title submission deadline: ' + when);
            } catch (e) {
                $('#cohort-title-deadline').text('');
            }
        },

        // ---------------------------------------------------------------- sysadmin management screen
        async renderManagement(selector) {
            const $c = $(selector || '#admin-content');
            $c.html('<div class="bg-white rounded-lg shadow p-6 text-center"><div class="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-500 mx-auto"></div><p class="mt-3 text-gray-600">Loading modules and cohorts…</p></div>');
            try {
                const [modules, cohorts, users] = await Promise.all([
                    $.ajax({ url: '/api/modules', headers: authHeader() }),
                    $.ajax({ url: '/api/cohorts', headers: authHeader() }),
                    $.ajax({ url: '/api/users', headers: authHeader(), noCohort: true })
                ]);
                const summaries = {};
                await Promise.all(cohorts.map((c) => $.ajax({ url: `/api/cohorts/${c._id}/summary`, headers: authHeader() })
                    .then((s) => { summaries[c._id] = s; }).catch(() => { summaries[c._id] = null; })));
                this._mgmt = { modules, cohorts, moduleAdmins: users.filter((u) => u.role === 'moduleAdmin'), selector: selector || '#admin-content' };

                const isAdminOf = (u, mid) => (u.moduleIds || []).map(String).includes(String(mid));
                let html = `
<div class="bg-white rounded-lg shadow p-6">
  <h2 class="text-2xl font-bold mb-2">Modules &amp; Cohorts</h2>
  <p class="text-sm text-gray-600 mb-6">Create a module, add cohorts to it, then give module administrators access to that module only. Each cohort has its own students, supervisors, titles, allocation and second markers.</p>
  <form id="cm-add-module" class="grid grid-cols-1 md:grid-cols-4 gap-3 bg-blue-50 border border-blue-200 rounded-lg p-4 mb-6">
    <div><label class="block text-sm font-medium mb-1">Module code *</label><input id="cm-module-code" required class="w-full border rounded px-3 py-2" placeholder="e.g. CST4090"></div>
    <div class="md:col-span-2"><label class="block text-sm font-medium mb-1">Module name *</label><input id="cm-module-name" required class="w-full border rounded px-3 py-2" placeholder="e.g. Final Year Project"></div>
    <div class="flex items-end"><button class="w-full px-4 py-2 rounded" style="background:#2563eb;color:#fff;border:none;cursor:pointer;font-weight:600">Add module</button></div>
  </form>`;
                if (modules.length === 0) html += '<p class="text-gray-500 text-center py-6">No modules yet.</p>';

                modules.forEach((m) => {
                    const admins = this._mgmt.moduleAdmins.filter((u) => isAdminOf(u, m._id));
                    const mc = cohorts.filter((c) => c.moduleId === m._id || (c.module && c.module._id === m._id));
                    html += `
  <div class="border rounded-lg mb-6">
    <div class="flex flex-wrap items-center justify-between gap-2 bg-gray-50 px-4 py-3 rounded-t-lg">
      <div><span class="text-lg font-semibold">${esc(m.code)}</span> <span class="text-gray-600">${esc(m.name)}</span></div>
      <div class="space-x-2">
        <button class="cm-edit-module bg-gray-200 px-3 py-1 rounded text-sm" data-id="${esc(m._id)}" data-code="${esc(m.code)}" data-name="${esc(m.name)}">Edit</button>
        <button class="cm-delete-module bg-red-500 text-white px-3 py-1 rounded text-sm" data-id="${esc(m._id)}" data-code="${esc(m.code)}">Delete</button>
      </div>
    </div>
    <div class="p-4">
      <div class="flex flex-wrap items-center gap-2 mb-4">
        <span class="text-sm font-medium">Module administrators:</span>
        ${admins.length ? admins.map((a) => `<span class="px-2 py-1 rounded bg-purple-100 text-purple-800 text-xs">${esc(a.name)} (${esc(a.username)})</span>`).join('') : '<span class="text-sm text-gray-500">none</span>'}
        <button class="cm-assign-admins px-3 py-1 rounded text-sm" style="background:#9333ea;color:#fff;border:none;cursor:pointer;font-weight:600" data-id="${esc(m._id)}" data-code="${esc(m.code)}">Assign access</button>
      </div>
      <div class="overflow-x-auto"><table class="min-w-full table-auto text-sm">
        <thead><tr class="bg-gray-50"><th class="px-3 py-2 text-left">Cohort</th><th class="px-3 py-2 text-left">Year</th><th class="px-3 py-2 text-left">Status</th><th class="px-3 py-2 text-left">Students</th><th class="px-3 py-2 text-left">Supervisors</th><th class="px-3 py-2 text-left">Allocated</th><th class="px-3 py-2 text-left">2nd markers</th><th class="px-3 py-2 text-left">Actions</th></tr></thead><tbody>`;
                    if (mc.length === 0) html += '<tr><td colspan="8" class="px-3 py-4 text-center text-gray-500">No cohorts yet.</td></tr>';
                    mc.forEach((c) => {
                        const s = summaries[c._id];
                        html += `<tr class="border-t">
          <td class="px-3 py-2 font-medium">${esc(c.name)}</td><td class="px-3 py-2">${esc(c.academicYear || '')}</td>
          <td class="px-3 py-2"><span class="px-2 py-1 rounded text-xs ${c.status === 'archived' ? 'bg-gray-200 text-gray-700' : 'bg-green-100 text-green-800'}">${esc(c.status || 'active')}</span></td>
          <td class="px-3 py-2">${s ? s.students : '-'}</td><td class="px-3 py-2">${s ? s.supervisors + ' (cap. ' + s.totalCapacity + ')' : '-'}</td>
          <td class="px-3 py-2">${s ? s.allocations : '-'}</td><td class="px-3 py-2">${s ? s.secondMarkers : '-'}</td>
          <td class="px-3 py-2 space-x-1">
            <button class="cm-open-cohort bg-blue-500 text-white px-2 py-1 rounded" data-id="${esc(c._id)}">Open</button>
            <button class="cm-rename-cohort bg-gray-200 px-2 py-1 rounded" data-id="${esc(c._id)}" data-name="${esc(c.name)}" data-year="${esc(c.academicYear || '')}">Edit</button>
            <button class="cm-toggle-cohort bg-yellow-500 text-white px-2 py-1 rounded" data-id="${esc(c._id)}" data-status="${esc(c.status || 'active')}">${c.status === 'archived' ? 'Reopen' : 'Archive'}</button>
            <button class="cm-delete-cohort bg-red-500 text-white px-2 py-1 rounded" data-id="${esc(c._id)}" data-name="${esc(c.name)}">Delete</button>
          </td></tr>`;
                    });
                    html += `</tbody></table></div>
      <form class="cm-add-cohort grid grid-cols-1 md:grid-cols-4 gap-3 mt-4" data-module="${esc(m._id)}">
        <input class="cm-cohort-name border rounded px-3 py-2" required placeholder="Cohort name, e.g. 2026/27 September">
        <input class="cm-cohort-year border rounded px-3 py-2" placeholder="Academic year (optional)">
        <div></div><button class="px-4 py-2 rounded" style="background:#16a34a;color:#fff;border:none;cursor:pointer;font-weight:600">Add cohort</button>
      </form>
    </div>
  </div>`;
                });
                html += '</div>';
                $c.html(html);
                this._bindManagement();
            } catch (error) {
                console.error(error);
                $c.html(`<div class="bg-white rounded-lg shadow p-6 text-red-600">Error loading modules and cohorts: ${esc(error.responseJSON?.message || error.statusText)}</div>`);
            }
        },

        async _mutate(request, okMessage) {
            try {
                const res = await request();
                await this.refresh();
                await this.renderManagement(this._mgmt.selector);
                if (okMessage) await SweetAlert.success(okMessage);
                return res;
            } catch (error) {
                await SweetAlert.error(error.responseJSON?.message || error.statusText || 'Something went wrong');
            }
        },

        _bindManagement() {
            const self = this;
            const json = (method, url, data) => () => $.ajax({ url, method, headers: authHeader(), contentType: 'application/json', data: data ? JSON.stringify(data) : undefined });
            const $d = $(document);
            $d.off('.cm');

            $d.on('submit.cm', '#cm-add-module', (e) => {
                e.preventDefault();
                self._mutate(json('POST', '/api/modules', { code: $('#cm-module-code').val().trim(), name: $('#cm-module-name').val().trim() }), 'Module created');
            });
            $d.on('submit.cm', '.cm-add-cohort', (e) => {
                e.preventDefault();
                const f = $(e.currentTarget);
                self._mutate(json('POST', '/api/cohorts', { moduleId: f.data('module'), name: f.find('.cm-cohort-name').val().trim(), academicYear: f.find('.cm-cohort-year').val().trim() }), 'Cohort created');
            });

            $d.on('click.cm', '.cm-edit-module', async (e) => {
                const b = $(e.currentTarget);
                const r = await Swal.fire({
                    title: 'Edit module', showCancelButton: true, confirmButtonText: 'Save',
                    html: `<input id="swal-code" class="swal2-input" value="${esc(b.data('code'))}" placeholder="Code"><input id="swal-name" class="swal2-input" value="${esc(b.data('name'))}" placeholder="Name">`,
                    preConfirm: () => ({ code: $('#swal-code').val().trim(), name: $('#swal-name').val().trim() })
                });
                if (r.isConfirmed) self._mutate(json('PUT', `/api/modules/${b.data('id')}`, r.value), 'Module updated');
            });
            $d.on('click.cm', '.cm-delete-module', async (e) => {
                const b = $(e.currentTarget);
                const r = await SweetAlert.confirm('Delete module?', `Delete ${b.data('code')}? This only works once all its cohorts are removed.`);
                if (r.isConfirmed) self._mutate(json('DELETE', `/api/modules/${b.data('id')}`), 'Module deleted');
            });

            $d.on('click.cm', '.cm-assign-admins', async (e) => {
                const b = $(e.currentTarget);
                const mid = String(b.data('id'));
                const list = self._mgmt.moduleAdmins;
                if (list.length === 0) {
                    await SweetAlert.error('There are no module administrators yet. Create a user with the role "Module Admin" in User Management first.');
                    return;
                }
                const rows = list.map((u) => `<label class="flex items-center gap-2 py-1 text-left"><input type="checkbox" class="swal-admin" value="${esc(u._id)}" ${(u.moduleIds || []).map(String).includes(mid) ? 'checked' : ''}> ${esc(u.name)} <span class="text-gray-500 text-xs">(${esc(u.username)})</span></label>`).join('');
                const r = await Swal.fire({
                    title: `Who can administer ${b.data('code')}?`, showCancelButton: true, confirmButtonText: 'Save',
                    html: `<div style="max-height:260px;overflow:auto">${rows}</div><p class="text-xs text-gray-500 mt-2">They will see and manage this module's cohorts only.</p>`,
                    preConfirm: () => $('.swal-admin:checked').map((i, el) => el.value).get()
                });
                if (r.isConfirmed) self._mutate(json('PUT', `/api/modules/${mid}/admins`, { userIds: r.value }), 'Access updated');
            });

            $d.on('click.cm', '.cm-open-cohort', (e) => {
                self.select(String($(e.currentTarget).data('id')));
            });
            $d.on('click.cm', '.cm-rename-cohort', async (e) => {
                const b = $(e.currentTarget);
                const r = await Swal.fire({
                    title: 'Edit cohort', showCancelButton: true, confirmButtonText: 'Save',
                    html: `<input id="swal-cname" class="swal2-input" value="${esc(b.data('name'))}" placeholder="Name"><input id="swal-cyear" class="swal2-input" value="${esc(b.data('year'))}" placeholder="Academic year">`,
                    preConfirm: () => ({ name: $('#swal-cname').val().trim(), academicYear: $('#swal-cyear').val().trim() })
                });
                if (r.isConfirmed) self._mutate(json('PUT', `/api/cohorts/${b.data('id')}`, r.value), 'Cohort updated');
            });
            $d.on('click.cm', '.cm-toggle-cohort', async (e) => {
                const b = $(e.currentTarget);
                const archive = b.data('status') !== 'archived';
                const r = await SweetAlert.confirm(archive ? 'Archive cohort?' : 'Reopen cohort?', archive ? 'An archived cohort becomes read-only.' : 'The cohort can be changed again.');
                if (r.isConfirmed) self._mutate(json('PUT', `/api/cohorts/${b.data('id')}`, { status: archive ? 'archived' : 'active' }));
            });
            $d.on('click.cm', '.cm-delete-cohort', async (e) => {
                const b = $(e.currentTarget);
                const r = await SweetAlert.confirm('Delete cohort?', `Delete "${b.data('name')}"? Only empty cohorts can be deleted - otherwise archive it.`);
                if (r.isConfirmed) self._mutate(json('DELETE', `/api/cohorts/${b.data('id')}`), 'Cohort deleted');
            });
        }
    };

    // ------------------------------------------------------------------ attach the header everywhere
    const wantsHeader = (url) => typeof url === 'string' && url.indexOf('/api/') === 0 && !EXCLUDED.test(url);

    $.ajaxPrefilter(function (options, original, jqXHR) {
        if (!CohortContext.currentId || original.noCohort || !wantsHeader(options.url)) return;
        const explicit = original.headers && original.headers['X-Cohort-Id'] !== undefined;
        if (!explicit) jqXHR.setRequestHeader('X-Cohort-Id', CohortContext.currentId);
    });

    const nativeFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        init = init || {};
        if (CohortContext.currentId && wantsHeader(input)) {
            const h = new Headers(init.headers || {});
            if (!h.has('X-Cohort-Id')) h.set('X-Cohort-Id', CohortContext.currentId);
            init = Object.assign({}, init, { headers: h });
        }
        return nativeFetch(input, init);
    };

    $(document).on('change', '#cohort-select', (e) => CohortContext.select($(e.target).val()));
    $(document).on('click', '#manage-modules-btn', () => {
        if (window.adminDashboard && window.adminDashboard.loadModuleManagement) window.adminDashboard.loadModuleManagement();
        else CohortContext.renderManagement('#admin-content');
    });

    window.CohortContext = CohortContext;
    // console.log('cohort.js v4 loaded');
    CohortContext.mount();   // starts on its own: tiles/bar appear as soon as the dashboard is drawn
    CohortContext.ready();
})();