import {publishPublicNoticeSchema} from "../routes-notifications.ts";
import {legalNoticeDigestSchema,legalOwnerTestSchema} from "../routes-ai-tasks.ts";
import { legalFollowupStatementSchema } from "../routes-legal-cases.ts";
import { legalIntakeFinishSchema } from "../routes-legal-intake.ts";
import { agentCatalogPath, agentCatalogUploadSchema } from "../market/agent-catalog-images.ts";
import { ownerMarketCardNotesPath, ownerMarketCardNotesSchema } from "../market/owner-card-notes.ts";
import { pharmacyItemImagesPath, pharmacyItemImagesSchema } from "../routes-pharmacy-item-images.ts";
import { pharmacyMarketLinkPath, pharmacyMarketLinkSchema, pharmacyGenericLinkPath, pharmacyGenericLinkSchema } from "../routes-pharmacy-market-link.ts";
import { administrativeNotesSchema, itemAdministrativeNotesPath } from "../routes-owner-administrative-notes.ts";
import { ownerPharmacyBatchSchema, mcpBodySchemas as marketSchemas } from "../routes-medicine-market.ts";
import { stagingImageAssetsOperation, stagingImageAssetsSchema } from "../market-staging-image-assets.ts";
import { marketImageLabelBatchSchema } from "../market-image-labels.ts";
import { imageNameMatchOperation, imageNameMatchSchema } from "../market-image-name-match.ts";
import type { Request, Response, NextFunction, Router } from "express";
import { z } from "zod";
import { medaweeItemBatchSchema, medaweeItemReviewBatchSchema } from "../market-medawee-items.ts";
import { medaweeAgentBatchSchema, medaweeManufacturerVerificationSchema } from "../routes-market-staging.ts";
import { stagingPricesSchema, stagingPricesOperation } from "../market-staging-prices.ts";
import { mcpBodySchemas as legalSchemas, legalDocumentWorkStatusSchema, legalAutomationWorkBulkSchema, legalDocumentImageTransferSchema } from "../routes-legal-cases.ts";
import { supplyPieceContracts } from "../supply-piece-forms.ts";
import contracts from "../mcp-contracts.json" with { type: "json" };
import { administrativeCustodyTransferSchema } from "../../../../packages/contracts/src/administrative-custody.ts";
import { permissionRequest } from "./permission-rules.ts";
import { centralPermissionAssignmentSchema } from "../routes-central-access.ts";
import { itemImageCompressPath, itemImageCompressSchema, itemPhotoCropPath, itemPhotoCropSchema } from "../routes-item-image-compress.ts";
import type { User } from "../../../../packages/contracts/src/index.ts";
import {ownerSqlMcpPreviewSchema,ownerSqlMcpExecuteSchema} from "./owner-sql-mcp.ts";
import {productLinkBatchSchema} from "../market/product-market-link.ts";
import {interestMigrationSchema,interestDailyBackfillSchema} from "../routes-interest-storage.ts";

import { aiTaskInput, aiTaskArchiveInput, aiTaskCompanyScheduleInput, aiTaskCadenceInput } from "../routes-ai-tasks.ts";

import { inquiryTaskNameSchema, shortenCashboxQuestionSchema, inquiryCreateSchema, hiddenInquiryReleaseSchema } from "../routes-inquiries.ts";
import {
  expectedCardCreateSchema, expectedCardLifecycleSchema, expectedMovementPatchSchema, expectedMovementCompleteSchema,
} from "../../../../packages/contracts/src/expected.ts";

// Both audit routes delegate to auditPage and use inclusive Asia/Aden dates.
const auditQueryFields = ["page", "pageSize", "q", "sort", "action", "dateFrom", "dateTo"];
const operationContracts: Record<string, unknown> = { ...contracts, ...supplyPieceContracts,
  ["GET "+itemPhotoCropPath]: {
    source:"routes-item-image-compress.ts",pathParams:["companyId","itemId"],queryFields:[],
    description:"معاينة صورة صنف دار الدواء الخاص غير الموسوم للقص، مع أبعاد الأصل وهوية الصورة. للمالك فقط.",
  },
  ["POST "+itemPhotoCropPath]: {
    source:"routes-item-image-compress.ts",pathParams:["companyId","itemId"],queryFields:[],
    description:"قص مستطيل من الأصل بالإحداثيات بالبكسل ثم التدوير مع عقارب الساعة. يحفظ نسخة خاصة جديدة على الصنف بعد التحقق من الأصل والوسم. لا يمنح نقاطًا.",
    bodyContract:"itemPhotoCropSchema",bodySchema:z.toJSONSchema(itemPhotoCropSchema,{io:"input"}),
  },
  ["POST "+itemImageCompressPath]: {
    source:"routes-item-image-compress.ts",pathParams:["companyId","itemId"],queryFields:[],
    description:"لمالك صيدلية دار الدواء. اضغط صورة الصنف الخاصة من أصلها الحالي بتمرير expectedImageId. يعيد أحجام النسختين قبل الضغط وبعده.",
    bodyContract:"itemImageCompressSchema",bodySchema:z.toJSONSchema(itemImageCompressSchema,{io:"input"}),
  },
  ["GET "+ownerMarketCardNotesPath]: {source:"market/owner-card-notes.ts",pathParams:["cardId"],queryFields:[],
    description:"قراءة ملاحظات كرت السوق الخاصة بالمالك المتصل؛ لا تُضمّن في بيانات الكرت العامة."},
  ["PATCH "+ownerMarketCardNotesPath]: {source:"market/owner-card-notes.ts",pathParams:["cardId"],queryFields:[],
    description:"اقرأ الملاحظة أولًا ومرّر revision في expectedRevision. عند طلب الإضافة احفظ النص السابق وألحق الجديد فقط دون تكرار؛ لا تستبدله إلا بتوجيه صريح.",
    bodyContract:"ownerMarketCardNotesSchema",bodySchema:z.toJSONSchema(ownerMarketCardNotesSchema,{io:"input"})},

  ["GET "+agentCatalogPath]: {source:"market/agent-catalog-images.ts",pathParams:["cardId"],queryFields:[],
    description:"قائمة صور صفحات كرت الوكيل وحالة ترتيبها."},
  ["POST "+agentCatalogPath]: {source:"market/agent-catalog-images.ts",pathParams:["cardId"],queryFields:[],
    description:"للمالك فقط. يضيف صفحة واحدة بصيغة WebP حتى 450 KiB من مصدر مصرح للنشر إلى كرت الوكيل المحدد. يعيد نفس المرجع عند تكرار البايتات.",
    bodyContract:"agentCatalogUploadSchema",bodySchema:z.toJSONSchema(agentCatalogUploadSchema,{io:"input"})},
  "GET /medicine-market/cards/:cardId/questions": {source:"routes-medicine-market.ts",queryFields:["limit","cursor"],pathParams:["cardId"]},
  "POST /medicine-market/owner/scientific-names-batch": {
    source: "routes-medicine-market.ts", queryFields: [], pathParams: [],
    description: "استيراد أسماء علمية للمالك فقط. dryRun افتراضيًا للمعاينة. السقف 400 اسم و128 كيلوبايت للطلب. source على مستوى الاسم يتجاوز مصدر الدفعة. تُضاف الأسماء الناقصة فقط، وتُعاد حالات المطابقة والمراجعة مع معرفات الكروت.",
    bodyContract: "scientificNamesBatchSchema",
    bodySchema: z.toJSONSchema(marketSchemas.scientificNamesBatchSchema, { io: "input" }),
  },
  "POST /medicine-market/owner/questions-batch": {source:"routes-medicine-market.ts",queryFields:[],pathParams:[],bodyContract:"questionBatchSchema",bodySchema:z.toJSONSchema(marketSchemas.questionBatchSchema,{io:"input"})},
  "POST /medicine-market/questions": {source:"routes-medicine-market.ts",queryFields:[],pathParams:[],bodyContract:"questionCreateSchema",bodySchema:z.toJSONSchema(marketSchemas.questionCreateSchema,{io:"input"})},
  "POST /medicine-market/owner/question-links-batch": {source:"routes-medicine-market.ts",queryFields:[],pathParams:[],bodyContract:"questionLinkBatchSchema",bodySchema:z.toJSONSchema(marketSchemas.questionLinkBatchSchema,{io:"input"})},
  "PUT /medicine-market/cards/:cardId/questions": {source:"routes-medicine-market.ts",queryFields:[],pathParams:["cardId"],bodyContract:"questionLinkSchema",bodySchema:z.toJSONSchema(marketSchemas.questionLinkSchema,{io:"input"})},
  "PATCH /medicine-market/cards/:cardId/question": {source:"routes-medicine-market.ts",queryFields:[],pathParams:["cardId"],bodyContract:"questionEditSchema",bodySchema:z.toJSONSchema(marketSchemas.questionEditSchema,{io:"input"})},
  "POST /medicine-market/cards/:cardId/answer": {source:"routes-medicine-market.ts",queryFields:[],pathParams:["cardId"],bodyContract:"questionAnswerSchema",bodySchema:z.toJSONSchema(marketSchemas.questionAnswerSchema,{io:"input"})},
  ["GET " + itemAdministrativeNotesPath]: {
    source: "routes-owner-administrative-notes.ts", pathParams: ["companyId", "id"], queryFields: [],
    description: "قراءة الملاحظات الإدارية لكرت صنف حسب صلاحية العرض في مركز الصلاحيات.",
  },
  ["PATCH " + itemAdministrativeNotesPath]: {
    source: "routes-owner-administrative-notes.ts", pathParams: ["companyId", "id"], queryFields: [],
    description: "حفظ الملاحظات الإدارية لكرت صنف حسب صلاحية التعديل وبعد مقارنة النص السابق.",
    bodyContract: "administrativeNotesSchema",
    bodySchema: z.toJSONSchema(administrativeNotesSchema, { io: "input" }),
  },
  "GET /audit": {
    source:"routes-public.ts", queryFields:auditQueryFields, pathParams:[],
  },
  "GET /companies/:companyId/audit": {
    source:"routes-companies.ts", queryFields:auditQueryFields, pathParams:["companyId"],
  },
  "GET /interest-events/storage/status": {
    source:"routes-interest-storage.ts",queryFields:[],pathParams:[],
  },
  "POST /interest-events/storage/migrate": {
    source:"routes-interest-storage.ts",queryFields:[],pathParams:[],
    bodyContract:"interestMigrationSchema",bodySchema:z.toJSONSchema(interestMigrationSchema,{io:"input"}),
  },
  "GET /interest-events/storage/daily-status": {
    source:"routes-interest-storage.ts",queryFields:[],pathParams:[],
  },
  "POST /interest-events/storage/daily-backfill": {
    source:"routes-interest-storage.ts",queryFields:[],pathParams:[],
    bodyContract:"interestDailyBackfillSchema",bodySchema:z.toJSONSchema(interestDailyBackfillSchema,{io:"input"}),
  },
  "GET /interest-events/history": {
    source:"routes-interest-events.ts",queryFields:["from","to","groupBy","user"],pathParams:[],
  },
  "GET /interest-events/report": {
    source:"routes-interest-events.ts",queryFields:["days"],pathParams:[],
  },
  "GET /interest-events/activity": {
    source:"routes-interest-events.ts",queryFields:["employee","user","event","from","to","cursorAt","cursorId"],pathParams:[],
  },
  ["POST "+pharmacyItemImagesPath]: {
    source:"routes-pharmacy-item-images.ts",queryFields:[],pathParams:["companyId"],
    bodyContract:"pharmacyItemImagesSchema",bodySchema:z.toJSONSchema(pharmacyItemImagesSchema,{io:"input"}),
  },
  ["POST "+pharmacyGenericLinkPath]: {
    source:"routes-pharmacy-market-link.ts", queryFields:[], pathParams:["companyId","itemId"],
    bodyContract:"pharmacyGenericLinkSchema",bodySchema:z.toJSONSchema(pharmacyGenericLinkSchema,{io:"input"}),
  },
  ["POST "+pharmacyMarketLinkPath]: {
    source:"routes-pharmacy-market-link.ts", queryFields:[], pathParams:["companyId"],
    bodyContract:"pharmacyMarketLinkSchema", bodySchema:z.toJSONSchema(pharmacyMarketLinkSchema,{io:"input"}),
  },
  "GET /companies/:companyId/expected-cards": {
    source: "routes-expected.ts", pathParams: ["companyId"],
    queryFields: ["page", "pageSize", "q", "sort", "accountId", "section", "visibility"],
  },
  "POST /companies/:companyId/expected-cards": {
    source: "routes-expected.ts", pathParams: ["companyId"], queryFields: [],
    bodyContract: "expectedCardCreateSchema", bodySchema: z.toJSONSchema(expectedCardCreateSchema, { io: "input" }),
  },
  "GET /companies/:companyId/expected-cards/:id": {
    source: "routes-expected.ts", pathParams: ["companyId", "id"], queryFields: [],
  },
  "PATCH /companies/:companyId/expected-cards/:id/lifecycle": {
    source: "routes-expected.ts", pathParams: ["companyId", "id"], queryFields: [],
    bodyContract: "expectedCardLifecycleSchema", bodySchema: z.toJSONSchema(expectedCardLifecycleSchema),
  },
  "GET /companies/:companyId/expected-sections": {
    source: "routes-expected.ts", pathParams: ["companyId"], queryFields: ["q"],
  },
  "GET /companies/:companyId/expected-movements/cashboxes": {
    source: "routes-expected.ts", pathParams: ["companyId"], queryFields: ["page", "pageSize", "q", "sort"],
  },
  "GET /companies/:companyId/expected-movements/sections": {
    source: "routes-expected.ts", pathParams: ["companyId"], queryFields: ["q"],
  },
  "GET /companies/:companyId/expected-accounts": {
    source: "routes-expected.ts", pathParams: ["companyId"], queryFields: ["page", "pageSize", "q", "sort"],
  },
  "GET /companies/:companyId/expected-cashboxes": {
    source: "routes-expected.ts", pathParams: ["companyId"], queryFields: ["page", "pageSize", "q", "sort"],
  },
  "GET /companies/:companyId/expected-movements": {
    source: "routes-expected.ts", pathParams: ["companyId"],
    queryFields: ["page", "pageSize", "q", "sort", "cardId", "accountId", "cashAccountId", "section", "status", "dateFrom", "dateTo"],
  },
  "PATCH /companies/:companyId/expected-movements/:id": {
    source: "routes-expected.ts", pathParams: ["companyId", "id"], queryFields: [],
    bodyContract: "expectedMovementPatchSchema", bodySchema: z.toJSONSchema(expectedMovementPatchSchema, { io: "input" }),
  },
  "POST /companies/:companyId/expected-movements/:id/complete": {
    source: "routes-expected.ts", pathParams: ["companyId", "id"], queryFields: [],
    bodyContract: "expectedMovementCompleteSchema", bodySchema: z.toJSONSchema(expectedMovementCompleteSchema),
  },
  "GET /companies/:companyId/inquiries/hidden": {
    source: "routes-inquiries.ts", queryFields: ["page"], pathParams: ["companyId"],
  },
  "POST /companies/:companyId/inquiries/hidden/release": {
    source: "routes-inquiries.ts", queryFields: [], pathParams: ["companyId"],
    bodyContract: "hiddenInquiryReleaseSchema", bodySchema: z.toJSONSchema(hiddenInquiryReleaseSchema, { io: "input" }),
  },
  "POST /companies/:companyId/inquiries": {
    source: "routes-inquiries.ts", queryFields: [], pathParams: ["companyId"],
    bodyContract: "inquiryCreateSchema", bodySchema: z.toJSONSchema(inquiryCreateSchema, { io: "input" }),
  },
  "PATCH /companies/:companyId/inquiries/:inquiryId/shorten-cashbox-question": {
    source: "routes-inquiries.ts", queryFields: [], pathParams: ["companyId", "inquiryId"],
    bodyContract: "shortenCashboxQuestionSchema", bodySchema: z.toJSONSchema(shortenCashboxQuestionSchema),
  },
  "PATCH /inquiries/:inquiryId/task-name": {
    source: "routes-inquiries.ts", queryFields: [], pathParams: ["inquiryId"],
    bodyContract: "inquiryTaskNameSchema", bodySchema: z.toJSONSchema(inquiryTaskNameSchema),
  },
  "PATCH /companies/:companyId/inquiries/:inquiryId/task-name": {
    source: "routes-inquiries.ts", queryFields: [], pathParams: ["companyId", "inquiryId"],
    bodyContract: "inquiryTaskNameSchema", bodySchema: z.toJSONSchema(inquiryTaskNameSchema),
  },
  "GET /ai-tasks": { source: "routes-ai-tasks.ts", queryFields: [] },
  "GET /legal/followup-report": { source: "routes-legal-cases.ts", queryFields: [] },
  "GET /ai-tasks/legal-followup-report": { source: "routes-ai-tasks.ts", queryFields: [] },
  "GET /ai-tasks/legal-followup-report/:reportId/notice-labels": {source:"routes-ai-tasks.ts",queryFields:[],pathParams:["reportId"]},
  "POST /notifications/public-announcements": {source:"routes-notifications.ts",queryFields:[],bodyContract:"publishPublicNoticeSchema",bodySchema:z.toJSONSchema(publishPublicNoticeSchema,{io:"input"})},
  "POST /ai-tasks/legal-followup-report/:reportId/send-owner-test": {source:"routes-ai-tasks.ts",queryFields:[],pathParams:["reportId"],bodyContract:"legalOwnerTestSchema",bodySchema:z.toJSONSchema(legalOwnerTestSchema,{io:"input"})},
  "PUT /ai-tasks/legal-followup-report/:reportId/notice-labels": {source:"routes-ai-tasks.ts",queryFields:[],pathParams:["reportId"],bodyContract:"legalNoticeDigestSchema",bodySchema:z.toJSONSchema(legalNoticeDigestSchema,{io:"input"})},
  "GET /ai-tasks/:id/history": { source: "routes-ai-tasks.ts", queryFields: ["view","page"], pathParams: ["id"] },
  "POST /ai-tasks": {
    source: "routes-ai-tasks.ts", queryFields: [], bodyContract: "aiTaskInput",
    bodySchema: z.toJSONSchema(aiTaskInput),
  },
  "PATCH /ai-tasks/:id/company-schedule": {
    source: "routes-ai-tasks.ts", queryFields: [], pathParams: ["id"],
    bodyContract: "aiTaskCompanyScheduleInput", bodySchema: z.toJSONSchema(aiTaskCompanyScheduleInput),
  },
  "PATCH /ai-tasks/:id/cadence": {
    source: "routes-ai-tasks.ts", queryFields: [], pathParams: ["id"],
    bodyContract: "aiTaskCadenceInput", bodySchema: z.toJSONSchema(aiTaskCadenceInput),
  },
  "PATCH /ai-tasks/:id/archive": {
    source: "routes-ai-tasks.ts", queryFields: [], pathParams: ["id"], bodyContract: "aiTaskArchiveInput",
    bodySchema: z.toJSONSchema(aiTaskArchiveInput),
  },
  "POST /owner-bulk-sql/preview": {
    source:"app.ts OAuth-dispatched owner SQL",queryFields:[],
    bodyContract:"ownerSqlMcpPreviewSchema",bodySchema:z.toJSONSchema(ownerSqlMcpPreviewSchema),
  },
  "POST /owner-bulk-sql/execute": {
    source:"app.ts OAuth-dispatched owner SQL",queryFields:[],
    bodyContract:"ownerSqlMcpExecuteSchema",bodySchema:z.toJSONSchema(ownerSqlMcpExecuteSchema),
  },
  "POST /companies/:companyId/sales/administrative-custody-transfers": {
    source:"routes-commerce.ts",queryFields:[],pathParams:["companyId"],
    bodyContract:"administrativeCustodyTransferSchema",bodySchema:z.toJSONSchema(administrativeCustodyTransferSchema),
  },
  "GET /system-monitor/main": { source: "routes-system-monitor.ts", queryFields: [] },
  "GET /system-monitor/main/count": { source: "routes-system-monitor.ts", queryFields: ["schema", "table"] },
  "POST /medicine-market/owner/pharmacies-batch": {
    source: "routes-medicine-market.ts", queryFields: [],
    bodyContract: "ownerPharmacyBatchSchema", bodySchema: z.toJSONSchema(ownerPharmacyBatchSchema),
  },
  "GET /medicine-market/admin/monitor": { source: "market/app.ts", queryFields: [] },
  "GET /companies/:companyId/item-history/:itemId/sales-quantity-corrections": {
    source:"routes-commerce.ts",pathParams:["companyId","itemId"],queryFields:["page","pageSize"],
  },
  "GET /companies/:companyId/daily-invoice-line-counts": {
    source:"routes-daily-invoice-lines.ts",pathParams:["companyId"],queryFields:["dateFrom","dateTo","includeRaw"],
  },
  "GET /medicine-market/staging/:sourceId/product-link-status": {
    source:"market/product-market-link.ts",queryFields:[],pathParams:["sourceId"]
  },
  "POST /medicine-market/staging/:sourceId/link-product-ids": {
    source:"market/product-market-link.ts",queryFields:[],pathParams:["sourceId"],
    bodyContract:"productLinkBatchSchema",bodySchema:z.toJSONSchema(productLinkBatchSchema),
  },
  "GET /medicine-market/admin/monitor/count": { source: "market/app.ts", queryFields: ["schema", "table"] },
  "GET /companies/:companyId/doctors": {source:"routes-doctors.ts",queryFields:["q","active","medicalKind","page","pageSize","sort"]},
  "GET /companies/:companyId/central-access":{source:"routes-central-access.ts",queryFields:[],pathParams:["companyId"]},
  "PATCH /companies/:companyId/central-access/:key/employees/:employeeId":{
    source:"routes-central-access.ts",queryFields:[],pathParams:["companyId","key","employeeId"],
    bodyContract:"centralPermissionAssignmentSchema",bodySchema:z.toJSONSchema(centralPermissionAssignmentSchema),
  },
  "GET /legal/intake":{source:"routes-legal-intake.ts",queryFields:["after","pending"]},
  "GET /legal/intake/:uploadId/chunk":{source:"routes-legal-intake.ts",queryFields:["offset"],pathParams:["uploadId"]},
  "POST /legal/intake/:uploadId/finish":{source:"routes-legal-intake.ts",queryFields:[],pathParams:["uploadId"],bodyContract:"legalIntakeFinishSchema",bodySchema:z.toJSONSchema(legalIntakeFinishSchema,{io:"input"})},
  "GET /legal/statements":{source:"routes-legal-cases.ts",queryFields:["access"]},
  "POST /legal/statements":{source:"routes-legal-cases.ts",queryFields:[],bodyContract:"legalFollowupStatementSchema",bodySchema:z.toJSONSchema(legalFollowupStatementSchema,{io:"input"})},
  "GET /legal/followup-inputs":{source:"routes-legal-cases.ts",queryFields:["since","until","page"]},
  "GET /legal/records":{source:"routes-legal-cases.ts",queryFields:["kind","q","page","unlinked","compact","caseId","manual","priority","imageState","transcriptionState","importanceScore","importanceOrder","automationWork","manualWork","imageTransfer"]},
  "PATCH /legal/cases/:id/organization":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id"],bodyContract:"legalCaseOrganizationPatchSchema",bodySchema:z.toJSONSchema(legalSchemas.legalCaseOrganizationPatchSchema,{io:"input"})},
  "GET /legal/cases/:id/relations":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id"]},
  "PUT /legal/cases/:id/relations/:otherId":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id","otherId"],bodyContract:"legalCaseRelationSchema",bodySchema:z.toJSONSchema(legalSchemas.legalCaseRelationSchema,{io:"input"})},
  "POST /legal/document-automation-work/bulk":{source:"routes-legal-cases.ts",queryFields:[],bodyContract:"legalAutomationWorkBulkSchema",bodySchema:z.toJSONSchema(legalAutomationWorkBulkSchema,{io:"input"})},
  "PATCH /legal/records/:id/image-transfer-review":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id"],bodyContract:"legalDocumentImageTransferSchema",bodySchema:z.toJSONSchema(legalDocumentImageTransferSchema,{io:"input"})},
  "PATCH /legal/records/:id/work-status":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id"],bodyContract:"legalDocumentWorkStatusSchema",bodySchema:z.toJSONSchema(legalDocumentWorkStatusSchema,{io:"input"})},
  "GET /legal/transcription-summary":{source:"routes-legal-cases.ts",queryFields:[]},
  "POST /legal/transcription-status":{source:"routes-legal-cases.ts",queryFields:[],bodyContract:"legalTranscriptionBatchSchema",bodySchema:z.toJSONSchema(legalSchemas.legalTranscriptionBatchSchema)},
  "POST /legal/records":{source:"routes-legal-cases.ts",queryFields:[],bodyContract:"recordSchema",bodySchema:z.toJSONSchema(legalSchemas.recordSchema)},
  "PUT /legal/records/:id":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id"],bodyContract:"legalRecordUpdateSchema",bodySchema:z.toJSONSchema(legalSchemas.legalRecordUpdateSchema)},
  "GET /legal/records/:id/images/:imageId/metadata":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id","imageId"]},
  "PUT /legal/records/:id/images/:imageId":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id","imageId"],bodyContract:"legalRecordImageReplaceSchema",bodySchema:z.toJSONSchema(legalSchemas.legalRecordImageReplaceSchema)},
  "DELETE /legal/records/:id/images/:imageId":{source:"routes-legal-cases.ts",queryFields:[],pathParams:["id","imageId"],bodyContract:"legalImageMatchSchema",bodySchema:z.toJSONSchema(legalSchemas.legalImageMatchSchema)},
  "GET /medicine-market/staging/medawee-items": {source:"routes-market-staging.ts",queryFields:["after","pageSize"]},
  "POST /medicine-market/staging/medawee-items": {
    source:"routes-market-staging.ts",queryFields:[],
    bodyContract:"medaweeItemBatchSchema",bodySchema:z.toJSONSchema(medaweeItemBatchSchema),
  },
  "PATCH /medicine-market/staging/medawee-items": {
    source:"routes-market-staging.ts",queryFields:[],
    bodyContract:"medaweeItemReviewBatchSchema",bodySchema:z.toJSONSchema(medaweeItemReviewBatchSchema,{io:"input"}),
  },
  "GET /medicine-market/staging/medawee-agents": {source:"routes-market-staging.ts",queryFields:["page","pageSize"]},
  "POST /medicine-market/staging/medawee-agents": {
    source:"routes-market-staging.ts",queryFields:[],
    bodyContract:"medaweeAgentBatchSchema",bodySchema:z.toJSONSchema(medaweeAgentBatchSchema),
  },
  "PATCH /medicine-market/staging/medawee-agents": {
    source:"routes-market-staging.ts",queryFields:[],
    bodyContract:"medaweeManufacturerVerificationSchema",bodySchema:z.toJSONSchema(medaweeManufacturerVerificationSchema),
  },
  "GET /medicine-market/staging/:sourceId/image-labels": {source:"routes-market-staging.ts",queryFields:[],pathParams:["sourceId"]},
  "PATCH /medicine-market/staging/:sourceId/image-labels": {source:"routes-market-staging.ts",queryFields:[],pathParams:["sourceId"],
    bodyContract:"marketImageLabelBatchSchema",bodySchema:z.toJSONSchema(marketImageLabelBatchSchema,{io:"input"})},
  [stagingImageAssetsOperation]: {source:"routes-market-staging.ts",queryFields:[],pathParams:[],bodyContract:"stagingImageAssetsSchema",bodySchema:z.toJSONSchema(stagingImageAssetsSchema,{io:"input"})},
  [imageNameMatchOperation]: {source:"routes-market-staging.ts",queryFields:[],pathParams:[],
    bodyContract:"imageNameMatchSchema",bodySchema:z.toJSONSchema(imageNameMatchSchema,{io:"input"})},
  [stagingPricesOperation]: {source:"routes-market-staging.ts",queryFields:[],pathParams:["sourceId"],
    bodyContract:"stagingPricesSchema",bodySchema:z.toJSONSchema(stagingPricesSchema)},
};

export const API_READ_SCOPE = "tijara.read";
export const API_WRITE_SCOPE = "tijara.write";
export const SITE_READ_SCOPE = "tijara.read";
export const SITE_WRITE_SCOPE = "tijara.read tijara.write";
export const FULL_READ_SCOPE = "general_table.read tijara.read";
export const FULL_WRITE_SCOPE =
  "general_table.read general_table.write tijara.read tijara.write";
export const oauthScopes = [
  "general_table.read",
  "general_table.read general_table.write",
  SITE_READ_SCOPE,
  SITE_WRITE_SCOPE,
  FULL_READ_SCOPE,
  FULL_WRITE_SCOPE,
];

interface Layer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle?: { stack?: Layer[] };
}
interface Operation {
  method: string;
  path: string;
}
export function apiOperations(router: Router): Operation[] {
  const result: Operation[] = [];
  const visit = (layers: Layer[]) => {
    for (const layer of layers) {
      if (layer.route) {
        const { path: routePath, methods } = layer.route;
        // Express can register public and company aliases on a single route.
        const paths = Array.isArray(routePath) ? routePath : [routePath];
        for (const path of paths) {
          // Credential lifecycle stays in the browser's dedicated authentication flow.
          if (path.includes("password")) continue;
          for (const method of ["get", "post", "put", "patch", "delete"])
            if (methods[method])
              result.push({ method: method.toUpperCase(), path });
        }
      } else if (layer.handle?.stack) visit(layer.handle.stack);
    }
  };
  visit(router.stack as Layer[]);
  return result;
}
const common = {
  operation: {
    type: "string",
    description:
      "القيمة method + space + path من catalog، مثل GET /companies/:companyId/employees",
  },
  pathParams: {
    type: "object",
    additionalProperties: { type: ["string", "integer"] },
  },
  query: {
    type: "object",
    additionalProperties: { type: ["string", "integer", "boolean"] },
  },
};
export const apiTools = [
  {
    name: "tijara_api_catalog",
    description:
      "اكتشف عمليات الرئيسي الحالية وحقول الطلب قبل التنفيذ. يشمل الشركات والمستخدمين والموظفين وحساباتهم وخياراتهم والدوام والمحفظة والمذكرات والإشعارات والحسابات والفواتير والمخزون والإعدادات. أرسل operation للحصول على عقد عملية بعينها، أو filter للبحث في المسارات. لا يمنح وصولًا يتجاوز حساب المستخدم.",
    inputSchema: {
      type: "object",
      properties: { operation: { type: "string" }, filter: { type: "string" } },
      additionalProperties: false,
    },
    securitySchemes: [
      { type: "oauth2", scopes: [API_READ_SCOPE] },
    ],
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "tijara_api_read",
    description:
      "نفّذ عملية GET مسجلة من catalog بنفس صلاحيات الموقع وعزل الشركات. استخدم معرفات مؤكدة وpathParams وquery؛ يدعم البحث والصفحات والفرز. اقرأ catalog أولًا. لا تقبل روابط خارجية أو SQL.",
    inputSchema: {
      type: "object",
      properties: common,
      required: ["operation"],
      additionalProperties: false,
    },
    securitySchemes: [
      { type: "oauth2", scopes: ["general_table.read", API_READ_SCOPE] },
    ],
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "tijara_api_write",
    description:
      "نفّذ عملية POST/PUT/PATCH/DELETE مسجلة من catalog بعد طلب المستخدم. تشمل إنشاء وتعديل الموظفين وإعدادات حضورهم وخياراتهم وحساباتهم وغيرها من عمليات الموقع المنفذة. اقرأ عقد العملية والسجل أولًا؛ احفظ revisions ومفاتيح UUID وأعد استخدامهما عند إعادة المحاولة. العمليات المالية قد ترحّل أو تعكس مستندات. تطبق صلاحيات الموقع والمعاملات والتدقيق؛ لا SQL أو تجاوز للصلاحيات.",
    inputSchema: {
      type: "object",
      properties: {
        ...common,
        body: { type: "object", additionalProperties: true },
      },
      required: ["operation"],
      additionalProperties: false,
    },
    securitySchemes: [
      {
        type: "oauth2",
        scopes: [
          API_READ_SCOPE,
          API_WRITE_SCOPE,
        ],
      },
    ],
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];
const catalogSchema = z
  .object({
    operation: z.string().max(300).optional(),
    filter: z.string().max(120).optional(),
  })
  .strict();
const requestSchema = z
  .object({
    operation: z.string().max(300),
    pathParams: z
      .record(
        z.string(),
        z.union([z.string().max(200), z.number().int().safe()]),
      )
      .default({}),
    query: z
      .record(
        z.string(),
        z.union([z.string().max(4000), z.number().int().safe(), z.boolean()]),
      )
      .default({}),
    body: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export function apiCatalog(router: Router, input: unknown) {
  const { operation, filter } = catalogSchema.parse(input);
  const operations = apiOperations(router).filter(
    (op) =>
      (!operation || op.method + " " + op.path === operation) &&
      (!filter || op.path.toLowerCase().includes(filter.toLowerCase())),
  );
  return {
    operations: operations.map((op) => ({
      operation: op.method + " " + op.path,
      tool: op.method === "GET" ? "tijara_api_read" : "tijara_api_write",
      ...(operation
        ? (operationContracts[
            op.method + " " + op.path
          ] as object)
        : {}),
    })),
    instructions:
      "المسارات نسبية إلى /api. اقرأ العملية المحددة للحصول على bodySchema. القوائم تدعم q/page/pageSize/sort حيث يتاح ذلك. كل المبالغ والكميات الدقيقة نصوص. bodySchema وصف بنيوي؛ تحقق الخادم من العلاقات والصلاحيات والقواعد الإضافية يبقى نهائيًا. لا تفترض حقولًا أو قيم أجور. read ثم تعديل باستخدام أحدث revision أو UUID حيث يطلب العقد. إنشاء الموظف بـ userId موجود؛ createSalesCashbox ينشئ صندوقًا جديدًا، والحافظة والسلفة تُهيآن تلقائيًا. إعداد الدوام وخيارات الموظف عمليتان مستقلتان. لا تنسخ معرف حساب مالي خاص بموظف آخر.",
  };
}

/** Dispatch directly to the SAME domain router, without HTTP, cookies, new sessions,
 * arbitrary paths, or a second implementation of financial/permission logic. */
export function dispatchApi(
  router: Router,
  req: Request,
  res: Response,
  next: NextFunction,
  user: User,
  tool: string,
  input: unknown,
  rpcId: string | number,
) {
  const args = requestSchema.parse(input);
  const operation = apiOperations(router).find(
    (op) => op.method + " " + op.path === args.operation,
  );
  if (
    !operation ||
    (operation.method === "GET") !== (tool === "tijara_api_read")
  )
    throw new Error(
      "Unknown operation or wrong read/write tool; inspect tijara_api_catalog",
    );
  if (tool === "tijara_api_read" && args.body !== undefined)
    throw new Error("Read operations cannot have a body");
  const required = [...operation.path.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)].map(
    (m) => m[1]!,
  );
  if (
    Object.keys(args.pathParams).some((key) => !required.includes(key)) ||
    required.some((key) => args.pathParams[key] === undefined)
  )
    throw new Error("Supply exactly the operation's pathParams");
  const path = operation.path.replace(
    /:([A-Za-z][A-Za-z0-9]*)/g,
    (_, key: string) => {
      const value = String(args.pathParams[key]);
      if (!/^[A-Za-z0-9_.:-]+$/.test(value) || value === "." || value === "..")
        throw new Error("Invalid path parameter");
      return encodeURIComponent(value);
    },
  );
  const query = new URLSearchParams(
    Object.entries(args.query).map(([k, v]) => [k, String(v)]),
  ).toString();
  const url = path + (query ? "?" + query : "");
  const previous = {
    method: req.method,
    url: req.url,
    originalUrl: req.originalUrl,
    baseUrl: req.baseUrl,
    body: req.body,
    auth: req.auth,
  };
  const json = res.json;
  const restore = () => {
    Object.assign(req, previous);
    res.json = json;
  };
  req.method = operation.method;
  req.url = url;
  req.originalUrl = "/api" + url;
  req.baseUrl = "/api";
  req.body = args.body ?? {};
  req.auth = { user, tokenHash: "", csrf: "" };
  res.json = function (data: unknown) {
    const status = res.statusCode;
    restore();
    return json.call(res.status(200), {
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        content: [{ type: "text", text: JSON.stringify({ status, data }) }],
        structuredContent: { status, data },
        ...(status >= 400 ? { isError: true } : {}),
      },
    });
  };
  permissionRequest.run(req, () =>
    router(req, res, (error?: unknown) => {
      if (error)
        next(error); // Existing API error handler is also wrapped as an MCP result.
      else
        res
          .status(404)
          .json({ error: { code: "not_found", message: "المسار غير موجود" } });
    }),
  );
}
