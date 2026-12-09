from contextlib import asynccontextmanager
import datetime
import os
from typing import List, Literal, Optional

from fastapi import FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles
from google import genai
from google.cloud.sql.connector import Connector, IPTypes
from pydantic import BaseModel, Field
import sqlalchemy
from sqlalchemy import text

RejectionReasonCode = Literal[
    "LOW_LOCAL_DEMAND",
    "HIGH_STOCK_ON_HAND",
    "LOW_RETAILER_MARGIN",
    "PRICE_POINT_MISMATCH",
    "CREDIT_LIMIT_CONCERN",
    "OTHER",
]

EscalationCategory = Literal[
    "SCHEME_DISPUTE",
    "CREDIT_OR_BILLING",
    "DAMAGED_OR_MISSING_STOCK",
    "UNLISTED_PRODUCT_INQUIRY",
    "AGENT_UNCERTAINTY",
    "OTHER",
]

AssignedTeam = Literal[
    "SALES_SUPERVISOR",
    "CREDIT_DESK",
    "DELIVERY_OPS",
    "DISTRIBUTOR_SUPPORT",
]


class SearchCatalogRequest(BaseModel):
  query: str
  store_id: Optional[str] = None
  limit: int = 5


class GetRecommendationsRequest(BaseModel):
  store_id: str


class OrderItemInput(BaseModel):
  sku_id: str
  quantity: int = Field(..., gt=0)
  applied_scheme_id: Optional[str] = None


class ConfirmOrderRequest(BaseModel):
  session_id: str
  store_id: Optional[str] = None
  items: List[OrderItemInput]


class LogRecommendationOutcomeRequest(BaseModel):
  session_id: str
  store_id: str
  sku_id: str
  was_accepted: bool
  conversation_synopsis: str
  rejection_reason_code: Optional[RejectionReasonCode] = None
  rejection_details: Optional[str] = None


class HumanCallbackRequest(BaseModel):
  session_id: str
  store_id: Optional[str] = None
  escalation_category: EscalationCategory
  assigned_team: AssignedTeam = "SALES_SUPERVISOR"
  topic_summary: str
  shopkeeper_utterance: Optional[str] = None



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


# # --- Pydantic Request / Response Models ---
# class SearchCatalogRequest(BaseModel):
#   query: str
#   store_id: Optional[str] = None
#   limit: int = 5


# class OrderLineItemIn(BaseModel):
#   sku_id: str = Field(..., min_length=1)
#   quantity: int = Field(..., gt=0)


# class ConfirmOrderRequest(BaseModel):
#   session_id: str = Field(
#       ..., min_length=1, description="Unique call/session idempotency key"
#   )
#   items: List[OrderLineItemIn] = Field(..., min_length=1)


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
  sql = text("""
        SELECT
            p.sku_id,
            p.sku_name,
            p.mrp_inr,
            p.order_unit,
            p.units_per_case,
            (p.mrp_inr * p.units_per_case) AS case_mrp_total,
            s.scheme_id,
            s.min_qty,
            s.benefit_text,
            GREATEST(
                similarity(p.sku_name, :q),
                word_similarity(:q, p.sku_name)
            ) AS score
        FROM product_master p
        LEFT JOIN trade_schemes s
            ON s.sku_id = p.sku_id
            AND s.is_active = TRUE
            AND CURRENT_DATE BETWEEN s.valid_from AND s.valid_to
            AND (s.store_id IS NULL OR s.store_id = :store_id)
        WHERE similarity(p.sku_name, :q) > 0.2
           OR word_similarity(:q, p.sku_name) > 0.3
           OR p.sku_name ILIKE :q_like
        ORDER BY score DESC
        LIMIT :lim
    """)
  with engine.connect() as conn:
    rows = (
        conn.execute(
            sql,
            {
                "q": req.query,
                "q_like": f"%{req.query}%",
                "store_id": req.store_id,
                "lim": req.limit,
            },
        )
        .mappings()
        .all()
    )

  matches = []
  for r in rows:
    has_scheme = r["scheme_id"] is not None
    matches.append({
        "sku_id": r["sku_id"],
        "sku_name": r["sku_name"],
        "mrp_inr": float(r["mrp_inr"]),
        "order_unit": r["order_unit"],
        "units_per_case": r["units_per_case"],
        "case_mrp_total": float(r["case_mrp_total"]),
        "scheme_status": (
            "ACTIVE_SCHEME" if has_scheme else "NO_ACTIVE_SCHEME"
        ),
        "active_scheme": (
            {
                "scheme_id": r["scheme_id"],
                "min_qty": r["min_qty"],
                "benefit_text": r["benefit_text"],
            }
            if has_scheme
            else None
        ),
    })
  return {"matches": matches}


@app.post("/api/tools/confirm-order")
def confirm_order(req: ConfirmOrderRequest):
  if not req.items:
    raise HTTPException(status_code=400, detail="Order must contain at least one item.")

  with engine.begin() as conn:
    # Idempotency check
    existing = (
        conn.execute(
            text("SELECT order_id::text FROM orders WHERE session_id = :sid"),
            {"sid": req.session_id},
        )
        .mappings()
        .first()
    )
    if existing:
      return {
          "order_id": existing["order_id"],
          "short_ref": existing["order_id"][:8].upper(),
          "status": "ALREADY_CONFIRMED",
      }

    validated_items = []
    estimated_total_mrp = 0.0

    for item in req.items:
      # 1. Verify SKU exists in product_master
      prod = (
          conn.execute(
              text("""
                    SELECT sku_id, sku_name, mrp_inr, units_per_case
                    FROM product_master
                    WHERE sku_id = :sku_id
                """),
              {"sku_id": item.sku_id},
          )
          .mappings()
          .first()
      )
      if not prod:
        raise HTTPException(
            status_code=400,
            detail=f"INVALID_SKU: {item.sku_id} not found in product_master.",
        )

      # 2. Deterministic Scheme Validator (Anti-Hallucination Guardrail)
      if item.applied_scheme_id:
        scheme = (
            conn.execute(
                text("""
                        SELECT scheme_id, sku_id, store_id, min_qty, benefit_text
                        FROM trade_schemes
                        WHERE scheme_id = :sch_id
                          AND is_active = TRUE
                          AND CURRENT_DATE BETWEEN valid_from AND valid_to
                    """),
                {"sch_id": item.applied_scheme_id},
            )
            .mappings()
            .first()
        )
        if not scheme or scheme["sku_id"] != item.sku_id:
          raise HTTPException(
              status_code=400,
              detail=(
                  f"SCHEME_INELIGIBLE: Scheme '{item.applied_scheme_id}' is not"
                  f" active for SKU '{item.sku_id}'."
              ),
          )
        if scheme["store_id"] and scheme["store_id"] != req.store_id:
          raise HTTPException(
              status_code=400,
              detail=(
                  f"SCHEME_INELIGIBLE: Scheme '{item.applied_scheme_id}' is"
                  f" restricted to store '{scheme['store_id']}'."
              ),
          )
        if item.quantity < scheme["min_qty"]:
          raise HTTPException(
              status_code=400,
              detail=(
                  f"SLAB_NOT_MET: Scheme '{item.applied_scheme_id}' requires at"
                  f" least {scheme['min_qty']} units, but only {item.quantity}"
                  " ordered."
              ),
          )

      line_mrp = float(prod["mrp_inr"]) * prod["units_per_case"] * item.quantity
      estimated_total_mrp += line_mrp
      validated_items.append({
          "sku_id": prod["sku_id"],
          "sku_name": prod["sku_name"],
          "quantity": item.quantity,
          "applied_scheme_id": item.applied_scheme_id,
      })

    # 3. Persist order (orders table schema untouched)
    order_row = (
        conn.execute(
            text("""
                INSERT INTO orders (session_id, status)
                VALUES (:sid, 'CONFIRMED')
                RETURNING order_id::text
            """),
            {"sid": req.session_id},
        )
        .mappings()
        .first()
    )
    order_id = order_row["order_id"]

    for vi in validated_items:
      conn.execute(
          text("""
                INSERT INTO order_items (order_id, sku_id, sku_name, quantity, applied_scheme_id)
                VALUES (:oid, :sku_id, :sku_name, :qty, :sch_id)
            """),
          {
              "oid": order_id,
              "sku_id": vi["sku_id"],
              "sku_name": vi["sku_name"],
              "qty": vi["quantity"],
              "sch_id": vi["applied_scheme_id"],
          },
      )

  return {
      "order_id": order_id,
      "short_ref": order_id[:8].upper(),
      "status": "CONFIRMED",
      "estimated_total_mrp": round(estimated_total_mrp, 2),
      "items_count": len(validated_items),
  }

@app.post("/api/tools/get-recommendations")
def get_recommendations(req: GetRecommendationsRequest):
  sql = text("""
        SELECT
            r.store_id,
            r.store_name,
            r.priority_rank,
            r.recommendation_reason,
            p.sku_id,
            p.sku_name,
            p.mrp_inr,
            p.order_unit,
            p.units_per_case,
            (p.mrp_inr * p.units_per_case) AS case_mrp_total,
            s.scheme_id,
            s.min_qty,
            s.benefit_text
        FROM store_recommendations r
        JOIN product_master p ON r.sku_id = p.sku_id
        LEFT JOIN trade_schemes s
            ON s.sku_id = p.sku_id
            AND s.is_active = TRUE
            AND CURRENT_DATE BETWEEN s.valid_from AND s.valid_to
            AND (s.store_id IS NULL OR s.store_id = r.store_id)
        WHERE r.store_id = :store_id
          AND r.is_active = TRUE
        ORDER BY r.priority_rank ASC
    """)
  with engine.connect() as conn:
    rows = conn.execute(sql, {"store_id": req.store_id}).mappings().all()

  if not rows:
    raise HTTPException(
        status_code=404,
        detail=f"No active recommendations found for store_id '{req.store_id}'.",
    )

  recs = []
  for r in rows:
    has_scheme = r["scheme_id"] is not None
    recs.append({
        "priority_rank": r["priority_rank"],
        "sku_id": r["sku_id"],
        "sku_name": r["sku_name"],
        "mrp_inr": float(r["mrp_inr"]),
        "order_unit": r["order_unit"],
        "units_per_case": r["units_per_case"],
        "case_mrp_total": float(r["case_mrp_total"]),
        "recommendation_reason": r["recommendation_reason"],
        "scheme_status": (
            "ACTIVE_SCHEME" if has_scheme else "NO_ACTIVE_SCHEME"
        ),
        "active_scheme": (
            {
                "scheme_id": r["scheme_id"],
                "min_qty": r["min_qty"],
                "benefit_text": r["benefit_text"],
            }
            if has_scheme
            else None
        ),
    })

  return {
      "store_id": rows[0]["store_id"],
      "store_name": rows[0]["store_name"],
      "recommendations": recs,
  }


@app.post("/api/tools/log-recommendation-outcome")
def log_recommendation_outcome(req: LogRecommendationOutcomeRequest):
  if not req.was_accepted and not req.rejection_reason_code:
    raise HTTPException(
        status_code=400,
        detail="rejection_reason_code is required when was_accepted is false.",
    )

  sql = text("""
        INSERT INTO recommendation_logs (
            session_id, store_id, sku_id, was_accepted,
            conversation_synopsis, rejection_reason_code, rejection_details
        )
        VALUES (
            :sid, :store_id, :sku_id, :accepted,
            :synopsis, :reason_code, :details
        )
        ON CONFLICT (session_id, sku_id) DO UPDATE SET
            was_accepted = EXCLUDED.was_accepted,
            conversation_synopsis = EXCLUDED.conversation_synopsis,
            rejection_reason_code = EXCLUDED.rejection_reason_code,
            rejection_details = EXCLUDED.rejection_details
        RETURNING log_id::text
    """)
  with engine.begin() as conn:
    row = (
        conn.execute(
            sql,
            {
                "sid": req.session_id,
                "store_id": req.store_id,
                "sku_id": req.sku_id,
                "accepted": req.was_accepted,
                "synopsis": req.conversation_synopsis,
                "reason_code": (
                    None if req.was_accepted else req.rejection_reason_code
                ),
                "details": None if req.was_accepted else req.rejection_details,
            },
        )
        .mappings()
        .first()
    )

  return {"log_id": row["log_id"], "status": "LOGGED"}


@app.post("/api/tools/request-human-callback")
def request_human_callback(req: HumanCallbackRequest):
  sql = text("""
        INSERT INTO human_escalations (
            session_id, store_id, escalation_category,
            assigned_team, topic_summary, shopkeeper_utterance
        )
        VALUES (
            :sid, :store_id, :cat, :team, :summary, :utterance
        )
        RETURNING escalation_id::text
    """)
  with engine.begin() as conn:
    row = (
        conn.execute(
            sql,
            {
                "sid": req.session_id,
                "store_id": req.store_id,
                "cat": req.escalation_category,
                "team": req.assigned_team,
                "summary": req.topic_summary,
                "utterance": req.shopkeeper_utterance,
            },
        )
        .mappings()
        .first()
    )

  esc_id = row["escalation_id"]
  return {
      "escalation_id": esc_id,
      "short_ref": esc_id[:8].upper(),
      "assigned_team": req.assigned_team,
      "status": "CALLBACK_SCHEDULED",
  }


@app.get("/api/dashboard/summary")
def dashboard_summary(limit: int = 10):
  with engine.connect() as conn:
    orders = (
        conn.execute(
            text("""
                SELECT o.order_id::text, o.session_id, o.created_at,
                       i.sku_id, i.sku_name, i.quantity, i.applied_scheme_id
                FROM orders o
                JOIN order_items i ON o.order_id = i.order_id
                ORDER BY o.created_at DESC
                LIMIT :lim
            """),
            {"lim": limit},
        )
        .mappings()
        .all()
    )

    rec_logs = (
        conn.execute(
            text("""
                SELECT log_id::text, session_id, store_id, sku_id,
                       was_accepted, conversation_synopsis,
                       rejection_reason_code, rejection_details, created_at
                FROM recommendation_logs
                ORDER BY created_at DESC
                LIMIT :lim
            """),
            {"lim": limit},
        )
        .mappings()
        .all()
    )

    escalations = (
        conn.execute(
            text("""
                SELECT escalation_id::text, session_id, store_id,
                       escalation_category, assigned_team,
                       topic_summary, status, created_at
                FROM human_escalations
                ORDER BY created_at DESC
                LIMIT :lim
            """),
            {"lim": limit},
        )
        .mappings()
        .all()
    )

  return {
      "recent_orders": [dict(r) for r in orders],
      "recommendation_logs": [dict(r) for r in rec_logs],
      "human_escalations": [dict(r) for r in escalations],
  }


# Serve the frontend from the /static directory (MUST remain at bottom)
app.mount("/", StaticFiles(directory="static", html=True), name="static")