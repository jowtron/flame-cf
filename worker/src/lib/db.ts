import type { App, AppInput, AppRow, Env } from "../types";

// Map a raw D1 row to the camelCase / boolean-typed API shape the
// React client expects. Centralises the snake_case ↔ camelCase boundary
// so route handlers can stay shape-agnostic.
function rowToApp(row: AppRow): App {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    icon: row.icon,
    description: row.description,
    isPinned: !!row.is_pinned,
    orderId: row.order_id,
    isPublic: !!row.is_public,
    invertIcon: !!row.invert_icon,
    faviconUrl: row.favicon_url,
    iconR2Key: row.icon_r2_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listApps(env: Env): Promise<App[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM apps ORDER BY order_id IS NULL, order_id ASC, id ASC`,
  ).all<AppRow>();
  return (results ?? []).map(rowToApp);
}

export async function getApp(env: Env, id: number): Promise<App | null> {
  const row = await env.DB.prepare(`SELECT * FROM apps WHERE id = ?`)
    .bind(id)
    .first<AppRow>();
  return row ? rowToApp(row) : null;
}

export async function createApp(env: Env, input: AppInput): Promise<App> {
  const next = await env.DB.prepare(
    `SELECT COALESCE(MAX(order_id), 0) + 1 AS next FROM apps`,
  ).first<{ next: number }>();

  const row = await env.DB.prepare(
    `INSERT INTO apps (name, url, icon, description, is_pinned, order_id, is_public, invert_icon, favicon_url, icon_r2_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
  )
    .bind(
      input.name,
      input.url,
      input.icon ?? "cancel",
      input.description ?? "",
      input.isPinned === false ? 0 : 1,
      next?.next ?? 1,
      input.isPublic === false ? 0 : 1,
      input.invertIcon ? 1 : 0,
      input.faviconUrl ?? null,
      input.iconR2Key ?? null,
    )
    .first<AppRow>();

  if (!row) throw new Error("insert failed");
  return rowToApp(row);
}

export async function updateApp(
  env: Env,
  id: number,
  patch: Partial<AppInput> & { iconR2Key?: string | null },
): Promise<App | null> {
  const fields: string[] = [];
  const values: unknown[] = [];

  const push = (col: string, val: unknown) => {
    fields.push(`${col} = ?`);
    values.push(val);
  };

  if (patch.name !== undefined) push("name", patch.name);
  if (patch.url !== undefined) push("url", patch.url);
  if (patch.icon !== undefined) push("icon", patch.icon);
  if (patch.description !== undefined) push("description", patch.description);
  if (patch.isPinned !== undefined) push("is_pinned", patch.isPinned ? 1 : 0);
  if (patch.isPublic !== undefined) push("is_public", patch.isPublic ? 1 : 0);
  if (patch.invertIcon !== undefined) push("invert_icon", patch.invertIcon ? 1 : 0);
  if (patch.faviconUrl !== undefined) push("favicon_url", patch.faviconUrl);
  if (patch.iconR2Key !== undefined) push("icon_r2_key", patch.iconR2Key);

  if (fields.length === 0) return getApp(env, id);

  fields.push("updated_at = datetime('now')");
  values.push(id);

  const row = await env.DB.prepare(
    `UPDATE apps SET ${fields.join(", ")} WHERE id = ? RETURNING *`,
  )
    .bind(...values)
    .first<AppRow>();
  return row ? rowToApp(row) : null;
}

export async function deleteApp(env: Env, id: number): Promise<App | null> {
  const row = await env.DB.prepare(`DELETE FROM apps WHERE id = ? RETURNING *`)
    .bind(id)
    .first<AppRow>();
  return row ? rowToApp(row) : null;
}

export async function reorderApps(env: Env, orderedIds: number[]): Promise<void> {
  const stmts = orderedIds.map((id, idx) =>
    env.DB.prepare(`UPDATE apps SET order_id = ?, updated_at = datetime('now') WHERE id = ?`).bind(
      idx + 1,
      id,
    ),
  );
  if (stmts.length > 0) await env.DB.batch(stmts);
}

export async function getConfig(env: Env): Promise<Record<string, unknown>> {
  const { results } = await env.DB.prepare(`SELECT key, value FROM config`).all<{
    key: string;
    value: string;
  }>();
  const out: Record<string, unknown> = {};
  for (const row of results ?? []) {
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      out[row.key] = row.value;
    }
  }
  return out;
}

export async function setConfig(
  env: Env,
  patch: Record<string, unknown>,
): Promise<void> {
  const stmts = Object.entries(patch).map(([k, v]) =>
    env.DB.prepare(
      `INSERT INTO config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(k, JSON.stringify(v)),
  );
  if (stmts.length > 0) await env.DB.batch(stmts);
}
