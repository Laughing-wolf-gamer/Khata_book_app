# Khata Ledger

A standalone, mobile-friendly ledger app with its own API and SQLite database. The agent creates subscriber accounts and records contributions. Subscribers can sign in to view only their own ledger; the app provides no subscriber editing endpoints or controls.

## Run locally

1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env` (in PowerShell: `Copy-Item .env.example .env`).
3. Change `ADMIN_PASSWORD` in `.env` to a unique password with at least 12 characters.
4. In the project folder, run:

   ```powershell
   npm install
   npm start
   ```

5. Open `http://localhost:3000`. Sign in as the agent using the configured username and password.
6. Create subscriber accounts, then privately give each person their account code and PIN.

The app creates its SQLite database at `data/khata.sqlite` the first time it starts.

## Build the Android APK

The Android APK contains the app interface and is installed from an app icon; subscribers and the agent use the same APK and choose their own sign-in role. On first launch, each phone connects once to the HTTPS backend address.

1. Deploy the backend to a server with a public HTTPS address and persistent storage, as described below.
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

## Host the backend

For subscribers to see the same ledger on different phones, the backend must be reachable over the internet. Deploy the Node app to a server with:

- A public HTTPS address and a persistent disk for the SQLite database.
- `NODE_ENV=production`, `ADMIN_USERNAME`, a strong `ADMIN_PASSWORD`, and `MOBILE_APP_ORIGINS=https://localhost`.
- If also serving the web version, set `APP_ORIGIN` to its exact public origin (for example `https://ledger.example.com`, without a trailing slash).
- A firewall or reverse proxy that exposes only the HTTPS web app.

Do not use temporary/ephemeral server storage for `data/khata.sqlite`: removing that disk would erase the ledger. The APK refreshes an open subscriber ledger every 30 seconds; opening it or using Refresh also fetches the latest saved records.

## Ledger rules

- Each entry has a date, amount, and **Collected**, **Submitted**, or **Voided** status. The agent can change status later; each change is kept in the database history.
- Only **Submitted** entries count toward the displayed balance. This total does not include interest or fees.
- “Submitted” is an agent-entered status, not confirmation from the Post Office. This is not an official account statement or financial institution service; verify deposits with receipts/passbooks.

## Access and data protection

- Agent credentials are configured by the server owner and never stored in the browser app.
- Subscriber PINs are salted and hashed before storage. Session cookies are HTTP-only and subscribers can read only their own ledger.
- Keep the server, its `.env` file, and the database disk private. Use HTTPS, restrict server access to trusted administrators, and back up the database securely.
- This is a lightweight recordkeeping tool, not a regulated banking system. Review local privacy, recordkeeping, and financial-service requirements before using it with real subscribers.
