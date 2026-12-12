# SunoDeal — Cloud Run Container Image (FastAPI + Static Frontend)
FROM python:3.12-slim

WORKDIR /app

# Install Python dependencies first to leverage Docker layer caching
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy backend and static frontend (mounted at "/" by FastAPI in main.py)
COPY main.py .
COPY static/ ./static/

# Cloud Run injects the PORT environment variable at runtime (defaults to 8080 locally)
CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8080}"]