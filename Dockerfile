FROM python:3.13-slim

LABEL org.opencontainers.image.title="Yield Engine" \
      org.opencontainers.image.description="Self-hosted margin-backed income portfolio & cash-flow analytics dashboard"

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    PORT=8420 \
    DATA_DIR=/app/data

COPY config.py db.py app.py ./
COPY services ./services
COPY static ./static

RUN groupadd -g 1000 yieldengine \
    && useradd -u 1000 -g 1000 -m -s /usr/sbin/nologin yieldengine \
    && mkdir -p /app/data \
    && chown -R yieldengine:yieldengine /app

USER yieldengine

EXPOSE 8420

VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c "import os, urllib.request; p = os.environ.get('PORT', '8420'); urllib.request.urlopen(f'http://127.0.0.1:{p}/api/auth/status', timeout=3)" || exit 1

CMD ["python", "app.py"]
