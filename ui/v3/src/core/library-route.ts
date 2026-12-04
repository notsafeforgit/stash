import { redirect, type ParsedLocation } from "@tanstack/react-router";
import { Kind, type DocumentNode } from "graphql";
import { getClientIfInitialized } from "./client";
import { createMetadataReviewAPI } from "./native-archive/metadata-review-api";
import { NativeArchiveError } from "./native-archive/client";

const routes = {
  scene: ["/scenes/$sceneId", "sceneId", "Scene"],
  image: ["/images/$imageId", "imageId", "Image"],
  gallery: ["/galleries/$galleryId", "galleryId", "Gallery"],
  performer: ["/performers/$performerId", "performerId", "Performer"],
  studio: ["/studios/$studioId", "studioId", "Studio"],
  tag: ["/tags/$tagId", "tagId", "Tag"],
  group: ["/groups/$groupId", "groupId", "Group"],
} as const;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const idFragments = new Map<string, DocumentNode>();

function getIdFragment(typename: string): DocumentNode {
  let fragment = idFragments.get(typename);
  if (!fragment) {
    fragment = {
      kind: Kind.DOCUMENT,
      definitions: [
        {
          kind: Kind.FRAGMENT_DEFINITION,
          name: { kind: Kind.NAME, value: `${typename}CanonicalIdCheck` },
          typeCondition: {
            kind: Kind.NAMED_TYPE,
            name: { kind: Kind.NAME, value: typename },
          },
          selectionSet: {
            kind: Kind.SELECTION_SET,
            selections: [
              { kind: Kind.FIELD, name: { kind: Kind.NAME, value: "id" } },
            ],
          },
        },
      ],
    };
    idFragments.set(typename, fragment);
  }
  return fragment;
}

function isKnownCanonicalInCache(
  kind: keyof typeof routes,
  id: string,
): boolean {
  if (!UUID_RE.test(id)) return false;
  const client = getClientIfInitialized();
  if (!client) return false;
  const typename = routes[kind][2];
  const cacheId = client.cache.identify({ __typename: typename, id });
  if (!cacheId) return false;
  try {
    const existing = client.cache.readFragment<{ id?: string }>({
      id: cacheId,
      fragment: getIdFragment(typename),
    });
    return existing?.id === id;
  } catch {
    return false;
  }
}

/** Resolve old bookmarks and merged UUIDs without ever returning database keys. */
export async function resolveLibraryRoute(
  kind: keyof typeof routes,
  id: string,
  location: Pick<ParsedLocation, "search" | "hash" | "state">,
  signal?: AbortSignal,
) {
  // Fast path for in-app navigation: entities already present in Apollo's live
  // normalized cache under their canonical UUID don't need a blocking identity
  // REST round-trip before the route loader can start. Deleted/merged entities
  // are evicted from Apollo cache, so bookmarks and stale links still resolve.
  if (isKnownCanonicalInCache(kind, id)) {
    return id;
  }
  let identity: Awaited<
    ReturnType<ReturnType<typeof createMetadataReviewAPI>["identity"]>
  >;
  try {
    identity = await createMetadataReviewAPI().identity(kind, id, signal);
  } catch (error) {
    if (error instanceof NativeArchiveError && error.status === 404)
      return null;
    throw error;
  }
  if (id !== identity.uuid) {
    const options = {
      search: location.search,
      hash: location.hash,
      state: location.state,
      replace: true,
    };
    const uuid = identity.uuid;
    switch (kind) {
      case "scene":
        throw redirect({
          ...options,
          to: "/scenes/$sceneId",
          params: { sceneId: uuid },
        });
      case "image":
        throw redirect({
          ...options,
          to: "/images/$imageId",
          params: { imageId: uuid },
        });
      case "gallery":
        throw redirect({
          ...options,
          to: "/galleries/$galleryId",
          params: { galleryId: uuid },
        });
      case "performer":
        throw redirect({
          ...options,
          to: "/performers/$performerId",
          params: { performerId: uuid },
        });
      case "studio":
        throw redirect({
          ...options,
          to: "/studios/$studioId",
          params: { studioId: uuid },
        });
      case "tag":
        throw redirect({
          ...options,
          to: "/tags/$tagId",
          params: { tagId: uuid },
        });
      case "group":
        throw redirect({
          ...options,
          to: "/groups/$groupId",
          params: { groupId: uuid },
        });
    }
  }
  return identity.uuid;
}
