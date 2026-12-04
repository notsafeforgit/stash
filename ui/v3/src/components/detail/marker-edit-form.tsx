/**
 * TanStack Form for creating / editing a scene marker.
 *
 * Three timestamp affordances per start / end input:
 *   1. Type `mm:ss.fff` (or seconds) directly into the `DurationInput`.
 *   2. Click the clock-icon "Use current time" button to grab the player's
 *      current playhead — wired via the page-level `getCurrentTime` getter.
 *   3. Drag the corresponding handle on the position slider; the page
 *      hands a `(boundary, time) => void` setter to this form via
 *      `registerBoundSetter` so player-side drag updates the form's
 *      field value.
 *
 * The form mirrors its `start` / `end` field values up to the parent on
 * every change via `onBoundsChange`. The parent feeds them into
 * `<ScenePlayer clipBoundsEdit={…}>` so the slider's handles always
 * track the in-flight form state.
 */
import { useEffect, useState } from "react";
import { useForm, useStore } from "@tanstack/react-form";
import { useLazyQuery } from "@apollo/client/react";
import { useEntityMutation } from "src/core/client";
import { useIntl } from "react-intl";
import { useToast } from "@/hooks/toast";
import { Save, RotateCcw, X } from "lucide-react";
import * as GQL from "src/core/generated-graphql";
import { Button } from "src/components/ui/button";
import { Input } from "src/components/ui/input";
import { DurationInput } from "src/components/ui/duration-input";
import { Field, FieldLabel, FieldGroup } from "src/components/ui/field";
import { cn } from "@/lib/utils";
import {
  type EntityOption,
  EntityMultiSelect,
  EntitySingleSelect,
} from "src/components/forms/async-entity-select";

type SceneMarker = GQL.SceneMarkerDataFragment;

export interface MarkerFormBounds {
  start: number | null;
  end: number | null;
}

export type MarkerBoundary = "start" | "end";

interface MarkerFormValues {
  title: string;
  start: number | null;
  end: number | null;
  primary_tag: EntityOption | null;
  tags: EntityOption[];
}
function validMarkerForm(
  value: MarkerFormValues,
  maxTimestamp?: number,
): value is MarkerFormValues & { start: number; primary_tag: EntityOption } {
  return Boolean(
    value.primary_tag &&
      value.start != null &&
      Number.isFinite(value.start) &&
      value.start >= 0 &&
      (maxTimestamp == null || value.start < maxTimestamp) &&
      (value.end == null ||
        (Number.isFinite(value.end) &&
          value.end > value.start &&
          (maxTimestamp == null || value.end <= maxTimestamp))),
  );
}

function markerToFormValues(
  marker: SceneMarker | null,
  initialTimestamp?: number,
): MarkerFormValues {
  return {
    title: marker?.title ?? "",
    start: marker?.seconds ?? initialTimestamp ?? null,
    end: marker?.end_seconds ?? null,
    primary_tag: marker?.primary_tag
      ? { id: marker.primary_tag.id, name: marker.primary_tag.name }
      : null,
    tags: (marker?.tags ?? []).map((t) => ({ id: t.id, name: t.name })),
  };
}

interface MarkerEditFormOptions {
  initialTimestamp?: number;
  maxTimestamp?: number;
  sceneId: string;
  /** Existing marker for edit mode; null for create. */
  marker: SceneMarker | null;
  /**
   * Reads the player's current playhead in scene time. Used by the "use
   * current time" buttons inside the start / end inputs.
   */
  getCurrentTime?: () => number | undefined;
  /**
   * Emitted on every change to start / end. The page level pipes this
   * into `<ScenePlayer clipBoundsEdit={…}>` so the position slider's
   * handles render at the form's in-flight values.
   */
  onBoundsChange?: (bounds: MarkerFormBounds) => void;
  /**
   * Registers a setter so the page can write back into the form when the
   * user drags a handle on the position slider. Called once on mount.
   */
  registerBoundSetter?: (
    setter: (boundary: MarkerBoundary, time: number) => void,
  ) => void;
  /** Called after a successful save. */
  onSaved?: () => void;
}

type MarkerEditFormProps = MarkerEditFormOptions &
  (
    | { layout?: "inline"; onCancel?: () => void }
    | { layout: "dialog"; onCancel: () => void }
  );

export function MarkerEditForm({
  initialTimestamp,
  maxTimestamp,
  sceneId,
  marker,
  getCurrentTime,
  onBoundsChange,
  registerBoundSetter,
  onSaved,
  onCancel,
  layout = "inline",
}: MarkerEditFormProps) {
  const intl = useIntl();
  const report = useToast().error;
  const isEdit = marker != null;

  // useEntityMutation refetches affected library queries, which covers the scene's
  // `scene_markers` field (the marker editor is low-frequency, so the slight
  // overhead beats the toReference dance for a hand-rolled cache.modify).
  const [createMarker, { loading: creating }] = useEntityMutation(
    GQL.SceneMarkerCreateDocument,
  );
  const [updateMarker, { loading: updating }] = useEntityMutation(
    GQL.SceneMarkerUpdateDocument,
  );

  // ── Async-search options ──
  const [tagOptions, setTagOptions] = useState<EntityOption[]>([]);
  const [searchTags, { data: tagData, loading: tagLoading }] = useLazyQuery(
    GQL.FindTagsForSelectDocument,
  );
  useEffect(() => {
    if (tagData) {
      setTagOptions(
        tagData.findTags.tags.map((t) => ({ id: t.id, name: t.name })),
      );
    }
  }, [tagData]);

  // ── Form ──
  const form = useForm({
    defaultValues: markerToFormValues(marker, initialTimestamp),
    onSubmit: async ({ value, formApi }) => {
      if (!validMarkerForm(value, maxTimestamp)) return;
      const variables = {
        title: value.title.trim(),
        seconds: value.start,
        end_seconds: value.end ?? null,
        scene_id: sceneId,
        primary_tag_id: value.primary_tag.id,
        tag_ids: value.tags.map((t) => t.id),
      };
      try {
        const saved =
          isEdit && marker
            ? (
                await updateMarker({
                  variables: { id: marker.id, ...variables },
                })
              ).data?.sceneMarkerUpdate
            : (await createMarker({ variables })).data?.sceneMarkerCreate;
        if (!saved)
          throw new Error(
            intl.formatMessage({
              id: "marker_save_failed",
              defaultMessage: "The marker could not be saved",
            }),
          );
        formApi.reset(value);
        onSaved?.();
      } catch (error) {
        report(error);
      }
    },
  });

  const busy = creating || updating;

  // ── Bidirectional bound binding ──
  // Form → parent: subscribe to start/end via the form store so changes
  // (typed input, clock-grab button, programmatic setter) propagate up.
  const start = useStore(form.store, (s) => s.values.start);
  const end = useStore(form.store, (s) => s.values.end);
  useEffect(() => {
    onBoundsChange?.({ start, end });
  }, [start, end, onBoundsChange]);

  // Parent → form: hand the parent a callback the player drag handler
  // calls to write a new value into the form. Registers once; the setter
  // closes over `form.setFieldValue` which is referentially stable.
  useEffect(() => {
    registerBoundSetter?.((boundary, time) => {
      form.setFieldValue(boundary, time);
    });
  }, [registerBoundSetter, form]);

  function captureCurrentTime(boundary: MarkerBoundary) {
    const t = getCurrentTime?.();
    if (t == null || !Number.isFinite(t)) return;
    // Truncate to ms precision — consistent with `DurationInput`'s
    // `[hh:]mm:ss.fff` formatting.
    form.setFieldValue(boundary, Math.round(t * 1000) / 1000);
  }

  return (
    <form
      className={cn(
        "min-w-0 flex flex-col gap-3",
        layout === "dialog" ? "min-h-0" : "overflow-x-hidden",
      )}
      onSubmit={(e) => {
        e.preventDefault();
        form.handleSubmit();
      }}
    >
      <FieldGroup
        className={cn(
          "gap-3",
          layout === "dialog" && "min-h-0 overflow-y-auto overscroll-contain",
        )}
      >
        {/* Title */}
        <form.Field name="title">
          {(field) => (
            <Field>
              <FieldLabel htmlFor={field.name}>
                {intl.formatMessage({ id: "title", defaultMessage: "Title" })}
              </FieldLabel>
              <Input
                id={field.name}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(e) => field.handleChange(e.target.value)}
                disabled={busy}
                placeholder={intl.formatMessage({
                  id: "marker_title_placeholder",
                  defaultMessage: "Optional — defaults to the primary tag name",
                })}
              />
            </Field>
          )}
        </form.Field>

        {/* Start / End */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <form.Field name="start">
            {(field) => (
              <Field>
                <FieldLabel>
                  {intl.formatMessage({
                    id: "start_time",
                    defaultMessage: "Start",
                  })}
                </FieldLabel>
                <DurationInput
                  value={field.state.value}
                  setValue={(v) => field.handleChange(v)}
                  onReset={
                    getCurrentTime
                      ? () => captureCurrentTime("start")
                      : undefined
                  }
                  disabled={busy}
                  placeholder={intl.formatMessage({
                    id: "start",
                    defaultMessage: "Start",
                  })}
                />
              </Field>
            )}
          </form.Field>

          <form.Field name="end">
            {(field) => (
              <Field>
                <FieldLabel>
                  {intl.formatMessage({
                    id: "end_time",
                    defaultMessage: "End (optional)",
                  })}
                </FieldLabel>
                <DurationInput
                  value={field.state.value}
                  setValue={(v) => field.handleChange(v)}
                  onReset={
                    getCurrentTime ? () => captureCurrentTime("end") : undefined
                  }
                  disabled={busy}
                  placeholder={intl.formatMessage({
                    id: "end",
                    defaultMessage: "End",
                  })}
                />
              </Field>
            )}
          </form.Field>
        </div>

        {/* Primary tag */}
        <form.Field name="primary_tag">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({
                  id: "primary_tag",
                  defaultMessage: "Primary tag",
                })}
              </FieldLabel>
              <EntitySingleSelect
                value={field.state.value}
                onChange={field.handleChange}
                options={tagOptions}
                onSearch={(q) =>
                  searchTags({ variables: { filter: { q, per_page: 20 } } })
                }
                loading={tagLoading}
                placeholder={intl.formatMessage({
                  id: "actions.search",
                  defaultMessage: "Search…",
                })}
                disabled={busy}
              />
            </Field>
          )}
        </form.Field>

        {/* Tags */}
        <form.Field name="tags">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({ id: "tags", defaultMessage: "Tags" })}
              </FieldLabel>
              <EntityMultiSelect
                value={field.state.value}
                onChange={field.handleChange}
                options={tagOptions}
                onSearch={(q) =>
                  searchTags({ variables: { filter: { q, per_page: 20 } } })
                }
                loading={tagLoading}
                placeholder={intl.formatMessage({
                  id: "actions.search",
                  defaultMessage: "Search…",
                })}
                disabled={busy}
              />
            </Field>
          )}
        </form.Field>
      </FieldGroup>

      {/* Action bar */}
      <div
        className={cn(
          "flex items-center gap-2 border-t",
          layout === "dialog"
            ? "shrink-0 flex-wrap justify-end pt-3"
            : "sticky bottom-0 z-10 border-border bg-background/95 backdrop-blur-sm h-10 -mx-3 px-3",
        )}
      >
        <form.Subscribe
          selector={(s) => ({
            isSubmitting: s.isSubmitting,
            isDirty: s.isDirty,
            values: s.values,
          })}
        >
          {({ isSubmitting, isDirty, values }) => {
            const valid = validMarkerForm(values, maxTimestamp);
            const cancelButton = onCancel && (
              <Button
                type="button"
                variant={layout === "dialog" ? "outline" : "ghost"}
                size={layout === "dialog" ? "default" : "sm"}
                className={layout === "dialog" ? "min-h-11" : "ml-auto"}
                onClick={onCancel}
                disabled={busy || isSubmitting}
              >
                {layout === "inline" && <X />}
                {intl.formatMessage({
                  id: "actions.cancel",
                  defaultMessage: "Cancel",
                })}
              </Button>
            );
            return (
              <>
                {layout === "dialog" && cancelButton}
                <Button
                  type="submit"
                  size={layout === "dialog" ? "default" : "sm"}
                  className={layout === "dialog" ? "min-h-11" : undefined}
                  disabled={busy || isSubmitting || !valid || !isDirty}
                >
                  <Save />
                  {intl.formatMessage({
                    id: "actions.save",
                    defaultMessage: "Save",
                  })}
                </Button>
                {layout === "inline" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || !isDirty}
                    onClick={() => form.reset()}
                  >
                    <RotateCcw />
                    {intl.formatMessage({
                      id: "actions.discard",
                      defaultMessage: "Discard",
                    })}
                  </Button>
                )}
                {layout === "inline" && cancelButton}
              </>
            );
          }}
        </form.Subscribe>
      </div>
    </form>
  );
}
