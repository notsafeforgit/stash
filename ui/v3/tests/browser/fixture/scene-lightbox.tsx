import { useEffect, useMemo, useState } from "react";
import { MockedProvider } from "@apollo/client/testing/react";
import type { MockedResponse } from "@apollo/client/testing";
import { SceneLightbox, type SceneSlide } from "@/components/lightbox";
import { offlineEntryToSceneData } from "@/components/offline/offline-scene-adapter";
import type { OfflineEntry } from "@/components/offline/offline-db";
import { ConfigurationProvider } from "@/hooks/config";
import { Button } from "@/components/ui/button";
import * as GQL from "@/core/generated-graphql";
import { playerConfiguration } from "./player-configuration";
declare global {
  interface Window {
    lightboxActivity: {
      saves: GQL.SceneSaveActivityMutationVariables[];
      plays: number;
    };
  }
}
window.lightboxActivity = { saves: [], plays: 0 };
const activityMock: MockedResponse<
  GQL.SceneSaveActivityMutation,
  GQL.SceneSaveActivityMutationVariables
> = {
  request: { query: GQL.SceneSaveActivityDocument, variables: () => true },
  maxUsageCount: Infinity,
  delay: 0,
  result: (variables) => {
    window.lightboxActivity.saves.push(variables);
    return { data: { sceneSaveActivity: true } };
  },
};
const playMock: MockedResponse<
  GQL.SceneAddPlayMutation,
  GQL.SceneAddPlayMutationVariables
> = {
  request: { query: GQL.SceneAddPlayDocument, variables: () => true },
  maxUsageCount: Infinity,
  delay: 0,
  result: () => {
    window.lightboxActivity.plays++;
    return {
      data: {
        sceneAddPlay: {
          __typename: "HistoryMutationResult",
          count: 1,
          history: [],
        },
      },
    };
  },
};

const entry: OfflineEntry = {
  scene_id: "1",
  title: "Scene 1",
  studio_name: null,
  studio_id: null,
  performers: [],
  tags: [],
  duration: 12,
  width: 160,
  height: 90,
  date: null,
  paths: { screenshot: null, preview: null, sprite: null, vtt: null },
  format: "h264",
  source_video_codec: "h264",
  source_audio_codec: "aac",
  resolution: "ORIGINAL",
  width_actual: 160,
  height_actual: 90,
  bytes: 100000,
  downloaded_at: 1,
  status: "complete",
  opfs_path: "fixture",
  server_status: "present",
  // Keep the nested marker parent and the top-level scene consistent for
  // Apollo's normalized file cache in resolution-ceiling scenarios.
  ...(new URLSearchParams(location.search).has("large")
    ? { width: 3840, height: 2160, width_actual: 3840, height_actual: 2160 }
    : {}),
};
const url = (path: string) => new URL(path, location.href).href;
// Distinct, decoded posters make the swipe handoff observable without relying
// on video frame timing or downloading external images. Use full-size posters
// so desktop tests also exercise images that reach the slide's padded edges.
const poster = (id: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="${id === "1" ? "#344" : id === "2" ? "#434" : "#443"}"/></svg>`)}`;
const markerEndOffset = new URLSearchParams(location.search).has(
  "late-marker-end",
)
  ? 0.25
  : 0;
// `?no-file=<id>` gives that scene no playable file, as a library scene with
// no media would have. The slide keeps its cover and sits in the lightbox.
const noFileSceneId = new URLSearchParams(location.search).get("no-file");
export const scenes = ["1", "2", "3", "slow"].map(
  (id): GQL.SceneDataFragment => {
    const scene = offlineEntryToSceneData(
      { ...entry, scene_id: id, title: `Scene ${id}` },
      url(`/scene/${id}/stream`),
    );
    return {
      ...scene,
      preview_image: null,
      files:
        id === noFileSceneId
          ? []
          : scene.files.map((file) => ({
              ...file,
              frame_rate: 30,
              video_stream_duration: 12,
              frame_count: 360,
              bit_depth: 8,
              color_range: null,
              color_space: null,
              color_transfer: null,
              color_primaries: null,
            })),
      sceneStreams:
        id === noFileSceneId
          ? []
          : [
              ...(id === "2"
                ? []
                : [
                    {
                      __typename: "SceneStreamEndpoint" as const,
                      url: url(`/scene/${id}/stream`),
                      mime_type: "video/mp4",
                      label: "Direct stream",
                    },
                  ]),
              ...(!new URLSearchParams(location.search).has("direct-only")
                ? [
                    {
                      __typename: "SceneStreamEndpoint" as const,
                      url: url(
                        `/scene/${id}/stream.master.m3u8?resolution=LOW`,
                      ),
                      mime_type: "application/vnd.apple.mpegurl",
                      label: "HLS (240p)",
                    },
                  ]
                : []),
            ],
      scene_markers: [6, 8, 2].map((seconds, index) => ({
        __typename: "SceneMarker",
        preview_image: null,
        id: `marker-${index}`,
        title: `Marker ${index + 1}`,
        seconds,
        end_seconds: (index === 2 ? 10 : seconds + 2) + markerEndOffset,
        scene,
        primary_tag: { __typename: "Tag", id: "tag", name: "Example" },
        tags: [],
        screenshot: "",
        stream: "",
        preview: "",
        created_at: "",
        updated_at: "",
      })),
      captions: [
        {
          __typename: "VideoCaption",
          language_code: "en",
          caption_type: "srt",
        },
      ],
      paths: {
        ...scene.paths,
        screenshot: poster(id),
        caption: url(`/scene/${id}/caption`),
      },
    };
  },
);
const mocks: MockedResponse<GQL.FindSceneQuery>[] = scenes.map((scene) => ({
  request: { query: GQL.FindSceneDocument, variables: { id: scene.id } },
  result: { data: { findScene: scene } },
  delay: scene.id === "slow" ? 1200 : 0,
  maxUsageCount: Number.POSITIVE_INFINITY,
}));
mocks.push({
  request: { query: GQL.FindSceneDocument, variables: { id: "missing" } },
  result: { data: { findScene: null } },
  delay: 0,
  maxUsageCount: Number.POSITIVE_INFINITY,
});

export function SceneLightboxFixture() {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [resolved, setResolved] = useState(false);
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode");
  const preloadPlayer = params.has("preload");
  const [playerPreloaded, setPlayerPreloaded] = useState(false);
  useEffect(() => {
    if (!preloadPlayer) return;
    let active = true;
    // Match src/main.tsx: start deferred preloading after window load so a held
    // lazy chunk cannot keep document.readyState interactive (which blocks
    // document.fonts.ready and Playwright screenshots in WebKit).
    const startPreload = () => {
      void SceneLightbox.preload().then(() => {
        if (active) setPlayerPreloaded(true);
      });
    };
    if (document.readyState === "complete") {
      startPreload();
      return () => {
        active = false;
      };
    }
    window.addEventListener("load", startPreload, { once: true });
    return () => {
      active = false;
      window.removeEventListener("load", startPreload);
    };
  }, [preloadPlayer]);
  const autostart = !params.has("paused");
  const trackActivity = params.has("activity");
  const configuration = useMemo(
    () => ({
      ...playerConfiguration,
      ui: { ...playerConfiguration.ui, trackActivity, minimumPlayPercent: 0 },
      interface: {
        ...playerConfiguration.interface,
        autostartVideo: autostart,
      },
    }),
    [autostart, trackActivity],
  );
  useEffect(() => {
    if (mode !== "pending" || index !== 1) return;
    const timer = setTimeout(() => setResolved(true), 800);
    return () => clearTimeout(timer);
  }, [mode, index]);
  const slides = useMemo<SceneSlide[]>(() => {
    if (mode === "long-marker")
      return [
        {
          type: "scene",
          sceneId: "2",
          marker: {
            id: "marker-2",
            title: "Long marker",
            seconds: 2,
            primaryTag: { id: "tag", name: "Example" },
            tags: [],
          },
        },
      ];
    if (mode === "markers")
      return [6, 8].map((seconds, i) => ({
        type: "scene",
        sceneId: "2",
        marker: {
          id: `marker-${i}`,
          title: `Marker ${i + 1}`,
          seconds,
          primaryTag: { id: "tag", name: "Example" },
          tags: [],
        },
      }));
    const ids =
      mode === "slow"
        ? ["1", "slow", "3", "missing"]
        : mode === "hls"
          ? ["2", "3"]
          : ["1", "2", "3"];
    return ids.map((sceneId, i) => ({
      type: "scene",
      sceneId,
      title: `Scene ${sceneId}`,
      posterSrc: poster(sceneId),
      loading: mode === "pending" && i === 1 && !resolved,
    }));
  }, [mode, resolved]);
  return (
    <MockedProvider mocks={[...mocks, activityMock, playMock]}>
      <ConfigurationProvider configuration={configuration}>
        <Button
          onClick={() => {
            setIndex(0);
            setOpen(true);
          }}
        >
          Open scenes
        </Button>
        <output data-testid="view">{index}</output>
        {preloadPlayer && (
          <output data-testid="player-preloaded">
            {String(playerPreloaded)}
          </output>
        )}
        <SceneLightbox
          open={open}
          onClose={() => setOpen(false)}
          slides={slides}
          index={index}
          onView={setIndex}
          finite={mode === "pending" || mode === "slow"}
        />
      </ConfigurationProvider>
    </MockedProvider>
  );
}
