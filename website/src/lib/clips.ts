import type { ImageMetadata } from "astro";
import type { Lang } from "../i18n/ui";

// Short muted clips that replace a screenshot of the same name. A clip in
// src/assets/clips/<lang>/ is used for that language; one in src/assets/clips/ for both.
const videos = import.meta.glob<string>("../assets/clips/**/*.mp4", { query: "?url", import: "default" });
const posters = import.meta.glob<{ default: ImageMetadata }>("../assets/clips/**/*.{jpg,jpeg,png,webp}");

export interface Clip {
    src: string;
    poster: ImageMetadata | null;
}

/** The file in `files` called `name` (any extension), looking in `<lang>/` first, then the shared folder. */
function pick<T>(files: Record<string, T>, name: string, lang: Lang): T | null {
    for (const folder of [`/clips/${lang}/`, "/clips/"]) {
        for (const [path, value] of Object.entries(files)) {
            const at = path.lastIndexOf("/") + 1;
            if (!path.slice(0, at).endsWith(folder)) continue;
            if (path.slice(at).replace(/\.[^.]+$/, "") === name) return value;
        }
    }
    return null;
}

/** The clip named `name` for `lang`, with its poster frame if the encoder left one. */
export async function findClip(name: string, lang: Lang): Promise<Clip | null> {
    const video = pick(videos, name, lang);
    if (!video) return null;
    const poster = pick(posters, name, lang);
    return { src: await video(), poster: poster ? (await poster()).default : null };
}
