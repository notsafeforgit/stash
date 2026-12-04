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
import { BulkTextField } from "src/components/forms/bulk-text-field";
import { BulkDateField } from "src/components/forms/bulk-date-field";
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

export type GroupBulkItem = {
  id: string;
  tags?: Array<{ id: string; name: string }>;
};

interface GroupBulkFormValues {
  custom_fields: BulkCustomFieldsValue;
  date: string | null | undefined;
  director: string | null | undefined;
  rating100: number | null | undefined;
  studio_id: EntityOption | null | undefined;
  tag_ids: GQL.BulkUpdateIds;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildInitialValues(_items: GroupBulkItem[]): GroupBulkFormValues {
  // Add mode starts empty — see scene-bulk-edit-sheet for rationale.
  return {
    custom_fields: undefined,
    date: undefined,
    director: undefined,
    rating100: undefined,
    studio_id: undefined,
    tag_ids: makeBulkUpdateIds([], GQL.BulkUpdateIdMode.Add),
  };
}

function buildMutationInput(
  ids: string[],
  v: GroupBulkFormValues,
  applyToAll: boolean,
  applyToAllTarget?: BulkApplyTarget,
): GQL.BulkGroupUpdateInput {
  const base: GQL.BulkGroupUpdateInput = {
    ids: applyToAll ? [] : ids,
    custom_fields: bulkCustomFieldsInput(v.custom_fields),
    date: v.date,
    director: v.director,
    rating100: v.rating100,
    studio_id:
      v.studio_id === undefined ? undefined : (v.studio_id?.id ?? null),
    tag_ids: v.tag_ids,
  };
  if (applyToAll && applyToAllTarget) {
    base.apply_to_items_matching_filters = true;
    base.find_filter = applyToAllTarget.findFilter;
    base.group_filter_ast = applyToAllTarget.filterAST;
  }
  return base;
}

// ── Component ─────────────────────────────────────────────────────────────────

interface GroupBulkEditSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: GroupBulkItem[];
  applyToAllTarget?: BulkApplyTarget;
  totalCount?: number;
  onSaved?: () => void;
}

export function GroupBulkEditSheet({
  open,
  onOpenChange,
  items,
  applyToAllTarget,
  totalCount,
  onSaved,
}: GroupBulkEditSheetProps) {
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
    mode: GQL.FilterMode.Groups,
    items: sheetItems,
    matching: applyToAll ? sheetApplyToAllTarget : undefined,
  });

  const [bulkUpdateGroups, { loading: saving }] = useEntityMutation(
    GQL.BulkGroupUpdateDocument,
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
      const { data } = await bulkUpdateGroups({ variables: { input } });
      const acknowledgment = decodeEntityJobAcknowledgment(
        data?.bulkGroupUpdate,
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
    for (const t of item.tags ?? []) existingTagNames[t.id] = t.name;
  }
  const tagIdLists = sheetItems.map((i) => (i.tags ?? []).map((t) => t.id));
  const tagIntersection = getIntersectionIds(tagIdLists);
  const tagUnion = getUnionIds(tagIdLists);

  return (
    <BulkEditSheet
      open={open}
      onOpenChange={onOpenChange}
      title={intl.formatMessage(
        {
          id: "dialogs.edit_groups_title",
          defaultMessage: "Edit {count} groups",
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
        {/* Date */}
        <form.Field name="date">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({ id: "date", defaultMessage: "Date" })}
              </FieldLabel>
              <BulkDateField
                value={field.state.value}
                onChange={field.handleChange}
                disabled={saving}
              />
            </Field>
          )}
        </form.Field>

        {/* Studio */}
        <form.Field name="studio_id">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({ id: "studio", defaultMessage: "Studio" })}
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

        {/* Director */}
        <form.Field name="director">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({
                  id: "director",
                  defaultMessage: "Director",
                })}
              </FieldLabel>
              <BulkTextField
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
              entityMode={GQL.FilterMode.Groups}
              state={customFields}
              disabled={saving}
            />
          )}
        </form.Field>
      </FieldGroup>
    </BulkEditSheet>
  );
}
