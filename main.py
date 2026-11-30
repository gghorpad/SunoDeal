import datetime
import os
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from google import genai

app = FastAPI()

# Ephemeral tokens require v1alpha / v1beta
client = genai.Client(
    api_key=os.environ.get("GEMINI_API_KEY"),
    http_options={"api_version": "v1alpha"},
)


@app.post("/api/token")
async def create_ephemeral_token():
  now = datetime.datetime.now(datetime.timezone.utc)
  # Create a single-use token valid for 30 minutes
  token = client.auth_tokens.create(
      config={
          "uses": 1,
          "expire_time": now + datetime.timedelta(minutes=30),
          "new_session_expire_time": now + datetime.timedelta(minutes=2),
      }
  )
  return {"token": token.name}


# Serve the frontend from the /static directory
app.mount("/", StaticFiles(directory="static", html=True), name="static")