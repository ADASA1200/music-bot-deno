# Dockerfile
FROM denoland/deno:ubuntu

# התקנת תלויות מערכת: ffmpeg ו-python3 (עבור yt-dlp)
RUN apt-get update && \
    apt-get install -y ffmpeg python3 wget && \
    rm -rf /var/lib/apt/lists/*

# התקנת yt-dlp בגרסה העדכנית ביותר
RUN wget https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -O /usr/local/bin/yt-dlp && \
    chmod a+rx /usr/local/bin/yt-dlp

# הגדרת תיקיית עבודה
WORKDIR /app

# העתקת קוד השרת אל תוך הקונטיינר
COPY server.ts .

# חשיפת הפורט שעליו השרת ירוץ
EXPOSE 8000

# הפעלת שרת Deno עם כל ההרשאות הנדרשות (רשת, קריאה וכתיבה לקבצים זמניים, גישה למשתני סביבה והרצת פקודות מערכת)
CMD ["run", "--allow-net", "--allow-read", "--allow-write", "--allow-env", "--allow-run", "server.ts"]
