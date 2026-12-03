from contextlib import asynccontextmanager
import datetime
import os
from typing import List
from uuid import UUID

from fastapi import FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles
from google import genai
from google.cloud.sql.connector import Connector, IPTypes
from pydantic import BaseModel, Field
import sqlalchemy
from sqlalchemy import text

# --- Gemini Client (v1alpha required for ephemeral tokens) ---
gemini_client = genai.Client(
    api_key=os.environ.get("GEMINI_API_KEY"),
    http_options={"api_version": "v1alpha"},
)

# --- Cloud SQL Connection Pool Setup ---
connector: Connector | None = None
engine: sqlalchemy.Engine | None = None


def init_db_engine() -> sqlalchemy.Engine:
  global connector
  instance_connection_name = os.environ["INSTANCE_CONNECTION_NAME"]
  db_user = os.environ.get("DB_USER", "postgres")
  db_pass = os.environ["DB_PASS"]
  db_name = os.environ.get("DB_NAME", "sunodeal_db")
  ip_type = (
      IPTypes.PRIVATE
      if os.environ.get("DB_PRIVATE_IP", "").lower() == "true"
      else IPTypes.PUBLIC
  )

  connector = Connector(ip_type=ip_type)

  def getconn():
    return connector.connect(
        instance_connection_name,
        "pg8000",
        user=db_user,
        password=db_pass,
        db=db_name,
    )

  return sqlalchemy.create_engine(
      "postgresql+pg8000://",
      creator=getconn,
      pool_size=5,
      max_overflow=2,
      pool_timeout=30,
      pool_recycle=1800,
      pool_pre_ping=True,
  )


@asynccontextmanager
async def lifespan(app: FastAPI):
  global engine
  engine = init_db_engine()
  yield
  if engine:
    engine.dispose()
  if connector:
    connector.close()


app = FastAPI(lifespan=lifespan)


# --- Pydantic Request / Response Models ---
class SearchCatalogRequest(BaseModel):
  query: str = Field(
      ..., min_length=1, description="Spoken product name, brand, or price cue"
  )
  limit: int = Field(default=6, ge=1, le=10)


class OrderLineItemIn(BaseModel):
  sku_id: str = Field(..., min_length=1)
  quantity: int = Field(..., gt=0)


class ConfirmOrderRequest(BaseModel):
  session_id: str = Field(
      ..., min_length=1, description="Unique call/session idempotency key"
  )
  items: List[OrderLineItemIn] = Field(..., min_length=1)


# --- API Routes (MUST stay above StaticFiles mount) ---
@app.get("/api/health")
def health_check():
  with engine.connect() as conn:
    sku_count = conn.execute(
        text("SELECT COUNT(*) FROM product_master WHERE is_active = TRUE")
    ).scalar()
  return {"status": "ok", "active_skus": sku_count}


@app.post("/api/token")
def create_ephemeral_token():
  now = datetime.datetime.now(datetime.timezone.utc)
  token = gemini_client.auth_tokens.create(
      config={
          "uses": 1,
          "expire_time": now + datetime.timedelta(minutes=30),
          "new_session_expire_time": now + datetime.timedelta(minutes=2),
      }
  )
  return {"token": token.name}


@app.post("/api/tools/search-catalog")
def search_catalog(req: SearchCatalogRequest):
  clean_query = req.query.strip().lower()
  sql = text("""
        SELECT
            sku_id,
            sku_name,
            brand,
            variant,
            pack_size,
            mrp_inr::float AS mrp_inr,
            order_unit,
            units_per_case,
            ROUND(word_similarity(:q, search_text)::numeric, 3)::float AS match_score
        FROM product_master
        WHERE is_active = TRUE
          AND word_similarity(:q, search_text) > 0.15
        ORDER BY match_score DESC, mrp_inr ASC
        LIMIT :lim
    """)

  with engine.connect() as conn:
    rows = (
        conn.execute(sql, {"q": clean_query, "lim": req.limit})
        .mappings()
        .all()
    )

  return {
      "query": req.query,
      "matches": [dict(r) for r in rows],
  }


@app.post("/api/tools/confirm-order")
def confirm_order(req: ConfirmOrderRequest):
  # Merge duplicate sku_ids if the model passed the same SKU twice
  merged_qty: dict[str, int] = {}
  for item in req.items:
    merged_qty[item.sku_id] = merged_qty.get(item.sku_id, 0) + item.quantity

  with engine.begin() as conn:
    # 1. Idempotency check: if this session already committed an order, return it
    existing = (
        conn.execute(
            text(
                "SELECT order_id, status FROM orders WHERE session_id = :sid"
            ),
            {"sid": req.session_id},
        )
        .mappings()
        .first()
    )

    if existing:
      existing_items = (
          conn.execute(
              text(
                  "SELECT sku_id, sku_name, quantity FROM order_items WHERE"
                  " order_id = :oid"
              ),
              {"oid": existing["order_id"]},
          )
          .mappings()
          .all()
      )
      return {
          "order_id": str(existing["order_id"]),
          "status": existing["status"],
          "idempotent_replay": True,
          "confirmed_items": [dict(i) for i in existing_items],
      }

    # 2. Validate all sku_ids against product_master and fetch canonical sku_names
    sku_ids = list(merged_qty.keys())
    lookup_sql = text("""
            SELECT sku_id, sku_name, order_unit, mrp_inr::float AS mrp_inr
            FROM product_master
            WHERE is_active = TRUE AND sku_id = ANY(:sku_ids)
        """)
    catalog_rows = (
        conn.execute(lookup_sql, {"sku_ids": sku_ids}).mappings().all()
    )
    catalog_map = {r["sku_id"]: dict(r) for r in catalog_rows}

    missing = [sid for sid in sku_ids if sid not in catalog_map]
    if missing:
      raise HTTPException(
          status_code=400,
          detail=f"Unknown or inactive sku_id(s): {', '.join(missing)}",
      )

    # 3. Insert order header
    order_row = (
        conn.execute(
            text("""
                INSERT INTO orders (session_id, status)
                VALUES (:sid, 'CONFIRMED')
                RETURNING order_id, status
            """),
            {"sid": req.session_id},
        )
        .mappings()
        .one()
    )
    order_id: UUID = order_row["order_id"]

    # 4. Insert canonical line items
    confirmed_items = []
    insert_item_sql = text("""
            INSERT INTO order_items (order_id, sku_id, sku_name, quantity)
            VALUES (:oid, :sid, :sname, :qty)
        """)
    for sid, qty in merged_qty.items():
      canonical = catalog_map[sid]
      conn.execute(
          insert_item_sql,
          {
              "oid": order_id,
              "sid": sid,
              "sname": canonical["sku_name"],
              "qty": qty,
          },
      )
      confirmed_items.append({
          "sku_id": sid,
          "sku_name": canonical["sku_name"],
          "quantity": qty,
          "order_unit": canonical["order_unit"],
      })

  return {
      "order_id": str(order_id),
      "status": "CONFIRMED",
      "idempotent_replay": False,
      "confirmed_items": confirmed_items,
  }


# Serve the frontend from the /static directory (MUST remain at bottom)
app.mount("/", StaticFiles(directory="static", html=True), name="static")