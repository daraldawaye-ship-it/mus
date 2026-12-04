import { recentItemPhotosRoutes } from "./routes-recent-item-photos.ts";
import { itemsWithoutPhotosRoutes } from "./routes-items-without-photos.ts";
import { slipReceiptRoutes } from "./routes-slip-receipts.ts";
import { marketMaintenance } from "./market/gateway.ts";
import { Router } from "express";
import { interestEventRoutes } from "./routes-interest-events.ts";
import type { InterestStorage } from "./services/interest-storage.ts";
import type { Pool } from "pg";
import { publicRoutes } from "./routes-public.ts";
import { companyRoutes } from "./routes-companies.ts";
import { companyDeviceRoutes } from "./routes-company-devices.ts";
import { walletRoutes } from "./routes-wallet.ts";
import { notificationRoutes } from "./routes-notifications.ts";
import { memoFeatureRuleRoutes } from "./memoFeatureRuleRoutes.ts";
import { memoRoutes } from "./routes-memos.ts";
import { questionRoutes } from "./routes-questions.ts";
import { inquiryRoutes } from "./routes-inquiries.ts";
import { medicineMarketRoutes } from "./routes-medicine-market.ts";
import { taskRoutes } from "./routes-tasks.ts";
import { attendanceRoutes } from "./routes-attendance.ts";
import { attendanceApprovalRoutes } from "./routes-attendance-approvals.ts";
import { attendanceAdjustmentRoutes } from "./routes-attendance-adjustments.ts";
import { employeeAttendanceRoutes } from "./routes-employee-attendance.ts";
import { accountRoutes } from "./routes-accounts.ts";
import { accountStatisticsRoutes } from "./routes-account-statistics.ts";
import { currencyRoutes } from "./routes-currencies.ts";
import { locationRoutes } from "./routes-locations.ts";
import { generalTableRoutes } from "./routes-general-table.ts";
import { aiTaskRoutes } from "./routes-ai-tasks.ts";
import { legalIntakeRoutes } from "./routes-legal-intake.ts";
import { legalCaseRoutes } from "./routes-legal-cases.ts";
import { archiveRoutes } from "./routes-archive.ts";
import { explanationRoutes } from "./routes-explanations.ts";
import { financeRoutes } from "./routes-finance.ts";
import { expectedRoutes } from "./routes-expected.ts";
import { financialReportsRoutes } from "./routes-financial-reports.ts";
import { itemRoutes } from "./routes-items.ts";
import { settlementFollowUpRoutes } from "./routes-settlement-follow-up.ts";
import { itemActivityReportRoutes } from "./routes-item-activity-report.ts";
import { itemOptionsListRoutes } from "./routes-item-options-list.ts";
import { itemOrderLevelsRoutes } from "./routes-item-order-levels.ts";
import { stoppedOrderItemsRoutes } from "./routes-stopped-order-items.ts";
import { expiryAlertFollowUpRoutes } from "./routes-expiry-alert-follow-up.ts";
import { orderDraftExportsRoutes } from "./routes-order-draft-exports.ts";
import { publicRequestRoutes } from "./routes-public-requests.ts";
import { itemTemporarySelectionRoutes } from "./routes-item-temporary-selection.ts";
import { itemImportRoutes } from "./routes-item-import.ts";
import { inventoryRoutes } from "./routes-inventory.ts";
import { openingInventoryRoutes } from "./routes-opening-inventory.ts";
import { commerceOptionRoutes } from "./routes-commerce-options.ts";
import { pageRoutes, pageAvailabilityGate } from "./routes-pages.ts";
import { shortcutRoutes } from "./routes-shortcuts.ts";
import { dailyInvoiceLineRoutes } from "./routes-daily-invoice-lines.ts";
import { commerceRoutes } from "./routes-commerce.ts";
import { stagedInvoiceReadRoutes } from "./routes-staged-invoice-read.ts";
import { doctorRoutes } from "./routes-doctors.ts";
import { doctorSalesReportRoutes } from "./routes-doctor-sales-report.ts";
import { salesTimeReportRoutes } from "./routes-sales-time-report.ts";
import { saleCustomerRoutes } from "./routes-sale-customers.ts";
import { configurationRoutes } from "./routes-configuration.ts";
import { controlRoutes } from "./routes-control.ts";
import { centralAccessRoutes } from "./routes-central-access.ts";
import { configurationAdministrationRoutes } from "./routes-configuration-admin.ts";
import { transactionResetRoutes } from "./routes-transaction-reset.ts";
import { transactionImportRoutes } from "./routes-transaction-import.ts";
import { qzipRemainingRoutes } from "./routes-qzip-remaining.ts";
import { legacySales127RepairRoutes } from "./routes-legacy-sales-127-repair.ts";
import { legacyImportRunRoutes } from "./routes-legacy-import-runs.ts";
import { importSourceDateRoutes } from "./routes-import-source-dates.ts";

/** Shared by browser and OAuth MCP: one set of domain policies and transactions. */
export function businessRoutes(pool: Pool, marketGateway?: Router, interestStorage?: InterestStorage): Router {
  const router = Router();
  router.use("/medicine-market", marketMaintenance);
  if (marketGateway) router.use(marketGateway);
  router.use(
    pageRoutes(pool),
    shortcutRoutes(pool),
    transactionResetRoutes(pool),
    transactionImportRoutes(pool),
    qzipRemainingRoutes(pool),
    legacySales127RepairRoutes(pool),
    legacyImportRunRoutes(pool),
    importSourceDateRoutes(pool),
    pageAvailabilityGate(pool),
    publicRoutes(pool),
    interestEventRoutes(pool, interestStorage),
    companyRoutes(pool),
    companyDeviceRoutes(pool),
    attendanceRoutes(pool),
    attendanceApprovalRoutes(pool),
    attendanceAdjustmentRoutes(pool),
    employeeAttendanceRoutes(pool),
    notificationRoutes(pool),
    memoRoutes(pool),
    questionRoutes(pool),
    inquiryRoutes(pool),
    // Keep registered domain routes discoverable by MCP; the gateway handles every market path first.
    medicineMarketRoutes(pool),
    taskRoutes(pool),
    memoFeatureRuleRoutes(pool),
    walletRoutes(pool),
    configurationRoutes(pool),
    controlRoutes(pool),
    centralAccessRoutes(pool),
    configurationAdministrationRoutes(pool),
    accountRoutes(pool),
    accountStatisticsRoutes(pool),
    currencyRoutes(pool),
    locationRoutes(pool),
    generalTableRoutes(pool),
    aiTaskRoutes(pool),
    legalCaseRoutes(pool),
    legalIntakeRoutes(pool),
    archiveRoutes(pool),
    explanationRoutes(pool),
    financeRoutes(pool),
    expectedRoutes(pool),
    slipReceiptRoutes(pool),
    financialReportsRoutes(pool),
    itemRoutes(pool),
    settlementFollowUpRoutes(pool),
    itemActivityReportRoutes(pool),
    itemOptionsListRoutes(pool),
    itemOrderLevelsRoutes(pool),
    stoppedOrderItemsRoutes(pool),
    itemsWithoutPhotosRoutes(pool),
    recentItemPhotosRoutes(pool),
    expiryAlertFollowUpRoutes(pool),
    orderDraftExportsRoutes(pool),
    publicRequestRoutes(pool),
    itemTemporarySelectionRoutes(pool),
    itemImportRoutes(pool),
    inventoryRoutes(pool),
    openingInventoryRoutes(pool),
    commerceOptionRoutes(pool),
    doctorRoutes(pool),
    doctorSalesReportRoutes(pool),
    salesTimeReportRoutes(pool),
    saleCustomerRoutes(pool),
    commerceRoutes(pool),
    dailyInvoiceLineRoutes(pool),
    stagedInvoiceReadRoutes(pool),
  );
  return router;
}
