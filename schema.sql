--
-- PostgreSQL database dump
--

\restrict hIhTvOV1fRGaiztvmoTBJ9a2M4a6E4EpCKKXZsR4sJ9TqPL78wNA64B88bVhvLe

-- Dumped from database version 16.16
-- Dumped by pg_dump version 16.16 (Ubuntu 16.16-1.pgdg24.04+1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pg_trgm; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;


--
-- Name: EXTENSION pg_trgm; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: human_escalations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.human_escalations (
    escalation_id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id character varying(64) NOT NULL,
    store_id character varying(32),
    escalation_category character varying(40) NOT NULL,
    assigned_team character varying(40) NOT NULL,
    topic_summary text NOT NULL,
    shopkeeper_utterance text,
    status character varying(24) DEFAULT 'CALLBACK_SCHEDULED'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT human_escalations_assigned_team_check CHECK (((assigned_team)::text = ANY ((ARRAY['SALES_SUPERVISOR'::character varying, 'CREDIT_DESK'::character varying, 'DELIVERY_OPS'::character varying, 'DISTRIBUTOR_SUPPORT'::character varying])::text[]))),
    CONSTRAINT human_escalations_escalation_category_check CHECK (((escalation_category)::text = ANY ((ARRAY['SCHEME_DISPUTE'::character varying, 'CREDIT_OR_BILLING'::character varying, 'DAMAGED_OR_MISSING_STOCK'::character varying, 'UNLISTED_PRODUCT_INQUIRY'::character varying, 'AGENT_UNCERTAINTY'::character varying, 'OTHER'::character varying])::text[]))),
    CONSTRAINT human_escalations_status_check CHECK (((status)::text = ANY ((ARRAY['CALLBACK_SCHEDULED'::character varying, 'IN_PROGRESS'::character varying, 'RESOLVED'::character varying])::text[])))
);


--
-- Name: order_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.order_items (
    item_id bigint NOT NULL,
    order_id uuid NOT NULL,
    sku_id character varying(32) NOT NULL,
    sku_name text NOT NULL,
    quantity integer NOT NULL,
    applied_scheme_id character varying(64),
    CONSTRAINT order_items_quantity_check CHECK ((quantity > 0))
);


--
-- Name: order_items_item_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.order_items_item_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: order_items_item_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.order_items_item_id_seq OWNED BY public.order_items.item_id;


--
-- Name: orders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orders (
    order_id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id text NOT NULL,
    status text DEFAULT 'CONFIRMED'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: product_master; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.product_master (
    sku_id character varying(32) NOT NULL,
    sku_name text NOT NULL,
    category text NOT NULL,
    brand text NOT NULL,
    variant text NOT NULL,
    pack_size text NOT NULL,
    mrp_inr numeric(8,2) NOT NULL,
    order_unit text NOT NULL,
    units_per_case integer NOT NULL,
    vernacular_aliases text[] DEFAULT '{}'::text[] NOT NULL,
    search_text text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT product_master_mrp_inr_check CHECK ((mrp_inr > (0)::numeric)),
    CONSTRAINT product_master_units_per_case_check CHECK ((units_per_case > 0))
);


--
-- Name: recommendation_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.recommendation_logs (
    log_id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id character varying(64) NOT NULL,
    store_id character varying(32) NOT NULL,
    sku_id character varying(64) NOT NULL,
    was_accepted boolean NOT NULL,
    conversation_synopsis text NOT NULL,
    rejection_reason_code character varying(40),
    rejection_details text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT recommendation_logs_rejection_reason_code_check CHECK (((rejection_reason_code IS NULL) OR ((rejection_reason_code)::text = ANY ((ARRAY['LOW_LOCAL_DEMAND'::character varying, 'HIGH_STOCK_ON_HAND'::character varying, 'LOW_RETAILER_MARGIN'::character varying, 'PRICE_POINT_MISMATCH'::character varying, 'CREDIT_LIMIT_CONCERN'::character varying, 'OTHER'::character varying])::text[]))))
);


--
-- Name: store_recommendations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.store_recommendations (
    recommendation_id uuid DEFAULT gen_random_uuid() NOT NULL,
    store_id character varying(32) NOT NULL,
    store_name character varying(120) NOT NULL,
    sku_id character varying(64) NOT NULL,
    priority_rank smallint NOT NULL,
    recommendation_reason text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT store_recommendations_priority_rank_check CHECK (((priority_rank >= 1) AND (priority_rank <= 3)))
);


--
-- Name: trade_schemes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.trade_schemes (
    scheme_id character varying(64) NOT NULL,
    sku_id character varying(64) NOT NULL,
    store_id character varying(32),
    min_qty integer NOT NULL,
    benefit_text text NOT NULL,
    valid_from date NOT NULL,
    valid_to date NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    CONSTRAINT trade_schemes_check CHECK ((valid_to >= valid_from)),
    CONSTRAINT trade_schemes_min_qty_check CHECK ((min_qty > 0))
);


--
-- Name: order_items item_id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items ALTER COLUMN item_id SET DEFAULT nextval('public.order_items_item_id_seq'::regclass);


--
-- Name: human_escalations human_escalations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.human_escalations
    ADD CONSTRAINT human_escalations_pkey PRIMARY KEY (escalation_id);


--
-- Name: order_items order_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_pkey PRIMARY KEY (item_id);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (order_id);


--
-- Name: orders orders_session_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_session_id_key UNIQUE (session_id);


--
-- Name: product_master product_master_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_master
    ADD CONSTRAINT product_master_pkey PRIMARY KEY (sku_id);


--
-- Name: product_master product_master_sku_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_master
    ADD CONSTRAINT product_master_sku_name_key UNIQUE (sku_name);


--
-- Name: recommendation_logs recommendation_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recommendation_logs
    ADD CONSTRAINT recommendation_logs_pkey PRIMARY KEY (log_id);


--
-- Name: recommendation_logs recommendation_logs_session_id_sku_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recommendation_logs
    ADD CONSTRAINT recommendation_logs_session_id_sku_id_key UNIQUE (session_id, sku_id);


--
-- Name: store_recommendations store_recommendations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.store_recommendations
    ADD CONSTRAINT store_recommendations_pkey PRIMARY KEY (recommendation_id);


--
-- Name: store_recommendations store_recommendations_store_id_sku_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.store_recommendations
    ADD CONSTRAINT store_recommendations_store_id_sku_id_key UNIQUE (store_id, sku_id);


--
-- Name: trade_schemes trade_schemes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trade_schemes
    ADD CONSTRAINT trade_schemes_pkey PRIMARY KEY (scheme_id);


--
-- Name: idx_escalations_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_escalations_session ON public.human_escalations USING btree (session_id);


--
-- Name: idx_product_master_brand; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_product_master_brand ON public.product_master USING btree (brand) WHERE (is_active = true);


--
-- Name: idx_product_master_search_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_product_master_search_trgm ON public.product_master USING gin (search_text public.gin_trgm_ops);


--
-- Name: idx_rec_logs_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_rec_logs_session ON public.recommendation_logs USING btree (session_id);


--
-- Name: idx_store_recs_store_rank; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_store_recs_store_rank ON public.store_recommendations USING btree (store_id, priority_rank) WHERE (is_active = true);


--
-- Name: idx_trade_schemes_sku_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trade_schemes_sku_active ON public.trade_schemes USING btree (sku_id, is_active, valid_from, valid_to);


--
-- Name: order_items order_items_applied_scheme_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_applied_scheme_id_fkey FOREIGN KEY (applied_scheme_id) REFERENCES public.trade_schemes(scheme_id);


--
-- Name: order_items order_items_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(order_id) ON DELETE CASCADE;


--
-- Name: order_items order_items_sku_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_sku_id_fkey FOREIGN KEY (sku_id) REFERENCES public.product_master(sku_id);


--
-- Name: recommendation_logs recommendation_logs_sku_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recommendation_logs
    ADD CONSTRAINT recommendation_logs_sku_id_fkey FOREIGN KEY (sku_id) REFERENCES public.product_master(sku_id);


--
-- Name: store_recommendations store_recommendations_sku_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.store_recommendations
    ADD CONSTRAINT store_recommendations_sku_id_fkey FOREIGN KEY (sku_id) REFERENCES public.product_master(sku_id);


--
-- Name: trade_schemes trade_schemes_sku_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trade_schemes
    ADD CONSTRAINT trade_schemes_sku_id_fkey FOREIGN KEY (sku_id) REFERENCES public.product_master(sku_id);


--
-- PostgreSQL database dump complete
--

\unrestrict hIhTvOV1fRGaiztvmoTBJ9a2M4a6E4EpCKKXZsR4sJ9TqPL78wNA64B88bVhvLe

