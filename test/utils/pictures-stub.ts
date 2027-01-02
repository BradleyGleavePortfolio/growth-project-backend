import type { ProfilePictureService } from '../../src/profile-picture/profile-picture.service';

type LinksFor = ProfilePictureService['linksFor'];

/**
 * PROFILE-PICTURE-BE: the one rule of who sees whose picture answers these links (test/rls/profile-picture-rls.spec.ts
 * tests the rule itself). Without this a service built by hand shows no pictures.
 */
export function withPictures<T extends object>(service: T, links: Record<string, string>) {
  const linksFor = jest.fn<ReturnType<LinksFor>, Parameters<LinksFor>>(
    async (_viewer, people) =>
      new Map(people.flatMap((id) => (id && links[id] ? [[id, links[id]] as const] : []))),
  );
  return { service: Object.assign(service, { pictures: { linksFor } }), linksFor };
}
