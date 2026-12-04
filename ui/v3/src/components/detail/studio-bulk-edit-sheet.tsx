import { decodeEntityJobAcknowledgment } from "@/core/entity-job-invalidation";
import { useBulkCustomFields } from "@/components/forms/use-bulk-custom-fields";
import { useCommittedRef } from "@/hooks/use-committed-ref";
import { useEffect, useRef, useState } from "react";
import { useForm, useStore } from "@tanstack/react-form";
import { BulkCustomFieldsField } from "@/components/forms/bulk-custom-fields-field";
import {
  bulkCustomFieldsInput,
  hasBulkCustomFieldChanges,
  type BulkCustomFieldsValue,
} from "@/components/forms/bulk-custom-fields";
import { useLazyQuery } from "@apollo/client/react";
import { useEntityMutation } from "src/core/client";
import { useIntl } from "react-intl";
import { toast } from "@/components/ui/toast";
import * as GQL from "src/core/generated-graphql";
import { Field, FieldGroup, FieldLabel } from "src/components/ui/field";
import { BulkBooleanField } from "src/components/forms/bulk-boolean-field";
import { BulkRatingField } from "src/components/forms/bulk-rating-field";
import { BulkEntityField } from "src/components/forms/bulk-entity-field";
import { BulkEntitySingleField } from "src/components/forms/bulk-entity-single-field";
import type { EntityOption } from "src/components/forms/async-entity-select";
import {
  getIntersectionIds,
  getUnionIds,
  makeBulkUpdateIds,
} from "src/utils/bulkUpdate";
import { BulkEditSheet } from "./bulk-edit-sheet";
import type { BulkApplyTarget } from "src/components/list/list-provider";

// ── Types ─────────────────────────────────────────────────────────────────────

export type StudioBulkItem = {
  id: string;
  tags: Array<{ id: string; name: string }>;
};

interface StudioBulkFormValues {
  custom_fields: BulkCustomFieldsValue;
  favorite: boolean | undefined;
  ignore_auto_tag: boolean | undefined;
  organized: boolean | undefined;
  rating100: number | null | undefined;
  tag_ids: GQL.BulkUpdateIds;
  parent_id: EntityOption | null | undefined;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildInitialValues(_items: StudioBulkItem[]): StudioBulkFormValues {
  // Add mode starts empty — see scene-bulk-edit-sheet for rationale.
  return {
    custom_fields: undefined,
    favorite: undefined,
    ignore_auto_tag: undefined,
    organized: undefined,
    rating100: undefined,
    tag_ids: makeBulkUpdateIds([], GQL.BulkUpdateIdMode.Add),
    parent_id: undefined,
  };
}

function buildMutationInput(
  ids: string[],
  v: StudioBulkFormValues,
  applyToAll: boolean,
  applyToAllTarget?: BulkApplyTarget,
): GQL.BulkStudioUpdateInput {
  // ids is required (non-optional) on BulkStudioUpdateInput
  const base: GQL.BulkStudioUpdateInput = {
    ids: applyToAll ? [] : ids,
    custom_fields: bulkCustomFieldsInput(v.custom_fields),
    favorite: v.favorite,
    ignore_auto_tag: v.ignore_auto_tag,
    organized: v.organized,
    rating100: v.rating100,
    tag_ids: v.tag_ids,
    parent_id:
      v.parent_id === undefined ? undefined : (v.parent_id?.id ?? null),
  };
  if (applyToAll && applyToAllTarget) {
    base.apply_to_items_matching_filters = true;
    base.find_filter = applyToAllTarget.findFilter;
    base.studio_filter_ast = applyToAllTarget.filterAST;
  }
  return base;
}

// ── Component ─────────────────────────────────────────────────────────────────

interface StudioBulkEditSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: StudioBulkItem[];
  applyToAllTarget?: BulkApplyTarget;
  totalCount?: number;
  onSaved?: () => void;
}

export function StudioBulkEditSheet({
  open,
  onOpenChange,
  items,
  applyToAllTarget,
  totalCount,
  onSaved,
}: StudioBulkEditSheetProps) {
  const intl = useIntl();
  const [applyToAll, setApplyToAll] = useState(false);
  const [sheetItems, setSheetItems] = useState(items);
  const [sheetApplyToAllTarget, setSheetApplyToAllTarget] =
    useState(applyToAllTarget);
  const [sheetTotalCount, setSheetTotalCount] = useState(totalCount);
  const applyToAllRef = useCommittedRef(applyToAll);
  const itemsRef = useRef(items);
  const applyToAllTargetRef = useRef(applyToAllTarget);
  const onSavedRef = useCommittedRef(onSaved);
  const customFields = useBulkCustomFields({
    open,
    mode: GQL.FilterMode.Studios,
    items: sheetItems,
    matching: applyToAll ? sheetApplyToAllTarget : undefined,
  });

  const [bulkUpdateStudios, { loading: saving }] = useEntityMutation(
    GQL.BulkStudioUpdateDocument,
  );

  const [tagOptions, setTagOptions] = useState<EntityOption[]>([]);
  const [searchTags, { data: tagData, loading: tagLoading }] = useLazyQuery(
    GQL.FindTagsForSelectDocument,
  );

  const [studioOptions, setStudioOptions] = useState<EntityOption[]>([]);
  const [searchStudios, { data: studioData, loading: studioLoading }] =
    useLazyQuery(GQL.FindStudiosForSelectDocument);

  useEffect(() => {
    if (tagData)
      setTagOptions(
        tagData.findTags.tags.map((t) => ({ id: t.id, name: t.name })),
      );
  }, [tagData]);
  useEffect(() => {
    if (studioData)
      setStudioOptions(
        studioData.findStudios.studios.map((s) => ({ id: s.id, name: s.name })),
      );
  }, [studioData]);

  const form = useForm({
    defaultValues: buildInitialValues(items),
    onSubmit: async ({ value }) => {
      const currentApplyToAll = applyToAllRef.current;
      const currentApplyToAllTarget = applyToAllTargetRef.current;
      const ids = itemsRef.current.map((i) => i.id);
      const input = buildMutationInput(
        ids,
        value,
        currentApplyToAll,
        currentApplyToAllTarget,
      );
      const { data } = await bulkUpdateStudios({ variables: { input } });
      const acknowledgment = decodeEntityJobAcknowledgment(
        data?.bulkStudioUpdate,
      );
      if (acknowledgment.kind === "invalid") {
        throw new Error(
          intl.formatMessage({
            id: "toast.invalid_bulk_update_result",
            defaultMessage:
              "The server did not confirm the bulk update. Check its status before retrying.",
          }),
        );
      }
      if (acknowledgment.kind === "scheduled") {
        toast.success(
          intl.formatMessage({
            id: "toast.queued_bulk_update",
            defaultMessage: "Bulk update queued",
          }),
        );
      } else {
        onSavedRef.current?.();
      }
      onOpenChange(false);
    },
  });
  const canSubmit = useStore(form.store, (state) => state.canSubmit);
  const editingCustomFields = useStore(form.store, (state) =>
    hasBulkCustomFieldChanges(state.values.custom_fields),
  );
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const initial = buildInitialValues(items);
      itemsRef.current = items;
      applyToAllTargetRef.current = applyToAllTarget;
      setSheetItems(items);
      setSheetApplyToAllTarget(applyToAllTarget);
      setSheetTotalCount(totalCount);
      applyToAllRef.current = false;
      setApplyToAll(false);
      form.reset(initial);
    }
    wasOpenRef.current = open;
  }, [open, form, items, applyToAllTarget, totalCount]);

  function handleApplyToAllChange(v: boolean) {
    form.setFieldValue("custom_fields", undefined);
    applyToAllRef.current = v;
    setApplyToAll(v);
  }

  const existingTagNames: Record<string, string> = {};
  for (const item of sheetItems) {
    for (const t of item.tags) existingTagNames[t.id] = t.name;
  }
  const tagIdLists = sheetItems.map((i) => i.tags.map((t) => t.id));
  const tagIntersection = getIntersectionIds(tagIdLists);
  const tagUnion = getUnionIds(tagIdLists);

  return (
    <BulkEditSheet
      open={open}
      onOpenChange={onOpenChange}
      title={intl.formatMessage(
        {
          id: "dialogs.edit_studios_title",
          defaultMessage: "Edit {count} studios",
        },
        { count: sheetItems.length },
      )}
      saving={saving}
      canSubmit={canSubmit && (!editingCustomFields || !!customFields.summary)}
      onSubmit={form.handleSubmit}
      applyToAllTarget={sheetApplyToAllTarget}
      totalCount={sheetTotalCount}
      itemCount={sheetItems.length}
      applyToAll={applyToAll}
      onApplyToAllChange={handleApplyToAllChange}
    >
      <FieldGroup className="gap-4">
        {/* Parent studio */}
        <form.Field name="parent_id">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({
                  id: "parent_studio",
                  defaultMessage: "Parent studio",
                })}
              </FieldLabel>
              <BulkEntitySingleField
                value={field.state.value}
                onChange={field.handleChange}
                options={studioOptions}
                onSearch={(q) =>
                  searchStudios({ variables: { filter: { q, per_page: 20 } } })
                }
                loading={studioLoading}
                disabled={saving}
              />
            </Field>
          )}
        </form.Field>

        {/* Tags */}
        <form.Field name="tag_ids">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({ id: "tags", defaultMessage: "Tags" })}
              </FieldLabel>
              <BulkEntityField
                value={field.state.value}
                onChange={field.handleChange}
                options={tagOptions}
                onSearch={(q) =>
                  searchTags({ variables: { filter: { q, per_page: 20 } } })
                }
                loading={tagLoading}
                intersectionIds={tagIntersection}
                unionIds={tagUnion}
                existingNames={existingTagNames}
                disabled={saving}
              />
            </Field>
          )}
        </form.Field>

        {/* Rating */}
        <form.Field name="rating100">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({ id: "rating", defaultMessage: "Rating" })}
              </FieldLabel>
              <BulkRatingField
                value={field.state.value}
                onChange={field.handleChange}
                disabled={saving}
              />
            </Field>
          )}
        </form.Field>

        {/* Favourite */}
        <form.Field name="favorite">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({
                  id: "favourite",
                  defaultMessage: "Favourite",
                })}
              </FieldLabel>
              <BulkBooleanField
                value={field.state.value}
                onChange={field.handleChange}
                disabled={saving}
              />
            </Field>
          )}
        </form.Field>

        {/* Organised */}
        <form.Field name="organized">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({
                  id: "organized",
                  defaultMessage: "Organised",
                })}
              </FieldLabel>
              <BulkBooleanField
                value={field.state.value}
                onChange={field.handleChange}
                disabled={saving}
              />
            </Field>
          )}
        </form.Field>

        {/* Ignore auto-tag */}
        <form.Field name="ignore_auto_tag">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({
                  id: "ignore_auto_tag",
                  defaultMessage: "Ignore auto-tag",
                })}
              </FieldLabel>
              <BulkBooleanField
                value={field.state.value}
                onChange={field.handleChange}
                disabled={saving}
              />
            </Field>
          )}
        </form.Field>
        <form.Field
          name="custom_fields"
          validators={{ onChange: customFields.schema }}
        >
          {(field) => (
            <BulkCustomFieldsField
              value={field.state.value}
              onChange={field.handleChange}
              entityMode={GQL.FilterMode.Studios}
              state={customFields}
              disabled={saving}
            />
          )}
        </form.Field>
      </FieldGroup>
    </BulkEditSheet>
  );
}
