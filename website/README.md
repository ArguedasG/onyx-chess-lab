# Onyx Chess Lab website

The public site, built with [Astro](https://astro.build/) and [Starlight](https://starlight.astro.build/)
and published to GitHub Pages by `.github/workflows/website.yml` at `https://onyxchesslab.org/`.

The build takes the address from the Pages settings (`actions/configure-pages` gives the origin and
base path to `astro.config.mjs`): the custom domain at the root, or
`https://arguedasg.github.io/onyx-chess-lab/` if the domain is removed. Local builds use the domain.

It is its own pnpm workspace, separate from the desktop app at the repository root.

```bash
cd website
pnpm install
pnpm dev      # http://localhost:4321/
pnpm build    # static site in website/dist
```

Astro 6 is pinned because Astro 7 needs Node 22.23.4 or newer.

## Structure

| Path | What it is |
| --- | --- |
| `src/pages/index.astro` | Root page: sends visitors to `/es/` or `/en/` (saved choice, then browser language, else English) |
| `src/pages/[lang]/index.astro` | Landing page, in both languages |
| `src/pages/[lang]/download.astro` | Download page with system detection |
| `src/pages/[lang]/contact.astro` | Feedback and contact page. Its addresses (form, X) are in `src/lib/contact.ts`; an empty one is left out of the build |
| `src/i18n/ui.ts` | Text of the landing and download pages, Spanish and English |
| `src/content/docs/{es,en}/` | Documentation (Starlight). Every page exists in both languages with the same path |
| `src/lib/release.ts` | Latest release, resolved at build time from the GitHub API |
| `src/assets/screenshots/` | App screenshots for the landing page (see below) |
| `src/styles/tokens.css` | Colours, fonts and sizes shared by the landing and the docs |

## Screenshots

The landing page shows five app screenshots. To replace one, take it with Onyx's defaults (dark
theme, blue accent, **maestro** pieces, **gray** board), with the app window about 1900 px wide and
the sidebar visible, and save it as PNG with the same name:

| File | What it shows |
| --- | --- |
| `src/assets/screenshots/analysis.png` | Board with engine analysis and the explorer (main image, top of the page) |
| `src/assets/screenshots/database.png` | A database with a position search |
| `src/assets/screenshots/training.png` | A training session (tactics or openings) |
| `src/assets/screenshots/preparation.png` | A rival's profile in Players |
| `src/assets/screenshots/books.png` | A PDF book beside the board |

If a file is missing, `pnpm dev` shows a labelled placeholder and the production build leaves the
slot out.

## Clips

Any of the five slots can show a short muted clip instead of its screenshot. A clip loops, plays
only while it is on screen, waits for a click when the visitor prefers reduced motion, and has a
pause button. The screenshot stays as the fallback.

Clips are per language, because the app's interface shows in the video: `src/assets/clips/es/<name>.mp4`
for `/es/`, `src/assets/clips/en/<name>.mp4` for `/en/`, or `src/assets/clips/<name>.mp4` for both.
`<name>` is the screenshot it replaces. A `<name>.jpg` next to it is the poster frame (otherwise the
screenshot is used).

Make them from a screen recording with ffmpeg (`winget install Gyan.FFmpeg`):

```bash
pnpm clip "C:/Videos/review-es.mp4" analysis --lang es --start 1.5 --end 29 --speed 1.2
```

It cuts, speeds up, scales to 1600 px, encodes H.264 without sound and writes the clip and its
poster. Keep each clip under ~4 MiB (the script warns). What to record is in
`docs/website-clips.es.md` at the repository root.

Images for the guides go in `src/assets/guides/` and are referenced from the Markdown with a relative
path, for example `![The report](../../../../assets/guides/report.png)`. Astro optimizes them.

## Latest release

The download buttons are filled in at build time from
`https://api.github.com/repos/ArguedasG/onyx-chess-lab/releases/latest`. The workflow rebuilds the
site on every published release. If the API cannot be reached during the build, the buttons point
at the releases page and the browser asks the API instead.
