# =====================================================================
#  Music Bot – hardened image (June 2026)
#  Base = Deno (for the app server + as yt-dlp's JS runtime for nsig),
#  plus Python (yt-dlp), Node (PO-token generator), ffmpeg.
# =====================================================================
FROM denoland/deno:debian

# ---- System dependencies ----
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip \
      ffmpeg curl git ca-certificates \
      nodejs npm \
    && rm -rf /var/lib/apt/lists/*

# ---- yt-dlp (latest) + curl_cffi (enables --impersonate / TLS spoofing)
#      + the bgutil PO-token *plugin* for yt-dlp ----
RUN pip3 install --no-cache-dir --break-system-packages \
      "yt-dlp[default]" \
      curl_cffi \
      bgutil-ytdlp-pot-provider

# ---- Build the bgutil PO-token generator (script mode).
#      This is what makes traffic look like a real BotGuard-attested client.
#      Bump BGUTIL_VERSION to match the installed plugin if needed. ----
ARG BGUTIL_VERSION=1.3.1
RUN git clone --single-branch --branch ${BGUTIL_VERSION} \
      https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil \
    && cd /opt/bgutil/server \
    && npm ci \
    && npx tsc

WORKDIR /app
COPY server.ts .

RUN mkdir -p /tmp && chmod 1777 /tmp

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD curl -f http://localhost:8000/health || exit 1

# --allow-run is REQUIRED so the app can spawn yt-dlp (the original file
# was missing it). The unstable flags from the old version are dropped.
CMD ["deno", "run", \
     "--allow-net", "--allow-env", "--allow-read", "--allow-write", "--allow-run", \
     "server.ts"]
