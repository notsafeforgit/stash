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
import { BulkEntityField } from "src/components/forms/bulk-entity-field";
import type { EntityOption } from "src/components/forms/async-entity-select";
import {
  getIntersectionIds,
  getUnionIds,
  makeBulkUpdateIds,
} from "src/utils/bulkUpdate";
import { BulkEditSheet } from "./bulk-edit-sheet";
import type { BulkApplyTarget } from "src/components/list/list-provider";

// ── Types ─────────────────────────────────────────────────────────────────────

export type TagBulkItem = {
  id: string;
  parents: Array<{ id: string; name: string }>;
  children: Array<{ id: string; name: string }>;
};

interface TagBulkFormValues {
  custom_fields: BulkCustomFieldsValue;
  favorite: boolean | undefined;
  ignore_auto_tag: boolean | undefined;
  parent_ids: GQL.BulkUpdateIds;
  child_ids: GQL.BulkUpdateIds;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildInitialValues(_items: TagBulkItem[]): TagBulkFormValues {
  // Add mode starts empty — see scene-bulk-edit-sheet for rationale.
  return {
    custom_fields: undefined,
    favorite: undefined,
    ignore_auto_tag: undefined,
    parent_ids: makeBulkUpdateIds([], GQL.BulkUpdateIdMode.Add),
    child_ids: makeBulkUpdateIds([], GQL.BulkUpdateIdMode.Add),
  };
}

function buildMutationInput(
  ids: string[],
  v: TagBulkFormValues,
  applyToAll: boolean,
  applyToAllTarget?: BulkApplyTarget,
): GQL.BulkTagUpdateInput {
  const base: GQL.BulkTagUpdateInput = {
    ids: applyToAll ? [] : ids,
    custom_fields: bulkCustomFieldsInput(v.custom_fields),
    favorite: v.favorite,
    ignore_auto_tag: v.ignore_auto_tag,
    parent_ids: v.parent_ids,
    child_ids: v.child_ids,
  };
  if (applyToAll && applyToAllTarget) {
    base.apply_to_items_matching_filters = true;
    base.find_filter = applyToAllTarget.findFilter;
    base.tag_filter_ast = applyToAllTarget.filterAST;
  }
  return base;
}

// ── Component ─────────────────────────────────────────────────────────────────

interface TagBulkEditSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: TagBulkItem[];
  applyToAllTarget?: BulkApplyTarget;
  totalCount?: number;
  onSaved?: () => void;
}

export function TagBulkEditSheet({
  open,
  onOpenChange,
  items,
  applyToAllTarget,
  totalCount,
  onSaved,
}: TagBulkEditSheetProps) {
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
    mode: GQL.FilterMode.Tags,
    items: sheetItems,
    matching: applyToAll ? sheetApplyToAllTarget : undefined,
  });

  const [bulkUpdateTags, { loading: saving }] = useEntityMutation(
    GQL.BulkTagUpdateDocument,
  );

  const [tagOptions, setTagOptions] = useState<EntityOption[]>([]);
  const [searchTags, { data: tagData, loading: tagLoading }] = useLazyQuery(
    GQL.FindTagsForSelectDocument,
  );

  useEffect(() => {
    if (tagData)
      setTagOptions(
        tagData.findTags.tags.map((t) => ({ id: t.id, name: t.name })),
      );
  }, [tagData]);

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
      const { data } = await bulkUpdateTags({ variables: { input } });
      const acknowledgment = decodeEntityJobAcknowledgment(data?.bulkTagUpdate);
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

  const existingParentNames: Record<string, string> = {};
  const existingChildNames: Record<string, string> = {};
  for (const item of sheetItems) {
    for (const p of item.parents) existingParentNames[p.id] = p.name;
    for (const c of item.children) existingChildNames[c.id] = c.name;
  }
  const parentIdLists = sheetItems.map((i) => i.parents.map((p) => p.id));
  const childIdLists = sheetItems.map((i) => i.children.map((c) => c.id));
  const parentIntersection = getIntersectionIds(parentIdLists);
  const parentUnion = getUnionIds(parentIdLists);
  const childIntersection = getIntersectionIds(childIdLists);
  const childUnion = getUnionIds(childIdLists);

  return (
    <BulkEditSheet
      open={open}
      onOpenChange={onOpenChange}
      title={intl.formatMessage(
        { id: "dialogs.edit_tags_title", defaultMessage: "Edit {count} tags" },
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
        {/* Parent tags */}
        <form.Field name="parent_ids">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({
                  id: "parent_tags",
                  defaultMessage: "Parent tags",
                })}
              </FieldLabel>
              <BulkEntityField
                value={field.state.value}
                onChange={field.handleChange}
                options={tagOptions}
                onSearch={(q) =>
                  searchTags({ variables: { filter: { q, per_page: 20 } } })
                }
                loading={tagLoading}
                intersectionIds={parentIntersection}
                unionIds={parentUnion}
                existingNames={existingParentNames}
                disabled={saving}
              />
            </Field>
          )}
        </form.Field>

        {/* Child tags */}
        <form.Field name="child_ids">
          {(field) => (
            <Field>
              <FieldLabel>
                {intl.formatMessage({
                  id: "sub_tags",
                  defaultMessage: "Sub-tags",
                })}
              </FieldLabel>
              <BulkEntityField
                value={field.state.value}
                onChange={field.handleChange}
                options={tagOptions}
                onSearch={(q) =>
                  searchTags({ variables: { filter: { q, per_page: 20 } } })
                }
                loading={tagLoading}
                intersectionIds={childIntersection}
                unionIds={childUnion}
                existingNames={existingChildNames}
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
              entityMode={GQL.FilterMode.Tags}
              state={customFields}
              disabled={saving}
            />
          )}
        </form.Field>
      </FieldGroup>
    </BulkEditSheet>
  );
}
