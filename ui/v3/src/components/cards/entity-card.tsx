import {
  PreviewImage,
  type PreviewImageData,
  type PreviewImageProps,
} from "@/components/shared/preview-image";
import type { EntityDestination } from "@/core/navigation";
import { Button } from "@/components/ui/button";
import { useIntl } from "react-intl";
import { applicationPath } from "@/core/platform-url";
import type React from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "src/lib/utils";
import { Check, Droplets } from "lucide-react";
import { HoverScrubber } from "./hover-scrubber";
import { CardMediaContext } from "./card-media-context";
import { useCardPress } from "./use-card-press";
import { useSpriteInfo } from "src/hooks/use-sprite-info";
import { useCardAspect } from "src/components/list/card-aspect-context";
import { useCardLayout } from "src/components/list/card-layout-context";
import { useMobileGridCols } from "src/components/list/mobile-grid-context";
import { useIsTouch } from "src/utils/screen";
import { useConfigurationContextOptional } from "src/hooks/config";
import { PreviewDefaultType } from "src/core/generated-schema";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "src/components/ui/tooltip";
import {
  ContextMenu,
  ContextMenuTrigger,
} from "src/components/ui/context-menu";

// ── Context ───────────────────────────────────────────────────────────────────

interface EntityCardCtx {
  id: string;
  label: string;
  /**
   * Viewport-width-based "narrow screen" flag. Use for layout/density
   * decisions (whether to show studio logo, rating ribbon, single-column
   * mode, etc.). Do NOT use for hover-gated UI — see `isTouch`.
   */
  isMobile: boolean;
  /**
   * Primary-pointer-is-coarse flag (`(pointer: coarse)` media query). Use
   * for any UI that only makes sense with hover: video preview elements,
   * sprite scrubber, `onMouseEnter`/`onMouseLeave` hooks. A 12" iPad has
   * `isMobile: false` but `isTouch: true` — gating those on `isMobile`
   * would mount video previews that no input can ever trigger.
   */
  isTouch: boolean;
  isDetails: boolean;
  isWall: boolean;
  /** True inside geometry-only measurement passes so chips render plain spans. */
  isMeasuring?: boolean;
  selected?: boolean;
  onSelectedChanged?: (selected: boolean, shiftKey: boolean) => void;
  onPreviewClick?: () => void;
}

const EntityCardCtx = createContext<EntityCardCtx>({
  id: "",
  label: "",
  isMobile: false,
  isTouch: false,
  isDetails: false,
  isWall: false,
});

// Separate hover context so moving the mouse across cards only updates preview
// surfaces rather than re-rendering the card title, subtitle, chips, and frame.
const EntityCardHoverCtx = createContext(false);

// Shared viewport observer for card preview videos so offscreen overscan rows
// and Wall cards pause decoding instead of saturating hardware decoders.
const cardVideoVisibilityCallbacks = new WeakMap<
  Element,
  (visible: boolean) => void
>();
let cardVideoObserver: IntersectionObserver | null = null;

function observeCardVideoVisibility(
  element: Element,
  callback: (visible: boolean) => void,
): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  if (!cardVideoObserver) {
    cardVideoObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          cardVideoVisibilityCallbacks.get(entry.target)?.(
            entry.isIntersecting,
          );
        }
      },
      { threshold: 0.01 },
    );
  }
  cardVideoVisibilityCallbacks.set(element, callback);
  cardVideoObserver.observe(element);
  return () => {
    cardVideoVisibilityCallbacks.delete(element);
    cardVideoObserver?.unobserve(element);
  };
}

// ── Root ─────────────────────────────────────────────────────────────────────

interface EntityCardBaseProps {
  id: string;
  label: string;
  isMobile?: boolean;
  selected?: boolean;
  onSelectedChanged?: (selected: boolean, shiftKey: boolean) => void;
  /** Called when the preview area is tapped/clicked instead of navigating. */
  onPreviewClick?: () => void;
  /** Context menu content to show on right-click / long-press. */
  contextMenu?: React.ReactNode;
  /** Called when the context menu opens — use to lazily compute selection-dependent menu items. */
  onContextMenuOpen?: () => void;
  /**
   * Warm the Apollo cache for the destination route. Fires once on first
   * pointer-enter (hover on desktop, finger-down on touch). The destination
   * page's `useQuery` then resolves synchronously from cache, eliminating
   * the loading-skeleton flash on the common path.
   */
  prefetch?: () => void;
  className?: string;
  children: React.ReactNode;
}

type EntityCardRootProps = EntityCardBaseProps &
  (
    | { destination: EntityDestination; href?: never; onNavigate?: never }
    | { destination?: never; href: string; onNavigate: () => void }
  );

function EntityCardRoot(props: EntityCardRootProps) {
  if (props.destination)
    return <RoutedEntityCard {...props} destination={props.destination} />;
  return (
    <EntityCardFrame
      {...props}
      onNavigate={props.onNavigate}
      renderLink={(anchorProps) => <a {...anchorProps} href={props.href} />}
    />
  );
}

function RoutedEntityCard({
  destination,
  ...props
}: EntityCardBaseProps & { destination: EntityDestination }) {
  const navigate = useNavigate();
  return (
    <EntityCardFrame
      {...props}
      onNavigate={() => {
        const returnTo = applicationPath(window.location.href);
        void navigate({ ...destination, state: { returnTo } });
      }}
      renderLink={(anchorProps) => <Link {...anchorProps} {...destination} />}
    />
  );
}

/** Shared card presentation; routing and data access belong to its caller. */
function EntityCardFrame({
  id,
  label,
  onNavigate,
  renderLink,
  isMobile = false,
  selected,
  onSelectedChanged,
  onPreviewClick,
  contextMenu,
  onContextMenuOpen,
  prefetch,
  className,
  children,
}: EntityCardBaseProps & {
  onNavigate: () => void;
  renderLink: (
    props: React.ComponentProps<"a"> & { "data-card-link": boolean },
  ) => React.ReactNode;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const cardLayout = useCardLayout();
  const isDetails = cardLayout === "details";
  const isWall = cardLayout === "wall";
  const isTouch = useIsTouch();
  const press = useCardPress();

  // Prefetch fires at most once per card mount: `pointerenter` covers both
  // desktop hover and the finger-down phase of a tap, so by the time the
  // click event lands, the Apollo cache is already warm.
  const prefetchedRef = useRef(false);
  function handlePointerEnter() {
    if (prefetchedRef.current) return;
    prefetchedRef.current = true;
    prefetch?.();
  }

  // Mouse clicks on the article body — skip if the click originated from a
  // chip/button inside the card (they handle their own navigation).
  function handleArticleClick(e: React.MouseEvent<HTMLElement>) {
    if (!(e.target instanceof Element)) return;
    // data-card-link marks the stretched anchor itself — don't skip it
    const chip = e.target.closest("a[href]:not([data-card-link]), button");
    if (chip) return;

    // Read selecting state from the DOM — avoids re-rendering all cards on
    // selecting state change; the [data-selecting] attribute on the grid
    // container is owned by EntityListPage.
    const articleEl = e.currentTarget;
    const isSelecting = !!articleEl.closest("[data-selecting]");

    if (e.metaKey || e.ctrlKey) {
      onSelectedChanged?.(!selected, e.shiftKey);
      return;
    }
    if (isSelecting) {
      onSelectedChanged?.(!selected, e.shiftKey);
      return;
    }
    if (onPreviewClick) {
      const isPreview = e.target.closest("[data-entity-card-preview]") !== null;
      if (isPreview) {
        onPreviewClick();
        return;
      }
    }
    onNavigate();
  }

  // Keyboard activation of the stretched anchor (Tab + Enter). stopPropagation
  // prevents the event from also triggering handleArticleClick.
  function handleAnchorClick(e: React.MouseEvent<HTMLAnchorElement>) {
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey) return; // let browser open new tab
    e.preventDefault();
    const isSelecting = !!e.currentTarget.closest("[data-selecting]");
    if (isSelecting) {
      onSelectedChanged?.(!selected, e.shiftKey);
      return;
    }
    onNavigate();
  }

  const article = (
    // biome-ignore lint/a11y/useKeyWithClickEvents: The sibling stretched link and preview/selection buttons provide keyboard activation; the article delegates pointer clicks.
    <article
      className={cn(
        "entity-card relative flex flex-col overflow-hidden bg-card text-sm text-card-foreground transition-shadow cursor-pointer h-full",
        isWall
          ? "rounded-none ring-0"
          : cn(
              "rounded-xl ring-1",
              selected
                ? "ring-2 ring-primary"
                : "ring-foreground/10 hover:shadow-md hover:ring-foreground/20",
            ),
        { mobile: isMobile },
        contextMenu && "select-none",
        className,
      )}
      data-id={id}
      data-layout={isWall ? "wall" : undefined}
      data-selected={selected ? "true" : undefined}
      onPointerEnter={prefetch ? handlePointerEnter : undefined}
      onMouseEnter={isTouch ? undefined : () => setIsHovered(true)}
      onMouseLeave={isTouch ? undefined : () => setIsHovered(false)}
      onClick={handleArticleClick}
      onPointerDownCapture={press.onPointerDownCapture}
      onContextMenuCapture={press.cancel}
    >
      {/*
        Stretched anchor sits behind the content (z-0) for keyboard nav
        and right-click / middle-click "open in new tab". Mouse clicks on
        the card body are handled by handleArticleClick on the article instead
        (because the content wrapper at z-[1] intercepts them before the anchor).
        Keeping the link separate avoids nested anchors — performer/tag Link
        chips inside the body are siblings in the DOM, not descendants of this anchor.
      */}
      {renderLink({
        "data-card-link": true,
        draggable: false,
        className:
          "absolute inset-0 z-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
        onClick: handleAnchorClick,
        tabIndex: 0,
        "aria-label": label,
      })}
      {/* Content wrapper — z-[1] so performer/tag chips are above the stretched link */}
      <div
        className={cn(
          "relative z-[1] flex flex-1",
          isDetails ? "flex-row" : "flex-col",
        )}
      >
        {children}
      </div>
    </article>
  );

  const cardCtxValue = useMemo<EntityCardCtx>(
    () => ({
      id,
      label,
      isMobile,
      isTouch,
      isDetails,
      isWall,
      selected,
      onSelectedChanged,
      onPreviewClick,
    }),
    [
      id,
      label,
      isMobile,
      isTouch,
      isDetails,
      isWall,
      selected,
      onSelectedChanged,
      onPreviewClick,
    ],
  );

  return (
    <EntityCardCtx.Provider value={cardCtxValue}>
      <EntityCardHoverCtx.Provider value={isHovered}>
        {contextMenu ? (
          <ContextMenu
            onOpenChange={(open) => {
              if (open) {
                press.cancel();
                onContextMenuOpen?.();
              }
            }}
          >
            <ContextMenuTrigger className="h-full">
              {article}
            </ContextMenuTrigger>
            {contextMenu}
          </ContextMenu>
        ) : (
          article
        )}
      </EntityCardHoverCtx.Provider>
    </EntityCardCtx.Provider>
  );
}

// ── Preview ───────────────────────────────────────────────────────────────────

interface PreviewBadges {
  duration?: number | null;
  resolution?: { width: number; height: number } | null;
  organized?: boolean;
  /** O-count to display as a non-interactive badge on the preview.
   *  Hidden when null / 0. The interactive +1 control lives elsewhere
   *  (scene detail toolbar, lightbox overlay) — the card is read-only. */
  oCounter?: number | null;
}

interface EntityCardPreviewProps extends PreviewBadges {
  previewImage?: PreviewImageData | null;
  image?: string | null;
  video?: string | null;
  /** Animated WebP preview URL — shown as the idle state when the
   *  `previewDefault` config is "animated". Skipped when null. */
  animated?: string | null;
  /** WebVTT sprite sheet URL — enables hover-scrubber on desktop */
  vtt?: string | null;
  /** Studio thumbnail URL — shown as small overlay badge */
  studioImagePath?: string | null;
  /** Rating 0-100 — shown as diagonal corner ribbon on desktop */
  ratingBanner?: number | null;
  /** Playback resume time in seconds — shown as progress bar */
  resumeTime?: number | null;
  isPortrait?: boolean;
  /** Pre-computed natural aspect from file dimensions — skips onLoad measurement and eliminates the crop→pillarbox flash */
  naturalIsPortrait?: boolean;
  /** How image/video media should fit inside the fixed preview aspect. */
  fit?: "cover" | "contain";
  children?: React.ReactNode;
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

function resolutionLabel(width: number, height: number): string {
  const h = Math.min(width, height);
  if (h >= 2160) return "4K";
  if (h >= 1440) return "1440p";
  if (h >= 1080) return "1080p";
  if (h >= 720) return "720p";
  if (h >= 480) return "480p";
  return `${h}p`;
}

// Small translucent pill badge used for resolution/duration overlays.
// Keep backdrop-blur-[2px]: on iOS Safari WebKit, removing backdrop-filter over
// card previews lets the compositor flatten HDR AVIF thumbnails into the
// virtualized row's SDR backing store.
const badgeCls =
  "rounded bg-black/70 px-1.5 py-0.5 text-[0.65rem] font-semibold leading-none text-white shadow-sm backdrop-blur-[2px]";

// ── FadeInImage ───────────────────────────────────────────────────────────────
// Card preview thumbnails fade from opacity-0 to opacity-100 once the image
// finishes decoding. The browser still streams completions one-by-one as
// they finish; the fade smooths the per-image pop so the overall page reads
// as a coordinated reveal rather than a top-down cascade.
//
// Cache hits skip the fade via a module-scoped Set of URLs we've successfully
// loaded this session. On mount, if `src` is in the set we initialise
// `loaded=true` and render straight at opacity-100 — no fade. This matters
// for card remounts: the virtualiser reshuffles items into different rows
// when lanes change (e.g. a zoom-level switch), so cards unmount/remount
// and a per-instance "first paint" check would replay the fade on every
// image even though the bytes are already in the browser cache. Tracking
// "have we ever finished this URL" at module scope avoids that.
//
// `loading="lazy"` is intentionally omitted: native lazy-loading defers
// fetches as cards scroll into view, producing a top-down stagger that
// breaks the "all-at-once" feel. Eager fetching pushes all in-viewport
// requests to the network at mount; the browser's per-origin connection
// cap (~6) handles queueing, and the fade-in masks finish-time variance.

const MAX_FADE_IN_CACHE = 2000;
const fadeInLoadedSrcs = new Set<string>();

function markFadeInLoaded(src: string) {
  if (fadeInLoadedSrcs.has(src)) return;
  fadeInLoadedSrcs.add(src);
  if (fadeInLoadedSrcs.size > MAX_FADE_IN_CACHE) {
    const oldest = fadeInLoadedSrcs.values().next().value;
    if (oldest !== undefined) fadeInLoadedSrcs.delete(oldest);
  }
}

function FadeInImage({
  className,
  onLoad,
  src,
  alt,
  ...rest
}: PreviewImageProps) {
  const [loaded, setLoaded] = useState(() =>
    src ? fadeInLoadedSrcs.has(src) : false,
  );
  const ref = useRef<HTMLImageElement>(null);

  useLayoutEffect(() => {
    if (src && fadeInLoadedSrcs.has(src)) {
      setLoaded(true);
      return;
    }
    if (ref.current?.complete && ref.current.naturalWidth > 0) {
      if (src) markFadeInLoaded(src);
      setLoaded(true);
    } else {
      setLoaded(false);
    }
  }, [src]);

  return (
    <PreviewImage
      alt={alt}
      draggable={false}
      ref={ref}
      src={src}
      className={cn(
        "transition-opacity duration-200 ease-out",
        loaded ? "opacity-100" : "opacity-0",
        className,
      )}
      onLoad={(e) => {
        if (src) markFadeInLoaded(src);
        setLoaded(true);
        onLoad?.(e);
      }}
      {...rest}
    />
  );
}

function EntityCardPreview({
  image: legacyImage,
  previewImage,
  video,
  animated,
  vtt,
  studioImagePath,
  ratingBanner,
  resumeTime,
  isPortrait,
  naturalIsPortrait: naturalIsPortraitProp,
  fit = "cover",
  duration,
  resolution,
  organized,
  oCounter,
  children,
}: EntityCardPreviewProps) {
  const mediaActive = useContext(CardMediaContext);
  const image = legacyImage || previewImage?.fallback;
  const videoPoster = previewImage?.thumbnail?.fallback ?? image ?? undefined;
  // Card preview behaviour is driven by two interface settings:
  //   - previewDefault: which asset to show when the card is idle
  //   - playVideoOnHover: whether hover swaps to the video preview
  // Both default to v2.5's effective behaviour (autoplay video, hover too).
  // Each idle mode falls back to the next-best asset if its preferred
  // source is missing: video → animated → image. We only ever mount media
  // elements whose URLs exist, so unavailable assets cost zero requests.
  const cfg = useConfigurationContextOptional()?.configuration.interface;
  const previewDefault = cfg?.previewDefault ?? PreviewDefaultType.Video;
  const playVideoOnHoverCfg = cfg?.playVideoOnHover ?? true;

  let idleMode: "image" | "animated" | "video";
  if (previewDefault === PreviewDefaultType.Video && video) {
    idleMode = "video";
  } else if (
    (previewDefault === PreviewDefaultType.Animated ||
      previewDefault === PreviewDefaultType.Video) &&
    animated
  ) {
    idleMode = "animated";
  } else {
    idleMode = "image";
  }
  // Hover-swap only makes sense when the idle state isn't already the
  // video. Touch devices don't get hover at all, so the mount is gated
  // again at the render site by `!isTouch`.
  const hoverVideoEnabled =
    playVideoOnHoverCfg && idleMode !== "video" && !!video;
  // The autoplay (idle === "video") path also needs the <video> element.
  const wantsVideoEl = idleMode === "video" || hoverVideoEnabled;
  const {
    isMobile,
    isTouch,
    isDetails,
    isWall,
    onPreviewClick,
    onSelectedChanged,
    label,
  } = useContext(EntityCardCtx);
  const isHovered = useContext(EntityCardHoverCtx);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [videoVisible, setVideoVisible] = useState(true);

  // VTT sprite scrubber: fetch lazily only when hovered on non-wall desktop cards.
  const sprites = useSpriteInfo(
    mediaActive && !isTouch && !isWall && isHovered
      ? (vtt ?? undefined)
      : undefined,
  );
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  const handleScrubIndex = useCallback(
    (index: number) => setScrubIndex(index),
    [],
  );

  // Clear scrub state when no longer hovering
  useEffect(() => {
    if (!isHovered) setScrubIndex(null);
  }, [isHovered]);

  // Observe preview video visibility via shared IntersectionObserver so
  // offscreen overscan rows and wall cards pause decoding.
  useEffect(() => {
    if (!mediaActive || !wantsVideoEl || !video || isTouch) return;
    const el = videoRef.current;
    if (!el) return;
    return observeCardVideoVisibility(el, setVideoVisible);
  }, [mediaActive, wantsVideoEl, video, isTouch]);

  // Drive the video element's play/pause state. When the idle preview is
  // already the video (autoplay mode) we play only while visible in the
  // viewport (and not actively scrubbing sprites); otherwise only on hover.
  const scrubbingSprite = mediaActive && !!sprites && scrubIndex != null;
  useEffect(() => {
    if (!mediaActive) return;
    const el = videoRef.current;
    if (!el) return;
    const shouldPlay =
      videoVisible && !scrubbingSprite && (idleMode === "video" || isHovered);
    if (shouldPlay) {
      el.play().catch(() => {});
    } else {
      el.pause();
      if (idleMode !== "video") el.currentTime = 0;
    }
    return () => {
      el.pause();
      if (videoRef.current !== el) {
        // A detached preview must stop decoding/downloading as well as disappear.
        el.removeAttribute("src");
        el.load();
      }
    };
  }, [isHovered, idleMode, mediaActive, videoVisible, scrubbingSprite]);

  const currentSprite =
    mediaActive && sprites && scrubIndex != null ? sprites[scrubIndex] : null;

  // Track the natural aspect ratio of the loaded image so we only apply
  // blur pillarbox/letterbox when the image actually mismatches the forced aspect.
  // When naturalIsPortraitProp is provided (e.g. from file dimensions), seed the
  // state from it immediately — no onLoad measurement needed, no flash.
  const [naturalIsPortrait, setNaturalIsPortrait] = useState<boolean | null>(
    naturalIsPortraitProp ?? null,
  );
  const [previousImage, setPreviousImage] = useState(image);
  if (image !== previousImage) {
    setPreviousImage(image);
    setNaturalIsPortrait(naturalIsPortraitProp ?? null);
  }
  const cardAspect = useCardAspect();
  const hasMismatch =
    fit !== "contain" &&
    !isDetails &&
    cardAspect !== "auto" &&
    naturalIsPortrait !== null &&
    naturalIsPortrait !== isPortrait;
  const mediaFitClass =
    fit === "contain"
      ? "object-contain"
      : cn("object-cover", isPortrait ? "object-top" : "object-center");

  const resumePercent =
    resumeTime != null && duration != null && duration > 0
      ? Math.min(100, (resumeTime / duration) * 100)
      : null;

  const intl = useIntl();
  // A separate button exposes preview to keyboard users without nesting links
  // inside a button or changing the card's pointer/gesture delegation.
  const previewButton = onPreviewClick ? (
    <Button
      data-card-preview-button
      variant="ghost"
      className="sr-only focus:not-sr-only focus:absolute focus:inset-0 focus:z-10"
      aria-label={intl.formatMessage(
        { id: "accessibility.preview_named", defaultMessage: "Preview {name}" },
        { name: label },
      )}
      onClick={(event) => {
        event.stopPropagation();
        const article =
          event.currentTarget.closest<HTMLElement>("article[data-id]");
        if (article?.closest("[data-selecting]")) {
          onSelectedChanged?.(
            article.dataset.selected !== "true",
            event.shiftKey,
          );
        } else {
          onPreviewClick();
        }
      }}
    >
      {intl.formatMessage({ id: "actions.preview" })}
    </Button>
  ) : null;

  // Wall mode: image fills the height determined by react-photo-album's row layout.
  // The parent wrapper div has an explicit pixel height set by PhotoAlbumWall's render.photo.
  // children renders as an absolute overlay (e.g. gradient footer).
  if (isWall && (image || video || animated)) {
    return (
      <div
        data-entity-card-preview=""
        className={cn(
          "entity-card-preview relative flex-1 min-h-0 overflow-hidden bg-muted",
          onPreviewClick && "cursor-zoom-in",
        )}
      >
        {previewButton}
        {mediaActive && image && (
          <FadeInImage
            className={cn(
              "absolute inset-0 h-full w-full",
              fit === "contain" ? "object-contain" : "object-cover",
            )}
            src={image}
            preview={previewImage}
            thumbnail
            alt=""
          />
        )}
        {mediaActive && idleMode === "animated" && animated && (
          <FadeInImage
            className={cn(
              "absolute inset-0 h-full w-full",
              fit === "contain" ? "object-contain" : "object-cover",
            )}
            src={animated}
            alt=""
          />
        )}
        {mediaActive && wantsVideoEl && video && !isTouch && (
          <video
            ref={videoRef}
            className={cn(
              "absolute inset-0 h-full w-full transition-opacity duration-200",
              fit === "contain" ? "object-contain" : "object-cover",
              idleMode === "video" || isHovered ? "opacity-100" : "opacity-0",
            )}
            src={video}
            poster={videoPoster}
            muted
            loop
            playsInline
            disableRemotePlayback
            preload={idleMode === "video" && videoVisible ? "auto" : "none"}
            autoPlay={idleMode === "video" && videoVisible}
          />
        )}
        {children}
      </div>
    );
  }

  const previewContent = (
    <div
      data-entity-card-preview=""
      className={cn(
        "entity-card-preview relative overflow-hidden bg-muted",
        isDetails
          ? "aspect-video w-32 shrink-0 self-stretch"
          : isPortrait
            ? "aspect-[2/3] w-full"
            : "aspect-video w-full",
        onPreviewClick && "cursor-zoom-in",
      )}
    >
      {previewButton}
      {/* Static screenshot — hidden when actively scrubbing */}
      {mediaActive &&
        image &&
        !currentSprite &&
        (hasMismatch ? (
          <>
            {/* Share the foreground's rendition without its opacity fade. */}
            <PreviewImage
              className="absolute inset-0 h-full w-full object-cover scale-110 blur-md opacity-60"
              src={image}
              preview={previewImage}
              thumbnail
              alt=""
              aria-hidden
            />
            <FadeInImage
              className="absolute inset-0 h-full w-full object-contain"
              src={image}
              preview={previewImage}
              thumbnail
              alt=""
              onLoad={
                naturalIsPortraitProp === undefined
                  ? (e) =>
                      setNaturalIsPortrait(
                        e.currentTarget.naturalHeight >
                          e.currentTarget.naturalWidth,
                      )
                  : undefined
              }
            />
          </>
        ) : (
          <FadeInImage
            className={cn("absolute inset-0 h-full w-full", mediaFitClass)}
            src={image}
            preview={previewImage}
            thumbnail
            alt=""
            onLoad={
              naturalIsPortraitProp === undefined
                ? (e) =>
                    setNaturalIsPortrait(
                      e.currentTarget.naturalHeight >
                        e.currentTarget.naturalWidth,
                    )
                : undefined
            }
          />
        ))}

      {/* VTT sprite tile (shown while scrubbing) — centered at native size */}
      {currentSprite && (
        <div className="absolute inset-0 flex items-center justify-center overflow-hidden bg-black">
          <div
            style={{
              backgroundImage: `url(${currentSprite.url})`,
              backgroundPosition: `-${currentSprite.x}px -${currentSprite.y}px`,
              backgroundSize: "auto",
              width: currentSprite.w,
              height: currentSprite.h,
            }}
          />
        </div>
      )}

      {/* Animated WebP idle overlay — fades over the static screenshot
          when `previewDefault` is "animated" (or "video" with no video
          but an animated fallback exists). Hidden while scrubbing. */}
      {mediaActive && idleMode === "animated" && animated && !currentSprite && (
        <FadeInImage
          className={cn(
            "absolute inset-0 h-full w-full",
            hasMismatch ? "object-contain" : mediaFitClass,
          )}
          src={animated}
          alt=""
        />
      )}

      {/* Video preview — stacked on top of the idle layer. Only mounts
          when there is a video URL AND the config wants it (hover-swap
          enabled, or idle mode is "video"). */}
      {mediaActive && wantsVideoEl && video && !isTouch && (
        <video
          className={cn(
            "absolute inset-0 h-full w-full transition-opacity duration-200",
            hasMismatch ? "object-contain" : mediaFitClass,
            !currentSprite && (idleMode === "video" || isHovered)
              ? "opacity-100"
              : "opacity-0",
          )}
          ref={videoRef}
          src={video}
          poster={videoPoster}
          muted
          loop
          playsInline
          disableRemotePlayback
          preload={idleMode === "video" && videoVisible ? "auto" : "none"}
          autoPlay={idleMode === "video" && videoVisible}
        />
      )}

      {/* Top row: organized indicator + o-counter (left) + resolution
          badge (right). O-counter is display-only; the interactive +1
          control lives in the scene detail toolbar / lightbox overlay. */}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-1 p-1.5">
        <div className="flex gap-1">
          {organized && (
            <span className={cn(badgeCls, "text-emerald-300")}>✓</span>
          )}
          {oCounter != null && oCounter > 0 && (
            <span
              className={cn(
                badgeCls,
                "inline-flex items-center gap-0.5 text-rose-200",
              )}
              role="img"
              aria-label={`O-count ${oCounter}`}
            >
              <Droplets className="size-2.5" aria-hidden />
              {oCounter}
            </span>
          )}
        </div>
        <div className="flex gap-1">
          {resolution && (
            <span className={badgeCls}>
              {resolutionLabel(resolution.width, resolution.height)}
            </span>
          )}
        </div>
      </div>

      {/* Bottom row: studio logo (left) + duration badge (right) */}
      <div className="pointer-events-none absolute inset-x-0 bottom-1.5 flex items-end justify-between gap-1 px-1.5">
        <div>
          {mediaActive && studioImagePath && !isMobile && (
            <img
              draggable={false}
              loading="lazy"
              className="max-w-[2.5rem] rounded bg-black/60 object-contain px-0.5 py-0.5"
              style={{ height: "1.1rem" }}
              src={studioImagePath}
              alt=""
            />
          )}
        </div>
        <div>
          {duration != null && duration > 0 && (
            <span className={badgeCls}>{formatDuration(duration)}</span>
          )}
        </div>
      </div>

      {/* Rating ribbon (desktop only) */}
      {ratingBanner != null && !isMobile && (
        <div
          className="entity-card-rating-ribbon"
          data-rating={Math.round(ratingBanner / 20)}
        />
      )}

      {/* Resume progress bar */}
      {resumePercent != null && resumePercent > 0 && (
        <div className="absolute inset-x-0 bottom-0 h-[3px] bg-black/30">
          <div
            className="h-full bg-rose-500"
            style={{ width: `${resumePercent}%` }}
          />
        </div>
      )}

      {children}
    </div>
  );

  // Keep a stable wrapper whenever a VTT URL exists so resolving sprites on
  // hover never swaps the root element type or remounts/aborts <video>.
  if (vtt && !isTouch) {
    return (
      <HoverScrubber
        count={sprites?.length ?? 0}
        enabled={!!(sprites && sprites.length > 0)}
        onIndex={handleScrubIndex}
      >
        {previewContent}
      </HoverScrubber>
    );
  }

  return previewContent;
}

/** Geometry-only version of a card. Lists measure this before mounting media
 * or interactive cards, including wrapped metadata in single-column mode. */
function EntityCardLayout({
  children,
  isMobile,
  naturalIsPortrait = false,
  isPortrait: portraitOverride,
}: {
  children: React.ReactNode;
  isMobile: boolean;
  naturalIsPortrait?: boolean;
  isPortrait?: boolean;
}) {
  const isDetails = useCardLayout() === "details";
  const aspect = useCardAspect();
  const isPortrait =
    portraitOverride ??
    (aspect === "auto" ? naturalIsPortrait : aspect === "portrait");
  return (
    <EntityCardCtx
      value={{
        id: "",
        label: "",
        isMobile,
        isTouch: true,
        isDetails,
        isWall: false,
        isMeasuring: true,
      }}
    >
      <div className={cn("flex text-sm", isDetails ? "flex-row" : "flex-col")}>
        <div
          className={cn(
            "shrink-0",
            isDetails
              ? "aspect-video w-32 self-stretch"
              : cn("w-full", isPortrait ? "aspect-[2/3]" : "aspect-video"),
          )}
        />
        {children}
      </div>
    </EntityCardCtx>
  );
}

// ── Body ─────────────────────────────────────────────────────────────────────

function EntityCardBody({ children }: { children: React.ReactNode }) {
  const { isWall } = useContext(EntityCardCtx);
  if (isWall) return null;
  return (
    <div className="entity-card-body min-w-0 flex-1 flex flex-col gap-1 px-3 py-2.5">
      {children}
    </div>
  );
}

// ── Title ────────────────────────────────────────────────────────────────────

function useIsSingleCol(): boolean {
  const { isMobile, isDetails } = useContext(EntityCardCtx);
  const mobileGridCols = useMobileGridCols();
  return isDetails || (isMobile && mobileGridCols === 1);
}

/** Lazily measures truncation on hover/focus instead of creating per-card
 * ResizeObservers, Tooltip primitives, and layout reflows on mount. */
function CardTextTooltip({
  children,
  className,
}: {
  children: React.ReactNode;
  className: string;
}) {
  const [truncated, setTruncated] = useState(false);
  const attachRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const check = () => {
      const next = el.scrollWidth > el.clientWidth + 0.5;
      setTruncated((prev) => (prev === next ? prev : next));
    };
    el.addEventListener("pointerenter", check, { passive: true });
    el.addEventListener("focusin", check, { passive: true });
    return () => {
      el.removeEventListener("pointerenter", check);
      el.removeEventListener("focusin", check);
    };
  }, []);

  if (!truncated) {
    return (
      <div ref={attachRef} className={className}>
        {children}
      </div>
    );
  }

  return (
    <Tooltip
      onOpenChange={(open, details) => {
        if (open && details.reason !== "trigger-hover") details.cancel();
      }}
    >
      <TooltipTrigger
        render={
          <div ref={attachRef} className={className}>
            {children}
          </div>
        }
      />
      <TooltipContent>{String(children ?? "")}</TooltipContent>
    </Tooltip>
  );
}

function EntityCardTitle({ children }: { children: React.ReactNode }) {
  const { isTouch } = useContext(EntityCardCtx);
  const singleCol = useIsSingleCol();
  const className = cn(
    "entity-card-title font-medium leading-snug",
    singleCol ? "break-words" : "truncate",
  );
  return isTouch || singleCol ? (
    <div className={className}>{children}</div>
  ) : (
    <CardTextTooltip className={className}>{children}</CardTextTooltip>
  );
}

// ── Subtitle ─────────────────────────────────────────────────────────────────

function EntityCardSubtitle({
  children,
  noTooltip,
}: {
  children: React.ReactNode;
  /** Skip the truncation tooltip. Use for short, predictable content
   *  (e.g. dates) that's effectively guaranteed to fit. */
  noTooltip?: boolean;
}) {
  const { isTouch } = useContext(EntityCardCtx);
  const singleCol = useIsSingleCol();
  const className = cn(
    "entity-card-subtitle text-xs text-muted-foreground",
    singleCol ? "break-words" : "truncate",
  );
  return isTouch || singleCol || noTooltip ? (
    <div className={className}>{children}</div>
  ) : (
    <CardTextTooltip className={className}>{children}</CardTextTooltip>
  );
}

// ── Tags ─────────────────────────────────────────────────────────────────────

interface TagChip {
  id: string;
  name: string;
}

const chipCls =
  "rounded-sm bg-secondary px-1.5 py-0.5 text-[0.65rem] leading-none text-secondary-foreground transition-colors hover:bg-secondary/80";

function EntityCardTags({ tags }: { tags?: TagChip[] | null }) {
  const { isMeasuring } = useContext(EntityCardCtx);
  if (!tags?.length) return null;
  return (
    <div className="mt-0.5 flex flex-wrap gap-1">
      {tags.map((tag) =>
        isMeasuring ? (
          <span key={tag.id} className={chipCls}>
            {tag.name}
          </span>
        ) : (
          <Link
            key={tag.id}
            className={chipCls}
            to="/tags/$tagId"
            params={{ tagId: tag.id }}
            onClick={(e) => e.stopPropagation()}
          >
            {tag.name}
          </Link>
        ),
      )}
    </div>
  );
}

// ── Performers ────────────────────────────────────────────────────────────────

interface PerformerChip {
  id: string;
  name: string;
}

function EntityCardPerformers({
  performers,
}: {
  performers?: PerformerChip[] | null;
}) {
  const { isMeasuring } = useContext(EntityCardCtx);
  if (!performers?.length) return null;
  return (
    <div className="mt-0.5 flex flex-wrap gap-1">
      {performers.map((p) =>
        isMeasuring ? (
          <span key={p.id} className={chipCls}>
            {p.name}
          </span>
        ) : (
          <Link
            key={p.id}
            className={chipCls}
            to="/performers/$performerId"
            params={{ performerId: p.id }}
            onClick={(e) => e.stopPropagation()}
          >
            {p.name}
          </Link>
        ),
      )}
    </div>
  );
}

// ── Rating ───────────────────────────────────────────────────────────────────

function EntityCardRating({ rating100 }: { rating100?: number | null }) {
  if (rating100 == null) return null;
  // Display as x.x / 5.0 stars (rating100 is 0-100)
  const stars = (rating100 / 20).toFixed(1);
  return (
    <div
      className="text-xs font-medium text-amber-500"
      title={`${rating100}/100`}
    >
      {stars}★
    </div>
  );
}

// ── SelectCheckbox / SelectOverlay ───────────────────────────────────────────
//
// In details/list view: render an explicit checkbox control.
// In grid view: render a translucent checkmark overlay on the preview corner.

function EntityCardSelectCheckbox() {
  const intl = useIntl();
  const { isDetails, isWall, selected, onSelectedChanged, label } =
    useContext(EntityCardCtx);

  // Details view: classic checkbox. CSS ([data-selecting] .entity-card-checkbox)
  // controls visibility for selecting mode; .visible class handles selected state.
  if (isDetails) {
    return (
      <Button
        variant="ghost"
        size="icon-xs"
        data-card-select=""
        aria-pressed={!!selected}
        aria-label={intl.formatMessage(
          { id: "accessibility.select_named", defaultMessage: "Select {name}" },
          { name: label },
        )}
        className={cn("entity-card-checkbox p-0", selected && "visible")}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onSelectedChanged?.(!selected, (e as React.MouseEvent).shiftKey);
        }}
      >
        <div
          className={cn(
            "size-4 rounded border border-border bg-background flex items-center justify-center transition-colors",
            selected && "bg-primary border-primary",
          )}
          aria-hidden="true"
        >
          {selected && (
            <Check
              size={11}
              className="text-primary-foreground"
              strokeWidth={3}
            />
          )}
        </div>
      </Button>
    );
  }

  // Wall view: CSS uses the article's selected attribute. PhotoAlbumWall
  // memoizes each card subtree so changing one selection only updates that card.
  if (isWall) {
    return (
      <Button
        variant="ghost"
        size="icon-xs"
        data-card-select=""
        aria-pressed={!!selected}
        aria-label={intl.formatMessage(
          { id: "accessibility.select_named", defaultMessage: "Select {name}" },
          { name: label },
        )}
        className="entity-card-select-overlay p-0"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const article = (e.currentTarget as HTMLElement).closest<HTMLElement>(
            "article[data-id]",
          );
          onSelectedChanged?.(
            !(article?.dataset.selected === "true"),
            e.shiftKey,
          );
        }}
      >
        <div className="entity-card-wall-circle" aria-hidden="true">
          <Check
            size={12}
            className="entity-card-wall-check text-primary-foreground"
            strokeWidth={3}
          />
        </div>
      </Button>
    );
  }

  // Grid view: translucent overlay circle in top-left corner of preview.
  // Always rendered — CSS ([data-selecting] .entity-card-select-overlay and
  // [data-selected="true"] .entity-card-select-overlay) controls display.
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      data-card-select=""
      aria-pressed={!!selected}
      aria-label={intl.formatMessage(
        { id: "accessibility.select_named", defaultMessage: "Select {name}" },
        { name: label },
      )}
      className="entity-card-select-overlay p-0"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onSelectedChanged?.(!selected, e.shiftKey);
      }}
    >
      <div
        className={cn(
          "size-5 rounded-full border-2 border-white/80 flex items-center justify-center transition-colors shadow-sm",
          selected ? "bg-primary border-primary" : "bg-black/30",
        )}
        aria-hidden="true"
      >
        {selected && (
          <Check
            size={12}
            className="text-primary-foreground"
            strokeWidth={3}
          />
        )}
      </div>
    </Button>
  );
}

// ── Compound export ───────────────────────────────────────────────────────────

export const EntityCard = Object.assign(EntityCardRoot, {
  Layout: EntityCardLayout,
  Preview: EntityCardPreview,
  Body: EntityCardBody,
  Title: EntityCardTitle,
  Subtitle: EntityCardSubtitle,
  Tags: EntityCardTags,
  Performers: EntityCardPerformers,
  Rating: EntityCardRating,
  SelectCheckbox: EntityCardSelectCheckbox,
});

export type {
  EntityCardRootProps,
  EntityCardPreviewProps,
  TagChip,
  PerformerChip,
};
