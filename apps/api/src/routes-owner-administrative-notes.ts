import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import type { CompanyContext, User } from "../../../packages/contracts/src/index.ts";
import { actor, handler, id, parse } from "./http.ts";
import { transaction, type Database } from "./db.ts";
import { companyAccess, currentActor, ownerOnly } from "./policies/access.ts";
import { deny, HttpError, missing } from "./errors.ts";
import { mutateMaster } from "./services/masters.ts";
import { audit } from "./services/audit.ts";
import { centralPageAllows, centralResourceAllows, centralResourcePolicies } from "./services/central-access-authorization.ts";
import { itemAdministrativeNotesResourceKey } from "./services/central-access-catalog.ts";

// Deliberately separate from the ordinary item/account DTO and PATCH routes:
// administrative notes use their own authorization and audit.
export const administrativeNotesSchema = z.object({
  notes: z.string().max(5000),
  expected: z.string().max(5000),
}).strict();

export const itemAdministrativeNotesPath = "/companies/:companyId/items/:id/administrative-notes";
const notePaths = {
  items: itemAdministrativeNotesPath,
  accounts: "/companies/:companyId/accounts/:id/administrative-notes",
} as const;

async function itemNotesAccess(db: Database, user: User, context: CompanyContext) {
  const cardPages = ["company.items", "company.item-card"];
  const policies = await centralResourcePolicies(db, context.company.id, [
    ...cardPages.map(key => "page:" + key),
    itemAdministrativeNotesResourceKey,
  ]);
  const positions = context.employee?.positions ?? [];
  const view = cardPages.every(key => centralPageAllows(policies, key, "view", user.owner, positions)) &&
    centralResourceAllows(policies, itemAdministrativeNotesResourceKey, "view", user.owner, positions);
  return {
    view,
    edit: view && centralResourceAllows(policies, itemAdministrativeNotesResourceKey, "edit", user.owner, positions),
  };
}

export function ownerAdministrativeNotesRoutes(
  pool: Pool,
  kinds: readonly (keyof typeof notePaths)[] = ["items", "accounts"],
): Router {
  const router = Router();
  for (const kind of kinds) {
    const table = kind;
    const permission = kind === "items" ? "items.view" : "accounts.view";
    const managePermission = kind === "items" ? undefined : "accounts.manage";
    const entity = kind === "items" ? "item" : "account";
    const path = notePaths[kind];

    router.get(path, handler(async (req, res) => {
      const companyId = id(req.params.companyId), recordId = id(req.params.id);
      const result = await transaction(pool, async (client) => {
        await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const user = await currentActor(client, actor(req), false);
        if (kind === "accounts") ownerOnly(user);
        const context = await companyAccess(client, user, companyId, permission);
        const access = kind === "items" ? await itemNotesAccess(client, user, context) : null;
        if (access && !access.view) deny("عرض الملاحظات الإدارية لهذا الصنف يتطلب إذنًا في مركز الصلاحيات.");
        const row = await client.query(
          `SELECT administrative_notes FROM ${table} WHERE company_id=$1 AND id=$2`,
          [companyId, recordId],
        );
        if (!row.rows[0]) missing();
        const notes = row.rows[0].administrative_notes as string;
        return access ? { notes, canEdit: access.edit } : { notes };
      });
      res.set("Cache-Control", "no-store").json(result);
    }));

    router.patch(path, handler(async (req, res) => {
      const companyId = id(req.params.companyId), recordId = id(req.params.id);
      const input = parse(administrativeNotesSchema, req.body);
      const notes = await mutateMaster(pool, req, managePermission,
        async (client, user, scopedCompanyId, context) => {
          if (scopedCompanyId !== companyId) missing();
          if (kind === "items") {
            const access = await itemNotesAccess(client, user, context);
            if (!access.edit) deny("تعديل الملاحظات الإدارية لهذا الصنف يتطلب إذنًا في مركز الصلاحيات.");
          } else {
            ownerOnly(user);
          }
          const result = await client.query(
            `SELECT administrative_notes FROM ${table} WHERE company_id=$1 AND id=$2 FOR UPDATE`,
            [companyId, recordId],
          );
          if (!result.rows[0]) missing();
          const previous = result.rows[0].administrative_notes as string;
          if (previous !== input.expected)
            throw new HttpError(409, "administrative_notes_conflict",
              "تغيرت الملاحظات الإدارية أثناء التحرير؛ انسخ تعديلاتك وأعد فتح الكرت.");
          if (previous === input.notes) return previous;
          await client.query(
            kind === "items"
              ? `UPDATE items SET administrative_notes=$3,revision=revision+1,
                   updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`
              : `UPDATE accounts SET administrative_notes=$3 WHERE company_id=$1 AND id=$2`,
            [companyId, recordId, input.notes],
          );
          // Record the operation, not the secret text: audit reports may be
          // visible to employees with broader operational permissions.
          await audit(client, user, kind === "items" ? "item.update" : "account.update",
            entity, recordId,
            { field: "administrativeNotes", private: true, changed: true },
            { field: "administrativeNotes", private: true, changed: true },
            companyId);
          return input.notes;
        },
      );
      res.set("Cache-Control", "no-store").json({ notes });
    }));
  }
  return router;
}
