// server.ts
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { v4 } from "https://deno.land/std@0.208.0/uuid/mod.ts";

// Types
interface GoogleAuthResponse {
  access_token: string;
  expires_in: number;
}

interface DriveFileResponse {
  id: string;
  webViewLink: string;
  webContentLink: string;
}

interface ProcessingState {
  isProcessing: boolean;
  lastCheck: number;
}

// Global state: ensure only ONE audio processing at a time (512MB RAM limit)
let processingState: ProcessingState = {
  isProcessing: false,
  lastCheck: Date.now(),
};

// ============= HELPER: Google Service Account Auth =============
async function getGoogleAccessToken(): Promise<string> {
  const credentialsJson = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_JSON");
  if (!credentialsJson) {
    throw new Error("Missing env: GOOGLE_SERVICE_ACCOUNT_JSON");
  }

  const credentials = JSON.parse(credentialsJson);
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 3600;

  // Construct JWT header and payload
  const header = {
    alg: "RS256",
    typ: "JWT",
  };
  const payload = {
    iss: credentials.client_email,
    scope: "https://www.googleapis.com/auth/drive.file",
    aud: "https://oauth2.googleapis.com/token",
    exp: exp,
    iat: now,
  };

  // Encode and sign (using Web Crypto API built into Deno)
  const headerEncoded = btoa(JSON.stringify(header))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  const payloadEncoded = btoa(JSON.stringify(payload))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  const signedMessage = `${headerEncoded}.${payloadEncoded}`;

  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    new TextEncoder().encode(credentials.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(signedMessage)
  );
  const signatureEncoded = btoa(
    String.fromCharCode(...new Uint8Array(signature))
  )
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

  const jwt = `${signedMessage}.${signatureEncoded}`;

  // Exchange JWT for access token
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  if (!tokenResponse.ok) {
    throw new Error(
      `Google auth failed: ${await tokenResponse.text()}`
    );
  }

  const tokenData = (await tokenResponse.json()) as GoogleAuthResponse;
  return tokenData.access_token;
}

// ============= HELPER: YouTube Bypass with yt-dlp =============
async function downloadAndConvertAudio(
  url: string,
  outputPath: string,
  retries: number = 2
): Promise<void> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const args = [
        "-x", // Extract audio only
        "--audio-format", "mp3",
        "--audio-quality", "0",
        "-4", // Force IPv4 (critical for Render)
        "--no-warnings",
        "--quiet",
      ];

      // Add YouTube-specific bypass arguments based on attempt
      if (attempt === 0) {
        args.push(
          "--extractor-args",
          "youtube:player_client=android" // Try Android client first
        );
      } else if (attempt === 1) {
        args.push(
          "--extractor-args",
          "youtube:player_client=web" // Fallback to web client
        );
      }

      args.push(
        "-o",
        outputPath,
        url
      );

      console.log(`[🎬] Download attempt ${attempt + 1}/${retries + 1}: ${url}`);

      const command = new Deno.Command("yt-dlp", {
        args: args,
        stdout: "piped",
        stderr: "piped",
      });

      const { code, stderr } = await command.output();

      if (code === 0) {
        console.log(`[✅] Download succeeded on attempt ${attempt + 1}`);
        return;
      }

      lastError = new Error(new TextDecoder().decode(stderr));
      const errorMsg = lastError.message.substring(0, 150);
      console.warn(`[⚠️] Attempt ${attempt + 1} failed: ${errorMsg}`);

      // Wait before retry with exponential backoff
      if (attempt < retries) {
        const delayMs = 2000 * (attempt + 1);
        console.log(`[⏳] Waiting ${delayMs}ms before retry...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    } catch (e) {
      lastError = e as Error;
      console.error(`[❌] Attempt ${attempt + 1} exception: ${lastError.message}`);
    }
  }

  throw new Error(
    `yt-dlp failed after ${retries + 1} attempts. Last error: ${lastError?.message || "Unknown error"}`
  );
}

// ============= HELPER: Upload to Google Drive =============
async function uploadToDriveAndShare(
  filePath: string,
  fileName: string,
  accessToken: string
): Promise<{ url: string; downloadUrl: string }> {
  console.log(`[📁] Starting Drive upload for: ${fileName}`);

  // Step 1: Create file metadata
  const createMetadata = {
    name: fileName,
    mimeType: "audio/mpeg",
  };

  // Step 2: Initiate resumable upload session
  console.log(`[🔐] Initiating resumable upload session...`);
  const sessionResponse = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(createMetadata),
    }
  );

  if (!sessionResponse.ok) {
    throw new Error(
      `Failed to initiate Drive upload: ${sessionResponse.status} ${await sessionResponse.text()}`
    );
  }

  const sessionUri = sessionResponse.headers.get("location");
  if (!sessionUri) throw new Error("No upload session URI returned");

  console.log(`[📤] Session URI obtained, streaming file...`);

  // Step 3: Stream file to Drive
  const fileContent = await Deno.readFile(filePath);
  console.log(`[📊] File size: ${(fileContent.length / 1024 / 1024).toFixed(2)} MB`);

  const uploadRes = await fetch(sessionUri, {
    method: "PUT",
    headers: {
      "Content-Type": "audio/mpeg",
    },
    body: fileContent,
  });

  if (!uploadRes.ok) {
    throw new Error(
      `Failed to upload file: ${uploadRes.status} ${await uploadRes.text()}`
    );
  }

  const fileData = (await uploadRes.json()) as DriveFileResponse;
  console.log(`[✅] File uploaded, ID: ${fileData.id}`);

  // Step 4: Make file publicly readable
  console.log(`[🔓] Setting public permissions...`);
  const permissionRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileData.id}/permissions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ role: "reader", type: "anyone" }),
    }
  );

  if (!permissionRes.ok) {
    console.warn(
      `[⚠️] Warning: Could not set public permission: ${permissionRes.status}`
    );
  }

  console.log(`[🎉] Drive upload complete!`);

  return {
    url: fileData.webViewLink,
    downloadUrl: fileData.webContentLink,
  };
}

// ============= MAIN HANDLER =============
async function handler(req: Request): Promise<Response> {
  // Health check endpoint
  if (req.url.endsWith("/health") && req.method === "GET") {
    return new Response(
      JSON.stringify({
        status: "ok",
        processing: processingState.isProcessing,
        timestamp: new Date().toISOString(),
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Only POST allowed" }), {
      status: 405,
    });
  }

  // Prevent concurrent processing
  if (processingState.isProcessing) {
    console.warn(`[⚠️] Server busy, rejecting request`);
    return new Response(
      JSON.stringify({
        error: "Server is busy processing another request. Please try again in 30 seconds.",
      }),
      { status: 503 }
    );
  }

  let tmpFilePath = "";

  try {
    processingState.isProcessing = true;
    const startTime = Date.now();

    const body = await req.json();
    const { url } = body;

    if (!url || typeof url !== "string") {
      return new Response(JSON.stringify({ error: "Valid 'url' field required" }), {
        status: 400,
      });
    }

    const filename = `song_${v4()}.mp3`;
    tmpFilePath = `/tmp/${filename}`;

    console.log(`\n${"=".repeat(60)}`);
    console.log(`[🚀] Processing request: ${url}`);
    console.log(`${"=".repeat(60)}\n`);

    // Step 1: Download and convert
    await downloadAndConvertAudio(url, tmpFilePath, 2);

    // Verify file exists
    const stat = await Deno.stat(tmpFilePath);
    if (stat.size === 0) {
      throw new Error("Downloaded file is empty (0 bytes)");
    }
    console.log(`[✅] Audio file ready: ${(stat.size / 1024 / 1024).toFixed(2)} MB\n`);

    // Step 2: Get Drive auth
    console.log(`[🔑] Authenticating with Google...`);
    const accessToken = await getGoogleAccessToken();
    console.log(`[✅] Authentication successful\n`);

    // Step 3: Upload to Drive
    const links = await uploadToDriveAndShare(tmpFilePath, filename, accessToken);
    console.log(`\n[✅] Drive links ready`);

    const elapsedTime = Math.round((Date.now() - startTime) / 1000);
    console.log(`[⏱️] Total time: ${elapsedTime}s\n`);

    // Return success
    return new Response(
      JSON.stringify({
        success: true,
        filename: filename,
        url: links.url,
        downloadUrl: links.downloadUrl,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error(`\n[❌] Error: ${errorMsg}\n`);

    return new Response(
      JSON.stringify({
        success: false,
        error: errorMsg,
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }
    );
  } finally {
    // Cleanup
    processingState.isProcessing = false;
    if (tmpFilePath) {
      try {
        await Deno.remove(tmpFilePath);
        console.log(`[🗑️] Cleaned temporary file\n`);
      } catch (cleanupError) {
        console.error(`[⚠️] Cleanup error (non-critical): ${cleanupError}`);
      }
    }
  }
}

// Start server
console.log(`\n${"=".repeat(60)}`);
console.log(`🎵 Music Bot Server v1.0`);
console.log(`Starting on port 8000...`);
console.log(`${"=".repeat(60)}\n`);

serve(handler, { port: 8000 });
