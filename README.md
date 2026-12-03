# PO-Agent collection app

A mobile-friendly Android ledger app with an Express API and MongoDB. Customers see their own ledger, collectors record customer payments, and agents manage accounts and records.

## Run locally

1. Install Node.js 20 or newer.
2. If you do not already have a `.env`, copy `.env.example` to `.env` (PowerShell: `Copy-Item .env.example .env`). If `.env` already exists, preserve its settings and add only missing variables.
3. Configure `MONGODB_URI` with a MongoDB Atlas or replica set connection string. Daily posting uses MongoDB transactions. Set `ADMIN_PASSWORD` to a unique password of at least 12 characters and keep the connection string private.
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

- **Agent:** manages customer and collector accounts, records contributions, and corrects ledger entries. **Collector history** shows each collector’s posted total and individual customer payments for the selected collection day. Older collector records appear under their payment date. **History** can filter ledger entries by date, customer, and amount, including archived entries.
- **Collector:** finds active customers in the Daily or Monthly installments tab. The payment form shows the installment type and any reference amount. Enter the actual amount paid and the day or month it covers. A daily installment accepts one collector payment, and a monthly installment accepts multiple partial payments. **Post daily collection** sends both types of payment from the selected collection day to the agent and locks the list.
- **Customer:** signs in with the code and PIN created by the agent. They can view, filter, and sort their own lifetime ledger.
- Only **Submitted** entries count toward the customer's submitted balance. **Collected** entries await submission and **Payment reported** entries await agent verification.
- UPI uses one shared agent QR that customers can save to their Android gallery or download in a browser. After paying, customers report the amount, date, and transaction reference. New reports are recorded immediately as Submitted with the Online payment mode. The ledger records the details provided by the customer.

This is an agent-maintained record, not an official Post Office statement or a banking/payment verification service. Customers should check receipts or passbooks for official confirmation.

## Access and data protection

- Customer and collector APIs require sign-in and enforce role-based access on the server. Do not expose account PINs or agent credentials.
- Account phone numbers are only returned to the agent dashboard.
- Use HTTPS, restrict database access, keep the MongoDB URI private, and configure backups appropriate to your Atlas plan.
- Review local privacy, recordkeeping, and financial-service requirements before using this app with real customers.
