# Khata Ledger

A mobile-friendly Android ledger app with an Express API and MongoDB. It has three private roles: agent, collector, and subscriber. Subscribers can see only their own ledger; collectors can record collections only for subscribers assigned to them; the agent manages accounts and records.

## Run locally

1. Install Node.js 20 or newer.
2. If you do not already have a `.env`, copy `.env.example` to `.env` (PowerShell: `Copy-Item .env.example .env`). If `.env` already exists, preserve its settings and add only missing variables.
3. Configure `MONGODB_URI` with a MongoDB connection string and set `ADMIN_PASSWORD` to a unique password of at least 12 characters. For a cloud database, use MongoDB Atlas and keep the URI private.
4. Install dependencies and start the backend:

   ```powershell
   npm ci
   npm start
   ```

5. Open `http://localhost:3000`. Sign in as Agent using `ADMIN_USERNAME` and `ADMIN_PASSWORD`.

The database name is part of `MONGODB_URI`. Do not commit `.env` or share its secrets.

## Build and connect the Android APK

The APK contains the app interface. The hosted backend and MongoDB database store the shared ledger. Set `SERVER_URL=https://your-service.onrender.com` in the project’s local `.env` using your backend’s HTTPS origin, without `/api`. Install JDK 21 and Android SDK Platform 35, then run:

```powershell
npm ci
npm run android:sync
Set-Location android
.\gradlew.bat assembleDebug
```

The debug APK is written to `android\app\build\outputs\apk\debug\app-debug.apk`. On a fresh install, it opens directly to sign-in using the bundled server URL. Existing installations keep their saved server address. If `SERVER_URL` is blank, fresh installs prompt for a server address. After changing `SERVER_URL`, sync and rebuild the APK to bundle the new default.

A debug APK is for direct testing/installing. A Play Store release needs a separately signed release build.

## Deploy on Render with MongoDB Atlas

Render's free web-service filesystem is temporary, so the app stores ledger data in MongoDB Atlas rather than a local file.

### Set up MongoDB Atlas

1. Create an Atlas cluster and database user with a strong, unique password.
2. In Network Access, allow connections from Render. If you use `0.0.0.0/0`, restrict the database user to this app's database and use a strong password.
3. In Database → Connect → Drivers, copy the Node.js connection string. Replace its password placeholder (URL-encode special characters) and choose a database name such as `khata_ledger`. Keep the URI secret.

### Create the Render web service

1. Push the repository to GitHub. In the [Render Dashboard](https://dashboard.render.com), choose **New → Web Service**, connect the repo, and select the branch.
2. Set **Build Command** to `npm ci` and **Start Command** to `npm start`. Leave **Root Directory** blank. The app binds to `0.0.0.0` and uses Render's `PORT`.
3. Choose an available plan. No persistent disk is needed because MongoDB Atlas stores the records.
4. Add these environment variables in Render's **Environment** settings:

   | Key | Value |
   | --- | --- |
   | `NODE_ENV` | `production` |
   | `ADMIN_USERNAME` | `agent` or your chosen agent username |
   | `ADMIN_PASSWORD` | A new, unique, strong password (at least 12 characters) |
   | `MONGODB_URI` | The MongoDB Atlas connection string |
   | `MOBILE_APP_ORIGINS` | `https://localhost` |
   | `UPI_ID` | Agent's UPI ID, if enabling UPI reports |
   | `UPI_PAYEE_NAME` | Payee name shown with the QR, if enabling UPI reports |

   Leave `PORT` unset; Render provides it. `APP_ORIGIN` is needed only if serving the browser app from a separate origin. Never commit `.env` or enter secrets in source code.
5. Deploy and wait for the service to become live. Verify the API at `https://your-service-name.onrender.com/api/session`; without a session it should respond with `{"role":null}`.
6. Set `SERVER_URL` to the Render HTTPS base address in the local `.env`, then sync and build the APK as described above.

Free-service availability and limits can change. Render free services may spin down, so the first request after inactivity can take longer. See Render's [web-service deployment guide](https://render.com/docs/web-services) and [free-service limits](https://render.com/docs/free).

## Roles and ledger rules

- **Agent:** signs in with server-configured credentials; creates and manages subscriber and collector accounts (including their optional phone numbers), assigns multiple existing subscribers to a collector in one action, records contributions, and edits statuses or other entry details. The Agent History tab filters by period or custom dates and supports subscriber name/code and minimum/maximum amount searches; archived entries remain visible there for audit. The Collector lists tab filters by payment date and list status: **Active** means every currently assigned active subscriber has a non-archived collector entry for that date, while **Inactive** means at least one subscriber is still pending. Bulk assignment can reassign subscribers from another collector. Deactivation hides an account from active use but preserves its ledger history. Only one collector can be assigned to a subscriber at a time.
- **Collector:** signs in with the code and PIN created by the agent. The collection list contains only active subscribers assigned to that collector who do not yet have a collection recorded for the selected date. After a successful collection, that subscriber is removed from that day's list and reappears on later days. The server prevents a second collection for the same subscriber and date. Saved records are read-only to collectors and can be corrected only by the agent. The collector-only History tab shows that collector's records with period and custom date filters.
- **Subscriber:** signs in with the code and PIN created by the agent. They can view, filter, and sort only their own lifetime ledger. They cannot change or remove records.
- Only **Submitted** entries count toward the subscriber's submitted balance. **Collected** entries are awaiting submission; **Payment reported** entries await agent verification; **Voided** entries do not count.
- UPI uses one shared agent QR. A subscriber must report the amount, date, and transaction reference after paying. This creates a pending report; a static QR does not confirm bank transfers. The agent must verify the payment and mark it Submitted.

This is an agent-maintained record, not an official Post Office statement or a banking/payment verification service. Subscribers should check receipts or passbooks for official confirmation.

## Access and data protection

- Subscriber and collector APIs require sign-in and enforce role-based access on the server. Do not expose account PINs or agent credentials.
- Account phone numbers are only returned to the agent dashboard; subscriber and collector responses do not include them.
- Use HTTPS, restrict database access, keep the MongoDB URI private, and configure backups appropriate to your Atlas plan.
- Review local privacy, recordkeeping, and financial-service requirements before using this app with real subscribers.
