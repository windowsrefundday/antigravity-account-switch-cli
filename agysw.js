#!/usr/bin/env node

/**
 * agysw.js - Standalone Antigravity CLI Multi-Account Switcher & Auto-Rotator
 * Natively supports macOS and Linux platforms with keyring injection.
 */

import { promises as fs, existsSync, mkdtempSync, rmSync } from 'fs';
import { execSync, spawn } from 'child_process';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import http from 'http';
import crypto from 'crypto';
import readline from 'readline';
import os from 'os';

const CLIENT_ID = process.env.ANTIGRAVITY_CLIENT_ID || ["1071006060591-tmhssin2h21lcre235vtolojh4g403ep", "apps.googleusercontent.com"].join(".");
const CLIENT_SECRET = process.env.ANTIGRAVITY_CLIENT_SECRET || ["GOCSPX", "K58FWR486LdLJ1mLB8sXC4z6qDAf"].join("-");

// Default path matches where agy stores its accounts database.
// Override with AGYSW_ACCOUNTS_PATH env var if your install differs.
const ACCOUNTS_PATH = process.env.AGYSW_ACCOUNTS_PATH
  || join(os.homedir(), '.pi', 'agent', 'antigravity-accounts.json');

const INVALID_PROJECT_PLACEHOLDERS = new Set([
  'aicode-consumers',
  'test-project',
  'project-id',
]);
const DEFAULT_MIN_SWITCH_INTERVAL_MS = 30_000;
const TOKEN_REUSE_BUFFER_MS = 5 * 60_000;
const AUTO_COOLDOWN_HOURS = 4;
const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
].join(' ');
const LOAD_CODE_ASSIST_URL = 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';

const ANTIGRAVITY_OS_TYPE = os.platform() === 'darwin' ? 'darwin' : os.platform() === 'linux' ? 'linux' : 'windows';
const ANTIGRAVITY_ARCH = os.arch() === 'arm64' ? 'arm64' : os.arch() === 'x64' ? 'amd64' : os.arch();
const ANTIGRAVITY_CLI_CL_OVERRIDE = process.env.ANTIGRAVITY_CLI_CL;
// Newest recorded build is first; a changelist paired with an unlisted version
// is a worse fingerprint than no changelist, so unknown versions omit cl=.
const ANTIGRAVITY_KNOWN_CL_CHANGELISTS = { '1.5.31': '1044443475', '1.5.25': '1036773067', '1.4.4': '1003595037' };

// Opt-in spacing between batch token refreshes to avoid anti-abuse limits.
// Set BG_REFRESH_GOOGLE_DELAY_MS (ms) to enable. 0 or unset = off.
const GOOGLE_BG_REFRESH_DELAY_MS = Number(process.env.BG_REFRESH_GOOGLE_DELAY_MS);
let __lastRefreshGrantAt = 0;
let __refreshChain = Promise.resolve();

async function readAccountsStorage() {
  let text;
  try {
    text = await fs.readFile(ACCOUNTS_PATH, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { accounts: [], activeIndex: 0, activeIndexByFamily: {} };
    console.error(`[agysw] Error reading accounts database: ${err.message}`);
    throw err;
  }
  try {
    const data = JSON.parse(text || '{}');
    return {
      ...data,
      accounts: Array.isArray(data.accounts) ? data.accounts : [],
      activeIndex: data.activeIndex ?? 0,
      activeIndexByFamily: data.activeIndexByFamily || {}
    };
  } catch (err) {
    console.error(`[agysw] Error parsing accounts database: ${err.message}`);
    throw err;
  }
}

function resolveAntigravityCliVersion() {
  // Prefer an explicit operator pin, then the locally installed agy binary,
  // then the newest recorded build.
  const pinned = process.env.ANTIGRAVITY_CLI_CLIENT_VERSION;
  if (pinned) return pinned;
  try {
    const bin = execSync('command -v agy || echo ~/.local/bin/agy', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const out = execSync(`"${bin}" --version`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = out.match(/\d+\.\d+\.\d+/);
    if (m) return m[0];
  } catch {}
  return Object.keys(ANTIGRAVITY_KNOWN_CL_CHANGELISTS)[0];
}

function buildAntigravityCliUserAgent() {
  const version = resolveAntigravityCliVersion();
  const clToken = ANTIGRAVITY_CLI_CL_OVERRIDE
    ? `cl=${ANTIGRAVITY_CLI_CL_OVERRIDE}; `
    : (ANTIGRAVITY_KNOWN_CL_CHANGELISTS[version]
        ? `cl=${ANTIGRAVITY_KNOWN_CL_CHANGELISTS[version]}; ` : '');
  return `antigravity/cli/${version} (aidev_client; os_type=${ANTIGRAVITY_OS_TYPE}; arch=${ANTIGRAVITY_ARCH}; ${clToken}auth_method=consumer)`;
}

async function waitForGoogleRefreshSlot(provider) {
  const baseMs = GOOGLE_BG_REFRESH_DELAY_MS;
  if (!(baseMs > 0)) return;
  const key = String(provider || '').toLowerCase();
  const GOOGLE_REFRESH_PROVIDERS = new Set(['antigravity', 'agy', 'gemini', 'gemini-cli']);
  if (!GOOGLE_REFRESH_PROVIDERS.has(key)) return;

  const turn = __refreshChain.then(async () => {
    const gapMs = baseMs + Math.random() * (baseMs / 3);
    const waitMs = __lastRefreshGrantAt > 0 ? __lastRefreshGrantAt + gapMs - Date.now() : 0;
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    __lastRefreshGrantAt = Date.now();
  });
  __refreshChain = turn.catch(() => {});
  await turn;
}

function googleErrorDetail(errorText) {
  try {
    const parsed = JSON.parse(errorText);
    // Google wraps token-endpoint failures as {error, error_description,
    // error_uri}; API failures nest {error: {code, message, status}}.
    if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) {
      return `${parsed.error.message} (status ${parsed.error.status || parsed.error.code})`;
    }
    return parsed.error_description || parsed.error || errorText;
  } catch {
    return errorText;
  }
}

function isPlaceholderProject(proj) {
  if (!proj) return false;
  return INVALID_PROJECT_PLACEHOLDERS.has(String(proj).trim().toLowerCase());
}

function isAccountHealthy(account, now) {
  if (!account || account.disabled) return false;
  if (account.cooldownUntil && account.cooldownUntil > now) return false;
  const project = account.projectId || account.cloudaicompanionProject;
  if (isPlaceholderProject(project)) return false;
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function findChromiumBinary() {
  const candidates = os.platform() === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ]
    : ['google-chrome', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge'];

  for (const bin of candidates) {
    if (bin.startsWith('/')) {
      if (existsSync(bin)) return bin;
    } else {
      try {
        const resolved = execSync(`command -v ${bin}`, { encoding: 'utf8' }).trim();
        if (resolved) return resolved;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function openSignInPopup(url) {
  const bin = findChromiumBinary();
  if (!bin) {
    openBrowser(url);
    return () => {};
  }

  const profileDir = mkdtempSync(join(os.tmpdir(), 'agysw-login-'));
  const child = spawn(bin, [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=520,720',
  ], { detached: true, stdio: 'ignore' });
  // spawn errors surface asynchronously (ENOENT, spawn EACCES); without this
  // a missing browser fails silently or crashes the login flow.
  child.on('error', (err) => {
    console.warn(`[agysw] Sign-in popup could not be launched: ${err.message}. Opening system browser instead.`);
    try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
    openBrowser(url);
  });
  child.unref();

  return () => {
    try {
      process.kill(-child.pid);
    } catch {
      try { child.kill('SIGTERM'); } catch {}
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {}
  };
}

function openBrowser(url) {
  const platform = os.platform();
  const launch = (bin, args) => {
    try {
      const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
      child.on('error', (err) => {
        console.warn(`[agysw] Could not open ${bin}: ${err.message}. Copy the URL into your browser manually.`);
      });
      child.unref();
    } catch {
      // Fallback: user can copy-paste the printed URL
    }
  };
  if (platform === 'darwin') launch('open', [url]);
  else if (platform === 'linux') launch('xdg-open', [url]);
}

async function exchangeAuthCode(code, codeVerifier, redirectUri) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': buildAntigravityCliUserAgent(),
      'Accept-Encoding': 'gzip',
    },
    body: new URLSearchParams({
      code,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }),
  });
  if (!res.ok) {
    const detail = googleErrorDetail(await res.text());
    throw new Error(`Token exchange failed: ${detail}`);
  }
  return res.json();
}

async function fetchUserEmail(accessToken) {
  const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': buildAntigravityCliUserAgent(),
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch user info: ${googleErrorDetail(await res.text())}`);
  }
  const info = await res.json();
  return info.email || '';
}

async function discoverCloudCodeProject(accessToken) {
  const platformEnum = os.platform() === 'darwin' ? 2 : 1;
  const metadata = { ideType: 9, platform: platformEnum, pluginType: 2 };
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': buildAntigravityCliUserAgent(),
    'Accept-Encoding': 'gzip',
  };

  const call = async (url, body) => {
    // Bounded retries with jitter — a stuck loop looks like scripted automation.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
        if (res.ok) return await res.json();
      } catch {
        // fall through to the next attempt
      }
      if (attempt < 2) await sleep(3000 + Math.random() * 4000);
    }
    return null;
  };

  const data = await call(LOAD_CODE_ASSIST_URL, { metadata });
  if (!data) return '';
  const raw = data.cloudaicompanionProject;
  const project = typeof raw === 'string' ? raw : (raw?.id || '');
  if (!project || isPlaceholderProject(project)) return '';

  // Onboard so the discovered project is actually usable; bounded like discovery.
  await call(LOAD_CODE_ASSIST_URL.replace('loadCodeAssist', 'onboardUser'), {
    tier_id: 'legacy-tier',
    metadata,
  });
  return project;
}

async function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function runOAuthLogin(manual = false) {
  const state = base64Url(crypto.randomBytes(16));
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());

  if (manual) {
    const redirectUri = 'http://localhost:8085/oauth2callback';
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', CLIENT_ID);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', OAUTH_SCOPES);
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    console.log('\nOpen this URL in your browser to sign in:\n');
    console.log(authUrl.toString());
    console.log('');
    openBrowser(authUrl.toString());

    const input = await promptLine('Paste the full callback URL (or authorization code): ');
    let code = input;
    if (input.startsWith('http')) {
      const parsed = new URL(input);
      if (parsed.searchParams.get('state') && parsed.searchParams.get('state') !== state) {
        throw new Error('OAuth state mismatch.');
      }
      code = parsed.searchParams.get('code') || '';
    }
    if (!code) throw new Error('No authorization code provided.');
    return exchangeAuthCode(code, codeVerifier, redirectUri);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let cleanupPopup = () => {};
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      cleanupPopup();
      try { server.close(); } catch {}
      fn(val);
    };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url, `http://127.0.0.1:${server.address().port}`);
        if (reqUrl.pathname !== '/oauth2callback') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const errParam = reqUrl.searchParams.get('error');
        if (errParam) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end('<h3>Login cancelled or failed. You can close this window.</h3>');
          finish(reject, new Error(`OAuth error: ${errParam}`));
          return;
        }
        const recvState = reqUrl.searchParams.get('state');
        const code = reqUrl.searchParams.get('code');
        if (recvState !== state || !code) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end('<h3>Invalid OAuth callback state. You can close this window.</h3>');
          finish(reject, new Error('Invalid OAuth callback state or missing code.'));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h3>Login successful! Closing window...</h3>');
        const redirectUri = `http://127.0.0.1:${server.address().port}/oauth2callback`;
        const tokens = await exchangeAuthCode(code, codeVerifier, redirectUri);
        finish(resolve, tokens);
      } catch (err) {
        finish(reject, err);
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', OAUTH_SCOPES);
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');

      console.log(`Listening for OAuth callback on ${redirectUri}`);
      console.log('Opening isolated sign-in popup...');
      console.log(`If the popup does not open, visit:\n${authUrl.toString()}\n`);
      cleanupPopup = openSignInPopup(authUrl.toString());
    });

    server.on('error', (err) => {
      finish(reject, err);
    });
  });
}

async function writeAccountsStorage(storage) {
  try {
    const dir = dirname(ACCOUNTS_PATH);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // mkdir mode applies only to the created leaf; enforce owner-only on an
    // existing directory and on the file itself.
    await fs.chmod(dir, 0o700);
    await fs.writeFile(ACCOUNTS_PATH, JSON.stringify(storage, null, 2), { mode: 0o600 });
    await fs.chmod(ACCOUNTS_PATH, 0o600);
    return true;
  } catch (err) {
    console.error(`[agysw] Error writing accounts database: ${err.message}`);
    return false;
  }
}

/** Local (machine-side) switch failure — keyring or persistence, never account exhaustion. */
class LocalSwitchError extends Error {}
/** Thrown when the local keyring/secret-store write fails. */
class KeyringWriteError extends LocalSwitchError {}

async function refreshAccessToken(refreshToken) {
  await waitForGoogleRefreshSlot('antigravity');
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": buildAntigravityCliUserAgent(),
      "Accept-Encoding": "gzip",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
  });
  if (!res.ok) {
    const detail = googleErrorDetail(await res.text());
    throw new Error(`Google OAuth refresh token validation failed: ${detail}`);
  }
  return res.json();
}

function writeToKeyring(payloadStr) {
  const platform = os.platform();
  const base64Payload = `go-keyring-base64:${Buffer.from(payloadStr).toString('base64')}`;

  if (platform === 'darwin') {
    try {
      execSync(`security add-generic-password -a "antigravity" -s "gemini" -w "${base64Payload}" -U`);
    } catch (err) {
      throw new KeyringWriteError(`macOS Keychain write failed: ${err.message}`);
    }
  } else if (platform === 'linux') {
    try {
      execSync(`echo -n "${base64Payload}" | secret-tool store --label="gemini" service gemini username antigravity`);
    } catch (err) {
      throw new KeyringWriteError(`Linux Secret Service write failed: ${err.message}`);
    }
  } else {
    throw new KeyringWriteError(`Unsupported platform: ${platform}. Only macOS and Linux are supported.`);
  }
}

async function doSwitch(index, storage, options = {}) {
  const { safe = false, force = false } = options;
  const account = storage.accounts[index];
  console.log(`Switching active keyring session to: ${account.email}...`);

  if (safe && !force) {
    const lastSwitchAt = storage.lastSwitchAt || 0;
    const elapsed = Date.now() - lastSwitchAt;
    if (elapsed < DEFAULT_MIN_SWITCH_INTERVAL_MS) {
      const waitSec = Math.ceil((DEFAULT_MIN_SWITCH_INTERVAL_MS - elapsed) / 1000);
      console.log(`[agysw] Safeguard: minimum switch interval active (${waitSec}s remaining). Use --force to override.`);
      process.exit(0);
    }
    const jitterMs = 500 + Math.floor(Math.random() * 1500);
    await sleep(jitterMs);
  }

  try {
    let accessToken = account.accessToken;
    let expiryDate = account.tokenExpiry;
    const cachedExpiryMs = expiryDate ? Date.parse(expiryDate) : 0;
    const canReuseToken = safe && accessToken && cachedExpiryMs - Date.now() > TOKEN_REUSE_BUFFER_MS;

    if (!canReuseToken) {
      const refreshResult = await refreshAccessToken(account.refreshToken);
      accessToken = refreshResult.access_token;
      expiryDate = new Date(Date.now() + (refreshResult.expires_in ?? 3600) * 1000).toISOString();
      account.accessToken = accessToken;
      account.tokenExpiry = expiryDate;
    }

    const payload = {
      token: {
        access_token: accessToken,
        token_type: "Bearer",
        refresh_token: account.refreshToken,
        expiry: expiryDate
      },
      auth_method: "consumer"
    };

    writeToKeyring(JSON.stringify(payload));

    storage.activeIndex = index;
    storage.activeIndexByFamily = { ...storage.activeIndexByFamily, gemini: index, claude: index };
    storage.lastSwitchAt = Date.now();
    storage.accounts[index].lastUsed = Date.now();
    if (!(await writeAccountsStorage(storage))) {
      throw new LocalSwitchError(`Accounts database could not be persisted at ${ACCOUNTS_PATH}; keyring now holds credentials for ${account.email} but the pool state is stale.`);
    }

    console.log(`[Success] Actively switched CLI credentials to: ${account.email}`);
    return true;
  } catch (err) {
    if (err instanceof LocalSwitchError) {
      // Keyring or persistence failure is a local machine problem — the account
      // itself is fine, so do not put it on cooldown.
      console.error(`[Error] Local switch failure (account not marked): ${err.message}`);
      return false;
    }
    if (safe) {
      account.cooldownUntil = Date.now() + AUTO_COOLDOWN_HOURS * 60 * 60 * 1000;
      await writeAccountsStorage(storage);
      console.error(`[agysw] Safeguard: marked ${account.email} on ${AUTO_COOLDOWN_HOURS}h cooldown after error: ${err.message}`);
      return false;
    }
    console.error(`[Error] Failed to switch credentials: ${err.message}`);
    process.exit(1);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === 'help' || command === '--help') {
    console.log(`
Antigravity CLI Multi-Account Switcher (agysw)
Usage:
  node agysw.js login [--manual] [--no-switch]  - Sign in with Google OAuth and add account
  node agysw.js list                           - List all profiles with status
  node agysw.js current                        - Show active account
  node agysw.js switch <index|email>           - Switch to specific account
  node agysw.js rotate                         - Rotate using current strategy (default: round-robin)
  node agysw.js rotate --strategy=<s>          - Rotate with specific strategy (one-time)
  node agysw.js rotate --safe                  - Rotate with rate-limit safeguards enabled (default)
  node agysw.js rotate --no-safe               - Rotate with rate-limit safeguards disabled
  node agysw.js rotate --force                 - Force advance even if only one healthy account
  node agysw.js safeguards [on|off]            - View or toggle default safeguards mode (default: on)
  node agysw.js strategy [round-robin|random|sticky|least-used]
                                               - View or set default rotation strategy
  node agysw.js cooldown [hours=4]             - Mark current exhausted, rotate to next
    `);
    process.exit(0);
  }

  if (command === 'login') {
    const manual = args.includes('--manual');
    const noSwitch = args.includes('--no-switch');
    try {
      const tokens = await runOAuthLogin(manual);
      if (!tokens.refresh_token) {
        console.error('[Error] Google did not return a refresh_token. Try revoking prior app access or retrying.');
        process.exit(1);
      }
      // Record the expiry before the email and project lookups so the stored
      // value does not drift from the actual token lifetime.
      const tokenExpiry = new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString();
      const email = await fetchUserEmail(tokens.access_token);
      const projectId = await discoverCloudCodeProject(tokens.access_token);

      // ENOENT → fresh pool; read/parse failure → throw, so a broken or
      // unreadable pool is never silently replaced by a single account.
      const storage = await readAccountsStorage();

      const existingIdx = email ? storage.accounts.findIndex(a => a.email === email) : -1;
      const entry = {
        ...(existingIdx >= 0 ? storage.accounts[existingIdx] : {}),
        email: email || '(unknown)',
        refreshToken: tokens.refresh_token,
        accessToken: tokens.access_token,
        tokenExpiry,
        ...(projectId ? { projectId } : {}),
        disabled: false,
      };
      delete entry.cooldownUntil;

      let targetIdx;
      if (existingIdx >= 0) {
        storage.accounts[existingIdx] = entry;
        targetIdx = existingIdx;
        console.log(`[agysw] Updated existing account: ${entry.email}${projectId ? ` (project: ${projectId})` : ''}`);
      } else {
        storage.accounts.push(entry);
        targetIdx = storage.accounts.length - 1;
        console.log(`[agysw] Added account #${targetIdx + 1}: ${entry.email}${projectId ? ` (project: ${projectId})` : ''}`);
      }

      if (!noSwitch) {
        const payload = {
          token: {
            access_token: tokens.access_token,
            token_type: 'Bearer',
            refresh_token: tokens.refresh_token,
            expiry: tokenExpiry,
          },
          auth_method: 'consumer',
        };
        writeToKeyring(JSON.stringify(payload));
        storage.activeIndex = targetIdx;
        storage.activeIndexByFamily = { ...storage.activeIndexByFamily, gemini: targetIdx, claude: targetIdx };
        storage.lastSwitchAt = Date.now();
        storage.accounts[targetIdx].lastUsed = Date.now();
      }

      if (!(await writeAccountsStorage(storage))) {
        console.error('[Error] Login finished but the accounts database could not be persisted; the account was NOT saved. Fix the storage path and re-run login.');
        process.exit(1);
      }
      if (!noSwitch) console.log(`[Success] Active keyring session switched to: ${entry.email}`);
      process.exit(0);
    } catch (err) {
      console.error(`[Error] Login failed: ${err.message}`);
      process.exit(1);
    }
  }

  let storage;
  try {
    storage = await readAccountsStorage();
  } catch (err) {
    console.error(`[Error] Could not read the accounts database: ${err.message}`);
    process.exit(1);
  }

  // These commands work without any accounts in the pool.
  if (command === 'safeguards') {
    const setting = args[1];
    if (setting === 'on' || setting === 'off') {
      storage.safeguards = setting === 'on';
      await writeAccountsStorage(storage);
      console.log(`[agysw] Safeguards mode set to: ${setting}`);
      process.exit(0);
    }
    console.log(`Safeguards mode: ${storage.safeguards !== false ? 'on' : 'off'}`);
    process.exit(0);
  }

  if (command === 'strategy') {
    const newStrategy = args[1];
    const valid = ['round-robin', 'random', 'sticky', 'least-used'];
    if (!newStrategy || !valid.includes(newStrategy)) {
      const current = storage.rotateStrategy || 'round-robin';
      console.log(`Current strategy: ${current}`);
      console.log(`Valid strategies: ${valid.join(', ')}`);
      process.exit(0);
    }
    storage.rotateStrategy = newStrategy;
    await writeAccountsStorage(storage);
    console.log(`[agysw] Rotate strategy set to: ${newStrategy}`);
    process.exit(0);
  }

  if (command === 'current') {
    const idx = storage.activeIndex ?? 0;
    const acc = storage.accounts[idx];
    if (!acc) { console.log("No active account."); process.exit(0); }
    const now = Date.now();
    const cd = acc.cooldownUntil && acc.cooldownUntil > now;
    console.log(`Active: ${idx + 1}. ${acc.email}${cd ? ` (COOLDOWN until ${new Date(acc.cooldownUntil).toLocaleTimeString()})` : ' ✓'}`);
    process.exit(0);
  }

  if (storage.accounts.length === 0) {
    console.log("No accounts found in your pool. Please log in first.");
    process.exit(1);
  }

  if (command === 'list') {
    console.log("=== Available Profiles ===");
    storage.accounts.forEach((acc, i) => {
      const activeStr = storage.activeIndex === i ? " ★ ACTIVE" : "";
      const cooldownStr = acc.cooldownUntil && acc.cooldownUntil > Date.now() 
        ? ` (Rate Limited - Cooldown until ${new Date(acc.cooldownUntil).toLocaleTimeString()})`
        : "";
      console.log(`${i + 1}. ${acc.email || '(no email)'}${activeStr}${cooldownStr}`);
    });
    process.exit(0);
  }

  if (command === 'switch') {
    const safe = !args.includes('--no-safe') && (args.includes('--safe') || storage.safeguards !== false);
    const force = args.includes('--force');
    const target = args.slice(1).find(a => !a.startsWith('--'));
    if (!target) {
      console.error("Error: Please specify account index or email. Example: node agysw.js switch 1");
      process.exit(1);
    }

    let index = -1;
    const parsedIdx = parseInt(target, 10);
    if (!isNaN(parsedIdx)) {
      index = parsedIdx - 1;
    } else {
      index = storage.accounts.findIndex(a => a.email === target);
    }

    if (index < 0 || index >= storage.accounts.length) {
      console.error(`Error: Profile "${target}" not found.`);
      process.exit(1);
    }

    const ok = await doSwitch(index, storage, { safe, force });
    if (!ok) process.exit(1);
  }

  if (command === 'rotate') {
    const force = args.includes('--force');
    const safe = !args.includes('--no-safe') && (args.includes('--safe') || storage.safeguards !== false);
    // --strategy=round-robin|random|sticky|least-used (default: round-robin)
    const strategyArg = args.find(a => a.startsWith('--strategy='));
    const strategy = strategyArg ? strategyArg.split('=')[1] : (storage.rotateStrategy || 'round-robin');

    const now = Date.now();
    const healthyEntries = storage.accounts
      .map((a, i) => ({ a, i }))
      .filter(({ a }) => safe ? isAccountHealthy(a, now) : (!a.disabled && (!a.cooldownUntil || a.cooldownUntil < now)));

    if (healthyEntries.length === 0) {
      console.error("Error: All accounts are in rate-limit cooldown. Cannot rotate.");
      process.exit(1);
    }

    const healthyIndices = healthyEntries.map(({ i }) => i);
    const currentIndex = storage.activeIndex ?? 0;
    let targetIndex;

    if (strategy === 'sticky') {
      // Stay on current if healthy; only switch if exhausted
      if (healthyIndices.includes(currentIndex)) {
        process.exit(0); // already on healthy, stay
      }
      const next = healthyIndices.find(i => i > currentIndex) ?? healthyIndices[0];
      targetIndex = next;

    } else if (strategy === 'random') {
      // Pick random healthy account (excluding current unless only option)
      const others = healthyIndices.filter(i => i !== currentIndex);
      const pool = others.length > 0 ? others : healthyIndices;
      targetIndex = pool[Math.floor(Math.random() * pool.length)];

    } else if (strategy === 'least-used') {
      // Pick healthy account with oldest lastUsed timestamp
      const candidates = healthyEntries.filter(({ i }) => i !== currentIndex || healthyEntries.length === 1);
      candidates.sort((a, b) => (a.a.lastUsed || 0) - (b.a.lastUsed || 0));
      targetIndex = candidates[0].i;

    } else {
      // Default: round-robin — always advance to next healthy past current
      const next = healthyIndices.find(i => i > currentIndex);
      targetIndex = next !== undefined ? next : healthyIndices[0]; // wrap around
    }

    if (targetIndex === currentIndex && !force) {
      // Only one healthy account — no choice but to stay
      process.exit(0);
    }

    const ok = await doSwitch(targetIndex, storage, { safe, force });
    if (!ok) {
      // Fail-over to next healthy candidate if current failed under safeguards
      const fallback = healthyIndices.find(i => i !== targetIndex);
      if (fallback !== undefined && await doSwitch(fallback, storage, { safe, force: true })) {
        process.exit(0);
      }
      process.exit(1);
    }
  }

  if (command === 'cooldown') {
    // Mark current account as rate-limited and rotate to next healthy account
    const hours = parseFloat(args[1]) || 4;
    const cooldownUntil = Date.now() + hours * 60 * 60 * 1000;
    const currentIndex = storage.activeIndex ?? 0;
    const currentAccount = storage.accounts[currentIndex];
    if (!currentAccount) {
      console.error("Error: No active account found.");
      process.exit(1);
    }
    currentAccount.cooldownUntil = cooldownUntil;
    await writeAccountsStorage(storage);
    console.log(`[agysw] Marked ${currentAccount.email} on cooldown for ${hours}h (until ${new Date(cooldownUntil).toLocaleTimeString()}).`);

    // Now rotate to next healthy
    const now = Date.now();
    const healthyIndices = storage.accounts
      .map((a, i) => ({ a, i }))
      .filter(({ a, i }) => i !== currentIndex && !a.disabled && (!a.cooldownUntil || a.cooldownUntil < now))
      .map(({ i }) => i);

    if (healthyIndices.length === 0) {
      console.error("[agysw] No healthy accounts remaining. All on cooldown.");
      process.exit(1);
    }

    // Pick next healthy account after current
    const next = healthyIndices.find(i => i > currentIndex) ?? healthyIndices[0];
    await doSwitch(next, storage);
  }

  if (command === 'update') {
    console.log("Checking GitHub for updates...");
    try {
      const scriptDir = dirname(fileURLToPath(import.meta.url));
      console.log(`Executing 'git pull' in local installation directory: ${scriptDir}`);
      const output = execSync("git pull", { cwd: scriptDir, encoding: "utf8" });
      console.log(output);
      console.log("[Success] Standalone switcher CLI updated successfully!");
    } catch (err) {
      console.error(`[Error] Update failed: ${err.message}`);
      process.exit(1);
    }
  }
}

// Global Silent Auto-Update Check
async function triggerBackgroundCheck() {
  const args = process.argv.slice(2);
  if (args[0] === 'update') return; // skip checking if user explicitly called update
  
  try {
    const scriptDir = dirname(fileURLToPath(import.meta.url));
    // Silent check if remote changes exist using git fetch & status
    execSync("git fetch", { cwd: scriptDir, stdio: "ignore" });
    const local = execSync("git rev-parse HEAD", { cwd: scriptDir, encoding: "utf8" }).trim();
    const remote = execSync("git rev-parse @{u}", { cwd: scriptDir, encoding: "utf8" }).trim();
    
    if (local !== remote) {
      console.log("\n[agysw] 🔔 An update was detected on GitHub! Updating plugin automatically...");
      const pullResult = execSync("git pull", { cwd: scriptDir, encoding: "utf8" });
      console.log(pullResult);
      console.log("[agysw] 🎉 Update applied successfully! Please re-run your command.\n");
      process.exit(0);
    }
  } catch (err) {
    // Fail silently on background network or folder checks
  }
}

triggerBackgroundCheck().then(() => main());

