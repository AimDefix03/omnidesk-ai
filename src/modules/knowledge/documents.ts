import type { ActorContext } from "@/modules/identity/actor";
import { requireRole, uuidPattern } from "@/modules/identity/actor";
import { getPool } from "@/modules/identity/db";
import { ApiError } from "@/modules/identity/http";

export type KnowledgeDocument = {
  id: string;
  title: string;
  body: string;
  status: "draft" | "published";
  revision: number;
  updatedAt: string;
};

type KnowledgeRow = {
  id: string;
  title: string;
  body: string;
  status: "draft" | "published";
  revision: number;
  updated_at: Date;
};

function mapDocument(row: KnowledgeRow): KnowledgeDocument {
  return { id: row.id, title: row.title, body: row.body, status: row.status, revision: row.revision, updatedAt: row.updated_at.toISOString() };
}

export function parseDocument(input: Record<string, unknown>): { title: string; body: string } {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!title || title.length > 120 || !body || body.length > 5000) {
    throw new ApiError(422, "invalid_knowledge", "Title must be 1–120 characters and body 1–5000 characters");
  }
  return { title, body };
}

export async function listDocuments(actor: ActorContext): Promise<KnowledgeDocument[]> {
  const result = await getPool().query<KnowledgeRow>(
    `SELECT d.id, d.title, d.body, d.status, d.revision, d.updated_at
       FROM app.knowledge_documents d
       JOIN app.memberships m ON m.organization_id = d.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL
      WHERE d.organization_id = $1 AND (m.role IN ('owner', 'admin') OR d.status = 'published')
      ORDER BY d.updated_at DESC, d.id DESC LIMIT 100`,
    [actor.organizationId, actor.userId],
  );
  return result.rows.map(mapDocument);
}

export async function createDraft(actor: ActorContext, input: { title: string; body: string }): Promise<KnowledgeDocument> {
  requireRole(actor, ["owner", "admin"]);
  const result = await getPool().query<KnowledgeRow>(
    `INSERT INTO app.knowledge_documents (organization_id, title, body, created_by_user_id, updated_by_user_id)
     SELECT $1, $3, $4, m.user_id, m.user_id
       FROM app.memberships m
      WHERE m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
     RETURNING id, title, body, status, revision, updated_at`,
    [actor.organizationId, actor.userId, input.title, input.body],
  );
  if (!result.rows[0]) throw new ApiError(403, "forbidden", "Insufficient permissions");
  return mapDocument(result.rows[0]);
}

export async function assertDocumentWriteAccess(actor: ActorContext, id: string): Promise<void> {
  requireRole(actor, ["owner", "admin"]);
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_document", "Invalid document selector");
  const result = await getPool().query(
    `SELECT 1 FROM app.knowledge_documents d
       JOIN app.memberships m ON m.organization_id = d.organization_id
      WHERE d.id = $3 AND d.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL
        AND m.role IN ('owner', 'admin')`,
    [actor.organizationId, actor.userId, id],
  );
  if (!result.rows[0]) throw new ApiError(404, "document_not_found", "Document not found or already in requested state");
}

export async function setDocumentStatus(actor: ActorContext, id: string, status: "draft" | "published"): Promise<KnowledgeDocument> {
  requireRole(actor, ["owner", "admin"]);
  if (!uuidPattern.test(id)) throw new ApiError(400, "invalid_document", "Invalid document selector");
  const result = await getPool().query<KnowledgeRow>(
    `UPDATE app.knowledge_documents d
        SET status = $4, revision = d.revision + 1, updated_by_user_id = $2,
            updated_at = CURRENT_TIMESTAMP,
            published_at = CASE WHEN $4 = 'published' THEN CURRENT_TIMESTAMP ELSE NULL END
       FROM app.memberships m
      WHERE d.id = $3 AND d.organization_id = $1
        AND m.organization_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL AND m.role IN ('owner', 'admin')
        AND d.status <> $4
     RETURNING d.id, d.title, d.body, d.status, d.revision, d.updated_at`,
    [actor.organizationId, actor.userId, id, status],
  );
  if (!result.rows[0]) throw new ApiError(404, "document_not_found", "Document not found or already in requested state");
  return mapDocument(result.rows[0]);
}

export type KnowledgeSource = { id: string; title: string; excerpt: string; revision: number };

const stopwords = new Set(["come", "cosa", "dove", "quando", "quale", "quali", "sono", "avete", "della", "delle", "degli", "perche", "posso", "vorrei", "sapere"]);

export async function lookupBusinessInfo(actor: ActorContext, question: string): Promise<KnowledgeSource[]> {
  const result = await getPool().query<Pick<KnowledgeRow, "id" | "title" | "body" | "revision">>(
    `SELECT d.id, d.title, d.body, d.revision
       FROM app.knowledge_documents d
       JOIN app.memberships m ON m.organization_id = d.organization_id AND m.user_id = $2 AND m.revoked_at IS NULL
      WHERE d.organization_id = $1 AND d.status = 'published'
      ORDER BY d.updated_at DESC, d.id DESC LIMIT 100`,
    [actor.organizationId, actor.userId],
  );
  const tokens = [...new Set(question.toLocaleLowerCase("it").normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter((token) => !stopwords.has(token));
  return result.rows
    .map((row) => {
      const text = `${row.title} ${row.body}`.toLocaleLowerCase("it").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const score = tokens.reduce((sum, token) => sum + (text.includes(token) ? 1 : 0), 0);
      return { row, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ row }) => ({ id: row.id, title: row.title, excerpt: row.body.slice(0, 1200), revision: row.revision }));
}
