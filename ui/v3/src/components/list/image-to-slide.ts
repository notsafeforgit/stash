import type * as GQL from "src/core/generated-graphql";
import { imageTitle } from "src/core/files";
import type { LightboxSlide } from "src/components/lightbox";

type ImageSlideSource = Pick<
  GQL.FindImageListQuery["findImages"]["images"][number],
  "id" | "title" | "paths" | "visual_files"
>;

export function imageToSlide(image: ImageSlideSource): LightboxSlide {
  const src =
    image.paths.image ?? image.paths.preview ?? image.paths.thumbnail ?? "";
  const title = imageTitle(image);
  return {
    src,
    thumbnail: image.paths.thumbnail || image.paths.preview || src,
    alt: title,
    imageId: image.id,
    imageTitle: title,
    filePaths: image.visual_files.map((f) => f.path),
  };
}
