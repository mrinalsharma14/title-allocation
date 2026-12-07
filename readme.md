[![Architecture diagram](https://gitdiagram.com/diagram-badge.svg)](https://gitdiagram.com/mrinalsharma14/title-allocation?utm_source=readme&utm_medium=badge)
# 🎓 Title Allocation System

A comprehensive **web-based system** designed to manage student project title allocations, supervisor assignments, custom/proposed title proposals, and second marker assignments. The system supports role-based access (Admin, Module Admin, Supervisor, Student), enforces deadlines, and uses a custom algorithm inspired from Gale–Shapley algorithm for stable matching with supervisor capacity constraints. Everything is organised by **module and cohort**, and finished cohorts are kept as read-only archives.

---

## 🚀 Features

### 🧠 Core Allocation Logic
- **Comprehensive Allocation Algorithm**:
  - Handles regular preferences using an enhanced Gale-Shapley algorithm.
  - Supports custom titles with supervisor approval and capacity checks.
  - Automatically allocates students without preferences.
  - Ensures no supervisor is over capacity.
  - Generates detailed allocation statistics.
  - A title is never given to more than one student. Higher-ranked preferences are tried first; when two students want the same title, the one who submitted first wins.
  - The result is validated before it is saved, and the database also refuses a second live allocation of the same title in a cohort.

### 🧑‍🏫 Supervisor & Title Management
- Supervisors can:
  - Submit, edit, and delete titles.
  - View allocation results.
  - Manage capacity constraints.
  - See the title submission deadline of the selected cohort (shown in red).
  - Belong to several cohorts, with a capacity per cohort.

### 🎓 Student Preferences
- Students can:
  - Submit exactly 5 ranked preferences.
  - Propose custom titles with supervisor details.
  - View allocation results once published.
  - View and search the titles before preferences open (they cannot choose until the open date).

### 🛡️ Admin Controls
- Run allocation process with validation.
- Approve/reject custom titles.
- Resolve capacity conflicts.
- Publish/unpublish allocations.
- Assign supervisors manually or auto-assign.
- Generate Excel reports with VIVA plans and statistics.
- System admin: create modules and cohorts, assign module admins, archive or reopen cohorts.
- Module admin: the same day-to-day admin work, limited to the modules assigned to them.
- Add existing supervisors to a cohort instead of creating them again.

### 🗂️ Modules, Cohorts & Archive
- Everything is scoped **Module → Cohort** (for example module `CST3590`, cohort `2026/27 September`): students, titles, preferences, allocations, second markers and settings all belong to a cohort.
- The "Module / cohort" bar selects the cohort; the browser sends it with every request in the `X-Cohort-Id` header. Students always use their own cohort.
- An archived cohort is read-only and can still be viewed and downloaded as a report, by the system admin and the module admin of that module. Student logins of an archived cohort are switched off; supervisors stay active.
- Last year's data can be turned into an archive with the scripts described below. Records are kept exactly as they were, including duplicate titles from the old allocation algorithm.
- A student who re-sits the module can be enrolled in a later cohort; the old record stays in the archive.

### ⏱️ Deadlines (per cohort)
- **Title Submission Deadline**: supervisors cannot add or edit titles after it.
- **Preferences Open From**: before it students can only view and search titles; with no date set, preferences stay closed.
- **Preference Deadline**: students cannot edit preferences after it.
- Dates are entered in the admin's local time and enforced by the server.

### 📊 Reporting
- Excel export includes:
  - Allocation summary.
  - Supervisor capacity utilization.
  - Second marker assignments.
- Reports of archived cohorts can still be downloaded.

### 🔐 Authentication & Roles
- JWT-based login system.
- Role-based access control for students, supervisors, module admins and admins.

### 🔔 Notifications
- Students receive allocation notifications.
- Mark notifications as read individually or in bulk.

---

## 🧱 Tech Stack

| Layer | Technologies |
|--------|----------------|
|**Backend** | Node.js, Express, MongoDB|
|**Frontend** | HTML, TailwindCSS, jQuery, SweetAlert2|
|**Authentication** | JWT|
|**Reporting** | XLSX (Excel export)|
|**Testing** | node:test, supertest|

---

## 📂 Folder Structure

```
backend/
  ├── controllers/
  ├── models/
  ├── routes/
  ├── middleware/      (auth, cohort scope and read-only archive checks)
  ├── config/
  ├── services/        (titleAllocator.js, secondMarkerAllocator.js)
  ├── scripts/         (migrateToCohorts.js, archiveLastYear.js, importSecondMarkers.js)
  └── tests/
frontend/
  ├── css/
  ├── js/              (includes cohort.js: module/cohort bar and management screen)
  └── index.html
```

[![Architecture diagram of mrinalsharma14/title-allocation](https://gitdiagram.com/mrinalsharma14/title-allocation/diagram.png)](https://gitdiagram.com/mrinalsharma14/title-allocation?utm_source=readme&utm_medium=picture)

---

## 🛠️ Setup Instructions

1. Clone the repo:
   ```bash
   git clone https://github.com/mrinalsharma14/title-allocation.git
   cd title-allocation
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Set up environment variables in `.env`:
   ```
   PORT=5000
   MONGODB_URI=your_mongo_uri
   JWT_SECRET=your_jwt_secret
   DB_NAME=title_allocation
   JWT_EXPIRES_IN=24h
   CLIENT_URL=http://localhost:5000
   ```
   `MONGODB_URI` and `JWT_SECRET` are required; the others have defaults (`DB_NAME` defaults to `title_allocation`, `JWT_EXPIRES_IN` to `24h`).

4. Start the server:
   ```bash
   nodemon
   ```

Indexes are created at start-up. The server starts unless `NODE_ENV=test`, so it also starts under process managers such as PM2.

---

## 📦 Bulk User Upload

Use `users_template.csv` to bulk upload students and supervisors. Ensure:
- Supervisor capacity matches total student count.
- Roles: `student`, `supervisor`. System admins and module admins are created from User Management by the system admin, not by CSV.

The upload goes into the selected cohort:
- A supervisor who already has an account is added to the cohort, not duplicated.
- A student from an archived cohort (a re-sit) is moved into the new cohort with the new password; a student who is in a running cohort is refused.
- Existing supervisors can also be added from User Management with **Add existing supervisors** (capacity starts at 0).

---

## ⚙️ Allocation Workflow

1. Students submit preferences and custom titles (once the preferences open, before the deadline).
2. Admin reviews and approves custom titles.
3. Admin runs allocation algorithm.
4. System assigns titles using Gale–Shapley.
5. Supervisor and second marker assignments are made.
6. Reports are generated and notifications sent.

---

## 🧪 Tests

```bash
node --test backend/tests/*.test.js
```

Covers the title allocator, the second-marker allocator, and end-to-end API tests for cohort scoping, the archive, re-sits, adding existing supervisors and the preference window. They run against an in-memory MongoDB stand-in, so no database is needed.

---

## 🌐 Deployment Notes

- Behind a reverse proxy the app uses `trust proxy`, so rate limits apply per client IP (per logged-in user for the API when a token is sent).
- Some Tailwind classes may be missing from the built stylesheet; newer buttons use inline styles so they stay visible.

---

## 📌 Notes

- Allocation only runs if total supervisor capacity (in the selected cohort) matches student count.  
- Custom titles require admin approval and supervisor capacity validation.  
- Second markers are assigned to balance workload and minimize new pairings.
