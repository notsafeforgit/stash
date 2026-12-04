import { Suspense } from "react";
import { Spinner } from "@/components/ui/spinner";
import { lazyModule } from "@/utils/lazy-module";
import type { IHasID } from "@/utils/data";
import type { PhotoAlbumWallProps } from "./photo-album-wall";

const WallModule = lazyModule(() => import("./photo-album-wall"));

export function DeferredPhotoAlbumWall<TItem extends IHasID>(
  props: PhotoAlbumWallProps<TItem>,
) {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center p-8">
          <Spinner />
        </div>
      }
    >
      <WallModule>
        {({ PhotoAlbumWall }) => <PhotoAlbumWall {...props} />}
      </WallModule>
    </Suspense>
  );
}
