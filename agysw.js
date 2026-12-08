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
const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
].join(' ');
const LOAD_CODE_ASSIST_URL = 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
const INVALID_PROJECT_PLACEHOLDERS = new Set([
  'aicode-consumers',
  'test-project',
  'project-id',
]);

// Default path matches where agy stores its accounts database.
// Override with AGYSW_ACCOUNTS_PATH env var if your install differs.
const ACCOUNTS_PATH = process.env.AGYSW_ACCOUNTS_PATH
  || join(os.homedir(), '.pi', 'agent', 'antigravity-accounts.json');

async function readAccountsStorage() {
  try {
    const text = await fs.readFile(ACCOUNTS_PATH, 'utf8');
    const data = JSON.parse(text || '{}');
    return {
      accounts: Array.isArray(data.accounts) ? data.accounts : [],
      activeIndex: data.activeIndex ?? 0,
      activeIndexByFamily: data.activeIndexByFamily || {}
    };
  } catch (err) {
    console.error(`[agysw] Error reading accounts database: ${err.message}`);
    return { accounts: [], activeIndex: 0, activeIndexByFamily: {} };
  }
}

async function writeAccountsStorage(storage) {
  try {
    await fs.mkdir(dirname(ACCOUNTS_PATH), { recursive: true });
    await fs.writeFile(ACCOUNTS_PATH, JSON.stringify(storage, null, 2));
  } catch (err) {
    console.error(`[agysw] Error writing accounts database: ${err.message}`);
  }
}

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function openBrowser(url) {
  const platform = os.platform();
  try {
    if (platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else if (platform === 'linux') {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Fallback: user can copy-paste the printed URL
  }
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

async function exchangeAuthCode(code, codeVerifier, redirectUri) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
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
    throw new Error(`Token exchange failed: ${await res.text()}`);
  }
  return res.json();
}

async function fetchUserEmail(accessToken) {
  const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch user info: ${await res.text()}`);
  }
  const info = await res.json();
  return info.email || '';
}

async function discoverCloudCodeProject(accessToken) {
  try {
    const platformEnum = os.platform() === 'darwin' ? 2 : 1;
    const res = await fetch(LOAD_CODE_ASSIST_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        metadata: {
          ideType: 9,
          platform: platformEnum,
          pluginType: 2,
        },
      }),
    });
    if (!res.ok) return '';
    const data = await res.json();
    const project = data?.cloudaicompanionProject || '';
    return INVALID_PROJECT_PLACEHOLDERS.has(String(project).trim().toLowerCase()) ? '' : project;
  } catch {
    return '';
  }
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

async function refreshAccessToken(refreshToken) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
  });
  if (!res.ok) {
    throw new Error(`Google API token refresh failed: ${await res.text()}`);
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
      throw new Error(`macOS Keychain write failed: ${err.message}`);
    }
  } else if (platform === 'linux') {
    try {
      execSync(`echo -n "${base64Payload}" | secret-tool store --label="gemini" service gemini username antigravity`);
    } catch (err) {
      throw new Error(`Linux Secret Service write failed: ${err.message}`);
    }
  } else {
    throw new Error(`Unsupported platform: ${platform}. Only macOS and Linux are supported.`);
  }
}

async function doSwitch(index, storage) {
  const account = storage.accounts[index];
  console.log(`Switching active keyring session to: ${account.email}...`);

  try {
    const refreshResult = await refreshAccessToken(account.refreshToken);
    const expiryDate = new Date(Date.now() + (refreshResult.expires_in ?? 3600) * 1000).toISOString();
    
    const payload = {
      token: {
        access_token: refreshResult.access_token,
        token_type: "Bearer",
        refresh_token: account.refreshToken,
        expiry: expiryDate
      },
      auth_method: "consumer"
    };

    writeToKeyring(JSON.stringify(payload));
    
    storage.activeIndex = index;
    storage.activeIndexByFamily = { ...storage.activeIndexByFamily, gemini: index, claude: index };
    storage.accounts[index].lastUsed = Date.now();
    await writeAccountsStorage(storage);

    console.log(`[Success] Actively switched CLI credentials to: ${account.email}`);
  } catch (err) {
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
  node agysw.js rotate --force                 - Force advance even if only one healthy account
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
      const email = await fetchUserEmail(tokens.access_token);
      const projectId = await discoverCloudCodeProject(tokens.access_token);
      const tokenExpiry = new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString();

      let storage = { accounts: [], activeIndex: 0, activeIndexByFamily: {} };
      try {
        const text = await fs.readFile(ACCOUNTS_PATH, 'utf8');
        const data = JSON.parse(text || '{}');
        storage = {
          ...data,
          accounts: Array.isArray(data.accounts) ? data.accounts : [],
          activeIndex: data.activeIndex ?? 0,
          activeIndexByFamily: data.activeIndexByFamily || {}
        };
      } catch {
        // First account login: initialize fresh accounts file
      }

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

      await writeAccountsStorage(storage);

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
        storage.accounts[targetIdx].lastUsed = Date.now();
        await writeAccountsStorage(storage);
        console.log(`[Success] Active keyring session switched to: ${entry.email}`);
      }
      process.exit(0);
    } catch (err) {
      console.error(`[Error] Login failed: ${err.message}`);
      process.exit(1);
    }
  }

  const storage = await readAccountsStorage();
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
    const target = args[1];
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

    await doSwitch(index, storage);
  }

  if (command === 'rotate') {
    const force = args.includes('--force');
    // --strategy=round-robin|random|sticky|least-used (default: round-robin)
    const strategyArg = args.find(a => a.startsWith('--strategy='));
    const strategy = strategyArg ? strategyArg.split('=')[1] : (storage.rotateStrategy || 'round-robin');

    const now = Date.now();
    const healthyEntries = storage.accounts
      .map((a, i) => ({ a, i }))
      .filter(({ a }) => !a.disabled && (!a.cooldownUntil || a.cooldownUntil < now));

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

    await doSwitch(targetIndex, storage);
  }

  if (command === 'strategy') {
    // Persist the default rotate strategy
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

  if (command === 'current') {
    const idx = storage.activeIndex ?? 0;
    const acc = storage.accounts[idx];
    if (!acc) { console.log("No active account."); process.exit(0); }
    const now = Date.now();
    const cd = acc.cooldownUntil && acc.cooldownUntil > now;
    console.log(`Active: ${idx + 1}. ${acc.email}${cd ? ` (COOLDOWN until ${new Date(acc.cooldownUntil).toLocaleTimeString()})` : ' ✓'}`);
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

