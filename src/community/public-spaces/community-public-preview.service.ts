import { Injectable, NotImplementedException } from '@nestjs/common';
import { JwksVerifierService } from '../../auth/jwks.service';
import { PrismaService } from '../../prisma.service';

/** COMMUNITY-PUBLIC-PREVIEW-BE: tests-first shape; every call answers 501 until the build. */
export const PREVIEW_POSTS = 20;
export const A_MEMBER = 'a member';

export type PublicSpacePost = {
  id: string;
  title: string | null;
  text: string;
  created_at: string;
  pinned: boolean;
  reply_count: number;
  reactions: Record<string, number>;
};

export type PublicSpacePreview = {
  space: { name: string; description: string | null; member_count: number };
  coach: {
    first_name: string;
    business_name: string | null;
    role_line: string | null;
    photo_url: string | null;
    initial: string;
  };
  posts: PublicSpacePost[];
  has_older: boolean;
  viewer: { is_member: boolean; is_coach: boolean; first_name: string } | null;
};

export function withoutMemberNames(text: string, fullNames: readonly string[]): string {
  throw new NotImplementedException({ text, fullNames });
}

@Injectable()
export class CommunityPublicPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwks: JwksVerifierService,
  ) {}

  async find(token: string, authorization?: string): Promise<PublicSpacePreview | null> {
    throw new NotImplementedException({
      token,
      authorization,
      db: !!this.prisma,
      jwks: !!this.jwks,
    });
  }
}
