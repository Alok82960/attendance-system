# Office Attendance System

A self-hosted attendance, leave and payroll-prep tool for small and mid-sized offices. One Node.js server, one SQLite file, no build step.

![Dashboard](docs/home.png)

## Features

- **Attendance:** web check-in and check-out, live clock, month calendar, daily status (Present, Late, Half Day, Absent, Missed Punch, On Leave, Holiday, Weekly Off)
- **Shifts:** morning, general, night and custom shifts with grace period, half-day and full-day hours, weekly offs and alternate Saturdays
- **Leave:** balances per type, working-day counting, clash warnings, multi-level approval by managers or HR, cancellation
- **Regularization:** employees request missed-punch corrections, limited per month
- **Overtime and comp-off:** raised automatically after shift end or on holidays and weekly offs, with approval and expiry
- **Policies:** late-mark deduction (for example 3 late marks = half-day), auto check-out
- **Payroll export:** paid days, LOP days, leave, approved overtime and comp-off per employee as CSV
- **Month lock:** freeze a closed month so nothing can change it
- **Geo-fencing:** check in only within a set radius of the office
- **Face recognition:** on-device face matching with `@vladmandic/face-api` (models are bundled, no internet needed)
- **Alerts and audit log:** in-app notifications, and a record of who changed what

| Team view | Reports |
|---|---|
| ![Team](docs/team.png) | ![Reports](docs/reports.png) |

## Requirements

- Node.js **22.5 or newer** (uses the built-in `node:sqlite`)

## Run it

```bash
npm install
npm start
```

Open <http://localhost:3000> and sign in with `admin@office.com` / `admin123`. **Change this password straight away** (Account tab).

## Configuration

Set environment variables before `npm start`:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `TZ_NAME` | `Asia/Kolkata` | Office timezone (for example `Asia/Dubai`, `America/New_York`) |
| `DB_PATH` | `./attendance_v2.db` | SQLite file location |
| `JWT_SECRET` | generated | Required when `NODE_ENV=production` |
| `OFFICE_START`, `OFFICE_END`, `GRACE_MIN`, `WEEKLY_OFFS` | `09:30`, `18:30`, `15`, `0` | Used only to seed the first "General" shift |

Everything else (shifts, holidays, policies, geo-fence, face check) is configured in the app under **Shifts**, **Holidays** and **Settings**.

## Camera and location need https

Browsers allow the camera and location only on `https://` or `http://localhost`. To use face or geo checks on other computers, serve the app over https (for example on Render or Railway, or behind a reverse proxy). Keep the database on a persistent disk and set `JWT_SECRET`.

## Limits

- Face matching has no liveness detection, so a photo of a person may pass. Use it together with geo-fencing and manager review.
- Geo-fencing can be bypassed with location-spoofing apps.
- Not included: biometric device sync, a native mobile app, half-day or hourly leave, email or SMS alerts.

## Backup

All data lives in `attendance_v2.db`. Copy that file regularly.

## Project layout

```
server.js        API, rules engine, background jobs
public/index.html  the whole web interface
docs/            screenshots
```
