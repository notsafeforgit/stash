import { resolveLibraryRoute } from "@/core/library-route";
import { useSourceTracking } from "@/hooks/use-source-tracking";
import { sourceTrackingTabs } from "@/core/source-tracking";
import { NativeMetadataReview } from "@/components/detail/native-metadata-review";
import { NativeSourceReview } from "@/components/detail/native-source-review";
import { EntityActionButton } from "@/components/detail/entity-actions-menu";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createFileRoute,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { useSmartBack } from "src/hooks/use-smart-back";
import { useQuery, useMutation } from "@apollo/client/react";
import { z } from "zod";
import { useIntl } from "react-intl";
import { Spinner } from "src/components/ui/spinner";
import {
  Star,
  Droplets,
  Play,
  CheckCircle2Icon,
  Pencil,
  FileText,
  GalleryHorizontalEnd,
  History,
  Info,
  Layers,
  ListFilter,
  MapPin,
  Link2,
} from "lucide-react";
import { Button } from "src/components/ui/button";
import { cn } from "src/lib/utils";
import * as GQL from "src/core/generated-graphql";
import { objectTitle } from "src/core/files";
import { ScenePlayer } from "src/components/player/scene-player";
import { useConfigurationContext } from "src/hooks/config";
import { useMediaQuery } from "src/utils/screen";
import {
  MediaDetailLayout,
  type DetailTab,
} from "src/components/detail/media-detail-layout";
import {
  SceneDetailsTab,
  SceneFileInfoTab,
  SceneGalleriesTab,
  SceneGroupsTab,
  SceneHistoryTab,
} from "src/components/detail/scene-detail-tabs";
import { SceneMarkersTab } from "src/components/detail/scene-markers-tab";
import type {
  MarkerBoundary,
  MarkerFormBounds,
} from "src/components/detail/marker-edit-form";
import { SceneVideoFilterTab } from "src/components/detail/scene-video-filter";
import { SceneEditForm } from "src/components/detail/scene-edit-form";
import { SceneActionsMenu } from "src/components/detail/scene-actions-menu";
import { DetailEditTransition } from "src/components/detail/detail-edit-transition";
import { DetailEditorLayout } from "@/components/detail/detail-editor-layout";
import { useDocumentTitle } from "src/hooks/title";
import { useLightboxHistory } from "src/components/lightbox/use-lightbox-history";
import { getClient } from "@/core/client";
import {
  detailRouteState,
  SceneRoutePending,
} from "@/components/detail/detail-route-state";
import { QueryError } from "@/components/query-error";

// ── Route search params ────────────────────────────────────────────────────────

const searchSchema = z.object({
  /** Start at this timestamp in seconds */
  t: z.number().optional(),
  /** Auto-play on load */
  autoplay: z.boolean().optional(),
  /** Active tab */
  tab: z.string().optional(),
});

// ── Scene toolbar ──────────────────────────────────────────────────────────────

type SceneData = NonNullable<GQL.FindSceneQuery["findScene"]>;

interface SceneToolbarProps {
  scene: SceneData;
  onEdit: () => void;
  onAddO: () => void;
  onAddPlay: () => void;
  onToggleOrganized: () => void;
  getPlayerPosition?: () => number | undefined;
  onDeleted?: () => void;
}

function SceneToolbar({
  scene,
  onEdit,
  onAddO,
  onAddPlay,
  onToggleOrganized,
  getPlayerPosition,
  onDeleted,
}: SceneToolbarProps) {
  const intl = useIntl();

  return (
    <div className="flex flex-wrap items-center gap-2 lg:gap-3 py-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {scene.rating100 != null && (
          <span
            className="inline-flex items-center bg-transparent border border-border rounded-md text-muted-foreground text-[0.8125rem] gap-1 px-2 py-1"
            title={intl.formatMessage({
              id: "rating",
              defaultMessage: "Rating",
            })}
          >
            <Star size={14} />
            {scene.rating100}
          </span>
        )}
        {scene.play_count != null && (
          <Button
            variant="outline"
            className="h-auto bg-transparent px-2 py-1 text-[0.8125rem] gap-1 text-muted-foreground hover:text-foreground"
            onClick={onAddPlay}
            title={intl.formatMessage({
              id: "play_count",
              defaultMessage: "Add play",
            })}
          >
            <Play size={14} />
            {scene.play_count}
          </Button>
        )}
        {scene.o_counter != null && (
          <Button
            variant="outline"
            className="h-auto bg-transparent px-2 py-1 text-[0.8125rem] gap-1 text-muted-foreground hover:text-foreground"
            onClick={onAddO}
            title={intl.formatMessage({
              id: "o_counter",
              defaultMessage: "Add O",
            })}
          >
            <Droplets size={14} />
            {scene.o_counter}
          </Button>
        )}
      </div>

      <Button
        variant="outline"
        size="sm"
        onClick={onToggleOrganized}
        className={cn(
          scene.organized &&
            "text-green-600 border-green-500/60 hover:text-green-500",
        )}
        title={intl.formatMessage({
          id: "organized",
          defaultMessage: "Organized",
        })}
      >
        <CheckCircle2Icon
          size={13}
          className={scene.organized ? "fill-green-600/20" : ""}
        />
        <span>
          {intl.formatMessage({ id: "organized", defaultMessage: "Organized" })}
        </span>
      </Button>

      <EntityActionButton
        icon={Pencil}
        label={intl.formatMessage({ id: "actions.edit" })}
        className="lg:hidden"
        onClick={onEdit}
      />
      <div className="w-full lg:ml-auto lg:w-auto">
        <SceneActionsMenu
          scene={scene}
          getPlayerPosition={getPlayerPosition}
          onDeleted={onDeleted}
        />
      </div>
    </div>
  );
}

// ── Scene detail page ─────────────────────────────────────────────────────────

function SceneDetailPage() {
  const sourceTracking = useSourceTracking();
  const { sceneId } = Route.useParams();
  const { t, autoplay, tab } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const router = useRouter();
  const goBack = useSmartBack("/scenes");
  const intl = useIntl();
  const [viewerOpen, setViewerOpen] = useState(false);
  const viewerButtonRef = useRef<HTMLButtonElement>(null);
  const closeViewer = useCallback(() => setViewerOpen(false), []);
  const { close: requestCloseViewer } = useLightboxHistory(
    viewerOpen,
    closeViewer,
  );
  const toggleViewer = useCallback(() => {
    if (viewerOpen) requestCloseViewer();
    else setViewerOpen(true);
  }, [requestCloseViewer, viewerOpen]);

  useEffect(() => {
    if (!viewerOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.fullscreenElement) return;
      const active = document.activeElement as HTMLElement | null;
      if (
        active?.closest(
          '[role="menu"], [role="alertdialog"], [role="listbox"], [role="combobox"]',
        )
      ) {
        return;
      }
      e.preventDefault();
      requestCloseViewer();
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [requestCloseViewer, viewerOpen]);

  const setTimestampRef = useRef<((t: number) => void) | null>(null);
  const sendSetTimestamp = useCallback((setter: (t: number) => void) => {
    setTimestampRef.current = setter;
  }, []);

  const getCurrentTimeRef = useRef<(() => number | undefined) | null>(null);
  const sendGetCurrentTime = useCallback((getter: () => number | undefined) => {
    getCurrentTimeRef.current = getter;
  }, []);
  const getPlayerPosition = useCallback(
    () => getCurrentTimeRef.current?.(),
    [],
  );

  // ── Marker editor coordination ──
  // The marker edit sheet (rendered inside `SceneMarkersTab`) emits its
  // current `start` / `end` form values up here on every change; we feed
  // them straight back into `<ScenePlayer clipBoundsEdit>` so the
  // position-slider's draggable handles always sit at the in-flight
  // values. Conversely, the form registers a writer in `boundSetterRef`
  // — when the user drags a slider handle, the player's onChange routes
  // through `handleClipBoundDrag`, which calls back into the form.
  // Bounds are reset to `null` on the form's unmount (sheet close), at
  // which point the player drops the handles.
  const [editBounds, setEditBounds] = useState<MarkerFormBounds | null>(null);
  const boundSetterRef = useRef<
    ((boundary: MarkerBoundary, time: number) => void) | null
  >(null);
  const registerBoundSetter = useCallback(
    (setter: (boundary: MarkerBoundary, time: number) => void) => {
      boundSetterRef.current = setter;
    },
    [],
  );
  const handleBoundsChange = useCallback((bounds: MarkerFormBounds) => {
    // Both null = sheet closed. Drop the player's handles.
    if (bounds.start == null && bounds.end == null) {
      setEditBounds(null);
    } else {
      setEditBounds(bounds);
    }
  }, []);
  const handleClipBoundDrag = useCallback(
    (next: { start?: number | null; end?: number | null }) => {
      if (next.start != null) boundSetterRef.current?.("start", next.start);
      if (next.end != null) boundSetterRef.current?.("end", next.end);
    },
    [],
  );

  // Inline pinch-zoom remains desktop-only so the mobile detail scroller owns
  // every gesture. Opening the focus viewer promotes this same player to the
  // viewport and enables zoom there, where page scrolling is deliberately
  // frozen. `lg:` is Tailwind's 1024px layout breakpoint.
  const isDesktop = useMediaQuery("(min-width: 1024px)");

  const { configuration } = useConfigurationContext();
  const autostartEnabled = configuration.interface.autostartVideo ?? true;

  const { data, previousData, loading, error, refetch } = useQuery(
    GQL.FindSceneDocument,
    {
      variables: { id: sceneId },
      fetchPolicy: "cache-first",
    },
  );

  const [addO] = useMutation(GQL.SceneAddODocument, {
    variables: { id: sceneId },
    // Optimistic update for o_counter
    update(cache, { data: result }) {
      if (!result?.sceneAddO) return;
      cache.modify({
        id: cache.identify({ __typename: "Scene", id: sceneId }),
        fields: {
          o_counter: () => result.sceneAddO.count,
          o_history: () => result.sceneAddO.history,
        },
      });
    },
  });

  const [addPlay] = useMutation(GQL.SceneAddPlayDocument, {
    variables: { id: sceneId },
    update(cache, { data: result }) {
      if (!result?.sceneAddPlay) return;
      cache.modify({
        id: cache.identify({ __typename: "Scene", id: sceneId }),
        fields: {
          play_count: () => result.sceneAddPlay.count,
          play_history: () => result.sceneAddPlay.history,
        },
      });
    },
  });

  const [updateScene] = useMutation(GQL.SceneUpdateDocument);
  function handleToggleOrganized() {
    if (!scene) return;
    updateScene({
      variables: { input: { id: sceneId, organized: !scene.organized } },
      optimisticResponse: {
        sceneUpdate: { ...scene, organized: !scene.organized },
      },
    });
  }

  function handleSeek(seconds: number) {
    setTimestampRef.current?.(seconds);
  }

  const activeTab = tab ?? "details";
  function setActiveTab(id: string) {
    navigate({
      search: (prev) => ({ ...prev, tab: id }),
      state: router.state.location.state,
      replace: true,
    });
  }

  // The Details tab houses an inline transition between the read-only
  // details view and the edit form. Replaces the previous "Edit" tab —
  // an Edit button at the top of the details panel toggles into edit
  // mode, the form's header has a Back button to toggle out. Reset to
  // false whenever the user navigates to a different tab so re-opening
  // Details lands on the read-only view.
  const [editingDetails, setEditingDetails] = useState(false);
  React.useEffect(() => {
    if (activeTab !== "details") setEditingDetails(false);
  }, [activeTab]);

  // A failed background refresh must not dispose a playing scene. Never carry
  // another scene's data across navigation, or mask an explicit not-found result.
  const scene =
    data !== undefined
      ? data.findScene
      : previousData?.findScene?.id === sceneId
        ? previousData.findScene
        : undefined;
  useDocumentTitle(scene ? objectTitle(scene) || undefined : undefined);

  const activityScope = useMemo(
    () => ({ kind: "online-scene" as const, sceneId, visitKey: sceneId }),
    [sceneId],
  );

  if (loading && !scene) {
    return (
      <div className="flex items-center justify-center h-48 text-muted-foreground">
        <Spinner className="size-10" />
      </div>
    );
  }

  if (!scene) {
    return (
      <div className="p-4 text-destructive">
        {error?.message ??
          intl.formatMessage({
            id: "scene_not_found",
            defaultMessage: "Scene not found",
          })}
      </div>
    );
  }

  const tabs: DetailTab[] = [
    {
      id: "details",
      icon: Info,
      label: intl.formatMessage({ id: "details", defaultMessage: "Details" }),
      shortcut: "a",
      content: (
        <DetailEditTransition
          editing={editingDetails}
          detail={
            <div className="flex flex-col gap-3">
              <div className="hidden lg:flex justify-end">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setEditingDetails(true)}
                >
                  <Pencil size={13} />
                  {intl.formatMessage({
                    id: "actions.edit",
                    defaultMessage: "Edit",
                  })}
                </Button>
              </div>
              <SceneDetailsTab scene={scene} />
            </div>
          }
          editForm={
            <DetailEditorLayout
              onClose={() => setEditingDetails(false)}
              title={intl.formatMessage(
                {
                  id: "actions.edit_entity",
                  defaultMessage: "Edit {entityType}",
                },
                {
                  entityType: intl
                    .formatMessage({
                      id: "scene",
                      defaultMessage: "Scene",
                    })
                    .toLocaleLowerCase(),
                },
              )}
            >
              <SceneEditForm
                scene={scene}
                onSaved={() => setEditingDetails(false)}
              />
            </DetailEditorLayout>
          }
        />
      ),
    },
    {
      id: "source-review",
      icon: Link2,
      label: intl.formatMessage({
        id: "source_review.title",
        defaultMessage: "Sources",
      }),
      content: (
        <NativeSourceReview
          key={`scene:${scene.id}`}
          kind="scene"
          libraryId={scene.id}
        />
      ),
    },
    {
      id: "metadata-review",
      icon: History,
      label: intl.formatMessage({
        id: "archive_review.title",
        defaultMessage: "Metadata review",
      }),
      content: (
        <NativeMetadataReview
          key={`scene:${scene.id}`}
          kind="scene"
          entity={scene}
        />
      ),
    },
    {
      id: "markers",
      icon: MapPin,
      label: intl.formatMessage({ id: "markers", defaultMessage: "Markers" }),
      shortcut: "k",
      content: (
        <SceneMarkersTab
          scene={scene}
          onSeek={handleSeek}
          getCurrentTime={getPlayerPosition}
          onBoundsChange={handleBoundsChange}
          registerBoundSetter={registerBoundSetter}
        />
      ),
    },
    ...(scene.groups.length > 0
      ? [
          {
            id: "groups",
            icon: Layers,
            label: intl.formatMessage({
              id: "groups",
              defaultMessage: "Groups",
            }),
            content: <SceneGroupsTab scene={scene} />,
          },
        ]
      : []),
    ...(scene.galleries.length > 0
      ? [
          {
            id: "galleries",
            icon: GalleryHorizontalEnd,
            label: intl.formatMessage({
              id: "galleries",
              defaultMessage: "Galleries",
            }),
            content: <SceneGalleriesTab scene={scene} />,
          },
        ]
      : []),
    {
      id: "fileinfo",
      icon: FileText,
      label: intl.formatMessage({
        id: "file_info",
        defaultMessage: "File info",
      }),
      shortcut: "i",
      content: <SceneFileInfoTab scene={scene} />,
    },
    {
      id: "history",
      icon: History,
      label: intl.formatMessage({ id: "history", defaultMessage: "History" }),
      shortcut: "h",
      content: <SceneHistoryTab scene={scene} />,
    },
    {
      id: "filters",
      icon: ListFilter,
      label: intl.formatMessage({ id: "filters", defaultMessage: "Filters" }),
      content: <SceneVideoFilterTab sceneFile={scene.files[0]} />,
    },
  ];

  const player = (
    <ScenePlayer
      scene={scene}
      initialTimestamp={t}
      autoplay={autoplay}
      autostartEnabled={autostartEnabled}
      activityScope={activityScope}
      sendSetTimestamp={sendSetTimestamp}
      sendGetCurrentTime={sendGetCurrentTime}
      fill={viewerOpen}
      enablePinchZoom={isDesktop || viewerOpen}
      viewerOpen={viewerOpen}
      onToggleViewer={toggleViewer}
      viewerButtonRef={viewerButtonRef}
      clipBoundsEdit={
        // Handles only render on desktop. On mobile / tablet portrait the
        // seek bar is narrow enough that drag handles are fiddly to grab,
        // and the editor's typed `mm:ss.fff` input + "use current time"
        // clock button cover the same ground without the precision
        // problem. Reuses the same breakpoint that drives the player /
        // tabs side-by-side layout.
        isDesktop && editBounds
          ? {
              start: editBounds.start,
              end: editBounds.end,
              onChange: handleClipBoundDrag,
            }
          : undefined
      }
    />
  );

  const toolbar = (
    <SceneToolbar
      scene={scene}
      onEdit={() => {
        setActiveTab("details");
        setEditingDetails(true);
      }}
      onAddO={() => addO()}
      onAddPlay={() => addPlay()}
      onToggleOrganized={handleToggleOrganized}
      getPlayerPosition={getPlayerPosition}
      onDeleted={goBack}
    />
  );

  return (
    <MediaDetailLayout
      title={objectTitle(scene) || undefined}
      primaryContent={player}
      headerContent={
        <>
          {error && (
            <QueryError
              error={error}
              retry={refetch}
              retrying={loading}
              stale
            />
          )}
          {toolbar}
        </>
      }
      tabs={sourceTrackingTabs(tabs, sourceTracking)}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      onBack={goBack}
      mobilePageScroll
      primaryFocusMode={viewerOpen}
      onClosePrimaryFocus={requestCloseViewer}
      primaryFocusReturnRef={viewerButtonRef}
    />
  );
}

// ── Route ─────────────────────────────────────────────────────────────────────

export const Route = createFileRoute("/scenes/$sceneId")({
  beforeLoad: async ({ params, location, abortController }) => {
    await resolveLibraryRoute(
      "scene",
      params.sceneId,
      location,
      abortController.signal,
    );
  },
  validateSearch: searchSchema,
  ...detailRouteState,
  pendingComponent: SceneRoutePending,
  loader: ({ params }) =>
    getClient()
      .query({
        query: GQL.FindSceneDocument,
        variables: { id: params.sceneId },
        fetchPolicy: "cache-first",
      })
      .then(() => undefined),
  component: SceneDetailPage,
});
