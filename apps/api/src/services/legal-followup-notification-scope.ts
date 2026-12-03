export const legalFollowupNotificationCode="LEGAL_TASK_FOLLOWUP";
export const legalFollowupTrait="legalCasesFollowup";
export const legalFollowupRecipient=(u:"u"|"legal_recipient")=>`NOT ${u}.archived AND NOT ${u}.suspended
 AND (${u}.owner OR EXISTS(SELECT 1 FROM user_site_traits traits
  WHERE traits.user_id=${u}.id AND '${legalFollowupTrait}'=ANY(traits.traits)))`;
