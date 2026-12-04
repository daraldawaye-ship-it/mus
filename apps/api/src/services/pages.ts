import { canSeeRecentItemPhotos, recentItemPhotosPage } from "../../../../packages/contracts/src/recent-item-photos.ts";
import { canUseMissingItemPhotos, missingItemPhotoPage } from "../../../../packages/contracts/src/missing-item-photo-shelves.ts";
import {canManageAllLegalCases} from "./legal-followup-notification-scope.ts";
import type { Request } from "express";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import {
  pageActions,
  pageByKey,
  pageDefinitions,
  pageHref,
  pageRuleAllows,
  type CompanyContext,
  type PageAction,
  type PageDefinition,
  type PageEntry,
  type PageReference,
  type ResolvedPage,
  type User,
} from "../../../../packages/contracts/src/index.ts";
import type { Database } from "../db.ts";
import { companyAccess } from "../policies/access.ts";
import { HttpError, missing } from "../errors.ts";
import { companyOverviewHiddenPageKeys } from "./company-overview-page-visibility.ts";
import {
  permissionRuleEffects,
  pagePermissionAliases,
  requirementForAction,
  type RuleEffect,
} from "./permission-rules.ts";

import { hasMarketAdmin1 } from "../market/admin1.ts";
import { memoFollowerSql } from "./memo-followers.ts";
import { centralPagePolicies, centralPageAllows } from "./central-access-authorization.ts";

async function directoryPermissionState(
  db: Database,
  user: User,
  companyId: number | null,
) {
  const context = companyId ? await companyAccess(db, user, companyId) : null;
  const effects =
    context?.employee && !context.general
      ? await permissionRuleEffects(db, companyId!, context.employee.id)
      : new Map<string, "allow" | "deny">();
  const baseContext =
    context && !context.general
      ? { ...context, permissions: [...(context.employee?.permissions ?? [])] }
      : context;
  if (baseContext && !baseContext.general) {
    // Mirror the scoped cashier-position grant used by companyAccess. Only
    // this employee's own box is visible; no generic finance access is added.
    if (baseContext.employee?.positions.includes("cashier") &&
        !baseContext.permissions.includes("finance.own-cashbox.view")) {
      baseContext.permissions.push("finance.own-cashbox.view");
    }
    for (const module of [
      "accounts",
      "currencies",
      "locations",
      "items",
      "commerce",
      "inventory",
    ] as const) {
      if (
        baseContext.permissions.includes(`${module}.manage`) &&
        !baseContext.permissions.includes(`${module}.view`)
      )
        baseContext.permissions.push(`${module}.view`);
    }
    if (
      baseContext.permissions.includes("inventory.post") &&
      !baseContext.permissions.includes("inventory.view")
    )
      baseContext.permissions.push("inventory.view");
    if (
      (baseContext.permissions.includes("finance.post") ||
        baseContext.permissions.includes("finance.manage")) &&
      !baseContext.permissions.includes("finance.view")
    )
      baseContext.permissions.push("finance.view");
  }
  return { context, baseContext, effects };
}

function directoryActionAllowed(
  definition: PageDefinition,
  action: PageAction,
  user: User,
  context: CompanyContext | null,
  effects: Map<string, RuleEffect>,
): boolean {
  const aliases = pagePermissionAliases(definition.key, action);
  if (!context?.general && aliases.some((key) => effects.get(key) === "deny"))
    return false;
  if (
    !context?.general &&
    definition.actions[action]?.role === "permissions" &&
    aliases.some(
      (key) =>
        effects.get(key) === "allow" &&
        definition.actions[action]!.permissions.every((permission) =>
          requirementForAction(key).includes(permission),
        ),
    )
  )
    return true;
  return pageRuleAllows(definition.actions[action], user, context);
}

/**
 * Check the exact current account/ledger/action grants independently of page
 * flags. Call before confirming an accepted UUID, then use
 * assertRequestPagesEnabled for a new action. No action grant implies its views.
 */
export async function assertAccountBalanceAccess(
  db: Database,
  user: User,
  companyId: number,
  action?: "followup" | "approve",
): Promise<void> {
  if (action && user.suspended)
    throw new HttpError(403, "forbidden", "الحساب موقوف عن المشاركة");
  const { baseContext, effects } = await directoryPermissionState(
    db,
    user,
    companyId,
  );
  const central = await centralPagePolicies(db, companyId);
  const positions = baseContext?.employee?.positions ?? [];
  const required: Array<[string, PageAction]> = [
    ["company.accounts", "view"],
    ["company.account-ledger", "view"],
    ["company.account-statistics", "view"],
  ];
  if (action)
    required.push([
      "company.account-statistics",
      action === "followup" ? "create" : "post",
    ]);
  for (const [key, requiredAction] of required) {
    const definition = pageByKey(key);
    if (
      !definition ||
      !(requiredAction === "view"
        ? centralPageAllows(central, key, "view", user.owner, positions)
        : directoryActionAllowed(
            definition, requiredAction, user, baseContext, effects,
          ))
    )
      throw new HttpError(
        403,
        "forbidden",
        "لا تملك صلاحية إجراء الحساب المطلوبة.",
      );
  }
}

export async function directoryEntries(
  db: Database,
  user: User,
  companyId: number | null,
  includeOverviewVisibility = false,
): Promise<PageEntry[]> {
  const { context, baseContext, effects } = await directoryPermissionState(
    db,
    user,
    companyId,
  );
  // Legal files default to the owner. The owner can grant access separately
  // to individual cases; users without any grant should not see this page.
  const userDescriptionsVisible = companyId === null && !user.suspended && !user.archived &&
    (user.owner || await hasMarketAdmin1(db, user));
  const generalTableVisible = user.owner || Boolean((await db.query("SELECT 1 FROM general_table_grants WHERE user_id=$1 LIMIT 1",[user.id])).rowCount);
  const legalVisible = await canManageAllLegalCases(db,user) || Boolean((await db.query(
    "SELECT 1 FROM legal_case_access WHERE user_id=$1 LIMIT 1",
    [user.id],
  )).rowCount);
  // Explanation groups are private until the owner grants read/edit access.
  // The page catalog must reflect the same group ACLs checked by the API.
  const explanationGroups=(await db.query(
    "SELECT slug,default_read,default_edit FROM explanation_groups"
  )).rows;
  const granted=(rule:unknown)=>{
    if(!rule || typeof rule!=="object")return false;
    const r=rule as {users?:unknown;kinds?:unknown};
    return (Array.isArray(r.users)&&r.users.includes(user.id)) ||
      (Array.isArray(r.kinds)&&r.kinds.includes(user.kind));
  };
  const explanationEdit=user.owner || explanationGroups.some(g=>granted(g.default_edit));
  const explanationRead=explanationEdit ||
    explanationGroups.some(g=>granted(g.default_read) ||
      (!user.suspended && (g.slug==='site-user-guide'||g.slug==='site-developer-guide')));
  const rows = await db.query(
    "SELECT * FROM page_settings WHERE company_id IS NULL OR company_id=$1",
    [companyId],
  );
  const global = new Map<string, QueryResultRow>(),
    local = new Map<string, QueryResultRow>();
  for (const row of rows.rows)
    (row.company_id === null ? global : local).set(row.page_key, row);
  const enabled = (key: string): boolean => {
    const definition = pageByKey(key)!;
    return (
      (global.get(key)?.enabled ?? true) &&
      (definition.scope === "company"
        ? (local.get(key)?.enabled ?? true)
        : true) &&
      (!definition.parentKey || enabled(definition.parentKey))
    );
  };
  // Evaluate personal, role and employee-position grants in one batch.
  // Explicit user rules win over position rules, which win over account kinds.
  const grantsResult = await db.query(
    "SELECT page_key, company_id, action, principal_type, principal_value, effect FROM page_access_grants WHERE company_id IS NULL OR company_id=$1",
    [companyId],
  );
  const userPositions = new Set(baseContext?.employee?.positions ?? []);
  const centralPolicies = companyId
    ? await centralPagePolicies(db, companyId)
    : new Map();
  const resolveGrant = (key: string, action: PageAction): "allow" | "deny" | null => {
    const matches = grantsResult.rows.filter((g) =>
      g.page_key === key && g.action === action &&
      (g.company_id === null || g.company_id === companyId) &&
      (g.principal_type === "user" && g.principal_value === String(user.id) ||
       g.principal_type === "kind" && g.principal_value === user.kind ||
       g.principal_type === "monitor" && g.principal_value === "true" && user.monitor ||
       g.principal_type === "position" && userPositions.has(g.principal_value))
    );
    if (!matches.length) return null;
    const rank = (g: typeof matches[number]) => (
      (g.principal_type === "user" ? 30 : g.principal_type === "position" ? 20 : 10) +
      (g.company_id === companyId && companyId !== null ? 1 : 0)
    );
    matches.sort((a,b)=>rank(b)-rank(a) || (a.effect === "deny" ? -1 : 1));
    return matches[0].effect;
  };
  const overviewHidden = includeOverviewVisibility
    ? await companyOverviewHiddenPageKeys(db, companyId)
    : null;
  return pageDefinitions.map((definition) => {
    const globalSetting = global.get(definition.key),
      localSetting =
        definition.scope === "company" ? local.get(definition.key) : undefined;
    const own = companyId ? localSetting : globalSetting;
    const isEnabled = enabled(definition.key);
    const canSeeColumnSettings = definition.key !== "company.table-column-defaults" || user.owner;
    const canSeePhotoTask = (definition.key !== missingItemPhotoPage ||
      canUseMissingItemPhotos(companyId,user,[...userPositions])) &&
      (definition.key !== recentItemPhotosPage || canSeeRecentItemPhotos(companyId,user));
    return {
      ...definition,
      id: definition.key,
      showOnCompanyOverview: !overviewHidden?.has(definition.key),
      href: pageHref(definition, companyId),
      order: own?.sort_order ?? globalSetting?.sort_order ?? definition.order,
      visible:
        canSeeColumnSettings && canSeePhotoTask &&
        (globalSetting?.visible ?? definition.visible) &&
        (localSetting?.visible ?? true),
      enabled: isEnabled,
      globalVisible: globalSetting?.visible ?? definition.visible,
      globalEnabled: globalSetting?.enabled ?? true,
      configuredVisible:
        own?.visible ?? (companyId ? true : definition.visible),
      configuredEnabled: own?.enabled ?? true,
      revision: own?.revision ?? null,
      canConfigure:
        canSeeColumnSettings &&
        !definition.critical &&
        (companyId
          ? definition.scope === "company" &&
            (!!context?.general ||
              !!baseContext?.permissions.includes("pages.manage") ||
              effects.get("company.pages:edit") === "allow")
          : user.owner),
      actionAccess: Object.fromEntries(
        pageActions.map((action) => [
          action,
          isEnabled &&
            canSeeColumnSettings && canSeePhotoTask &&
            (definition.key !== "company.medical-payment-summary" || !user.suspended) &&
            !!definition.actions[action] &&
            (definition.scope !== "company" ||
              centralPageAllows(centralPolicies, definition.key, action,
                user.owner, [...userPositions])) &&
            (user.owner || definition.scope === "company" ||
              resolveGrant(definition.key, action) !== "deny") &&
            (definition.key !== "public.legal-cases" || legalVisible) &&
            (definition.key !== "public.general-table" || generalTableVisible) &&
            (definition.key !== "public.user-administrative-descriptions" || userDescriptionsVisible) &&
            (!["public.ai-tasks","public.page-visit-statistics"].includes(definition.key) || user.owner) &&
            // These routes have an explicit owner-only boundary; generic grants
            // must not give another account discovery or a resolvable page card.
            (user.owner || !["public.design-library", "public.interest-statistics", "public.medicine-market-card-coverage"].includes(definition.key)) &&
            (definition.key !== "public.explanations-reader" || explanationRead) &&
            (definition.key !== "public.explanations-editor" || explanationEdit) &&
            (user.owner ||
              (definition.scope === "company" &&
                (action === "view" || action === "print")) ||
              resolveGrant(definition.key, action) === "allow" ||
              directoryActionAllowed(
                definition, action, user, baseContext, effects,
              )),
        ]),
      ) as Record<PageAction, boolean>,
    };
  });
}

export interface AccountActivityVisibility {
  ledger: boolean;
  sale: boolean;
  purchase: boolean;
  purchaseCash: boolean;
  payment: boolean;
  receipt: boolean;
  activity: boolean;
}

/** Optional activity families redact independently of balance-route access. */
export async function accountActivityVisibility(
  db: Database,
  user: User,
  companyId: number,
): Promise<AccountActivityVisibility> {
  const entries = await directoryEntries(db, user, companyId);
  const views = new Map(
    entries.map((entry) => [entry.key, entry.actionAccess.view] as const),
  );
  const view = (key: string): boolean => views.get(key) === true;
  const financialDocument = view("company.financial-document");
  // Document and kind entries already inherit the financial-documents parent
  // flag and explicit-deny alias. Requiring its independent list grant would
  // incorrectly reject a user granted access to the specific kind and card.
  const ledger =
    view("company.account-ledger") &&
    view("company.journals") &&
    financialDocument;
  const invoice = view("company.invoice");
  const sale = view("company.sales") && invoice;
  const purchase = view("company.purchases") && invoice;
  const payment = view("company.payments") && financialDocument;
  const receipt = view("company.receipts") && financialDocument;
  return {
    ledger,
    sale,
    purchase,
    purchaseCash: purchase,
    payment,
    receipt,
    activity: ledger && sale && purchase && payment && receipt,
  };
}

export function assertDirectoryAccess(
  entry: PageEntry,
  action: PageAction = "view",
) {
  if (!entry.enabled)
    throw new HttpError(
      403,
      "page_disabled",
      `صفحة «${entry.name}» معطلة؛ راجع مسؤول النطاق.`,
    );
  if (!entry.actionAccess[action])
    throw new HttpError(
      403,
      "forbidden",
      "لا تملك صلاحية هذا الإجراء في الصفحة.",
    );
}
export async function resolvePage(
  db: Database,
  user: User,
  reference: PageReference,
): Promise<ResolvedPage> {
  const definition = pageByKey(reference.pageKey);
  if (!definition) missing("الصفحة غير مسجلة في الدليل");
  if (definition.scope === "company" && !reference.companyId)
    throw new HttpError(
      400,
      "company_required",
      "اختر الشركة لفتح هذه الصفحة.",
    );
  if (definition.scope === "public" && reference.companyId)
    throw new HttpError(
      400,
      "invalid_reference",
      "الصفحة العامة لا ترتبط بشركة.",
    );
  if (!!definition.record !== !!reference.recordId)
    throw new HttpError(
      400,
      "invalid_reference",
      definition.record
        ? "أدخل معرف السجل المطلوب."
        : "هذه الصفحة لا تحتاج معرف سجل.",
    );
  const entries = await directoryEntries(db, user, reference.companyId);
  const entry = entries.find((entry) => entry.key === definition.key)!;
  assertDirectoryAccess(entry);
  if (definition.record) {
    const table = {
      item: "items",
      invoice: "invoices",
      "financial-document": "financial_documents",
      memo: "memos",
    }[definition.record];
    const record = await db.query(
      `SELECT id${definition.record === "memo" ? ",sender_user_id,current_user_id,current_employee_id,recipient_user_id" : definition.record === "item" ? "" : ",kind"} FROM ${table} WHERE company_id=$1 AND id=$2`,
      [reference.companyId, reference.recordId],
    );
    if (!record.rows[0]) missing();
    if (definition.record === "memo") {
      const context = await companyAccess(db, user, reference.companyId!);
      const memo = record.rows[0];
      const participant = await db.query(
        "SELECT 1 FROM memo_participants WHERE company_id=$1 AND memo_id=$2 AND user_id=$3 AND (employee_id IS NULL OR employee_id=$4)",
        [
          reference.companyId,
          reference.recordId,
          user.id,
          context.employee?.id ?? null,
        ],
      );
      const currentAssignee =
        memo.current_user_id === user.id &&
        (memo.current_employee_id === null ||
          memo.current_employee_id === context.employee?.id);
      const follower = await db.query(
        `SELECT 1 FROM memos m WHERE m.company_id=$1 AND m.id=$2 AND ${memoFollowerSql("m", "$3")}`,
        [reference.companyId, reference.recordId, context.employee?.id ?? null],
      );
      if (
        !context.general &&
        !(memo.recipient_user_id === null && context.employee?.id) &&
        memo.sender_user_id !== user.id &&
        !currentAssignee &&
        !participant.rowCount &&
        !follower.rowCount
      )
        missing();
    }
    if (definition.record === "invoice")
      assertDirectoryAccess(
        entries.find(
          (entry) =>
            entry.key ===
            `company.${record.rows[0].kind === "sale" ? "sales" : "purchases"}`,
        )!,
      );
    if (definition.record === "financial-document")
      assertDirectoryAccess(
        entries.find(
          (entry) =>
            entry.key ===
            `company.${{ journal: "journals", receipt: "receipts", payment: "payments" }[record.rows[0].kind as "journal" | "receipt" | "payment"]}`,
        )!,
      );
  }
  return {
    reference,
    href: pageHref(definition, reference.companyId, reference.recordId)!,
    title: definition.name,
  };
}

// Flags are independent of the existing data/action authorization in each route.
// Recheck inside locked company mutations so a queued action cannot bypass a disable.
export async function requestPageKeys(
  db: Database,
  req: Request,
): Promise<{ companyId: number | null; keys: string[] }> {
  const path = req.originalUrl.split("?")[0]!.replace(/^\/api/, "");
  const company = path.match(/^\/companies\/([1-9]\d*)(?:\/(.*))?$/);
  if (!company) {
    const prefix = path.split("/")[1];
    return {
      companyId: null,
      keys:
        prefix === "medicine-market"
          ? ["public.medicine-market", ...(
              /\/policies(?:\/|$)/.test(path) ? ["public.medicine-market-points"] :
              /\/(?:contributions|comments)\/[1-9]\d*\/review$/.test(path) ? ["public.medicine-market-review"] :
              /\/(?:contributions|comments)$/.test(path) && req.method === "GET" && req.query.mine !== "true" ? ["public.medicine-market-review"] :
              /\/me$/.test(path) || (path.endsWith("/contributions") && req.query.mine === "true") ? ["public.medicine-market-contributions"] : []
            )]
          : prefix === "notifications"
          ? ["public.notifications"]
          : prefix === "questions"
            ? ["public.questions"]
            : prefix === "answers"
              ? ["public.answers"]
          : prefix === "notification-templates"
            ? ["public.notification-templates"]
            : prefix === "users"
              ? ["public.users"]
              : prefix === "general-table"
                ? ["public.general-table"]
                : prefix === "ai-tasks"
                  ? ["public.ai-tasks"]
                  : prefix === "audit"
                  ? ["public.audit"]
                  : [],
    };
  }
  if (
    !Number.isSafeInteger(Number(company[1])) ||
    Number(company[1]) > 2147483647
  )
    throw new HttpError(400, "invalid_id", "معرف غير صالح");
  const companyId = Number(company[1]),
    rest = company[2] ?? "",
    resource = rest.split("/")[0];
  const names: Record<string, string> = {
    employees: "employees",
    "approved-devices": "approved-devices",
    attendance: "attendance",
    wallet: "wallet",
    "reward-tasks": "reward-tasks",
    "public-requests": "public-requests",
    "wallet-settings": "wallet-settings",
    "wallet-conversions": "wallet-conversions",
    notifications: "notifications",
    memos: "memos",
    questions: "questions",
    answers: "answers",
    "notification-templates": "notification-templates",
    users: "employees",
    accounts: "accounts",
    "account-links": "accounts",
    "pouch-receipts": "pouch-receipts",
    "slip-movements": "slip-movements",
    "electronic-receipts": "electronic-receipts",
    currencies: "currencies",
    "finance-settings": "currencies",
    configuration: "configuration",
    control: "control",
    "configuration-foundation": "configuration",
    "exchange-rates": "exchange-rates",
    branches: "branches",
    locations: "locations",
    items: "items",
    "item-statistics-report": "item-statistics-report",
    "items-without-photos": "items-without-photos",
    "recent-item-photos": "recent-item-photos",
    "central-access": "central-access",
    "item-form-differences": "item-form-differences",
    "account-statistics-report": "account-statistics",
    "item-options": "items",
    doctors: "doctors",
    "item-agents": "item-agents",
    "stock-balances": "stock-balances",
    "stock-movements": "stock-movements",
    "stock-operations": "stock-operations",
    "stock-transfers": "stock-operations",
    "stock-adjustments": "stock-adjustments",
    "settlement-follow-up": "settlement-follow-up",
    "inventory-settings": "inventory-settings",
    "account-balances": "account-balances",
    "account-ledger": "account-ledger",
    "my-cashbox-ledger": "my-cashbox-ledger",
    "administrative-custody-ledger": "administrative-custody",
    "letterhead": "letterhead",
    audit: "audit",
    "financial-options": "financial-documents",
    "expected-cards": "expected-cards",
    "expected-movements": "expected-movements",
    "expected-sections": "expected-cards",
    "expected-accounts": "expected-cards",
    "expected-cashboxes": "expected-cards",
    "purchase-history": "purchases",
  };
  const keys = names[resource!] ? [`company.${names[resource!]}`] : [];
  if (resource === "journal-lines" || rest === "table-column-defaults/journal-lines")
    keys.push("company.journal-lines", "company.journals", "company.financial-documents");
  // Sales header custody button has its own permission, not custody-page access.
  if (rest === "sales/administrative-custody-transfers" ||
      rest === "sales/administrative-custody-transfer-access")
    keys.push("company.sales");
  if (rest === "sales/administrative-custody-funding" ||
      rest === "sales/administrative-custody-funding-access")
    keys.push("company.sales");
  if (resource === "account-statistics-report")
    keys.push("company.accounts", "company.account-ledger");
  if (
    /^accounts\/[1-9]\d*\/(statistics|balance-followups|balance-approvals)$/.test(
      rest,
    )
  )
    keys.push("company.account-ledger", "company.account-statistics");
  if (resource === "transaction-reset")
    keys.push(
      "company.settings",
      "company.sales",
      "company.purchases",
      "company.financial-documents",
      "company.journals",
      "company.receipts",
      "company.payments",
      "company.stock-movements",
      "company.stock-operations",
      "company.stock-adjustments",
    );
  if (resource === "transaction-import") {
    keys.push("company.settings");
    if (req.path.includes("/source-dates"))
      keys.push("company.stock-movements", "company.stock-balances");
    if (req.method === "GET" || req.path.includes("/source-dates"))
      keys.push(
        "company.sales",
        "company.purchases",
        "company.financial-documents",
        "company.journals",
        "company.receipts",
        "company.payments",
      );
    const documents = Array.isArray(req.body?.documents)
      ? req.body.documents
      : [];
    for (const document of documents) {
      if (document?.type === "invoice") {
        keys.push(
          document.payload?.kind === "sale"
            ? "company.sales"
            : "company.purchases",
        );
        keys.push(
          document.payload?.kind === "sale"
            ? "company.sale-new"
            : "company.purchase-new",
        );
      }
      if (document?.type === "voucher") {
        keys.push(
          "company.financial-documents",
          "company.financial-new",
          "company.financial-document",
        );
        const kinds: Record<string, string> = {
          receipt: "receipts",
          payment: "payments",
          journal: "journals",
        };
        if (kinds[document.payload?.kind])
          keys.push(`company.${kinds[document.payload.kind]}`);
      }
    }
  }
  // Reading one's own attendance profile does not open the employee directory.
  if (
    resource === "employees" &&
    /^employees\/[1-9]\d*\/attendance-settings$/.test(rest)
  ) {
    if (req.method === "GET" || req.method === "HEAD")
      keys.splice(0, keys.length, "company.attendance");
    else keys.push("company.attendance");
  }
  if (resource === "questions" && /^questions\/[1-9]\d*\/answers$/.test(rest))
    keys.push("company.answers");
  if (
    resource === "memos" &&
    /^memos\/[1-9]\d*(?:\/(?:read|actions))?$/.test(rest)
  )
    keys.push("company.memo-detail");
  if (resource === "configuration" && rest.split("/")[1] === "record-options") {
    if (req.query.recordKind === "item")
      keys.push("company.items", "company.item-card");
    if (req.query.recordKind === "account") keys.push("company.accounts");
    if (req.query.recordKind === "employee") keys.push("company.employees");
  }
  if (!rest && ["PATCH", "PUT"].includes(req.method))
    keys.push("company.settings");
  if (
    [
      "commerce-options",
      "financial-options",
      "item-options",
      "inventory-options",
    ].includes(resource ?? "")
  ) {
    const types: Record<string, string> = {
      items: "items",
      accounts: "accounts",
      currencies: "currencies",
      branches: "branches",
      locations: "locations",
      agents: "item-agents",
    };
    const type =
      typeof req.query.type === "string" ? types[req.query.type] : undefined;
    if (type) keys.push(`company.${type}`);
  }
  if (resource === "items") {
    if (req.method === "POST" && rest === "items")
      keys.push("company.item-new");
    if (/^items\/\d+/.test(rest) || rest === "items/form-corrections/piece") keys.push("company.item-card");
  }
  if (
    resource === "wallet-conversions" &&
    req.method === "POST" &&
    (rest === "wallet-conversions" ||
      /^wallet-conversions\/[1-9]\d*\/approve$/.test(rest))
  )
    keys.push("company.wallet");
  if (resource === "financial-documents" || resource === "invoices") {
    const financial = resource === "financial-documents";
    let kind: unknown =
      req.method === "POST" &&
      (rest === resource || (!financial && rest === "invoices/quick-account"))
        ? req.body?.kind
        : req.query.kind;
    const match = rest.match(/^[a-z-]+\/([1-9]\d*)/);
    if (match) {
      if (
        !Number.isSafeInteger(Number(match[1])) ||
        Number(match[1]) > 2147483647
      )
        throw new HttpError(400, "invalid_id", "معرف غير صالح");
      await companyAccess(
        db,
        req.auth!.user,
        companyId,
        financial ? "finance.view" : "commerce.view",
      );
      const record = await db.query(
        `SELECT kind FROM ${financial ? "financial_documents" : "invoices"} WHERE company_id=$1 AND id=$2`,
        [companyId, Number(match[1])],
      );
      kind = record.rows[0]?.kind;
      keys.push(financial ? "company.financial-document" : "company.invoice");
    }
    const types = financial
      ? { journal: "journals", receipt: "receipts", payment: "payments" }
      : { sale: "sales", purchase: "purchases" };
    if (typeof kind === "string" && Object.hasOwn(types, kind))
      keys.push(`company.${types[kind as keyof typeof types]}`);
    else keys.push(...Object.values(types).map((name) => `company.${name}`));
    if (!financial && req.method === "POST" && rest.endsWith("/purchase-correction"))
      keys.push("company.purchase-new");
    if (financial) keys.push("company.financial-documents");
    if (req.method === "POST" && rest === resource) {
      if (financial) keys.push("company.financial-new");
      else if (kind === "sale" || kind === "purchase")
        keys.push(`company.${kind === "sale" ? "sale" : "purchase"}-new`);
    }
  }
  return { companyId, keys };
}
export async function assertRequestPagesEnabled(
  db: Database,
  req: Request,
  locked = false,
): Promise<void> {
  if (!req.auth) return;
  const { companyId, keys } = await requestPageKeys(db, req);
  for (let index = 0; index < keys.length; index++) {
    const parent = pageByKey(keys[index]!)?.parentKey;
    if (parent && !keys.includes(parent)) keys.push(parent);
  }
  if (!keys.length) return;
  // Confirming a previously accepted UUID must remain possible after a disable.
  // Route authorization and its canonical payload comparison still run, and
  // a changed payload can only fail with conflict, never create a new record.
  const path = req.originalUrl.split("?")[0]!.replace(/^\/api/, "");
  const creation = path.match(
    /^\/companies\/[1-9]\d*\/(items|item-agents|invoices|financial-documents|stock-transfers|stock-adjustments|wallet\/awards|wallet\/reversals|wallet-conversions|memos|attendance\/adjustments)$/,
  );
  const requestKey: unknown = req.body?.idempotencyKey;
  if (
    companyId &&
    req.method === "POST" &&
    creation &&
    typeof requestKey === "string" &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestKey)
  ) {
    const tables: Record<string, string> = {
      items: "items",
      "item-agents": "item_agents",
      invoices: "invoices",
      "financial-documents": "financial_documents",
      "stock-transfers": "stock_operations",
      "stock-adjustments": "stock_operations",
      "wallet/awards": "employee_wallet_entries",
      "wallet/reversals": "employee_wallet_entries",
      "wallet-conversions": "wallet_conversions",
      memos: "memos",
      "attendance/adjustments": "attendance_point_entries",
    };
    const existing = await db.query(
      `SELECT 1 FROM ${tables[creation[1]!]} WHERE company_id=$1 AND idempotency_key=$2`,
      [companyId, requestKey],
    );
    if (existing.rowCount) return;
  }
  const accountBalanceAction = path.match(
    /^\/companies\/[1-9]\d*\/accounts\/([1-9]\d*)\/(balance-followups|balance-approvals)$/,
  );
  if (
    companyId &&
    req.method === "POST" &&
    accountBalanceAction &&
    Number.isSafeInteger(Number(accountBalanceAction[1])) &&
    Number(accountBalanceAction[1]) <= 2147483647 &&
    typeof requestKey === "string" &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestKey)
  ) {
    const table =
      accountBalanceAction[2] === "balance-followups"
        ? "account_balance_followups"
        : "account_balance_approvals";
    const existing = await db.query(
      `SELECT 1 FROM ${table} WHERE company_id=$1 AND account_id=$2 AND created_by=$3 AND idempotency_key=$4`,
      [companyId, accountBalanceAction[1], req.auth.user.id, requestKey],
    );
    // This only opens the flag gate for the same account and actor. The route
    // still rechecks current membership, exact grants and the canonical payload.
    if (existing.rowCount) return;
  }
  const decision = path.match(
    /^\/companies\/[1-9]\d*\/wallet-conversions\/([1-9]\d*)\/(approve|reject|cancel)$/,
  );
  if (
    companyId &&
    req.method === "POST" &&
    decision &&
    typeof requestKey === "string" &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestKey)
  ) {
    const existing = await db.query(
      "SELECT 1 FROM wallet_conversions WHERE company_id=$1 AND id=$2 AND decision_key=$3",
      [companyId, decision[1], requestKey],
    );
    if (existing.rowCount) return;
  }
  const memoAction = path.match(
    /^\/companies\/[1-9]\d*\/memos\/([1-9]\d*)\/actions$/,
  );
  if (
    companyId &&
    req.method === "POST" &&
    memoAction &&
    typeof requestKey === "string" &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestKey)
  ) {
    const existing = await db.query(
      "SELECT 1 FROM memo_actions WHERE company_id=$1 AND memo_id=$2 AND idempotency_key=$3",
      [companyId, memoAction[1], requestKey],
    );
    if (existing.rowCount) return;
  }
  if (locked)
    await db.query(
      "SELECT key FROM page_registry WHERE key=ANY($1::text[]) ORDER BY key FOR SHARE",
      [keys],
    );
  const settings = await db.query(
    "SELECT page_key,enabled FROM page_settings WHERE page_key=ANY($1::text[]) AND (company_id IS NULL OR company_id=$2)",
    [keys, companyId],
  );
  const disabled = settings.rows.find((row) => !row.enabled);
  if (disabled)
    throw new HttpError(
      403,
      "page_disabled",
      `صفحة «${pageByKey(disabled.page_key)!.name}» معطلة؛ راجع مسؤول النطاق.`,
    );
}
