import { Suspense } from "react";
import { Spinner } from "@/components/ui/spinner";
import { lazyModule } from "@/utils/lazy-module";
import type { FilterBuilderProps } from "./filter-builder";

const FilterBuilderModule = lazyModule(() => import("./filter-builder"));

export function DeferredFilterBuilder(props: FilterBuilderProps) {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center p-6">
          <Spinner />
        </div>
      }
    >
      <FilterBuilderModule>
        {({ FilterBuilder }) => <FilterBuilder {...props} />}
      </FilterBuilderModule>
    </Suspense>
  );
}
