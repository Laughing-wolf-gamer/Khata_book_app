const { readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');

if (process.env.CAPACITOR_PLATFORM_NAME !== 'android') process.exit(0);

require('dotenv').config({ path: resolve(__dirname, '../.env') });
const serverUrl = process.env.SERVER_URL?.trim();
if (!serverUrl) process.exit(0);

const parsed = URL.canParse(serverUrl) ? new URL(serverUrl) : null;
if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password ||
    parsed.pathname !== '/' || parsed.search || parsed.hash) {
  throw new Error('SERVER_URL must be an HTTPS origin, such as https://your-service.onrender.com');
}

const indexPath = resolve(__dirname, '../android/app/src/main/assets/public/index.html');
const html = readFileSync(indexPath, 'utf8');
const origin = parsed.origin.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
writeFileSync(indexPath, html.replace(
  '<meta name="khata-server-url" content="">',
  () => `<meta name="khata-server-url" content="${origin}">`
));
