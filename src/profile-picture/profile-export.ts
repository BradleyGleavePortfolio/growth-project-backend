/**
 * PROFILE-PICTURE-BE: a person's own data export names the picture and the choice beside it, never the storage key. Other
 * reads of a profile leave all three columns out (prisma.service.ts).
 */
export const PROFILE_EXPORT_OMIT = { picture_key: false, picture_in_community: false };

export function exportedProfile<
  T extends { picture_key?: string | null; picture_in_community?: boolean },
>({ picture_key, picture_in_community, ...profile }: T) {
  return {
    ...profile,
    profile_picture: { saved: !!picture_key, show_in_community: picture_in_community ?? false },
  };
}
