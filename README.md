# Khata Ledger

A standalone, mobile-friendly ledger app with its own API and MongoDB database. The agent creates subscriber accounts and records contributions. Subscribers can sign in to view only their own ledger; the app provides no subscriber editing endpoints or controls.

## Run locally

1. Install Node.js 20 or newer.
2. If you do not already have a `.env`, copy `.env.example` to `.env` (in PowerShell: `Copy-Item .env.example .env`). If `.env` already exists, preserve it and add only the settings you need.
3. Set `MONGODB_URI` in `.env` to your MongoDB Atlas connection string and change `ADMIN_PASSWORD` to a unique password with at least 12 characters.
4. In the project folder, run:

   ```powershell
   npm install
   npm start
   ```

5. Open `http://localhost:3000`. Sign in as the agent using the configured username and password.
6. Create subscriber accounts, then privately give each person their account code and PIN.

The app connects to the MongoDB database named in `MONGODB_URI`. Keep the connection string private and do not commit `.env`.

## Build the Android APK

The Android APK contains the app interface and is installed from an app icon; subscribers and the agent use the same APK and choose their own sign-in role. On first launch, each phone connects once to the HTTPS backend address.

1. Deploy the backend to a server with a public HTTPS address, and create a MongoDB Atlas database as described below.
2. Set `MOBILE_APP_ORIGINS=https://localhost` on the backend. Keep the server's `ADMIN_USERNAME` and strong `ADMIN_PASSWORD` configured.
3. Install JDK 21 and Android SDK Platform 35, then run:

   ```powershell
   npm install
   npm run android:sync
   Set-Location android
   .\gradlew.bat assembleDebug
   ```

4. The debug APK is written to `android\app\build\outputs\apk\debug\app-debug.apk`. Install that same file on the agent's and subscribers' Android phones.
5. On each phone, open the app, enter the backend's HTTPS address once, then sign in as either agent or subscriber.

This debug APK is for direct testing/installing. A Play Store release needs a separately signed release build.

## Deploy the backend to Render

The APK is installed on the phones, but its shared records live in MongoDB Atlas and are accessed through this backend. This avoids relying on Render's temporary local filesystem for ledger data.

### Create a MongoDB Atlas database

1. Create a MongoDB Atlas account and a free cluster (subject to Atlas's current availability and limits), then create a database user with a strong, unique password.
2. In **Network Access**, allow connections from your Render service. If Render's outbound IP ranges are impractical to maintain, Atlas's `0.0.0.0/0` option permits access from any IP; use it only with a strong unique database password and a database user restricted to this app's database.
3. In **Database → Connect → Drivers**, copy the Node.js connection string. Replace the password placeholder with the database user's password (URL-encode special characters), and set the database name to `khata_ledger`. Keep this URI secret.

### Create the Render service

1. Push the latest repository changes to GitHub. In the [Render Dashboard](https://dashboard.render.com), choose **New → Web Service**, connect the repo, and select the branch.
2. Leave **Root Directory** blank (this repo's root), set **Build Command** to `npm ci`, and **Start Command** to `npm start`. The app listens on Render's injected `PORT` and binds to `0.0.0.0`.
3. Choose the free web-service plan if its current availability and limits suit your needs. No persistent disk is required for ledger data.
4. Add these environment variables in Render's **Environment** page:

   | Key | Value |
   | --- | --- |
   | `NODE_ENV` | `production` |
   | `ADMIN_USERNAME` | `agent` (or your chosen agent username) |
   | `ADMIN_PASSWORD` | A new, unique, strong password. Do not reuse the sample or commit it. |
   | `MONGODB_URI` | The MongoDB Atlas connection string copied above. |
   | `MOBILE_APP_ORIGINS` | `https://localhost` |

   Leave `PORT` unset; Render provides it. `APP_ORIGIN` is only needed if you also serve a browser version from a separate origin. Never upload `.env` to Render or commit it; set secrets in Render's environment settings.
5. Click **Create Web Service** and wait for the deploy to finish. Render assigns an HTTPS address such as `https://your-service-name.onrender.com`. Verify it by opening `https://your-service-name.onrender.com/api/session`; an unauthenticated response should be `{"role":null}`.
6. On each phone, open the installed APK, enter the HTTPS address in **Server settings** (the base address only—no `/api` path), and connect. The address is saved on that phone. The agent signs in as Agent; subscribers use their own code and PIN in the same APK.

Render's free web services may spin down and have usage limits; the first request after a spin-down can take time. Ledger data is stored in Atlas, not on the Render service filesystem. See Render's [web-service deployment guide](https://render.com/docs/web-services) and [free-service limits](https://render.com/docs/free). The APK refreshes an open subscriber ledger every 30 seconds; opening it or using Refresh also fetches the latest saved records.

## Ledger rules

- Each entry has a date, amount, and **Collected**, **Submitted**, or **Voided** status. The agent can change status later; each change is kept in the database history.
- Only **Submitted** entries count toward the displayed balance. This total does not include interest or fees.
- “Submitted” is an agent-entered status, not confirmation from the Post Office. This is not an official account statement or financial institution service; verify deposits with receipts/passbooks.

## Access and data protection

- Agent credentials are configured by the server owner and never stored in the browser app.
- Subscriber PINs are salted and hashed before storage. Session cookies are HTTP-only and subscribers can read only their own ledger.
- Keep the server, its `.env` file, and the MongoDB connection string private. Use HTTPS, restrict database access, and configure backups appropriate to your data and Atlas plan.
- This is a lightweight recordkeeping tool, not a regulated banking system. Review local privacy, recordkeeping, and financial-service requirements before using it with real subscribers.
