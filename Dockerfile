FROM denoland/deno:latest

# Install system dependencies: yt-dlp, ffmpeg, curl, and common utilities
RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    git \
    ca-certificates \
    && pip3 install --upgrade yt-dlp \
    && apt-get clean

# Create app directory
WORKDIR /app

# Copy server code
COPY server.ts .

# Create temp directory for processing
RUN mkdir -p /tmp && chmod 1777 /tmp

# Expose port (Render will use this)
EXPOSE 8000

# Health check (Render looks for this)
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD curl -f http://localhost:8000/health || exit 1

# Run the server
CMD ["deno", "run", "--allow-net", "--allow-env", "--allow-read", "--allow-write", "--unstable-process", "--unstable-fs", "server.ts"]
