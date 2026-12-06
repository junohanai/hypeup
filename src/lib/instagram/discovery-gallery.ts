import type { DiscoveryResponse } from "./discovery";

export type DiscoveryRecentCreator = {
  username: string;
  name: string | null;
  avatarUrl: string | null;
  coverUrl: string | null;
  followers: number | null;
};

export type DiscoveryGallery = {
  recent: DiscoveryRecentCreator[];
  nextCursor: string | null;
  analysis: Extract<DiscoveryResponse, { ok: true }> | null;
};
