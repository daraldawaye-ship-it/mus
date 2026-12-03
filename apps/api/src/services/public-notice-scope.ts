// Only these deliberately public notice types may travel through a market-only session.
export const publicNoticeCodes=["PUBLIC_APP_OFFER","PUBLIC_APP_VISIT_REMINDER"] as const;
export const isPublicNoticeCode=(code:string):boolean=>
  publicNoticeCodes.some(allowed=>allowed===code);
export const publicNoticeCondition=(alias:"n")=>
  `(${alias}.company_id IS NULL AND ${alias}.code IN (${publicNoticeCodes.map(code=>"'"+code+"'").join(",")}))`;
export function marketNoticeRequest(method:string,path:string) {
  if(method==="GET")return ["/notifications","/push/config","/push/status"].includes(path);
  if(method==="POST")return ["/push/subscribe","/push/unsubscribe"].includes(path)||
    /^\/notifications\/[1-9]\d*\/action$/.test(path);
  return false;
}
