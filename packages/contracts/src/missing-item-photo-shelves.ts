export const missingItemPhotoCompanyId = 2;
export const missingItemPhotoPage = "company.items-without-photos";
export const missingItemPhotoShelves = {
  first: { label: "الرف من أ إلى ر", letters: "ابتثجحخدذر" },
  middle: { label: "الرف من ز إلى ع", letters: "زسشصضطظع" },
  last: { label: "الرفوف من غ إلى ي + الفارغ", letters: "غفقكلمنهوي" },
} as const;
export type MissingItemPhotoShelf = keyof typeof missingItemPhotoShelves;

export function canUseMissingItemPhotos(companyId:number|null, user:{owner:boolean;suspended:boolean;archived:boolean}, positions:readonly string[]) {
  return companyId===missingItemPhotoCompanyId && !user.suspended && !user.archived &&
    (user.owner || positions.includes("sales"));
}
