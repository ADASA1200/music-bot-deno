FROM denoland/deno:latest

התקנת תלויות מערכת בסיסיות (ללא צורך ב-pip)

RUN apt-get update && apt-get install -y 

python3 

ffmpeg 

curl 

ca-certificates 

&& apt-get clean

הורדת yt-dlp ישירות כקובץ הרצה (עוקף את חסימת האבטחה של פייתון)

RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp 

&& chmod a+rx /usr/local/bin/yt-dlp

הגדרת תיקיית עבודה

WORKDIR /app

העתקת קוד השרת

COPY server.ts .

יצירת תיקייה זמנית לעיבוד הקבצים

RUN mkdir -p /tmp && chmod 1777 /tmp

פתיחת פורט

EXPOSE 8000

בדיקת תקינות שהשרת חי

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 

CMD curl -f http://localhost:8000/health || exit 1

הפעלת השרת

CMD ["deno", "run", "--allow-net", "--allow-env", "--allow-read", "--allow-write", "--unstable-process", "--unstable-fs", "server.ts"]
