// server.ts — Music Bot API (hardened, June 2026)
// Deno.serve (built-in) + yt-dlp with anti-block layers.

const PORT = Number(Deno.env.get("PORT") ?? "8000");
const COOKIES_PATH = "/tmp/cookies.txt";
const BGUTIL_HOME = "/opt/bgutil/server";

// ---- One-time startup: materialise cookies from env, if provided ----
// Set YOUTUBE_COOKIES_B64 in Render = base64 of a Netscape cookies.txt
// exported from a logged-in (preferably THROWAWAY) Google account.
let HAS_COOKIES = false;
try {
  const b64 = Deno.env.get("YOUTUBE_COOKIES_B64");
  if (b64) {
    const bin = atob(b64.trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await Deno.writeFile(COOKIES_PATH, bytes);
    HAS_COOKIES = true;
    console.log("[init] cookies.txt written from env");
  } else {
    console.log("[init] no YOUTUBE_COOKIES_B64 set (running without cookies)");
  }
} catch (e) {
  console.warn("[init] failed to write cookies:", e);
}

// Optional residential/ISP proxy — the single most effective fix for
// datacenter-IP blocks. e.g. http://user:pass@host:port
const YT_PROXY = Deno.env.get("YT_PROXY") ?? "";

interface ProcessingState { isProcessing: boolean; }
const state: ProcessingState = { isProcessing: false };

// ===================== Google Service-Account auth =====================
interface GoogleAuthResponse { access_token: string; expires_in: number; }
interface DriveFileResponse { id: string; webViewLink: string; webContentLink: string; }

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function b64urlStr(str: string): string {
  return b64url(new TextEncoder().encode(str));
}
// Proper PEM -> DER (the old version fed the PEM text straight into importKey,
// which fails). This strips the armor and base64-decodes to raw DER bytes.
function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function getGoogleAccessToken(): Promise<string> {
  const raw = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_JSON");
  if (!raw) throw new Error("Missing env: GOOGLE_SERVICE_ACCOUNT_JSON");
  const creds = JSON.parse(raw);

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: creds.client_email,
    scope: "https://www.googleapis.com/auth/drive.file",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  };
  const signingInput = `${b64urlStr(JSON.stringify(header))}.${b64urlStr(JSON.stringify(payload))}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(creds.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  const jwt = `${signingInput}.${b64url(new Uint8Array(sig))}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error(`Google auth failed: ${await res.text()}`);
  return ((await res.json()) as GoogleAuthResponse).access_token;
}

// ===================== yt-dlp with anti-block layers =====================
// Each attempt changes the YouTube "player client" + impersonation profile.
// The PO-token plugin + cookies + proxy ride along on every attempt.
interface Attempt { clientArgs: string[]; impersonate: string | null; useCookies: boolean; }

const ATTEMPTS: Attempt[] = [
  // 0: let yt-dlp pick its smart default client set, pretend to be Chrome
  { clientArgs: [], impersonate: "chrome", useCookies: true },
  // 1: TV client — usually clean for audio, tolerant on flagged IPs
  { clientArgs: ["--extractor-args", "youtube:player_client=tv"], impersonate: "chrome", useCookies: true },
  // 2: iOS client
  { clientArgs: ["--extractor-args", "youtube:player_client=ios"], impersonate: null, useCookies: true },
  // 3: Safari web client + Safari TLS fingerprint
  { clientArgs: ["--extractor-args", "youtube:player_client=web_safari"], impersonate: "safari", useCookies: true },
  // 4: Android, no cookies (web cookies don't belong on the android client)
  { clientArgs: ["--extractor-args", "youtube:player_client=android"], impersonate: null, useCookies: false },
];

function buildArgs(url: string, out: string, a: Attempt): string[] {
  const args = [
    "-x", "--audio-format", "mp3", "--audio-quality", "0",
    "-4",
    "--no-warnings", "--no-progress", "--no-playlist",
    // yt-dlp needs a JS runtime for nsig/n-challenge solving; deno is in PATH:
    "--extractor-args", `youtubepot-bgutilscript:server_home=${BGUTIL_HOME}`,
    // be a polite client — random small delays look less bot-like:
    "--sleep-requests", "1", "--sleep-interval", "2", "--max-sleep-interval", "5",
    "--retries", "3", "--fragment-retries", "5",
    "-o", out,
  ];
  if (a.impersonate) args.push("--impersonate", a.impersonate);
  if (a.useCookies && HAS_COOKIES) args.push("--cookies", COOKIES_PATH);
  if (YT_PROXY) args.push("--proxy", YT_PROXY);
  args.push(...a.clientArgs);
  args.push(url);
  return args;
}

// Pull the *real* failure out of yt-dlp stderr: strip ANSI colours, prefer
// the actual ERROR:/bot-detection lines, and ignore deno's npm-download noise.
function cleanError(raw: string): string {
  const noAnsi = raw.replace(/\u001b\[[0-9;]*m/g, "");
  const lines = noAnsi.split("\n").map((l) => l.trim()).filter(Boolean);
  const signal = lines.filter((l) =>
    /^ERROR:|Sign in to confirm|not a bot|HTTP Error|403|Only images|SABR|Requested format|Private video|unavailable/i.test(l)
  );
  const picked = signal.length ? signal.join(" | ") : lines.slice(-3).join(" | ");
  return picked.slice(0, 600);
}

async function downloadAndConvertAudio(url: string, out: string): Promise<void> {
  let lastErr = "";
  for (let i = 0; i < ATTEMPTS.length; i++) {
    const args = buildArgs(url, out, ATTEMPTS[i]);
    try {
      const cmd = new Deno.Command("yt-dlp", { args, stdout: "piped", stderr: "piped" });
      const { code, stderr } = await cmd.output();
      if (code === 0) {
        console.log(`[✓] download ok on attempt ${i + 1}`);
        return;
      }
      const raw = new TextDecoder().decode(stderr);
      console.error(`[stderr attempt ${i + 1}]\n${raw}`); // FULL output in Render logs
      lastErr = cleanError(raw);
      console.warn(`[⚠] attempt ${i + 1} -> ${lastErr}`);
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
      console.error(`[✗] attempt ${i + 1} error: ${lastErr}`);
    }
    // small backoff before next client
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  throw new Error(`yt-dlp failed on all ${ATTEMPTS.length} clients. Last: ${lastErr}`);
}

// ===================== Upload to Google Drive =====================
async function uploadToDriveAndShare(
  filePath: string, fileName: string, token: string,
): Promise<{ url: string; downloadUrl: string }> {
  const session = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink,webContentLink",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: fileName, mimeType: "audio/mpeg" }),
    },
  );
  if (!session.ok) throw new Error(`Drive session failed: ${session.status} ${await session.text()}`);
  const uri = session.headers.get("location");
  if (!uri) throw new Error("No resumable upload URI");

  const content = await Deno.readFile(filePath);
  const up = await fetch(uri, { method: "PUT", headers: { "Content-Type": "audio/mpeg" }, body: content });
  if (!up.ok) throw new Error(`Drive upload failed: ${up.status} ${await up.text()}`);
  const file = (await up.json()) as DriveFileResponse;

  const perm = await fetch(
    `https://www.googleapis.com/drive/v3/files/${file.id}/permissions`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "reader", type: "anyone" }),
    },
  );
  if (!perm.ok) console.warn(`[warn] could not set public permission: ${perm.status}`);

  return { url: file.webViewLink, downloadUrl: file.webContentLink };
}

// ===================== HTTP handler =====================
async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);

  if (url.pathname === "/health" && req.method === "GET") {
    return Response.json({
      status: "ok",
      processing: state.isProcessing,
      cookies: HAS_COOKIES,
      proxy: Boolean(YT_PROXY),
    });
  }
  if (req.method !== "POST") return Response.json({ error: "Only POST allowed" }, { status: 405 });
  if (state.isProcessing) {
    return Response.json(
      { error: "Server busy, processing another request. Retry in ~30s." },
      { status: 503 },
    );
  }

  let tmp = "";
  try {
    state.isProcessing = true;
    const { url: target } = await req.json();
    if (!target || typeof target !== "string") {
      return Response.json({ error: "Valid 'url' field required" }, { status: 400 });
    }

    const filename = `song_${crypto.randomUUID()}.mp3`;
    tmp = `/tmp/${filename}`;
    console.log(`[→] ${target}`);

    await downloadAndConvertAudio(target, tmp);
    const st = await Deno.stat(tmp);
    if (st.size === 0) throw new Error("Downloaded file is empty");
    console.log(`[✓] audio ready: ${st.size} bytes`);

    const token = await getGoogleAccessToken();
    const links = await uploadToDriveAndShare(tmp, filename, token);
    console.log(`[✓] uploaded to Drive`);

    return Response.json({ success: true, filename, url: links.url, downloadUrl: links.downloadUrl });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[✗] ${msg}`);
    return Response.json({ success: false, error: msg }, { status: 500 });
  } finally {
    state.isProcessing = false;
    if (tmp) { try { await Deno.remove(tmp); } catch { /* ignore */ } }
  }
}

console.log(`[🚀] Music Bot API on :${PORT}  (cookies=${HAS_COOKIES}, proxy=${Boolean(YT_PROXY)})`);
Deno.serve({ port: PORT }, handler);
