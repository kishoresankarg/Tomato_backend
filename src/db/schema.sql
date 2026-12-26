CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) NOT NULL,
  email VARCHAR(255) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  name VARCHAR(120) NOT NULL,
  role ENUM('customer', 'restaurant', 'rider', 'admin') NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS restaurants (
  id CHAR(36) NOT NULL,
  owner_id CHAR(36) NOT NULL,
  name VARCHAR(160) NOT NULL,
  lat DOUBLE NOT NULL,
  lng DOUBLE NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (id),
  KEY idx_restaurants_owner (owner_id),
  CONSTRAINT fk_restaurants_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS riders (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  capacity INT NOT NULL DEFAULT 2,
  active_orders_count INT NOT NULL DEFAULT 0,
  is_online TINYINT(1) NOT NULL DEFAULT 0,
  last_seen_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (id),
  UNIQUE KEY uq_riders_user (user_id),
  KEY idx_riders_availability (is_online, active_orders_count, capacity),
  CONSTRAINT chk_riders_capacity_positive CHECK (capacity >= 1),
  CONSTRAINT chk_riders_active_non_negative CHECK (active_orders_count >= 0),
  CONSTRAINT chk_riders_active_lte_capacity CHECK (active_orders_count <= capacity),
  CONSTRAINT fk_riders_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orders (
  id CHAR(36) NOT NULL,
  customer_id CHAR(36) NOT NULL,
  restaurant_id CHAR(36) NOT NULL,
  rider_id CHAR(36) NULL,
  status ENUM('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED') NOT NULL DEFAULT 'PLACED',
  payment_status ENUM('PENDING', 'PAID', 'FAILED') NOT NULL DEFAULT 'PENDING',
  dispatch_status ENUM('UNASSIGNED', 'OFFERING', 'ASSIGNED', 'EXHAUSTED') NOT NULL DEFAULT 'UNASSIGNED',
  items_json JSON NOT NULL,
  total DECIMAL(10, 2) NOT NULL,
  pickup_lat DOUBLE NOT NULL,
  pickup_lng DOUBLE NOT NULL,
  dropoff_lat DOUBLE NOT NULL,
  dropoff_lng DOUBLE NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  version INT NOT NULL DEFAULT 1,
  accepted_at DATETIME(3) NULL,
  ready_at DATETIME(3) NULL,
  assigned_at DATETIME(3) NULL,
  picked_up_at DATETIME(3) NULL,
  delivered_at DATETIME(3) NULL,
  cancelled_at DATETIME(3) NULL,
  cancellation_reason VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  updated_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_orders_customer_idempotency (customer_id, idempotency_key),
  KEY idx_orders_restaurant (restaurant_id),
  KEY idx_orders_rider_status (rider_id, status),
  KEY idx_orders_status_dispatch (status, dispatch_status),
  CONSTRAINT chk_orders_total_non_negative CHECK (total >= 0),
  CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_orders_restaurant FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE RESTRICT,
  CONSTRAINT fk_orders_rider FOREIGN KEY (rider_id) REFERENCES riders(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS order_status_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id CHAR(36) NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NOT NULL,
  actor_id CHAR(36) NULL,
  actor_role VARCHAR(32) NOT NULL,
  note VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (id),
  KEY idx_history_order_created (order_id, created_at),
  CONSTRAINT fk_history_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id CHAR(36) NOT NULL,
  order_id CHAR(36) NOT NULL,
  rider_id CHAR(36) NOT NULL,
  status ENUM('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'SUPERSEDED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
  distance_km DECIMAL(8, 3) NOT NULL DEFAULT 0.000,
  offer_type ENUM('SINGLE', 'BATCH') NOT NULL DEFAULT 'SINGLE',
  detour_km DECIMAL(8, 3) NULL,
  surge_multiplier DECIMAL(4, 2) NOT NULL DEFAULT 1.00,
  attempt_number INT NOT NULL DEFAULT 1,
  offered_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  expires_at DATETIME(3) NOT NULL,
  responded_at DATETIME(3) NULL,
  accepted_order_lock CHAR(36) GENERATED ALWAYS AS (IF(status = 'ACCEPTED', order_id, NULL)) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uq_one_accepted_offer_per_order (accepted_order_lock),
  KEY idx_offers_order_status (order_id, status),
  KEY idx_offers_rider_status_expires (rider_id, status, expires_at),
  KEY idx_offers_pending_expires (status, expires_at),
  CONSTRAINT fk_offers_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT,
  CONSTRAINT fk_offers_rider FOREIGN KEY (rider_id) REFERENCES riders(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payment_events (
  id VARCHAR(128) NOT NULL,
  order_id CHAR(36) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  amount DECIMAL(10, 2) NOT NULL,
  raw_payload JSON NOT NULL,
  processed_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (id),
  KEY idx_payment_events_order (order_id),
  CONSTRAINT fk_payment_events_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS outbox_events (
  id CHAR(36) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  aggregate_id CHAR(36) NOT NULL,
  payload_json JSON NOT NULL,
  status ENUM('PENDING', 'PUBLISHED', 'FAILED') NOT NULL DEFAULT 'PENDING',
  attempts INT NOT NULL DEFAULT 0,
  last_error VARCHAR(255) NULL,
  available_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  published_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  PRIMARY KEY (id),
  KEY idx_outbox_pending (status, available_at),
  KEY idx_outbox_aggregate (aggregate_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
