FROM python:3.12-slim-bookworm

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app/ .
COPY extension/ ./extension/
# signed .xpi from the latest GitHub release (the workflow puts it here; empty in a local build)
COPY extension-signed/ ./extension-signed/

ENV DOWNLOAD_ROOT=/downloads CONFIG_DIR=/config PYTHONUNBUFFERED=1
EXPOSE 8383

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request,sys; urllib.request.urlopen('http://127.0.0.1:8383/api/health')" || exit 1

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8383"]
