import { readDraftPrintClassifications } from "./services/draft-print-classifications.ts";
import { Router, type Request } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { actor, handler, id, parse } from "./http.ts";
import { itemFactorSchema, itemWholeQuantitySchema, itemOrderAlertQuantitySchema, itemMinOrderQuantitySchema } from "../../../packages/contracts/src/items.ts";
import { itemOptionsPresetCreateSchema, itemOptionsPresetFiltersSchema, itemOptionsPresetGroupCreateSchema } from "../../../packages/contracts/src/item-options-presets.ts";
import { transaction } from "./db.ts";
import { companyAccess, currentActor } from "./policies/access.ts";
import { audit } from "./services/audit.ts";
import { HttpError } from "./errors.ts";
import { readItems } from "./services/items.ts";
import { directoryEntries, assertDirectoryAccess } from "./services/pages.ts";
import { canReadItemCoverage, addItemCoverageToPage, itemCoverageJoin, requiredPurchaseQuantitiesToPage } from "./services/item-coverage.ts";
import { stagedDailyActivitySql, activityColumns } from "./services/staged-activity-sql.ts";
import { assertItemSaleRankingsReady } from "./services/item-sale-ranking.ts";
import { searchPattern } from "./services/lists.ts";

// Match itemCoverageJoin exactly: one-month sales unless < 2, then
// four-month sales; 30/120-day rates, 9999 for no net sales.
// Both sales values come from stored daily composition projections only.
const compositionCoverageDaysSql = (available: string, month: string, fourMonths: string) => `
  CASE WHEN COALESCE(${available},0) <= 0 THEN 0::numeric
    WHEN COALESCE(${month},0) < 2 THEN
      CASE WHEN COALESCE(${fourMonths},0) <= 0 THEN 9999::numeric
        ELSE ROUND(${available} * 120 / ${fourMonths},2) END
    ELSE ROUND(${available} * 30 / ${month},2)
  END`;

const optionalNumber = z.preprocess(
  value => value === "" ? undefined : value,
  z.string().regex(/^-?\d{1,15}(?:\.\d{1,6})?$/, "أدخل عددًا صالحًا حتى 6 منازل عشرية").optional(),
);
// Ignore unrelated URL parameters in this read-only report rather than
// returning a generic validation error. Known filter values remain validated.
const querySchema = z.object({
  q: z.string().trim().max(120).default(""),
  active: z.enum(["active", "archived", "all"]).default("active"),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(20).max(100).default(50),
  stockMin: optionalNumber, stockMax: optionalNumber,
  reserveMin: optionalNumber, reserveMax: optionalNumber,
  purchaseFactorMin: optionalNumber, purchaseFactorMax: optionalNumber,
  purchasePriceMin: optionalNumber, purchasePriceMax: optionalNumber,
  requiredPurchaseQuantityMin: optionalNumber, requiredPurchaseQuantityMax: optionalNumber,
  requiredPurchaseValueMin: optionalNumber, requiredPurchaseValueMax: optionalNumber,
  monthMin: optionalNumber, monthMax: optionalNumber,
  fourMonthsMin: optionalNumber, fourMonthsMax: optionalNumber,
  yearMin: optionalNumber, yearMax: optionalNumber,
  allTimeMin: optionalNumber, allTimeMax: optionalNumber,
  previousYearMin: optionalNumber, previousYearMax: optionalNumber,
  coverageMin: optionalNumber, coverageMax: optionalNumber,
  coverageWithReserveMin: optionalNumber, coverageWithReserveMax: optionalNumber,
  coverageWithRequiredMin: optionalNumber, coverageWithRequiredMax: optionalNumber,
  compositionCoverageMin: optionalNumber, compositionCoverageMax: optionalNumber,
  // Separate replenishment target; never reuse a sufficiency filter bound.
  orderTargetDays: z.preprocess(value => value === "" ? undefined : value,
    z.string().regex(/^\d{1,15}(?:\.\d{1,6})?$/).refine(value => Number(value) > 0).default("1")),
  reserveCoverageMin: optionalNumber, reserveCoverageMax: optionalNumber,
  purchaseFactorCoverageMin: optionalNumber, purchaseFactorCoverageMax: optionalNumber,
  excludeReviewed: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  excludeMarketLinked: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  excludeOrderStopped: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  excludeOrderDrafts: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  // The former useReserve request parameter is ignored if supplied by old links.
  sortBy: z.enum(["code", "name", "stock", "reserve", "purchaseFactor", "month", "fourMonths", "year", "allTime", "previousYear", "coverage", "coverageWithReserve", "reserveCoverage", "purchaseFactorCoverage", "saleQuantityMonth", "compositionSaleMonth", "compositionStock", "compositionCoverage", "purchasePrice", "requiredPurchaseQuantity", "requiredPurchaseValue", "coverageWithRequired", "marketOrder30Days", "marketOrderAfterPurchase30Days", "adjustmentQtySinceDisplay", "adjustmentValueSinceDisplay", "adjustmentQtySinceApproval", "adjustmentValueSinceApproval"]).default("code"),
  sortDir: z.enum(["asc", "desc"]).default("asc"),
}).strip();
type Options = z.infer<typeof querySchema>;
/** IDs come only from the user's own browser drafts; POST is a read-only query.
 * No server-side draft store exists, and GET remains backwards compatible. */
const draftExclusionSchema = z.object({
  excludedItemIds: z.array(z.number().int().min(1).max(2147483647)).max(50000),
}).strict();

export async function assertItemOptionsListReadAccess(
  client: PoolClient, user: ReturnType<typeof actor>, companyId: number,
): Promise<void> {
  const entries = await directoryEntries(client, user, companyId);
  const visible = (key: string) => {
    const entry = entries.find(page => page.key === key);
    return !!entry?.enabled && !!entry.actionAccess.view;
  };
  if (!["company.item-options-list", "company.items", "company.sales",
        "company.purchases", "company.invoice", "company.stock-balances",
        "company.stock-movements"].every(visible)
      || !await canReadItemCoverage(client, user, companyId))
    throw new HttpError(403, "item_filter_denied",
      "تتطلب قائمة الأصناف صلاحيات الأصناف والمبيعات والمشتريات والمخزون والكفاية");
}

async function filteredItems(
  client: PoolClient, user: ReturnType<typeof actor>, companyId: number,
  options: Options, unselectedForDraft = false, excludedDraftItemIds: number[] = [],
  includeSharedSelectionsForDraft = false,
) {
  await assertItemOptionsListReadAccess(client, user, companyId);

  // Monthly sales data is cached and maintained on invoice posting.
  await assertItemSaleRankingsReady(client);
  const asOf = (await client.query(
    "SELECT (clock_timestamp() AT TIME ZONE 'Asia/Aden')::date::text AS today",
  )).rows[0].today as string;
  const values: Array<string | number | number[]> = [companyId, asOf,
    options.q ? searchPattern(options.q, true) : "", options.active];
  // Bind the IDs rather than interpolating them into SQL. This must happen
  // before LIMIT/OFFSET, for accurate totals, paging and global sort.
  const excludeDraftParam = options.excludeOrderDrafts && excludedDraftItemIds.length
    ? (values.push([...new Set(excludedDraftItemIds)]), "$" + values.length)
    : null;
  const predicates: string[] = [];
  const range = (value: string | undefined, column: string, op: ">=" | "<=") => {
    if (value === undefined) return;
    values.push(value);
    predicates.push(`${column} ${op} $${values.length}::numeric`);
  };
  range(options.stockMin, "m.available_unit1", ">=");
  range(options.stockMax, "m.available_unit1", "<=");
  range(options.reserveMin, "m.reserve_quantity", ">=");
  range(options.reserveMax, "m.reserve_quantity", "<=");
  range(options.purchaseFactorMin, "m.purchase_factor", ">=");
  range(options.purchaseFactorMax, "m.purchase_factor", "<=");
  // Each price is compared in the currency assigned to that item.
  range(options.purchasePriceMin, "m.purchase_price", ">=");
  range(options.purchasePriceMax, "m.purchase_price", "<=");
  range(options.monthMin, "m.sale_times_month", ">=");
  range(options.monthMax, "m.sale_times_month", "<=");
  range(options.fourMonthsMin, "m.sale_times_four_months", ">=");
  range(options.fourMonthsMax, "m.sale_times_four_months", "<=");
  range(options.yearMin, "m.sale_times_year", ">=");
  range(options.yearMax, "m.sale_times_year", "<=");
  range(options.allTimeMin, "m.sale_times_all_time", ">=");
  range(options.allTimeMax, "m.sale_times_all_time", "<=");
  range(options.previousYearMin, "m.sale_times_previous_year", ">=");
  range(options.previousYearMax, "m.sale_times_previous_year", "<=");
  if (options.excludeReviewed) predicates.push("NOT m.reviewed");

  // The existing item coverage calculation is only joined before pagination
  // when the user filters on coverage; otherwise enrich the 20-100 rows returned.
  const needsCoverageJoin = [
    options.coverageMin, options.coverageMax,
    options.coverageWithReserveMin, options.coverageWithReserveMax,
    options.reserveCoverageMin, options.reserveCoverageMax,
    options.purchaseFactorCoverageMin, options.purchaseFactorCoverageMax,
  ].some(value => value !== undefined)
    || ["coverage", "coverageWithReserve", "reserveCoverage", "purchaseFactorCoverage"].includes(options.sortBy);
  range(options.coverageMin, "m.coverage_before", ">=");
  range(options.coverageMax, "m.coverage_before", "<=");
  range(options.coverageWithReserveMin, "m.coverage_after_reserve", ">=");
  range(options.coverageWithReserveMax, "m.coverage_after_reserve", "<=");
  range(options.reserveCoverageMin, "m.reserve_coverage_days", ">=");
  range(options.reserveCoverageMax, "m.reserve_coverage_days", "<=");
  range(options.purchaseFactorCoverageMin, "m.purchase_factor_coverage_days", ">=");
  range(options.purchaseFactorCoverageMax, "m.purchase_factor_coverage_days", "<=");
  // Replenishment metrics are derived after stock/sales filters. Apply their
  // ranges globally before counts, totals, sorting, paging and draft export.
  const replenishmentPredicates: string[] = [];
  const replenishmentRange = (value: string | undefined, column: string, op: ">=" | "<=") => {
    if (value === undefined) return;
    values.push(value);
    replenishmentPredicates.push(`${column} ${op} $${values.length}::numeric`);
  };
  replenishmentRange(options.requiredPurchaseQuantityMin, "f.order_quantity_first_unit", ">=");
  replenishmentRange(options.requiredPurchaseQuantityMax, "f.order_quantity_first_unit", "<=");
  replenishmentRange(options.requiredPurchaseValueMin, "f.order_value", ">=");
  replenishmentRange(options.requiredPurchaseValueMax, "f.order_value", "<=");
  replenishmentRange(options.coverageWithRequiredMin, "f.projected_coverage_days", ">=");
  replenishmentRange(options.coverageWithRequiredMax, "f.projected_coverage_days", "<=");
  // Apply composition sufficiency ranges on the complete eligible set,
  // before counts, totals and pagination (not on the visible page).
  const compositionPredicates: string[] = [];
  const compositionRange = (value: string | undefined, op: ">=" | "<=") => {
    if (value === undefined) return;
    values.push(value);
    compositionPredicates.push("f.composition_coverage_days " + op + " $" + values.length + "::numeric");
  };
  compositionRange(options.compositionCoverageMin, ">=");
  compositionRange(options.compositionCoverageMax, "<=");
  const orders: Record<Options["sortBy"], string> = {
    code: "f.code", name: "f.name", stock: "f.available_unit1",
    reserve: "f.reserve_quantity", purchaseFactor: "f.purchase_factor", previousYear: "f.sale_times_previous_year",
    month: "f.sale_times_month", saleQuantityMonth: "f.sale_quantity_month",
    marketOrder30Days: "f.market_order_days_30d",
    marketOrderAfterPurchase30Days: "f.market_order_days_after_purchase_30d",
    adjustmentQtySinceDisplay: "f.adjustment_qty_since_display_unit1",
    adjustmentValueSinceDisplay: "f.adjustment_value_since_display",
    adjustmentQtySinceApproval: "f.adjustment_qty_since_approval_unit1",
    adjustmentValueSinceApproval: "f.adjustment_value_since_approval",
    compositionSaleMonth: "f.composition_sale_unit1_month", compositionStock: "f.composition_available_unit1",
    compositionCoverage: "f.composition_coverage_days",
    purchasePrice: "f.purchase_price",
    requiredPurchaseQuantity: "f.order_quantity_first_unit",
    requiredPurchaseValue: "f.order_value",
    coverageWithRequired: "f.projected_coverage_days",
    fourMonths: "f.sale_times_four_months", year: "f.sale_times_year",
    allTime: "f.sale_times_all_time",
    coverage: "f.coverage_before",
    coverageWithReserve: "f.coverage_after_reserve",
    reserveCoverage: "f.reserve_coverage_days", purchaseFactorCoverage: "f.purchase_factor_coverage_days",
  };
  const draftUsesDerivedSort = unselectedForDraft &&
    ["requiredPurchaseQuantity", "requiredPurchaseValue", "coverageWithRequired",
      "compositionSaleMonth", "compositionStock", "compositionCoverage"].includes(options.sortBy);
  const compositionSort = compositionPredicates.length > 0 ||
    (!unselectedForDraft && ["compositionSaleMonth", "compositionStock", "compositionCoverage"].includes(options.sortBy));
  const compositionCoverageSort = compositionPredicates.length > 0 ||
    (!unselectedForDraft && options.sortBy === "compositionCoverage");
  const order = `${draftUsesDerivedSort ? "f.code" : orders[options.sortBy]} ${options.sortDir === "asc" ? "ASC" : "DESC"}${["previousYear", "compositionSaleMonth", "compositionStock", "compositionCoverage"].includes(options.sortBy) ? " NULLS LAST" : ""}, f.code ASC, f.id ASC`;
  // Draft export deliberately ignores list pagination; its entire filtered
  // company-wide complement is fetched in ONE authorized query. Never quietly
  // return only the first 50/100 or truncate a large result.
  if (!unselectedForDraft)
    values.push(options.pageSize, (options.page - 1) * options.pageSize);
  const limit = "$" + (values.length - 1), offset = "$" + values.length;
  // Totals always cover the entire matching filter, never the requested page.
  // Keep the replenishment target and reserve switch identical to the row values.
  // The owner's independent order target defaults to one day; the
  // post-reserve sufficiency range only controls which items are included.
  values.push(options.orderTargetDays, "true");
  const targetParam = "$" + (values.length - 1);
  const reserveParam = "$" + values.length;
  const sql = `
    WITH candidate AS (
      SELECT i.id, i.company_id, i.code, i.name, i.active, i.revision, i.composition_id,
             i.unit1_name,i.unit2_name,i.unit3_name,i.factor2,i.factor3,i.reserve_quantity,i.purchase_factor,i.min_order_quantity,i.reviewed,i.order_alert_quantity,i.order_stopped_until::text AS order_stopped_until,
             i.purchase_price AS purchase_price, i.purchase_notes, currency.code AS currency_code,
             COALESCE(previous.sale_times,0) AS sale_times_previous_year,
             COALESCE(stock.market_order_days_30d,0) AS market_order_days_30d,
             COALESCE(stock.market_order_days_after_purchase_30d,0) AS market_order_days_after_purchase_30d,
             -- Cache signed physical-count quantities, not their currency values.
             round(COALESCE(stock.adjustment_qty_since_display,0)
               / greatest(i.factor2::numeric*i.factor3::numeric,1),4) AS adjustment_qty_since_display_unit1,
             round(COALESCE(stock.adjustment_qty_since_display,0)
               / greatest(i.factor2::numeric*i.factor3::numeric,1) * i.purchase_price,4) AS adjustment_value_since_display,
             round(COALESCE(stock.adjustment_qty_since_approval,0)
               / greatest(i.factor2::numeric*i.factor3::numeric,1),4) AS adjustment_qty_since_approval_unit1,
             round(COALESCE(stock.adjustment_qty_since_approval,0)
               / greatest(i.factor2::numeric*i.factor3::numeric,1) * i.purchase_price,4) AS adjustment_value_since_approval,
             (COALESCE(sale_rank.net_sale_invoices,0)+COALESCE(staged_rank.net_sale_invoices,0)) AS sale_times_month,
             -- The cached monthly facts remain unchanged. Apply only a verified
             -- legacy unit correction to planning, then convert to first units.
             round((COALESCE(sale_rank.net_sale_quantity,0)+COALESCE(staged_rank.net_sale_quantity,0)
               +COALESCE(planning_fix.month_delta,0))::numeric
               / greatest(i.factor2::numeric*i.factor3::numeric,1),4) AS sale_quantity_month,
             (COALESCE(stock.stock_showroom,0)+COALESCE(stock.stock_warehouse,0)) AS available_smallest
      FROM items i
      LEFT JOIN item_statistics stock ON stock.company_id=i.company_id AND stock.item_id=i.id
      LEFT JOIN (
        -- A small indexed pre-aggregated planning overlay; not raw invoice lines.
        -- Historic posted and staged sale mistakes share one source identity.
        SELECT item_id, SUM(quantity_delta) AS month_delta
        FROM legacy_sales_planning_daily_deltas
        WHERE company_id=$1 AND document_date BETWEEN
          ($2::date-interval '1 month'+interval '1 day')::date AND $2::date
        GROUP BY item_id
      ) planning_fix ON planning_fix.item_id=i.id
      JOIN company_currencies currency ON currency.company_id=i.company_id AND currency.id=i.currency_id
      LEFT JOIN company_item_previous_year_sale_times previous
        ON previous.company_id=i.company_id AND previous.legacy_id=i.legacy_id
      LEFT JOIN item_sale_rankings sale_rank ON sale_rank.company_id=i.company_id
        AND sale_rank.item_id=i.id AND sale_rank.as_of_date=$2::date
      LEFT JOIN staged_item_sale_rankings staged_rank ON staged_rank.company_id=i.company_id
        AND staged_rank.item_id=i.id AND staged_rank.as_of_date=$2::date
      WHERE i.company_id=$1
        AND ($3::text='' OR i.code ILIKE $3 OR i.name ILIKE $3
             OR EXISTS (SELECT 1 FROM items source_item WHERE source_item.id=i.id
                        AND source_item.company_id=i.company_id
                        AND (source_item.english_name ILIKE $3
                             OR source_item.barcode ILIKE $3)))
        AND ($4::text='all' OR ($4='active' AND i.active) OR ($4='archived' AND NOT i.active))
        ${options.excludeMarketLinked ? "AND i.market_card_id IS NULL" : ""}
        -- Card field "يتوقف الطلب حتى تاريخ": a future date blocks
        -- replenishment while this default-on option is enabled.
        AND (${options.excludeOrderStopped ? "i.order_stopped_until IS NULL OR i.order_stopped_until <= $2::date" : "TRUE"})
        AND (${excludeDraftParam ? `NOT (i.id = ANY(${excludeDraftParam}::integer[]))` : "TRUE"})
    ),
    staged AS (${stagedDailyActivitySql("$2::date")}),
    activity AS (
      SELECT ${activityColumns.join(",")} FROM item_daily_activity
        WHERE company_id=$1 AND document_date<=$2::date
      UNION ALL
      SELECT ${activityColumns.join(",")} FROM staged
    ),
    sales AS (
      SELECT d.item_id,
         COALESCE(SUM(d.sale_invoices-d.sale_return_invoices) FILTER(
           WHERE d.document_date>=($2::date-interval '4 months'+interval '1 day')::date),0) AS four_months,
         COALESCE(SUM(d.sale_invoices-d.sale_return_invoices) FILTER(
           WHERE d.document_date>=($2::date-interval '1 year'+interval '1 day')::date),0) AS year,
         COALESCE(SUM(d.sale_invoices-d.sale_return_invoices),0) AS all_time
      FROM activity d JOIN candidate i ON i.id=d.item_id
      WHERE d.company_id=$1 GROUP BY d.item_id
    ),
    metrics AS (
      SELECT i.*, i.available_smallest/(i.factor2::numeric*i.factor3) AS available_unit1,
             COALESCE(s.four_months,0) AS sale_times_four_months,
             COALESCE(s.year,0) AS sale_times_year,
             COALESCE(s.all_time,0) AS sale_times_all_time,
             ${needsCoverageJoin
               ? "coverage.approximate_coverage_days AS coverage_before, coverage.coverage_after_reserve_days AS coverage_after_reserve, coverage.reserve_coverage_days, coverage.purchase_factor_coverage_days"
               : "NULL::numeric AS coverage_before, NULL::numeric AS coverage_after_reserve, NULL::numeric AS reserve_coverage_days, NULL::numeric AS purchase_factor_coverage_days"}
      FROM candidate i LEFT JOIN sales s ON s.item_id=i.id
      ${needsCoverageJoin ? itemCoverageJoin : ""}
    ),
    filtered AS (SELECT * FROM metrics m ${predicates.length ? `WHERE ${predicates.join(" AND ")}` : ""}),
    replenishment AS MATERIALIZED (
      -- Compute exactly once for EVERY filtered item, allowing a global order
      -- and aggregate even when only 20/50/100 items appear on screen.
      SELECT f.*,
        requested.quantity_smallest / purchase_lot.first_unit_smallest AS order_quantity_first_unit,
        round(f.purchase_price * (requested.quantity_smallest /
          purchase_lot.first_unit_smallest),4) AS order_value,
        CASE WHEN coverage_rate.sales <= 0
          THEN CASE WHEN greatest(coverage_rate.quantity + requested.quantity_smallest
                - CASE WHEN ${reserveParam}::boolean THEN i.reserve_quantity ELSE 0::numeric END,0) = 0
            THEN 0::numeric ELSE 9999::numeric END
          ELSE round(greatest(coverage_rate.quantity + requested.quantity_smallest
                - CASE WHEN ${reserveParam}::boolean THEN i.reserve_quantity ELSE 0::numeric END,0)
                * coverage_rate.days / coverage_rate.sales,2)
        END AS projected_coverage_days
      FROM filtered f
      JOIN items i ON i.company_id=f.company_id AND i.id=f.id
      ${itemCoverageJoin}
      CROSS JOIN LATERAL (
        -- Purchase factor is a multiple of FIRST purchase units.
        SELECT greatest(i.factor2::bigint*i.factor3::bigint,1)::numeric AS first_unit_smallest,
               greatest(i.purchase_factor::bigint,1)::numeric AS minimum_lot_first_unit
      ) purchase_lot
      CROSS JOIN LATERAL (
        SELECT greatest(1::numeric,
          ceil(i.min_order_quantity::numeric / purchase_lot.minimum_lot_first_unit),
          ceil(greatest(0::numeric,
          coverage_rate.sales * greatest(${targetParam}::numeric,0) / coverage_rate.days
          + CASE WHEN ${reserveParam}::boolean THEN i.reserve_quantity ELSE 0::numeric END
          - coverage_rate.quantity
        ) / (purchase_lot.minimum_lot_first_unit * purchase_lot.first_unit_smallest)))
          * purchase_lot.minimum_lot_first_unit * purchase_lot.first_unit_smallest
          AS quantity_smallest
      ) requested
    ),
    eligible AS MATERIALIZED (
      SELECT f.* FROM replenishment f
      ${replenishmentPredicates.length ? `WHERE ${replenishmentPredicates.join(" AND ")}` : ""}
    )
    ${compositionSort ? `,
    composition_sale_sort AS MATERIALIZED (
      SELECT d.composition_id,
        ${compositionCoverageSort ? `COALESCE(SUM(d.sale_unit1) FILTER (
          WHERE d.document_date>=($2::date-INTERVAL '1 month'+INTERVAL '1 day')::date),0)`
        : "SUM(d.sale_unit1)"} AS sale_unit1_month
        ${compositionCoverageSort ? ", COALESCE(SUM(d.sale_unit1),0) AS sale_unit1_four_months" : ""}
      FROM item_composition_daily_statistics d
      JOIN item_compositions c ON c.company_id=d.company_id AND c.id=d.composition_id
      WHERE d.company_id=$1
        AND ((c.price_split_threshold IS NULL AND d.group_key='all')
          OR (c.price_split_threshold IS NOT NULL AND d.group_key IN ('higher','lower')))
        AND d.document_date BETWEEN
          ($2::date-INTERVAL '${compositionCoverageSort ? "4" : "1"} months'+INTERVAL '1 day')::date AND $2::date
        AND d.composition_id IN (SELECT DISTINCT composition_id FROM eligible
          WHERE composition_id IS NOT NULL)
      GROUP BY d.composition_id
    ),
    eligible_composition_sorted AS MATERIALIZED (
      SELECT f.*,
        COALESCE(cs.sale_unit1_month,0) AS composition_sale_unit1_month,
        COALESCE(st.available_unit1,0) AS composition_available_unit1
        ${compositionCoverageSort
          ? `, ${compositionCoverageDaysSql("st.available_unit1", "cs.sale_unit1_month", "cs.sale_unit1_four_months")} AS composition_coverage_days`
          : ""}
      FROM eligible f
      LEFT JOIN composition_sale_sort cs ON cs.composition_id=f.composition_id
      LEFT JOIN (
        SELECT s.company_id,s.composition_id,SUM(s.available_unit1) AS available_unit1
        FROM item_composition_statistics s
        JOIN item_compositions c ON c.company_id=s.company_id AND c.id=s.composition_id
        WHERE s.company_id=$1
          AND ((c.price_split_threshold IS NULL AND s.group_key='all')
            OR (c.price_split_threshold IS NOT NULL AND s.group_key IN ('higher','lower')))
        GROUP BY s.company_id,s.composition_id
      ) st ON st.company_id=$1 AND st.composition_id=f.composition_id
    )` : ""}
    , eligible_final AS MATERIALIZED (
      SELECT f.* FROM ${compositionSort ? "eligible_composition_sorted" : "eligible"} f
      ${compositionPredicates.length ? `WHERE ${compositionPredicates.join(" AND ")}` : ""}
    )
    ${unselectedForDraft ? `
    SELECT f.id, f.code, f.name
    FROM eligible_final f
    ${includeSharedSelectionsForDraft ? "" : `WHERE NOT EXISTS (
      SELECT 1 FROM company_item_temporary_selections chosen
      WHERE chosen.company_id=$1 AND chosen.item_id=f.id
    )`}
    ORDER BY ${order} LIMIT 2001
    ` : `
    , order_costs_by_currency AS (
      SELECT currency_code, SUM(order_value)::text AS purchase_value
      FROM eligible_final GROUP BY currency_code
    )
    SELECT counts.total, currency_totals.required_purchase_value_totals, f.*
    FROM (SELECT COUNT(*)::integer AS total FROM eligible_final) counts
    CROSS JOIN (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'currencyCode',currency_code,'value',purchase_value) ORDER BY currency_code),
        '[]'::jsonb) AS required_purchase_value_totals
      FROM order_costs_by_currency
    ) currency_totals
    LEFT JOIN LATERAL (SELECT * FROM eligible_final f ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}) f ON TRUE
    `}`;
  const rows = (await client.query(sql, values)).rows;
  if (unselectedForDraft) {
    if (rows.length > 2000) throw new HttpError(413, "too_many_draft_items",
      "تتجاوز القائمة 2000 صنف غير مختار؛ ضيّق خيارات التصفية ثم أعد المحاولة. لم تُضف مسودة جزئية.");
    // Save the same FIRST-unit quantity already shown in the list, using
    // the complete filtered result (not just the currently visible page).
    // This is a snapshot for the local order draft: never write an invoice.
    const ids = rows.map(row => Number(row.id));
    const requested = await requiredPurchaseQuantitiesToPage(
      client, companyId, ids, options.orderTargetDays, true,
    );
    if (requested.size !== ids.length)
      throw new HttpError(409, "order_draft_quantity_unavailable",
        "تعذر حساب الكمية المطلوبة لكل صنف؛ لم تُنشأ مسودة جزئية.");
    return {
      items: rows.map(row => ({
        id: Number(row.id), code: String(row.code), name: String(row.name),
        requiredQuantity: requested.get(Number(row.id))!.requiredPurchaseQuantity,
      })),
      total: rows.length,
      asOf,
    };
  }
  const selected = rows.filter(row => row.id !== null).map(row => ({
    id: Number(row.id), code: String(row.code), name: String(row.name),
    compositionId: row.composition_id == null ? null : Number(row.composition_id),
    active: Boolean(row.active), revision: Number(row.revision),
    reserveQuantity: String(row.reserve_quantity), purchaseFactor: Number(row.purchase_factor),
    minOrderQuantity: String(row.min_order_quantity), reviewed: Boolean(row.reviewed),
    orderAlertQuantity: row.order_alert_quantity == null ? null : String(row.order_alert_quantity),
    orderStoppedUntil: row.order_stopped_until == null ? null : String(row.order_stopped_until).slice(0,10),
    purchasePrice: String(row.purchase_price).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""),
    purchaseNotes: String(row.purchase_notes ?? ""),
    purchaseCurrencyCode: String(row.currency_code),
    factor2: Number(row.factor2), factor3: Number(row.factor3),
    availableSmallest: String(row.available_smallest),
    availableUnit1: String(row.available_unit1),
    saleTimesMonth: String(row.sale_times_month),
    marketOrder30Days: Number(row.market_order_days_30d),
    marketOrderAfterPurchase30Days: Number(row.market_order_days_after_purchase_30d),
    adjustmentQtySinceDisplay: String(row.adjustment_qty_since_display_unit1),
    adjustmentValueSinceDisplay: String(row.adjustment_value_since_display),
    adjustmentQtySinceApproval: String(row.adjustment_qty_since_approval_unit1),
    adjustmentValueSinceApproval: String(row.adjustment_value_since_approval),
    // Keep exact cached quantity but hide decimal zeros in the display.
    saleQuantityMonth: String(row.sale_quantity_month).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""),
    saleTimesFourMonths: String(row.sale_times_four_months),
    saleTimesYear: String(row.sale_times_year),
    saleTimesAllTime: String(row.sale_times_all_time),
    saleTimesPreviousYear: String(row.sale_times_previous_year),
    approximateCoverageDays: needsCoverageJoin ? String(row.coverage_before) : null,
    coverageAfterReserveDays: needsCoverageJoin ? String(row.coverage_after_reserve) : null,
    reserveCoverageDays: needsCoverageJoin ? String(row.reserve_coverage_days) : null,
    purchaseFactorCoverageDays: needsCoverageJoin ? String(row.purchase_factor_coverage_days) : null,
  }));
  // Read only the materialized composition projections for this page.
  // Never derive these values from items, raw invoices, or stock movements.
  // Each composition uses either 'all' or both split groups; sum only its active grouping.
  const compositionIds = [...new Set(selected.map(row => row.compositionId)
    .filter((value): value is number => value !== null))];
  const compositionRows = compositionIds.length ? (await client.query(
    `WITH sales AS (
        SELECT d.composition_id,
          COALESCE(SUM(d.sale_unit1) FILTER (
            WHERE d.document_date >=
              ($2::date-INTERVAL '1 month'+INTERVAL '1 day')::date),0) AS sale_unit1_month,
          COALESCE(SUM(d.sale_unit1),0) AS sale_unit1_four_months
        FROM item_composition_daily_statistics d
        JOIN item_compositions c ON c.company_id=d.company_id AND c.id=d.composition_id
        WHERE d.company_id=$1 AND d.composition_id=ANY($3::integer[])
          AND ((c.price_split_threshold IS NULL AND d.group_key='all')
            OR (c.price_split_threshold IS NOT NULL AND d.group_key IN ('higher','lower')))
          AND d.document_date BETWEEN
            ($2::date-INTERVAL '4 months'+INTERVAL '1 day')::date AND $2::date
        GROUP BY d.composition_id
      )
      , stock AS (
        SELECT s.composition_id,SUM(s.available_unit1) AS available_unit1
        FROM item_composition_statistics s
        JOIN item_compositions c ON c.company_id=s.company_id AND c.id=s.composition_id
        WHERE s.company_id=$1 AND s.composition_id=ANY($3::integer[])
          AND ((c.price_split_threshold IS NULL AND s.group_key='all')
            OR (c.price_split_threshold IS NOT NULL AND s.group_key IN ('higher','lower')))
        GROUP BY s.composition_id
      )
      SELECT s.composition_id, s.available_unit1::text AS available_unit1,
        COALESCE(sales.sale_unit1_month,0)::text AS sale_unit1_month,
        ${compositionCoverageDaysSql("s.available_unit1", "sales.sale_unit1_month", "sales.sale_unit1_four_months")}::text AS coverage_days
      FROM stock s
      LEFT JOIN sales ON sales.composition_id=s.composition_id`,
    [companyId,asOf,compositionIds],
  )).rows : [];
  const compositionValues = new Map(compositionRows.map(row => [
    Number(row.composition_id),
    {saleUnit1Month:String(row.sale_unit1_month),availableUnit1:String(row.available_unit1),
      coverageDays:row.coverage_days == null ? null : String(row.coverage_days)},
  ] as const));
  const enriched = needsCoverageJoin ? selected
    : await addItemCoverageToPage(client, companyId, selected);
  // Only the requested page needs replenishment quantities; never alter stock.
  const requiredQuantities = await requiredPurchaseQuantitiesToPage(
    client, companyId, selected.map(row => row.id),
    options.orderTargetDays, true,
  );
  return {
    rows: enriched.map(row => ({
      itemId: row.id, code: row.code, name: row.name, active: row.active,
      compositionSaleUnit1Month: row.compositionId === null ? "0"
        : compositionValues.get(row.compositionId)?.saleUnit1Month ?? "0",
      compositionAvailableUnit1: row.compositionId === null ? "0"
        : compositionValues.get(row.compositionId)?.availableUnit1 ?? "0",
      compositionCoverageDays: row.compositionId === null ? "0"
        : compositionValues.get(row.compositionId)?.coverageDays ?? "0",
      revision: row.revision, reserveQuantity: row.reserveQuantity,
      purchaseFactor: row.purchaseFactor,
      minOrderQuantity: row.minOrderQuantity, reviewed: row.reviewed,
      orderAlertQuantity: row.orderAlertQuantity, orderStoppedUntil: row.orderStoppedUntil,
      purchasePrice: row.purchasePrice, purchaseCurrencyCode: row.purchaseCurrencyCode,
      purchaseNotes: row.purchaseNotes,
      requiredPurchaseQuantity: requiredQuantities.get(row.id)?.requiredPurchaseQuantity ?? "0",
      requiredPurchaseValue: requiredQuantities.get(row.id)?.requiredPurchaseValue ?? "0",
      coverageWithRequiredDays: requiredQuantities.get(row.id)?.coverageWithRequiredDays ?? "0",
      factor2: row.factor2, factor3: row.factor3,
      availableSmallest: row.availableSmallest, availableUnit1: row.availableUnit1,
      saleTimesMonth: row.saleTimesMonth, saleQuantityMonth: row.saleQuantityMonth,
      marketOrder30Days: row.marketOrder30Days,
      marketOrderAfterPurchase30Days: row.marketOrderAfterPurchase30Days,
      adjustmentQtySinceDisplay: row.adjustmentQtySinceDisplay,
      adjustmentValueSinceDisplay: row.adjustmentValueSinceDisplay,
      adjustmentQtySinceApproval: row.adjustmentQtySinceApproval,
      adjustmentValueSinceApproval: row.adjustmentValueSinceApproval,
      saleTimesFourMonths: row.saleTimesFourMonths, saleTimesYear: row.saleTimesYear,
      saleTimesAllTime: row.saleTimesAllTime, saleTimesPreviousYear: row.saleTimesPreviousYear,
      approximateCoverageDays: row.approximateCoverageDays,
      coverageAfterReserveDays: row.coverageAfterReserveDays,
      reserveCoverageDays: row.reserveCoverageDays,
      purchaseFactorCoverageDays: row.purchaseFactorCoverageDays,
    })),
    total: Number(rows[0]?.total ?? 0),
    requiredPurchaseValueTotals: (rows[0]?.required_purchase_value_totals ?? []) as Array<{
      currencyCode: string; value: string;
    }>,
    page: options.page, pageSize: options.pageSize, asOf,
  };
}

/** Evaluate existing device-local draft quantities against today's first-unit
 * purchase prices. No invoice/order is posted and no client subtotal is trusted.
 * Missing quantities from legacy drafts remain explicitly unpriced.
 */
const draftValueRequestSchema = z.object({
  drafts: z.array(z.object({
    id: z.number().int().positive(),
    items: z.array(z.object({
      id: z.number().int().positive(),
      requiredQuantity: z.string().regex(/^[1-9]\d{0,15}$/).nullable(),
    }).strict()).max(5_000),
  }).strict()).max(25),
}).strict().refine(input =>
  input.drafts.reduce((count, draft) => count + draft.items.length, 0) <= 20_000,
  "عدد أصناف المسودات أكبر من الحد المسموح");

/** Read-only, company-scoped, server-paginated stock and sales filters. */
export function itemOptionsListRoutes(pool: Pool): Router {
  const router = Router();
  const presetsPath = "/companies/:companyId/item-options-list/presets";
  // Presets are shared across every user/device of this company, never attached
  // to a user's local storage or used as a substitute for item access rights.
  const checkPresetsAccess = async (
    client: PoolClient, req: Request, companyId: number,
    edit = false, lockActor = true,
  ) => {
    const user = await currentActor(client, actor(req), lockActor);
    await companyAccess(client, user, companyId, "items.view");
    const entries = await directoryEntries(client, user, companyId);
    const listPage = entries.find(page => page.key === "company.item-options-list");
    if (!listPage) throw new HttpError(403, "forbidden", "قائمة الأصناف غير متاحة");
    assertDirectoryAccess(listPage, edit && !user.owner ? "edit" : "view");
    return user;
  };

  const draftPrintClassificationSchema=z.object({
    ids:z.array(z.number().int().min(1).max(2147483647)).min(1).max(300)
      .refine(ids=>new Set(ids).size===ids.length,"لا تكرر معرّف الصنف"),
  }).strict();
  router.post("/companies/:companyId/item-options-list/draft-print-classifications",handler(async(req,res)=>{
    const {ids}=parse(draftPrintClassificationSchema,req.body);
    const items=await readItems(pool,req,async(client,companyId)=>{
      // Exact existing print/export access, not the stronger sales/inventory projection.
      await checkPresetsAccess(client,req,companyId,false,false);
      return readDraftPrintClassifications(client,companyId,ids);
    });
    res.set("Cache-Control","private, no-store").json({items});
  }));

  /** Read-only snapshot for rows in device-local drafts. Quantities are provided
   * by the browser, but names, lot factors, sales and prices come from the
   * authorized company tables. Does not change drafts, inventory or accounts. */
  const draftReviewSchema = z.object({
    includeCoverage: z.boolean().optional().default(false),
    includeCompositionCoverage: z.boolean().optional().default(false),
    includeCoverageWithRequired: z.boolean().optional().default(false),
    includeMarketOrderCounts: z.boolean().optional().default(false),
    items: z.array(z.object({
      id: z.number().int().min(1).max(2147483647),
      requiredQuantity: z.string().regex(/^[1-9]\d{0,15}$/).nullable(),
    }).strict()).max(300).refine(items =>
      new Set(items.map(item => item.id)).size === items.length,
      "لا يمكن تكرار الصنف في طلب مؤشرات المسودة"),
  }).strict();
  router.post("/companies/:companyId/item-options-list/draft-review", handler(async (req, res) => {
    const input = parse(draftReviewSchema, req.body);
    const rows = await readItems(pool, req, async (client, companyId) => {
      const user = await currentActor(client, actor(req), false);
      const entries = await directoryEntries(client, user, companyId);
      const allowed = (key: string) => {
        const entry = entries.find(page => page.key === key);
        return !!entry?.enabled && !!entry.actionAccess.view;
      };
      if (!["company.item-options-list", "company.items", "company.sales",
            "company.purchases", "company.invoice", "company.stock-balances",
            "company.stock-movements"].every(allowed)
        || !await canReadItemCoverage(client, user, companyId))
        throw new HttpError(403, "item_filter_denied",
          "تتطلب مؤشرات المسودات صلاحيات قائمة الأصناف والمبيعات والمشتريات والمخزون");
      if (!input.items.length) return [];
      await assertItemSaleRankingsReady(client);
      const today = String((await client.query(
        "SELECT (clock_timestamp() AT TIME ZONE 'Asia/Aden')::date::text AS today"
      )).rows[0].today);
      const needsCoverage = input.includeCoverage || input.includeCoverageWithRequired;
      // The saved draft quantity is in first units, unlike stock and reserve.
      const projectedAvailable = `greatest(coverage_rate.quantity + r.required_quantity
        * greatest(i.factor2::numeric*i.factor3::numeric,1) - i.reserve_quantity,0)`;
      const response = await client.query(
        `WITH requested AS (
           SELECT id,required_quantity FROM jsonb_to_recordset($3::jsonb)
             AS request(id integer,required_quantity numeric)
         ), annual_sales AS (
           SELECT activity.item_id,
             SUM(activity.sale_invoices-activity.sale_return_invoices) AS sale_times_year
           FROM (
             SELECT company_id,item_id,document_date,sale_invoices,sale_return_invoices
               FROM item_daily_activity
              WHERE company_id=$1 AND document_date BETWEEN
                ($2::date-interval '1 year'+interval '1 day')::date AND $2::date
             UNION ALL
             SELECT company_id,item_id,document_date,sale_invoices,sale_return_invoices
               FROM staged_item_daily_activity_cache
              WHERE company_id=$1 AND document_date BETWEEN
                ($2::date-interval '1 year'+interval '1 day')::date AND $2::date
           ) activity JOIN requested r ON r.id=activity.item_id
           GROUP BY activity.item_id
         )
         SELECT i.id AS "itemId",
           i.composition_id AS "compositionId",
           i.revision AS "revision",i.reserve_quantity::text AS "reserveQuantity",
           i.order_alert_quantity::text AS "orderAlertQuantity",
           i.order_stopped_until::text AS "orderStoppedUntil",
           round((COALESCE(stock.stock_showroom,0)+COALESCE(stock.stock_warehouse,0))
             / greatest(i.factor2::numeric*i.factor3::numeric,1),4)::text AS "availableUnit1",
           round((COALESCE(sale_rank.net_sale_quantity,0)
             + COALESCE(staged_rank.net_sale_quantity,0)
             + COALESCE(planning_fix.month_delta,0))
             / greatest(i.factor2::numeric*i.factor3::numeric,1),4)::text AS "saleQuantityMonth",
           (COALESCE(sale_rank.net_sale_invoices,0)
             + COALESCE(staged_rank.net_sale_invoices,0))::text AS "saleTimesMonth",
           COALESCE(annual_sales.sale_times_year,0)::text AS "saleTimesYear",
           greatest(i.purchase_factor,1)::integer AS "purchaseFactor",
           i.min_order_quantity::text AS "minOrderQuantity",i.reviewed AS "reviewed",
           i.purchase_price::text AS "purchasePrice",
           currency.code AS "purchaseCurrencyCode",
           ${input.includeMarketOrderCounts
             ? 'stock.market_order_days_30d::text'
             : 'NULL::text'} AS "marketOrder30Days",
           ${input.includeMarketOrderCounts
             ? 'stock.market_order_days_after_purchase_30d::text'
             : 'NULL::text'} AS "marketOrderAfterPurchase30Days",
           ${input.includeCoverage ? 'coverage.approximate_coverage_days::text' : 'NULL::text'}
             AS "approximateCoverageDays",
           ${input.includeCoverage ? 'coverage.coverage_after_reserve_days::text' : 'NULL::text'}
             AS "coverageAfterReserveDays",
           ${input.includeCoverageWithRequired ? `(CASE
             WHEN r.required_quantity IS NULL THEN NULL
             WHEN coverage_rate.sales <= 0 THEN
               CASE WHEN ${projectedAvailable} = 0 THEN 0 ELSE 9999 END
             ELSE round(${projectedAvailable} * coverage_rate.days / coverage_rate.sales,2)
             END)::text` : 'NULL::text'} AS "coverageWithRequiredDays",
           CASE WHEN r.required_quantity IS NULL THEN NULL
             ELSE round(i.purchase_price * r.required_quantity,4)::text
           END AS "requiredPurchaseValue"
         FROM requested r
         JOIN items i ON i.company_id=$1 AND i.id=r.id
         JOIN company_currencies currency
           ON currency.company_id=i.company_id AND currency.id=i.currency_id
         LEFT JOIN item_statistics stock ON stock.company_id=i.company_id AND stock.item_id=i.id
         LEFT JOIN item_sale_rankings sale_rank ON sale_rank.company_id=i.company_id
           AND sale_rank.item_id=i.id AND sale_rank.as_of_date=$2::date
         LEFT JOIN staged_item_sale_rankings staged_rank ON staged_rank.company_id=i.company_id
           AND staged_rank.item_id=i.id AND staged_rank.as_of_date=$2::date
         LEFT JOIN LATERAL (
           SELECT SUM(quantity_delta) AS month_delta
           FROM legacy_sales_planning_daily_deltas planning
           WHERE planning.company_id=$1 AND planning.item_id=i.id
             AND planning.document_date BETWEEN
               ($2::date-interval '1 month'+interval '1 day')::date AND $2::date
         ) planning_fix ON TRUE
         LEFT JOIN annual_sales ON annual_sales.item_id=i.id
         ${needsCoverage ? itemCoverageJoin : ""}
         ORDER BY i.id`,
        [companyId, today, JSON.stringify(input.items.map(item => ({
          id:item.id, required_quantity:item.requiredQuantity,
        })))],
      );
      const compositionIds = input.includeCompositionCoverage
        ? [...new Set(response.rows.map(row => row.compositionId)
          .filter((value): value is number => typeof value === "number"))]
        : [];
      // Read materialized 'all' projections only; never raw invoices or stock.
      const compositionRows = compositionIds.length ? (await client.query(
        `WITH sales AS (
           SELECT d.composition_id,
             COALESCE(SUM(d.sale_unit1) FILTER (WHERE d.document_date >=
               ($2::date-INTERVAL '1 month'+INTERVAL '1 day')::date),0) AS month_sales,
             COALESCE(SUM(d.sale_unit1),0) AS four_month_sales
           FROM item_composition_daily_statistics d
           JOIN item_compositions c ON c.company_id=d.company_id AND c.id=d.composition_id
           WHERE d.company_id=$1 AND d.composition_id=ANY($3::integer[])
             AND ((c.price_split_threshold IS NULL AND d.group_key='all')
               OR (c.price_split_threshold IS NOT NULL AND d.group_key IN ('higher','lower')))
             AND d.document_date BETWEEN
               ($2::date-INTERVAL '4 months'+INTERVAL '1 day')::date AND $2::date
           GROUP BY d.composition_id
         )
         , stock AS (
           SELECT s.composition_id,SUM(s.available_unit1) AS available_unit1
           FROM item_composition_statistics s
           JOIN item_compositions c ON c.company_id=s.company_id AND c.id=s.composition_id
           WHERE s.company_id=$1 AND s.composition_id=ANY($3::integer[])
             AND ((c.price_split_threshold IS NULL AND s.group_key='all')
               OR (c.price_split_threshold IS NOT NULL AND s.group_key IN ('higher','lower')))
           GROUP BY s.composition_id
         )
         SELECT s.composition_id,
           ${compositionCoverageDaysSql("s.available_unit1", "sales.month_sales", "sales.four_month_sales")}::text
             AS coverage_days
         FROM stock s
         LEFT JOIN sales ON sales.composition_id=s.composition_id`,
        [companyId, today, compositionIds],
      )).rows : [];
      const compositionById = new Map(compositionRows.map(row => [
        Number(row.composition_id), row.coverage_days == null
          ? null : String(row.coverage_days),
      ] as const));
      return response.rows.map(row => ({
        ...row,
        compositionCoverageDays: row.compositionId == null ? "0"
          : compositionById.get(Number(row.compositionId)) ?? "0",
      }));
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({items:rows});
  }));

  router.post("/companies/:companyId/item-options-list/draft-values", handler(async (req, res) => {
    const input = parse(draftValueRequestSchema, req.body);
    const result = await readItems(pool, req, async (client, companyId) => {
      // Match the list's access policy, not merely generic items.view.
      // Read-only transaction: avoid a SELECT FOR UPDATE on the user row.
      const user = await currentActor(client, actor(req), false);
      const entries = await directoryEntries(client, user, companyId);
      const visible = (key: string) => {
        const entry = entries.find(page => page.key === key);
        return !!entry?.enabled && !!entry.actionAccess.view;
      };
      if (!["company.item-options-list", "company.items", "company.sales",
            "company.purchases", "company.invoice", "company.stock-balances",
            "company.stock-movements"].every(visible)
          || !await canReadItemCoverage(client, user, companyId))
        throw new HttpError(403, "item_filter_denied",
          "تتطلب قيم المسودات صلاحيات قائمة الأصناف والمبيعات والمشتريات والمخزون");

      const known = input.drafts.map(draft => ({
        id: draft.id,
        itemCount: draft.items.length,
        pricedCount: 0,
        totals: [] as Array<{ currencyCode: string; value: string }>,
      }));
      const byId = new Map(known.map(item => [item.id, item]));
      const pricedRows = input.drafts.flatMap(draft => draft.items
        .filter(item => item.requiredQuantity !== null)
        .map(item => ({
          draft_id: draft.id, item_id: item.id,
          required_quantity: item.requiredQuantity,
        })));
      if (pricedRows.length) {
        const rows = await client.query(
          `WITH requested AS (
             SELECT DISTINCT ON (draft_id,item_id)
               draft_id, item_id, required_quantity
             FROM jsonb_to_recordset($2::jsonb)
               AS incoming(draft_id integer,item_id integer,required_quantity numeric)
             ORDER BY draft_id,item_id
           )
           SELECT requested.draft_id, currency.code AS currency_code,
             SUM(ROUND(i.purchase_price::numeric * requested.required_quantity,4))::text AS value,
             COUNT(*)::integer AS priced_count
           FROM requested
           JOIN items i ON i.company_id=$1 AND i.id=requested.item_id
             AND i.purchase_price IS NOT NULL
           JOIN company_currencies currency
             ON currency.company_id=i.company_id AND currency.id=i.currency_id
           GROUP BY requested.draft_id,currency.code
           ORDER BY requested.draft_id,currency.code`,
          [companyId, JSON.stringify(pricedRows)],
        );
        for (const row of rows.rows) {
          const draft = byId.get(Number(row.draft_id));
          if (!draft) continue;
          draft.pricedCount += Number(row.priced_count);
          draft.totals.push({
            currencyCode: String(row.currency_code), value: String(row.value),
          });
        }
      }
      return known.map(draft => ({
        ...draft, missingCount: draft.itemCount - draft.pricedCount,
      }));
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ drafts: result });
  }));
  router.get(presetsPath, handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const items = await transaction(pool, async client => {
      await checkPresetsAccess(client, req, companyId);
      const rows = await client.query(
        `SELECT p.id,p.name,p.filters,p.created_by,p.created_at,
                COALESCE(NULLIF(u.display_name,''),u.name) AS created_by_name
           FROM company_item_options_presets p
           JOIN users u ON u.id=p.created_by
          WHERE p.company_id=$1 ORDER BY lower(p.name),p.id`,
        [companyId],
      );
      return rows.rows.map(row => ({
        id: Number(row.id), name: String(row.name),
        filters: itemOptionsPresetFiltersSchema.parse(row.filters),
        createdBy: Number(row.created_by),
        createdByName: String(row.created_by_name),
        createdAt: (row.created_at as Date).toISOString(),
      }));
    });
    res.json({ items });
  }));
  router.post(presetsPath, handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const input = parse(itemOptionsPresetCreateSchema, req.body);
    const saved = await transaction(pool, async client => {
      const user = await checkPresetsAccess(client, req, companyId);
      // A case-insensitive unique index also resolves simultaneous submissions.
      const inserted = await client.query(
        `INSERT INTO company_item_options_presets(company_id,name,filters,created_by)
         VALUES($1,$2,$3::jsonb,$4)
         ON CONFLICT DO NOTHING RETURNING id,name,created_at`,
        [companyId,input.name,JSON.stringify(input.filters),user.id],
      );
      if (!inserted.rowCount) throw new HttpError(409, "preset_exists",
        "يوجد فلتر محفوظ بنفس الاسم في هذه الشركة؛ اختر اسمًا مختلفًا.");
      const row = inserted.rows[0];
      await audit(client,user,"item.options-preset.create","itemOptionsPreset",
        Number(row.id),null,{name:input.name,filters:input.filters},companyId);
      return {id:Number(row.id),name:String(row.name),filters:input.filters,
        createdBy:user.id,createdByName:user.displayName,
        createdAt:(row.created_at as Date).toISOString()};
    });
    res.status(201).json({ item:saved });
  }));
  router.delete(`${presetsPath}/:presetId`, handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const presetId = id(req.params.presetId);
    await transaction(pool, async client => {
      const user = await checkPresetsAccess(client, req, companyId, true);
      const referenced=await client.query(
        "SELECT 1 FROM company_item_options_preset_groups WHERE company_id=$1 AND $2::bigint=ANY(preset_ids) LIMIT 1",
        [companyId,presetId]);
      if(referenced.rowCount)
        throw new HttpError(409,"preset_used_in_group",
          "هذا الخيار مستخدم في تجميع محفوظ؛ احذف التجميع أولًا حتى لا يتعطل");
      const deleted = await client.query(
        "DELETE FROM company_item_options_presets WHERE id=$1 AND company_id=$2 RETURNING id,name,filters",
        [presetId,companyId],
      );
      if (!deleted.rowCount) throw new HttpError(404,"preset_not_found","الفلتر المحفوظ غير موجود");
      await audit(client,user,"item.options-preset.delete","itemOptionsPreset",presetId,
        {name:deleted.rows[0].name,filters:deleted.rows[0].filters},null,companyId);
    });
    res.json({ok:true});
  }));

  // Ordered combinations are shared company records. The run is a read-only
  // preparation. The browser atomically replaces its device-local drafts only
  // after every saved filter has been fully fetched successfully.
  const presetGroupsPath = "/companies/:companyId/item-options-list/preset-groups";
  router.get(presetGroupsPath, handler(async (req,res) => {
    const companyId = id(req.params.companyId);
    const items = await transaction(pool, async client => {
      await checkPresetsAccess(client,req,companyId);
      const rows=await client.query(
        `SELECT grp.id,grp.name,grp.preset_ids,grp.created_by,grp.created_at,
           COALESCE(NULLIF(u.display_name,''),u.name) AS created_by_name
           FROM company_item_options_preset_groups grp
           JOIN users u ON u.id=grp.created_by
           WHERE grp.company_id=$1 ORDER BY lower(grp.name),grp.id`,[companyId]);
      return rows.rows.map(row=>({
        id:Number(row.id),name:String(row.name),
        presetIds:(row.preset_ids as string[]).map(Number),
        createdBy:Number(row.created_by),createdByName:String(row.created_by_name),
        createdAt:(row.created_at as Date).toISOString(),
      }));
    });
    res.setHeader("Cache-Control","private, no-store");
    res.json({items});
  }));
  router.post(presetGroupsPath, handler(async (req,res) => {
    const companyId=id(req.params.companyId);
    const input=parse(itemOptionsPresetGroupCreateSchema,req.body);
    const item=await transaction(pool,async client=>{
      const user=await checkPresetsAccess(client,req,companyId);
      const found=await client.query(
        "SELECT id FROM company_item_options_presets WHERE company_id=$1 AND id=ANY($2::bigint[])",
        [companyId,input.presetIds]);
      if(found.rowCount!==input.presetIds.length)
        throw new HttpError(409,"preset_group_missing_option",
          "أحد الخيارات المحفوظة غير موجود في الشركة؛ راجع مكونات التجميع");
      const inserted=await client.query(
        `INSERT INTO company_item_options_preset_groups(company_id,name,preset_ids,created_by)
         VALUES($1,$2,$3::bigint[],$4)
         ON CONFLICT DO NOTHING RETURNING id,name,created_at`,
        [companyId,input.name,input.presetIds,user.id]);
      if(!inserted.rowCount)
        throw new HttpError(409,"preset_group_exists","يوجد تجميع محفوظ بهذا الاسم");
      const row=inserted.rows[0];
      await audit(client,user,"item.options-preset-group.create","itemOptionsPresetGroup",
        Number(row.id),null,{name:input.name,presetIds:input.presetIds},companyId);
      return {id:Number(row.id),name:String(row.name),presetIds:input.presetIds,
        createdBy:user.id,createdByName:user.displayName,
        createdAt:(row.created_at as Date).toISOString()};
    });
    res.status(201).json({item});
  }));
  router.delete(`${presetGroupsPath}/:groupId`,handler(async(req,res)=>{
    const companyId=id(req.params.companyId);
    const groupId=id(req.params.groupId);
    await transaction(pool,async client=>{
      const user=await checkPresetsAccess(client,req,companyId,true);
      const deleted=await client.query(
        "DELETE FROM company_item_options_preset_groups WHERE company_id=$1 AND id=$2 RETURNING name,preset_ids",
        [companyId,groupId]);
      if(!deleted.rowCount)
        throw new HttpError(404,"preset_group_not_found","التجميع غير موجود");
      await audit(client,user,"item.options-preset-group.delete","itemOptionsPresetGroup",
        groupId,{name:deleted.rows[0].name,presetIds:deleted.rows[0].preset_ids},null,companyId);
    });
    res.json({ok:true});
  }));
  router.post(`${presetGroupsPath}/:groupId/prepare`,handler(async(req,res)=>{
    const companyId=id(req.params.companyId);
    const groupId=id(req.params.groupId);
    const result=await readItems(pool,req,async(client,accessCompanyId)=>{
      if(accessCompanyId!==companyId) throw new HttpError(403,"forbidden","الشركة غير مطابقة");
      const rows=await client.query(
        "SELECT id,name,preset_ids FROM company_item_options_preset_groups WHERE company_id=$1 AND id=$2",
        [companyId,groupId]);
      if(!rows.rowCount)
        throw new HttpError(404,"preset_group_not_found","التجميع غير موجود");
      const group=rows.rows[0];
      const presetIds=(group.preset_ids as string[]).map(Number);
      const presetRows=await client.query(
        "SELECT id,name,filters FROM company_item_options_presets WHERE company_id=$1 AND id=ANY($2::bigint[])",
        [companyId,presetIds]);
      const byId=new Map(presetRows.rows.map(row=>[Number(row.id),row]));
      if(presetIds.some(presetId=>!byId.has(presetId)))
        throw new HttpError(409,"preset_group_missing_option",
          "أحد الخيارات المحفوظة في التجميع محذوف؛ لم تُستبدل المسودات");
      const excludedIds=new Set<number>();
      const stages: Array<{
        presetId:number; name:string; items:Array<{id:number;code:string;name:string;requiredQuantity:string}>;
      }>=[];
      for(const presetId of presetIds){
        const preset=byId.get(presetId)!;
        const filters=itemOptionsPresetFiltersSchema.parse(preset.filters);
        const legacy=filters.coverageFilterVersion!==2;
        const oldNet=legacy && filters.useReserve!==false;
        const opts=querySchema.parse({
          ...filters,
          coverageMin:oldNet ? "" : filters.coverageMin,
          coverageMax:oldNet ? "" : filters.coverageMax,
          coverageWithReserveMin:legacy ? (oldNet?filters.coverageMin:"") : filters.coverageWithReserveMin,
          coverageWithReserveMax:legacy ? (oldNet?filters.coverageMax:"") : filters.coverageWithReserveMax,
          excludeReviewed:filters.excludeReviewed?"true":"false",
          excludeMarketLinked:filters.excludeMarketLinked?"true":"false",
          excludeOrderStopped:filters.excludeOrderStopped?"true":"false",
          // Exclude only items already assigned in PREVIOUS group stages.
          excludeOrderDrafts:"true",
          page:1,pageSize:50,
        });
        const match=await filteredItems(client,actor(req),companyId,opts,true,
          [...excludedIds],true);
        const items=("items" in match && Array.isArray(match.items)) ? match.items : null;
        if(!items) throw new HttpError(500,"invalid_preset_group_result","تعذر تحضير أصناف التجميع");
        for(const item of items) excludedIds.add(item.id);
        if(excludedIds.size>10_000)
          throw new HttpError(413,"preset_group_too_large",
            "تجاوز تجميع الخيارات 10000 صنف؛ ضيّق بعض المجموعات. لم تتغير المسودات");
        stages.push({presetId,name:String(preset.name),items});
      }
      return {id:groupId,name:String(group.name),stages,totalUnique:excludedIds.size};
    });
    res.setHeader("Cache-Control","private, no-store");
    res.json({result});
  }));

  // Update only reserve quantity; respect card revision and audit every edit.
  // Never send the full card on a row-level edit.
  router.patch("/companies/:companyId/items/:itemId/reserve-quantity", handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const itemId = id(req.params.itemId);
    const input = parse(z.object({
      revision: z.number().int().positive(),
      reserveQuantity: itemWholeQuantitySchema,
    }).strict(), req.body);
    const result = await transaction(pool, async client => {
      const user = await currentActor(client, actor(req));
      // This report has a separately configurable "edit" permission:
      // the company can grant stock-reserve editing to a sales position
      // without having to grant broader item-master management permissions.
      await companyAccess(client, user, companyId, "items.view");
      const entries = await directoryEntries(client, user, companyId);
      const listPage = entries.find(page => page.key === "company.item-options-list");
      if (!listPage) throw new HttpError(403, "forbidden", "قائمة الأصناف غير متاحة");
      assertDirectoryAccess(listPage, "edit");
      const row = (await client.query(
        "SELECT revision, reserve_quantity FROM items WHERE company_id=$1 AND id=$2 FOR UPDATE",
        [companyId, itemId],
      )).rows[0];
      if (!row) throw new HttpError(404, "item_not_found", "الصنف غير موجود");
      if (Number(row.revision) !== input.revision)
        throw new HttpError(409, "stale_item", "عُدّل كرت الصنف من مستخدم آخر؛ حدّث القائمة ثم حاول مجددًا.");
      if (String(row.reserve_quantity) === input.reserveQuantity)
        return { itemId, revision: Number(row.revision), reserveQuantity: input.reserveQuantity };
      const updated = (await client.query(
        `UPDATE items SET reserve_quantity=$3::numeric,
             revision=revision+1, updated_at=clock_timestamp()
         WHERE company_id=$1 AND id=$2 AND revision=$4
         RETURNING revision,reserve_quantity`,
        [companyId, itemId, input.reserveQuantity, input.revision],
      )).rows[0];
      if (!updated) throw new HttpError(409, "stale_item", "تغيرت نسخة الصنف؛ حدّث القائمة.");
      await audit(client, user, "item.field.update", "item", itemId,
        { field: "reserveQuantity", value: String(row.reserve_quantity) },
        { field: "reserveQuantity", value: String(updated.reserve_quantity) }, companyId);
      return { itemId, revision: Number(updated.revision), reserveQuantity: String(updated.reserve_quantity) };
    });
    res.json({ result });
  }));

  // Planning/reference value only: never touch inventory or invoice pricing.
  router.patch("/companies/:companyId/items/:itemId/purchase-factor", handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const itemId = id(req.params.itemId);
    const input = parse(z.object({
      revision: z.number().int().positive(),
      purchaseFactor: itemFactorSchema,
    }).strict(), req.body);
    const result = await transaction(pool, async client => {
      const user = await currentActor(client, actor(req));
      await companyAccess(client, user, companyId, "items.view");
      const entries = await directoryEntries(client, user, companyId);
      const listPage = entries.find(page => page.key === "company.item-options-list");
      if (!listPage) throw new HttpError(403, "forbidden", "قائمة الأصناف غير متاحة");
      assertDirectoryAccess(listPage, "edit");
      const row = (await client.query(
        "SELECT revision, purchase_factor FROM items WHERE company_id=$1 AND id=$2 FOR UPDATE",
        [companyId, itemId],
      )).rows[0];
      if (!row) throw new HttpError(404, "item_not_found", "الصنف غير موجود");
      if (Number(row.revision) !== input.revision)
        throw new HttpError(409, "stale_item", "عُدّل كرت الصنف من مستخدم آخر؛ حدّث القائمة ثم حاول مجددًا.");
      if (Number(row.purchase_factor) === input.purchaseFactor)
        return { itemId, revision: Number(row.revision), purchaseFactor: input.purchaseFactor };
      const updated = (await client.query(
        `UPDATE items SET purchase_factor=$3::integer,
              revision=revision+1, updated_at=clock_timestamp()
          WHERE company_id=$1 AND id=$2 AND revision=$4
          RETURNING revision,purchase_factor`,
        [companyId, itemId, input.purchaseFactor, input.revision],
      )).rows[0];
      if (!updated) throw new HttpError(409, "stale_item", "تغيرت نسخة الصنف؛ حدّث القائمة.");
      await audit(client, user, "item.field.update", "item", itemId,
        { field: "purchaseFactor", value: Number(row.purchase_factor) },
        { field: "purchaseFactor", value: Number(updated.purchase_factor) }, companyId);
      return { itemId, revision: Number(updated.revision), purchaseFactor: Number(updated.purchase_factor) };
    });
    res.json({ result });
  }));
  // A company-scoped quick edit of the automatic planning floor; it never
  // changes stored device-local draft quantities, invoices or inventory.
  router.patch("/companies/:companyId/items/:itemId/min-order-quantity", handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const itemId = id(req.params.itemId);
    const input = parse(z.object({
      revision: z.number().int().positive(),
      minOrderQuantity: itemMinOrderQuantitySchema,
    }).strict(), req.body);
    const result = await transaction(pool, async client => {
      const user = await currentActor(client, actor(req));
      await companyAccess(client, user, companyId, "items.view");
      const entries = await directoryEntries(client, user, companyId);
      const listPage = entries.find(page => page.key === "company.item-options-list");
      if (!listPage) throw new HttpError(403, "forbidden", "قائمة الأصناف غير متاحة");
      assertDirectoryAccess(listPage, "edit");
      const row = (await client.query(
        "SELECT revision, min_order_quantity FROM items WHERE company_id=$1 AND id=$2 FOR UPDATE",
        [companyId, itemId],
      )).rows[0];
      if (!row) throw new HttpError(404, "item_not_found", "الصنف غير موجود");
      if (Number(row.revision) !== input.revision)
        throw new HttpError(409, "stale_item", "عُدّل كرت الصنف من مستخدم آخر؛ حدّث القائمة ثم حاول مجددًا.");
      if (String(row.min_order_quantity) === input.minOrderQuantity)
        return { itemId, revision: Number(row.revision), minOrderQuantity: input.minOrderQuantity };
      const updated = (await client.query(
        `UPDATE items SET min_order_quantity=$3::integer,
           revision=revision+1,updated_at=clock_timestamp()
         WHERE company_id=$1 AND id=$2 AND revision=$4
         RETURNING revision,min_order_quantity`,
        [companyId, itemId, input.minOrderQuantity, input.revision],
      )).rows[0];
      if (!updated) throw new HttpError(409, "stale_item", "تغيرت نسخة الصنف؛ حدّث القائمة.");
      await audit(client, user, "item.field.update", "item", itemId,
        { field: "minOrderQuantity", value: String(row.min_order_quantity) },
        { field: "minOrderQuantity", value: String(updated.min_order_quantity) }, companyId);
      return { itemId, revision: Number(updated.revision),
        minOrderQuantity: String(updated.min_order_quantity) };
    });
    res.json({ result });
  }));

  // Review marker shares company scope, page edit permission, revision and audit.
  router.patch("/companies/:companyId/items/:itemId/reviewed", handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const itemId = id(req.params.itemId);
    const input = parse(z.object({
      revision: z.number().int().positive(),
      reviewed: z.boolean(),
    }).strict(), req.body);
    const result = await transaction(pool, async client => {
      const user = await currentActor(client, actor(req));
      await companyAccess(client, user, companyId, "items.view");
      const entries = await directoryEntries(client, user, companyId);
      const listPage = entries.find(page => page.key === "company.item-options-list");
      if (!listPage) throw new HttpError(403, "forbidden", "قائمة الأصناف غير متاحة");
      assertDirectoryAccess(listPage, "edit");
      const row = (await client.query(
        "SELECT revision, reviewed FROM items WHERE company_id=$1 AND id=$2 FOR UPDATE",
        [companyId, itemId],
      )).rows[0];
      if (!row) throw new HttpError(404, "item_not_found", "الصنف غير موجود");
      if (Number(row.revision) !== input.revision)
        throw new HttpError(409, "stale_item", "عُدّل كرت الصنف من مستخدم آخر؛ حدّث القائمة ثم حاول مجددًا.");
      if (Boolean(row.reviewed) === input.reviewed)
        return { itemId, revision: Number(row.revision), reviewed: input.reviewed };
      const updated = (await client.query(
        `UPDATE items SET reviewed=$3::boolean,
           revision=revision+1,updated_at=clock_timestamp()
         WHERE company_id=$1 AND id=$2 AND revision=$4
         RETURNING revision,reviewed`,
        [companyId, itemId, input.reviewed, input.revision],
      )).rows[0];
      if (!updated) throw new HttpError(409, "stale_item", "تغيرت نسخة الصنف؛ حدّث القائمة.");
      await audit(client, user, "item.field.update", "item", itemId,
        { field: "reviewed", value: Boolean(row.reviewed) },
        { field: "reviewed", value: Boolean(updated.reviewed) }, companyId);
      return { itemId, revision: Number(updated.revision),
        reviewed: Boolean(updated.reviewed) };
    });
    res.json({ result });
  }));

  // Edits only the explicitly configured threshold for special-item order reminders.
  // NULL disables the reminder; zero is valid. Order stoppage is independent.
  router.patch("/companies/:companyId/items/:itemId/order-alert-quantity", handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const itemId = id(req.params.itemId);
    const input = parse(z.object({
      revision: z.number().int().positive(),
      orderAlertQuantity: itemOrderAlertQuantitySchema,
    }).strict(), req.body);
    const result = await transaction(pool, async client => {
      const user = await currentActor(client,actor(req));
      await companyAccess(client,user,companyId,"items.view");
      const listPage = (await directoryEntries(client,user,companyId))
        .find(page => page.key === "company.item-options-list");
      if (!listPage) throw new HttpError(403,"forbidden","قائمة الأصناف غير متاحة");
      assertDirectoryAccess(listPage,"edit");
      const row = (await client.query<{revision:number;order_alert_quantity:string|null}>(
        "SELECT revision,order_alert_quantity::text FROM items WHERE company_id=$1 AND id=$2 FOR UPDATE",
        [companyId,itemId],
      )).rows[0];
      if (!row) throw new HttpError(404,"item_not_found","الصنف غير موجود");
      if (Number(row.revision) !== input.revision)
        throw new HttpError(409,"stale_item","عُدّل كرت الصنف من مستخدم آخر؛ حدّث القائمة ثم حاول مجددًا.");
      if (row.order_alert_quantity === input.orderAlertQuantity)
        return {itemId,revision:Number(row.revision),orderAlertQuantity:input.orderAlertQuantity};
      const updated = (await client.query<{revision:number;order_alert_quantity:string|null}>(
        "UPDATE items SET order_alert_quantity=$3::numeric," +
          " revision=revision+1, updated_at=clock_timestamp()" +
          " WHERE company_id=$1 AND id=$2 AND revision=$4" +
          " RETURNING revision,order_alert_quantity::text",
        [companyId,itemId,input.orderAlertQuantity,input.revision],
      )).rows[0];
      if (!updated) throw new HttpError(409,"stale_item","تغيرت نسخة الصنف؛ حدّث القائمة.");
      await audit(client,user,"item.field.update","item",itemId,
        {field:"orderAlertQuantity",value:row.order_alert_quantity},
        {field:"orderAlertQuantity",value:updated.order_alert_quantity},companyId);
      return {itemId,revision:Number(updated.revision),orderAlertQuantity:updated.order_alert_quantity};
    });
    res.json({result});
  }));

  // Only the card's stoppage date changes. This does NOT disable the special-item
  // alert, including its zero threshold. Clearing orderAlertQuantity does.
  router.patch("/companies/:companyId/items/:itemId/order-stop-period", handler(async (req, res) => {
    const companyId = id(req.params.companyId);
    const itemId = id(req.params.itemId);
    const input = parse(z.object({
      revision: z.number().int().positive(),
      period: z.enum(["ten-years","one-year","four-months","three-days","resume"]),
    }).strict(), req.body);
    const months = input.period === "ten-years" ? 120
      : input.period === "one-year" ? 12
        : input.period === "four-months" ? 4 : 0;
    const days = input.period === "three-days" ? 3 : 0;
    const resume = input.period === "resume";
    const result = await transaction(pool, async client => {
      const user = await currentActor(client,actor(req));
      await companyAccess(client,user,companyId,"items.view");
      const listPage = (await directoryEntries(client,user,companyId))
        .find(page => page.key === "company.item-options-list");
      if (!listPage) throw new HttpError(403,"forbidden","قائمة الأصناف غير متاحة");
      assertDirectoryAccess(listPage,"edit");
      const row = (await client.query<{revision:number;order_stopped_until:string|null}>(
        "SELECT revision,order_stopped_until::text FROM items WHERE company_id=$1 AND id=$2 FOR UPDATE",
        [companyId,itemId],
      )).rows[0];
      if (!row) throw new HttpError(404,"item_not_found","الصنف غير موجود");
      if (Number(row.revision) !== input.revision)
        throw new HttpError(409,"stale_item","عُدّل كرت الصنف من مستخدم آخر؛ حدّث القائمة ثم حاول مجددًا.");
      if (resume && row.order_stopped_until === null)
        return {itemId,revision:Number(row.revision),orderStoppedUntil:null};
      const updated = (await client.query<{revision:number;order_stopped_until:string|null}>(
        "UPDATE items SET order_stopped_until= CASE WHEN $6::boolean THEN NULL ELSE" +
          " ((clock_timestamp() AT TIME ZONE 'Asia/Aden')::date" +
          " + make_interval(months => $3::integer, days => $5::integer))::date END," +
          " revision=revision+1, updated_at=clock_timestamp()" +
          " WHERE company_id=$1 AND id=$2 AND revision=$4" +
          " RETURNING revision,order_stopped_until::text",
        [companyId,itemId,months,input.revision,days,resume],
      )).rows[0];
      if (!updated) throw new HttpError(409,"stale_item","تغيرت نسخة الصنف؛ حدّث القائمة.");
      await audit(client,user,"item.field.update","item",itemId,
        {field:"orderStoppedUntil",value:row.order_stopped_until},
        {field:"orderStoppedUntil",value:updated.order_stopped_until},companyId);
      return {itemId,revision:Number(updated.revision),
        orderStoppedUntil:updated.order_stopped_until};
    });
    res.json({result});
  }));

  // This read-only endpoint uses exactly the same applied filters/sort as the
  // table, but excludes the shared selection at SQL level on EVERY page.
  // It never creates a purchase order or changes shared checkmarks.
  // Browser drafts are device-local, so a body transports IDs without URL
  // length limits. Same readItems authorization and SQL path as the GET route.
  router.post("/companies/:companyId/item-options-list/unselected/query", handler(async (req, res) => {
    const options = parse(querySchema, req.query);
    const {excludedItemIds} = parse(draftExclusionSchema, req.body);
    const result = await readItems(pool, req,
      (client, companyId) => filteredItems(client, actor(req), companyId, options, true, excludedItemIds));
    res.setHeader("Cache-Control","private, no-store");
    res.json({result});
  }));
  router.post("/companies/:companyId/item-options-list/query", handler(async (req, res) => {
    const options = parse(querySchema, req.query);
    const {excludedItemIds} = parse(draftExclusionSchema, req.body);
    const result = await readItems(pool, req,
      (client, companyId) => filteredItems(client, actor(req), companyId, options, false, excludedItemIds));
    res.setHeader("Cache-Control","private, no-store");
    res.json({result});
  }));
  router.get("/companies/:companyId/item-options-list/unselected", handler(async (req, res) => {
    const options = parse(querySchema, req.query);
    const result = await readItems(pool, req,
      (client, companyId) => filteredItems(client, actor(req), companyId, options, true));
    // Prevent a stale GET from showing outdated first-unit quantities after
    // stock/sales/factor changes. POST queries already use this no-store policy.
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ result });
  }));
  router.get("/companies/:companyId/item-options-list", handler(async (req, res) => {
    const options = parse(querySchema, req.query);
    const result = await readItems(pool, req,
      (client, companyId) => filteredItems(client, actor(req), companyId, options));
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ result });
  }));
  return router;
}
