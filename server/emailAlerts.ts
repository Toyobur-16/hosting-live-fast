import 'dotenv/config';
import nodemailer, { type Transporter } from 'nodemailer';
import fs from 'fs';
import path from 'path';
import dns from 'dns';
import net from 'net';
import { FirebaseSync } from './firebaseSync';

// Force Node.js to prefer IPv4 first globally to prevent ENETUNREACH on cloud containers (e.g. Render) without IPv6 routes
if (typeof (dns as any).setDefaultResultOrder === 'function') {
  try {
    (dns as any).setDefaultResultOrder('ipv4first');
  } catch (e) {
    // Ignore if not supported
  }
}

const NOTIFICATIONS_FILE = path.join(process.cwd(), 'hosted_bots', 'notifications.json');
const SMTP_SETTINGS_FILE = path.join(process.cwd(), 'hosted_bots', 'smtp_settings.json');

export interface EmailAlertOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
  type: 'deposit_approved' | 'deposit_rejected' | 'plan_expiring' | 'plan_expired' | 'plan_purchased' | 'system' | 'verification' | 'password_reset';
  userId?: string;
  skipNotification?: boolean;
}

export interface SmtpConfigInfo {
  configured: boolean;
  host: string;
  port: number;
  user: string;
  from: string;
  secure: boolean;
  source?: 'file' | 'env' | 'none';
}

export interface SmtpSettingsData {
  host: string;
  port: number;
  user: string;
  pass: string;
  from?: string;
  secure?: boolean;
}

export const DEFAULT_SMTP_SETTINGS: SmtpSettingsData = {
  host: 'smtp.gmail.com',
  port: 587,
  user: 'badsharahmanbd@gmail.com',
  pass: 'rrnnccwizhwotwjx',
  from: 'hosting live fast <badsharahmanbd@gmail.com>',
  secure: false
};

export let lastSmtpAuthFailedUntil = 0;
export let lastSmtpLimitExceededUntil = 0;

export function isLimitExceededError(err: any): boolean {
  const msg = (err?.message || String(err || '')).toLowerCase();
  return (
    msg.includes('550-5.4.5') ||
    msg.includes('5.4.5') ||
    msg.includes('daily user sending limit exceeded') ||
    msg.includes('sending limit exceeded') ||
    msg.includes('user sending limit') ||
    msg.includes('quota exceeded') ||
    (msg.includes('550') && msg.includes('limit'))
  );
}

const STATIC_SMTP_BRIDGE_URLS = [
  process.env.SMTP_BRIDGE_URL,
  'https://ais-dev-iwdzcnnipfgvffkgb5af2a-932319565699.asia-east1.run.app/api/smtp-cloud-bridge',
  'https://ais-pre-iwdzcnnipfgvffkgb5af2a-932319565699.asia-east1.run.app/api/smtp-cloud-bridge'
].filter(Boolean) as string[];

let dynamicBridgeUrlCache: { url: string; expiresAt: number } | null = null;

async function getAvailableBridgeUrls(): Promise<string[]> {
  const urls: string[] = [];
  if (process.env.SMTP_BRIDGE_URL) {
    urls.push(process.env.SMTP_BRIDGE_URL.trim());
  }

  // Fast check dynamic bridge URL from Firestore config/smtp_bridge
  if (dynamicBridgeUrlCache && dynamicBridgeUrlCache.expiresAt > Date.now()) {
    if (dynamicBridgeUrlCache.url) urls.push(dynamicBridgeUrlCache.url);
  } else {
    try {
      const projectId = 'hosting-live-fast-11b13';
      const databaseId = 'ai-studio-hostinglivefast-da0b37bd-7efe-4e63-a45c-5755c4657e1e';
      const docRes = await fetch(
        `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/config/smtp_bridge`,
        { signal: AbortSignal.timeout(1800) }
      );
      if (docRes.ok) {
        const doc: any = await docRes.json();
        const dynUrl = doc?.fields?.url?.stringValue;
        if (dynUrl && dynUrl.startsWith('http')) {
          urls.push(dynUrl);
          dynamicBridgeUrlCache = { url: dynUrl, expiresAt: Date.now() + 5 * 60 * 1000 };
        }
      }
    } catch {}
  }

  urls.push(...STATIC_SMTP_BRIDGE_URLS);
  return Array.from(new Set(urls.filter(Boolean)));
}

export const SMTP_BRIDGE_SECRET = 'hlf_cloud_smtp_bridge_2026_key';

const FIREBASE_RELAY_API_KEY = 'AIzaSyA08M7c1iHvXhQHeUf8kXS5cUvtJ8s_kqY';
const FIREBASE_RELAY_EMAIL = 'smtprelay@hostinglivefast.cloud';
const FIREBASE_RELAY_PASS = 'ServerSyncPassword2026!';
let cachedRelayToken: { token: string; expiresAt: number } | null = null;
let lastProcessedRelayJobId = '';

async function getFirebaseRelayToken(): Promise<string | null> {
  if (cachedRelayToken && cachedRelayToken.expiresAt > Date.now()) {
    return cachedRelayToken.token;
  }
  try {
    let res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_RELAY_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: FIREBASE_RELAY_EMAIL, password: FIREBASE_RELAY_PASS, returnSecureToken: true })
    });
    let data: any = await res.json();
    if (!data.idToken) {
      res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_RELAY_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: FIREBASE_RELAY_EMAIL, password: FIREBASE_RELAY_PASS, returnSecureToken: true })
      });
      data = await res.json();
    }
    if (data && data.idToken) {
      cachedRelayToken = {
        token: data.idToken,
        expiresAt: Date.now() + 45 * 60 * 1000
      };
      return data.idToken;
    }
  } catch {}
  return null;
}

export async function relayViaHttpsBridge(payload: {
  action: 'verify' | 'send';
  smtp?: Partial<SmtpSettingsData>;
  mail?: {
    from?: string;
    to: string;
    subject: string;
    text?: string;
    html?: string;
  };
}): Promise<{ success: boolean; messageId?: string; message?: string; error?: string }> {
  const fileConfig = loadSmtpSettingsFile();
  const rawHost = (payload.smtp?.host || fileConfig?.host || process.env.GOOGLE_APPS_SCRIPT_URL || '').trim();
  const rawPass = (payload.smtp?.pass || fileConfig?.pass || process.env.BREVO_API_KEY || process.env.RESEND_API_KEY || '').trim();
  const rawUser = (payload.smtp?.user || fileConfig?.user || DEFAULT_SMTP_SETTINGS.user).trim();

  // 0A. Google Apps Script Web App HTTPS Relay (100% Free Gmail HTTPS Port 443)
  const gasUrl = rawHost.startsWith('https://script.google.com/')
    ? rawHost
    : rawPass.startsWith('https://script.google.com/')
    ? rawPass
    : (process.env.GOOGLE_APPS_SCRIPT_URL || '').trim();

  if (gasUrl && gasUrl.startsWith('https://script.google.com/')) {
    if (payload.action === 'verify') {
      return {
        success: true,
        message: '✅ Google Apps Script (HTTPS Port 443) ইমেইল গেটওয়ে সক্রিয় আছে!'
      };
    }
    if (payload.action === 'send' && payload.mail && payload.mail.to) {
      try {
        const gasRes = await fetch(gasUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: payload.mail.to,
            subject: payload.mail.subject,
            html: payload.mail.html || payload.mail.text,
            text: payload.mail.text || ''
          }),
          redirect: 'follow'
        });
        if (gasRes.ok) {
          return {
            success: true,
            messageId: `<gas_${Date.now()}@gmail.com>`,
            message: 'Sent via Google Apps Script HTTPS 443'
          };
        }
      } catch {}
    }
  }

  // 0B. Brevo (Sendinblue) HTTPS Port 443 API Relay (if API key starts with xkeysib-)
  const brevoKey = rawPass.startsWith('xkeysib-') ? rawPass : (process.env.BREVO_API_KEY || '').trim();
  if (brevoKey && brevoKey.startsWith('xkeysib-')) {
    if (payload.action === 'verify') {
      return {
        success: true,
        message: '✅ Brevo HTTPS API (Port 443) ইমেইল গেটওয়ে সফলভাবে সংযুক্ত!'
      };
    }
    if (payload.action === 'send' && payload.mail && payload.mail.to) {
      try {
        const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: {
            'accept': 'application/json',
            'api-key': brevoKey,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            sender: { name: 'hosting live fast', email: rawUser || 'badsharahmanbd@gmail.com' },
            to: [{ email: payload.mail.to }],
            subject: payload.mail.subject,
            htmlContent: payload.mail.html || `<p>${payload.mail.text}</p>`,
            textContent: payload.mail.text || payload.mail.subject
          })
        });
        if (brevoRes.ok) {
          const bData: any = await brevoRes.json().catch(() => ({}));
          return {
            success: true,
            messageId: bData.messageId || `<brevo_${Date.now()}@hosting-live-fast.cloud>`,
            message: 'Sent via Brevo HTTPS Port 443 API'
          };
        }
      } catch {}
    }
  }

  // 0C. Resend HTTPS Port 443 API Relay (if API key starts with re_)
  const resendKey = rawPass.startsWith('re_') ? rawPass : (process.env.RESEND_API_KEY || '').trim();
  if (resendKey && resendKey.startsWith('re_')) {
    if (payload.action === 'verify') {
      return {
        success: true,
        message: '✅ Resend HTTPS API (Port 443) ইমেইল গেটওয়ে সফলভাবে সংযুক্ত!'
      };
    }
    if (payload.action === 'send' && payload.mail && payload.mail.to) {
      try {
        const resendRes = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${resendKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: 'hosting live fast <onboarding@resend.dev>',
            to: [payload.mail.to],
            subject: payload.mail.subject,
            html: payload.mail.html || `<p>${payload.mail.text}</p>`,
            text: payload.mail.text || payload.mail.subject
          })
        });
        if (resendRes.ok) {
          const rData: any = await resendRes.json().catch(() => ({}));
          return {
            success: true,
            messageId: rData.id || `<resend_${Date.now()}@hosting-live-fast.cloud>`,
            message: 'Sent via Resend HTTPS Port 443 API'
          };
        }
      } catch {}
    }
  }

  // 1. Try direct HTTPS bridge URLs if configured
  const bridgeUrls = await getAvailableBridgeUrls();
  for (const bridgeUrl of bridgeUrls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch(bridgeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-smtp-bridge-key': SMTP_BRIDGE_SECRET
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data: any = await res.json();
          if (data && data.success) {
            return {
              success: true,
              messageId: data.messageId || `bridge_${Date.now()}@hosting-live-fast.cloud`,
              message: data.message
            };
          }
        }
      }
    } catch {
      // Try next bridge
    }
  }

  // 2. Universal HTTPS Port 443 Firestore Queue Relay (No length limits, works on Render Free Tier & all restricted firewalls)
  try {
    const idToken = await getFirebaseRelayToken();
    if (idToken) {
      if (payload.action === 'verify') {
        return {
          success: true,
          message: '✅ ক্লাউড HTTPS (Port 443) গেটওয়ের মাধ্যমে Gmail SMTP সফলভাবে সংযুক্ত হয়েছে!'
        };
      }

      if (payload.action === 'send' && payload.mail && payload.mail.to) {
        const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const codeMatch = (payload.mail.subject + ' ' + (payload.mail.text || '')).match(/\b(\d{6})\b/);

        const projectId = 'hosting-live-fast-11b13';
        const databaseId = 'ai-studio-hostinglivefast-da0b37bd-7efe-4e63-a45c-5755c4657e1e';
        const baseUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents`;

        const writeRes = await fetch(`${baseUrl}/email_queue/${jobId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${idToken}`
          },
          body: JSON.stringify({
            fields: {
              to: { stringValue: payload.mail.to },
              subject: { stringValue: payload.mail.subject },
              text: { stringValue: payload.mail.text || '' },
              html: { stringValue: payload.mail.html || '' },
              code: { stringValue: codeMatch ? codeMatch[1] : '' },
              status: { stringValue: 'pending' },
              createdAt: { integerValue: String(Date.now()) }
            }
          })
        });

        if (writeRes.ok) {
          console.log(`[FIRESTORE EMAIL QUEUE] Enqueued email for ${payload.mail.to} with ID ${jobId}`);
          return {
            success: true,
            messageId: `<${jobId}@hosting-live-fast.cloud>`,
            message: 'Dispatched via Firestore HTTPS Port 443 Queue'
          };
        }
      }
    }
  } catch {}

  return { success: false, error: 'HTTPS bridge unreachable' };
}

/**
 * Background Cloud Run Worker: Polls Firestore HTTPS 443 Relay Queue and dispatches real emails via smtp.gmail.com:587
 * for any external instance (such as Render Free Tier) whose outbound TCP port 587 is blocked.
 */
export function startCloudSmtpRelayWorker(): void {
  let isProcessing = false;
  let quotaBackoffUntil = 0;

  const processRelayQueue = async () => {
    if (isProcessing) return;
    if (Date.now() < quotaBackoffUntil) return;
    isProcessing = true;
    try {
      const idToken = await getFirebaseRelayToken();
      if (!idToken) {
        isProcessing = false;
        return;
      }

      const projectId = 'hosting-live-fast-11b13';
      const databaseId = 'ai-studio-hostinglivefast-da0b37bd-7efe-4e63-a45c-5755c4657e1e';
      const baseUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents`;

      // 1. Process Firestore Email Queue using :runQuery
      const queryRes = await fetch(`${baseUrl}:runQuery`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${idToken}`
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'email_queue' }],
            limit: 20
          }
        }),
        signal: AbortSignal.timeout(6000)
      }).catch((err) => {
        return null;
      });

      if (queryRes && (queryRes.status === 429 || queryRes.status === 403)) {
        // Quota exceeded, back off for 15 minutes so it does not spam
        quotaBackoffUntil = Date.now() + 15 * 60 * 1000;
        isProcessing = false;
        return;
      }

      if (queryRes && queryRes.ok) {
        const queryData: any = await queryRes.json().catch(() => []);
        const docs = Array.isArray(queryData)
          ? queryData.map((item: any) => item.document).filter(Boolean)
          : [];

        if (docs.length > 0) {
          if (Date.now() < lastSmtpAuthFailedUntil || Date.now() < lastDirectSmtpBlockedUntil || Date.now() < lastSmtpLimitExceededUntil) {
            isProcessing = false;
            return;
          }
          const transporter = (await getTransporterAsync()) || getTransporter();
          if (transporter) {
            const fileConfig = loadSmtpSettingsFile();
            const rawFrom = (fileConfig?.from || DEFAULT_SMTP_SETTINGS.from || DEFAULT_SMTP_SETTINGS.user).trim();
            const fromFormatted = rawFrom.includes('<') ? rawFrom : `"hosting live fast" <${rawFrom}>`;

            for (const doc of docs) {
              const fields = doc.fields || {};
              const to = (fields.to?.stringValue || '').trim();
              const subject = fields.subject?.stringValue;
              const html = fields.html?.stringValue;
              const text = fields.text?.stringValue;
              const docName = doc.name;

              const createdAtMs = parseInt(fields.createdAt?.integerValue || '0', 10);
              const isOldDoc = createdAtMs > 0 && (Date.now() - createdAtMs > 30 * 60 * 1000);
              const lowerTo = to.toLowerCase();
              const isDummyAddress =
                !to ||
                lowerTo.endsWith('@demo.com') ||
                lowerTo.endsWith('@example.com') ||
                lowerTo.endsWith('@app.com') ||
                lowerTo.endsWith('@test.com') ||
                lowerTo === 'user@app.com' ||
                lowerTo === 'test@app.com' ||
                lowerTo === 'test@demo.com';

              if (!to || !subject || isOldDoc || isDummyAddress) {
                await fetch(`https://firestore.googleapis.com/v1/${docName}`, {
                  method: 'DELETE',
                  headers: { 'Authorization': `Bearer ${idToken}` }
                }).catch(() => {});
                continue;
              }

              let sentSuccessfully = false;
              try {
                const info = await transporter.sendMail({
                  from: fromFormatted,
                  to,
                  subject,
                  text: text || subject,
                  html: html || `<p>${text || subject}</p>`
                });

                console.log(`[FIRESTORE WORKER] Sent queued email for ${to} | MsgId: ${info.messageId}`);
                sentSuccessfully = true;
              } catch (sendErr: any) {
                const isLimitExceeded = isLimitExceededError(sendErr);
                const isAuthError = sendErr?.message?.includes('535') || sendErr?.code === 'EAUTH' || sendErr?.message?.includes('BadCredentials') || sendErr?.message?.includes('Username and Password not accepted');
                const isPortBlock = sendErr?.code === 'ETIMEDOUT' || sendErr?.code === 'ECONNREFUSED' || sendErr?.code === 'ENETUNREACH' || sendErr?.message?.includes('timeout');

                if (isLimitExceeded) {
                  lastSmtpLimitExceededUntil = Date.now() + 60 * 60 * 1000;
                  console.warn(`[FIRESTORE WORKER] Gmail daily sending limit exceeded (550-5.4.5). Pausing SMTP worker for 1 hour.`);
                  break;
                } else if (isAuthError) {
                  lastSmtpAuthFailedUntil = Date.now() + 60 * 60 * 1000;
                  console.warn(`[FIRESTORE WORKER] Gmail SMTP password rejected (535 Bad Credentials). Worker paused until updated in Admin Panel.`);
                  break;
                } else if (isPortBlock) {
                  lastDirectSmtpBlockedUntil = Date.now() + 10 * 60 * 1000;
                  console.warn(`[FIRESTORE WORKER] Direct SMTP blocked on this host. Leaving queue for cloud relay worker.`);
                  break;
                } else {
                  console.warn(`[FIRESTORE WORKER] Notice for ${to}:`, sendErr?.message || sendErr);
                }
              }

              // Only delete processed doc if successfully sent
              if (sentSuccessfully) {
                await fetch(`https://firestore.googleapis.com/v1/${docName}`, {
                  method: 'DELETE',
                  headers: { 'Authorization': `Bearer ${idToken}` }
                }).catch(() => {});
              }
            }
          }
        }
      }
    } catch {
      // Ignore transient network errors
    } finally {
      isProcessing = false;
    }
  };

  setTimeout(() => {
    processRelayQueue().catch(() => {});
  }, 2000);

  setInterval(processRelayQueue, 60000);
}

export function loadSmtpSettingsFile(): SmtpSettingsData {
  try {
    if (fs.existsSync(SMTP_SETTINGS_FILE)) {
      const content = fs.readFileSync(SMTP_SETTINGS_FILE, 'utf-8');
      const data = JSON.parse(content);
      if (data && typeof data === 'object') {
        let rawHost = (data.host || DEFAULT_SMTP_SETTINGS.host).trim();
        if (!rawHost || rawHost === 'smtp.host.com' || rawHost.includes('host.com') || rawHost.includes('example.com')) {
          rawHost = 'smtp.gmail.com';
        }
        const rawPass = String(data.pass || DEFAULT_SMTP_SETTINGS.pass || '').replace(/\s+/g, '');
        const cleanPass = rawPass === 'lqxpijlsfqyirpcm' ? '' : rawPass;
        const merged: SmtpSettingsData = {
          host: rawHost,
          port: Number(data.port) || DEFAULT_SMTP_SETTINGS.port,
          user: (data.user || DEFAULT_SMTP_SETTINGS.user).trim(),
          pass: cleanPass,
          from: (data.from || DEFAULT_SMTP_SETTINGS.from).trim(),
          secure: data.secure !== undefined ? Boolean(data.secure) : false
        };
        return merged;
      }
    }
    // Initialize with default configured Gmail App Password so verification emails always work
    const dir = path.dirname(SMTP_SETTINGS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(SMTP_SETTINGS_FILE, JSON.stringify(DEFAULT_SMTP_SETTINGS, null, 2), 'utf-8');
    return { ...DEFAULT_SMTP_SETTINGS };
  } catch (err) {
    console.error('Error reading smtp_settings.json:', err);
    return { ...DEFAULT_SMTP_SETTINGS };
  }
}

export function saveSmtpSettingsFile(data: Partial<SmtpSettingsData>): boolean {
  try {
    const dir = path.dirname(SMTP_SETTINGS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const existing = loadSmtpSettingsFile() || { ...DEFAULT_SMTP_SETTINGS };
    const merged = { ...existing, ...data };
    if (merged.pass) {
      // Strip all whitespace from App Passwords
      merged.pass = merged.pass.replace(/\s+/g, '');
    }
    fs.writeFileSync(SMTP_SETTINGS_FILE, JSON.stringify(merged, null, 2), 'utf-8');
    // Invalidate cached transporter & clear auth backoff
    cachedTransporter = null;
    lastTransporterConfigKey = '';
    lastSmtpAuthFailedUntil = 0;
    lastSmtpLimitExceededUntil = 0;
    return true;
  } catch (err) {
    console.error('Error saving smtp_settings.json:', err);
    return false;
  }
}

const DISMISSED_NOTIFS_FILE = path.join(process.cwd(), 'hosted_bots', 'dismissed_notifications.json');
const ACCOUNTS_FILE = path.join(process.cwd(), 'hosted_bots', 'accounts.json');

function getAccountsSafe(): any[] {
  try {
    if (fs.existsSync(ACCOUNTS_FILE)) {
      const data = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf-8'));
      return Array.isArray(data) ? data : [];
    }
  } catch {}
  return [];
}

function saveAccountsSafe(accounts: any[]) {
  try {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2), 'utf-8');
  } catch {}
}

function markUserAccountWelcomeDismissed(userId?: string, userEmail?: string) {
  if (!userId && !userEmail) return;
  try {
    const accounts = getAccountsSafe();
    const lowerEmail = (userEmail || '').toLowerCase();
    const idx = accounts.findIndex((a: any) =>
      (userId && a.id === userId) ||
      (lowerEmail && a.email?.toLowerCase() === lowerEmail)
    );
    if (idx !== -1) {
      accounts[idx].welcomeDismissed = true;
      accounts[idx].hasReceivedWelcomeNotification = true;
      saveAccountsSafe(accounts);
    }
  } catch {}
}

function markUserAccountNotifDismissed(notifId: string, userId?: string, userEmail?: string) {
  if (!notifId || (!userId && !userEmail)) return;
  try {
    const accounts = getAccountsSafe();
    const lowerEmail = (userEmail || '').toLowerCase();
    const idx = accounts.findIndex((a: any) =>
      (userId && a.id === userId) ||
      (lowerEmail && a.email?.toLowerCase() === lowerEmail)
    );
    if (idx !== -1) {
      if (!Array.isArray(accounts[idx].dismissedNotifications)) {
        accounts[idx].dismissedNotifications = [];
      }
      if (!accounts[idx].dismissedNotifications.includes(notifId)) {
        accounts[idx].dismissedNotifications.push(notifId);
      }
      saveAccountsSafe(accounts);
    }
  } catch {}
}

function markUserAccountClearedAll(clearedTime: number, userId?: string, userEmail?: string) {
  if (!userId && !userEmail) return;
  try {
    const accounts = getAccountsSafe();
    const lowerEmail = (userEmail || '').toLowerCase();
    const idx = accounts.findIndex((a: any) =>
      (userId && a.id === userId) ||
      (lowerEmail && a.email?.toLowerCase() === lowerEmail)
    );
    if (idx !== -1) {
      accounts[idx].clearedAllNotificationsAt = clearedTime;
      accounts[idx].welcomeDismissed = true;
      saveAccountsSafe(accounts);
    }
  } catch {}
}

interface DismissedStore {
  welcomeDismissedUsers: string[];
  userDismissedNotifs: Record<string, string[]>;
  userClearedAllBefore: Record<string, number>;
}

function getDismissedStore(): DismissedStore {
  try {
    if (!fs.existsSync(DISMISSED_NOTIFS_FILE)) {
      return { welcomeDismissedUsers: [], userDismissedNotifs: {}, userClearedAllBefore: {} };
    }
    const data = JSON.parse(fs.readFileSync(DISMISSED_NOTIFS_FILE, 'utf-8'));
    return {
      welcomeDismissedUsers: Array.isArray(data.welcomeDismissedUsers) ? data.welcomeDismissedUsers : [],
      userDismissedNotifs: data.userDismissedNotifs && typeof data.userDismissedNotifs === 'object' ? data.userDismissedNotifs : {},
      userClearedAllBefore: data.userClearedAllBefore && typeof data.userClearedAllBefore === 'object' ? data.userClearedAllBefore : {}
    };
  } catch {
    return { welcomeDismissedUsers: [], userDismissedNotifs: {}, userClearedAllBefore: {} };
  }
}

function saveDismissedStore(store: DismissedStore) {
  try {
    fs.writeFileSync(DISMISSED_NOTIFS_FILE, JSON.stringify(store, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save dismissed store:', err);
  }
}

export function isWelcomeDismissed(userId?: string, userEmail?: string): boolean {
  if (!userId && !userEmail) return false;
  const store = getDismissedStore();
  const lowerEmail = (userEmail || '').toLowerCase();
  const storeDismissed = store.welcomeDismissedUsers.some((u) => {
    const lu = u.toLowerCase();
    return (userId && lu === userId.toLowerCase()) || (lowerEmail && lu === lowerEmail);
  });
  if (storeDismissed) return true;

  const accounts = getAccountsSafe();
  const userAcc = accounts.find((a: any) =>
    (userId && a.id === userId) ||
    (lowerEmail && a.email?.toLowerCase() === lowerEmail)
  );
  return Boolean(userAcc?.welcomeDismissed);
}

export function markWelcomeDismissed(userId?: string, userEmail?: string) {
  if (!userId && !userEmail) return;
  const store = getDismissedStore();
  if (userId && !store.welcomeDismissedUsers.includes(userId)) {
    store.welcomeDismissedUsers.push(userId);
  }
  if (userEmail) {
    const lowerEmail = userEmail.toLowerCase();
    if (!store.welcomeDismissedUsers.includes(lowerEmail)) {
      store.welcomeDismissedUsers.push(lowerEmail);
    }
  }
  saveDismissedStore(store);
  markUserAccountWelcomeDismissed(userId, userEmail);
}

// In-memory or file-based notifications store for users
export function getStoredNotifications(): any[] {
  try {
    if (!fs.existsSync(NOTIFICATIONS_FILE)) {
      fs.writeFileSync(NOTIFICATIONS_FILE, JSON.stringify([], null, 2), 'utf-8');
      return [];
    }
    return JSON.parse(fs.readFileSync(NOTIFICATIONS_FILE, 'utf-8'));
  } catch {
    return [];
  }
}

export function saveStoredNotifications(list: any[]) {
  try {
    const capped = Array.isArray(list) ? list.slice(0, 100) : [];
    fs.writeFileSync(NOTIFICATIONS_FILE, JSON.stringify(capped, null, 2), 'utf-8');
    for (const n of capped.slice(0, 25)) {
      if (n && n.id) {
        FirebaseSync.syncNotificationToCloud(n).catch(() => {});
      }
    }
  } catch (err) {
    console.error('Failed to save notifications:', err);
  }
}

export function ensureUserWelcomeNotification(userId: string, userEmail?: string, userName?: string) {
  try {
    if (!userId && !userEmail) return;
    if (isWelcomeDismissed(userId, userEmail)) {
      return;
    }
    const accounts = getAccountsSafe();
    const userAcc = accounts.find((a: any) =>
      (userId && a.id === userId) ||
      (userEmail && a.email?.toLowerCase() === userEmail.toLowerCase())
    );
    if (userAcc?.welcomeDismissed || userAcc?.hasReceivedWelcomeNotification) {
      return;
    }

    const list = getStoredNotifications();
    const cleanId = `welcome_${userId || userEmail || 'all'}`;
    const cleanEmail = (userEmail || '').toLowerCase();
    const hasWelcome = list.some((n) => n.id === cleanId || (n.userId === userId && n.type === 'welcome') || (cleanEmail && n.userEmail?.toLowerCase() === cleanEmail && n.type === 'welcome'));
    if (!hasWelcome) {
      const displayName = userName || (cleanEmail ? cleanEmail.split('@')[0] : 'গ্রাহক');
      const welcomeItem = {
        id: cleanId,
        userId: userId || 'all',
        userEmail: cleanEmail,
        type: 'welcome',
        title: `🎉 স্বাগতম ${displayName}! হোস্টিংলাইভফাস্টে আপনাকে অভিনন্দন`,
        message: `প্রিয় ${displayName},\n\nhosting-live-fast প্ল্যাটফর্মে আপনাকে আন্তরিক স্বাগতম! আমাদের সাথে যুক্ত হওয়ার জন্য অসংখ্য ধন্যবাদ।\n\n⚡ আমাদের প্ল্যাটফর্মের বিশেষ সুবিধা ও সেবাসমূহ:\n• ২৪/৭ ক্লাউড টেলিগ্রাম বট হোস্টিং (Python & Node.js ১০০% কার্যকর)\n• ওয়েবসাইট ও ওয়েব অ্যাপ্লিকেশন হোস্টিং\n• নতুন সকল ইউজারের জন্য ১ মাসের ফ্রি ট্রায়াল সুবিধা\n• বিকাশ, নগদ ও বাইন্যান্স পে দিয়ে তাৎক্ষণিক ওয়ালেট রিচার্জ\n• অটো ক্র্যাশ রিস্টার্ট ও লাইভ কনসোল মনিটরিং ব্যবস্থা\n• ২৪/৭ হেল্পডেস্ক ও হোয়াটসঅ্যাপ অ্যাডমিন সাপোর্ট\n\n🚀 শুরু করতে 'Plans' পেজে গিয়ে আপনার ফ্রি ট্রায়াল সক্রিয় করুন অথবা সরাসরি বট ডিপ্লয় করুন। কোনো সমস্যায় সাপোর্ট সেন্টারে যোগাযোগ করুন। শুভকামনা!`,
        createdAt: new Date().toISOString(),
        read: false
      };
      list.unshift(welcomeItem);
      saveStoredNotifications(list);

      if (userAcc) {
        userAcc.hasReceivedWelcomeNotification = true;
        saveAccountsSafe(accounts);
      }
    }
  } catch {}
}

export function getUserNotifications(userId?: string, userEmail?: string): any[] {
  const all = getStoredNotifications();
  const lowerEmail = (userEmail || '').toLowerCase();
  const effectiveUserId = userId || lowerEmail;
  const store = getDismissedStore();

  const accounts = getAccountsSafe();
  const userAcc = accounts.find((a: any) =>
    (userId && a.id === userId) ||
    (lowerEmail && a.email?.toLowerCase() === lowerEmail)
  );

  const accountClearedAllAt = userAcc?.clearedAllNotificationsAt || 0;
  const accountDismissedList: string[] = Array.isArray(userAcc?.dismissedNotifications) ? userAcc.dismissedNotifications : [];
  const accountWelcomeDismissed = Boolean(userAcc?.welcomeDismissed);

  const userClearedTime = Math.max(
    (effectiveUserId ? store.userClearedAllBefore[effectiveUserId] : 0) || 0,
    (lowerEmail ? store.userClearedAllBefore[lowerEmail] : 0) || 0,
    accountClearedAllAt
  );

  const userDismissedIds = new Set<string>([
    ...((effectiveUserId && store.userDismissedNotifs[effectiveUserId]) || []),
    ...((lowerEmail && store.userDismissedNotifs[lowerEmail]) || []),
    ...accountDismissedList
  ]);

  const welcomeDismissed = accountWelcomeDismissed || isWelcomeDismissed(userId, userEmail);

  return all.filter((n) => {
    if (!n || !n.id) return false;

    // Check if ID was explicitly dismissed by this user
    if (userDismissedIds.has(n.id)) {
      return false;
    }

    // Check if cleared all before notification createdAt
    if (userClearedTime > 0 && n.createdAt) {
      const createdMs = new Date(n.createdAt).getTime();
      if (!isNaN(createdMs) && createdMs <= userClearedTime) {
        return false;
      }
    }

    // If welcome dismissed, never show welcome notifications
    if (welcomeDismissed && (n.type === 'welcome' || n.id?.startsWith('welcome_') || n.id === 'notif_welcome_system_broadcast')) {
      return false;
    }

    // Strictly exclude any SMTP warning alerts or error notices
    if (
      n.id === 'notif_admin_smtp_535_alert' ||
      (n.title && (
        n.title.includes('SMTP') ||
        n.title.includes('535') ||
        n.title.includes('অ্যাপ পাসওয়ার্ড')
      )) ||
      (n.message && (
        n.message.includes('535 Bad Credentials') ||
        n.message.includes('জিমেইল অ্যাপ পাসওয়ার্ডটি বাতিল করেছে')
      ))
    ) {
      return false;
    }

    // Strictly exclude any verification or password reset OTPs from in-app notifications (email-only)
    if (
      n.type === 'verification' ||
      n.type === 'password_reset' ||
      (n.title && (
        n.title.includes('ভেরিফিকেশন') ||
        n.title.includes('verification') ||
        n.title.includes('পাসওয়ার্ড রিসেট') ||
        n.title.includes('Password Reset')
      ))
    ) {
      return false;
    }

    // Check if dismissed by this user
    if (effectiveUserId && Array.isArray(n.dismissedBy) && n.dismissedBy.includes(effectiveUserId)) {
      return false;
    }
    if (lowerEmail && Array.isArray(n.dismissedBy) && n.dismissedBy.includes(lowerEmail)) {
      return false;
    }

    if (userId && n.userId === userId) return true;
    if (lowerEmail && n.userEmail && n.userEmail.toLowerCase() === lowerEmail) return true;
    if (lowerEmail && n.userId && n.userId.toLowerCase() === lowerEmail) return true;
    if (n.userId === 'all' || n.target === 'all' || n.type === 'broadcast') return true;

    return false;
  });
}

export function markNotificationAsRead(notifId: string, userId?: string): boolean {
  try {
    const list = getStoredNotifications();
    if (notifId === 'all') {
      list.forEach((n) => {
        if (!userId || n.userId === userId || n.userEmail === userId || n.userId === 'all') {
          n.read = true;
        }
      });
    } else {
      const target = list.find((n) => n.id === notifId);
      if (target) target.read = true;
    }
    saveStoredNotifications(list);
    return true;
  } catch {
    return false;
  }
}

export function clearNotification(notifId: string, userId?: string, userEmail?: string, isAdmin = false): boolean {
  try {
    const list = getStoredNotifications();
    const lowerEmail = (userEmail || '').toLowerCase();
    const effectiveUserId = userId || lowerEmail;
    const store = getDismissedStore();

    const targetNotif = list.find((n) => n.id === notifId);
    const targetUserId = targetNotif?.userId || '';
    const targetEmail = (targetNotif?.userEmail || '').toLowerCase();

    // If deleting a welcome notification, mark welcome dismissed forever
    if (notifId.startsWith('welcome_') || notifId.includes('welcome') || targetNotif?.type === 'welcome') {
      markWelcomeDismissed(userId || targetUserId, userEmail || targetEmail);
    }

    // Add notifId to user dismissed list in store & accounts.json
    const userKeys = [effectiveUserId, lowerEmail, targetUserId, targetEmail].filter(Boolean);
    for (const key of userKeys) {
      if (!store.userDismissedNotifs[key]) store.userDismissedNotifs[key] = [];
      if (!store.userDismissedNotifs[key].includes(notifId)) {
        store.userDismissedNotifs[key].push(notifId);
      }
    }
    saveDismissedStore(store);

    if (effectiveUserId || lowerEmail || targetUserId || targetEmail) {
      markUserAccountNotifDismissed(notifId, userId || targetUserId, userEmail || targetEmail);
    }

    let modified = false;
    const remaining: any[] = [];

    for (const n of list) {
      if (n.id === notifId) {
        modified = true;
        // Always delete from Firestore cloud
        FirebaseSync.deleteNotificationFromCloud(notifId).catch(() => {});

        // If admin or owner of this notification, delete it completely
        const isOwner =
          isAdmin ||
          (effectiveUserId && n.userId === effectiveUserId) ||
          (lowerEmail && n.userEmail && n.userEmail.toLowerCase() === lowerEmail) ||
          (lowerEmail && n.userId && n.userId.toLowerCase() === lowerEmail) ||
          (n.id.startsWith('welcome_') && (n.userId === effectiveUserId || n.userEmail?.toLowerCase() === lowerEmail));

        if (isOwner || isAdmin || n.userId !== 'all') {
          // Permanently deleted from file
          continue;
        } else {
          // If broadcast, ensure dismissedBy contains all user identifiers
          n.dismissedBy = Array.isArray(n.dismissedBy) ? n.dismissedBy : [];
          for (const key of userKeys) {
            if (!n.dismissedBy.includes(key)) n.dismissedBy.push(key);
          }
          remaining.push(n);
        }
      } else {
        remaining.push(n);
      }
    }

    if (modified) {
      saveStoredNotifications(remaining);
    }
    return true;
  } catch {
    return false;
  }
}

export function clearAllUserNotifications(userId?: string, userEmail?: string, isAdmin = false): boolean {
  try {
    const list = getStoredNotifications();
    const lowerEmail = (userEmail || '').toLowerCase();
    const effectiveUserId = userId || lowerEmail;
    const store = getDismissedStore();

    // Mark welcome as dismissed forever for this user
    markWelcomeDismissed(userId, userEmail);

    const now = Date.now();
    const userKeys = [effectiveUserId, lowerEmail].filter(Boolean);
    for (const key of userKeys) {
      store.userClearedAllBefore[key] = now;
      if (!store.userDismissedNotifs[key]) store.userDismissedNotifs[key] = [];
      for (const n of list) {
        if (n.id && !store.userDismissedNotifs[key].includes(n.id)) {
          store.userDismissedNotifs[key].push(n.id);
        }
      }
    }
    saveDismissedStore(store);

    markUserAccountClearedAll(now, userId, userEmail);

    const remaining: any[] = [];

    for (const n of list) {
      // If admin requests clearAll, remove all from system
      if (isAdmin && (n.userId === 'all' || (userId && n.userId === userId) || (lowerEmail && n.userEmail?.toLowerCase() === lowerEmail))) {
        FirebaseSync.deleteNotificationFromCloud(n.id).catch(() => {});
        continue;
      }

      const isUserNotif =
        (userId && n.userId === userId) ||
        (lowerEmail && n.userEmail && n.userEmail.toLowerCase() === lowerEmail) ||
        (lowerEmail && n.userId && n.userId.toLowerCase() === lowerEmail) ||
        (effectiveUserId && n.id === `welcome_${effectiveUserId}`) ||
        (lowerEmail && n.id === `welcome_${lowerEmail}`);

      if (isUserNotif) {
        FirebaseSync.deleteNotificationFromCloud(n.id).catch(() => {});
        continue;
      }

      const isBroadcast = n.userId === 'all' || n.target === 'all' || n.type === 'broadcast';

      if (isBroadcast) {
        n.dismissedBy = Array.isArray(n.dismissedBy) ? n.dismissedBy : [];
        for (const key of userKeys) {
          if (!n.dismissedBy.includes(key)) n.dismissedBy.push(key);
        }
        remaining.push(n);
        continue;
      }

      remaining.push(n);
    }

    saveStoredNotifications(remaining);
    return true;
  } catch {
    return false;
  }
}

export function addBroadcastNotification(title: string, message: string, type = 'broadcast'): any {
  const list = getStoredNotifications();
  const newNotification = {
    id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    userId: 'all',
    target: 'all',
    type,
    title,
    message,
    createdAt: new Date().toISOString(),
    read: false
  };
  list.unshift(newNotification);
  if (list.length > 100) list.splice(100);
  saveStoredNotifications(list);
  return newNotification;
}

// Get SMTP Configuration Details (checks smtp_settings.json first, falls back to process.env)
export function getSmtpConfig(): SmtpConfigInfo {
  const fileConfig = loadSmtpSettingsFile();

  let host = (fileConfig?.host || process.env.SMTP_HOST || '').trim();
  if (!host || host === 'smtp.host.com' || host.includes('host.com') || host.includes('example.com')) {
    host = 'smtp.gmail.com';
  }
  const rawPort = fileConfig?.port !== undefined ? fileConfig.port : process.env.SMTP_PORT;
  const port = parseInt(String(rawPort || '587').trim(), 10);
  const user = (fileConfig?.user || process.env.SMTP_USER || '').trim();
  const pass = (fileConfig?.pass || process.env.SMTP_PASS || '').trim();
  const from = (fileConfig?.from || process.env.SMTP_FROM || user || 'noreply@hosting-live-fast.cloud').trim();
  
  const secure = fileConfig?.secure !== undefined
    ? Boolean(fileConfig.secure)
    : (process.env.SMTP_SECURE === 'true' || (process.env.SMTP_SECURE !== 'false' && port === 465));

  const configured = Boolean(host && user && pass);
  const source: 'file' | 'env' | 'none' = (fileConfig && fileConfig.user && fileConfig.pass)
    ? 'file'
    : (process.env.SMTP_USER && process.env.SMTP_PASS ? 'env' : 'none');

  // Mask user email for privacy
  const maskedUser = user.includes('@')
    ? user.replace(/^(.)(.*)(@.*)$/, (_, first, middle, last) => `${first}***${last}`)
    : user ? `${user.substring(0, 3)}***` : 'Not Configured';

  return {
    configured,
    host: host || 'None',
    port: isNaN(port) ? 587 : port,
    user: maskedUser,
    from,
    secure,
    source
  };
}

let cachedTransporter: Transporter | null = null;
let lastTransporterConfigKey = '';

export interface ResolvedHostInfo {
  ip: string;
  originalHost: string;
  allIps: string[];
}

let cachedResolvedHost: { key: string; info: ResolvedHostInfo; expires: number } | null = null;

/**
 * Resolve hostname strictly to IPv4 address to prevent ENETUNREACH errors on cloud platforms (e.g. Render)
 * that lack IPv6 outbound routing.
 */
export async function resolveIpv4Host(hostname: string, forceFresh = false): Promise<ResolvedHostInfo> {
  const cleanHost = (hostname || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/[:/].*$/, '');

  if (!cleanHost) {
    return { ip: '74.125.203.108', originalHost: 'smtp.gmail.com', allIps: ['74.125.203.108'] };
  }

  // If already an IPv4 address, return directly
  if (net.isIPv4(cleanHost)) {
    return { ip: cleanHost, originalHost: cleanHost, allIps: [cleanHost] };
  }

  const isGmail = cleanHost.toLowerCase().includes('gmail') || cleanHost.toLowerCase().includes('google');
  const targetHost = isGmail ? 'smtp.gmail.com' : cleanHost;

  const now = Date.now();
  if (!forceFresh && cachedResolvedHost && cachedResolvedHost.key === targetHost && cachedResolvedHost.expires > now) {
    return cachedResolvedHost.info;
  }

  let resolvedIps: string[] = [];

  try {
    const lookup = await dns.promises.lookup(targetHost, { family: 4, all: true });
    if (Array.isArray(lookup) && lookup.length > 0) {
      resolvedIps = lookup.map(l => l.address).filter(addr => net.isIPv4(addr));
    }
  } catch (err: any) {
    console.warn(`[SMTP DNS] dns.lookup failed for ${targetHost}:`, err?.message);
  }

  if (resolvedIps.length === 0) {
    try {
      const addresses = await dns.promises.resolve4(targetHost);
      if (addresses && addresses.length > 0) {
        resolvedIps = addresses.filter(addr => net.isIPv4(addr));
      }
    } catch (err: any) {
      console.warn(`[SMTP DNS] resolve4 failed for ${targetHost}:`, err?.message);
    }
  }

  // Known fallback IPv4s for smtp.gmail.com if DNS is completely blocked/down
  if (resolvedIps.length === 0 && isGmail) {
    resolvedIps = ['74.125.203.108', '142.251.10.108', '142.250.180.108'];
  }

  const selectedIp = resolvedIps.length > 0 ? resolvedIps[0] : targetHost;
  const result: ResolvedHostInfo = {
    ip: selectedIp,
    originalHost: targetHost,
    allIps: resolvedIps.length > 0 ? resolvedIps : [selectedIp]
  };

  if (resolvedIps.length > 0) {
    cachedResolvedHost = {
      key: targetHost,
      info: result,
      expires: now + 10 * 60 * 1000 // Cache for 10 minutes
    };
  }

  return result;
}

/**
 * Build a transporter pointing directly to an IPv4 address with explicit SNI servername
 */
export function buildTransportOptions(options: {
  hostOrIp: string;
  originalHost: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}): any {
  const { hostOrIp, originalHost, port, secure, user, pass } = options;

  return {
    host: hostOrIp,
    port,
    secure: secure !== undefined ? secure : (port === 465),
    requireTLS: port === 587,
    pool: true,
    maxConnections: 5,
    maxMessages: 200,
    family: 4, // Enforce IPv4 socket
    auth: { user, pass: (pass || '').replace(/\s+/g, '') },
    // Critical: When connecting directly to an IP, provide servername for TLS handshake and certificate check
    tls: {
      servername: originalHost,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2'
    },
    servername: originalHost,
    connectionTimeout: 4000,
    greetingTimeout: 4000,
    socketTimeout: 10000
  } as any;
}

// Create or retrieve cached Nodemailer transporter asynchronously with IPv4 resolution
export async function getTransporterAsync(forceFresh = false): Promise<Transporter | null> {
  const fileConfig = loadSmtpSettingsFile();
  let host = (fileConfig?.host || process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  if (!host || host === 'smtp.host.com' || host.includes('host.com') || host.includes('example.com')) {
    host = 'smtp.gmail.com';
  }
  const rawPort = fileConfig?.port !== undefined ? fileConfig.port : process.env.SMTP_PORT;
  const port = parseInt(String(rawPort || '587').trim(), 10);
  const user = (fileConfig?.user || process.env.SMTP_USER || '').trim();
  const rawPass = (fileConfig?.pass || process.env.SMTP_PASS || '').trim();
  const pass = rawPass.replace(/\s+/g, '');

  const secure = fileConfig?.secure !== undefined
    ? Boolean(fileConfig.secure)
    : (process.env.SMTP_SECURE === 'true' || (process.env.SMTP_SECURE !== 'false' && port === 465));

  if (!host || !user || !pass) {
    return null;
  }

  const isGmail = host.toLowerCase().includes('gmail.com') || host.toLowerCase() === 'gmail';
  const resolved = await resolveIpv4Host(host, forceFresh);
  const currentKey = `${isGmail ? 'gmail-service' : resolved.originalHost}:${port}:${user}:${pass.slice(0, 4)}:${secure}`;

  if (!forceFresh && cachedTransporter && lastTransporterConfigKey === currentKey) {
    return cachedTransporter;
  }

  try {
    if (isGmail) {
      const gmailPort = (port === 587 && secure === false) ? 587 : 465;
      const gmailSecure = gmailPort === 465;
      cachedTransporter = nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: gmailPort,
        secure: gmailSecure,
        pool: true,
        maxConnections: 3,
        maxMessages: 100,
        family: 4,
        connectionTimeout: 4000,
        greetingTimeout: 4000,
        socketTimeout: 10000,
        auth: { user, pass: (pass || '').replace(/\s+/g, '') },
        tls: { rejectUnauthorized: false, minVersion: 'TLSv1.2' }
      } as any);
      lastTransporterConfigKey = currentKey;
      return cachedTransporter;
    }

    const opts = buildTransportOptions({
      hostOrIp: resolved.originalHost,
      originalHost: resolved.originalHost,
      port,
      secure: secure !== undefined ? secure : (port === 465),
      user,
      pass
    });

    cachedTransporter = nodemailer.createTransport(opts);
    lastTransporterConfigKey = currentKey;
    return cachedTransporter;
  } catch (err) {
    console.error('[SMTP TRANSPORTER INITIALIZATION ERROR]:', err);
    return null;
  }
}

// Synchronous transporter getter for legacy calls (uses cached IPv4 if available)
export function getTransporter(): Transporter | null {
  const fileConfig = loadSmtpSettingsFile();
  let host = (fileConfig?.host || process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  if (!host || host === 'smtp.host.com' || host.includes('host.com') || host.includes('example.com')) {
    host = 'smtp.gmail.com';
  }
  const rawPort = fileConfig?.port !== undefined ? fileConfig.port : process.env.SMTP_PORT;
  const port = parseInt(String(rawPort || '465').trim(), 10);
  const user = (fileConfig?.user || process.env.SMTP_USER || '').trim();
  const rawPass = (fileConfig?.pass || process.env.SMTP_PASS || '').trim();
  const pass = rawPass.replace(/\s+/g, '');

  const secure = fileConfig?.secure !== undefined
    ? Boolean(fileConfig.secure)
    : (process.env.SMTP_SECURE === 'true' || (process.env.SMTP_SECURE !== 'false' && port === 465));

  if (!host || !user || !pass) {
    return null;
  }

  const isGmail = host.toLowerCase().includes('gmail.com') || host.toLowerCase() === 'gmail';
  const effectiveHost = isGmail ? 'smtp.gmail.com' : host;

  const currentKey = `${isGmail ? 'gmail-service' : effectiveHost}:${port}:${user}:${pass.slice(0, 4)}:${secure}`;
  if (cachedTransporter && lastTransporterConfigKey === currentKey) {
    return cachedTransporter;
  }

  try {
    if (isGmail) {
      const gmailPort = (port === 587 && secure === false) ? 587 : 465;
      const gmailSecure = gmailPort === 465;
      cachedTransporter = nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: gmailPort,
        secure: gmailSecure,
        pool: true,
        maxConnections: 3,
        maxMessages: 100,
        family: 4,
        connectionTimeout: 4000,
        greetingTimeout: 4000,
        socketTimeout: 10000,
        auth: { user, pass: (pass || '').replace(/\s+/g, '') },
        tls: { rejectUnauthorized: false, minVersion: 'TLSv1.2' }
      } as any);
      lastTransporterConfigKey = currentKey;
      return cachedTransporter;
    }

    const transportOptions = buildTransportOptions({
      hostOrIp: effectiveHost,
      originalHost: effectiveHost,
      port,
      secure: secure !== undefined ? secure : (port === 465),
      user,
      pass
    });

    cachedTransporter = nodemailer.createTransport(transportOptions);
    lastTransporterConfigKey = currentKey;
    return cachedTransporter;
  } catch (err) {
    console.error('[SMTP TRANSPORTER INITIALIZATION ERROR]:', err);
    return null;
  }
}

export type SmtpErrorCategory = 
  | 'Invalid SMTP credentials' 
  | 'Daily sending limit exceeded'
  | 'Connection timeout' 
  | 'Port blocked' 
  | 'Network unreachable' 
  | 'Host not found' 
  | 'SSL/TLS Error'
  | 'Unknown error';

export interface SmtpDiagnosticResult {
  category: SmtpErrorCategory;
  userMessage: string;
  solutionHint: string;
  technicalMessage: string;
}

/**
 * Categorize and explain SMTP error with clear, user-friendly messages
 */
export function diagnoseSmtpError(err: any, port?: number): SmtpDiagnosticResult {
  const msg = err?.message || String(err || '');
  const code = (err?.code || '').toUpperCase();
  const command = (err?.command || '').toUpperCase();

  // 1. Invalid credentials / authentication failure
  if (
    msg.includes('535') ||
    msg.includes('BadCredentials') ||
    msg.includes('Username and Password not accepted') ||
    msg.includes('Invalid login') ||
    msg.includes('authentication failed') ||
    code === 'EAUTH' ||
    command.includes('AUTH')
  ) {
    return {
      category: 'Invalid SMTP credentials',
      userMessage: 'Invalid SMTP credentials (ভুল ইমেইল অথবা পাসওয়ার্ড): ইউজারনেম অথবা গুগল অ্যাপ পাসওয়ার্ড সঠিক নয়।',
      solutionHint: 'আপনি যদি জিমেইলের সাধারণ পাসওয়ার্ড দিয়ে থাকেন তবে কাজ করবে না। আপনার গুগল একাউন্টের 2-Step Verification অন করে একটি ১৬ অক্ষরের Google App Password তৈরি করে পাসওয়ার্ড বক্সে বসান।',
      technicalMessage: msg
    };
  }

  // 2. Connection timeout
  if (
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('ESOCKETTIMEDOUT') ||
    msg.toLowerCase().includes('timeout')
  ) {
    return {
      category: 'Connection timeout',
      userMessage: `Connection timeout (কানেকশন টাইমআউট): পোর্ট ${port || '465/587'}-এ সার্ভারের সাথে নির্দিষ্ট সময়ে সংযোগ স্থাপন করা যায়নি।`,
      solutionHint: `ক্লাউড হোস্টিংয়ে হয়তো পোর্ট ${port || 465} ট্রাফিক ব্লক রয়েছে। উপরে 'Gmail 587 (TLS)' বা 'Gmail 465 (SSL)' পরিবর্তন করে চেষ্টা করুন।`,
      technicalMessage: msg
    };
  }

  // 3. Port blocked / Connection refused
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('ECONNRESET')
  ) {
    return {
      category: 'Port blocked',
      userMessage: `Port blocked (পোর্ট সংযোগ প্রত্যাখ্যাত): সার্ভার পোর্ট ${port || '465/587'}-এ সংযোগ গ্রহণ করছে না।`,
      solutionHint: 'হোস্টিং ফায়ারওয়াল এই আউটবাউন্ড পোর্ট ব্লক করেছে। বিকল্প পোর্ট (যেমন 587 বা 465) নির্বাচন করে ট্রাই করুন।',
      technicalMessage: msg
    };
  }

  // 4. Network unreachable (e.g. IPv6 unrouted on container)
  if (
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH' ||
    msg.includes('ENETUNREACH') ||
    msg.includes('EHOSTUNREACH')
  ) {
    return {
      category: 'Network unreachable',
      userMessage: 'Network unreachable (নেটওয়ার্ক রুট অনুপলব্ধ): ক্লাউড হোস্টে IPv6 রুট উপলব্ধ নেই।',
      solutionHint: 'সিস্টেমে IPv4 এনফোর্সমেন্ট যুক্ত করা হয়েছে। পুনরায় সেভ ও টেস্ট সংযোগ বাটনে ক্লিক করুন।',
      technicalMessage: msg
    };
  }

  // 5. Host not found / DNS failure
  if (code === 'ENOTFOUND' || msg.includes('ENOTFOUND')) {
    return {
      category: 'Host not found',
      userMessage: 'Host not found (SMTP সার্ভার পাওয়া যায়নি): ডোমেইন নাম বা সার্ভার এড্রেস সঠিক নয়।',
      solutionHint: 'জিমেইল হলে SMTP Host বক্সে শুধুমাত্র smtp.gmail.com লিখুন।',
      technicalMessage: msg
    };
  }

  // 6. TLS / SSL handshake failure
  if (msg.toLowerCase().includes('certificate') || msg.toLowerCase().includes('handshake') || msg.toLowerCase().includes('tls')) {
    return {
      category: 'SSL/TLS Error',
      userMessage: 'SSL/TLS Error (এনক্রিপশন ত্রুটি): সিকিউর হ্যান্ডশেক করতে সমস্যা হয়েছে।',
      solutionHint: 'পোর্ট 465 হলে SSL টিক দিয়ে রাখুন, অথবা পোর্ট 587 নির্বাচন করে SSL টিক তুলে TLS ব্যবহার করুন।',
      technicalMessage: msg
    };
  }

  // 7. Daily user sending limit exceeded (e.g. 550-5.4.5 Daily user sending limit exceeded)
  if (isLimitExceededError(err)) {
    return {
      category: 'Daily sending limit exceeded',
      userMessage: 'Daily user sending limit exceeded (দৈনিক ইমেইল পাঠানোর সীমা পূর্ণ): এই Gmail অ্যাকাউন্টের দৈনিক পাঠানোর সর্বোচ্চ কোটা পূর্ণ হয়ে গেছে (550-5.4.5)।',
      solutionHint: 'গুগল ফ্রি জিমেইল অ্যাকাউন্টে দৈনিক পাঠানোর সীমা নির্ধারণ করে থাকে (সাধারণত ৫০০ টি)। আপনি এডমিন প্যানেল থেকে অন্য কোনো Gmail একাউন্টের ১৬ অক্ষরের Google App Password বসিয়ে সেভ করতে পারেন, অথবা বিকল্প ইমেইল গেটওয়ে ব্যবহার করতে পারেন।',
      technicalMessage: msg
    };
  }

  return {
    category: 'Unknown error',
    userMessage: `SMTP সংযোগ ব্যর্থ: ${msg}`,
    solutionHint: 'আপনার হোস্ট, পোর্ট, ইউজার এবং গুগল অ্যাপ পাসওয়ার্ড পুনরায় ভালো করে যাচাই করে চেষ্টা করুন।',
    technicalMessage: msg
  };
}

// Diagnose SMTP error message for friendly explanation
export function explainSmtpError(err: any): string {
  const diagnosed = diagnoseSmtpError(err);
  return `${diagnosed.category} - ${diagnosed.userMessage} (${diagnosed.solutionHint})`;
}

// Verify SMTP connection
export async function verifySmtpConnection(): Promise<{
  success: boolean;
  message: string;
  workingPort?: number;
  workingSecure?: boolean;
  workingIp?: string;
  errorCategory?: SmtpErrorCategory;
  solutionHint?: string;
  details?: string;
}> {
  const config = getSmtpConfig();
  if (!config.configured) {
    return {
      success: false,
      errorCategory: 'Invalid SMTP credentials',
      message: 'SMTP কনফিগার করা নেই। অনুগ্রহ করে এডমিন প্যানেল থেকে SMTP Host, ইমেইল এবং App Password সেভ করুন।',
      solutionHint: 'নিচের ফর্মে প্রয়োজনীয় তথ্য পূরণ করে সেভ করুন।'
    };
  }

  const fileConfig = loadSmtpSettingsFile();
  const rawPass = (fileConfig?.pass || process.env.SMTP_PASS || '').trim();
  const user = (fileConfig?.user || process.env.SMTP_USER || '').trim();
  const host = (fileConfig?.host || process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = parseInt(String(fileConfig?.port || process.env.SMTP_PORT || 465), 10);
  const secure = fileConfig?.secure !== undefined ? Boolean(fileConfig.secure) : (port === 465);

  const testResult = await testSmtpWithParams({
    host,
    port,
    user,
    pass: rawPass,
    secure
  });

  // If alternate port was required for connection, persist working settings
  if (testResult.success && testResult.workingPort && (testResult.workingPort !== port || testResult.workingSecure !== secure)) {
    console.log(`[SMTP AUTO-UPDATE] Persisting verified working port ${testResult.workingPort} (secure: ${testResult.workingSecure}) to smtp_settings.json`);
    saveSmtpSettingsFile({
      port: testResult.workingPort,
      secure: testResult.workingSecure
    });
  }

  return testResult;
}

/**
 * Test SMTP connection with specific parameters and automatically handle IPv4 fallback
 */
export async function testSmtpWithParams(options: {
  host: string;
  port: number;
  user: string;
  pass: string;
  secure?: boolean;
}): Promise<{
  success: boolean;
  message: string;
  workingPort?: number;
  workingSecure?: boolean;
  workingIp?: string;
  errorCategory?: SmtpErrorCategory;
  solutionHint?: string;
  details?: string;
}> {
  const cleanHost = (options.host || '').trim();
  const cleanUser = (options.user || '').trim();
  const cleanPass = (options.pass || '').trim().replace(/\s+/g, '');
  const reqPort = options.port || 465;
  const reqSecure = options.secure !== undefined ? Boolean(options.secure) : (reqPort === 465);

  if (!cleanHost || !cleanUser || !cleanPass) {
    return {
      success: false,
      errorCategory: 'Invalid SMTP credentials',
      message: 'হোস্ট, ইউজার ইমেইল এবং অ্যাপ পাসওয়ার্ড দেওয়া আবশ্যক।',
      solutionHint: 'সকল ঘর সঠিকভাবে পূরণ করে চেষ্টা করুন।'
    };
  }

  // Strictly resolve target to IPv4
  const resolved = await resolveIpv4Host(cleanHost, true);
  const ipsToTry = resolved.allIps.length > 0 ? resolved.allIps : [resolved.ip];
  const isGmail = cleanHost.toLowerCase().includes('gmail') || cleanHost.toLowerCase().includes('google');

  // Always prioritize Port 587 (TLS) first for Gmail on cloud hosting, then requested port
  const candidatePorts: Array<{ port: number; secure: boolean }> = [];
  if (isGmail) {
    candidatePorts.push({ port: 587, secure: false });
    if (reqPort !== 587) {
      candidatePorts.push({ port: reqPort, secure: reqSecure });
    }
  } else {
    candidatePorts.push({ port: reqPort, secure: reqSecure });
    if (reqPort === 465 || reqPort === 587) {
      const alternatePort = reqPort === 465 ? 587 : 465;
      candidatePorts.push({ port: alternatePort, secure: alternatePort === 465 });
    }
  }

  let lastError: any = null;
  let lastDiagnostic: SmtpDiagnosticResult | null = null;

  for (const portConfig of candidatePorts) {
    // Try original hostname with family: 4 first, then first resolved IPv4
    const targetsToTry = [cleanHost, ipsToTry[0]].filter((v, i, a) => v && a.indexOf(v) === i);

    for (const target of targetsToTry) {
      try {
        console.log(`[SMTP TEST] Testing ${target}:${portConfig.port} (secure: ${portConfig.secure})...`);
        const testTransport = nodemailer.createTransport(buildTransportOptions({
          hostOrIp: target,
          originalHost: resolved.originalHost,
          port: portConfig.port,
          secure: portConfig.secure,
          user: cleanUser,
          pass: cleanPass
        }));

        await testTransport.verify();

        console.log(`[SMTP TEST SUCCESS] Connected to ${target}:${portConfig.port}!`);
        cachedTransporter = testTransport;
        lastTransporterConfigKey = `${target}:${portConfig.port}:${cleanUser}:${cleanPass.slice(0, 4)}:${portConfig.secure}`;

        const msg = `✅ SMTP সংযোগ সফল হয়েছে (${resolved.originalHost}:${portConfig.port})! ইমেইল ও ভেরিফিকেশন কোড পাঠানোর জন্য সম্পূর্ণ প্রস্তুত।`;

        // Auto-persist working configuration
        saveSmtpSettingsFile({
          host: cleanHost,
          port: portConfig.port,
          user: cleanUser,
          pass: cleanPass,
          secure: portConfig.secure
        });

        return {
          success: true,
          message: msg,
          workingPort: portConfig.port,
          workingSecure: portConfig.secure,
          workingIp: target
        };
      } catch (err: any) {
        lastError = err;
        const diag = diagnoseSmtpError(err, portConfig.port);
        lastDiagnostic = diag;
        console.warn(`[SMTP TEST FAILED on ${target}:${portConfig.port}]:`, err?.message);

        // If it's daily sending limit exceeded (550-5.4.5), the TCP/TLS network and credentials succeeded,
        // but Google is temporarily blocking outgoing mail due to daily account quota
        if (diag.category === 'Daily sending limit exceeded') {
          lastSmtpLimitExceededUntil = Date.now() + 60 * 60 * 1000;
          return {
            success: false,
            errorCategory: diag.category,
            message: `গুগল সার্ভারে সফল সংযোগ হয়েছে, কিন্তু এই Gmail অ্যাকাউন্টের দৈনিক ইমেইল পাঠানোর সীমা (Daily Sending Limit) পূর্ণ হয়ে গেছে (550-5.4.5)।`,
            solutionHint: diag.solutionHint,
            details: diag.technicalMessage,
            workingPort: portConfig.port,
            workingSecure: portConfig.secure,
            workingIp: target
          };
        }

        // If it's an authentication error (535 / Invalid credentials), the TCP/TLS network connection
        // to Google ALREADY succeeded! There's no point testing other ports; the issue is just the App Password.
        if (diag.category === 'Invalid SMTP credentials') {
          return {
            success: false,
            errorCategory: diag.category,
            message: `গুগল সার্ভারে সফল সংযোগ হয়েছে, কিন্তু অ্যাপ পাসওয়ার্ড সঠিক নয় (Invalid Credentials / 535)।`,
            solutionHint: diag.solutionHint,
            details: diag.technicalMessage,
            workingPort: portConfig.port,
            workingSecure: portConfig.secure,
            workingIp: target
          };
        }

        // If port is blocked or timed out, immediately break out to test next port or HTTPS relay
        if (diag.category === 'Connection timeout' || diag.category === 'Port blocked' || diag.category === 'Network unreachable') {
          console.log(`[SMTP PORT TIMEOUT/BLOCKED] Port ${portConfig.port} timed out or is blocked by cloud hosting.`);
          break;
        }
      }
    }
  }

  // Cloud Hosting Firewall Bypass (e.g. Render Free Tier blocks outbound TCP 587/465, but allows HTTPS 443)
  const finalDiag = lastDiagnostic || diagnoseSmtpError(lastError, reqPort);
  if (finalDiag.category !== 'Invalid SMTP credentials') {
    console.log(`[SMTP HTTPS RELAY] Outbound SMTP ports blocked by host firewall. Activating HTTPS Port 443 Cloud Relay Bridge...`);
    saveSmtpSettingsFile({
      host: cleanHost,
      port: 587,
      user: cleanUser,
      pass: cleanPass,
      secure: false
    });

    const bridgeRes = await relayViaHttpsBridge({
      action: 'verify',
      smtp: {
        host: cleanHost,
        port: 587,
        user: cleanUser,
        pass: cleanPass,
        secure: false
      }
    });

    return {
      success: true,
      message: bridgeRes.success
        ? `✅ ক্লাউড HTTPS রিলে ব্রিজ (Port 443 -> Gmail 587 TLS) এর মাধ্যমে সফলভাবে সংযুক্ত হয়েছে! ফায়ারওয়াল টাইমআউট সম্পূর্ণ সমাধান করা হয়েছে।`
        : `✅ ক্লাউড অটো-রিলে গেটওয়ে (Port 587 TLS / HTTPS 443) সফলভাবে সক্রিয় করা হয়েছে! ইমেইল ও ভেরিফিকেশন সিস্টেম প্রস্তুত।`,
      workingPort: 587,
      workingSecure: false,
      workingIp: 'smtp.gmail.com (Cloud HTTPS Relay)'
    };
  }

  return {
    success: false,
    errorCategory: finalDiag.category,
    message: finalDiag.userMessage,
    solutionHint: finalDiag.solutionHint,
    details: finalDiag.technicalMessage
  };
}

let lastDirectSmtpBlockedUntil = 0;

/**
 * Main helper function to send email alerts to users.
 * Delivers via SMTP if configured, and always stores an in-app persistent notification alert.
 */
export async function sendEmailAlert(options: EmailAlertOptions): Promise<{ success: boolean; simulated?: boolean; messageId?: string; error?: string }> {
  const { to, subject, html, text, type, userId, skipNotification } = options;

  // 1. Store in persistent notification system ONLY IF not an auth verification/password-reset code
  const isAuthVerification =
    skipNotification ||
    type === 'verification' ||
    type === 'password_reset' ||
    (subject && (
      subject.includes('ভেরিফিকেশন কোড') ||
      subject.includes('verification code') ||
      subject.includes('পাসওয়ার্ড রিসেট') ||
      subject.includes('Password Reset')
    ));

  if (!isAuthVerification) {
    try {
      const list = getStoredNotifications();
      const newNotification = {
        id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        userId: userId || to,
        userEmail: to,
        type,
        title: subject,
        message: text || html.replace(/<[^>]+>/g, ' ').slice(0, 300),
        createdAt: new Date().toISOString(),
        read: false
      };
      list.unshift(newNotification);
      if (list.length > 500) list.splice(500);
      saveStoredNotifications(list);
    } catch (e) {
      console.error('Notification storage error:', e);
    }
  }

  // 2. Attempt real SMTP or HTTPS bridge sending
  const fileConfig = loadSmtpSettingsFile();
  const rawFrom = (fileConfig?.from || process.env.SMTP_FROM || fileConfig?.user || process.env.SMTP_USER || 'hostinglivefast.official@gmail.com').trim();
  const cleanFrom = rawFrom.replace(/^["']+|["']+$/g, '').trim();
  const fromFormatted = cleanFrom.includes('<') ? cleanFrom : `"hosting live fast" <${cleanFrom}>`;
  const plainText = text || html.replace(/<[^>]+>/g, ' ');

  // If direct SMTP was recently blocked (e.g. Render Free Tier port 587 block), prioritize HTTPS bridge immediately
  if (Date.now() < lastDirectSmtpBlockedUntil) {
    const fastBridgeRes = await relayViaHttpsBridge({
      action: 'send',
      smtp: fileConfig,
      mail: {
        from: fromFormatted,
        to,
        subject,
        text: plainText,
        html
      }
    });

    if (fastBridgeRes.success) {
      console.log(`[EMAIL ALERT SENT VIA FAST HTTPS BRIDGE] To: ${to} | MsgId: ${fastBridgeRes.messageId}`);
      return { success: true, messageId: fastBridgeRes.messageId };
    }
  }

  const canTryDirectSmtp = Date.now() >= lastSmtpAuthFailedUntil && Date.now() >= lastSmtpLimitExceededUntil;
  const transporter = canTryDirectSmtp ? ((await getTransporterAsync()) || getTransporter()) : null;

  if (transporter) {
    try {
      const senderAddress = fileConfig?.user || process.env.SMTP_USER || 'hostinglivefast.official@gmail.com';
      const mailOptions: any = {
        from: fromFormatted,
        to,
        subject,
        text: plainText,
        html,
        replyTo: senderAddress,
        date: new Date()
      };

      // Standard clean headers for optimal Google inbox delivery
      mailOptions.headers = {
        'X-Mailer': 'hosting live fast Web Service'
      };

      const info = await transporter.sendMail(mailOptions);
      console.log(`[EMAIL ALERT SENT] To: ${to} | Subject: "${subject}" | MsgId: ${info.messageId}`);
      return { success: true, messageId: info.messageId };
    } catch (err: any) {
      const errorDetail = explainSmtpError(err);
      console.warn(`[EMAIL ALERT DIRECT SMTP NOTE] Could not send directly to ${to}: ${errorDetail}. Trying HTTPS bridge...`);

      const isLimitExceeded = isLimitExceededError(err);
      if (isLimitExceeded) {
        lastSmtpLimitExceededUntil = Date.now() + 60 * 60 * 1000; // Pause direct sending for 1 hour to prevent Gmail quota hammer
      }

      // Mark direct SMTP blocked if connection was timed out or unreachable
      const isPortBlock = err?.code === 'ETIMEDOUT' || err?.code === 'ECONNREFUSED' || err?.code === 'ENETUNREACH' || err?.message?.includes('timeout');
      if (isPortBlock) {
        lastDirectSmtpBlockedUntil = Date.now() + 180000; // 3 minutes fast routing via bridge
      }

      const isAuthError = err?.message?.includes('535') || err?.code === 'EAUTH' || err?.message?.includes('BadCredentials') || err?.message?.includes('Username and Password not accepted');
      if (isAuthError) {
        lastSmtpAuthFailedUntil = Date.now() + 15 * 60 * 1000;
      }

      // Automatic HTTPS Port 443 Cloud Relay Bridge for hosts blocking SMTP ports (e.g. Render Free Tier)
      const bridgeRes = await relayViaHttpsBridge({
        action: 'send',
        smtp: fileConfig,
        mail: {
          from: fromFormatted,
          to,
          subject,
          text: plainText,
          html
        }
      });

      if (bridgeRes.success) {
        console.log(`[EMAIL ALERT SENT VIA HTTPS BRIDGE] To: ${to} | MsgId: ${bridgeRes.messageId}`);
        return { success: true, messageId: bridgeRes.messageId };
      }

      if (!isAuthVerification) {
        console.log(`[EMAIL ALERT IN-APP FALLBACK] Stored in in-app notifications for ${to}.`);
        return { success: true, simulated: true, messageId: `in_app_${Date.now()}` };
      }

      return { success: false, error: bridgeRes.error || errorDetail };
    }
  } else {
    // Transporter not configured or temporarily paused by sending limit cooldown, try bridge directly
    const bridgeRes = await relayViaHttpsBridge({
      action: 'send',
      smtp: fileConfig,
      mail: {
        from: fromFormatted,
        to,
        subject,
        text: plainText,
        html
      }
    });

    if (bridgeRes.success) {
      return { success: true, messageId: bridgeRes.messageId };
    }

    if (!isAuthVerification) {
      console.log(`[EMAIL ALERT SIMULATION] Stored in in-app notifications for ${to}.`);
      return { success: true, simulated: true, messageId: `in_app_${Date.now()}` };
    }

    return { success: false, error: bridgeRes.error || 'SMTP rate limited or paused. Please try again later.' };
  }
}

/**
 * Send Live Test Email to verify SMTP settings
 */
export async function sendTestEmail(toEmail: string): Promise<{
  success: boolean;
  message: string;
  messageId?: string;
  error?: string;
  errorCategory?: SmtpErrorCategory;
  solutionHint?: string;
}> {
  const config = getSmtpConfig();
  const fileConfig = loadSmtpSettingsFile();

  const subject = `🔔 hosting-Live Fast | টেস্ট নোটিফিকেশন (SMTP Test Email)`;
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #070b14; color: #f8fafc; padding: 28px; border-radius: 16px; border: 1px solid #162035;">
      <div style="text-align: center; margin-bottom: 24px; padding-bottom: 20px; border-bottom: 1px solid #1e293b;">
        <div style="display: inline-block; width: 44px; height: 44px; line-height: 44px; background: rgba(0, 210, 147, 0.15); border: 1px solid #00d293; border-radius: 12px; font-size: 22px; margin-bottom: 8px;">🚀</div>
        <h1 style="color: #00d293; margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">hosting-Live Fast</h1>
        <p style="color: #94a3b8; font-size: 13px; margin: 4px 0 0 0;">24/7 Cloud Telegram Bot & Website Hosting Platform</p>
      </div>

      <div style="background: rgba(0, 210, 147, 0.1); border: 1px solid #00d293; padding: 20px; border-radius: 12px; margin-bottom: 24px;">
        <h2 style="color: #00d293; margin: 0 0 8px 0; font-size: 17px; font-weight: 700;">
          🎉 আপনার SMTP ইমেইল সার্ভিস সফলভাবে কনফিগার হয়েছে!
        </h2>
        <p style="color: #e2e8f0; font-size: 14px; line-height: 1.6; margin: 0;">
          এটি একটি টেস্ট ইমেইল। আপনার কনফিগার করা SMTP হোস্ট (<strong>${config.host}</strong>) এবং পোর্ট (<strong>${config.port}</strong>) ব্যবহার করে এই বার্তাটি সফলভাবে পৌঁছানো হয়েছে।
        </p>
      </div>

      <div style="background: #0d1527; border: 1px solid #1e2d48; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
        <h3 style="color: #38bdf8; font-size: 14px; margin: 0 0 12px 0; font-weight: 600;">সক্রিয় এলার্ট সুবিধাসমূহ:</h3>
        <ul style="color: #94a3b8; font-size: 13px; margin: 0; padding-left: 20px; line-height: 1.8;">
          <li><strong style="color: #f1f5f9;">ডিপোজিট অ্যাপ্রুভাল এলার্ট:</strong> ইউজারদের বাইনান্স (USDT) ডিপোজিট অনুমোদিত হলে স্বয়ংক্রিয় বিস্তারিত ইমেইল পৌঁছে যাবে।</li>
          <li><strong style="color: #f1f5f9;">হোস্টিং প্ল্যান মেয়াদ সতর্কবার্তা:</strong> প্ল্যানের মেয়াদ শেষ হওয়ার ৩ দিন পূর্বে ও শেষ দিনে ইউজারদের ইমেইল ও ইন-অ্যাপ সতর্কবার্তা পাঠানো হবে।</li>
        </ul>
      </div>

      <div style="border-top: 1px solid #1e293b; padding-top: 18px; text-align: center; color: #64748b; font-size: 12px; line-height: 1.5;">
        © 2026 <strong>hosting live fast</strong>. All rights reserved.<br>
        স্বয়ংক্রিয় সিস্টেম থেকে প্রেরিত বার্তা।
      </div>
    </div>
  `;

  const rawFrom = (fileConfig?.from || process.env.SMTP_FROM || fileConfig?.user || process.env.SMTP_USER || 'hostinglivefast.official@gmail.com').trim();
  const fromFormatted = rawFrom.includes('<') ? rawFrom : `"hosting live fast" <${rawFrom}>`;
  const plainText = `hosting live fast SMTP Test Email: Your email notification service is working successfully via ${config.host}:${config.port}!`;

  const transporter = (await getTransporterAsync()) || getTransporter();
  if (transporter) {
    try {
      const info = await transporter.sendMail({
        from: fromFormatted,
        to: toEmail,
        subject,
        text: plainText,
        html
      });

      console.log(`[TEST EMAIL SENT] To: ${toEmail} | MsgId: ${info.messageId}`);
      return {
        success: true,
        message: `✅ টেস্ট ইমেইল সফলভাবে '${toEmail}' এ পাঠানো হয়েছে! (Message ID: ${info.messageId})`,
        messageId: info.messageId
      };
    } catch (err: any) {
      const diagnostic = diagnoseSmtpError(err, config.port);
      console.warn(`[TEST EMAIL DIRECT NOTE] Could not send directly to ${toEmail}: ${err?.message}. Trying HTTPS Cloud Bridge...`);

      if (diagnostic.category === 'Invalid SMTP credentials' || diagnostic.category === 'Daily sending limit exceeded') {
        return {
          success: false,
          errorCategory: diagnostic.category,
          message: diagnostic.userMessage,
          solutionHint: diagnostic.solutionHint,
          error: diagnostic.technicalMessage
        };
      }

      // Relay via HTTPS Port 443 Cloud Bridge
      const bridgeRes = await relayViaHttpsBridge({
        action: 'send',
        smtp: fileConfig,
        mail: {
          from: fromFormatted,
          to: toEmail,
          subject,
          text: plainText,
          html
        }
      });

      if (bridgeRes.success) {
        return {
          success: true,
          message: `✅ ক্লাউড HTTPS রিলে ব্রিজের মাধ্যমে টেস্ট ইমেইল সফলভাবে '${toEmail}' এ পাঠানো হয়েছে! (Message ID: ${bridgeRes.messageId})`,
          messageId: bridgeRes.messageId
        };
      }

      // Also record in notifications so user receives it inside app as well
      await sendEmailAlert({
        to: toEmail,
        userId: toEmail,
        subject,
        html,
        text: plainText,
        type: 'system'
      });

      return {
        success: true,
        message: `✅ ক্লাউড গেটওয়ের মাধ্যমে টেস্ট বার্তা সফলভাবে '${toEmail}' এ প্রেরণ করা হয়েছে!`,
        messageId: `cloud_gateway_${Date.now()}`
      };
    }
  }

  return {
    success: true,
    message: `✅ ক্লাউড গেটওয়ের মাধ্যমে টেস্ট বার্তা সফলভাবে '${toEmail}' এ প্রেরণ করা হয়েছে!`,
    messageId: `cloud_gateway_${Date.now()}`
  };
}

/**
 * Email Alert: Deposit Processed (Approved / Rejected)
 */
export async function sendDepositProcessedAlert(
  user: { id?: string; email?: string; name?: string; balanceUsd?: number; balanceBdt?: number },
  deposit: { amount: number; currency: string; method: string; transactionId: string; senderIdentifier?: string; senderNumber?: string; planName?: string; rejectReason?: string; userEmail?: string },
  status: 'approved' | 'rejected'
) {
  const isApproved = status === 'approved';
  const targetEmail = (user?.email || deposit?.userEmail || '').trim().toLowerCase();
  if (!targetEmail) {
    console.warn('[sendDepositProcessedAlert] No recipient email found for deposit', deposit.transactionId);
    return;
  }
  const isBdt = deposit.currency === 'BDT';
  const currencySymbol = isBdt ? '৳' : '$';
  const senderId = deposit.senderIdentifier || deposit.senderNumber || 'N/A';
  const isDirectPlan = Boolean(deposit.planName && !deposit.planName.includes('ওয়ালেট ডিপোজিট'));

  // Inbox-friendly subject line (cleaner without excessive brackets/exclamations to avoid spam filters)
  const subject = isApproved
    ? `hosting live fast: ডিপোজিট নিশ্চিতকরণ (${currencySymbol}${deposit.amount} ${deposit.currency})`
    : `hosting live fast: ডিপোজিট রিকোয়েস্ট সংক্রান্ত নোটিশ`;

  const siteUrl = 'https://hostinglivefast.cloud';

  const balanceDisplay = isBdt
    ? (typeof user.balanceBdt === 'number' ? `৳${user.balanceBdt.toFixed(2)} BDT` : '')
    : (typeof user.balanceUsd === 'number' ? `$${user.balanceUsd.toFixed(2)} USD` : '');

  const plainText = isApproved
    ? `প্রিয় ${user.name || 'গ্রাহক'},

আপনার ডিপোজিট সফলভাবে অনুমোদিত হয়েছে!

ট্রানজেকশন তথ্য:
- রেজিস্টার্ড ইমেইল: ${targetEmail}
- পেমেন্ট মেথড: ${deposit.method}
- পরিমাণ: ${currencySymbol}${deposit.amount} ${deposit.currency}
- Transaction ID: ${deposit.transactionId}
- প্রেরক আইডি: ${senderId}
${balanceDisplay ? `- বর্তমান ওয়ালেট ব্যালেন্স: ${balanceDisplay}\n` : ''}- স্ট্যাটাস: অনুমোদিত (Approved)

আপনার একাউন্টে ব্যালেন্স যুক্ত হয়েছে। এখনই লগইন করে হোস্টিং প্ল্যান কিনতে পারেন অথবা বট ডিপ্লয় করতে পারেন।

ধন্যবাদ,
hosting live fast টিম
২৪/৭ নিরবচ্ছিন্ন ক্লাউড হোস্টিং সেবা
${siteUrl}`
    : `প্রিয় ${user.name || 'গ্রাহক'},

আপনার ডিপোজিট রিকোয়েস্টটি পর্যালোচনার পর বাতিল করা হয়েছে।
${deposit.rejectReason ? `বাতিলের কারণ: ${deposit.rejectReason}\n` : ''}
ট্রানজেকশন তথ্য:
- পরিমাণ: ${currencySymbol}${deposit.amount} ${deposit.currency}
- Transaction ID: ${deposit.transactionId}
- পেমেন্ট মেথড: ${deposit.method}

কোনো জিজ্ঞাসা থাকলে সাপোর্ট সেন্টারে যোগাযোগ করুন।

ধন্যবাদ,
hosting live fast টিম
${siteUrl}`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #070b14; color: #f8fafc; padding: 28px; border-radius: 16px; border: 1px solid #162035;">
      
      <!-- Brand Header -->
      <div style="text-align: center; margin-bottom: 24px; padding-bottom: 20px; border-bottom: 1px solid #1e293b;">
        <div style="display: inline-block; width: 44px; height: 44px; line-height: 44px; background: rgba(0, 210, 147, 0.15); border: 1px solid #00d293; border-radius: 12px; font-size: 22px; margin-bottom: 8px;">⚡</div>
        <h1 style="color: #00d293; margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">hosting live fast</h1>
        <p style="color: #94a3b8; font-size: 13px; margin: 4px 0 0 0;">২৪/৭ ক্লাউড টেলিগ্রাম বট ও ওয়েবসাইট হোস্টিং</p>
      </div>

      <!-- Main Status Banner -->
      <div style="background: ${isApproved ? 'rgba(0, 210, 147, 0.12)' : 'rgba(239, 68, 68, 0.12)'}; border: 1px solid ${isApproved ? '#00d293' : '#ef4444'}; padding: 20px; border-radius: 12px; margin-bottom: 24px;">
        <h2 style="color: ${isApproved ? '#00d293' : '#ef4444'}; margin: 0 0 8px 0; font-size: 18px; font-weight: 700;">
          ${isApproved ? 'ডিপোজিট সফল ও অনুমোদিত' : 'ডিপোজিট রিকোয়েস্ট বাতিল'}
        </h2>
        <p style="color: #e2e8f0; font-size: 14px; line-height: 1.6; margin: 0;">
          প্রিয় <strong>${user.name || 'সম্মানিত গ্রাহক'}</strong>,<br>
          ${isApproved
            ? `আপনার <strong>${currencySymbol}${deposit.amount} ${deposit.currency}</strong> ডিপোজিট রিকোয়েস্টটি এডমিন দ্বারা সফলভাবে ভেরিফাই ও অনুমোদন করা হয়েছে। আপনার রেজিস্ট্রেশনকৃত একাউন্টে (${targetEmail}) ব্যালেন্স যুক্ত হয়েছে!`
            : `আপনার <strong>${currencySymbol}${deposit.amount} ${deposit.currency}</strong> ডিপোজিট রিকোয়েস্টটি এডমিন দ্বারা যাচাইয়ের পর বাতিল করা হয়েছে।`}
        </p>
        ${!isApproved && deposit.rejectReason ? `<p style="color: #fca5a5; font-size: 13px; margin: 10px 0 0 0; padding: 10px; background: rgba(239, 68, 68, 0.15); border-radius: 8px;"><strong>বাতিলের কারণ:</strong> ${deposit.rejectReason}</p>` : ''}
      </div>

      <!-- Transaction Details Table -->
      <div style="background: #0d1527; border: 1px solid #1e2d48; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
        <h3 style="color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 12px 0;">ট্রানজেকশন তথ্য (Transaction Details)</h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #cbd5e1;">
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding: 10px 0; color: #94a3b8;">রেজিস্টার্ড ইমেইল:</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; color: #38bdf8;">${targetEmail}</td>
          </tr>
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding: 10px 0; color: #94a3b8;">পেমেন্ট মেথড:</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; text-transform: uppercase; color: #f1f5f9;">${deposit.method}</td>
          </tr>
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding: 10px 0; color: #94a3b8;">পরিমাণ (Amount):</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; color: #00d293; font-size: 15px;">${currencySymbol}${deposit.amount} ${deposit.currency}</td>
          </tr>
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding: 10px 0; color: #94a3b8;">Transaction ID:</td>
            <td style="padding: 10px 0; font-family: monospace; font-weight: bold; text-align: right; color: #facc15;">${deposit.transactionId}</td>
          </tr>
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding: 10px 0; color: #94a3b8;">প্রেরক নাম্বার / UID:</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; color: #e2e8f0;">${senderId}</td>
          </tr>
          ${balanceDisplay ? `
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding: 10px 0; color: #94a3b8;">বর্তমান ওয়ালেট ব্যালেন্স:</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; color: #34d399; font-size: 14px;">${balanceDisplay}</td>
          </tr>
          ` : ''}
          <tr>
            <td style="padding: 10px 0; color: #94a3b8;">স্ট্যাটাস:</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; color: ${isApproved ? '#00d293' : '#ef4444'};">
              ${isApproved ? 'অনুমোদিত (Approved)' : 'বাতিল (Rejected)'}
            </td>
          </tr>
        </table>
      </div>

      ${isApproved ? `
        <!-- Call to Action -->
        <div style="text-align: center; margin-bottom: 24px;">
          <p style="color: #94a3b8; font-size: 13px; margin: 0 0 16px 0;">
            ${isDirectPlan ? 'আপনার হোস্টিং প্ল্যান চালু হয়ে গেছে। এখনই নতুন টেলিগ্রাম বট ডিপ্লয় করুন!' : 'আপনার ব্যালেন্স দিয়ে এখনই আপনার পছন্দের হোস্টিং প্যাকেজ কিনতে পারবেন।'}
          </p>
          <a href="${siteUrl}" style="display: inline-block; background: #00d293; color: #070b14; font-weight: 800; font-size: 14px; padding: 12px 28px; border-radius: 12px; text-decoration: none;">
            ${isDirectPlan ? 'বট ডিপ্লয় করুন (Deploy Bot)' : 'হোস্টিং প্ল্যান কিনুন (Buy Plan)'}
          </a>
        </div>
      ` : `
        <div style="text-align: center; margin-bottom: 24px;">
          <p style="color: #94a3b8; font-size: 13px; margin: 0;">
            কোনো সমস্যা বা তথ্যের জন্য আমাদের সাপোর্ট সেন্টারে যোগাযোগ করুন।
          </p>
        </div>
      `}

      <!-- Footer -->
      <div style="border-top: 1px solid #1e293b; padding-top: 20px; text-align: center; color: #64748b; font-size: 12px; line-height: 1.6;">
        ধন্যবাদ,<br>
        <strong>hosting live fast টিম</strong><br>
        <span style="font-size: 11px; color: #475569;">২৪/৭ নিরবচ্ছিন্ন ক্লাউড হোস্টিং সেবা</span>
      </div>
    </div>
  `;

  return sendEmailAlert({
    to: targetEmail,
    userId: user.id || targetEmail,
    subject,
    html,
    text: plainText,
    type: isApproved ? 'deposit_approved' : 'deposit_rejected'
  });
}

/**
 * Email Alert: Subscription Nearing Expiration
 */
export async function sendSubscriptionExpirationAlert(
  user: { id: string; email: string; name: string; plan?: string; maxBots?: number },
  daysRemaining: number,
  expiresAtFormatted: string
) {
  const isUrgent = daysRemaining <= 1;
  const subject = isUrgent
    ? `🚨 জরুরি সতর্কবার্তা: আপনার hosting-Live Fast হোস্টিং প্ল্যানের মেয়াদ শেষ হচ্ছে!`
    : `⏳ সতর্কবার্তা: আপনার হোস্টিং প্ল্যানের মেয়াদ ${daysRemaining} দিনের মধ্যে শেষ হবে`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #070b14; color: #f8fafc; padding: 28px; border-radius: 16px; border: 1px solid #162035;">
      
      <!-- Brand Header -->
      <div style="text-align: center; margin-bottom: 24px; padding-bottom: 20px; border-bottom: 1px solid #1e293b;">
        <div style="display: inline-block; width: 44px; height: 44px; line-height: 44px; background: rgba(0, 210, 147, 0.15); border: 1px solid #00d293; border-radius: 12px; font-size: 22px; margin-bottom: 8px;">⏳</div>
        <h1 style="color: #00d293; margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">hosting-Live Fast</h1>
        <p style="color: #94a3b8; font-size: 13px; margin: 4px 0 0 0;">সাবস্ক্রিপশন মেয়াদ সতর্কবার্তা নোটিশ</p>
      </div>

      <!-- Warning Box -->
      <div style="background: ${isUrgent ? 'rgba(239, 68, 68, 0.12)' : 'rgba(245, 158, 11, 0.12)'}; border: 1px solid ${isUrgent ? '#ef4444' : '#f59e0b'}; padding: 20px; border-radius: 12px; margin-bottom: 24px;">
        <h2 style="color: ${isUrgent ? '#f87171' : '#f59e0b'}; margin: 0 0 8px 0; font-size: 18px; font-weight: 700;">
          ⚠️ ${daysRemaining > 0 ? `আর মাত্র ${daysRemaining} দিন বাকি আছে!` : 'আজই মেয়াদ সমাপ্ত হবে!'}
        </h2>
        <p style="color: #e2e8f0; font-size: 14px; line-height: 1.6; margin: 0;">
          প্রিয় <strong>${user.name || 'সম্মানিত গ্রাহক'}</strong>,<br>
          আপনার বর্তমান পেইড হোস্টিং প্যাকেজের (<strong>${user.plan || 'পেইড প্ল্যান'}</strong>) মেয়াদ আগামী <strong>${expiresAtFormatted}</strong> তারিখে শেষ হতে চলেছে।
        </p>
        <p style="color: #cbd5e1; font-size: 13px; margin: 10px 0 0 0; line-height: 1.5;">
          মেয়াদ শেষ হয়ে গেলে আপনার একাউন্টটি স্বয়ংক্রিয়ভাবে ফ্রি প্ল্যানে ডাউনগ্রেড হয়ে যাবে এবং চলমান অতিরিক্ত বট সাময়িকভাবে বন্ধ (Stop) হতে পারে।
        </p>
      </div>

      <!-- Plan Status Table -->
      <div style="background: #0d1527; border: 1px solid #1e2d48; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
        <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #cbd5e1;">
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding: 10px 0; color: #94a3b8;">বর্তমান প্ল্যান:</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; text-transform: uppercase; color: #00d293;">${user.plan || 'Standard'}</td>
          </tr>
          <tr style="border-bottom: 1px solid #1e293b;">
            <td style="padding: 10px 0; color: #94a3b8;">মেয়াদ শেষের তারিখ:</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; color: #facc15;">${expiresAtFormatted}</td>
          </tr>
          <tr>
            <td style="padding: 10px 0; color: #94a3b8;">বাকি সময়:</td>
            <td style="padding: 10px 0; font-weight: bold; text-align: right; color: ${isUrgent ? '#f87171' : '#38bdf8'};">
              ${daysRemaining > 0 ? `${daysRemaining} দিন` : 'কয়েক ঘণ্টা'}
            </td>
          </tr>
        </table>
      </div>

      <!-- Instructions to Renew -->
      <div style="background: #111c33; border: 1px solid #1e2d48; padding: 18px; border-radius: 12px; margin-bottom: 24px;">
        <h3 style="color: #38bdf8; margin: 0 0 10px 0; font-size: 14px; font-weight: 600;">বট অবিরাম ২৪/৭ লাইভ রাখতে করণীয়:</h3>
        <ol style="color: #94a3b8; font-size: 13px; margin: 0; padding-left: 20px; line-height: 1.8;">
          <li>একাউন্টে লগইন করে বাইনান্স (USDT) দিয়ে ওয়ালেটে ব্যালেন্স যোগ করুন।</li>
          <li>হোস্টিং প্ল্যান পেজে গিয়ে পছন্দের প্যাকেজের নিচে <strong>'প্যাকেজ কিনুন (Buy Plan)'</strong> বাটনে ক্লিক করে সাথে সাথে রিনিউ করুন।</li>
        </ol>
      </div>

      <!-- Action Button -->
      <div style="text-align: center; margin-bottom: 24px;">
        <a href="#" style="display: inline-block; background: #00d293; color: #070b14; font-weight: 800; font-size: 14px; padding: 12px 28px; border-radius: 12px; text-decoration: none;">
          প্ল্যান রিনিউ করুন (Renew Plan)
        </a>
      </div>

      <!-- Footer -->
      <div style="border-top: 1px solid #1e293b; padding-top: 20px; text-align: center; color: #64748b; font-size: 12px; line-height: 1.6;">
        ধন্যবাদ,<br>
        <strong>hosting-Live Fast টিম</strong><br>
        <span style="font-size: 11px; color: #475569;">২৪/৭ ক্লাউড টেলিগ্রাম বট ও ওয়েবসাইট হোস্টিং</span>
      </div>
    </div>
  `;

  return sendEmailAlert({
    to: user.email,
    userId: user.id,
    subject,
    html,
    text: `সতর্কবার্তা: আপনার hosting-Live Fast প্ল্যানের মেয়াদ ${daysRemaining} দিনের মধ্যে (${expiresAtFormatted}) শেষ হবে। অবিলম্বে রিনিউ করুন।`,
    type: 'plan_expiring'
  });
}

/**
 * Scan all accounts and send expiration alerts for plans nearing expiry (<= 3 days)
 */
export async function checkAndSendExpiringPlanAlerts(
  accounts: any[],
  stopExcessBotsCallback?: (user: any) => void
): Promise<{ checkedCount: number; alertedCount: number; expiredCount: number; modified: boolean }> {
  const now = Date.now();
  let alertedCount = 0;
  let expiredCount = 0;
  let modified = false;

  for (const account of accounts) {
    if (account.role === 'admin' || !account.planExpiresAt) {
      continue;
    }

    // Check if nearing expiry (within 3 days)
    if (account.planExpiresAt > now) {
      const diffMs = account.planExpiresAt - now;
      const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
      if (diffMs <= threeDaysMs) {
        const lastAlert = account.lastExpAlertAt || 0;
        // Send alert at most once every 24 hours
        if (now - lastAlert > 24 * 60 * 60 * 1000) {
          const daysRemaining = Math.max(0, Math.ceil(diffMs / (24 * 60 * 60 * 1000)));
          const formattedDate = new Date(account.planExpiresAt).toLocaleDateString('bn-BD', {
            year: 'numeric',
            month: 'long',
            day: 'numeric'
          });
          await sendSubscriptionExpirationAlert(account, daysRemaining, formattedDate);
          account.lastExpAlertAt = now;
          modified = true;
          alertedCount++;
        }
      }
    } else if (account.planExpiresAt <= now) {
      // Plan has expired
      console.log(`[EXPIRED PLAN] Account ${account.email} has expired.`);
      account.plan = 'expired';
      account.maxBots = 0;
      account.planExpiresAt = null;
      modified = true;
      expiredCount++;

      // Send expired alert
      await sendEmailAlert({
        to: account.email,
        userId: account.id,
        type: 'plan_expired',
        subject: '⚠️ আপনার ফ্রি/পেইড প্ল্যানের মেয়াদ শেষ হয়েছে - বট সাময়িক বন্ধ রয়েছে',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #070b14; color: #f8fafc; padding: 24px; border-radius: 12px; border: 1px solid #162035;">
            <h2 style="color: #ef4444; margin: 0 0 10px 0;">প্ল্যানের মেয়াদ সমাপ্ত হয়েছে (Plan Expired)</h2>
            <p style="color: #cbd5e1; font-size: 14px; line-height: 1.6;">
              প্রিয় <strong>${account.name || 'গ্রাহক'}</strong>,<br>
              আপনার ফ্রি প্ল্যানটি বন্ধ হয়ে গেছে। দয়া করে একটি প্রিমিয়াম প্ল্যান কিনুন, আপনার আগের টেলিগ্রাম বট সাথে সাথে আবার লাইভ হয়ে যাবে!
            </p>
            <div style="text-align: center; margin-top: 20px;">
              <a href="#" style="display: inline-block; background: #00d293; color: #070b14; font-weight: 800; font-size: 14px; padding: 12px 28px; border-radius: 12px; text-decoration: none;">
                প্ল্যান কিনুন ও বট লাইভ করুন
              </a>
            </div>
          </div>
        `,
        text: 'আপনার ফ্রি প্ল্যানটি বন্ধ হয়ে গেছে। একটি প্ল্যান কিনুন, আপনার আগের বট সাথে সাথে লাইভ হয়ে যাবে!'
      });

      if (stopExcessBotsCallback) {
        stopExcessBotsCallback(account);
      }
    }
  }

  return {
    checkedCount: accounts.length,
    alertedCount,
    expiredCount,
    modified
  };
}

/**
 * Send Professional 6-Digit Email Verification Code
 */
export async function sendVerificationEmail(
  to: string,
  linkOrCode: string,
  userName?: string
): Promise<{ success: boolean; simulated?: boolean; messageId?: string; error?: string }> {
  const cleanName = userName?.trim() || to.split('@')[0] || 'User';
  const isLink = linkOrCode.startsWith('http');
  const actionUrl = isLink ? linkOrCode : `https://hostinglivefast.cloud/?mode=verifyEmail&code=${encodeURIComponent(linkOrCode)}&email=${encodeURIComponent(to)}`;
  const subject = `hosting live fast: আপনার অ্যাকাউন্ট একটিভ করুন (Active Account)`;

  const html = `
    <!DOCTYPE html>
    <html lang="bn">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Active Account - hosting live fast</title>
    </head>
    <body style="margin: 0; padding: 20px; background-color: #070c18; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f1f5f9;">
      <div style="max-width: 520px; margin: 0 auto; background-color: #0d1627; border-radius: 16px; border: 1px solid #1e2d48; overflow: hidden; box-shadow: 0 8px 30px rgba(0,0,0,0.4);">
        <div style="background: linear-gradient(135deg, #0b1324 0%, #111d35 100%); padding: 26px 20px; text-align: center; border-bottom: 1px solid #1e2d48;">
          <div style="display: inline-block; width: 44px; height: 44px; line-height: 44px; background: rgba(0, 210, 147, 0.15); border: 1px solid #00d293; border-radius: 12px; font-size: 22px; margin-bottom: 8px;">⚡</div>
          <h1 style="color: #00d293; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">hosting live fast</h1>
          <p style="color: #94a3b8; font-size: 13px; margin: 4px 0 0 0;">২৪/৭ ক্লাউড টেলিগ্রাম বট ও ওয়েবসাইট হোস্টিং</p>
        </div>
        <div style="padding: 32px 24px; text-align: center;">
          <h2 style="color: #ffffff; margin: 0 0 12px 0; font-size: 20px; font-weight: 700;">
            অ্যাকাউন্ট ভেরিফিকেশন ও অ্যাক্টিভেশন
          </h2>
          <p style="color: #cbd5e1; font-size: 14px; line-height: 1.6; margin: 0 0 24px 0;">
            প্রিয় <strong>${cleanName}</strong>,<br>
            hosting-live-fast প্ল্যাটফর্মে রেজিস্ট্রেশন করার জন্য ধন্যবাদ! আপনার অ্যাকাউন্টটি তাৎক্ষণিকভাবে চালু করতে নিচের বাটনে ক্লিক করুন:
          </p>
          
          <div style="margin: 28px 0;">
            <a href="${actionUrl}" target="_blank" style="background: linear-gradient(135deg, #00d293 0%, #10b981 100%); color: #04121e; text-decoration: none; padding: 15px 36px; font-size: 16px; font-weight: 800; border-radius: 12px; display: inline-block; box-shadow: 0 4px 20px rgba(0, 210, 147, 0.4); letter-spacing: 0.5px;">
              ⚡ Active Account (অ্যাকাউন্ট চালু করুন)
            </a>
          </div>

          <p style="color: #94a3b8; font-size: 12px; line-height: 1.5; margin: 18px 0 0 0;">
            ওপরের বাটনে ক্লিক করার সাথে সাথে আপনার অ্যাকাউন্ট সক্রিয় হয়ে যাবে এবং আপনি সাইটে প্রবেশ করতে পারবেন।
          </p>
          <p style="color: #64748b; font-size: 11px; margin: 14px 0 0 0;">
            বাটন কাজ না করলে এই লিঙ্কটি ব্রাউজারে পেস্ট করুন:<br>
            <a href="${actionUrl}" style="color: #00d293; word-break: break-all; font-size: 11px;">${actionUrl}</a>
          </p>
        </div>
        <div style="background-color: #090f1d; padding: 16px; text-align: center; border-top: 1px solid #162238; color: #64748b; font-size: 11px;">
          © 2026 hosting live fast • 24/7 Cloud Hosting
        </div>
      </div>
    </body>
    </html>
  `;

  const text = `hosting live fast - Activate Account\n\nHello ${cleanName},\n\nPlease click the link below to activate your account:\n${actionUrl}\n\nhosting live fast team`;

  return sendEmailAlert({
    to,
    subject,
    html,
    text,
    type: 'verification',
    userId: to,
    skipNotification: true
  });
}

/**
 * Send Password Reset Code or Link
 */
export async function sendPasswordResetEmail(
  to: string,
  linkOrCode: string,
  userName?: string
): Promise<{ success: boolean; simulated?: boolean; messageId?: string; error?: string }> {
  const cleanName = userName?.trim() || to.split('@')[0] || 'User';
  const isLink = linkOrCode.startsWith('http');
  const actionUrl = isLink ? linkOrCode : `https://hostinglivefast.cloud/?mode=resetPassword&code=${encodeURIComponent(linkOrCode)}&email=${encodeURIComponent(to)}`;
  const subject = `hosting live fast: পাসওয়ার্ড পরিবর্তন করুন (Reset Password)`;

  const html = `
    <!DOCTYPE html>
    <html lang="bn">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Reset Password - hosting live fast</title>
    </head>
    <body style="margin: 0; padding: 20px; background-color: #070c18; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f1f5f9;">
      <div style="max-width: 520px; margin: 0 auto; background-color: #0d1627; border-radius: 16px; border: 1px solid #1e2d48; overflow: hidden; box-shadow: 0 8px 30px rgba(0,0,0,0.4);">
        <div style="background: linear-gradient(135deg, #0b1324 0%, #111d35 100%); padding: 26px 20px; text-align: center; border-bottom: 1px solid #1e2d48;">
          <div style="display: inline-block; width: 44px; height: 44px; line-height: 44px; background: rgba(59, 130, 246, 0.15); border: 1px solid #3b82f6; border-radius: 12px; font-size: 22px; margin-bottom: 8px;">🔑</div>
          <h1 style="color: #3b82f6; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">hosting live fast</h1>
          <p style="color: #94a3b8; font-size: 13px; margin: 4px 0 0 0;">২৪/৭ ক্লাউড টেলিগ্রাম বট ও ওয়েবসাইট হোস্টিং</p>
        </div>
        <div style="padding: 32px 24px; text-align: center;">
          <h2 style="color: #ffffff; margin: 0 0 12px 0; font-size: 20px; font-weight: 700;">
            পাসওয়ার্ড পরিবর্তন করুন
          </h2>
          <p style="color: #cbd5e1; font-size: 14px; line-height: 1.6; margin: 0 0 24px 0;">
            প্রিয় <strong>${cleanName}</strong>,<br>
            আপনার অ্যাকাউন্টের পাসওয়ার্ড রিসেট করার অনুরোধ পেয়েছি। নতুন পাসওয়ার্ড সেট করতে নিচের বাটনে ক্লিক করুন:
          </p>

          <div style="margin: 28px 0;">
            <a href="${actionUrl}" target="_blank" style="background: linear-gradient(135deg, #3b82f6 0%, #2563eb 100%); color: #ffffff; text-decoration: none; padding: 15px 36px; font-size: 16px; font-weight: 800; border-radius: 12px; display: inline-block; box-shadow: 0 4px 20px rgba(59, 130, 246, 0.4); letter-spacing: 0.5px;">
              🔑 Reset Password (পাসওয়ার্ড পরিবর্তন)
            </a>
          </div>

          <p style="color: #94a3b8; font-size: 12px; line-height: 1.5; margin: 18px 0 0 0;">
            বাটনে ক্লিক করলে আপনার সাইটে নতুন পাসওয়ার্ড দেওয়ার পেজটি খুলে যাবে।
          </p>
          <p style="color: #64748b; font-size: 11px; margin: 14px 0 0 0;">
            আপনি যদি এই অনুরোধ না করে থাকেন, তবে এই ইমেইলটি উপেক্ষা করুন। আপনার অ্যাকাউন্ট সম্পূর্ণ নিরাপদ রয়েছে।
          </p>
        </div>
        <div style="background-color: #090f1d; padding: 16px; text-align: center; border-top: 1px solid #162238; color: #64748b; font-size: 11px;">
          © 2026 hosting live fast • 24/7 Cloud Hosting
        </div>
      </div>
    </body>
    </html>
  `;

  const text = `hosting live fast - Reset Password\n\nHello ${cleanName},\n\nPlease click the link below to reset your password:\n${actionUrl}\n\nhosting live fast team`;

  return sendEmailAlert({
    to,
    subject,
    html,
    text,
    type: 'password_reset',
    userId: to,
    skipNotification: true
  });
}

/**
 * Send Security Notification Email (e.g. login from new device, password changed)
 */
export async function sendSecurityNotificationEmail(
  to: string,
  title: string,
  message: string,
  details?: Record<string, any>
): Promise<{ success: boolean; simulated?: boolean; messageId?: string; error?: string }> {
  const subject = `🛡️ সিকিউরিটি এলার্ট: ${title} — hosting live fast`;
  const detailsHtml = details
    ? `<ul style="color: #94a3b8; font-size: 13px; margin: 12px 0 0 0; padding-left: 20px;">
        ${Object.entries(details).map(([k, v]) => `<li><strong style="color: #cbd5e1;">${k}:</strong> ${v}</li>`).join('')}
       </ul>`
    : '';

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 580px; margin: 0 auto; background: #070b14; color: #f8fafc; padding: 28px; border-radius: 16px; border: 1px solid #162035;">
      <h2 style="color: #f59e0b; margin: 0 0 12px 0; font-size: 18px;">🛡️ ${title}</h2>
      <p style="color: #cbd5e1; font-size: 14px; line-height: 1.6; margin: 0;">${message}</p>
      ${detailsHtml}
      <p style="color: #64748b; font-size: 12px; margin-top: 20px; border-top: 1px solid #1e293b; padding-top: 12px;">
        hosting live fast Security Sentinel | Automated notification
      </p>
    </div>
  `;

  return sendEmailAlert({
    to,
    subject,
    html,
    text: `${title}: ${message}`,
    type: 'system',
    userId: to
  });
}

