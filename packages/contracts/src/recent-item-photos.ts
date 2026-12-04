export const recentItemPhotosPage = "company.recent-item-photos";
export const recentItemPhotosCompanyId = 2;
export function canSeeRecentItemPhotos(companyId:number|null,user:{owner:boolean;archived:boolean;suspended:boolean}) {
  return companyId===recentItemPhotosCompanyId && user.owner && !user.archived && !user.suspended;
}
export type RecentItemPhoto = {
  itemId:number;
  name:string;
  englishName:string;
  archived:boolean;
  imageId:string;
  savedAt:string;
  savedBy:string|null;
};
export type RecentItemPhotosPage = { items:RecentItemPhoto[]; page:number; hasMore:boolean };
