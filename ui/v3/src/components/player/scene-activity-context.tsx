import { createContext, type ComponentType } from "react";
import type { CreatePlayerResult, VideoPlayerStore } from "@videojs/react";
import type { SceneActivityScope } from "@/core/scene-activity";

export interface SceneActivityEffectsProps {
  Player: CreatePlayerResult<VideoPlayerStore>;
  scope: Extract<SceneActivityScope, { kind: "online-scene" }>;
  duration: number;
  offsetStart: number;
  source: string | undefined;
  suspended: boolean;
  ready: boolean;
}

/** Provided by the online app shell so ScenePlayer (also used by offline.html)
 * never statically pulls Apollo Client or generated GraphQL documents into the
 * offline precache bundle. */
export const SceneActivityEffectsContext =
  createContext<ComponentType<SceneActivityEffectsProps> | null>(null);
