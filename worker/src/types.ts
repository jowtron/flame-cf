export interface Env {
  DB: D1Database;
  ICONS: R2Bucket;
  WHARF: Fetcher;          // Workers VPC service binding to the wharf daemon
  WHARF_PROJECT_ID: string;
  WHARF_TOKEN: string;
  WHARF_ROUTER: Fetcher;   // service binding to the wharf-router Worker (failover across nodes)
  ROUTER_TOKEN: string;    // router token scoped to project "flame"
  ADMIN_PASSWORD: string;  // wrangler secret put ADMIN_PASSWORD
  AUTH_RATE_LIMIT: RateLimit;  // brute-force throttle on POST /api/auth
}

// Workers native rate limiting binding. Not in @cloudflare/workers-types
// yet, so declare the surface we use.
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

// Raw D1 row shape — snake_case, integer bools. Internal to db.ts.
export interface AppRow {
  id: number;
  name: string;
  url: string;
  icon: string;
  description: string;
  is_pinned: 0 | 1;
  order_id: number | null;
  is_public: 0 | 1;
  invert_icon: 0 | 1;
  favicon_url: string | null;
  icon_r2_key: string | null;
  created_at: string;
  updated_at: string;
}

// API output shape — camelCase, real booleans. Matches the existing
// Flame React client's App interface so the existing reducers/components
// keep working with no field renames.
export interface App {
  id: number;
  name: string;
  url: string;
  icon: string;
  description: string;
  isPinned: boolean;
  orderId: number | null;
  isPublic: boolean;
  invertIcon: boolean;
  faviconUrl: string | null;
  iconR2Key: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AppInput {
  name: string;
  url: string;
  icon?: string;
  description?: string;
  isPinned?: boolean;
  isPublic?: boolean;
  invertIcon?: boolean;
  faviconUrl?: string | null;
  iconR2Key?: string | null;
}
