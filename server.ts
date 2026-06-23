// server.ts
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { google } from "npm:googleapis";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

// אתחול לקוח Google Drive עם פרטי חשבון שירות
function getDriveClient() {
  const credentialsEnv = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_JSON");
  if (!credentialsEnv) {
    throw new Error("משתנה סביבה GOOGLE_SERVICE_ACCOUNT_JSON חסר");
  }

  const credentials = JSON.parse(credentialsEnv);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/drive.file"],
  });

  return google.drive({ version: "v3", auth });
}

// פונקציה להורדת השיר והמרתו ל-MP3
async function processAudio(url: string, outputPath: string): Promise<void> {
  // הרצת yt-dlp כמעטפת תהליך נפרד לכתיבה ישירה לדיסק
  const command = new Deno.Command("yt-dlp", {
    args: [
      "-x", // חילוץ אודיו בלבד
      "--audio-format", "mp3", // המרה ל-mp3
      "--audio-quality", "0", // האיכות הטובה ביותר
      "-4", // כפיית שימוש ב-IPv4 (עוזר לעקוף חסימות שרתים של יוטיוב ב-Render)
      "--extractor-args", "youtube:player_client=android", // התחזות למכשיר אנדרואיד למניעת זיהוי כבוט
      "-o", outputPath, // נתיב פלט ספציפי
      url,
    ],
    stdout: "piped",
    stderr: "piped",
  });

  const { code, stderr } = await command.output();
  
  if (code !== 0) {
    const errorString = new TextDecoder().decode(stderr);
    throw new Error(`שגיאת שורת פקודה ב-yt-dlp: ${errorString}`);
  }
}

// פונקציה להעלאה לדרייב, הגדרת הרשאות והחזרת קישור
async function uploadToDriveAndShare(filePath: string, fileName: string) {
  const drive = getDriveClient();

  // יצירת Metadata של הקובץ
  const fileMetadata = {
    name: fileName,
    mimeType: "audio/mpeg",
  };

  // הזרמת הקובץ ישירות מהדיסק (חיסכון בזיכרון RAM)
  const media = {
    mimeType: "audio/mpeg",
    body: fs.createReadStream(filePath),
  };

  // העלאת הקובץ
  const uploadResponse = await drive.files.create({
    requestBody: fileMetadata,
    media: media,
    fields: "id, webViewLink, webContentLink",
  });

  const fileId = uploadResponse.data.id;

  if (!fileId) throw new Error("שגיאה בקבלת מזהה קובץ מהדרייב.");

  // הגדרת הרשאות ציבוריות לקריאה בלבד (כדי שהמשתמש יוכל להוריד/לצפות)
  await drive.permissions.create({
    fileId: fileId,
    requestBody: {
      role: "reader",
      type: "anyone",
    },
  });

  return {
    url: uploadResponse.data.webViewLink,
    downloadUrl: uploadResponse.data.webContentLink,
  };
}

// פונקציית הניתוב הראשית (HTTP Handler)
async function handler(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  let tmpFilePath = "";

  try {
    const body = await req.json();
    const { url } = body;

    if (!url) {
      return new Response(JSON.stringify({ error: "נא לספק URL תקין" }), { status: 400 });
    }

    // הגדרת נתיב זמני ייחודי בזיכרון הדיסק
    const filename = `music_${randomUUID()}.mp3`;
    tmpFilePath = path.join("/tmp", filename);

    console.log(`[+] מתחיל תהליך עבור URL: ${url}`);
    
    // 1. הורדה והמרה ישירה ל- /tmp
    await processAudio(url, tmpFilePath);
    console.log(`[+] הורדה הושלמה, מעלה לדרייב: ${tmpFilePath}`);

    // 2. העלאה ל-Google Drive בזרם נתונים ויצירת קישור
    const driveLinks = await uploadToDriveAndShare(tmpFilePath, filename);
    console.log(`[+] העלאה הושלמה. קישור: ${driveLinks.url}`);

    // 3. החזרת המידע לסקרפט ב-GAS
    return new Response(JSON.stringify({
      success: true,
      filename: filename,
      url: driveLinks.url,
      downloadUrl: driveLinks.downloadUrl
    }), {
      headers: { "Content-Type": "application/json" }
    });

  } catch (error) {
    console.error("[-] שגיאה בתהליך:", error);
    return new Response(JSON.stringify({ success: false, error: error.message }), { status: 500 });
  } finally {
    // 4. ניקוי אגרסיבי: הסרת הקובץ מהדיסק הזמני כדי למנוע קריסת שרת בגלל חוסר מקום
    if (tmpFilePath && fs.existsSync(tmpFilePath)) {
      try {
        await Deno.remove(tmpFilePath);
        console.log(`[+] קובץ זמני נוקה: ${tmpFilePath}`);
      } catch (cleanupError) {
        console.error(`[-] שגיאה בניקוי הקובץ הזמני: ${cleanupError.message}`);
      }
    }
  }
}

// הפעלת השרת
serve(handler, { port: 8000 });
